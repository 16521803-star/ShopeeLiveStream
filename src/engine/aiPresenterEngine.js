// AI MC Presenter & Real Video Controller Engine

// Polyfill Canvas roundRect for browsers without native support
if (typeof window !== 'undefined' && typeof HTMLCanvasElement !== 'undefined') {
  if (CanvasRenderingContext2D && !CanvasRenderingContext2D.prototype.roundRect) {
    CanvasRenderingContext2D.prototype.roundRect = function(x, y, w, h, radii) {
      if (typeof radii === 'number') {
        radii = [radii, radii, radii, radii];
      } else if (!radii) {
        radii = [0, 0, 0, 0];
      } else if (!Array.isArray(radii)) {
        radii = [radii, radii, radii, radii];
      }
      const r0 = Math.min(Math.abs(w) / 2, Math.abs(h) / 2, radii[0] || 0);
      const r1 = Math.min(Math.abs(w) / 2, Math.abs(h) / 2, radii[1] || r0);
      const r2 = Math.min(Math.abs(w) / 2, Math.abs(h) / 2, radii[2] || r0);
      const r3 = Math.min(Math.abs(w) / 2, Math.abs(h) / 2, radii[3] || r1);

      this.moveTo(x + r0, y);
      this.lineTo(x + w - r1, y);
      this.quadraticCurveTo(x + w, y, x + w, y + r1);
      this.lineTo(x + w, y + h - r2);
      this.quadraticCurveTo(x + w, y + h, x + w - r2, y + h);
      this.lineTo(x + r3, y + h);
      this.quadraticCurveTo(x, y + h, x, y + h - r3);
      this.lineTo(x, y + r0);
      this.quadraticCurveTo(x, y, x + r0, y);
      this.closePath();
      return this;
    };
  }
}

export class AIPresenterEngine {
  constructor(presenterData) {
    this.presenter = presenterData;
    this.img = new Image();
    this.isLoaded = false;
    this.lipVolume = 0;
    this.gesturePhase = 0;
    this.headAngle = 0;
    this.breathPhase = 0;
    this.blinkTimer = 0;
    this.isBlinking = false;

    // Real MC Video Stream Support
    this.videoEl = null;
    this.nativeVideoEl = null;
    this.lipSyncVideoEl = null;
    this.isPlayingLipSync = false;
    this._lipSyncEndCb = null;
    this.isVideoLoaded = false;
    this.useRealVideo = false;
    this.currentVideoSrc = null;
    this.audioOnlyMode = false;

    this.loadAvatar(presenterData.avatar);
  }

  attachLipSyncVideo(el) {
    this.lipSyncVideoEl = el;
    if (this.lipSyncVideoEl) {
      this.lipSyncVideoEl.loop = false;
      this.lipSyncVideoEl.muted = false;
      this.lipSyncVideoEl.playsInline = true;
      this.lipSyncVideoEl.classList.add('hidden');
      this.lipSyncVideoEl.style.display = 'none';
    }
  }

  playLipSyncClip(blobUrl, { onEnd = null, onError = null, audioHook = null } = {}) {
    if (!blobUrl) return false;
    this.stopLipSyncClip(false);

    if (!this.lipSyncVideoEl) {
      const vid = document.createElement('video');
      vid.playsInline = true;
      vid.loop = false;
      vid.muted = false;
      this.lipSyncVideoEl = vid;
    }

    const vid = this.lipSyncVideoEl;
    if (typeof audioHook === 'function') {
      try { audioHook(vid); } catch (e) {}
    }

    this._lipSyncEndCb = onEnd;
    vid.loop = false;
    vid.muted = false;
    vid.onended = () => {
      const cb = this._lipSyncEndCb;
      this.stopLipSyncClip(false);
      if (typeof cb === 'function') cb();
    };
    vid.onerror = (err) => {
      console.warn("[AIPresenterEngine] Lip-sync clip error:", err);
      this.stopLipSyncClip(false);
      if (typeof onError === 'function') onError(err);
    };
    vid.oncanplay = () => {
      this.isPlayingLipSync = true;
      if (!this.audioOnlyMode && vid.parentElement) {
        vid.classList.remove('hidden');
        vid.style.display = 'block';
      }
      if (vid.paused) {
        vid.play().catch((err) => {
          console.warn("[AIPresenterEngine] Lip-sync video play failed:", err);
          this.stopLipSyncClip(false);
          if (typeof onError === 'function') onError(err);
        });
      }
    };

    vid.src = blobUrl;
    vid.currentTime = 0;
    vid.load();
    return true;
  }

