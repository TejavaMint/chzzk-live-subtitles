// background.js - Service Worker (자동 서버 실행, 다중 탭 자동 스트리밍 및 30초 유예 하트비트)
const NATIVE_HOST_NAME = "com.chzzk.live_subtitles";
const DEFAULT_WS_URL = "ws://127.0.0.1:8765/ws";
const DEFAULT_HEALTH_URL = "http://127.0.0.1:8765/health";
const DEFAULT_HEARTBEAT_URL = "http://127.0.0.1:8765/heartbeat";
const HEARTBEAT_ALARM_NAME = "chzzk-live-heartbeat";

// tabCapture + Offscreen 세션 관리 (tabId -> { tabId, statusText })
const offscreenSessions = new Map();

// 자동 스트리밍 세션 관리 (tabId -> session)
const autoSessions = new Map();
const injectingTabs = new Set();
const injectingPromises = new Map();
let serverStartPromise = null;
let liveHeartbeatTimer = null;

const GREEN_ICON_PATHS = {
  16: "icons/icon-green-16.png",
  32: "icons/icon-green-32.png",
  48: "icons/icon-green-48.png",
  128: "icons/icon-green-128.png"
};

const GRAY_ICON_PATHS = {
  16: "icons/icon-gray-16.png",
  32: "icons/icon-gray-32.png",
  48: "icons/icon-gray-48.png",
  128: "icons/icon-gray-128.png"
};

function getActiveBroadcastCount() {
  const activeTabs = new Set([
    ...offscreenSessions.keys(),
    ...autoSessions.keys()
  ]);
  return activeTabs.size;
}

function updateActionIcon() {
  const isAnyActive = getActiveBroadcastCount() > 0;
  chrome.action
    .setIcon({ path: isAnyActive ? GREEN_ICON_PATHS : GRAY_ICON_PATHS })
    .catch(() => {});
}

function getTabState(tabId) {
  const off = tabId ? offscreenSessions.get(tabId) : null;
  const auto = tabId ? autoSessions.get(tabId) : null;
  const active = off || auto;
  const activeCount = getActiveBroadcastCount();
  if (active) {
    const channelId = auto
      ? (auto.metadata && auto.metadata.channelId) || ""
      : off.channelId || "";
    const streamer = auto
      ? (auto.metadata && auto.metadata.streamer) || ""
      : off.streamer || "";
    return {
      isCapturing: true,
      tabId,
      channelId,
      streamer,
      activeCount,
      statusText: active.statusText || "실시간 자막 작동 중"
    };
  }
  return {
    isCapturing: false,
    tabId: tabId || null,
    channelId: "",
    streamer: "",
    activeCount,
    statusText: "대기 중"
  };
}

async function isServerHealthy(healthUrl = DEFAULT_HEALTH_URL) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 700);
  try {
    const res = await fetch(healthUrl, { signal: controller.signal });
    return res.ok;
  } catch (_) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function getHttpBaseFromWs(wsUrl) {
  try {
    const u = new URL(wsUrl || "ws://127.0.0.1:8765/ws");
    const proto = u.protocol === "wss:" ? "https:" : "http:";
    return `${proto}//${u.host}`;
  } catch (_) {
    return "http://127.0.0.1:8765";
  }
}

async function triggerNativeServerLaunch() {
  return new Promise((resolve) => {
    try {
      const nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        try {
          nativePort.disconnect();
        } catch (_) {}
        resolve(ok);
      };
      nativePort.onMessage.addListener((msg) => {
        finish(Boolean(msg && msg.ok));
      });
      nativePort.onDisconnect.addListener(() => {
        if (chrome.runtime.lastError) {
          console.warn("[Chzzk Subtitle] Native Host:", chrome.runtime.lastError.message);
        }
        finish(false);
      });
      nativePort.postMessage({ action: "ensure_server" });
      setTimeout(() => finish(true), 3000);
    } catch (err) {
      console.warn("[Chzzk Subtitle] Native launch failed:", err);
      resolve(false);
    }
  });
}

