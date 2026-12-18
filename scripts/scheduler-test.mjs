import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const home = await mkdtemp(join(tmpdir(), "meter-scheduler-"));
let endpoint;
function request(path, method = 'GET', value) {
  const body = value === undefined ? undefined : JSON.stringify(value);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: endpoint.port, path, method, headers: { authorization: "Bearer " + endpoint.token, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) } }, res => {
      let text = ''; res.setEncoding('utf8').on('data', chunk => text += chunk).on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`${method} ${path}: ${res.statusCode} ${text}`));
        resolve(text ? JSON.parse(text) : undefined);
      });
    });
    req.on('error', reject); req.setTimeout(10000, () => req.destroy(new Error('Request timed out'))); req.end(body);
  });
}
async function until(fn, predicate, description) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { const value = await fn(); if (predicate(value)) return value; await sleep(100); }
  throw new Error(`Timed out waiting for ${description}`);
}
let child;
async function start() {
  child = spawn(process.env.TEST_SERVER ?? process.execPath, process.env.TEST_SERVER ? [] : ["server/main.ts"], {
    env: { ...process.env, METER_HOME: home, PI_PROVIDER: "fixture", PI_TRANSPORT: "tcp" }, stdio: "inherit",
  });
  await until(async () => { endpoint = JSON.parse(await readFile(join(home,"endpoint.json"),"utf8").catch(() => "null")); return endpoint && request("/v1/server").catch(() => null); }, x => x?.ready, "daemon");
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  child.kill();
  await once(child, "exit");
}
const base = id => "/v1/conversations/" + id;
const send = (id, content) => request(base(id)+"/messages", "POST", { mode: "prompt", requestId: randomUUID(), content });
const entries = async id => (await request(base(id)+"/entries")).entries;
async function call(id, tool, args = {}) {
  const before = (await entries(id)).at(-1)?.id ?? 0;
  await send(id, "fixture:" + tool + " " + JSON.stringify(args));
  const result = await until(() => entries(id), rows => rows.some(e => +e.id > +before && e.toolName === tool), tool);
  const record = result.find(e => +e.id > +before && e.toolName === tool);
  await until(() => entries(id), rows => rows.some(e => +e.id > +record.id && e.kind === "pi.assistant"), "final text");
  return record;
}
const api = (action, args={}) => request("/v1/schedules","POST",{action,...args});
const ref = t => ({id:t.id,revision:t.revision});
const spec = { name:"Review", kind:"prompt", text:"Review the report", start:"2099-01-02T11:30", zone:"America/Chicago", repeat:"once" };
const newTask = async (target, fields={}) => (await api("create",{target,spec:{...spec,...fields}})).items[0];
try {
  await start();
  const p = await request("/v1/conduits","POST",{name:"Planning"});
  const c = p.conduit.active;
  const worker = (await request("/v1/conversations","POST",{cwd:home,projectId:p.id})).id;
  const foreign = (await request("/v1/conversations","POST",{cwd:home})).id;
  const pane=randomUUID(), tab=randomUUID();
  const layout = {revision:0,tabs:[{id:tab,root:pane,nodes:[{id:pane,conversationId:worker}]}]};
  const save = (name, body) => request("/v1/workspaces/"+name,"PUT",body);
  await save("a",layout); await save("b",layout);
  const t = await newTask(worker);
  assert.equal(t.spec.lifetime,"open");
  assert.equal((await call(worker,"schedule_delete",ref(t))).toolSucceeded,false);
  assert.equal((await call(foreign,"schedule_list",{id:t.id})).toolSucceeded,false);
  const listed = JSON.parse((await call(c,"schedule_list")).text);
  assert.equal(listed.items[0].id,t.id);
  const nested = await call(worker,"codemode",{code:"text(await tools.schedule_delete("+JSON.stringify(ref(t))+"))"});
  assert.equal(nested.toolSucceeded,false,nested.text);
  await save("a",{revision:1,tabs:[],scheduleClose:"ask"});
  const close = {revision:1,tabs:[],scheduleClose:"ask"};
  await assert.rejects(save("b",close),/schedule_close/);
  await save("b",{...close,scheduleClose:"keep"});
  const kept = (await api("list")).items[0];
  assert.equal(kept.spec.lifetime,"persistent");
  await api("delete",ref(kept));
  const own = await call(worker,"schedule_create",{spec:{...spec,lifetime:"persistent",kind:"reminder"}});
  assert.ok(own.toolSucceeded,own.text);
  const created = JSON.parse(own.text).item;
  assert.equal((await call(worker,"schedule_delete",ref(created))).toolSucceeded,true);

  const reminder = await newTask(c,{kind:"reminder"});
  assert.equal(reminder.spec.lifetime,"persistent");
  const count = (await entries(c)).length;
  await api("run",{...ref(reminder),confirm:true});
  const delivery = await until(()=>api("poll"),v=>v.lease,"reminder");
  assert.equal(delivery.history[0].text,spec.text);
  assert.equal((await entries(c)).length,count);
  assert.equal((await api("poll")).history.length,0);
  await api("ack",{lease:delivery.lease});
  const task = await newTask(c,{repeat:"weekly"});
  await api("pauseAll");
  await stop(); await start();
  assert.ok((await api("list")).paused);
  await assert.rejects(api("run",ref(task)),/Paused/);
  const replacement = await request("/v1/conduits","PUT",{action:"replace",expected:c,projectId:p.id});
  const current = replacement.conduit.active;
  await api("resumeAll");
  await send(current,"fixture:tool-clock");
  await api("run",ref(task));
  const waiting = await until(()=>api("list",{id:task.id}),v=>v.history[0]?.status==="queued","queued followup");
  assert.equal(waiting.items[0].next,task.next);
  await assert.rejects(api("run",ref(waiting.items[0])),/already running/);
  const deleted = await api("delete",ref(waiting.items[0]));
  assert.match(deleted.message,/handed off/);
  await until(()=>api("list"),v=>v.history.some(r=>r.schedule===task.id && r.status==="completed"),"scheduled completion");
  assert.equal((await entries(current)).filter(e=>e.kind==="meter.schedule").length,1);
  assert.equal((await entries(c)).length,count);
  console.log("Scheduling integration passed");
} finally { await stop(); await rm(home,{recursive:true,force:true}); }
