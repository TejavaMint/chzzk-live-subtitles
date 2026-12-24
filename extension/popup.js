// popup.js
const serverUrlInput = document.getElementById("serverUrl");
const languageSelect = document.getElementById("language");
const fontSizeInput = document.getElementById("fontSize");
const fontSizeVal = document.getElementById("fontSizeVal");
const vadInput = document.getElementById("vadThreshold");
const vadVal = document.getElementById("vadVal");
const autoStartInput = document.getElementById("autoStart");
const streamPartialInput = document.getElementById("streamPartial");
const lockOverlayInput = document.getElementById("lockOverlay");
const customPromptInput = document.getElementById("customPrompt");
const channelHintLabel = document.getElementById("channelHintLabel");
const toggleBtn = document.getElementById("toggleBtn");
const statusText = document.getElementById("statusText");

let isCapturing = false;
let currentTabId = null;
let currentChannelId = "";
let channelPrompts = {};
let fallbackCustomPrompt = "";
let promptSaveTimer = null;
let sliderSaveTimer = null;
let statePollTimer = null;

function extractChannelIdFromUrl(url) {
  if (!url) return "";
  const match =
    url.match(/\/(?:live|video|channels)\/([a-f0-9]{32})/i) ||
    url.match(/([a-f0-9]{32})/i);
  return match ? match[1] : "";
}

function getCurrentSettings() {
  const inputPrompt = customPromptInput.value.trim();
  if (currentChannelId) {
    channelPrompts[currentChannelId] = inputPrompt;
  } else {
    fallbackCustomPrompt = inputPrompt;
  }
  return {
    serverUrl: serverUrlInput.value.trim() || "ws://127.0.0.1:8765/ws",
    language: languageSelect.value,
    fontSize: Number(fontSizeInput.value),
    vadThreshold: Number(vadInput.value),
    autoStart: Boolean(autoStartInput.checked),
    streamPartial: Boolean(streamPartialInput.checked),
    lockOverlay: Boolean(lockOverlayInput.checked),
    customPrompt: fallbackCustomPrompt,
    channelPrompts: { ...channelPrompts }
  };
}

function saveSettings() {
  const settings = getCurrentSettings();
  chrome.storage.local.set({ chzzkSubSettings: settings });
  chrome.runtime.sendMessage({
    type: "UPDATE_SETTINGS",
    settings
  }).catch(() => {});
}

function scheduleSaveSettings(delayMs = 120) {
  if (sliderSaveTimer) clearTimeout(sliderSaveTimer);
  sliderSaveTimer = setTimeout(() => {
    sliderSaveTimer = null;
    saveSettings();
  }, delayMs);
}

function renderState(state) {
  isCapturing = Boolean(state && state.isCapturing);
  const baseStatus = (state && state.statusText) || "대기 중";
  const count = Number((state && state.activeCount) || 0);
  statusText.textContent =
    count >= 2 ? `${baseStatus} (동시 ${count}개 방송)` : baseStatus;
  if (isCapturing) {
    toggleBtn.textContent = "자막 중지하기";
    toggleBtn.classList.add("is-active");
  } else {
    toggleBtn.textContent = "자막 시작하기";
    toggleBtn.classList.remove("is-active");
  }
}

async function refreshState() {
  if (!currentTabId) return;
  try {
    const state = await chrome.runtime.sendMessage({
      type: "GET_STATE",
      tabId: currentTabId
    });
    if (state) {
      renderState(state);
    }
  } catch (_) {}
}