async function getConfiguredServerUrl() {
  try {
    const stored = await chrome.storage.local.get("chzzkSubSettings");
    const s = stored && stored.chzzkSubSettings;
    if (s && typeof s.serverUrl === "string" && s.serverUrl.trim()) {
      return s.serverUrl.trim();
    }
  } catch (_) {}
  return DEFAULT_WS_URL;
}

async function ensureLocalServerRunning(wsUrl) {
  const effectiveUrl = wsUrl || (await getConfiguredServerUrl());
  const baseHttp = getHttpBaseFromWs(effectiveUrl);
  const healthUrl = `${baseHttp}/health`;
  if (await isServerHealthy(healthUrl)) {
    return true;
  }

  if (serverStartPromise) {
    return serverStartPromise;
  }

  serverStartPromise = (async () => {
    try {
      await triggerNativeServerLaunch();
      for (let i = 0; i < 70; i++) {
        if (await isServerHealthy(healthUrl)) {
          return true;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return false;
    } finally {
      serverStartPromise = null;
    }
  })();

  return serverStartPromise;
}

async function ensureOffscreenDocument() {
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"]
  });
  if (existingContexts.length > 0) {
    return;
  }
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    reasons: ["USER_MEDIA"],
    justification: "치지직 탭 오디오 스트림을 캡처하여 로컬 Whisper 서버로 전송합니다."
  });
}

function extractChannelIdFromUrl(url) {
  if (!url) return "";
  const match =
    url.match(/\/(?:live|video|channels)\/([a-f0-9]{32})/i) ||
    url.match(/([a-f0-9]{32})/i);
  return match ? match[1] : "";
}

async function ensureContentScript(tabId) {
  if (!tabId) return false;
  if (autoSessions.has(tabId)) {
    return true;
  }
  if (injectingPromises.has(tabId)) {
    return injectingPromises.get(tabId);
  }

  const job = (async () => {
    try {
      const ping = await chrome.tabs.sendMessage(tabId, { type: "PING_SUBTITLE" });
      if (ping && ping.ok) return true;
    } catch (_) {}

    if (autoSessions.has(tabId)) {
      return true;
    }

    injectingTabs.add(tabId);
    try {
      try {
        await chrome.scripting.insertCSS({
          target: { tabId },
          files: ["content.css"]
        });
      } catch (_) {}

      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"]
      });
      return true;
    } catch (_) {
      return false;
    } finally {
      injectingTabs.delete(tabId);
    }
  })();

  injectingPromises.set(tabId, job);
  try {
    return await job;
  } finally {
    injectingPromises.delete(tabId);
  }
}

async function scrapeDomDirectly(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const path = window.location.pathname || "";
        const idMatch =
          path.match(/\/(?:live|video|channels)\/([a-f0-9]{32})/i) ||
          path.match(/([a-f0-9]{32})/i);
        const channelId = idMatch ? idMatch[1] : "";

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

        const rawDocTitle = (document.title || "")
          .replace(/\s*[-:]\s*(CHZZK|치지직).*$/i, "")
          .trim();

        let uptimeSeconds = 0;
        const timeContainers = document.querySelectorAll(
          '[class*="video_information"], [class*="live_information"], [class*="live_time"], [class*="uptime"], time'
        );
        const timePattern = /(?:^|\s)(\d{1,2}):(\d{2}):(\d{2})(?:\s|$|스트리밍)/;
        for (const el of timeContainers) {
          const t = (el.textContent || "").trim();
          if (!t || t.length > 60) continue;
          const m = t.match(timePattern);
          if (m) {
            uptimeSeconds =
              parseInt(m[1], 10) * 3600 +
              parseInt(m[2], 10) * 60 +
              parseInt(m[3], 10);
            break;
          }
        }

        return {
          channelId,
          title: titleEl
            ? titleEl.textContent.trim()
            : ogTitle && ogTitle.content
              ? ogTitle.content.trim()
              : rawDocTitle,
          streamer: streamerEl ? streamerEl.textContent.trim() : "",
          category: categoryEl ? categoryEl.textContent.trim() : "",
          uptimeSeconds
        };
      }
    });
    return (results && results[0] && results[0].result) || {};
  } catch (_) {
    return {};
  }
}

