import { setupSpeechAssets } from './tts-test-assets.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
const dir = mkdtempSync(join(tmpdir(), 'meter-tts-daemon-'));
const real = process.env.METER_TTS_REAL_DIR;
const worker = join(dir, 'meter-tts');
if (real) symlinkSync(join(real, 'meter-tts'), worker);
else writeFileSync(worker, `#!${process.execPath}\nconst frame=(k,b=Buffer.alloc(0))=>{let h=Buffer.alloc(5);h[0]=k.charCodeAt();h.writeUInt32BE(b.length,1);process.stdout.write(Buffer.concat([h,b]))};frame('R');let p=Buffer.alloc(0);process.stdin.on('data',c=>{p=Buffer.concat([p,c]);while(p.length>=5){let n=p.readUInt32BE(1);if(p.length<n+5)return;p=p.subarray(n+5);frame('A',Buffer.from([3,0,4,0]));frame('F')}});\n`);
if (!real) chmodSync(worker, 0o755);
setupSpeechAssets(dir, real);
const server = spawn(process.execPath, ['server/main.ts'], {env: {...process.env, PI_PROVIDER: 'fixture', PI_TTS_TEST_FIXTURE: real ? '0' : '1', METER_HOME: dir, PI_TRANSPORT: 'tcp', PI_SPEECH_DIR: dir}, stdio: ['ignore', 'pipe', 'pipe']});
let logs = ''; server.stdout.on('data', b => logs += b); server.stderr.on('data', b => logs += b);
try {
  for (let i = 0; i < 250 && !logs.includes('Workspace ready') && server.exitCode === null; i++) await sleep(20);
  assert.ok(logs.includes('Workspace ready'), 'daemon failed to start: ' + logs);
  const endpoint = JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'));
  const base = `http://127.0.0.1:${endpoint.port}`;
  const headers = { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" };
  const denied = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1/tts`, { headers });
  const disabledMessage = await new Promise((resolve, reject) => { denied.once("message", data => resolve(JSON.parse(data.toString()))); denied.once("error", reject); });
  assert.equal(disabledMessage.type, "error");
  assert.match(disabledMessage.message, /disabled/);
  denied.terminate();
  const enabled = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ enabled: true }) });
  assert.equal(enabled.status, 200);
  const created = await fetch(base + "/v1/conversations", { method: "POST", headers, body: JSON.stringify({ cwd: dir }) });
  assert.equal(created.status, 201);
  const conversation = await created.json();
  const watch = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1/conversations/${conversation.id}/stream`, { headers });
  let answerResolve;
  const answer = new Promise(resolve => { answerResolve = resolve; });
  const initial = new Promise(resolve => { watch.once("open", resolve); });
  watch.on("message", data => {
    const frame = JSON.parse(data.toString());
    const entry = frame.view?.entries?.find(item => item.kind === "pi.assistant" && item.text);
    if (entry) answerResolve(entry.text);
  });
  await initial;
  const sent = await fetch(base + `/v1/conversations/${conversation.id}/messages`, {
    method: "POST", headers, body: JSON.stringify({ requestId: "tts-fixture", mode: "prompt", content: "fixture speech test" }),
  });
  assert.equal(sent.status, 202);
  const fixtureText = await Promise.race([answer, sleep(15000, undefined, { ref: false }).then(() => { throw new Error("fixture answer timed out"); })]);
  assert.match(fixtureText, /Fixture completed/);
  watch.terminate();
  const ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1/tts`, {headers: {authorization: `Bearer ${endpoint.token}`}});
  const events = []; const waiting = [];
  ws.on('message', (data, binary) => {const e = binary ? {type: 'audio', data} : JSON.parse(data.toString()); if (waiting.length) waiting.shift()(e); else events.push(e);});
  const next = () => events.length ? Promise.resolve(events.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout: ' + logs)), 35000);
    waiting.push(value => {clearTimeout(timer); resolve(value);});
  });
  assert.equal((await next()).type, 'ready');
  ws.send(JSON.stringify({text: fixtureText}));
  let bytes = 0, nonzero = false;
  for (;;) { const event = await next(); if (event.type === 'finished') break; assert.equal(event.type, 'audio'); bytes += event.data.length; nonzero ||= event.data.some(byte => byte !== 0); if (!real) assert.deepEqual([...event.data], [3, 0, 4, 0]); }
  assert.ok(bytes > (real ? 24000 : 0), `too little audio: ${bytes}`);
  assert.ok(nonzero, 'audio is silent');
  const closed = new Promise(resolve => ws.once("close", resolve));
  const disabled = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(disabled.status, 200);
  await closed;
  const status = await (await fetch(base + "/v1/tts/status", { headers })).json();
  assert.equal(status.enabled, false);
  console.log(`${real ? 'Real Phonon TTS' : 'TTS fixture'}: authenticated daemon produced ${bytes} PCM bytes`);
} finally { if (server.exitCode === null && server.signalCode === null) { const exited = new Promise(resolve => server.once('exit', resolve)); server.kill('SIGKILL'); await exited; } rmSync(dir, {recursive: true, force: true}); }
