"""Compare Meter's native Rex pane and standalone TUI in disposable servers.

Both run against the same temporary Meter backend, in 80x24 Rex terminals.
Run from any directory with `python3 scripts/rex-native-test.py`. No existing
Meter or Rex home, server, project registry, or configuration is used.
REX_BIN and WORKSPACE_BIN may select binaries; METER_HOME is deliberately ignored.
"""
import base64
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import threading
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
REX = os.environ.get('REX_BIN', '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex')
WORKSPACE = os.environ.get('WORKSPACE_BIN', str(Path.home() / 'repos/projects/meter/.bin/workspace'))
WIDTH, HEIGHT = 80, 24
TITLE = 'New project'
CSI = re.compile(r'\x1b\[([0-9;:]*)?([ -/]*)([@-~])')


def sgr_styles(vt):
    """Return printable characters with effective SGR attributes from a VT capture.

    Rex's VT formatter emits a screen in reading order; this isn't a general
    terminal emulator. Track colors and common attributes, not escape spelling.
    """
    style = {}
    chars = []
    i = 0
    while i < len(vt):
        if vt[i] == '\x1b':
            m = CSI.match(vt, i)
            if m:
                if m.group(3) == 'm':
                    raw = (m.group(1) or '0').replace(':', ';')
                    try:
                        codes = [int(x) if x else 0 for x in raw.split(';')]
                    except ValueError:
                        codes = []
                    j = 0
                    while j < len(codes):
                        n = codes[j]
                        if n == 0:
                            style.clear()
                        elif n in (1, 2, 3, 4, 5, 7, 8, 9):
                            style[str(n)] = True
                        elif n == 22:
                            style.pop('1', None); style.pop('2', None)
                        elif n in (23, 24, 25, 27, 28, 29):
                            style.pop(str(n - 20), None)
                        elif 30 <= n <= 37 or 90 <= n <= 97:
                            style['fg'] = ('ansi', n)
                        elif 40 <= n <= 47 or 100 <= n <= 107:
                            style['bg'] = ('ansi', n)
                        elif n in (39, 49):
                            style.pop('fg' if n == 39 else 'bg', None)
                        elif n in (38, 48) and j + 1 < len(codes):
                            mode = codes[j + 1]
                            count = 2 if mode == 5 else 4 if mode == 2 else 0
                            if count and j + count < len(codes):
                                style['fg' if n == 38 else 'bg'] = tuple(codes[j+1:j+count+1])
                                j += count
                        j += 1
                i = m.end()
                continue
            # Ignore OSC and other control sequences instead of counting their payload as text.
            if vt.startswith('\x1b]', i):
                end = re.search(r'\x07|\x1b\\', vt[i+2:])
                i = i + 2 + end.end() if end else len(vt)
                continue
            i += 2
            continue
        if vt[i].isprintable():
            chars.append((vt[i], dict(style)))
        i += 1
    return chars


def style_of(vt, text):
    chars = sgr_styles(vt)
    flat = ''.join(char for char, _ in chars)
    pos = flat.find(text)
    if pos < 0:
        raise AssertionError(f'{text!r} absent from VT capture; text tail={flat[-800:]!r}')
    return [attrs for _, attrs in chars[pos:pos+len(text)]]


