// tests/test_extension.js - Node.js unit checks for extension core logic
const assert = require("assert");
const fs = require("fs");
const path = require("path");

const EXT_DIR = path.join(__dirname, "..", "extension");

function readExt(name) {
  return fs.readFileSync(path.join(EXT_DIR, name), "utf8");
}

function createBoxcarResampler(srcRate, targetRate = 16000) {
  const ratio = srcRate / targetRate;
  let accSum = 0.0;
  let accWeight = 0.0;
  return function push(samples) {
    const out = [];
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      let remaining = 1.0;
      while (remaining > 0) {
        const need = ratio - accWeight;
        const take = Math.min(remaining, need);
        accSum += s * take;
        accWeight += take;
        remaining -= take;
        if (accWeight >= ratio - 1e-9) {
          out.push(accSum / accWeight);
          accSum = 0.0;
          accWeight = 0.0;
        }
      }
    }
    return out;
  };
}

function testBoxcarResampler() {
  // 48kHz -> 16kHz DC preservation
  const push48 = createBoxcarResampler(48000, 16000);
  const dc = new Float32Array(480).fill(0.5);
  const dcOut = push48(dc);
  assert.strictEqual(dcOut.length, 160);
  for (const v of dcOut) {
    assert.ok(Math.abs(v - 0.5) < 1e-6, `Expected 0.5, got ${v}`);
  }

  // 48kHz -> 16kHz high-frequency alternating signal attenuation
  const pushNyq = createBoxcarResampler(48000, 16000);
  const nyq = Float32Array.from({ length: 480 }, (_, i) => (i % 2 === 0 ? 1.0 : -1.0));
  const nyqOut = pushNyq(nyq);
  const peak = Math.max(...nyqOut.map((v) => Math.abs(v)));
  assert.ok(peak < 0.35, `Expected boxcar attenuation < 0.35, got ${peak}`);

  // 44.1kHz -> 16kHz fractional boundary continuity across chunks
  const push44 = createBoxcarResampler(44100, 16000);
  const outChunked = [
    ...push44(new Float32Array(128).fill(0.25)),
    ...push44(new Float32Array(128).fill(0.25)),
    ...push44(new Float32Array(44100 - 256).fill(0.25))
  ];
  assert.ok(Math.abs(outChunked.length - 16000) <= 1, `Got length ${outChunked.length}`);
  assert.ok(Math.abs(outChunked[outChunked.length - 1] - 0.25) < 1e-5);
  console.log("[PASS] testBoxcarResampler");
}

function testInt16ToBase64RoundTrip() {
  function int16ToBase64(int16Arr) {
    const bytes = new Uint8Array(
      int16Arr.buffer,
      int16Arr.byteOffset,
      int16Arr.byteLength
    );
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return Buffer.from(binary, "binary").toString("base64");
  }

  const input = new Int16Array(1536);
  for (let i = 0; i < input.length; i++) {
    input[i] = ((i * 73) % 65535) - 32768;
  }
  const b64 = int16ToBase64(input);
  const decodedBuf = Buffer.from(b64, "base64");
  const decoded = new Int16Array(
    decodedBuf.buffer,
    decodedBuf.byteOffset,
    decodedBuf.byteLength / 2
  );
  assert.deepStrictEqual(Array.from(decoded), Array.from(input));
  console.log("[PASS] testInt16ToBase64RoundTrip");
}

