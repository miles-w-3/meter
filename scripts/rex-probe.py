"""Exercise a native Rex plugin block on an isolated API-revision-69 server.

Run `python3 scripts/rex-probe.py`; set REX_PROBE_BINARY to override the macOS
app's bundled server. This is a protocol experiment, not a supported SDK.
The block exposes get_status but does not yet implement a terminal UI.
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time
import threading

REX = os.environ.get('REX_PROBE_BINARY',
    '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex')
REVISION = 69
FLAVOR = 'dev.meter.conversation'


def plugin():
    rd, wr = map(int, os.environ['REX_PLUGIN_PIPES'].split(','))
    blocks = set()
    latest = [None]
    viewer = None
    def stream(proc):
        for row in proc.stdout:
            latest[0] = '\n'.join(json.loads(row)['lines'])
    with os.fdopen(rd) as source, os.fdopen(wr, 'w', buffering=1) as sink:
        def send(message):
            print(json.dumps(message, separators=(',', ':')), file=sink, flush=True)

        def reply(request, result):
            send({'type': 'reply', 'id': request['id'], 'result': result})

        hello = json.loads(source.readline())
        if hello.get('type') != 'hello' or hello.get('api_revision') != REVISION:
            raise RuntimeError(f'Expected Rex hello revision {REVISION}; got {hello!r}')
        creator = {
            'name': 'dev.meter', 'title': 'Meter', 'description': 'Meter probe',
            'flavors': [{'name': 'conversation', 'title': 'Conversation',
                         'description': 'Meter conversation probe'}],
            'api': {'methods': {'get_status': {
                'description': 'Return the status of this probe block.',
                'input_schema': {'type': 'object', 'additionalProperties': False},
                'output_schema': {'type': 'object', 'properties': {
                    'status': {'type': 'string'}, 'block_id': {'type': 'string'},
                    'message': {'type': 'string'}},
                    'required': ['status', 'block_id', 'message'],
                    'additionalProperties': False}}}},
        }
        send({'type': 'welcome', 'api_revision': REVISION, 'creators': [creator]})
        for line in source:
            request = json.loads(line)
            kind = request.get('type')
            if kind in ('block.create', 'block.restore'):
                if viewer is None and len(sys.argv) == 5:
                    viewer = subprocess.Popen(sys.argv[2:4], env=dict(os.environ, METER_HOME=sys.argv[4]),
                                              stdout=subprocess.PIPE, text=True)
                    threading.Thread(target=stream, args=(viewer,), daemon=True).start()
                blocks.add(request['block_id'])
                reply(request, {})
            elif kind == 'block.call':
                if request.get('method') == 'get_status' and request.get('block_id') in blocks:
                    reply(request, {'status': 'loading' if viewer and latest[0] is None else 'ready', 'block_id': request['block_id'],
                                    'message': latest[0] if latest[0] is not None else 'Meter native block is working'})
                else:
                    send({'type': 'reply', 'id': request['id'],
                          'error': {'code': 'not_found', 'message': 'Unknown block or method'}})
            elif kind == 'block.snapshot':
                reply(request, {})
            elif kind == 'block.close':
                blocks.discard(request['block_id'])
                if not blocks and viewer:
                    viewer.terminate()
                    viewer.wait(timeout=2)
                    viewer = None
                    latest[0] = None
                reply(request, {})
            elif kind == 'ping':
                reply(request, {})
            elif kind == 'shutdown':
                if viewer:
                    viewer.terminate()
                    viewer.wait(timeout=2)
                send({'type': 'bye'})
                return


def smoke():
    # HOME, config, state and the Unix listener are private to this run. Never
    # fall back to an existing Rex server, even if the isolated server fails.
    with tempfile.TemporaryDirectory(prefix='rex-probe-', dir='/tmp') as home:
        root = pathlib.Path(home)
        cfg = root / 'init.lua'
        cmd = [sys.executable, str(pathlib.Path(__file__).resolve()), 'plugin']
        if len(sys.argv) == 2:
            binary = str(root / 'rex-view')
            subprocess.run(['go', 'build', '-o', binary, './cmd/rex-view'], check=True,
                           cwd=pathlib.Path(__file__).resolve().parents[1] / 'go')
            cmd.extend([binary, sys.argv[1], os.environ.get('METER_HOME', str(pathlib.Path.home() / 'Library/Application Support/meter'))])
        args = ','.join(map(json.dumps, cmd))
        cfg.write_text('rex.plugin{name="dev.meter.probe",command={' + args + '}}\n')
        endpoint = 'unix://' + home + '/sock'
        env = {'HOME': home, 'PATH': '/usr/bin:/bin', 'REX_CONFIG': str(cfg)}
        command = [REX, '-S', endpoint, '--autostart=false', '--timeout', '3s']

        def run(*args):
            result = subprocess.run(command + list(args), env=env, capture_output=True,
                                    text=True, timeout=5)
            if result.returncode:
                raise RuntimeError(f"rex {' '.join(args)} failed: {result.stderr.strip()}")
            return result.stdout

        server = subprocess.Popen([REX, 'server', 'run', '--listen', endpoint,
                                   '--state-dir', home + '/state'], env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  text=True)
        try:
            deadline = time.monotonic() + 10
            while True:
                if server.poll() is not None:
                    raise RuntimeError('Isolated server exited: ')
                try:
                    creators = json.loads(run('block', 'types', '--json'))['creators']
                    if any(c.get('plugin') == 'dev.meter.probe' and
                           any(f['flavor'] == FLAVOR for f in c['flavors']) for c in creators):
                        break
                except (RuntimeError, json.JSONDecodeError):
                    pass
                if time.monotonic() >= deadline:
                    raise RuntimeError('Plugin registration not observed on isolated server')
                time.sleep(.1)

            session = json.loads(run('new', '--json', '--keep-open', '--shell=none',
                                     '--', '/bin/echo', 'Rex probe anchor'))['session_id']
            created = json.loads(run('block', 'new', '-s', session, '--json', FLAVOR))
            block = created['block_ids'][0]
            listed = json.loads(run('block', 'ls', '-s', session, '--json'))['blocks']
            if not any(b['block_id'] == block and b.get('flavor') == FLAVOR for b in listed):
                raise RuntimeError('Created native block not present in session')
            status = json.loads(run('block', 'call', '-s', session, '-b', block, 'get_status'))
            if len(sys.argv) == 2:
                last = None
                deadline = time.monotonic() + 10
                while True:
                    if status['status'] == 'ready' and status['block_id'] == block:
                        if status['message'] != last:
                            last = status['message']
                            print('Meter ·', sys.argv[1], '· native block · read only', flush=True)
                            print(last, flush=True)
                        if not sys.stdout.isatty():
                            return
                    elif time.monotonic() > deadline:
                        raise RuntimeError('No Meter snapshot received')
                    time.sleep(.75)
                    status = json.loads(run('block', 'call', '-s', session, '-b', block, 'get_status'))
            expected = {'status': 'ready', 'block_id': block,
                        'message': 'Meter native block is working'}
            if status != expected:
                raise RuntimeError(f'Unexpected block status: {status!r}')
            print('Verified isolated native plugin block creation and get_status:')
            print(json.dumps(status, indent=2))
            print('Terminal UI/capture is not implemented by this probe.')
        finally:
            server.terminate()
            try:
                server.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()



if __name__ == '__main__':
    if sys.argv[1:2] == ['plugin']:
        plugin()
    elif not sys.argv[1:] or (len(sys.argv)==2 and sys.argv[1].isdigit()):
        try:
            smoke()
        except KeyboardInterrupt:
            pass
    else:
        raise SystemExit('Usage: python3 scripts/rex-probe.py [conversation-id]')
