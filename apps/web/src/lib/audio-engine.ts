import { readRecording } from './recording-storage';
import { estimateBeatAlignment } from './beat-alignment';
import { createSongOutput } from './audio-output';
import { clipBounds, playbackWindow } from './clip-edits';
import { ScratchPlayback } from './scratch-playback';
import { demoLayers, extractPeaks, layerAudioId, type Layer } from './session';
import { audioDeadline, DemoAudioFiles, demoAudioIds } from './demo-audio';

/** The tour loops; the recording workspace plays each part once on a shared clock. */
export class AudioEngine {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private buffers = new Map<string, AudioBuffer>();
  private sources = new Map<string, { source: AudioBufferSourceNode; gain: GainNode }>();
  private loading = new Map<string, Promise<void>>();
  private demoFiles = new DemoAudioFiles();
  private disposed = false;
  private scrub: ScratchPlayback | null = null;
  private startedAt = 0;
  private pausedAt = 0;
  private loopDuration = 80 / 7;
  private looping = true;
  playing = false;

  async ready() {
    if (this.disposed) throw new Error('Playback was canceled. Try again.');
    if (!this.context || this.context.state === 'closed') {
      this.context = new AudioContext({ latencyHint: 'interactive' });
      this.master = createSongOutput(this.context, .65);
    }
    // Safari can also interrupt an existing context after sleep or an output change.
    // Invoke resume synchronously from the user gesture, before awaiting downloads.
    if (this.context.state !== 'running') await audioDeadline(this.context.resume(), 'Audio could not start. Press Play to try again.', 5000);
    return this.context;
  }

  async preloadDemo(layers = demoLayers) {
    if (this.disposed) return;
    await Promise.all(demoAudioIds(layers).map(id => this.buffers.has(id) ? undefined : this.demoFiles.load(id)));
  }

  async loadDemo(layers = demoLayers) {
    const context = await this.ready();
    await Promise.all(demoAudioIds(layers).map(id => {
      let loading = this.loading.get(id);
      if (!loading) {
        loading = this.demoFiles.load(id).then(async bytes => {
          // Decoding can detach its input; keep cached bytes intact for retries.
          const buffer = await audioDeadline(context.decodeAudioData(bytes.slice(0)), 'The demo audio could not be prepared. Press Play to try again.', 10000);
          if (this.disposed) return;
          this.buffers.set(id, buffer);
        }).catch(error => {
          this.loading.delete(id);
          this.demoFiles.forget(id);
          throw error;
        });
        this.loading.set(id, loading);
      }
      return loading;
    }));
  }

  async addRecording(id: string, blob: Blob | undefined, name = id) {
    const context = await this.ready();
    const data = await readRecording(blob, name);
    let buffer: AudioBuffer;
    try { buffer = await context.decodeAudioData(data); }
    catch (cause) { throw new Error(`The audio in “${name}” could not be decoded. Try restoring that take from your cloud backup.`, { cause }); }
    this.buffers.set(id, buffer);
    return buffer.duration;
  }

  addSamples(id: string, samples: Float32Array, sampleRate: number) {
    if (!this.context) throw new Error('Connect your microphone first.');
    const buffer = this.context.createBuffer(1, samples.length, sampleRate);
    buffer.copyToChannel(new Float32Array(samples), 0);
    this.buffers.set(id, buffer);
    return buffer.duration;
  }

  configureSession(layers: Layer[], position = 0) {
    this.reset();
    this.looping = false;
    this.loopDuration = Math.max(0, ...layers.map((layer) => clipBounds({ ...layer, duration: layer.duration ?? this.buffers.get(layerAudioId(layer))?.duration }).end));
    this.pausedAt = Math.max(0, position);
  }

  removeRecording(id: string) { this.buffers.delete(id); }

  setLoopDuration(duration: number) {
    if (Number.isFinite(duration) && duration > 0) this.loopDuration = duration;
  }

  get duration() { return this.loopDuration; }
  get playbackClock() {
    return this.context && this.playing && !this.scrub ? { context: this.context, startTime: this.startedAt } : null;
  }

  measureBeat(layer: Layer) {
    const buffer = this.buffers.get(layerAudioId(layer));
    return buffer ? estimateBeatAlignment(buffer, clipBounds({ ...layer, duration: buffer.duration })) : null;
  }
  peaks(id: string) {
    const buffer = this.buffers.get(id);
    return buffer ? extractPeaks(buffer.getChannelData(0)) : [];
  }
  get position() {
    if (!this.context || !this.playing || this.scrub) return this.pausedAt;
    const elapsed = Math.max(0, this.context.currentTime - this.startedAt);
    return this.looping ? elapsed % this.loopDuration : Math.min(elapsed, this.loopDuration);
  }

