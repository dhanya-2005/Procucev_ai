// The main thread runs this graph at 16 kHz, regardless of microphone rate.
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(1600);
    this.used = 0;
    this.active = true;
    this.port.onmessage = ({ data }) => {
      if (data === "flush") {
        this.active = false;
        this.sendFrame();
        this.port.postMessage({ type: "flushed" });
      }
    };
  }

  sendFrame() {
    if (!this.used) return;

    const buffer = new ArrayBuffer(this.used * 2);
    const view = new DataView(buffer);
    let squares = 0;
    for (let i = 0; i < this.used; i++) {
      view.setInt16(i * 2, this.frame[i], true);
      squares += this.frame[i] ** 2;
    }
    this.port.postMessage({
      type: "audio",
      buffer,
      level: Math.sqrt(squares / this.used) / 32768,
    }, [buffer]);
    this.used = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!this.active || !channel) return true;

    for (const sample of channel) {
      this.frame[this.used++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.used === this.frame.length) this.sendFrame();
    }
    return true;
  }
}

registerProcessor("pcm-capture", PcmCapture);