  stopLipSyncClip(triggerEnd = false) {
    const cb = this._lipSyncEndCb;
    this._lipSyncEndCb = null;
    this.isPlayingLipSync = false;
    if (this.lipSyncVideoEl) {
      this.lipSyncVideoEl.onended = null;
      this.lipSyncVideoEl.onerror = null;
      this.lipSyncVideoEl.oncanplay = null;
      try {
        this.lipSyncVideoEl.pause();
      } catch (e) {}
      this.lipSyncVideoEl.classList.add('hidden');
      this.lipSyncVideoEl.style.display = 'none';
    }
    if (triggerEnd && typeof cb === 'function') {
      cb();
    }
  }

  attachNativeVideo(el) {
    this.nativeVideoEl = el;
    if (this.nativeVideoEl) {
      this.nativeVideoEl.muted = true;
      this.nativeVideoEl.loop = true;
      this.nativeVideoEl.playsInline = true;
      this.nativeVideoEl.autoplay = true;

      // In Audio-Only Mode, keep native video element hidden and paused
      if (this.audioOnlyMode) {
        this.nativeVideoEl.pause();
        this.nativeVideoEl.classList.add('hidden');
        this.nativeVideoEl.style.display = 'none';
        return;
      }

      // If video source was already set, hook it up to native video element immediately
      if (this.useRealVideo && this.currentVideoSrc) {
        if (this.nativeVideoEl.src !== this.currentVideoSrc) {
          this.nativeVideoEl.src = this.currentVideoSrc;
        }
        this.nativeVideoEl.classList.remove('hidden');
        this.nativeVideoEl.style.display = 'block';
        if (this.nativeVideoEl.paused) {
          this.nativeVideoEl.play().catch(() => {});
        }
      }
    }
  }

  setAudioOnlyMode(enabled) {
    this.audioOnlyMode = !!enabled;
    if (this.audioOnlyMode) {
      if (this.videoEl && this.videoEl !== this.nativeVideoEl) {
        this.videoEl.pause();
      }
      if (this.nativeVideoEl) {
        this.nativeVideoEl.pause();
        this.nativeVideoEl.classList.add('hidden');
        this.nativeVideoEl.style.display = 'none';
      }
    } else {
      if (this.useRealVideo) {
        if (this.nativeVideoEl) {
          this.nativeVideoEl.classList.remove('hidden');
          this.nativeVideoEl.style.display = 'block';
          if (this.nativeVideoEl.paused) {
            this.nativeVideoEl.play().catch(() => {});
          }
        } else if (this.videoEl) {
          this.videoEl.play().catch(() => {});
        }
      }
    }
  }

  loadAvatar(url) {
    this.isLoaded = false;
    const cleanUrl = (typeof url === 'string' && url.startsWith('/assets/')) ? '.' + url : url;
    this.img = new Image();
    this.img.crossOrigin = 'anonymous';
    this.img.src = cleanUrl;
    this.img.onload = () => {
      this.isLoaded = true;
    };
    this.img.onerror = () => {
      // Fallback without crossOrigin
      const fallbackImg = new Image();
      fallbackImg.src = cleanUrl;
      fallbackImg.onload = () => {
        this.img = fallbackImg;
        this.isLoaded = true;
      };
      fallbackImg.onerror = () => {
        this.isLoaded = false;
      };
    };
  }