async function fetchChzzkApiFromWorker(channelId) {
  const result = {
    title: "",
    streamer: "",
    category: "",
    openDate: ""
  };
  if (!channelId) return result;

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

      if (!result.openDate && content.openDate) {
        result.openDate = String(content.openDate).trim();
      }
      if (!result.title && content.liveTitle) {
        result.title = String(content.liveTitle).trim();
      }
      if (!result.streamer && content.channel && content.channel.channelName) {
        result.streamer = String(content.channel.channelName).trim();
      }
      if (!result.category && (content.liveCategoryValue || content.liveCategory)) {
        result.category = String(
          content.liveCategoryValue || content.liveCategory
        ).trim();
      }
      if (result.openDate && result.streamer && result.title) {
        return result;
      }
      if (result.openDate) {
        break;
      }
    } catch (_) {}
  }

  if (!result.title || !result.openDate) {
    for (const ver of ["v2", "v1"]) {
      try {
        const res = await fetch(
          `https://api.chzzk.naver.com/service/${ver}/channels/${channelId}/live-status`,
          { credentials: "include" }
        );
        if (!res.ok) continue;
        const json = await res.json();
        const content = json && json.content;
        if (!content) continue;
        if (!result.title && content.liveTitle) {
          result.title = String(content.liveTitle).trim();
        }
        if (!result.openDate && content.openDate) {
          result.openDate = String(content.openDate).trim();
        }
        if (!result.category && (content.liveCategoryValue || content.liveCategory)) {
          result.category = String(
            content.liveCategoryValue || content.liveCategory
          ).trim();
        }
        break;
      } catch (_) {}
    }
  }

  if (!result.streamer) {
    try {
      const res = await fetch(
        `https://api.chzzk.naver.com/service/v1/channels/${channelId}`,
        { credentials: "include" }
      );
      if (res.ok) {
        const json = await res.json();
        const content = json && json.content;
        if (content && content.channelName) {
          result.streamer = String(content.channelName).trim();
        }
      }
    } catch (_) {}
  }

  return result;
}

async function fetchTabMetadata(tabId, skipEnsure = false) {
  let tabUrl = "";
  let tabTitle = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    tabUrl = tab.url || "";
    tabTitle = (tab.title || "").replace(/\s*[-:]\s*(CHZZK|치지직).*$/i, "").trim();
  } catch (_) {}

  if (!skipEnsure) {
    await ensureContentScript(tabId);
  }

  const domMeta = await scrapeDomDirectly(tabId);
  const channelId = domMeta.channelId || extractChannelIdFromUrl(tabUrl);
  const apiMeta = await fetchChzzkApiFromWorker(channelId);

  let msgMeta = {};
  if (!apiMeta.openDate || !apiMeta.streamer || !apiMeta.title) {
    try {
      msgMeta =
        (await chrome.tabs.sendMessage(tabId, {
          type: "GET_CHZZK_METADATA"
        })) || {};
    } catch (_) {}
  }

  return {
    channelId: channelId || msgMeta.channelId || "",
    streamer: apiMeta.streamer || msgMeta.streamer || domMeta.streamer || "",
    title: apiMeta.title || msgMeta.title || domMeta.title || tabTitle || "",
    category: apiMeta.category || msgMeta.category || domMeta.category || "",
    openDate: apiMeta.openDate || msgMeta.openDate || "",
    uptimeSeconds: msgMeta.uptimeSeconds || domMeta.uptimeSeconds || 0
  };
}

