#!/usr/bin/env python3
"""Real Phonon TTS -> Nano ASR intelligibility regression test.

Usage: python3 scripts/tts-quality-test.py TTS_WORKER TTS_MODEL_DIR ASR_WORKER ASR_MODEL
Requires the real, locally installed models; it does not download anything.
This checks intelligibility, not speaker playback or subjective voice quality.
"""
import difflib
import re
import struct
import subprocess
import sys

TEXT = "The little red fox wandered through the garden, paused beneath an apple tree, and listened to the rain."


def read_exact(stream, count):
    result = bytearray()
    while len(result) < count:
        part = stream.read(count - len(result))
        if not part:
            raise RuntimeError("speech worker closed its output")
        result.extend(part)
    return bytes(result)


def read_frame(worker):
    header = read_exact(worker.stdout, 5)
    return chr(header[0]), read_exact(worker.stdout, struct.unpack(">I", header[1:])[0])


def send_frame(worker, kind, data=b""):
    worker.stdin.write(kind.encode("ascii") + struct.pack(">I", len(data)) + data)
    worker.stdin.flush()


def expect(worker, kind):
    actual, payload = read_frame(worker)
    if actual != kind:
        raise RuntimeError(f"expected {kind}, got {actual}")
    return payload


def synthesize(executable, model_dir):
    worker = subprocess.Popen([executable, model_dir], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        expect(worker, "R")
        send_frame(worker, "T", TEXT.encode())
        pcm = bytearray()
        while True:
            kind, data = read_frame(worker)
            if kind == "F":
                return bytes(pcm)
            if kind != "A" or not data or len(data) % 2:
                raise RuntimeError(f"invalid audio frame: {kind}")
            pcm.extend(data)
    finally:
        worker.kill()
        worker.communicate()


def transcribe(executable, model, pcm):
    # Resample 24 kHz to 16 kHz using linear interpolation, preserving s16le.
    samples = struct.unpack(f"<{len(pcm) // 2}h", pcm)
    resampled = bytearray()
    for i in range(len(samples) * 2 // 3):
        index = i * 3 // 2
        sample = samples[index] if i % 2 == 0 else (samples[index] + samples[index + 1]) // 2
        resampled.extend(struct.pack("<h", sample))
    worker = subprocess.Popen([executable, "asr", model], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        expect(worker, "R")
        send_frame(worker, "S")
        expect(worker, "S")
        for i in range(0, len(resampled), 4096):
            send_frame(worker, "A", resampled[i:i + 4096])
        send_frame(worker, "F")
        return expect(worker, "F").decode("utf-8")
    finally:
        worker.kill()
        worker.communicate()


def words(text):
    return re.findall(r"[a-z]+", text.lower())


if __name__ == "__main__":
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    actual = transcribe(sys.argv[3], sys.argv[4], synthesize(sys.argv[1], sys.argv[2]))
    expected_words = words(TEXT)
    actual_words = words(actual)
    score = difflib.SequenceMatcher(None, expected_words, actual_words).ratio()
    print(f"Transcription: {actual!r}; word similarity: {score:.2f}")
    if score < 0.8:
        sys.exit("FAIL: synthesized speech was not intelligible to the reference recognizer")
