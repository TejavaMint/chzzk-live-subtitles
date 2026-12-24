// pcm-worklet.js
// 브라우저 원본 샘플레이트(예: 48kHz) 오디오를 안티앨리어싱 박스카 평균 필터로
// 16kHz 모노 Int16 PCM으로 다운샘플링합니다.
class Pcm16kWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetSampleRate = 16000;
    // 약 96ms 분량(1536 샘플 = VAD 3윈도우 = 3072 바이트)씩 묶어 WebSocket으로 전송
    this.outBuffer = new Int16Array(1536);
    this.outIndex = 0;
    this.accSum = 0.0;
    this.accWeight = 0.0;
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

    for (let i = 0; i < frameCount; i++) {
      const sample = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      let remaining = 1.0;

      while (remaining > 0) {
        const need = ratio - this.accWeight;
        const take = Math.min(remaining, need);
        this.accSum += sample * take;
        this.accWeight += take;
        remaining -= take;

        if (this.accWeight >= ratio - 1e-9) {
          const avg = this.accSum / this.accWeight;
          const clamped = Math.max(-1.0, Math.min(1.0, avg));
          this.outBuffer[this.outIndex++] =
            clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

          if (this.outIndex >= this.outBuffer.length) {
            const chunkCopy = this.outBuffer.slice(0);
            this.port.postMessage(chunkCopy.buffer, [chunkCopy.buffer]);
            this.outIndex = 0;
          }

          this.accSum = 0.0;
          this.accWeight = 0.0;
        }
      }
    }

    return true;
  }
}

registerProcessor("pcm-16k-worklet", Pcm16kWorkletProcessor);