document.addEventListener("DOMContentLoaded", async () => {
  const [activeTab] = await chrome.tabs.query({
    active: true,
    currentWindow: true
  });
  currentTabId = activeTab && activeTab.id ? activeTab.id : null;
  currentChannelId = extractChannelIdFromUrl(activeTab && activeTab.url);

  const stored = await chrome.storage.local.get("chzzkSubSettings");
  if (stored.chzzkSubSettings) {
    const s = stored.chzzkSubSettings;
    if (s.serverUrl) serverUrlInput.value = s.serverUrl;
    if (s.language) languageSelect.value = s.language;
    if (s.fontSize) {
      fontSizeInput.value = s.fontSize;
      fontSizeVal.textContent = s.fontSize;
    }
    if (s.vadThreshold) {
      vadInput.value = s.vadThreshold;
      vadVal.textContent = Number(s.vadThreshold).toFixed(2);
    }
    if (typeof s.autoStart === "boolean") {
      autoStartInput.checked = s.autoStart;
    }
    if (typeof s.streamPartial === "boolean") {
      streamPartialInput.checked = s.streamPartial;
    }
    if (typeof s.lockOverlay === "boolean") {
      lockOverlayInput.checked = s.lockOverlay;
    }
    if (s.channelPrompts && typeof s.channelPrompts === "object") {
      channelPrompts = { ...s.channelPrompts };
    }
    if (typeof s.customPrompt === "string") {
      fallbackCustomPrompt = s.customPrompt;
    }
  }

  const state = await chrome.runtime.sendMessage({
    type: "GET_STATE",
    tabId: currentTabId
  });
  if (!currentChannelId && state && state.channelId) {
    currentChannelId = state.channelId;
  }

  if (currentChannelId) {
    customPromptInput.value = channelPrompts[currentChannelId] || "";
    channelHintLabel.textContent =
      state && state.streamer ? `${state.streamer} 채널 전용` : "현재 채널 전용";
  } else {
    customPromptInput.value = fallbackCustomPrompt;
    channelHintLabel.textContent = "기본값 (방송 탭에서 채널별 저장)";
  }

  renderState(state);

  if (statePollTimer) clearInterval(statePollTimer);
  statePollTimer = setInterval(refreshState, 1500);
});

window.addEventListener("unload", () => {
  if (statePollTimer) {
    clearInterval(statePollTimer);
    statePollTimer = null;
  }
  if (sliderSaveTimer) {
    clearTimeout(sliderSaveTimer);
    sliderSaveTimer = null;
    saveSettings();
  }
  if (promptSaveTimer) {
    clearTimeout(promptSaveTimer);
    promptSaveTimer = null;
    saveSettings();
  }
});

fontSizeInput.addEventListener("input", () => {
  fontSizeVal.textContent = fontSizeInput.value;
  scheduleSaveSettings(120);
});

fontSizeInput.addEventListener("change", () => {
  if (sliderSaveTimer) {
    clearTimeout(sliderSaveTimer);
    sliderSaveTimer = null;
  }
  saveSettings();
});

vadInput.addEventListener("input", () => {
  vadVal.textContent = Number(vadInput.value).toFixed(2);
  scheduleSaveSettings(120);
});

vadInput.addEventListener("change", () => {
  if (sliderSaveTimer) {
    clearTimeout(sliderSaveTimer);
    sliderSaveTimer = null;
  }
  saveSettings();
});

customPromptInput.addEventListener("input", () => {
  if (promptSaveTimer) clearTimeout(promptSaveTimer);
  promptSaveTimer = setTimeout(saveSettings, 250);
});

customPromptInput.addEventListener("change", () => {
  if (promptSaveTimer) {
    clearTimeout(promptSaveTimer);
    promptSaveTimer = null;
  }
  saveSettings();
});

autoStartInput.addEventListener("change", saveSettings);
streamPartialInput.addEventListener("change", saveSettings);
lockOverlayInput.addEventListener("change", saveSettings);
languageSelect.addEventListener("change", saveSettings);
serverUrlInput.addEventListener("change", saveSettings);

toggleBtn.addEventListener("click", async () => {
  if (toggleBtn.disabled) return;
  toggleBtn.disabled = true;
  try {
    saveSettings();
    const [activeTab] = await chrome.tabs.query({
      active: true,
      currentWindow: true
    });
    const tabId = (activeTab && activeTab.id) || currentTabId;

    if (isCapturing) {
      const res = await chrome.runtime.sendMessage({
        type: "STOP_CAPTURE",
        tabId
      });
      renderState(res && res.state);
      return;
    }

    if (!tabId) {
      statusText.textContent = "활성 탭을 찾을 수 없습니다.";
      return;
    }

    statusText.textContent = "연결 중...";
    const res = await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId,
      settings: getCurrentSettings()
    });
    renderState(res && res.state);
  } catch (err) {
    statusText.textContent = `오류: ${err && err.message ? err.message : "요청 실패"}`;
  } finally {
    toggleBtn.disabled = false;
  }
});
