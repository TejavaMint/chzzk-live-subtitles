// offscreen.js - 다중 탭 동시 tabCapture + WebSocket 스트리밍 관리
const sessions = new Map(); // tabId -> session

function notifyBackground(tabId, type, payload = {}) {
  chrome.runtime.sendMessage({
    source: "offscreen",
    tabId,
    type,
    ...payload
  }).catch(() => {});
}

function sendWsConfig(session) {
  if (!session || !session.websocket || session.websocket.readyState !== WebSocket.OPEN) {
    return;
  }
  const settings = session.settings || {};
  const channelId = settings.channelId || "";
  const customPrompt =
    channelId &&
    settings.channelPrompts &&
    typeof settings.channelPrompts[channelId] === "string"
      ? settings.channelPrompts[channelId].trim()
      : (settings.customPrompt || "").trim();
  const baseParts = [
    settings.streamer,
    settings.category,
    settings.broadcastTitle,
    customPrompt
  ].filter(Boolean);
  const initialPrompt =
    baseParts.length > 0 ? baseParts.join(", ") : settings.initialPrompt || "";

  session.websocket.send(
    JSON.stringify({
      type: "config",
      language: settings.language || "ko",
      vad_threshold: Number(settings.vadThreshold || 0.5),
      stream_partial: settings.streamPartial !== false,
      initial_prompt: initialPrompt,
      custom_prompt: customPrompt,
      category: settings.category || "",
      channel_id: channelId,
      streamer_name: settings.streamer || "",
      broadcast_title: settings.broadcastTitle || "",
      open_date: settings.openDate || "",
      uptime_seconds: Number(settings.uptimeSeconds || 0)
    })
  );
}

function connectWebSocketForSession(session) {
  if (!session || session.isStopping || !session.mediaStream) return;

  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.websocket) {
    try {
      session.websocket.onopen = null;
      session.websocket.onmessage = null;
      session.websocket.onerror = null;
      session.websocket.onclose = null;
      session.websocket.close();
    } catch (_) {}
    session.websocket = null;
  }

  const settings = session.settings || {};
  const serverUrl = settings.serverUrl || "ws://127.0.0.1:8765/ws";
  session.connectedServerUrl = serverUrl;
  let openedOnce = false;
  let ws;

  try {
    ws = new WebSocket(serverUrl);
    ws.binaryType = "arraybuffer";
    session.websocket = ws;
  } catch (err) {
    scheduleReconnectForSession(session, "로컬 서버 주소 형식 오류");
    return;
  }

  ws.onopen = () => {
    if (session.isStopping || session.websocket !== ws) return;
    openedOnce = true;
    notifyBackground(session.tabId, "STATUS_UPDATE", {
      text: "로컬 서버 연결됨 (음성 감지 대기 중)"
    });
    sendWsConfig(session);

    if (
      !settings.channelId ||
      !settings.streamer ||
      (!settings.openDate && !settings.uptimeSeconds)
    ) {
      notifyBackground(session.tabId, "REQUEST_METADATA");
    }

    if (session.pingTimer) clearInterval(session.pingTimer);
    session.pingTimer = setInterval(() => {
      if (session.websocket && session.websocket.readyState === WebSocket.OPEN) {
        session.websocket.send(JSON.stringify({ type: "ping" }));
      }
    }, 15000);
  };

  ws.onmessage = (event) => {
    if (session.isStopping || session.websocket !== ws) return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === "subtitle" && data.text) {
        notifyBackground(session.tabId, "SUBTITLE_RESULT", {
          text: data.text,
          isPartial: Boolean(data.is_partial),
          utteranceId: data.utterance_id,
          latencyMs: data.latency_ms
        });
      } else if (data.type === "status" && data.message) {
        notifyBackground(session.tabId, "STATUS_UPDATE", { text: data.message });
      }
    } catch (_) {}
  };

  ws.onerror = () => {
    // onclose에서 일괄 재연결 처리
  };

  ws.onclose = () => {
    if (session.pingTimer) {
      clearInterval(session.pingTimer);
      session.pingTimer = null;
    }
    if (session.isStopping || !session.mediaStream || session.websocket !== ws) return;

    const msg = openedOnce
      ? "로컬 서버 연결이 끊어졌습니다. 자동 재연결 중..."
      : "로컬 서버 대기 중... (자동 재연결 중)";
    scheduleReconnectForSession(session, msg);
  };
}

