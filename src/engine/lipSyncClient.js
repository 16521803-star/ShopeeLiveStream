// Free AI Lip-Sync Client (Connects Web Studio to Local GPU or Free Google Colab Worker)

const WORKER_URL_KEY = 'dincox_lipsync_worker_url';
const LIPSYNC_META_KEY = 'dincox_lipsync_meta_v1';
const USE_LIPSYNC_KEY = 'dincox_use_lipsync_video';

export class LipSyncClient {
  constructor() {
    this.workerUrl = this.loadWorkerUrl();
    this.useLipSyncVideo = this.loadUseLipSyncFlag();
    this.metaMap = this.loadMetaMap();
    this.lastHealth = null;
  }

  loadWorkerUrl() {
    try {
      const saved = localStorage.getItem(WORKER_URL_KEY);
      return (saved && saved.trim()) ? saved.trim().replace(/\/+$/, '') : 'http://localhost:8000';
    } catch (e) {
      return 'http://localhost:8000';
    }
  }

  setWorkerUrl(url) {
    const clean = (url || '').trim().replace(/\/+$/, '') || 'http://localhost:8000';
    this.workerUrl = clean;
    try {
      localStorage.setItem(WORKER_URL_KEY, clean);
    } catch (e) {}
    return clean;
  }

  loadUseLipSyncFlag() {
    try {
      const raw = localStorage.getItem(USE_LIPSYNC_KEY);
      return raw === null ? true : raw === 'true';
    } catch (e) {
      return true;
    }
  }

  setUseLipSyncFlag(enabled) {
    this.useLipSyncVideo = !!enabled;
    try {
      localStorage.setItem(USE_LIPSYNC_KEY, this.useLipSyncVideo ? 'true' : 'false');
    } catch (e) {}
  }

