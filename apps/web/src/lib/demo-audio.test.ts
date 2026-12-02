import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { audioDeadline, DemoAudioFiles } from './demo-audio';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('a stalled request or body times out, aborts, and permits a fresh request', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  globalThis.fetch = async (_url, options) => {
    signal = options?.signal as AbortSignal;
    return { ok: true, arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) } as Response;
  };
  const files = new DemoAudioFiles();
  const task = files.load('guitar-live');
  const rejected = assert.rejects(task, /took too long/);
  context.mock.timers.tick(15000);
  await rejected;
  assert.equal(signal?.aborted, true);
  globalThis.fetch = async () => new Response(new Uint8Array([7]));
  assert.deepEqual(new Uint8Array(await files.load('guitar-live')), new Uint8Array([7]));
  files.dispose();
});

test('stalled audio unlock/decoding rejects without waiting forever', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const task = audioDeadline(new Promise<void>(() => {}), 'Try again', 5000);
  const rejected = assert.rejects(task, /Try again/);
  context.mock.timers.tick(5000);
  await rejected;
});