  setPresenter(presenterData) {
    this.presenter = presenterData;
    if (presenterData.videoUrl) {
      this.loadVideoSource(presenterData.videoUrl);
    } else {
      this.useRealVideo = false;
      this.currentVideoSrc = null;
      if (this.videoEl && this.videoEl !== this.nativeVideoEl) {
        this.videoEl.pause();
      }
      if (this.nativeVideoEl) {
        this.nativeVideoEl.pause();
        this.nativeVideoEl.classList.add('hidden');
        this.nativeVideoEl.style.display = 'none';
      }
      this.loadAvatar(presenterData.avatar);
    }
  }

  loadVideoSource(urlOrBlob) {
    // Guard against null/empty/invalid src — would cause browser 404 request
    if (!urlOrBlob || typeof urlOrBlob !== 'string' || urlOrBlob.trim() === '') return;
    if (urlOrBlob.startsWith('idb:')) return; // IDB flag string — not a valid src

    // Skip reload if already playing the same source — avoids stutter on re-selection
    if (this.currentVideoSrc === urlOrBlob && this.videoEl && !this.videoEl.paused && this.isVideoLoaded) {
      return;
    }

    // Convert data-URLs to Blob URLs once and cache them in memory
    // Blob URLs decode much faster than re-parsing base64 on every product switch
    if (urlOrBlob.startsWith('data:')) {
      if (!AIPresenterEngine._blobUrlCache) AIPresenterEngine._blobUrlCache = new Map();
      if (AIPresenterEngine._blobUrlCache.has(urlOrBlob)) {
        const cachedBlobUrl = AIPresenterEngine._blobUrlCache.get(urlOrBlob);
        this._doLoadVideo(cachedBlobUrl, urlOrBlob);
        return;
      }
      // Convert base64 → Blob → Object URL (runs once per unique video)
      try {
        const parts = urlOrBlob.split(',');
        const mime = parts[0].match(/:(.*?);/)[1];
        const byteStr = atob(parts[1]);
        const arr = new Uint8Array(byteStr.length);
        for (let i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
        const blob = new Blob([arr], { type: mime });
        const blobUrl = URL.createObjectURL(blob);
        AIPresenterEngine._blobUrlCache.set(urlOrBlob, blobUrl);
        this._doLoadVideo(blobUrl, urlOrBlob);
      } catch (e) {
        this._doLoadVideo(urlOrBlob, urlOrBlob);
      }
      return;
    }

    this._doLoadVideo(urlOrBlob, urlOrBlob);
  }

  _doLoadVideo(src, originalSrc) {
    // Guard against null/empty src
    if (!src || typeof src !== 'string' || src.trim() === '') return;

    // If same src already loaded — just ensure playing (unless in Audio-Only Mode), no full reload
    if (this.currentVideoSrc === originalSrc && this.videoEl && this.isVideoLoaded) {
      if (!this.audioOnlyMode) {
        if (this.videoEl.paused) this.videoEl.play().catch(() => {});
        if (this.nativeVideoEl) {
          this.nativeVideoEl.classList.remove('hidden');
          this.nativeVideoEl.style.display = 'block';
          if (this.nativeVideoEl.paused) this.nativeVideoEl.play().catch(() => {});
        }
      }
      return;
    }

    if (this.videoEl && this.videoEl !== this.nativeVideoEl) {
      this.videoEl.pause();
      this.videoEl.remove();
    }

    this.isVideoLoaded = false;
    this.useRealVideo = true;
    this.currentVideoSrc = originalSrc;
    this.loopFrame = null;

    // Zero-Copy Native Hardware Pipeline:
    // When nativeVideoEl is attached, bind directly to DOM element for hardware decoding
    if (this.nativeVideoEl) {
      if (typeof src === 'string' && (src.startsWith('http://') || src.startsWith('https://'))) {
        this.nativeVideoEl.crossOrigin = 'anonymous';
      }
      this.nativeVideoEl.src = src;
      if (this.audioOnlyMode) {
        this.nativeVideoEl.pause();
        this.nativeVideoEl.classList.add('hidden');
        this.nativeVideoEl.style.display = 'none';
      } else {
        this.nativeVideoEl.classList.remove('hidden');
        this.nativeVideoEl.style.display = 'block';
      }
      this.videoEl = this.nativeVideoEl;
    } else {
      const video = document.createElement('video');
      // Only set crossOrigin for remote http/https URLs (NOT for local blob: or data: URIs!)
      if (typeof src === 'string' && (src.startsWith('http://') || src.startsWith('https://'))) {
        video.crossOrigin = 'anonymous';
      }
      video.src = src;
      video.loop = true;
      video.muted = true;
      video.playsInline = true;
      video.autoplay = !this.audioOnlyMode;
      video.preload = 'auto';
      this.videoEl = video;
    }

    const onReady = () => {
      this.isVideoLoaded = true;
      if (!this.audioOnlyMode && this.videoEl && this.videoEl.paused) {
        this.videoEl.play().catch(err => console.warn("Video play error:", err));
      }
    };

    this.videoEl.onloadeddata = onReady;
    this.videoEl.oncanplay = onReady;
    this.videoEl.onloadedmetadata = onReady;

    if (!this.audioOnlyMode) {
      this.videoEl.load();
    }
  }


  update(lipVolume = 0) {
    // Ultra-Low CPU Optimization:
    // When in Audio-Only Mode, Lip-Sync clip, or real MC video is playing, bypass expensive 2D avatar math
    if (this.audioOnlyMode || this.useRealVideo || this.isPlayingLipSync) {
      return;
    }

    this.lipVolume = lipVolume;
    this.breathPhase += 0.04;

    // Eye blinking timer for 2D avatar mode
    this.blinkTimer += 0.016;
    if (this.blinkTimer > 3.5) {
      this.isBlinking = true;
      if (this.blinkTimer > 3.7) {
        this.isBlinking = false;
        this.blinkTimer = 0;
      }
    }

    if (lipVolume > 0.1) {
      this.gesturePhase += 0.12;
      this.headAngle = Math.sin(this.gesturePhase) * 0.06;
    } else {
      this.headAngle = Math.sin(this.breathPhase * 0.6) * 0.02;
    }
  }

  // Native looping briefly seeks back to zero. Keep a video-only frame
  // across that boundary so the overlay can continue animating independently.
  drawLoopBoundary(video, ctx, x, y, width, height, nativeLayer) {
    const { duration, currentTime, videoWidth, videoHeight } = video;
    if (!video.loop || !Number.isFinite(duration) || duration <= 0) return false;
    const remaining = duration - currentTime;
    const tail = Math.min(0.35, duration * 0.3);
    const guard = Math.min(0.075, duration * 0.08);
    const ready = !video.seeking && video.readyState >= 2 && videoWidth && videoHeight;
    if (ready && remaining <= tail && remaining > guard) {
      const frame = this.loopFrame ??= document.createElement('canvas');
      const scale = Math.min(1, width / videoWidth, height / videoHeight);
      const w = Math.max(1, Math.round(videoWidth * scale));
      const h = Math.max(1, Math.round(videoHeight * scale));
      if (frame.width !== w) frame.width = w;
      if (frame.height !== h) frame.height = h;
      frame.getContext('2d').drawImage(video, 0, 0, w, h);
    }
    if (!this.loopFrame || (ready && remaining > guard && currentTime > guard)) return false;
    const frame = this.loopFrame;
    if (nativeLayer) {
      // Match object-fit: cover on the native Eco video layer.
      const scale = Math.max(width / frame.width, height / frame.height);
      const sw = width / scale;
      const sh = height / scale;
      ctx.drawImage(frame, (frame.width - sw) / 2, (frame.height - sh) / 2, sw, sh, x, y, width, height);
    } else {
      ctx.drawImage(frame, x, y, width, height);
    }
    return true;
  }

  render(ctx, x, y, width, height, forceBlit = false) {
    // Ultra-Low CPU Mode: Audio Only (Do not render video background or 2D avatar at all!)
    if (this.audioOnlyMode) {
      return;
    }

    // MODE C: Active AI Lip-Sync MP4 Clip for current speech stage
    if (this.isPlayingLipSync && this.lipSyncVideoEl && this.lipSyncVideoEl.readyState >= 2) {
      if (!forceBlit && this.lipSyncVideoEl.parentElement) {
        return; // Zero-Copy DOM layer displays lip-sync video directly behind canvas
      }
      ctx.save();
      try {
        ctx.drawImage(this.lipSyncVideoEl, x, y, width, height);
      } catch (err) {
        console.warn("Could not draw lip-sync frame:", err);
      }
      ctx.restore();
      return;
    }

    // MODE B: Real MC MP4 Video Stream
    if (this.useRealVideo) {
      const video = this.videoEl || this.nativeVideoEl;
      if (!video) return;
      if (video.paused) video.play().catch(() => {});
      const nativeLayer = this.nativeVideoEl && !forceBlit;
      try {
        if (this.drawLoopBoundary(video, ctx, x, y, width, height, nativeLayer)) return;
        if (!nativeLayer && video.readyState >= 2) {
          ctx.drawImage(video, x, y, width, height);
        }
      } catch (err) {
        console.warn("Could not draw video frame:", err);
      }
      return;
    }

    // MODE A: 2D Animated AI Avatar
    ctx.save();
    ctx.translate(x + width / 2, y + height / 2);

    // Expressive breathing, swaying & head nodding
    const swayX = Math.sin(this.breathPhase * 0.7) * 14;
    const breathY = Math.cos(this.breathPhase * 1.4) * 16;
    const talkBounce = this.lipVolume * 12;

    ctx.translate(swayX, breathY - talkBounce);
    ctx.rotate(this.headAngle);

    if (this.isLoaded) {
      ctx.drawImage(this.img, -width / 2, -height / 2, width, height);

      if (this.isBlinking) {
        ctx.save();
        ctx.fillStyle = '#1c2838';
        ctx.beginPath();
        ctx.ellipse(-45, -height * 0.2, 18, 8, 0, 0, Math.PI * 2);
        ctx.ellipse(45, -height * 0.2, 18, 8, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // Dynamic Animated Lip Sync Mouth Overlay
      if (this.lipVolume > 0.1) {
        const mouthY = -height * 0.05;
        const mouthW = 28 + this.lipVolume * 36;
        const mouthH = 10 + this.lipVolume * 32;

        ctx.save();
        ctx.fillStyle = '#3a0007';
        ctx.beginPath();
        ctx.ellipse(0, mouthY, mouthW / 2, mouthH / 2, 0, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.roundRect(-mouthW * 0.35, mouthY - mouthH * 0.35, mouthW * 0.7, mouthH * 0.3, 3);
        ctx.fill();

        ctx.fillStyle = '#e63946';
        ctx.beginPath();
        ctx.ellipse(0, mouthY + mouthH * 0.2, mouthW * 0.3, mouthH * 0.25, 0, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#c9184a';
        ctx.lineWidth = 3;
        ctx.stroke();
        ctx.restore();
      }
    } else {
      ctx.save();
      ctx.fillStyle = '#0f2038';
      ctx.beginPath();
      ctx.roundRect(-width / 2, -height / 2, width, height, 30);
      ctx.fill();

      ctx.fillStyle = '#e0a96d';
      ctx.beginPath();
      ctx.arc(0, -60, 110, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = '#E5A93C';
      ctx.beginPath();
      ctx.roundRect(-160, 60, 320, 240, 40);
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }
}