  async play(layers: Layer[], restart = false, from?: number) {
    const context = await this.ready();
    if (!this.looping) this.loopDuration = Math.max(0, ...layers.map((layer) => clipBounds(layer).end));
    if (restart) this.pausedAt = from ?? 0;
    this.clearScrub();
    this.stopSources();
    const offset = this.looping ? this.pausedAt % this.loopDuration : this.pausedAt >= this.loopDuration ? 0 : this.pausedAt;
    const when = context.currentTime + 0.04;
    this.start(layers, when, offset);
  }

  /** Schedule backing tracks at the exact same audio time as microphone capture. */
  playAt(layers: Layer[], when: number, position = 0) {
    if (!this.context) throw new Error('Audio is not ready.');
    this.clearScrub();
    this.stopSources();
    this.start(layers, when, position);
  }

  /** Move the shared cursor without starting playback when paused. */
  seek(layers: Layer[], position: number) {
    const wasPlaying = this.playing;
    this.pause();
    this.pausedAt = Math.max(0, position);
    if (wasPlaying && this.context && position < this.loopDuration) this.start(layers, this.context.currentTime + .04, this.pausedAt);
  }

  beginScrub(heldFor = 0) {
    if (!this.context || !this.master || !this.playing || this.looping || this.scrub) return false;
    this.pausedAt = this.position;
    this.stopSources();
    this.scrub = new ScratchPlayback(this.context, this.master, this.buffers, this.pausedAt, heldFor);
    return true;
  }

  scrubTo(layers: Layer[], position: number, audible: boolean) {
    if (!this.scrub) return;
    this.pausedAt = position;
    this.scrub.move(layers, position, audible);
  }

  endScrub(layers: Layer[]) {
    if (!this.scrub || !this.context) return false;
    const release = this.clearScrub(true);
    if (this.pausedAt < this.loopDuration) this.start(layers, this.context.currentTime + release, this.pausedAt);
    else this.playing = false;
    return true;
  }

  private clearScrub(fade = false) {
    const release = this.scrub?.stop(fade) ?? 0;
    this.scrub = null;
    return release;
  }

  private start(layers: Layer[], when: number, offset: number) {
    this.startedAt = when - offset;
    this.pausedAt = offset;
    this.playing = layers.length > 0;
    for (const layer of layers) this.attach(layer, when, offset);
  }

  private attach(layer: Layer, when: number, offset: number) {
    const buffer = this.buffers.get(layerAudioId(layer));
    if (!buffer || !this.context || !this.master) return;
    const window = playbackWindow({ ...layer, duration: buffer.duration }, offset);
    if (!this.looping && !window) return;
    const source = this.context.createBufferSource();
    const gain = this.context.createGain();
    // Pad shorter takes so they repeat on the composition boundary, not their own length.
    const frames = Math.max(1, Math.round(this.loopDuration * buffer.sampleRate));
    if (this.looping && buffer.length !== frames) {
      const aligned = this.context.createBuffer(buffer.numberOfChannels, frames, buffer.sampleRate);
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        aligned.copyToChannel(buffer.getChannelData(channel).subarray(0, frames), channel);
      }
      source.buffer = aligned;
    } else source.buffer = buffer;
    source.loop = this.looping;
    source.loopEnd = this.loopDuration;
    gain.gain.value = layer.enabled ? layer.volume : 0;
    source.connect(gain);
    gain.connect(this.master);
    if (this.looping) source.start(when, offset);
    else source.start(when + window!.delay, window!.offset, window!.duration);
    this.sources.set(layer.id, { source, gain });
    if (!this.looping) source.onended = () => {
      // A stopped or replaced source must not end a later playback session.
      if (this.sources.get(layer.id)?.source !== source || !this.context) return;
      if (this.context.currentTime >= this.startedAt + this.loopDuration - .01) {
        this.pausedAt = this.loopDuration;
        this.playing = false;
      }
    };
  }

  sync(layers: Layer[]) {
    if (!this.context || !this.playing || this.scrub) return;
    const ids = new Set(layers.map((layer) => layer.id));
    for (const [id, nodes] of this.sources) {
      if (!ids.has(id)) { nodes.source.stop(); nodes.source.disconnect(); nodes.gain.disconnect(); this.sources.delete(id); }
    }
    for (const layer of layers) {
      const nodes = this.sources.get(layer.id);
      if (nodes) nodes.gain.gain.setTargetAtTime(layer.enabled ? layer.volume : 0, this.context.currentTime, 0.025);
      else this.attach(layer, this.context.currentTime, this.position);
    }
  }

  volume(value: number) {
    if (this.context && this.master) this.master.gain.setTargetAtTime(value, this.context.currentTime, 0.025);
  }

  pause() {
    this.pausedAt = this.position;
    this.playing = false;
    this.clearScrub();
    this.stopSources();
  }

  reset() { this.pause(); this.pausedAt = 0; }
  private stopSources() {
    for (const { source, gain } of this.sources.values()) {
      source.stop(); source.disconnect(); gain.disconnect();
    }
    this.sources.clear();
  }
  dispose() {
    this.disposed = true;
    this.reset();
    this.demoFiles.dispose();
    this.loading.clear(); this.buffers.clear();
    void this.context?.close();
  }
}