class DataClient:
    """Open one Rex terminal data stream; this is not a general WS client."""
    def __init__(self, sockpath, session, block):
        self.sockets = []
        try:
            control = self.connect(sockpath, '/api/control', 'rex.control.v1')
            self.send(control, json.dumps({'type': 'hello', 'api_revision': 69,
                      'client': {'kind': 'other', 'name': 'meter-rex-test', 'platform': 'macos'}}).encode())
            welcome = json.loads(self.recv(control))
            if welcome.get('type') != 'welcome' or welcome.get('api_revision') != 69:
                raise RuntimeError(f'unexpected control welcome: {welcome!r}')
            self.call(control, '1', 'session.attach', {'session_id': session})
            result = self.call(control, '2', 'data.connect', {'session_id': session, 'block_id': block,
                               'data_ref_id': 'terminal', 'subprotocol': 'rex.data.terminal.v1'})
            ticket = base64.urlsafe_b64decode(result['ticket'] + '==')
            if len(ticket) != 16:
                raise RuntimeError('invalid data ticket')
            data = self.connect(sockpath, '/api/data', 'rex.data.terminal.v1')
            self.send(data, b'\x01' + ticket, opcode=2)
            welcome = self.recv(data)
            if len(welcome) < 32 or welcome[0] != 0x81:
                raise RuntimeError(f'terminal data handshake rejected: {welcome!r}')
            data.settimeout(None)
            threading.Thread(target=self.drain, args=(data,), daemon=True).start()
        except Exception:
            self.close()
            raise

    def connect(self, path, target, protocol):
        s = socket.socket(socket.AF_UNIX)
        self.sockets.append(s)
        s.settimeout(5)
        s.connect(str(path))
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall((f'GET {target} HTTP/1.1\r\nHost: rex\r\nUpgrade: websocket\r\n'
                   f'Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n'
                   f'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: {protocol}\r\n\r\n').encode())
        header = b''
        while not header.endswith(b'\r\n\r\n') and len(header) < 16384:
            part = s.recv(1)
            if not part:
                raise EOFError('websocket upgrade closed')
            header += part
        if not header.startswith(b'HTTP/1.1 101 '):
            raise RuntimeError(f'websocket upgrade failed: {header!r}')
        return s

    @staticmethod
    def send(s, payload, opcode=1):
        size = len(payload)
        if size >= 65536:
            raise ValueError('test frame too large')
        mask = os.urandom(4)
        header = bytes([0x80 | opcode, 0x80 | (size if size < 126 else 126)])
        if size >= 126:
            header += struct.pack('!H', size)
        s.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    @staticmethod
    def recv(s):
        def read(n):
            data = b''
            while len(data) < n:
                chunk = s.recv(n - len(data))
                if not chunk:
                    raise EOFError('websocket closed')
                data += chunk
            return data
        hdr = read(2)
        length = hdr[1] & 0x7f
        if length == 126:
            length = struct.unpack('!H', read(2))[0]
        elif length == 127:
            length = struct.unpack('!Q', read(8))[0]
        if length > 2 * 1024 * 1024 or hdr[1] & 0x80:
            raise RuntimeError('unexpected server websocket frame')
        return read(length)

    def call(self, conn, ident, method, payload):
        self.send(conn, json.dumps({'type': 'request', 'id': ident, 'method': method,
                                    'payload': payload}).encode())
        while True:
            message = json.loads(self.recv(conn))
            if message.get('type') == 'response' and message.get('id') == ident:
                if message.get('error'):
                    raise RuntimeError(f'{method}: {message["error"]}')
                return message.get('payload', {})

    def drain(self, conn):
        try:
            while True:
                self.recv(conn)
        except (OSError, EOFError, RuntimeError):
            pass

    def close(self):
        for s in self.sockets:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            s.close()


