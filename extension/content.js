// content.js - 치지직 페이지 자막 오버레이, 메타데이터 추출 및 자동 오디오 스트리밍
(function () {
  if (typeof window.__chzzkAiSubtitleCleanup === "function") {
    try {
      window.__chzzkAiSubtitleCleanup();
    } catch (_) {}
  }

  let overlayEl = document.getElementById("chzzk-ai-subtitle-overlay");
  let prevLineEl = overlayEl ? overlayEl.querySelector(".chzzk-sub-prev") : null;
  let currLineEl = overlayEl ? overlayEl.querySelector(".chzzk-sub-curr") : null;
  let hideTimer = null;
  let currentUtteranceId = null;
  let currentUtteranceFinalized = false;
  let currentSentenceText = "";
  let prevSentenceText = "";

  // 자동 캡처 상태 변수
  let autoStartEnabled = true;
  let manuallyPausedOnTab = false;
  let autoPort = null;
  let autoReader = null;
  let autoStream = null;
  let capturedVideoEl = null;
  let capturedAudioTrack = null;
  let capturedVideoSrc = "";
  let capturedChannelId = "";
  let lastVideoCurrentTime = -1;
  let lastAudioFrameTime = 0;
  let detachVideoListeners = null;
  let lastObservedHref = window.location.href;
  let watcherTimer = null;
  let isStartingAuto = false;
  let isReattachingAudio = false;
  let isSyncingAuto = false;

  function findPlayerContainer() {
    if (document.fullscreenElement) {
      return document.fullscreenElement;
    }
    const videoEl = document.querySelector("video");
    if (videoEl) {
      const playerWrapper =
        videoEl.closest(".pzp-pc") ||
        videoEl.closest('[class*="live_chatting_player"]') ||
        videoEl.closest('[class*="player_layout"]') ||
        videoEl.parentElement;
      if (playerWrapper) {
        const computed = window.getComputedStyle(playerWrapper);
        if (computed.position === "static") {
          playerWrapper.style.position = "relative";
        }
        return playerWrapper;
      }
    }
    return document.body;
  }

  function makeDraggable(el) {
    if (el.dataset.dragBound === "1") return;
    el.dataset.dragBound = "1";

    let dragging = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origBottom = 0;

    el.addEventListener("mousedown", (e) => {
      dragging = true;
      el.style.cursor = "grabbing";
      startX = e.clientX;
      startY = e.clientY;
      const rect = el.getBoundingClientRect();
      const parentRect = (el.parentElement || document.body).getBoundingClientRect();
      origLeft = rect.left - parentRect.left + rect.width / 2;
      origBottom = parentRect.bottom - rect.bottom;
      e.preventDefault();
    });

    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      el.style.left = `${origLeft + dx}px`;
      el.style.bottom = `${Math.max(12, origBottom - dy)}px`;
    });

    window.addEventListener("mouseup", () => {
      if (dragging) {
        dragging = false;
        el.style.cursor = "grab";
      }
    });
  }

  function ensureOverlay() {
    const container = findPlayerContainer();
    if (!overlayEl) {
      overlayEl = document.createElement("div");
      overlayEl.id = "chzzk-ai-subtitle-overlay";
      overlayEl.innerHTML = `
        <div class="chzzk-sub-box">
          <span class="chzzk-sub-prev"></span>
          <span class="chzzk-sub-curr"></span>
        </div>
      `;
    }
    prevLineEl = overlayEl.querySelector(".chzzk-sub-prev");
    currLineEl = overlayEl.querySelector(".chzzk-sub-curr");
    makeDraggable(overlayEl);

    if (overlayEl.parentElement !== container) {
      container.appendChild(overlayEl);
      overlayEl.classList.toggle("is-body-fallback", container === document.body);
    }
    return overlayEl;
  }

  function showSubtitle(text, isStatus = false, isPartial = false, utteranceId = null) {
    ensureOverlay();

    if (isStatus) {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      currentUtteranceId = null;
      currentUtteranceFinalized = false;
      prevLineEl.textContent = "";
      prevLineEl.style.display = "none";
      currLineEl.classList.remove("is-partial");
      currLineEl.textContent = text;
    } else {
      if (utteranceId !== null && utteranceId !== undefined) {
        if (currentUtteranceId !== null && utteranceId < currentUtteranceId) {
          if (utteranceId === currentUtteranceId - 1 && isPartial) {
            return;
          }
          if (currentSentenceText) {
            prevSentenceText = currentSentenceText;
          }
          currentUtteranceId = utteranceId;
          currentUtteranceFinalized = !isPartial;
        } else if (utteranceId === currentUtteranceId && currentUtteranceFinalized && isPartial) {
          return;
        } else if (currentUtteranceId !== null && utteranceId > currentUtteranceId) {
          if (currentSentenceText) {
            prevSentenceText = currentSentenceText;
          }
          currentUtteranceId = utteranceId;
          currentUtteranceFinalized = !isPartial;
        } else if (currentUtteranceId === null) {
          currentUtteranceId = utteranceId;
          currentUtteranceFinalized = !isPartial;
        } else if (!isPartial) {
          currentUtteranceFinalized = true;
        }
      } else if (!isPartial && currentSentenceText && currentSentenceText !== text) {
        prevSentenceText = currentSentenceText;
      }

      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }

      currentSentenceText = text;

      if (prevSentenceText) {
        prevLineEl.textContent = prevSentenceText;
        prevLineEl.style.display = "block";
      } else {
        prevLineEl.textContent = "";
        prevLineEl.style.display = "none";
      }

      currLineEl.classList.toggle("is-partial", isPartial);
      currLineEl.textContent = isPartial ? `${text} …` : text;
    }

    overlayEl.classList.add("is-visible");

    hideTimer = setTimeout(() => {
      if (overlayEl) {
        overlayEl.classList.remove("is-visible");
      }
    }, 5500);
  }

  function hideSubtitleOverlay() {
    if (overlayEl) {
      overlayEl.classList.remove("is-visible");
    }
    currentUtteranceId = null;
    currentUtteranceFinalized = false;
    currentSentenceText = "";
    prevSentenceText = "";
  }

  function getChannelIdFromUrl() {
    const path = window.location.pathname || "";
    const match =
      path.match(/\/(?:live|video|channels)\/([a-f0-9]{32})/i) ||
      path.match(/([a-f0-9]{32})/i);
    return match ? match[1] : "";
  }

  function isLiveBroadcastUrl() {
    const path = window.location.pathname || "";
    return /^\/live\/[a-f0-9]{32}/i.test(path);
  }

  function parseDomUptimeSeconds() {
    const containers = document.querySelectorAll(
      '[class*="video_information"], [class*="live_information"], [class*="live_time"], [class*="uptime"], time'
    );
    const pattern = /(?:^|\s)(\d{1,2}):(\d{2}):(\d{2})(?:\s|$|스트리밍)/;
    for (const el of containers) {
      const text = (el.textContent || "").trim();
      if (!text || text.length > 60) continue;
      const m = text.match(pattern);
      if (m) {
        const h = parseInt(m[1], 10);
        const min = parseInt(m[2], 10);
        const s = parseInt(m[3], 10);
        return h * 3600 + min * 60 + s;
      }
    }
    return 0;
  }

  function extractDomMetadata() {
    const titleEl =
      document.querySelector('[class*="live_information_video_title"]') ||
      document.querySelector('[class*="video_information_title"]') ||
      document.querySelector('h2[class*="title"]') ||
      document.querySelector("h2");
    const streamerEl =
      document.querySelector('[class*="channel_name"]') ||
      document.querySelector('[class*="name_text"]') ||
      document.querySelector('[class*="video_information"] [class*="name"]') ||
      document.querySelector('[class*="live_information"] [class*="name"]');
    const categoryEl =
      document.querySelector('[class*="video_information_category"]') ||
      document.querySelector('[class*="live_information_category"]') ||
      document.querySelector('[class*="category"]');
    const ogTitle = document.querySelector('meta[property="og:title"]');

    const rawDocTitle = (document.title || "").replace(/\s*[-:]\s*(CHZZK|치지직).*$/i, "").trim();
    const domTitle = titleEl
      ? titleEl.textContent.trim()
      : (ogTitle && ogTitle.content ? ogTitle.content.trim() : rawDocTitle);
    const domStreamer = streamerEl ? streamerEl.textContent.trim() : "";
    const domCategory = categoryEl ? categoryEl.textContent.trim() : "";
    const uptimeSeconds = parseDomUptimeSeconds();

    return {
      channelId: getChannelIdFromUrl(),
      title: domTitle,
      streamer: domStreamer,
      category: domCategory,
      uptimeSeconds
    };
  }

  async function extractChzzkMetadata() {
    const dom = extractDomMetadata();
    const channelId = dom.channelId;
    let title = dom.title;
    let streamer = dom.streamer;
    let category = dom.category;
    let openDate = "";

    if (channelId) {
      for (const ver of ["v3", "v2", "v1"]) {
        try {
          const res = await fetch(
            `https://api.chzzk.naver.com/service/${ver}/channels/${channelId}/live-detail`,
            { credentials: "include" }
          );
          if (!res.ok) continue;
          const json = await res.json();
          const content = json && json.content;
          if (!content) continue;

          if (!openDate && content.openDate) {
            openDate = String(content.openDate).trim();
          }
          if (content.liveTitle) {
            title = String(content.liveTitle).trim();
          }
          if (content.channel && content.channel.channelName) {
            streamer = String(content.channel.channelName).trim();
          }
          if (content.liveCategoryValue || content.liveCategory) {
            category = String(content.liveCategoryValue || content.liveCategory).trim();
          }
          if (openDate) {
            break;
          }
        } catch (_) {}
      }
    }

    return {
      channelId,
      title,
      streamer,
      category,
      openDate,
      uptimeSeconds: dom.uptimeSeconds || 0
    };
  }

  function int16ToBase64(int16Arr) {
    const bytes = new Uint8Array(
      int16Arr.buffer,
      int16Arr.byteOffset,
      int16Arr.byteLength
    );
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function pickActiveAudioTrack(stream) {
    if (!stream) return null;
    const tracks = stream.getAudioTracks();
    if (!tracks || tracks.length === 0) return null;
    const liveEnabled = tracks.find(
      (t) => t.readyState === "live" && t.enabled
    );
    if (liveEnabled) return liveEnabled;
    const liveTrack = tracks.find((t) => t.readyState === "live");
    return liveTrack || null;
  }

  function clearVideoEventListeners() {
    if (typeof detachVideoListeners === "function") {
      try {
        detachVideoListeners();
      } catch (_) {}
      detachVideoListeners = null;
    }
  }

  function stopAudioReaderOnly() {
    clearVideoEventListeners();
    if (autoReader) {
      const r = autoReader;
      autoReader = null;
      try {
        r.cancel().catch(() => {});
      } catch (_) {}
    }
    autoStream = null;
    capturedAudioTrack = null;
    capturedVideoEl = null;
    capturedVideoSrc = "";
  }

  function stopAutoVideoCapture(hideOverlay = true) {
    stopAudioReaderOnly();
    if (autoPort) {
      const p = autoPort;
      autoPort = null;
      try {
        p.disconnect();
      } catch (_) {}
    }
    capturedChannelId = "";
    lastVideoCurrentTime = -1;
    lastAudioFrameTime = 0;
    isStartingAuto = false;
    isReattachingAudio = false;
    currentUtteranceId = null;
    currentUtteranceFinalized = false;

    if (hideOverlay) {
      hideSubtitleOverlay();
    }
  }

  function bindVideoLifecycleEvents(videoEl) {
    clearVideoEventListeners();
    if (!videoEl) return;

    const triggerSync = () => {
      syncAutoCaptureState();
    };
    const onPlaying = () => {
      lastAudioFrameTime = Date.now();
      syncAutoCaptureState();
    };
    const onResize = () => {
      if (overlayEl) {
        ensureOverlay();
      }
      syncAutoCaptureState();
    };
    const onEmptied = () => {
      stopAudioReaderOnly();
      syncAutoCaptureState();
    };

    videoEl.addEventListener("loadedmetadata", triggerSync);
    videoEl.addEventListener("emptied", onEmptied);
    videoEl.addEventListener("resize", onResize);
    videoEl.addEventListener("playing", onPlaying);

    detachVideoListeners = () => {
      videoEl.removeEventListener("loadedmetadata", triggerSync);
      videoEl.removeEventListener("emptied", onEmptied);
      videoEl.removeEventListener("resize", onResize);
      videoEl.removeEventListener("playing", onPlaying);
    };
  }

  function attachVideoAudioReader(videoEl, port) {
    if (!videoEl || !port || autoPort !== port) return false;
    if (videoEl.readyState < 1) return false;

    const captureFn = videoEl.captureStream || videoEl.mozCaptureStream;
    if (typeof captureFn !== "function") return false;

    const rawStream = captureFn.call(videoEl);
    const activeTrack = pickActiveAudioTrack(rawStream);
    if (!activeTrack) {
      return false;
    }

    // captureStream() 호출 직후 await 없이 즉시 MediaStreamTrackProcessor 연결
    const trackProcessor = new MediaStreamTrackProcessor({ track: activeTrack });
    const reader = trackProcessor.readable.getReader();

    autoReader = reader;
    autoStream = rawStream;
    capturedVideoEl = videoEl;
    capturedAudioTrack = activeTrack;
    capturedVideoSrc = videoEl.currentSrc || videoEl.src || "";
    lastVideoCurrentTime = videoEl.currentTime || 0;
    lastAudioFrameTime = Date.now();

    const onTrackEnded = () => {
      if (autoPort === port && capturedAudioTrack === activeTrack) {
        stopAudioReaderOnly();
        setTimeout(() => {
          syncAutoCaptureState();
        }, 100);
      }
    };
    activeTrack.addEventListener("ended", onTrackEnded, { once: true });

    bindVideoLifecycleEvents(videoEl);
    const prevDetach = detachVideoListeners;
    detachVideoListeners = () => {
      activeTrack.removeEventListener("ended", onTrackEnded);
      if (typeof prevDetach === "function") {
        prevDetach();
      }
    };

    const targetSampleRate = 16000;
    const outBuffer = new Int16Array(1024);
    let outIndex = 0;
    let resamplePos = 0.0;

    (async function readAudioFrames() {
      try {
        while (autoPort === port && autoReader === reader) {
          const { value: audioData, done } = await reader.read();
          if (done || !audioData) break;

          lastAudioFrameTime = Date.now();
          let ch0 = null;
          let ch1 = null;
          let sr = 48000;
          let frameCount = 0;

          try {
            sr = audioData.sampleRate;
            frameCount = audioData.numberOfFrames;
            const numChannels = audioData.numberOfChannels;

            if (frameCount > 0 && numChannels > 0) {
              const size0 = audioData.allocationSize({
                planeIndex: 0,
                format: "f32-planar"
              });
              const buf0 = new ArrayBuffer(size0);
              audioData.copyTo(buf0, { planeIndex: 0, format: "f32-planar" });
              ch0 = new Float32Array(buf0);

              if (numChannels > 1) {
                const size1 = audioData.allocationSize({
                  planeIndex: 1,
                  format: "f32-planar"
                });
                const buf1 = new ArrayBuffer(size1);
                audioData.copyTo(buf1, { planeIndex: 1, format: "f32-planar" });
                ch1 = new Float32Array(buf1);
              }
            }
          } finally {
            audioData.close();
          }

          if (!ch0 || frameCount === 0 || autoPort !== port || autoReader !== reader) {
            continue;
          }

          const ratio = sr / targetSampleRate;
          while (resamplePos < frameCount) {
            const idx = Math.floor(resamplePos);
            const sample = ch1 ? (ch0[idx] + ch1[idx]) * 0.5 : ch0[idx];
            const clamped = Math.max(-1.0, Math.min(1.0, sample));
            outBuffer[outIndex++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

            if (outIndex >= outBuffer.length) {
              try {
                port.postMessage({
                  type: "AUDIO_PCM",
                  pcmBase64: int16ToBase64(outBuffer)
                });
              } catch (_) {
                stopAutoVideoCapture(false);
                return;
              }
              outIndex = 0;
            }
            resamplePos += ratio;
          }
          resamplePos -= frameCount;
        }
      } catch (_) {
      } finally {
        try {
          reader.releaseLock();
        } catch (_) {}
        if (autoReader === reader) {
          stopAudioReaderOnly();
          if (
            autoPort === port &&
            autoStartEnabled &&
            !manuallyPausedOnTab &&
            isLiveBroadcastUrl()
          ) {
            setTimeout(() => {
              syncAutoCaptureState();
            }, 150);
          }
        }
      }
    })();

    return true;
  }

  async function startAutoVideoCapture() {
    if (isStartingAuto || autoPort) return true;
    if (!isLiveBroadcastUrl()) return false;
    if (typeof MediaStreamTrackProcessor !== "function") return false;

    const initialVideo = document.querySelector("video");
    if (!initialVideo || initialVideo.readyState < 1) {
      return false;
    }

    isStartingAuto = true;
    try {
      const stored = await chrome.storage.local.get("chzzkSubSettings");
      const settings = (stored && stored.chzzkSubSettings) || {};

      if (!isLiveBroadcastUrl()) {
        isStartingAuto = false;
        return false;
      }

      const videoEl = document.querySelector("video");
      if (!videoEl || videoEl.readyState < 1) {
        isStartingAuto = false;
        return false;
      }

      ensureOverlay();
      if (settings.fontSize) {
        overlayEl.style.setProperty("--chzzk-sub-font-size", `${settings.fontSize}px`);
      }

      const domMeta = extractDomMetadata();
      const channelId = domMeta.channelId || getChannelIdFromUrl();
      const initMeta = {
        ...domMeta,
        channelId,
        openDate: ""
      };

      const port = chrome.runtime.connect({ name: "chzzk-auto-stream" });
      autoPort = port;
      capturedChannelId = channelId;

      port.onMessage.addListener((msg) => {
        if (!msg) return;
        if (msg.type === "SHOW_SUBTITLE") {
          showSubtitle(
            msg.text,
            false,
            Boolean(msg.isPartial),
            msg.utteranceId ?? null
          );
        } else if (msg.type === "SUBTITLE_STATUS") {
          ensureOverlay();
          if (msg.fontSize) {
            overlayEl.style.setProperty("--chzzk-sub-font-size", `${msg.fontSize}px`);
          }
          showSubtitle(msg.text, true, false, null);
        } else if (msg.type === "UPDATE_STYLE") {
          ensureOverlay();
          if (msg.fontSize) {
            overlayEl.style.setProperty("--chzzk-sub-font-size", `${msg.fontSize}px`);
          }
        } else if (msg.type === "HIDE_SUBTITLE") {
          hideSubtitleOverlay();
        }
      });

      port.onDisconnect.addListener(() => {
        if (autoPort === port) {
          stopAutoVideoCapture(false);
        }
      });

      const attached = attachVideoAudioReader(videoEl, port);
      if (!attached) {
        stopAutoVideoCapture(false);
        return false;
      }

      port.postMessage({
        type: "INIT_STREAM",
        metadata: initMeta,
        settings
      });

      extractChzzkMetadata()
        .then((richMeta) => {
          if (autoPort === port && richMeta) {
            try {
              port.postMessage({
                type: "UPDATE_META",
                metadata: richMeta
              });
            } catch (_) {}
          }
        })
        .catch(() => {});

      isStartingAuto = false;
      return true;
    } catch (err) {
      stopAutoVideoCapture(false);
      isStartingAuto = false;
      return false;
    }
  }

  async function syncAutoCaptureState() {
    if (isSyncingAuto) return;
    isSyncingAuto = true;
    try {
      if (window.location.href !== lastObservedHref) {
        lastObservedHref = window.location.href;
        const newChannelId = getChannelIdFromUrl();
        if (newChannelId !== capturedChannelId || !isLiveBroadcastUrl()) {
          manuallyPausedOnTab = false;
          stopAutoVideoCapture(true);
        }
      }

      if (!isLiveBroadcastUrl()) {
        if (autoPort) {
          stopAutoVideoCapture(true);
        }
        return;
      }

      if (overlayEl) {
        const expectedContainer = findPlayerContainer();
        if (!overlayEl.isConnected || overlayEl.parentElement !== expectedContainer) {
          ensureOverlay();
        }
      }

      if (!autoStartEnabled || manuallyPausedOnTab) {
        return;
      }

      if (autoPort) {
        if (isReattachingAudio) {
          return;
        }
        const currentVideo = document.querySelector("video");
        if (!currentVideo || currentVideo.readyState < 1) {
          if (autoReader) {
            stopAudioReaderOnly();
          }
          return;
        }

        const currentSrc = currentVideo.currentSrc || currentVideo.src || "";
        const trackEnded =
          !capturedAudioTrack || capturedAudioTrack.readyState === "ended";
        const videoChanged = currentVideo !== capturedVideoEl;
        const srcChanged = Boolean(capturedVideoSrc && currentSrc !== capturedVideoSrc);

        let audioStalled = false;
        const isPlayingForward =
          !currentVideo.paused &&
          !currentVideo.ended &&
          currentVideo.readyState >= 2;
        if (isPlayingForward) {
          if (
            currentVideo.currentTime !== lastVideoCurrentTime &&
            lastAudioFrameTime > 0 &&
            Date.now() - lastAudioFrameTime > 2200
          ) {
            audioStalled = true;
          }
          lastVideoCurrentTime = currentVideo.currentTime;
        } else {
          lastAudioFrameTime = Date.now();
        }

        if (!autoReader || videoChanged || trackEnded || srcChanged || audioStalled) {
          isReattachingAudio = true;
          try {
            stopAudioReaderOnly();
            attachVideoAudioReader(currentVideo, autoPort);
          } finally {
            isReattachingAudio = false;
          }
        }
        return;
      }

      await startAutoVideoCapture();
    } finally {
      isSyncingAuto = false;
    }
  }

  async function initAutoWatcher() {
    try {
      const stored = await chrome.storage.local.get("chzzkSubSettings");
      const s = stored && stored.chzzkSubSettings;
      autoStartEnabled = !s || s.autoStart !== false;
      if (s && s.fontSize && overlayEl) {
        overlayEl.style.setProperty("--chzzk-sub-font-size", `${s.fontSize}px`);
      }
    } catch (_) {
      autoStartEnabled = true;
    }

    syncAutoCaptureState();
    watcherTimer = setInterval(syncAutoCaptureState, 1000);
  }

  function handleStorageChanged(changes, areaName) {
    if (areaName !== "local" || !changes.chzzkSubSettings) return;
    const newVal = changes.chzzkSubSettings.newValue || {};
    autoStartEnabled = newVal.autoStart !== false;
    if (newVal.fontSize && overlayEl) {
      overlayEl.style.setProperty("--chzzk-sub-font-size", `${newVal.fontSize}px`);
    }
    if (!autoStartEnabled && autoPort) {
      stopAutoVideoCapture(true);
    } else if (autoStartEnabled && !manuallyPausedOnTab && !autoPort && isLiveBroadcastUrl()) {
      startAutoVideoCapture();
    }
  }

  function handleFullscreenChange() {
    if (overlayEl) {
      ensureOverlay();
    }
  }

  function handlePageHide() {
    stopAutoVideoCapture(false);
  }

  function handleRuntimeMessage(message, sender, sendResponse) {
    if (message.type === "PING_SUBTITLE") {
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "GET_CHZZK_METADATA") {
      extractChzzkMetadata()
        .then((meta) => sendResponse(meta))
        .catch(() => sendResponse(extractDomMetadata()));
      return true;
    }

    if (message.type === "GET_AUTO_STATUS") {
      sendResponse({
        isCapturingAuto: Boolean(autoPort),
        manuallyPausedOnTab,
        isLive: isLiveBroadcastUrl()
      });
      return false;
    }

    if (message.type === "MANUAL_START_AUTO") {
      manuallyPausedOnTab = false;
      const startPromise =
        autoPort && !autoReader
          ? syncAutoCaptureState().then(() => Boolean(autoPort && autoReader))
          : startAutoVideoCapture();
      startPromise
        .then((ok) => sendResponse({ ok }))
        .catch(() => sendResponse({ ok: false }));
      return true;
    }

    if (message.type === "MANUAL_STOP_AUTO") {
      manuallyPausedOnTab = true;
      stopAutoVideoCapture(true);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === "SHOW_SUBTITLE") {
      showSubtitle(
        message.text,
        false,
        Boolean(message.isPartial),
        message.utteranceId ?? null
      );
      return false;
    }

    if (message.type === "SUBTITLE_STATUS") {
      ensureOverlay();
      if (message.fontSize) {
        overlayEl.style.setProperty("--chzzk-sub-font-size", `${message.fontSize}px`);
      }
      showSubtitle(message.text, true, false, null);
      return false;
    }

    if (message.type === "UPDATE_STYLE") {
      ensureOverlay();
      if (message.fontSize) {
        overlayEl.style.setProperty("--chzzk-sub-font-size", `${message.fontSize}px`);
      }
      return false;
    }

    if (message.type === "HIDE_SUBTITLE") {
      hideSubtitleOverlay();
      return false;
    }
  }

  document.addEventListener("fullscreenchange", handleFullscreenChange);
  window.addEventListener("pagehide", handlePageHide);
  window.addEventListener("beforeunload", handlePageHide);
  chrome.storage.onChanged.addListener(handleStorageChanged);
  chrome.runtime.onMessage.addListener(handleRuntimeMessage);

  initAutoWatcher();

  window.__chzzkAiSubtitleCleanup = function () {
    if (watcherTimer) {
      clearInterval(watcherTimer);
      watcherTimer = null;
    }
    stopAutoVideoCapture(false);
    document.removeEventListener("fullscreenchange", handleFullscreenChange);
    window.removeEventListener("pagehide", handlePageHide);
    window.removeEventListener("beforeunload", handlePageHide);
    try {
      chrome.storage.onChanged.removeListener(handleStorageChanged);
    } catch (_) {}
    try {
      chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
    } catch (_) {}
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };
})();
