(() => {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const frameRate = 30;
  const frameInterval = 1000 / frameRate;

  function mount(root) {
    if (!root || root.dataset.reelMounted === 'true') return;
    root.dataset.reelMounted = 'true';
    const video = root.querySelector('.marketplace-video');
    const canvas = root.querySelector('.marketplace-boomerang');
    const context = canvas?.getContext('2d', { alpha: false });
    if (!video || !canvas || !context) return;

    let destroyed = false;
    let recording = false;
    let width = 0;
    let height = 0;
    let videoFrameHandle = 0;
    let animationHandle = 0;
    let lastMediaTime = -1;
    let captureSequence = 0;
    let nextCommit = 0;
    let pendingCaptures = 0;
    let staged = new Map();
    let frames = [];
    let cache = new Map();
    const waiters = [];

    const prepareCanvas = () => {
      const sourceWidth = video.videoWidth;
      const sourceHeight = video.videoHeight;
      if (!sourceWidth || !sourceHeight) return false;
      const scale = Math.min(1, 960 / sourceWidth);
      width = Math.max(1, Math.round(sourceWidth * scale));
      height = Math.max(1, Math.round(sourceHeight * scale));
      canvas.width = width;
      canvas.height = height;
      return true;
    };

    function flushCaptures() {
      while (staged.has(nextCommit)) {
        const frame = staged.get(nextCommit);
        if (frame) frames.push(frame);
        staged.delete(nextCommit++);
      }
      if (!pendingCaptures) while (waiters.length) waiters.shift()();
    }

    function captureFrame() {
      if (destroyed || !recording || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      if (!width && !prepareCanvas()) return;
      let snapshot;
      try {
        snapshot = document.createElement('canvas');
        snapshot.width = width;
        snapshot.height = height;
        const snapshotContext = snapshot.getContext('2d', { alpha: false });
        snapshotContext.drawImage(video, 0, 0, width, height);
      } catch {
        return;
      }
      const sequence = captureSequence++;
      pendingCaptures++;
      try {
        snapshot.toBlob(blob => {
          staged.set(sequence, blob);
          pendingCaptures--;
          snapshot.width = 0;
          snapshot.height = 0;
          flushCaptures();
        }, 'image/webp', .76);
      } catch {
        staged.set(sequence, null);
        pendingCaptures--;
        snapshot.width = 0;
        snapshot.height = 0;
        flushCaptures();
      }
    }

    function requestNextVideoFrame() {
      if (destroyed || !recording || video.ended) return;
      if ('requestVideoFrameCallback' in video) {
        videoFrameHandle = video.requestVideoFrameCallback(() => {
          captureFrame();
          requestNextVideoFrame();
        });
      } else {
        const fallback = () => {
          if (destroyed || !recording || video.ended) return;
          if (video.currentTime - lastMediaTime >= 1 / frameRate) {
            lastMediaTime = video.currentTime;
            captureFrame();
          }
          videoFrameHandle = requestAnimationFrame(fallback);
        };
        videoFrameHandle = requestAnimationFrame(fallback);
      }
    }

    function waitForCaptures() {
      if (!pendingCaptures) return Promise.resolve();
      return new Promise(resolve => waiters.push(resolve));
    }

    async function bitmapAt(index) {
      if (cache.has(index)) return cache.get(index);
      const bitmap = await createImageBitmap(frames[index]);
      if (destroyed) {
        bitmap.close();
        return null;
      }
      cache.set(index, bitmap);
      while (cache.size > 4) {
        const oldest = cache.keys().next().value;
        const discarded = cache.get(oldest);
        cache.delete(oldest);
        discarded?.close();
      }
      return bitmap;
    }

    async function playBoomerang() {
      await waitForCaptures();
      if (destroyed) return;
      if (frames.length < 2) {
        video.hidden = false;
        video.loop = true;
        video.currentTime = 0;
        video.play().catch(() => { video.hidden = true; });
        return;
      }
      video.pause();
      video.hidden = true;
      canvas.hidden = false;
      let direction = -1;
      let index = frames.length - 1;
      const first = await bitmapAt(index);
      if (!first || destroyed) return;
      context.drawImage(first, 0, 0, width, height);
      index--;
      let lastDraw = 0;
      let drawing = false;

      const tick = now => {
        if (destroyed) return;
        animationHandle = requestAnimationFrame(tick);
        if (drawing || now - lastDraw < frameInterval) return;
        drawing = true;
        lastDraw = now;
        const requested = index;
        bitmapAt(requested).then(bitmap => {
          if (!bitmap || destroyed) return;
          context.drawImage(bitmap, 0, 0, width, height);
          index += direction;
          if (index <= 0) { index = 1; direction = 1; }
          else if (index >= frames.length - 1) { index = frames.length - 2; direction = -1; }
        }).catch(() => {}).finally(() => { drawing = false; });
      };
      animationHandle = requestAnimationFrame(tick);
    }

    function finishRecording() {
      if (!recording) return;
      recording = false;
      if (videoFrameHandle) {
        if ('cancelVideoFrameCallback' in video) video.cancelVideoFrameCallback(videoFrameHandle);
        else cancelAnimationFrame(videoFrameHandle);
      }
      playBoomerang().catch(() => { video.hidden = false; video.loop = true; video.play().catch(() => {}); });
    }

    const onError = () => {
      recording = false;
      video.hidden = true;
      canvas.hidden = true;
    };
    video.addEventListener('error', onError, { once: true });
    video.addEventListener('ended', finishRecording, { once: true });

    const start = () => {
      if (destroyed || recording || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      if (!prepareCanvas()) return;
      if (reducedMotion.matches) {
        video.pause();
        return;
      }
      recording = true;
      requestNextVideoFrame();
      video.play().catch(onError);
    };

    const observer = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        start();
      }
    }, { threshold: .15 }) : null;
    if (observer) observer.observe(root);
    else video.addEventListener('loadeddata', start, { once: true });
    video.addEventListener('loadeddata', start, { once: true });
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) start();

    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      recording = false;
      observer?.disconnect();
      if (videoFrameHandle) {
        if ('cancelVideoFrameCallback' in video) video.cancelVideoFrameCallback(videoFrameHandle);
        else cancelAnimationFrame(videoFrameHandle);
      }
      cancelAnimationFrame(animationHandle);
      video.pause();
      for (const bitmap of cache.values()) bitmap.close();
      cache.clear();
      frames = [];
      staged.clear();
      canvas.width = 0;
      canvas.height = 0;
    };
    window.addEventListener('pagehide', destroy, { once: true });
  }

  window.SyntraMarketReel = { mount };
})();