def main():
    with tempfile.TemporaryDirectory(prefix='meter-rex-test-', dir='/tmp') as temp:
        root = Path(temp)
        data, home, project = root / 'meter', root / 'rex-home', root / 'project'
        data.mkdir(); home.mkdir(); project.mkdir()
        plugin = root / 'meter-rex'
        subprocess.run(['go', 'build', '-o', str(plugin), './cmd/meter-rex'], cwd=ROOT / 'go',
                       check=True, timeout=120)
        # HOME and METER_HOME are both disposable, including for the Meter daemon.
        node = shutil.which('node')
        if not node:
            raise RuntimeError('node is required to start the disposable Meter backend')
        env = {'HOME': str(home), 'PATH': str(Path(node).parent) + ':/usr/bin:/bin', 'TERM': 'xterm-256color',
               'COLORTERM': 'truecolor', 'METER_HOME': str(data), 'PI_PROVIDER': 'fixture'}
        endpoint = 'unix://' + str(root / 'rex.sock')
        cfg = root / 'init.lua'
        cfg.write_text('rex.plugin{name="dev.meter",command={' + json.dumps(str(plugin)) + '}}\n')
        env['REX_CONFIG'] = str(cfg)
        server = None
        client = None

        def rex(*args):
            p = subprocess.run([REX, '-S', endpoint, '--autostart=false', '--timeout', '4s', *args],
                               cwd=project, env=env, capture_output=True, text=True, timeout=6)
            if p.returncode:
                raise RuntimeError(f'rex {args}: {p.stderr.strip()}')
            return p.stdout

        def wait_for(description, operation, timeout=15):
            deadline = time.monotonic() + timeout
            last = None
            while time.monotonic() < deadline:
                try:
                    result = operation()
                    if result:
                        return result
                except (RuntimeError, json.JSONDecodeError, subprocess.TimeoutExpired) as error:
                    last = error
                time.sleep(.15)
            raise AssertionError(f'timed out waiting for {description}: {last}')

        try:
            subprocess.run([WORKSPACE, 'server', 'start'], cwd=project, env=env, check=True,
                           timeout=30, capture_output=True, text=True)
            server = subprocess.Popen([REX, 'server', 'run', '--listen', endpoint,
                                       '--state-dir', str(root / 'rex-state')],
                                      cwd=project, env=env, stdout=subprocess.DEVNULL,
                                      stderr=subprocess.DEVNULL)
            wait_for('native plugin registration', lambda: FLAVOR_in(rex('block', 'types', '--json')))
            # Rex starts both at 80x24 when there is no graphical client. The
            # initial dimensions are explicit for the standalone terminal.
            session = json.loads(rex('new', '--json', '--keep-open', '--shell=none',
                                     '--cwd', str(project), '--env', 'METER_HOME=' + str(data),
                                     '--env', 'PI_PROVIDER=fixture', '--', WORKSPACE, 'tui'))
            sid = session['session_id']
            standalone = session['initial_windows'][0]['block_ids'][0]
            native = json.loads(rex('block', 'new', '-s', sid, '--json',
                                    'dev.meter.conversation'))['block_ids'][0]
            client = DataClient(root / 'rex.sock', sid, native)
            # The built-in terminal's API accepts an explicit size; native
            # terminal.open's documented default on this isolated server is 80x24.
            rex('block', 'call', '-s', sid, '-b', standalone, 'resize',
                json.dumps({'columns': WIDTH, 'rows': HEIGHT}))

            def capture(block, fmt='text'):
                return rex('capture', '-s', sid, '-b', block, '--format', fmt, '--trim')

            for label, block in [('standalone', standalone), ('native', native)]:
                try:
                    wait_for(label + ' initial screen', lambda: TITLE in capture(block))
                except AssertionError as error:
                    raise AssertionError(f'{error}; {label} capture={capture(block)!r}') from error
            # A stable second capture avoids comparing transient redraws.
            time.sleep(.5)
            standalone_vt, native_vt = capture(standalone, 'vt'), capture(native, 'vt')
            for text in (TITLE, 'Directory', 'Name', 'tab complete'):
                expected, actual = style_of(standalone_vt, text), style_of(native_vt, text)
                if not all('fg' in style and 'bg' in style for style in expected):
                    raise AssertionError(f'Standalone {text!r} has no explicit foreground/background SGR')
                if expected != actual:
                    raise AssertionError(f'{text!r} SGR mismatch: standalone={expected!r}; native={actual!r}')
            print(f'PASS: native and standalone {WIDTH}x{HEIGHT} new-project screen match on title, labels and help SGR')
        finally:
            if client is not None:
                client.close()
            if server is not None:
                server.terminate()
                try:
                    server.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    server.kill(); server.wait()
            subprocess.run([WORKSPACE, 'server', 'stop'], cwd=project, env=env,
                           timeout=10, capture_output=True, check=False)


def FLAVOR_in(types):
    return any(c.get('plugin') == 'dev.meter' and
               any(f.get('flavor') == 'dev.meter.conversation' for f in c.get('flavors', []))
               for c in json.loads(types)['creators'])


if __name__ == '__main__':
    main()
