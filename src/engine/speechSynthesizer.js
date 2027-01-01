// Clean Vietnamese Speech Synthesizer Engine with ElevenLabs AI Voice & Persistent IndexedDB Audio Cache

class AudioIndexedDB {
  constructor(dbName = 'dincox_audio_cache_db', storeName = 'elevenlabs_audio_blobs') {
    this.dbName = dbName;
    this.storeName = storeName;
    this.db = null;
  }

  async init() {
    if (this.db) return this.db;
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName);
        }
      };
      req.onsuccess = (e) => {
        this.db = e.target.result;
        resolve(this.db);
      };
      req.onerror = (e) => reject(e);
    });
  }

  async getAudioBlob(key) {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const store = tx.objectStore(this.storeName);
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch (e) {
      return null;
    }
  }

  async setAudioBlob(key, blob) {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        store.put(blob, key);
        tx.oncomplete = () => resolve(true);
        tx.onabort = tx.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }

  async clearAll() {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        store.clear();
        tx.oncomplete = () => resolve(true);
      });
    } catch (e) {
      return false;
    }
  }

  async getAllKeysAndBlobs() {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readonly');
        const store = tx.objectStore(this.storeName);
        const req = store.openCursor();
        const results = [];
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (cursor) {
            results.push({ key: cursor.key, blob: cursor.value });
            cursor.continue();
          } else {
            resolve(results);
          }
        };
        req.onerror = () => resolve([]);
      });
    } catch (e) {
      return [];
    }
  }

  async deleteKey(key) {
    try {
      const db = await this.init();
      return new Promise((resolve) => {
        const tx = db.transaction(this.storeName, 'readwrite');
        const store = tx.objectStore(this.storeName);
        store.delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (e) {
      return false;
    }
  }
}

export const audioCacheDB = new AudioIndexedDB();
export const vieNeuCacheDB = new AudioIndexedDB('dincox_vieneu_v3turbo', 'pcm48');

export class SpeechEngine {
  constructor() {
    this.synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    this.voices = [];
    this.isSpeaking = false;
    this.speechCounter = 0; // Incremental speech ID to prevent async race conditions
    this.activeUtterance = null; // Retain reference to prevent Chrome GC bug
    this.activeAudio = null; // ElevenLabs HTML5 Audio element
    this.onLipSyncCallback = null;
    this.onEndCallback = null;
    this.speechAnimFrame = null;
    this.simulatedVolume = 0;
    this.audioCache = new Map(); // Memory Cache

    // ElevenLabs Config
    this.elevenLabsConfig = {
      apiKey: '',
      voiceId: '21m00Tcm4TlvDq8ikWAM',
      modelId: 'eleven_multilingual_v2',
      enabled: false,
      confirmBeforeApiCall: true
    };
    this.sessionDeclinedApiCall = false;
    this.audioOutputHook = null; // Stream hook for recording / RTMP mixing

    this.initVoices();
  }

  setAudioOutputHook(fn) {
    this.audioOutputHook = typeof fn === 'function' ? fn : null;
  }

  setElevenLabsConfig({ apiKey, voiceId, modelId, enabled, confirmBeforeApiCall }) {
    if (apiKey !== undefined) this.elevenLabsConfig.apiKey = apiKey.trim();
    if (voiceId !== undefined) this.elevenLabsConfig.voiceId = voiceId.trim() || '21m00Tcm4TlvDq8ikWAM';
    if (modelId !== undefined) this.elevenLabsConfig.modelId = modelId.trim() || 'eleven_multilingual_v2';
    if (enabled !== undefined) this.elevenLabsConfig.enabled = !!enabled;
    if (confirmBeforeApiCall !== undefined) {
      this.elevenLabsConfig.confirmBeforeApiCall = !!confirmBeforeApiCall;
      if (confirmBeforeApiCall) {
        this.sessionDeclinedApiCall = false;
      }
    }
  }

  async fetchElevenLabsUserVoices(apiKey, filterVietnameseOnly = true) {
    const key = apiKey || this.elevenLabsConfig.apiKey;
    if (!key) return [];
    try {
      const res = await fetch('https://api.elevenlabs.io/v1/voices', {
        headers: { 'xi-api-key': key }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const allVoices = data.voices || [];

      if (!filterVietnameseOnly) return allVoices;

      return allVoices.filter(v => {
        const name = (v.name || '').toLowerCase();
        const category = (v.category || '').toLowerCase();
        const labels = JSON.stringify(v.labels || {}).toLowerCase();
        const verifiedLangs = JSON.stringify(v.verified_languages || []).toLowerCase();

        if (category.includes('cloned') || category.includes('generated') || category.includes('professional')) return true;
        if (name.includes('viet') || name.includes('vn') || labels.includes('vietnam') || verifiedLangs.includes('vi')) return true;

        return false;
      });
    } catch (err) {
      console.error("Failed to fetch user voices from ElevenLabs:", err);
      return [];
    }
  }

  async fetchElevenLabsVietnameseSharedVoices(apiKey) {
    const key = apiKey || this.elevenLabsConfig.apiKey;
    try {
      const headers = key ? { 'xi-api-key': key } : {};
      const res = await fetch('https://api.elevenlabs.io/v1/shared-voices?language=vi&page_size=30', { headers });
      if (!res.ok) return [];
      const data = await res.json();
      return data.voices || [];
    } catch (err) {
      console.warn("Could not fetch shared Vietnamese voices:", err);
      return [];
    }
  }

  initVoices() {
    this.preferredVoice = localStorage.getItem('dincox_preferred_voice') || 'auto';
    if (!this.synth) return;
    const load = () => {
      this.voices = this.synth.getVoices();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('speech_voices_loaded', { detail: this.voices }));
      }
    };
    load();
    if (this.synth.onvoiceschanged !== undefined) {
      this.synth.onvoiceschanged = load;
    }
  }

  setPreferredVoice(voiceName) {
    this.preferredVoice = voiceName || 'auto';
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem('dincox_preferred_voice', this.preferredVoice);
    }
  }

  getAvailableVoices() {
    if (this.synth && (!this.voices || !this.voices.length)) {
      this.voices = this.synth.getVoices();
    }
    return this.voices || [];
  }

  getVietnameseVoice(gender = 'female') {
    if (this.synth && (!this.voices || !this.voices.length)) {
      this.voices = this.synth.getVoices();
    }

    if (!this.voices || !this.voices.length) return null;

    // 0. Nếu người dùng chọn đích danh 1 giọng trong menu tùy chọn (không phải 'auto')
    if (this.preferredVoice && this.preferredVoice !== 'auto') {
      const explicit = this.voices.find(v => v.name === this.preferredVoice);
      if (explicit) return explicit;
    }

    // 1. Lọc tất cả các giọng Tiếng Việt
    const viVoices = this.voices.filter(v => {
      const l = (v.lang || '').toLowerCase();
      const n = (v.name || '').toLowerCase();
      return l.startsWith('vi') || l.includes('-vi') || l.includes('_vi') || 
             n.includes('vietnam') || n.includes('tiếng việt') || 
             n.includes('hoai') || n.includes('namminh');
    });

    if (viVoices.length > 0) {
      if (gender === 'male') {
        // Tìm giọng Nam trong danh sách tiếng Việt
        const maleVi = viVoices.find(v => {
          const n = v.name.toLowerCase();
          const cleanName = n.replace(/vietnam|vietnamese|tiếng việt/g, '');
          return n.includes('namminh') || n.includes('nam minh') || 
                 n.includes('minh') || n.includes('male') || /\bnam\b/i.test(cleanName);
        });
        if (maleVi) return maleVi;

        // Fallback nam: lấy giọng nào không chứa 'hoai' và không chứa 'an'
        const nonFemaleVi = viVoices.find(v => {
          const n = v.name.toLowerCase();
          return !n.includes('hoai') && !n.includes('an') && !n.includes('female');
        });
        if (nonFemaleVi) return nonFemaleVi;
      } else {
        // Tìm giọng Nữ trong danh sách tiếng Việt:
        // Khớp Hoài My (HoaiMy, Hoai My, Hoài My), An, nu, female...
        const femaleVi = viVoices.find(v => {
          const n = v.name.toLowerCase();
          return n.includes('hoai') || n.includes('my') || 
                 n.includes('female') || n.includes('nu') || n.includes('nữ') || 
                 n.includes('an') || n.includes('mai') || n.includes('linh');
        });
        if (femaleVi) return femaleVi;

        // Fallback nữ: lấy giọng nào không phải là Nam Minh / Male
        const nonMaleVi = viVoices.find(v => {
          const n = v.name.toLowerCase();
          return !n.includes('namminh') && !n.includes('nam minh');
        });
        if (nonMaleVi) return nonMaleVi;
      }
      return viVoices[0];
    }

    // Trình duyệt không có giọng Tiếng Việt nào
    if (!this._warnedNoVietnameseVoice) {
      this._warnedNoVietnameseVoice = true;
      console.warn("⚠️ Trình duyệt chưa có giọng đọc Tiếng Việt! Khuyên dùng: mở bằng Microsoft Edge (có sẵn giọng Hoài My & Nam Minh tiếng Việt mượt mà) hoặc cài gói Vietnamese Speech trong Windows Settings.");
      setTimeout(() => {
        const isChrome = navigator.userAgent.includes('Chrome') && !navigator.userAgent.includes('Edg');
        if (isChrome && !sessionStorage.getItem('dincox_dismiss_chrome_voice_tip')) {
          sessionStorage.setItem('dincox_dismiss_chrome_voice_tip', 'true');
          alert("💡 LƯU Ý VỀ GIỌNG ĐỌC TRÊN CHROME:\n\nGoogle Chrome trên máy bạn hiện chưa có Gói giọng đọc Tiếng Việt (chỉ có giọng tiếng Anh của Windows nên nghe bị lơ lớ).\n\n👉 GIẢI PHÁP TỐT NHẤT:\n1. Mở web bằng Microsoft Edge (có sẵn giọng MC Hoài My / Nam Minh tiếng Việt cực hay và mượt mà hoàn toàn miễn phí).\n2. Hoặc vào Windows Settings ➔ Time & Language ➔ Speech ➔ Add voices ➔ Thêm 'Vietnamese'.");
        }
      }, 500);
    }

    // Fallback thông minh nếu không có giọng Tiếng Việt
    if (gender === 'male') {
      const fallbackMale = this.voices.find(v => {
        const n = v.name.toLowerCase();
        return n.includes('david') || n.includes('mark') || n.includes('male') || n.includes('alex') || n.includes('george') || n.includes('james');
      });
      if (fallbackMale) return fallbackMale;
    } else {
      const fallbackFemale = this.voices.find(v => {
        const n = v.name.toLowerCase();
        return n.includes('zira') || n.includes('female') || n.includes('samantha') || n.includes('eva') || n.includes('susan') || n.includes('catherine') || n.includes('natural');
      });
      if (fallbackFemale) return fallbackFemale;
    }

    return null;
  }

  async speak(text, options = {}) {
    this.stop();

    const currentSpeechId = ++this.speechCounter;
    this.isSpeaking = true;

    const { pitch = 1.0, rate = 1.0, gender = 'female', onLipSync, onEnd } = options;
    this.onLipSyncCallback = onLipSync;
    this.onEndCallback = onEnd;

    if (this.vieNeuVoice) {
      const controller = this.vieNeuController = new AbortController();
      const animate = () => {
        if (controller.signal.aborted) return;
        this.simulatedVolume = 0.15 + Math.random() * 0.75;
        this.onLipSyncCallback?.(this.simulatedVolume);
        this.speechAnimFrame = requestAnimationFrame(animate);
      };
      let started = false;
      try {
        await this.playVieNeu({
          text: text.trim(), voice: this.vieNeuVoice, rate, signal: controller.signal,
          onProgress: options.onVieNeuProgress,
          onStart: () => { started = true; animate(); }
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        console.warn('VieNeu playback failed', error);
        controller.abort();
        if (!started) this.speakNative(text, pitch, rate, gender, currentSpeechId);
        else { this.stop(); onEnd?.(); }
        return;
      }
      if (!controller.signal.aborted) { this.stop(); onEnd?.(); }
      return;
    }

    // Option 1: ElevenLabs AI Voice
    if (this.elevenLabsConfig.enabled && this.elevenLabsConfig.apiKey) {
      const success = await this.speakElevenLabs(text, currentSpeechId);
      if (this.speechCounter !== currentSpeechId || !this.isSpeaking) return;
      if (success) return;
      console.warn("ElevenLabs TTS failed or cancelled, falling back to Native WebSpeech.");
    }

    if (this.speechCounter !== currentSpeechId || !this.isSpeaking) return;

    // Option 2: Fallback to Native Browser WebSpeech API
    this.speakNative(text, pitch, rate, gender, currentSpeechId);
  }

  async speakElevenLabs(text, speechId) {
    try {
      // Instantly silence any native browser WebSpeech synthesis
      if (this.synth) {
        try { this.synth.cancel(); } catch (e) {}
      }

      const { apiKey, voiceId, modelId } = this.elevenLabsConfig;
      const cacheKey = `${voiceId}_${modelId}_${text.trim()}`;

      let audioUrl = null;

      // 1. Check RAM Memory Cache
      if (this.audioCache && this.audioCache.has(cacheKey)) {
        console.log("⚡ [Memory Cache Hit] Reusing loaded ElevenLabs audio! 0 Credits used.");
        audioUrl = this.audioCache.get(cacheKey);
        if (this.onStatusCallback) {
          this.onStatusCallback({ isCache: true, source: 'RAM Memory Cache', costCredits: 0, text });
        }
      } else {
        // 2. Check Permanent IndexedDB Storage
        const storedBlob = await audioCacheDB.getAudioBlob(cacheKey);
        if (this.speechCounter !== speechId || !this.isSpeaking) return false;

        if (storedBlob) {
          console.log("💾 [IndexedDB Cache Hit] Restored saved ElevenLabs audio from Disk Cache! 0 Credits used.");
          audioUrl = URL.createObjectURL(storedBlob);
          this.audioCache.set(cacheKey, audioUrl);
          if (this.onStatusCallback) {
            this.onStatusCallback({ isCache: true, source: 'IndexedDB Disk Cache', costCredits: 0, text });
          }
        } else {
          // 3. Fetch from ElevenLabs API (If not cached)
          if (this.sessionDeclinedApiCall) {
            console.log("Bypassing ElevenLabs API call (User previously declined credit prompt). Falling back to native TTS.");
            return false;
          }

          if (this.elevenLabsConfig.confirmBeforeApiCall) {
            const cost = text.trim().length;
            const confirmMsg = `📡 [CẢNH BÁO TỐN CREDIT ELEVENLABS]\n\nCâu thoại này CHƯA CÓ trong bộ nhớ đệm (Cache) trên máy.\n\nSẽ cần khoảng ~${cost} Credit ElevenLabs để tạo tệp âm thanh mới cho câu thoại này.\n\n👉 Bạn có đồng ý gọi API ElevenLabs để tạo giọng AI không?\n(Nếu chọn Cancel / Hủy, hệ thống sẽ tự động phát bằng Giọng Mặc Định miễn phí cho các câu thoại chưa lưu mà KHÔNG HỎI LẠI nữa).`;
            const userAgreed = confirm(confirmMsg);
            if (!userAgreed) {
              console.log("User declined ElevenLabs API call for uncached text. Remembering choice for subsequent phrases.");
              this.sessionDeclinedApiCall = true;
              return false;
            }
          }

          if (this.speechCounter !== speechId || !this.isSpeaking) return false;

          console.log("📡 [API Request] Fetching new speech audio from ElevenLabs...");
          if (this.onStatusCallback) {
            this.onStatusCallback({ isCache: false, source: 'ElevenLabs API', costCredits: text.trim().length, text });
          }
          const response = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
            method: 'POST',
            headers: {
              'xi-api-key': apiKey,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              text,
              model_id: modelId,
              voice_settings: {
                stability: 0.5,
                similarity_boost: 0.75,
                use_speaker_boost: true
              }
            })
          });

          if (this.speechCounter !== speechId || !this.isSpeaking) return false;

          if (!response.ok) {
            let errDetail = `HTTP ${response.status}`;
            try {
              const errJson = await response.json();
              if (errJson.detail && errJson.detail.message) {
                errDetail = errJson.detail.message;
              } else if (errJson.message) {
                errDetail = errJson.message;
              }
            } catch (e) {}

            alert(`⚠️ Lỗi ElevenLabs API (${response.status}): ${errDetail}\n\nHệ thống sẽ tạm thời lùi về giọng đọc mặc định của trình duyệt.`);
            throw new Error(`ElevenLabs API ${response.status}: ${errDetail}`);
          }

          const audioBlob = await response.blob();
          if (this.speechCounter !== speechId || !this.isSpeaking) return false;

          audioUrl = URL.createObjectURL(audioBlob);

          // Save to RAM & Permanent IndexedDB Storage
          this.audioCache.set(cacheKey, audioUrl);
          await audioCacheDB.setAudioBlob(cacheKey, audioBlob);
        }
      }

      if (this.speechCounter !== speechId || !this.isSpeaking) return false;

      // Again, strictly silence native WebSpeech synth before starting HTML5 audio
      if (this.synth) {
        try { this.synth.cancel(); } catch (e) {}
      }

      const audio = new Audio(audioUrl);
      this.activeAudio = audio;

      // Route audio to recording / RTMP stream mixer if hook is registered
      if (typeof this.audioOutputHook === 'function') {
        try {
          this.audioOutputHook(audio);
        } catch (e) {
          console.warn("Audio output hook error:", e);
        }
      }

      const startTime = Date.now();

      const updateLipSync = () => {
        if (!this.isSpeaking || this.speechCounter !== speechId || !this.activeAudio) return;

        const elapsed = (Date.now() - startTime) / 1000;
        const vol = Math.max(0.15, Math.abs(Math.sin(elapsed * 14) * Math.cos(elapsed * 9) * 0.85 + Math.random() * 0.25));
        this.simulatedVolume = vol;

        if (this.onLipSyncCallback) {
          this.onLipSyncCallback(vol);
        }

        this.speechAnimFrame = requestAnimationFrame(updateLipSync);
      };

      audio.onended = () => {
        if (this.isSpeaking && this.speechCounter === speechId) {
          const callback = this.onEndCallback;
          this.stop();
          if (callback) callback();
        }
      };

      audio.onerror = (err) => {
        console.warn("ElevenLabs Audio playback error:", err);
        if (this.speechCounter === speechId) {
          this.stop();
        }
      };

      await audio.play();
      if (this.speechCounter !== speechId || !this.isSpeaking) {
        audio.pause();
        audio.src = '';
        return false;
      }

      updateLipSync();
      return true;
    } catch (err) {
      console.error("ElevenLabs TTS Exception:", err);
      return false;
    }
  }

  speakNative(text, pitch, rate, gender, speechId) {
    if (this.speechCounter !== speechId || !this.isSpeaking) return;

    // Ensure no ElevenLabs HTML5 Audio is playing
    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
        this.activeAudio.src = '';
      } catch (e) {}
      this.activeAudio = null;
    }

    let finalPitch = pitch;
    let finalRate = rate;
    if (gender === 'male') {
      finalPitch = Math.min(pitch, 0.8);
      finalRate = Math.min(rate, 0.95);
    } else {
      finalPitch = Math.max(pitch, 1.1);
      finalRate = Math.max(rate, 1.05);
    }

    const startTime = Date.now();
    const estDuration = Math.max(3000, (text.length * 75) / finalRate);
    const maxSafetyTimeout = estDuration + 3500;

    const updateLipSync = () => {
      if (!this.isSpeaking || this.speechCounter !== speechId) return;

      const elapsed = Date.now() - startTime;
      const isSynthDone = !this.synth || !this.synth.speaking;

      if ((elapsed >= estDuration && isSynthDone) || elapsed >= maxSafetyTimeout) {
        const callback = this.onEndCallback;
        this.stop();
        if (callback) callback();
        return;
      }

      const sec = elapsed / 1000;
      const vol = Math.max(0.15, Math.abs(Math.sin(sec * 14) * Math.cos(sec * 9) * 0.85 + Math.random() * 0.25));
      this.simulatedVolume = vol;

      if (this.onLipSyncCallback) {
        this.onLipSyncCallback(vol);
      }

      this.speechAnimFrame = requestAnimationFrame(updateLipSync);
    };

    if (this.synth) {
      try {
        this.synth.cancel();

        const utterance = new SpeechSynthesisUtterance(text);
        utterance.lang = 'vi-VN';
        utterance.pitch = finalPitch;
        utterance.rate = finalRate;

        const voice = this.getVietnameseVoice(gender);
        if (voice) {
          utterance.voice = voice;
        }

        utterance.onend = () => {
          if (this.isSpeaking && this.speechCounter === speechId) {
            const callback = this.onEndCallback;
            this.stop();
            if (callback) callback();
          }
        };

        utterance.onerror = (e) => {
          console.warn("Speech error:", e);
        };

        this.activeUtterance = utterance;
        this.synth.speak(utterance);

        if (this.resumeInterval) clearInterval(this.resumeInterval);
        this.resumeInterval = setInterval(() => {
          if (this.isSpeaking && this.speechCounter === speechId && this.synth && this.synth.speaking) {
            this.synth.pause();
            this.synth.resume();
          }
        }, 5000);
      } catch (err) {
        console.warn("SpeechSynthesis error:", err);
      }
    }

    updateLipSync();
  }

  stop() {
    this.vieNeuController?.abort();
    this.vieNeuController = null;
    this.speechCounter++; // Invalidate any pending async speech attempts
    this.isSpeaking = false;
    this.simulatedVolume = 0;
    this.activeUtterance = null;

    if (this.resumeInterval) {
      clearInterval(this.resumeInterval);
      this.resumeInterval = null;
    }

    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
        this.activeAudio.src = '';
      } catch (e) {}
      this.activeAudio = null;
    }

    if (this.synth) {
      try {
        this.synth.cancel();
      } catch (e) {}
    }

    if (this.speechAnimFrame) {
      cancelAnimationFrame(this.speechAnimFrame);
      this.speechAnimFrame = null;
    }

    if (this.onLipSyncCallback) {
      this.onLipSyncCallback(0);
    }
  }
}

export const speechEngine = new SpeechEngine();
