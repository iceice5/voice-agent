/**
 * 麦克风采集 Worklet。
 * 将任意采样率的单声道/多声道输入下混为单声道，
 * 再以线性插值重采样到 24 kHz，输出 50ms 一帧的 PCM16 数据。
 */
const TARGET_SAMPLE_RATE = 24000;
const CHUNK_SAMPLES = 1200; // 50ms @ 24kHz

class PCM16CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_SAMPLE_RATE;
    this.pending = new Float32Array(0);
    this.phase = 0;
    this.chunk = new Float32Array(CHUNK_SAMPLES);
    this.chunkLength = 0;

    this.port.onmessage = (event) => {
      if (event.data === 'stop') this.flush();
    };
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0 || input[0].length === 0) return true;

    this.append(this.toMono(input));

    while (this.phase + 1 < this.pending.length) {
      const index = Math.floor(this.phase);
      const fraction = this.phase - index;
      const a = this.pending[index];
      const b = this.pending[index + 1];
      this.emit(a + (b - a) * fraction);
      this.phase += this.ratio;
    }

    const consumed = Math.floor(this.phase);
    if (consumed > 0) {
      this.pending = this.pending.slice(consumed);
      this.phase -= consumed;
    }

    return true;
  }

  toMono(input) {
    if (input.length === 1) return input[0].slice();

    const frames = input[0].length;
    const mono = new Float32Array(frames);
    for (let channel = 0; channel < input.length; channel += 1) {
      const data = input[channel];
      for (let i = 0; i < frames; i += 1) mono[i] += data[i];
    }
    const scale = 1 / input.length;
    for (let i = 0; i < frames; i += 1) mono[i] *= scale;
    return mono;
  }

  append(samples) {
    if (this.pending.length === 0) {
      this.pending = samples;
      return;
    }
    const merged = new Float32Array(this.pending.length + samples.length);
    merged.set(this.pending, 0);
    merged.set(samples, this.pending.length);
    this.pending = merged;
  }

  emit(sample) {
    this.chunk[this.chunkLength] = sample;
    this.chunkLength += 1;
    if (this.chunkLength === CHUNK_SAMPLES) this.flush();
  }

  flush() {
    if (this.chunkLength === 0) return;

    const pcm = new Int16Array(this.chunkLength);
    for (let i = 0; i < this.chunkLength; i += 1) {
      let sample = this.chunk[i];
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;
      pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }

    this.port.postMessage(pcm.buffer, [pcm.buffer]);
    this.chunkLength = 0;
  }
}

registerProcessor('pcm16-capture', PCM16CaptureProcessor);
