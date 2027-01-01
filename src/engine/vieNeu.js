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

async function requestPCM(text, voice, signal) {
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
  const pcm = await response.blob();
  signal.throwIfAborted();
  if (!pcm.size || pcm.size % 2) throw Error('Invalid PCM');
  return pcm;
}

async function generateClip(text, voice, signal) {
  const key = clipKey(voice, text);
  const chunks = [];
  for (const part of requestTexts(text)) {
    chunks.push(await requestPCM(part, voice, signal));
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
    const ready = tail.then(async () => {
      signal.throwIfAborted();
      const clip = await savedClip(key);
      signal.throwIfAborted();
      return clip || generateClip(text, voice, signal);
    }).catch(() => null);
    tail = ready.then(() => {});
    upcoming.set(key, { controller, ready });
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

export async function playVieNeu(options) {
  const { text, voice, context, signal } = options;
  // Do not block fetching the clip on an autoplay permission promise.
  if (context.state !== 'running') context.resume().catch(() => {});
  signal.throwIfAborted();
  let clip = await takeClip(clipKey(voice, text), signal);
  signal.throwIfAborted();
  if (!clip) clip = await generateClip(text, voice, signal);
  signal.throwIfAborted();

  // The server may deliver PCM slower than real time. Schedule one complete
  // product on the audio clock, independent of packet timing and UI updates.
  const pcm = await clip.arrayBuffer();
  signal.throwIfAborted();
  const buffer = context.createBuffer(1, pcm.byteLength / 2, 48000);
  const samples = buffer.getChannelData(0);
  const view = new DataView(pcm);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;

  await playVoiceBuffer({ ...options, buffer });
}
