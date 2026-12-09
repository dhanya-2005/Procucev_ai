const RATE = 16_000;
const SILENCE = RATE / 2;
const WINDOW = RATE * 9;
const INTERVAL = RATE * 2;
const MIN_VOICE = RATE / 5;

let modelPromise;

function loadModel() {
  modelPromise ??= import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js")
    .then(async ({ env, pipeline, LogitsProcessorList }) => {
      env.allowLocalModels = false;
      env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? 2 : 1;
      const transcribe = await pipeline("automatic-speech-recognition", "onnx-community/whisper-base", {
        device: "wasm",
        dtype: "q8",
      });
      const config = transcribe.model.generation_config;
      const hindi = config.lang_to_id["<|hi|>"];
      const english = config.lang_to_id["<|en|>"];
      const prefix = new LogitsProcessorList();
      // Decode Whisper's language token from the audio before the transcription task.
      prefix.push(([tokens], logits) => {
        const scores = logits.data;
        const next = [
          scores[hindi] >= scores[english] ? hindi : english,
          config.task_to_id.transcribe,
          config.no_timestamps_token_id,
        ][tokens.length - 1];
        if (next !== undefined) {
          scores.fill(-Infinity);
          scores[next] = 0;
        }
        return logits;
      });
      return { transcribe, auto: {
        decoder_input_ids: [config.decoder_start_token_id],
        logits_processor: prefix,
      } };
    })
    .catch((error) => {
      modelPromise = undefined;
      throw error;
    });
  return modelPromise;
}

class Utterance {
  preRoll = [];
  frames = [];
  samples = 0;
  voiced = 0;
  silence = 0;
  partialAt = 0;

  add(frame) {
    const view = new DataView(frame);
    const samples = new Float32Array(view.byteLength / 2);
    let squares = 0;
    for (let i = 0; i < samples.length; i++) {
      const value = view.getInt16(i * 2, true) / 32768;
      samples[i] = value;
      squares += value * value;
    }
    const voiced = Math.sqrt(squares / samples.length) >= .008;
    if (!this.frames.length) {
      if (!voiced) {
        this.preRoll.push(samples);
        if (this.preRoll.length > 2) this.preRoll.shift();
        return;
      }
      this.frames = this.preRoll;
      this.samples = this.frames.reduce((total, part) => total + part.length, 0);
      this.preRoll = [];
    }
    this.frames.push(samples);
    this.samples += samples.length;
    if (voiced) {
      this.voiced += samples.length;
      this.silence = 0;
    } else {
      this.silence += samples.length;
    }

    if (this.silence >= SILENCE || this.samples >= WINDOW) return this.finish();
    if (voiced && this.voiced >= MIN_VOICE && this.samples - this.partialAt >= INTERVAL) {
      this.partialAt = this.samples;
      return this.collect(false);
    }
  }

  collect(final) {
    if (this.voiced < MIN_VOICE) return;
    const audio = new Float32Array(this.samples);
    let offset = 0;
    for (const frame of this.frames) {
      audio.set(frame, offset);
      offset += frame.length;
    }
    return { audio, final };
  }

  finish() {
    const result = this.collect(true);
    this.frames = [];
    this.preRoll = [];
    this.samples = this.voiced = this.silence = this.partialAt = 0;
    return result;
  }
}

function handleRecording(port) {
  const utterance = new Utterance();
  const pending = [];
  let closed = false;
  let processing = false;
  let finishing = false;
  let model;
  let language;

  function emit(type, details = {}) {
    if (!closed) port.postMessage({ type, ...details });
  }

  async function flush() {
    if (processing || closed) return;
    processing = true;
    try {
      while (!closed && pending.length) {
        const { audio, final } = pending.shift();
        const options = {
          task: "transcribe",
          return_timestamps: false,
          max_new_tokens: 12 + Math.round(12 * audio.length / RATE),
          no_repeat_ngram_size: 5,
        };
        const selection = language ? { language } : model.auto;
        const result = await model.transcribe(audio, { ...options, ...selection });
        emit(final ? "final" : "partial", { text: result.text.trim().replace(/\ufffd+$/u, "") });
      }
      if (finishing) emit("done");
    } catch (error) {
      console.error("Speech inference failed", error);
      emit("error", { message: "The browser could not transcribe this recording. Try again in Chrome or Edge." });
    } finally {
      processing = false;
    }
  }

  function enqueue(window) {
    if (!window || (!window.final && (processing || pending.length))) return;
    if (pending.length >= 4) {
      emit("error", { message: "The speech model could not keep up on this device." });
      return;
    }
    pending.push(window);
    void flush();
  }

  port.onmessage = async ({ data }) => {
    if (data === "disconnect") {
      closed = true;
      pending.length = 0;
      port.close();
    } else if (data === "stop") {
      finishing = true;
      enqueue(utterance.finish());
      void flush();
    } else if (data instanceof ArrayBuffer) {
      if (model && !finishing) enqueue(utterance.add(data));
    } else {
      try {
        const options = JSON.parse(data);
        if (options.type !== "start" || model) return;
        language = { hi: "hindi", en: "english" }[options.language];
        emit("loading");
        model = await loadModel();
        emit("ready");
      } catch (error) {
        console.error("Speech model load failed", error);
        emit("error", { message: "The speech model could not load. Check your connection and retry." });
      }
    }
  };
}

self.onmessage = ({ data }) => handleRecording(data.port);