function getChannelCustomPrompt(settings, channelId) {
  if (
    channelId &&
    settings &&
    settings.channelPrompts &&
    typeof settings.channelPrompts[channelId] === "string"
  ) {
    return settings.channelPrompts[channelId].trim();
  }
  return ((settings && settings.customPrompt) || "").trim();
}

function buildCombinedPrompt(metadata, customPrompt) {
  return [
    metadata.streamer,
    metadata.category,
    metadata.title,
    customPrompt
  ]
    .filter(Boolean)
    .join(", ");
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function sendConfigToAutoSession(session) {
  if (!session || !session.ws || session.ws.readyState !== WebSocket.OPEN) {
    return;
  }
  const s = session.settings || {};
  const m = session.metadata || {};
  const channelId = m.channelId || "";
  const customPrompt = getChannelCustomPrompt(s, channelId);
  const prompt = buildCombinedPrompt(m, customPrompt);
  session.ws.send(
    JSON.stringify({
      type: "config",
      language: s.language || "ko",
      vad_threshold: Number(s.vadThreshold || 0.5),
      stream_partial: s.streamPartial !== false,
      initial_prompt: prompt,
      custom_prompt: customPrompt,
      category: m.category || "",
      channel_id: channelId,
      streamer_name: m.streamer || "",
      broadcast_title: m.title || "",
      open_date: m.openDate || "",
      uptime_seconds: Number(m.uptimeSeconds || 0)
    })
  );
}

function postToAutoPort(session, payload) {
  if (!session || session.stopped || !session.port) return;
  try {
    session.port.postMessage(payload);
  } catch (_) {}
}

function cleanupAutoSession(tabId, expectedSession = null) {
  const session = autoSessions.get(tabId);
  if (!session) return;
  if (expectedSession && session !== expectedSession) return;

  session.stopped = true;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.pingTimer) {
    clearInterval(session.pingTimer);
    session.pingTimer = null;
  }
  if (session.ws) {
    const ws = session.ws;
    session.ws = null;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch (_) {}
  }
  autoSessions.delete(tabId);
  updateActionIcon();
}

