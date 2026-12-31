"""One independent 16 kHz openWakeWord inference stream per authorized speaker."""
import base64
import json
import os
import sys
import time

import numpy as np
from openwakeword.model import Model

FRAME_BYTES = 1280 * 2
THRESHOLD = float(os.getenv("WAKEWORD_THRESHOLD", "0.5"))


def emit(event, **fields):
    print(json.dumps({"event": event, **fields}), flush=True)


class Detector:
    def __init__(self):
        self.model = Model(wakeword_models=["hey_jarvis"], inference_framework="onnx")
        self.buffer = bytearray()
        self.last_frame = self.last_trigger = -float("inf")

    def feed(self, user_id, pcm, now):
        if now - self.last_frame > 1.0:
            self.buffer.clear()
            self.model.reset()
        self.last_frame = now
        self.buffer.extend(pcm)
        while len(self.buffer) >= FRAME_BYTES:
            frame = np.frombuffer(self.buffer[:FRAME_BYTES], dtype="<i2")
            del self.buffer[:FRAME_BYTES]
            score = float(max(self.model.predict(frame).values()))
            if score >= THRESHOLD and now - self.last_trigger >= 3:
                self.last_trigger = now
                emit("trigger", userId=user_id, score=score)


def main():
    warm = Detector()
    speakers = {}
    emit("ready")
    for line in sys.stdin:
        try:
            msg = json.loads(line)
            user_id = msg["userId"]
            pcm = base64.b64decode(msg["pcmB64"], validate=True)
        except (KeyError, ValueError, TypeError):
            continue
        now = time.monotonic()
        for uid in list(speakers):
            if now - speakers[uid].last_frame > 60:
                del speakers[uid]
        if user_id not in speakers:
            speakers[user_id] = warm or Detector()
            warm = None
        speakers[user_id].feed(user_id, pcm, now)


if __name__ == "__main__":
    main()
