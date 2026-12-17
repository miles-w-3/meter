import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { tts } from '../server/tts.ts';
import { setupSpeechAssets } from './tts-test-assets.mjs';

const dir = mkdtempSync(join(tmpdir(), 'meter-tts-test-'));
const worker = join(dir, 'meter-tts');
writeFileSync(worker, `#!${process.execPath}\nrequire('node:fs').appendFileSync(require('node:path').join(require('node:path').dirname(process.argv[2]), 'starts'), 'start\\n');const frame=(k,b=Buffer.alloc(0))=>{let h=Buffer.alloc(5);h[0]=k.charCodeAt();h.writeUInt32BE(b.length,1);process.stdout.write(Buffer.concat([h,b]))};frame('R');let pending=Buffer.alloc(0);process.stdin.on('data',chunk=>{pending=Buffer.concat([pending,chunk]);while(pending.length>=5){let n=pending.readUInt32BE(1);if(pending.length<n+5)return;let tag=pending[0];let text=pending.subarray(5,n+5).toString();pending=pending.subarray(n+5);if(text==='speed'){frame('A',Buffer.from([tag,0]));frame('F');continue}if(text==='hold')continue;if(text==='burst'){for(let i=0;i<160;i++)frame('A',Buffer.alloc(8192,7));frame('F');continue}frame('A',Buffer.from([1,0,2,0]));frame('F')}});\n`);
chmodSync(worker, 0o755);
const service = tts(dir, dir, 100, path => { try { return !!readFileSync(join(path, 'manifest.json')); } catch { return false; } });
assert.equal(service.status, 'model_missing');
setupSpeechAssets(dir);
const server = createServer();
const wss = new WebSocketServer({ server });
wss.on('connection', service.attach);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `ws://127.0.0.1:${server.address().port}`;
function client() {
  const ws = new WebSocket(url);
  const events = []; const waiters = [];
  ws.on('message', (data, binary) => {
    const event = binary ? { type: 'audio', data } : JSON.parse(data.toString());
    if (waiters.length) waiters.shift()(event); else events.push(event);
  });
  return { ws, next: () => events.length ? Promise.resolve(events.shift()) : new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for frame')), 3000);
    waiters.push(event => { clearTimeout(timer); resolve(event); });
  }) };
}
try {
  assert.equal(service.status, 'ready');
  const a = client();
  assert.equal((await a.next()).type, 'ready');
  a.ws.send(JSON.stringify({text: 'First paragraph.'}));
  const audio = await a.next(); assert.equal(audio.type, 'audio'); assert.deepEqual([...audio.data], [1, 0, 2, 0]);
  assert.equal((await a.next()).type, 'finished');
  for (const [speed, tag] of [[undefined, 'T'], [100, '0'], [110, '1'], [115, '2'], [120, '3'], [125, 'T'], [100, '0']]) {
    a.ws.send(JSON.stringify({text: 'speed', speed}));
    assert.deepEqual([...(await a.next()).data], [tag.charCodeAt(0), 0]);
    assert.equal((await a.next()).type, 'finished');
  }
  a.ws.send(JSON.stringify({text: 'burst'}));
  let bytes = 0;
  for (;;) { const event = await a.next(); if (event.type === 'finished') break; assert.equal(event.type, 'audio'); bytes += event.data.length; }
  assert.equal(bytes, 160 * 8192, 'large audio must be delivered without dropping frames');
  a.ws.send(JSON.stringify({text: 'hold'}));
  const b = client();
  assert.equal((await a.next()).type, 'replaced');
  assert.equal((await b.next()).type, 'ready');
  b.ws.send(JSON.stringify({text: 'Second paragraph.'}));
  assert.equal((await b.next()).type, 'audio');
  assert.equal((await b.next()).type, 'finished');
  b.ws.close(); await once(b.ws, 'close');
  const c = client(); assert.equal((await c.next()).type, 'ready');
  c.ws.send(JSON.stringify({text: 'Warm worker.'}));
  assert.equal((await c.next()).type, 'audio'); assert.equal((await c.next()).type, 'finished');
  const before = readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').length;
  await new Promise(resolve => setTimeout(resolve, 180));
  c.ws.send(JSON.stringify({text: 'After idle.'}));
  assert.equal((await c.next()).type, 'audio'); assert.equal((await c.next()).type, 'finished');
  const after = readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').length;
  assert.equal(after, before + 1, 'idle worker must unload and restart on demand');
  c.ws.close(); await once(c.ws, 'close');
  console.log('TTS fixture: worker startup, streaming, takeover, cancellation, warm reuse, and idle unload passed');
} finally {
  service.close(); wss.close(); server.close(); rmSync(dir, {recursive: true, force: true});
}
