"""Isolated Rex API 69 handshake smoke test. Run with python3 on macOS."""
import json, os, pathlib, subprocess, sys, tempfile, time

REX = '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex'

def plugin():
    rd, wr = map(int, os.environ['REX_PLUGIN_PIPES'].split(','))
    with os.fdopen(rd) as source, os.fdopen(wr, 'w', buffering=1) as sink:
        hello = json.loads(source.readline())
        if hello['type'] != 'hello' or hello['api_revision'] != 69:
            raise RuntimeError('Expected Rex hello revision 69')
        creator = dict(name='dev.meter', title='Meter', description='Meter probe',
                       flavors=[dict(name='conversation', title='Conversation', description='Meter conversation')])
        print(json.dumps(dict(type='welcome', api_revision=69, creators=[creator])), file=sink)
        for line in source:
            if json.loads(line)['type'] == 'shutdown':
                print('{"type":"bye"}', file=sink)
                return


def smoke():
    with tempfile.TemporaryDirectory(dir='/tmp') as home:
        cfg = pathlib.Path(home, 'init.lua')
        args = ','.join(map(json.dumps, [sys.executable, str(pathlib.Path(__file__).resolve()), 'plugin']))
        cfg.write_text('rex.plugin{name="dev.meter.probe",command={' + args + '}}')
        endpoint = 'unix://' + home + '/sock'
        env = dict(HOME=home, PATH='/usr/bin:/bin', REX_CONFIG=str(cfg))
        with subprocess.Popen([REX, 'server', 'run', '--listen', endpoint, '--state-dir', home+'/state'], env=env) as server:
            try:
                for _ in range(25):
                    time.sleep(.1)
                    result = subprocess.run([REX, '-S', endpoint, '--autostart=false', 'block', 'types', '--json'],
                                            env=env, stdout=subprocess.PIPE, timeout=3)
                    if result.returncode == 0 and any(c.get('plugin') == 'dev.meter.probe' and
                            any(f['flavor'] == 'dev.meter.conversation' for f in c['flavors'])
                            for c in json.loads(result.stdout)['creators']):
                        print('Verified dev.meter.conversation registration')
                        return
                raise RuntimeError('Registration not observed')
            finally:
                server.terminate()

if __name__ == '__main__':
    plugin() if sys.argv[1:] == ['plugin'] else smoke()