  loadMetaMap() {
    try {
      const raw = localStorage.getItem(LIPSYNC_META_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  setMetaStorageDriver(driver) {
    this._idbDriver = driver || null;
  }

  async initMetaFromIndexedDB() {
    if (!this._idbDriver || typeof this._idbDriver.get !== 'function') return this.metaMap;
    try {
      const idbMeta = await this._idbDriver.get(LIPSYNC_META_KEY);
      if (idbMeta && typeof idbMeta === 'object') {
        this.metaMap = { ...this.metaMap, ...idbMeta };
      }
    } catch (e) {}
    return this.metaMap;
  }

  saveMetaMap() {
    try {
      localStorage.setItem(LIPSYNC_META_KEY, JSON.stringify(this.metaMap));
    } catch (e) {
      console.warn('[LipSyncClient] localStorage meta quota exceeded, persisting in IndexedDB:', e);
    }
    if (this._idbDriver && typeof this._idbDriver.set === 'function') {
      this._idbDriver.set(LIPSYNC_META_KEY, { ...this.metaMap }).catch(() => {});
    }
  }

  reloadMetaMap() {
    this.metaMap = this.loadMetaMap();
    return this.metaMap;
  }

  static getStageKey(productId, stageIdx) {
    return `lipsync_${productId || 'default'}_${stageIdx}`;
  }

  static computeTextHash(text, voice = '', sourceKey = '') {
    const str = `${String(text || '').trim()}|${voice}|${sourceKey}`;
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  getStageMeta(productId, stageIdx) {
    return this.metaMap[LipSyncClient.getStageKey(productId, stageIdx)] || null;
  }

  setStageMeta(productId, stageIdx, meta) {
    const key = LipSyncClient.getStageKey(productId, stageIdx);
    this.metaMap[key] = meta;
    this.saveMetaMap();
  }

  clearProductMeta(productId) {
    const prefix = `lipsync_${productId || 'default'}_`;
    const removedKeys = [];
    for (const k of Object.keys(this.metaMap)) {
      if (k.startsWith(prefix)) {
        removedKeys.push(k);
        delete this.metaMap[k];
      }
    }
    this.saveMetaMap();
    return removedKeys;
  }

  countCachedStagesForProduct(productId, totalStages) {
    let count = 0;
    for (let i = 0; i < totalStages; i++) {
      if (this.getStageMeta(productId, i)) count++;
    }
    return count;
  }

  async checkHealth(overrideUrl = null) {
    const baseUrl = overrideUrl ? this.setWorkerUrl(overrideUrl) : this.workerUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const res = await fetch(`${baseUrl}/health`, {
        method: 'GET',
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      this.lastHealth = data;
      return { ok: true, ...data };
    } catch (err) {
      this.lastHealth = null;
      return {
        ok: false,
        error: err.name === 'AbortError' ? 'Hết thời gian kết nối Worker (timeout)' : err.message
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async tryLocalTtsAudio({ text, voice, rate, signal = null }) {
    // Only use local TTS helper when targeting a remote GPU worker (like Colab/Kaggle)
    // so Microsoft Edge TTS never fails on datacenter IPs and existing Colab sessions work without restart.
    const isLocalWorker = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(this.workerUrl);
    if (isLocalWorker) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    if (signal) {
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      const form = new FormData();
      form.append('text', text.trim());
      form.append('voice', voice);
      form.append('rate', String(rate));
      const res = await fetch('http://localhost:8000/api/generate-tts', {
        method: 'POST',
        body: form,
        signal: controller.signal
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      return blob && blob.size > 200 ? blob : null;
    } catch (e) {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async generateStageLipSync({
    faceBlob,
    faceFilename = 'mc_source.mp4',
    text,
    voice = 'vi-VN-HoaiMyNeural',
    rate = 1.05,
    engine = 'auto',
    bboxShift = 0,
    onProgress = null,
    signal = null
  }) {
    if (!faceBlob) {
      throw new Error('Không tìm thấy Video MC hoặc Ảnh chân dung đầu vào!');
    }
    if (!text || !text.trim()) {
      throw new Error('Nội dung kịch bản bị trống!');
    }

    const prebuiltAudioBlob = await this.tryLocalTtsAudio({ text, voice, rate, signal });

    const buildForm = () => {
      const form = new FormData();
      form.append('face_media', faceBlob, faceFilename);
      form.append('text', text.trim());
      form.append('voice', voice);
      form.append('rate', String(rate));
      form.append('engine', engine);
      form.append('bbox_shift', String(bboxShift));
      if (prebuiltAudioBlob) {
        form.append('audio_file', prebuiltAudioBlob, 'speech.mp3');
      }
      return form;
    };

    // Prefer Async Job Queue (/api/generate-lipsync-async) so Cloudflare Tunnel never hits 100s HTTP timeout
    const asyncRes = await fetch(`${this.workerUrl}/api/generate-lipsync-async`, {
      method: 'POST',
      body: buildForm(),
      signal
    });

    if (asyncRes.status === 404) {
      // Backward compatibility for older worker instances without async queue
      const syncRes = await fetch(`${this.workerUrl}/api/generate-lipsync`, {
        method: 'POST',
        body: buildForm(),
        signal
      });
      if (!syncRes.ok) {
        let detail = `HTTP ${syncRes.status}`;
        try {
          const errJson = await syncRes.json();
          if (errJson && errJson.detail) detail = errJson.detail;
        } catch (e) {}
        throw new Error(detail);
      }
      const videoBlob = await syncRes.blob();
      return {
        videoBlob,
        engineUsed: syncRes.headers.get('X-LipSync-Engine') || engine,
        durationSec: parseFloat(syncRes.headers.get('X-LipSync-Duration') || '0') || 0
      };
    }

    if (!asyncRes.ok) {
      let detail = `HTTP ${asyncRes.status}`;
      try {
        const errJson = await asyncRes.json();
        if (errJson && errJson.detail) detail = errJson.detail;
      } catch (e) {}
      throw new Error(detail);
    }

    const { job_id: jobId, engine: queuedEngine } = await asyncRes.json();
    const maxWaitMs = 10 * 60 * 1000;
    const startWait = Date.now();
    let consecutivePollErrors = 0;

    while (true) {
      if (signal && signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      if (Date.now() - startWait > maxWaitMs) {
        throw new Error('Hết thời gian chờ Worker xử lý (quá 10 phút).');
      }
      await new Promise((r) => setTimeout(r, 2500));

      let statusData;
      try {
        const statusRes = await fetch(`${this.workerUrl}/api/job/${jobId}`, { signal });
        if (!statusRes.ok) {
          throw new Error(`HTTP ${statusRes.status}`);
        }
        statusData = await statusRes.json();
        consecutivePollErrors = 0;
      } catch (pollErr) {
        if (pollErr.name === 'AbortError') throw pollErr;
        consecutivePollErrors++;
        if (consecutivePollErrors >= 5) {
          throw new Error(`Mất kết nối tới AI Worker (${pollErr.message})`);
        }
        if (typeof onProgress === 'function') {
          onProgress(`Đang kết nối lại Cloudflare (${consecutivePollErrors}/5)...`);
        }
        continue;
      }

      if (typeof onProgress === 'function' && statusData.progress) {
        onProgress(statusData.progress);
      }

      if (statusData.status === 'error') {
        throw new Error(statusData.error || 'Lỗi xử lý trên AI Worker');
      }
      if (statusData.status === 'done') {
        const fileRes = await fetch(`${this.workerUrl}/api/job/${jobId}/result`, { signal });
        if (!fileRes.ok) {
          throw new Error(`Không tải được video kết quả (${fileRes.status})`);
        }
        const videoBlob = await fileRes.blob();
        return {
          videoBlob,
          engineUsed: statusData.engine || queuedEngine || engine,
          durationSec: Number(statusData.duration) || 0
        };
      }
    }
  }
}

export const lipSyncClient = new LipSyncClient();
