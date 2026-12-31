"""Persistent local Kokoro-82M ONNX TTS sidecar emitting 48 kHz stereo s16le PCM over NDJSON."""
import base64
import json
import os
import sys
import time

import numpy as np
from kokoro_onnx import Kokoro

MODEL_PATH = os.getenv(
    "KOKORO_MODEL_PATH",
    os.path.join(os.path.dirname(__file__), "models", "kokoro-v1.0.int8.onnx"),
)
VOICES_PATH = os.getenv(
    "KOKORO_VOICES_PATH",
    os.path.join(os.path.dirname(__file__), "models", "voices-v1.0.bin"),
)
DEFAULT_VOICE = os.getenv("TTS_VOICE", "bm_george")
DEFAULT_SPEED = float(os.getenv("TTS_SPEED", "1.05"))


def emit(**fields):
    print(json.dumps(fields), flush=True)


def to_discord_pcm_48k_stereo(samples: np.ndarray, sr: int) -> bytes:
    """Convert mono float32 audio (typically 24 kHz) to 48 kHz stereo s16le PCM for Discord."""
    if samples.size == 0:
        return b""
    mono = np.clip(samples.astype(np.float32), -1.0, 1.0)
    if sr != 48000:
        target_len = max(1, int(round(mono.size * 48000 / sr)))
        x_old = np.linspace(0.0, 1.0, mono.size, endpoint=False)
        x_new = np.linspace(0.0, 1.0, target_len, endpoint=False)
        mono = np.interp(x_new, x_old, mono).astype(np.float32)
    pcm16 = np.round(mono * 32767.0).astype("<i2")
    stereo = np.repeat(pcm16[:, None], 2, axis=1).reshape(-1)
    return stereo.tobytes()


def lang_for_voice(voice: str) -> str:
    if voice.startswith(("bm_", "bf_")):
        return "en-gb"
    return "en-us"


def main():
    kokoro = Kokoro(MODEL_PATH, VOICES_PATH)
    emit(event="ready")
    for line in sys.stdin:
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            text = str(msg.get("text", "")).strip()
            voice = str(msg.get("voice") or DEFAULT_VOICE)
            speed = float(msg.get("speed") or DEFAULT_SPEED)
            lang = str(msg.get("lang") or lang_for_voice(voice))
            if not text:
                emit(id=req_id, pcmB64="", durationMs=0, synthMs=0)
                continue
            t0 = time.monotonic()
            samples, sr = kokoro.create(text, voice=voice, speed=speed, lang=lang)
            pcm = to_discord_pcm_48k_stereo(samples, sr)
            synth_ms = int((time.monotonic() - t0) * 1000)
            duration_ms = int(len(samples) * 1000 / sr) if sr else 0
            emit(
                id=req_id,
                pcmB64=base64.b64encode(pcm).decode("ascii"),
                durationMs=duration_ms,
                synthMs=synth_ms,
            )
        except Exception as exc:
            emit(id=req_id, error=str(exc))


if __name__ == "__main__":
    main()