function scheduleReconnectForSession(session, statusMsg) {
  if (!session || session.isStopping) return;
  notifyBackground(session.tabId, "STATUS_UPDATE", {
    text: statusMsg,
    fatal: false
  });
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  session.reconnectTimer = setTimeout(() => {
    connectWebSocketForSession(session);
  }, 2000);
}

async function startCaptureForTab(tabId, streamId, settings) {
  await stopCaptureForTab(tabId);

  const session = {
    tabId,
    mediaStream: null,
    audioContext: null,
    workletNode: null,
    websocket: null,
    connectedServerUrl: "",
    settings: settings || {},
    isStopping: false,
    reconnectTimer: null,
    pingTimer: null
  };
  sessions.set(tabId, session);

  try {
    // 1. 탭 오디오 스트림 획득
    const mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });
    if (session.isStopping) {
      for (const track of mediaStream.getTracks()) track.stop();
      return;
    }
    session.mediaStream = mediaStream;

    // 2. 원본 고음질(48kHz) 그대로 사용자 스피커에 패스스루 (탭 음소거 방지)
    const audioContext = new AudioContext();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }
    session.audioContext = audioContext;

    const sourceNode = audioContext.createMediaStreamSource(mediaStream);
    sourceNode.connect(audioContext.destination);

    // 3. AudioWorklet으로 16kHz Mono Int16 다운샘플링 파이프라인 구성
    await audioContext.audioWorklet.addModule("pcm-worklet.js");
    if (session.isStopping) return;

    const workletNode = new AudioWorkletNode(audioContext, "pcm-16k-worklet");
    session.workletNode = workletNode;
    sourceNode.connect(workletNode);

    workletNode.port.onmessage = (event) => {
      if (
        !session.isStopping &&
        session.websocket &&
        session.websocket.readyState === WebSocket.OPEN
      ) {
        session.websocket.send(event.data);
      }
    };

    // 4. 로컬 추론 서버 WebSocket 연결
    connectWebSocketForSession(session);
  } catch (err) {
    await stopCaptureForTab(tabId);
    throw err;
  }
}

async function stopCaptureForTab(tabId) {
  const session = sessions.get(tabId);
  if (!session) return;
  sessions.delete(tabId);

  session.isStopping = true;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  if (session.pingTimer) {
    clearInterval(session.pingTimer);
    session.pingTimer = null;
  }
  if (session.websocket) {
    const ws = session.websocket;
    session.websocket = null;
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch (_) {}
  }
  if (session.workletNode) {
    try {
      session.workletNode.port.onmessage = null;
      session.workletNode.disconnect();
    } catch (_) {}
    session.workletNode = null;
  }
  if (session.audioContext) {
    try {
      await session.audioContext.close();
    } catch (_) {}
    session.audioContext = null;
  }
  if (session.mediaStream) {
    for (const track of session.mediaStream.getTracks()) {
      track.stop();
    }
    session.mediaStream = null;
  }
}

async function stopAllCaptures() {
  const tabIds = Array.from(sessions.keys());
  await Promise.all(tabIds.map((tid) => stopCaptureForTab(tid)));
}

function applyConfigUpdate(session, newSettings) {
  const prevUrl = session.connectedServerUrl || (session.settings && session.settings.serverUrl) || "ws://127.0.0.1:8765/ws";
  session.settings = { ...session.settings, ...newSettings };
  const nextUrl = (session.settings && session.settings.serverUrl) || "ws://127.0.0.1:8765/ws";
  if (nextUrl !== prevUrl) {
    connectWebSocketForSession(session);
  } else {
    sendWsConfig(session);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== "offscreen") {
    return false;
  }

  if (message.type === "OFFSCREEN_START") {
    const tabId = message.tabId;
    startCaptureForTab(tabId, message.streamId, message.settings || {})
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.type === "OFFSCREEN_STOP") {
    const promise =
      message.tabId !== undefined && message.tabId !== null
        ? stopCaptureForTab(message.tabId)
        : stopAllCaptures();
    promise.then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "OFFSCREEN_UPDATE_CONFIG") {
    const newSettings = message.settings || {};
    if (message.tabId !== undefined && message.tabId !== null) {
      const session = sessions.get(message.tabId);
      if (session) {
        applyConfigUpdate(session, newSettings);
      }
    } else {
      for (const session of sessions.values()) {
        applyConfigUpdate(session, newSettings);
      }
    }
    sendResponse({ ok: true });
    return false;
  }
});
