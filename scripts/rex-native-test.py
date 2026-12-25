"""Exercise the native Meter plugin against a disposable Rex server and running local Meter."""
import json, os, pathlib, subprocess, tempfile, time

rex = os.getenv('REX_BIN', '/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex')
with tempfile.TemporaryDirectory(dir='/tmp') as home:
    plugin = home + '/meter-rex'
    subprocess.run(['go','build','-o',plugin,'./cmd/meter-rex'], check=True,
                   cwd=pathlib.Path(__file__).resolve().parents[1]/'go')
    endpoint = 'unix://' + home + '/sock'
    cfg = pathlib.Path(home, 'init.lua')
    data = os.getenv('METER_HOME', os.path.expanduser('~/Library/Application Support/meter'))
    cfg.write_text('rex.plugin{name="dev.meter",command={"/usr/bin/env",'+json.dumps('METER_HOME='+data)+',"'+plugin+'"}}')
    env = dict(HOME=home, PATH='/usr/bin:/bin', REX_CONFIG=str(cfg))
    def run(*args):
        return subprocess.check_output([rex,'-S',endpoint,'--autostart=false','--timeout','4s',*args],env=env,text=True,timeout=6)
    with subprocess.Popen([rex,'server','run','--listen',endpoint,'--state-dir',home+'/state'],env=env) as server:
        try:
            for _ in range(40):
                time.sleep(.1)
                if os.path.exists(home+'/sock') and 'dev.meter.conversation' in run('block','types','--json'):
                    break
            session = json.loads(run('new','--json','--keep-open','--shell=none','--','/bin/echo','test'))['session_id']
            block = json.loads(run('block','new','-s',session,'--json','dev.meter.conversation'))['block_ids'][0]
            run("send-key", "-s", session, "-b", block, "Down")
            time.sleep(1)
            screen = run('capture','-s',session,'-b',block,'--trim')
            if 'Choose a project' not in screen:
                raise RuntimeError('No native picker')
            run("send", "-s", session, "-b", block, "meter")
            time.sleep(.4)
            updated = run("capture", "-s", session, "-b", block, "--trim")
            if screen == updated:
                raise RuntimeError("No keyboard response")
            print('Native Meter picker verified')
        finally:
            server.terminate()
