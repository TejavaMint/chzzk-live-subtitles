// pcm-worklet.js
// 브라우저 원본 샘플레이트(예: 48kHz) 오디오를 받아 16kHz 모노 Int16 PCM으로 다운샘플링합니다.
class Pcm16kWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    // 약 64ms 분량(1024 샘플 = 2048 바이트)씩 묶어 WebSocket으로 전송
    this.outBuffer = new Int16Array(1024);
    this.outIndex = 0;
    this.resamplePos = 0.0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || !input[0]) {
      return true;
    }

    const ch0 = input[0];
    const ch1 = input.length > 1 ? input[1] : null;
    const frameCount = ch0.length;
    const ratio = sampleRate / this.targetSampleRate;

    while (this.resamplePos < frameCount) {
      const idx = Math.floor(this.resamplePos);
      // 스테레오인 경우 좌/우 채널 평균으로 모노 합성
      const sample = ch1 ? (ch0[idx] + ch1[idx]) * 0.5 : ch0[idx];
      const clamped = Math.max(-1.0, Math.min(1.0, sample));
      this.outBuffer[this.outIndex++] =
        clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.outIndex >= this.outBuffer.length) {
        const chunkCopy = this.outBuffer.slice(0);
        this.port.postMessage(chunkCopy.buffer, [chunkCopy.buffer]);
        this.outIndex = 0;
      }

      this.resamplePos += ratio;
    }

    this.resamplePos -= frameCount;
    return true;
  }
}

registerProcessor("pcm-16k-worklet", Pcm16kWorkletProcessor);
