// A suspended AudioContext freezes currentTime. Never skip speech based on wall time.
export function playVoiceBuffer({ context, buffer, rate, startAt = 0, mix, signal, onStart, onProgress, onBuffered, onState }) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let source, timer, start, offset = 0, restarts = 0;
    let done = false, stalled = false, lastClock = context.currentTime;
    let lastAdvance = performance.now(), lastResume = -Infinity;
    const position = () => Math.min(buffer.duration, offset + Math.max(0, context.currentTime - start) * rate);

    function release() {
      if (!source) return;
      source.onended = null;
      try { source.stop(); } catch {}
      source.disconnect();
    }

    function finish(error) {
      if (done) return;
      done = true;
      clearInterval(timer);
      signal.removeEventListener('abort', abort);
      context.removeEventListener('statechange', check);
      document.removeEventListener('visibilitychange', check);
      document.removeEventListener('pointerdown', unlock, true);
      document.removeEventListener('keydown', unlock, true);
      release();
      if (error) reject(error);
      else resolve();
    }

    function abort() { finish(signal.reason); }

    function unlock() {
      if (done || context.state === 'closed') return;
      if (context.state === 'running') {
        // Some audio devices report "running" while their clock is frozen.
        if (!stalled || performance.now() - lastResume < 3000) return;
        lastResume = performance.now();
        context.suspend().then(() => context.resume()).catch(() => {});
        return;
      }
      lastResume = performance.now();
      context.resume().catch(() => {}); // A browser may require another user gesture.
    }

    function check() {
      if (done) return;
      const now = performance.now();
      if (context.state === 'closed') return finish(Error('AudioContext closed'));
      if (context.currentTime !== lastClock) {
        lastClock = context.currentTime;
        lastAdvance = now;
      }
      const elapsed = position();
      // Some browsers lose the ended event after sleep or an output switch.
      if (elapsed >= buffer.duration) return finish();
      const paused = context.state !== 'running' || now - lastAdvance > 2000;
      if (paused !== stalled) {
        stalled = paused;
        onState?.(paused ? 'paused' : 'playing');
      }
      if (paused && now - lastResume >= 1500) unlock();
      if (!paused && context.currentTime >= start) onProgress?.(elapsed, buffer.duration);
    }

    function startSource() {
      source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = rate;
      source.connect(context.destination);
      source.connect(mix);
      start = Math.max(context.currentTime, startAt);
      source.onended = () => {
        if (done) return;
        const elapsed = position();
        if (buffer.duration - elapsed < 0.08) return finish();
        // An early end must not advance to a different product or repeat the intro.
        if (++restarts > 2) return finish(Error('VieNeu source stopped unexpectedly'));
        offset = elapsed;
        release();
        try { startSource(); } catch (error) { finish(error); }
      };
      source.start(start, offset);
    }

    try {
      startSource();
      signal.addEventListener('abort', abort, { once: true });
      context.addEventListener('statechange', check);
      document.addEventListener('visibilitychange', check);
      document.addEventListener('pointerdown', unlock, true);
      document.addEventListener('keydown', unlock, true);
      timer = setInterval(check, 200);
      onStart();
      check();
      onBuffered?.();
    } catch (error) {
      finish(error);
    }
  });
}
