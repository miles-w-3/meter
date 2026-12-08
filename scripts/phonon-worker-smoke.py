#!/usr/bin/env python3
"""Offline protocol smoke test for a locally built meter-tts and model directory.

Usage: python3 scripts/phonon-worker-smoke.py /absolute/meter-tts /absolute/model-dir
The caller must disable networking separately when verifying offline operation.
"""
import os
import struct
import subprocess
import sys
import tempfile


def read_exact(stream, count):
    data = bytearray()
    while len(data) < count:
        chunk = stream.read(count - len(data))
        if not chunk:
            raise RuntimeError('worker closed its output early')
        data.extend(chunk)
    return bytes(data)


def read_frame(stream):
    kind, size = struct.unpack('>cI', read_exact(stream, 5))
    if size > 65536:
        raise RuntimeError('oversized frame')
    return kind, read_exact(stream, size)


def main():
    if len(sys.argv) != 3 or not all(os.path.isabs(arg) for arg in sys.argv[1:]):
        raise SystemExit(__doc__)
    with tempfile.TemporaryDirectory(prefix='meter-tts-home-') as home:
        env = {'PATH': '/usr/bin:/bin', 'HOME': home, 'LC_ALL': 'C'}
        process = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env)
        try:
            assert read_frame(process.stdout) == (b'R', b'')
            for text in (b'Hello from Meter.', b'This is a second request about C plus plus.'):
                process.stdin.write(struct.pack('>cI', b'T', len(text)) + text)
                process.stdin.flush()
                chunks = total = 0
                while True:
                    kind, payload = read_frame(process.stdout)
                    if kind == b'F':
                        assert not payload and chunks and total
                        break
                    assert kind == b'A' and payload and len(payload) % 2 == 0
                    chunks += 1
                    total += len(payload)
                print(f'{chunks} audio frames, {total} bytes')
            process.stdin.close()
            if process.wait(timeout=10):
                raise RuntimeError('worker failed')
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()


if __name__ == '__main__':
    main()
