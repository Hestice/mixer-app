import { demoLayers, layerAudioId, type Layer } from './session';

export function demoAudioIds(layers: Layer[] = demoLayers) {
  const guitar = layers.find(layer => layer.id === 'guitar' && !layer.recorded);
  return [...(guitar ? [layerAudioId(guitar)] : []), 'keys', 'rhythm', 'harmony'];
}

export function audioDeadline<T>(task: Promise<T>, message: string, milliseconds: number, cancel?: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cancel?.(); reject(new Error(message)); }, milliseconds);
    task.then(value => { clearTimeout(timer); resolve(value); }, reason => { clearTimeout(timer); reject(reason); });
  });
}

/** Downloads can run on page mount without creating or resuming an AudioContext. */
export class DemoAudioFiles {
  private pending = new Map<string, Promise<ArrayBuffer>>();
  private controllers = new Set<AbortController>();

  load(id: string) {
    let request = this.pending.get(id);
    if (!request) {
      const controller = new AbortController();
      this.controllers.add(controller);
      const download = fetch(`/audio/${id}.wav`, { signal: controller.signal }).then(response => {
        if (!response.ok) throw new Error('The demo audio could not load. Check your connection and try again.');
        return response.arrayBuffer();
      });
      request = audioDeadline(download, 'The demo audio took too long to load. Check your connection and try again.', 15000, () => controller.abort())
        .catch(reason => {
          if (this.pending.get(id) === request) this.pending.delete(id);
          throw reason;
        }).finally(() => this.controllers.delete(controller));
      this.pending.set(id, request);
    }
    return request;
  }

  forget(id: string) { this.pending.delete(id); }
  dispose() {
    this.controllers.forEach(controller => controller.abort());
    this.controllers.clear();
    this.pending.clear();
  }
}