async function connectAutoSessionWebSocket(session) {
  if (session.stopped) return;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }

  const serverUrl =
    (session.settings && session.settings.serverUrl) || "ws://127.0.0.1:8765/ws";

  session.statusText = "로컬 서버 자동 실행 중...";
  postToAutoPort(session, {
    type: "SUBTITLE_STATUS",
    text: "로컬 자막 서버 준비 중...",
    fontSize: (session.settings && session.settings.fontSize) || 24
  });

  const serverReady = await ensureLocalServerRunning(serverUrl);
  if (session.stopped) return;

  if (!serverReady) {
    session.statusText = "서버 실행 실패 (register_auto_start.bat 확인)";
    postToAutoPort(session, {
      type: "SUBTITLE_STATUS",
      text: "로컬 서버 시작 실패 - register_auto_start.bat 실행 여부를 확인하세요."
    });
    session.reconnectTimer = setTimeout(() => {
      connectAutoSessionWebSocket(session);
    }, 3000);
    return;
  }

  // 메타데이터에 openDate나 스트리머명이 빠졌으면 워커 API로 보강
  if (
    !session.metadata ||
    !session.metadata.openDate ||
    !session.metadata.streamer ||
    !session.metadata.title
  ) {
    try {
      const freshMeta = await fetchTabMetadata(session.tabId, true);
      if (session.stopped) return;
      session.metadata = {
        ...(session.metadata || {}),
        ...freshMeta,
        channelId: freshMeta.channelId || (session.metadata && session.metadata.channelId) || "",
        streamer: freshMeta.streamer || (session.metadata && session.metadata.streamer) || "",
        title: freshMeta.title || (session.metadata && session.metadata.title) || "",
        category: freshMeta.category || (session.metadata && session.metadata.category) || "",
        openDate: freshMeta.openDate || (session.metadata && session.metadata.openDate) || "",
        uptimeSeconds: freshMeta.uptimeSeconds || (session.metadata && session.metadata.uptimeSeconds) || 0
      };
    } catch (_) {}
  }

  if (session.ws) {
    try {
      session.ws.onopen = null;
      session.ws.onmessage = null;
      session.ws.onerror = null;
      session.ws.onclose = null;
      session.ws.close();
    } catch (_) {}
    session.ws = null;
  }

  let ws;
  try {
    session.connectedServerUrl = serverUrl;
    ws = new WebSocket(serverUrl);
    ws.binaryType = "arraybuffer";
    session.ws = ws;
  } catch (err) {
    session.statusText = "서버 주소 오류";
    return;
  }

  ws.onopen = () => {
    if (session.stopped || session.ws !== ws) return;
    session.statusText = "실시간 자동 자막 작동 중";
    sendConfigToAutoSession(session);

    if (session.pingTimer) clearInterval(session.pingTimer);
    session.pingTimer = setInterval(() => {
      if (session.ws && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 15000);
  };

  ws.onmessage = (event) => {
    if (session.stopped || session.ws !== ws) return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === "subtitle" && data.text) {
        postToAutoPort(session, {
          type: "SHOW_SUBTITLE",
          text: data.text,
          isPartial: Boolean(data.is_partial),
          utteranceId: data.utterance_id
        });
      } else if (data.type === "status" && data.message) {
        session.statusText = data.message;
        postToAutoPort(session, {
          type: "SUBTITLE_STATUS",
          text: data.message,
          fontSize: (session.settings && session.settings.fontSize) || 24
        });
      }
    } catch (_) {}
  };

  ws.onerror = () => {};

  ws.onclose = () => {
    if (session.pingTimer) {
      clearInterval(session.pingTimer);
      session.pingTimer = null;
    }
    if (session.stopped || session.ws !== ws) return;
    session.ws = null;
    session.statusText = "로컬 서버 재연결 중...";
    postToAutoPort(session, {
      type: "SUBTITLE_STATUS",
      text: "로컬 서버 재연결 중..."
    });
    session.reconnectTimer = setTimeout(() => {
      connectAutoSessionWebSocket(session);
    }, 2000);
  };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "chzzk-auto-stream") return;
  const tabId = port.sender && port.sender.tab && port.sender.tab.id;
  if (!tabId) {
    port.disconnect();
    return;
  }

  // 동일 탭에 기존 자동 세션이 있으면 정리
  cleanupAutoSession(tabId);

  const session = {
    tabId,
    port,
    ws: null,
    connectedServerUrl: "",
    settings: {},
    metadata: {},
    statusText: "자동 자막 초기화 중...",
    stopped: false,
    reconnectTimer: null,
    pingTimer: null
  };
  autoSessions.set(tabId, session);

  port.onMessage.addListener((msg) => {
    if (!msg || session.stopped) return;
    if (msg.type === "INIT_STREAM") {
      session.settings = msg.settings || {};
      session.metadata = msg.metadata || {};
      updateActionIcon();
      connectAutoSessionWebSocket(session);
      syncLiveTabHeartbeat();
    } else if (msg.type === "AUDIO_PCM") {
      if (session.ws && session.ws.readyState === WebSocket.OPEN && msg.pcmBase64) {
        const bytes = base64ToUint8Array(msg.pcmBase64);
        session.ws.send(bytes.buffer);
      }
    } else if (msg.type === "UPDATE_META") {
      const next = msg.metadata || {};
      const prev = session.metadata || {};
      session.metadata = {
        ...prev,
        ...next,
        channelId: next.channelId || prev.channelId || "",
        streamer: next.streamer || prev.streamer || "",
        title: next.title || prev.title || "",
        category: next.category || prev.category || "",
        openDate: next.openDate || prev.openDate || "",
        uptimeSeconds: next.uptimeSeconds || prev.uptimeSeconds || 0
      };
      sendConfigToAutoSession(session);
    }
  });

  port.onDisconnect.addListener(() => {
    cleanupAutoSession(tabId, session);
    syncLiveTabHeartbeat();
  });
});