function testClampAndUtteranceState() {
  const clampOverlayPercent = (leftPct, bottomPct) => ({
    leftPct: Math.max(10, Math.min(90, Number(leftPct) || 50)),
    bottomPct: Math.max(2, Math.min(85, Number(bottomPct) || 8))
  });
  assert.deepStrictEqual(clampOverlayPercent(-20, 120), { leftPct: 10, bottomPct: 85 });
  assert.deepStrictEqual(clampOverlayPercent(150, -5), { leftPct: 90, bottomPct: 2 });
  assert.deepStrictEqual(clampOverlayPercent(42, 15), { leftPct: 42, bottomPct: 15 });

  let currentUtteranceId = 50;
  let currentUtteranceFinalized = true;
  let currentSentenceText = "이전";
  let prevSentenceText = "";

  function processUtt(text, isStatus, isPartial, utteranceId) {
    if (isStatus) {
      currentUtteranceId = null;
      currentUtteranceFinalized = false;
      return "status";
    }
    if (utteranceId !== null && utteranceId !== undefined) {
      if (currentUtteranceId !== null && utteranceId < currentUtteranceId) {
        if (utteranceId === currentUtteranceId - 1 && isPartial) return "drop";
        if (currentSentenceText) prevSentenceText = currentSentenceText;
        currentUtteranceId = utteranceId;
        currentUtteranceFinalized = !isPartial;
      } else if (utteranceId === currentUtteranceId && currentUtteranceFinalized && isPartial) {
        return "drop";
      } else if (currentUtteranceId !== null && utteranceId > currentUtteranceId) {
        if (currentSentenceText) prevSentenceText = currentSentenceText;
        currentUtteranceId = utteranceId;
        currentUtteranceFinalized = !isPartial;
      } else if (currentUtteranceId === null) {
        currentUtteranceId = utteranceId;
        currentUtteranceFinalized = !isPartial;
      } else if (!isPartial) {
        currentUtteranceFinalized = true;
      }
    }
    currentSentenceText = text;
    return "show";
  }

  assert.strictEqual(processUtt("지연", false, true, 49), "drop");
  assert.strictEqual(processUtt("새세션1", false, true, 1), "show");
  assert.strictEqual(prevSentenceText, "이전");
  assert.strictEqual(currentUtteranceId, 1);
  console.log("[PASS] testClampAndUtteranceState");
}

function testSourceGuards() {
  const manifest = JSON.parse(readExt("manifest.json"));
  const contentJs = readExt("content.js");
  const contentCss = readExt("content.css");
  const bgJs = readExt("background.js");
  const offscreenJs = readExt("offscreen.js");
  const workletJs = readExt("pcm-worklet.js");
  const popupHtml = readExt("popup.html");
  const popupJs = readExt("popup.js");

  assert.strictEqual(manifest.version, "0.4.0");
  assert.ok(manifest.permissions.includes("alarms"));

  // content.js checks
  assert.ok(contentJs.includes("new Int16Array(1536)"));
  assert.ok(contentJs.includes("String.fromCharCode.apply"));
  assert.ok(contentJs.includes("chzzkOverlayPos"));
  assert.ok(contentJs.includes("detachDragListeners"));
  assert.ok(contentJs.includes("stopAudioReaderOnly(true)"));
  assert.ok(!contentJs.includes("t.stop()"));

  // content.css checks
  assert.ok(contentCss.includes(".is-locked"));
  assert.ok(!contentCss.includes(".chzzk-sub-badge"));

  // pcm-worklet.js checks
  assert.ok(workletJs.includes("new Int16Array(1536)"));
  assert.ok(workletJs.includes("this.accSum"));

  // background.js checks
  assert.ok(bgJs.includes("getConfiguredServerUrl"));
  assert.ok(bgJs.includes("HEARTBEAT_ALARM_NAME"));
  assert.ok(bgJs.includes("chrome.alarms.onAlarm"));
  assert.ok(bgJs.includes("freshMeta.category ||"));
  assert.ok(bgJs.includes("offscreenSessions.has(tabId)"));

  // offscreen.js checks
  assert.ok(offscreenJs.includes("applyConfigUpdate"));
  assert.ok(offscreenJs.includes("connectedServerUrl"));

  // popup checks
  assert.ok(popupHtml.includes('id="lockOverlay"'));
  assert.ok(popupJs.includes("scheduleSaveSettings"));
  assert.ok(popupJs.includes("toggleBtn.disabled"));
  assert.ok(popupJs.includes("statePollTimer"));

  console.log("[PASS] testSourceGuards");
}

testBoxcarResampler();
testInt16ToBase64RoundTrip();
testClampAndUtteranceState();
testSourceGuards();
console.log("ALL EXTENSION TESTS PASSED");
