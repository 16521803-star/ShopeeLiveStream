import { playVoiceBuffer } from './vieNeuPlayback.js';
import { vieNeuCacheDB } from './speechSynthesizer.js';

// Keep Blob handles for the complete playlist, independent of the preview LRU.
let playlist = new Map();
const clipKey = (voice, text) => JSON.stringify([voice, text.trim()]);

export async function prepareClips(items, voice, signal, progress) {
  const next = new Map();
  let completed = 0;
  let reused = 0;
  for (const item of items) {
    signal.throwIfAborted();
    progress(item, completed, reused);
    const text = item.text.trim();
    const key = clipKey(voice, text);
    let blob = next.get(key) || await takeClip(key, signal);
    signal.throwIfAborted();
    if (blob) {
      reused++;
    } else {
      blob = await generateClip(text, voice, signal);
    }
    signal.throwIfAborted();
    next.set(key, blob);
    progress(item, ++completed, reused);
  }
  playlist = next;
}

const api = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? '/vieneu' : 'http://127.0.0.1:8765';

export async function getVieNeuVoices() {
  const response = await fetch(api + '/voices', { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw Error('VieNeu unavailable');
  const voices = Object.entries(await response.json()).filter(([id, label]) => id && typeof label === 'string');
  if (!voices.length) throw Error('No voices');
  return voices;
}

// Cache raw PCM for repeat reads in this tab, bounded by bytes.
const cache = new Map();
const limit = 32 * 1024 * 1024;
let cachedBytes = 0;

export async function hasSavedClip(text, voice) {
  return Boolean(await savedClip(clipKey(voice, text)));
}

async function savedClip(key) {
  if (playlist.has(key)) return playlist.get(key);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const stored = await vieNeuCacheDB.getAudioBlob(key);
  return stored?.size && stored.size % 2 === 0 ? stored : null;
}

// Aoi accepts at most 3,000 characters per request. Never split on editor tabs.
function* requestTexts(text) {
  while (text.length > 3000) {
    const head = text.slice(0, 3000);
    let cut = 0;
    for (const match of head.matchAll(/[.!?…]\s+/gu)) cut = match.index + 1;
    if (!cut) cut = head.lastIndexOf(' ');
    if (cut < 1) cut = /[\uD800-\uDBFF]$/.test(head) ? 2999 : 3000;
    yield text.slice(0, cut).trim();
    text = text.slice(cut).trimStart();
  }
  if (text) yield text;
}

async function requestPCM(text, voice, signal, stream) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  let response;
  for (let attempt = 0; attempt < 11; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 500));
    requestSignal.throwIfAborted();
    response = await fetch(api + '/speech', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice }), signal: requestSignal
    });
    if (response.status !== 409) break;
  }
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/octet-stream')) {
    throw Error('VieNeu HTTP ' + response.status);
  }
  const reader = response.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    signal.throwIfAborted();
    chunks.push(value);
    stream?.append(value);
  }
  const pcm = new Blob(chunks);
  signal.throwIfAborted();
  if (!pcm.size || pcm.size % 2) throw Error('Invalid PCM');
  return pcm;
}

async function generateClip(text, voice, signal, stream) {
  const key = clipKey(voice, text);
  const chunks = [];
  for (const part of requestTexts(text)) {
    chunks.push(await requestPCM(part, voice, signal, stream));
  }
  const pcm = new Blob(chunks);
  if (!pcm.size) throw Error('Empty PCM');
  if (pcm.size <= limit && !cache.has(key)) {
    while (cachedBytes + pcm.size > limit) {
      const oldest = cache.keys().next().value;
      cachedBytes -= cache.get(oldest).size;
      cache.delete(oldest);
    }
    cache.set(key, pcm);
    cachedBytes += pcm.size;
  }
  await vieNeuCacheDB.setAudioBlob(key, pcm);
  return pcm;
}

// The Aoi server locks one synthesis job at a time. Keep a rolling queue
// and reuse the same promise when playback catches up with the worker.
const upcoming = new Map();
let tail = Promise.resolve();

export function cancelUpcoming() {
  for (const job of upcoming.values()) job.controller.abort();
  upcoming.clear();
  tail = Promise.resolve();
}