async function sendServerHeartbeat(wsUrl) {
  try {
    const effectiveUrl = wsUrl || (await getConfiguredServerUrl());
    const heartbeatUrl = `${getHttpBaseFromWs(effectiveUrl)}/heartbeat`;
    await fetch(heartbeatUrl, { method: "POST" });
  } catch (_) {}
}

async function syncLiveTabHeartbeat() {
  let liveTabs = [];
  try {
    liveTabs = await chrome.tabs.query({ url: "https://chzzk.naver.com/live/*" });
  } catch (_) {}

  if (liveTabs.length > 0) {
    const wsUrl = await getConfiguredServerUrl();
    sendServerHeartbeat(wsUrl);
    if (chrome.alarms && chrome.alarms.create) {
      chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: 0.5 });
    }
    if (!liveHeartbeatTimer) {
      liveHeartbeatTimer = setInterval(async () => {
        try {
          const tabs = await chrome.tabs.query({ url: "https://chzzk.naver.com/live/*" });
          if (tabs.length === 0) {
            clearInterval(liveHeartbeatTimer);
            liveHeartbeatTimer = null;
            if (chrome.alarms && chrome.alarms.clear) {
              chrome.alarms.clear(HEARTBEAT_ALARM_NAME).catch(() => {});
            }
            return;
          }
          sendServerHeartbeat();
        } catch (_) {}
      }, 10000);
    }

    // autoStart 설정이 켜져 있으면 치지직 라이브 탭 열릴 때 미리 서버 웜업 및 미연결 탭 재주입
    let autoStartEnabled = true;
    try {
      const stored = await chrome.storage.local.get("chzzkSubSettings");
      const s = stored && stored.chzzkSubSettings;
      autoStartEnabled = !s || s.autoStart !== false;
    } catch (_) {}

    if (autoStartEnabled) {
      ensureLocalServerRunning(wsUrl);
      for (const tab of liveTabs) {
        if (
          tab.id &&
          tab.status === "complete" &&
          !autoSessions.has(tab.id) &&
          !offscreenSessions.has(tab.id) &&
          !injectingTabs.has(tab.id)
        ) {
          ensureContentScript(tab.id);
        }
      }
    }
  } else {
    if (liveHeartbeatTimer) {
      clearInterval(liveHeartbeatTimer);
      liveHeartbeatTimer = null;
    }
    if (chrome.alarms && chrome.alarms.clear) {
      chrome.alarms.clear(HEARTBEAT_ALARM_NAME).catch(() => {});
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "GET_STATE") {
    sendResponse(getTabState(message.tabId));
    return false;
  }

  if (message.type === "START_CAPTURE") {
    (async () => {
      const tabId = message.tabId;
      try {
        const settings = message.settings || {};

        await ensureLocalServerRunning(settings.serverUrl);
        await ensureContentScript(tabId);

        if (offscreenSessions.has(tabId)) {
          await stopOffscreenForTab(tabId);
        }

        // 1) 우선 페이지 내 자동(<video>) 캡처 시도
        let autoStarted = false;
        try {
          const autoRes = await chrome.tabs.sendMessage(tabId, {
            type: "MANUAL_START_AUTO"
          });
          autoStarted = Boolean(autoRes && autoRes.ok);
        } catch (_) {}

        if (autoStarted) {
          sendResponse({
            ok: true,
            state: getTabState(tabId)
          });
          return;
        }

        // 2) 폴백: 해당 탭만 tabCapture + Offscreen 방식으로 실행 (다른 탭 세션 유지)
        if (autoSessions.has(tabId)) {
          try {
            await chrome.tabs.sendMessage(tabId, { type: "MANUAL_STOP_AUTO" });
          } catch (_) {}
          cleanupAutoSession(tabId);
        }

        const metadata = await fetchTabMetadata(tabId);
        const channelPrompt = getChannelCustomPrompt(settings, metadata.channelId);
        const combinedPrompt = buildCombinedPrompt(metadata, channelPrompt);

        await ensureOffscreenDocument();

        const streamId = await chrome.tabCapture.getMediaStreamId({
          targetTabId: tabId
        });

        const res = await chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_START",
          tabId,
          streamId,
          settings: {
            ...settings,
            channelId: metadata.channelId || "",
            streamer: metadata.streamer || "",
            category: metadata.category || "",
            broadcastTitle: metadata.title || "",
            openDate: metadata.openDate || "",
            uptimeSeconds: metadata.uptimeSeconds || 0,
            customPrompt: channelPrompt,
            initialPrompt: combinedPrompt
          }
        });

        if (!res || !res.ok) {
          throw new Error((res && res.error) || "오프스크린 오디오 캡처 시작 실패");
        }

        offscreenSessions.set(tabId, {
          tabId,
          channelId: metadata.channelId || "",
          streamer: metadata.streamer || "",
          statusText: "실시간 자막 작동 중"
        });
        updateActionIcon();

        chrome.tabs.sendMessage(tabId, {
          type: "SUBTITLE_STATUS",
          text: "실시간 자막 연결 중...",
          fontSize: settings.fontSize || 24
        }).catch(() => {});

        sendResponse({ ok: true, state: getTabState(tabId) });
      } catch (err) {
        if (tabId) {
          offscreenSessions.delete(tabId);
        }
        updateActionIcon();
        sendResponse({
          ok: false,
          error: err.message,
          state: {
            isCapturing: false,
            tabId: tabId || null,
            activeCount: getActiveBroadcastCount(),
            statusText: `오류: ${err.message}`
          }
        });
      }
    })();
    return true;
  }

  if (message.type === "STOP_CAPTURE") {
    (async () => {
      const reqTabId = message.tabId;
      if (reqTabId) {
        try {
          await chrome.tabs.sendMessage(reqTabId, { type: "MANUAL_STOP_AUTO" });
        } catch (_) {}
        cleanupAutoSession(reqTabId);
        await stopOffscreenForTab(reqTabId);
      }
      sendResponse({
        ok: true,
        state: {
          isCapturing: false,
          tabId: reqTabId || null,
          activeCount: getActiveBroadcastCount(),
          statusText: "중지됨"
        }
      });
    })();
    return true;
  }

  if (message.type === "UPDATE_SETTINGS") {
    const settings = message.settings || {};

    // 활성 자동 스트리밍 세션들에 설정 즉시 반영 (서버 주소 변경 시 재연결)
    for (const [tabId, session] of autoSessions.entries()) {
      const prevUrl =
        session.connectedServerUrl ||
        (session.settings && session.settings.serverUrl) ||
        DEFAULT_WS_URL;
      session.settings = { ...session.settings, ...settings };
      const nextUrl =
        (session.settings && session.settings.serverUrl) || DEFAULT_WS_URL;
      if (nextUrl !== prevUrl) {
        connectAutoSessionWebSocket(session);
      } else {
        sendConfigToAutoSession(session);
      }
      chrome.tabs.sendMessage(tabId, {
        type: "UPDATE_STYLE",
        fontSize: settings.fontSize,
        lockOverlay: settings.lockOverlay
      }).catch(() => {});
    }

    // 활성 Offscreen 스트리밍 세션들에 설정 즉시 반영
    if (offscreenSessions.size > 0) {
      chrome.runtime.sendMessage({
        target: "offscreen",
        type: "OFFSCREEN_UPDATE_CONFIG",
        settings
      }).catch(() => {});

      for (const tabId of offscreenSessions.keys()) {
        chrome.tabs.sendMessage(tabId, {
          type: "UPDATE_STYLE",
          fontSize: settings.fontSize,
          lockOverlay: settings.lockOverlay
        }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message.source === "offscreen") {
    const targetTabId = message.tabId;
    if (!targetTabId) return false;

    if (message.type === "REQUEST_METADATA") {
      (async () => {
        const metadata = await fetchTabMetadata(targetTabId);
        chrome.runtime.sendMessage({
          target: "offscreen",
          type: "OFFSCREEN_UPDATE_CONFIG",
          tabId: targetTabId,
          settings: {
            channelId: metadata.channelId || "",
            streamer: metadata.streamer || "",
            category: metadata.category || "",
            broadcastTitle: metadata.title || "",
            openDate: metadata.openDate || "",
            uptimeSeconds: metadata.uptimeSeconds || 0
          }
        }).catch(() => {});
      })();
      return false;
    }

    if (message.type === "SUBTITLE_RESULT") {
      chrome.tabs.sendMessage(targetTabId, {
        type: "SHOW_SUBTITLE",
        text: message.text,
        isPartial: Boolean(message.isPartial),
        utteranceId: message.utteranceId
      }).catch(() => {});
    } else if (message.type === "STATUS_UPDATE") {
      const offSession = offscreenSessions.get(targetTabId);
      if (offSession) {
        offSession.statusText = message.text;
      }
      if (message.fatal) {
        offscreenSessions.delete(targetTabId);
        updateActionIcon();
      }
      chrome.tabs.sendMessage(targetTabId, {
        type: "SUBTITLE_STATUS",
        text: message.text
      }).catch(() => {});
    }
    return false;
  }
});

async function stopOffscreenForTab(tabId) {
  if (!tabId) return;
  const hadSession = offscreenSessions.delete(tabId);
  updateActionIcon();
  try {
    await chrome.runtime.sendMessage({
      target: "offscreen",
      type: "OFFSCREEN_STOP",
      tabId
    });
  } catch (_) {}

  if (hadSession) {
    chrome.tabs.sendMessage(tabId, {
      type: "HIDE_SUBTITLE"
    }).catch(() => {});
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url && offscreenSessions.has(tabId)) {
    const newUrl = changeInfo.url;
    if (!newUrl.startsWith("https://chzzk.naver.com/live/")) {
      stopOffscreenForTab(tabId);
    } else {
      const nextChannelId = extractChannelIdFromUrl(newUrl);
      const offSession = offscreenSessions.get(tabId);
      if (offSession && nextChannelId && nextChannelId !== offSession.channelId) {
        offSession.channelId = nextChannelId;
        offSession.streamer = "";
        fetchTabMetadata(tabId)
          .then((metadata) => {
            if (!offscreenSessions.has(tabId)) return;
            offSession.channelId = metadata.channelId || nextChannelId;
            offSession.streamer = metadata.streamer || "";
            chrome.runtime.sendMessage({
              target: "offscreen",
              type: "OFFSCREEN_UPDATE_CONFIG",
              tabId,
              settings: {
                channelId: metadata.channelId || nextChannelId,
                streamer: metadata.streamer || "",
                category: metadata.category || "",
                broadcastTitle: metadata.title || "",
                openDate: metadata.openDate || "",
                uptimeSeconds: metadata.uptimeSeconds || 0
              }
            }).catch(() => {});
          })
          .catch(() => {});
      }
    }
  }

  if (changeInfo.url || changeInfo.status === "complete") {
    if (tab && tab.url && tab.url.startsWith("https://chzzk.naver.com/live/")) {
      syncLiveTabHeartbeat();
    } else if (changeInfo.url) {
      syncLiveTabHeartbeat();
    }
  }
});

if (chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === HEARTBEAT_ALARM_NAME) {
      syncLiveTabHeartbeat();
    }
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  cleanupAutoSession(tabId);
  if (offscreenSessions.has(tabId)) {
    stopOffscreenForTab(tabId);
  }
  syncLiveTabHeartbeat();
});

chrome.runtime.onStartup.addListener(() => {
  updateActionIcon();
  syncLiveTabHeartbeat();
});

chrome.runtime.onInstalled.addListener(() => {
  updateActionIcon();
  syncLiveTabHeartbeat();
});
