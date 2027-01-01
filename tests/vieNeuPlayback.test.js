import test from 'node:test';
import assert from 'node:assert/strict';
import { playVoiceBuffer } from '../src/engine/vieNeuPlayback.js';

function playback(t) {
  const document = new EventTarget();
  globalThis.document = document;
  t.after(() => delete globalThis.document);
  const sources = [], states = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const context = Object.assign(new EventTarget(), {
    currentTime: 10, state: 'running', resumes: 0,
    async resume() { this.resumes++; },
    createBufferSource() {
      const source = {
        playbackRate: {}, connect() {}, disconnect() {},
        start(at, offset) { this.offset = offset; },
        stop() { this.stopped = true; }
      };
      sources.push(source);
      return source;
    },
    change(state, time) {
      this.currentTime = time;
      this.state = state;
      this.dispatchEvent(new Event('statechange'));
    }
  });
  const finished = playVoiceBuffer({
    context, buffer: { duration: 12 }, rate: 1.2, signal: controller.signal,
    onStart() {}, onState: state => states.push(state)
  });
  return { context, sources, states, finished, controller };
}

test('resume after a suspended tab without skipping speech', async t => {
  const { context, sources, states, finished } = playback(t);
  context.change('suspended', 12);
  assert.equal(context.resumes, 1);
  document.dispatchEvent(new Event('pointerdown'));
  assert.equal(context.resumes, 2);
  context.change('running', 12);
  assert.deepEqual(states, ['paused', 'playing']);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].stopped, undefined);
  context.currentTime = 20;
  sources[0].onended();
  await finished;
  document.dispatchEvent(new Event('pointerdown'));
  assert.equal(context.resumes, 2);
});

test('an early end resumes at the spoken offset and completes once', async t => {
  const { context, sources, finished } = playback(t);
  context.currentTime = 15;
  sources[0].onended();
  assert.equal(sources.length, 2);
  assert.equal(sources[1].offset, 6);
  assert.equal(sources[0].onended, null);
  context.currentTime = 20;
  sources[1].onended();
  await finished;
});

test('missing ended event resolves when audio clock reaches the end', {timeout: 3000}, async t => {
  const { context, finished } = playback(t);
  context.currentTime = 20.1;
  await finished;
});

test('manual stop does not restart a paused recording', async t => {
  const { context, controller, sources, finished } = playback(t);
  context.change('suspended', 11);
  controller.abort();
  await assert.rejects(finished, { name: 'AbortError' });
  context.change('running', 15);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].stopped, true);
  assert.equal(sources[0].onended, null);
});