export function prefetchClips(texts, voice) {
  const wanted = new Map(texts.map(text => [clipKey(voice, text), text.trim()]));
  for (const [key, job] of upcoming) {
    if (wanted.has(key)) continue;
    job.controller.abort();
    upcoming.delete(key);
  }
  for (const [key, text] of wanted) {
    if (upcoming.has(key) || !text) continue;
    const controller = new AbortController();
    const { signal } = controller;
    const stream = createStream();
    const ready = tail.then(async () => {
      signal.throwIfAborted();
      const clip = await savedClip(key);
      signal.throwIfAborted();
      return clip || generateClip(text, voice, signal, stream);
    }).catch(() => null);
    tail = ready.then(() => stream.clear());
    upcoming.set(key, { controller, ready, stream });
  }
  return upcoming.get(wanted.keys().next().value)?.ready;
}

// Share a job already running for the opening product or a queued product.
async function takeClip(key, signal) {
  const pending = upcoming.get(key);
  if (!pending) {
    cancelUpcoming();
    return savedClip(key);
  }
  upcoming.delete(key);
  const abort = () => pending.controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await pending.ready;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

// Retain the prefix of an in-flight background job until playback attaches.
function createStream() {
  let listener;
  const prefix = [];
  return {
    append(bytes) {
      if (listener) listener(bytes);
      else prefix.push(bytes);
    },
    subscribe(fn) {
      listener = fn;
      for (const bytes of prefix) fn(bytes);
      prefix.length = 0;
    },
    clear() {
      prefix.length = 0;
      listener = null;
    }
  };
}

function decodePCM(context, pcm) {
  const buffer = context.createBuffer(1, pcm.byteLength / 2, 48000);
  const samples = buffer.getChannelData(0);
  const view = new DataView(pcm);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
  return buffer;
}

// Only release complete phrases. Network packets can split both words and samples.
function phraseReader(emit) {
  let data = new Uint8Array(96000 * 6);
  let used = 0;
  let scanned = 0;
  let quiet = 0;
  let minimum = 96000 * 4;
  return bytes => {
    if (used + bytes.length > data.length) {
      const larger = new Uint8Array(Math.max(data.length * 2, used + bytes.length));
      larger.set(data);
      data = larger;
    }
    data.set(bytes, used);
    used += bytes.length;
    const view = new DataView(data.buffer);
    // 10 ms frames, 48 kHz signed PCM16. Build an initial reserve, then schedule at short pauses.
    while (scanned + 960 <= used) {
      let energy = 0;
      for (let i = scanned; i < scanned + 960; i += 2) energy += view.getInt16(i, true) ** 2;
      scanned += 960;
      quiet = energy < 480 * 100 ** 2 ? quiet + 1 : 0;
      if (quiet >= 10 && scanned >= minimum) {
        minimum = 96000;
        emit(data.buffer.slice(0, scanned));
        data.copyWithin(0, scanned, used);
        used -= scanned;
        scanned = 0;
      }
    }
  };
}

export async function playVieNeu(options) {
  const { text, voice, context, signal, fast, onBuffered, onProgress } = options;
  if (context.state !== 'running') context.resume().catch(() => {});
  signal.throwIfAborted();
  const key = clipKey(voice, text);
  const stream = upcoming.get(key)?.stream || createStream();
  let sent = 0;
  let total = 0;
  let nextStart = 0;
  const playback = [];
  let failure;
  function enqueue(pcm) {
    const offset = sent / 96000;
    sent += pcm.byteLength;
    signal.throwIfAborted();
    const buffer = decodePCM(context, pcm);
    const startAt = Math.max(context.currentTime, nextStart);
    nextStart = startAt + buffer.duration / options.rate;
    playback.push(playVoiceBuffer({
      ...options, buffer, startAt, onBuffered: undefined,
      onStart: () => { if (!offset) options.onStart(); },
      onProgress: onProgress && (elapsed => onProgress(offset + elapsed, total))
    }).catch(error => { failure ??= error; }));
  }
  if (fast) stream.subscribe(phraseReader(enqueue));
  try {
    let clip = await takeClip(key, signal);
    signal.throwIfAborted();
    if (!clip && !sent) clip = await generateClip(text, voice, signal, fast ? stream : null);
    if (!clip) throw Error('Incomplete VieNeu response');
    signal.throwIfAborted();
    total = clip.size / 96000;
    if (clip.size > sent) enqueue(await clip.slice(sent).arrayBuffer());
    signal.throwIfAborted();
    onBuffered?.();
  } finally {
    stream.clear();
    await Promise.all(playback);
  }
  if (failure) throw failure;
}
