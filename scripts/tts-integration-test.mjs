import { withSpeechDaemon } from './tts-test-daemon.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';

await withSpeechDaemon(async (dir, real, logs, restart) => {
  const endpoint = JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'));
  const base = `http://127.0.0.1:${endpoint.port}`;
  const headers = { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" };
  const denied = new WebSocket(`ws://127.0.0.1:${endpoint.port}/v1/tts`, { headers });
  const disabledMessage = await new Promise((resolve, reject) => { denied.once("message", data => resolve(JSON.parse(data.toString()))); denied.once("error", reject); });
  assert.equal(disabledMessage.type, "error");
  assert.match(disabledMessage.message, /disabled/);
  denied.terminate();
  const initialStatus = await (await fetch(base + "/v1/tts/status", { headers })).json();
  assert.equal(initialStatus.tableMode, "adaptive");
  assert.equal(initialStatus.speed, 125);
  const speed = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ speed: 110 }) });
  assert.equal((await speed.json()).speed, 110);
  const badSpeed = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ speed: 175 }) });
  assert.equal(badSpeed.status, 400);
  assert.equal(initialStatus.readWhileGenerating, true);
  const streaming = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ readWhileGenerating: false }) });
  assert.equal((await streaming.json()).readWhileGenerating, false);
  const mode = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ tableMode: "announce" }) });
  assert.equal(mode.status, 200);
  assert.equal((await mode.json()).tableMode, "announce");
  const invalidMode = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ tableMode: "invalid" }) });
  assert.equal(invalidMode.status, 400);
  const enabled = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ enabled: true }) });
  assert.equal(enabled.status, 200);
  assert.equal((await enabled.json()).tableMode, "announce");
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
    const timer = setTimeout(() => reject(new Error('timeout: ' + logs())), 35000);
    waiting.push(value => {clearTimeout(timer); resolve(value);});
  });
  assert.equal((await next()).type, 'ready');
  ws.send(JSON.stringify({text: fixtureText}));
  let bytes = 0, nonzero = false;
  for (;;) { const event = await next(); if (event.type === 'finished') break; assert.equal(event.type, 'audio'); bytes += event.data.length; nonzero ||= event.data.some(byte => byte !== 0); if (!real) assert.deepEqual([...event.data], [3, 0, 4, 0]); }
  assert.ok(bytes > (real ? 24000 : 0), `too little audio: ${bytes}`);
  assert.ok(nonzero, 'audio is silent');
  if (!real) {
    ws.send(JSON.stringify({ text: "speed fixture" }));
    assert.deepEqual([...(await next()).data], ["1".charCodeAt(0), 0]);
    assert.equal((await next()).type, "finished");
    const changed = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ speed: 120 }) });
    assert.equal(changed.status, 200);
    ws.send(JSON.stringify({ text: "speed fixture" }));
    assert.deepEqual([...(await next()).data], ["3".charCodeAt(0), 0]);
    assert.equal((await next()).type, "finished");
    await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ speed: 110 }) });
  } else {
    const durations = [];
    for (const speed of [100, 125, 100]) {
      ws.send(JSON.stringify({ text: "The server is ready. You can start reading the first sentence while the rest of the response is still arriving.", speed }));
      let size = 0;
      for (;;) { const event = await next(); if (event.type === "finished") break; assert.equal(event.type, "audio"); size += event.data.length; }
      durations.push(size);
    }
    assert.ok(durations[1] > 0 && durations[1] < Math.min(durations[0], durations[2]), `native speed did not change: ${durations}`);
  }
  const closed = new Promise(resolve => ws.once("close", resolve));
  const disabled = await fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ enabled: false }) });
  assert.equal(disabled.status, 200);
  await closed;
  const status = await (await fetch(base + "/v1/tts/status", { headers })).json();
  assert.equal(status.enabled, false);
  assert.equal(status.tableMode, "announce");
  const db = new DatabaseSync(join(dir, "app.sqlite"), { readOnly: true });
  assert.deepEqual(JSON.parse(db.prepare("SELECT body FROM speech_settings WHERE id=1").get().body), { enabled: false, tableMode: "announce", readWhileGenerating: false, speed: 110 });
  db.close();
  await restart();
  const restartedEndpoint = JSON.parse(readFileSync(join(dir, "endpoint.json"), "utf8"));
  const restarted = await (await fetch(`http://127.0.0.1:${restartedEndpoint.port}/v1/tts/status`, { headers: { authorization: `Bearer ${restartedEndpoint.token}` } })).json();
  assert.equal(restarted.speed, 110);
  assert.equal(restarted.tableMode, "announce");
  assert.equal(restarted.readWhileGenerating, false);
  assert.equal(restarted.enabled, false);
  console.log(`${real ? 'Real Phonon TTS' : 'TTS fixture'}: authenticated daemon produced ${bytes} PCM bytes`);
});

// Existing settings are loaded on startup, including pre-table settings files.
for (const [stored, expected, streaming, expectedSpeed] of [
  [{ enabled: true, tableMode: "read", readWhileGenerating: false, speed: 120 }, "read", false, 120],
  [{ enabled: true }, "adaptive", true, 125],
]) {
  await withSpeechDaemon(async dir => {
    const endpoint = JSON.parse(readFileSync(join(dir, "endpoint.json"), "utf8"));
    const headers = { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" };
    const base = `http://127.0.0.1:${endpoint.port}`;
    const status = await (await fetch(base + "/v1/tts/status", { headers })).json();
    assert.equal(status.enabled, true);
    assert.equal(status.tableMode, expected);
    assert.equal(status.readWhileGenerating, streaming);
    assert.equal(status.speed, expectedSpeed);
    const changes = await Promise.all([
      fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ enabled: false }) }),
      fetch(base + "/v1/tts/settings", { method: "PUT", headers, body: JSON.stringify({ tableMode: "skip" }) }),
    ]);
    for (const response of changes) assert.equal(response.status, 200);
    const final = await (await fetch(base + "/v1/tts/status", { headers })).json();
    assert.equal(final.enabled, false);
    assert.equal(final.tableMode, "skip");
  }, stored);
}
