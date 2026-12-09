import logging
import os
from collections import deque
from dataclasses import dataclass

import numpy as np
from faster_whisper import WhisperModel
from faster_whisper.tokenizer import Tokenizer

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 1_600
FRAME_BYTES = FRAME_SAMPLES * 2
MAX_RECORDING_SECONDS = 120
SILENCE_SAMPLES = int(0.5 * SAMPLE_RATE)
WINDOW_SAMPLES = 10 * SAMPLE_RATE
PARTIAL_INTERVAL = int(1.5 * SAMPLE_RATE)
MIN_VOICED_SAMPLES = int(0.2 * SAMPLE_RATE)
VOICE_THRESHOLD = 0.008
MIXED_LANGUAGE_EXAMPLE = " यह एक bilingual note है। I will share the update after the meeting."

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Decode:
    audio: np.ndarray
    final: bool


class UtteranceBuffer:
    """Build bounded decoding windows from little-endian 16-bit PCM frames."""

    def __init__(self):
        self.pre_roll = deque(maxlen=2)
        self.frames = []
        self.samples = 0
        self.voiced_samples = 0
        self.silence_samples = 0
        self.last_partial = 0

    def accept(self, frame: bytes) -> Decode | None:
        audio = np.frombuffer(frame, dtype="<i2").astype(np.float32) / 32768
        voiced = np.sqrt(np.mean(audio ** 2)) >= VOICE_THRESHOLD
        if not self.frames and not voiced:
            self.pre_roll.append(audio)
            return None

        if not self.frames:
            self.frames.extend(self.pre_roll)
            self.samples = sum(chunk.size for chunk in self.pre_roll)
            self.pre_roll.clear()

        self.frames.append(audio)
        self.samples += audio.size
        if voiced:
            self.voiced_samples += audio.size
            self.silence_samples = 0
        else:
            self.silence_samples += audio.size

        if self.silence_samples >= SILENCE_SAMPLES or self.samples >= WINDOW_SAMPLES:
            return self.finish()
        if (
            voiced
            and self.voiced_samples >= MIN_VOICED_SAMPLES
            and self.samples - self.last_partial >= PARTIAL_INTERVAL
        ):
            self.last_partial = self.samples
            return Decode(np.concatenate(self.frames), final=False)
        return None

    def finish(self) -> Decode | None:
        result = None
        if self.voiced_samples >= MIN_VOICED_SAMPLES:
            result = Decode(np.concatenate(self.frames), final=True)
        self.frames.clear()
        self.pre_roll.clear()
        self.samples = 0
        self.voiced_samples = 0
        self.silence_samples = 0
        self.last_partial = 0
        return result


class WhisperRecognizer:
    def __init__(self):
        self.name = os.environ.get("WHISPER_MODEL", "small")
        logger.info("Loading Faster-Whisper model %s", self.name)
        self.model = WhisperModel(
            self.name,
            device="cpu",
            compute_type="int8",
            cpu_threads=int(os.environ.get("WHISPER_THREADS", "2")),
            num_workers=int(os.environ.get("MAX_LIVE_SESSIONS", "2")),
        )

    def transcribe(self, decode: Decode, language: str | None) -> str:
        # A short Mel window with half a second of tail padding keeps CPU inference low.
        # Reuse the encoder output for both language detection and token generation.
        features = self.model.feature_extractor(decode.audio, padding=SAMPLE_RATE // 2)
        even_frames = features.shape[-1] // 2 * 2
        encoded = self.model.encode(features[:, :even_frames])
        detected = language
        if detected is None and self.model.model.is_multilingual:
            token, _ = self.model.model.detect_language(encoded)[0][0]
            detected = token[2:-2]
        tokenizer = Tokenizer(self.model.hf_tokenizer, self.model.model.is_multilingual,
                              task="transcribe", language=detected)
        previous = tokenizer.encode(MIXED_LANGUAGE_EXAMPLE) if language is None and detected == "hi" else []
        prompt = self.model.get_prompt(tokenizer, previous, without_timestamps=True)
        result = self.model.model.generate(
            encoded,
            [prompt],
            beam_size=2 if decode.final else 1,
            max_length=len(prompt) + 12 + round(16 * decode.audio.size / SAMPLE_RATE),
            suppress_tokens=list(tokenizer.non_speech_tokens),
            no_repeat_ngram_size=5,
            return_scores=True,
            return_no_speech_prob=True,
        )[0]
        if result.no_speech_prob > 0.6 and result.scores[0] < -1.0:
            return ""
        return tokenizer.decode(result.sequences_ids[0]).strip().rstrip("\ufffd")
