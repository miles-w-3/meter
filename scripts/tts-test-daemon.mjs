import { setupSpeechAssets } from './tts-test-assets.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function withSpeechDaemon(run, settings) {
  const data = mkdtempSync(join(tmpdir(), 'meter-tts-daemon-'));
  const real = process.env.METER_TTS_REAL_DIR;
  let server;
  try {
    const worker = join(data, 'meter-tts');
    if (real) symlinkSync(join(real, 'meter-tts'), worker);
    else {
      writeFileSync(worker, `#!${process.execPath}\nconst frame=(k,b=Buffer.alloc(0))=>{let h=Buffer.alloc(5);h[0]=k.charCodeAt();h.writeUInt32BE(b.length,1);process.stdout.write(Buffer.concat([h,b]))};frame('R');let p=Buffer.alloc(0);process.stdin.on('data',c=>{p=Buffer.concat([p,c]);while(p.length>=5){let n=p.readUInt32BE(1);if(p.length<n+5)return;let tag=p[0], text=p.subarray(5,n+5).toString();p=p.subarray(n+5);frame('A',text==='speed fixture'?Buffer.from([tag,0]):Buffer.from([3,0,4,0]));frame('F')}});\n`);
      chmodSync(worker, 0o755);
    }
    setupSpeechAssets(data, real);
    if (settings) writeFileSync(join(data, "speech-settings.json"), JSON.stringify(settings));
    let logs = '';
    async function start() {
      logs = '';
      server = spawn(process.execPath, ['server/main.ts'], { env: { ...process.env, PI_PROVIDER: 'fixture', PI_TTS_TEST_FIXTURE: real ? '0' : '1', METER_HOME: data, PI_TRANSPORT: 'tcp', PI_SPEECH_DIR: data }, stdio: ['ignore', 'pipe', 'pipe'] });
      server.stdout.on('data', b => logs += b); server.stderr.on('data', b => logs += b);
      for (let i = 0; i < 500 && !logs.includes('Workspace ready') && server.exitCode === null; i++) await sleep(20);
      if (!logs.includes('Workspace ready')) throw new Error('daemon failed to start: ' + logs);
    }
    async function restart() {
      const exited = once(server, 'exit');
      server.kill('SIGKILL');
      await exited;
      await start();
    }
    await start();
    await run(data, real, () => logs, restart);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill('SIGKILL');
      await exited;
    }
    rmSync(data, { recursive: true, force: true });
  }
}
