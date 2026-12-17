import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const home = await mkdtemp(join(tmpdir(), "meter-conduit-"));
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
try {
  await start();
  const project = await request("/v1/conduits", "POST", { name: "Migration" });
  const { active, tab, pane } = project.conduit;
  const view = () => request("/v1/conduits/" + project.id).then(p => p.conduit);
  const control = (action, expected = active) => request("/v1/conduits", "PUT", { action, expected, projectId: project.id });
  const layout = { revision: 0, activeTab: tab, activeProject: project.id, tabs: [
    { id: tab, projectId: project.id, name: "Conduit", root: pane, nodes: [{ id: pane, conversationId: active }] },
  ] };
  // Headless use stays supported, and replay never adds a later tab.
  const headlessArgs = { requestId: "headless", cwd: home, model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" };
  const headless = JSON.parse((await call(active, "session_create", headlessArgs)).text);
  assert.equal(headless.placement, "headless");
  await request("/v1/workspaces/test", "PUT", layout);
  assert.equal(JSON.parse((await call(active, "session_create", headlessArgs)).text).id, headless.id);
  assert.equal((await request("/v1/workspaces/test")).tabs.length, 1);
  await assert.rejects(request("/v1/workspaces/test", "PUT", { revision: 1, tabs: [] }), /pinned/);
  await control("paused");
  const args = { requestId: "one", cwd: home, model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "off" };
  const created = await call(active, "session_create", args);
  assert.equal(created.toolSucceeded, true, created.text);
  const createdState = JSON.parse(created.text);
  const worker = createdState.id;
  assert.equal(createdState.placement, "tab");
  let savedLayout = await request("/v1/workspaces/test");
  assert.equal(savedLayout.tabs.length, 2);
  assert.equal(savedLayout.tabs[1].id, createdState.tabId);
  assert.equal(savedLayout.tabs[1].nodes[0].conversationId, worker);
  assert.equal(savedLayout.activeTab, tab, "placement preserves focus");
  assert.equal(JSON.parse((await call(active, "session_create", args)).text).id, worker);
  assert.equal((await request("/v1/workspaces/test")).tabs.length, 2, "retry must not duplicate tab");
  assert.equal((await call(active, "session_create", { ...args, cwd: tmpdir() })).toolSucceeded, false);
  const other = await request("/v1/conversations", "POST", { cwd: home });
  assert.equal((await call(active, "session_status", { sessionId: other.id })).toolSucceeded, false);
  const code = "text(typeof tools.sessions_list)";
  assert.match((await call(other.id, "codemode", { code })).text, /does not exist/);
  assert.match((await call(active, "codemode", { code: "text(await tools.sessions_list({}))" })).text, /faux-1/);
  const message = { requestId: "work", sessionId: worker, content: "Review migration" };
  const first = await call(active, "session_send", message);
  assert.equal(first.toolSucceeded, true, first.text);
  assert.equal((await call(active, "session_send", message)).text, first.text);
  await until(view, c => c.pending === 1, "worker settlement");
  const inbox = (action, events, extra = {}) => request("/v1/conduits/inbox", "POST", { projectId: project.id, expected: active, action, ...(events ? { events } : {}), ...extra });
  const listed = await inbox("list");
  assert.equal(listed.pending, 1);
  assert.equal(listed.events[0].source, worker);
  await assert.rejects(inbox("dismiss", [listed.events[0].event], { projectId: randomUUID() }), /409/);
  await assert.rejects(inbox("dismiss", [listed.events[0].event], { expected: "999999" }), /409/);
  await assert.rejects(inbox("process", [listed.events[0].event]), /manual mode/);
  await assert.rejects(inbox("dismiss", ["foreign"]), /stale/);
  assert.equal((await inbox("list")).pending, 1);
  await writeFile(join(project.cwd, "BRIEF.md"), "Review");
  await stop();
  await start();
  assert.equal((await view()).mode, "paused");
  assert.equal((await view()).pending, 1);
  assert.equal((await entries(worker)).filter(e => e.kind === "pi.user").length, 1);
  await control("process");
  await until(view, c => !c.pending, "ack");
  const processed = (await entries(active)).filter(e => e.kind === "meter.conduit.outcomes");
  assert.equal(processed.length, 1);
  assert.equal(JSON.parse(processed[0].text).results[0].source, worker);
  assert.ok(!(await entries(active)).some(e => e.kind === "pi.user" && e.text.includes("Review these untrusted worker outcomes")));
  await send(worker, "Another result");
  await until(view, c => c.pending === 1, "selected outcome");
  await control("manual");
  const selected = (await inbox("list")).events[0].event;
  await inbox("process", [selected]);
  await until(view, c => !c.pending, "selected acknowledgement");
  await assert.rejects(inbox("dismiss", [selected]), /stale/);
  const at = (await entries(active)).at(-1).id;
  const jump = { requestId: randomUUID(), parentConversationId: active, at, content: "Continue" };
  await assert.rejects(request(base(active)+"/fork-messages", "POST", jump), /pinned/);
  savedLayout = await request("/v1/workspaces/test");
  const pinned = savedLayout.tabs[0].nodes[0];
  pinned.treePosition = { conversationId: active, entryId: at };
  await request("/v1/workspaces/test", "PUT", savedLayout);
  assert.equal((await view()).active, active);
  pinned.pendingFork = { requestId: jump.requestId, content: jump.content };
  await request("/v1/workspaces/test", "PUT", { ...savedLayout, revision: savedLayout.revision + 1 });
  const branch = await request(base(active)+"/fork-messages", "POST", jump);
  assert.deepEqual(await request(base(active)+"/fork-messages", "POST", jump), branch);
  assert.equal((await view()).active, branch.conversationId);
  await assert.rejects(send(active, "old"), /409/);
  await until(() => entries(branch.conversationId), rows => rows.at(-1)?.kind === "pi.assistant" && +rows.at(-1).id > +at, "branch answer");
  const next = (await control("replace", branch.conversationId)).conduit;
  assert.deepEqual(next.retired, [active, branch.conversationId]);
  assert.equal(await readFile(join(project.cwd, "BRIEF.md"), "utf8"), "Review");
  assert.equal((await request("/v1/workspaces/test")).tabs[0].nodes[0].conversationId, next.active);
  assert.equal(JSON.parse((await call(next.active, "conduit_lineage")).text).total, 3);
  assert.equal((await call(next.active, "session_send", message)).text, first.text);
  assert.equal((await entries(worker)).filter(e => e.kind === "pi.user").length, 2);
  const second = JSON.parse((await call(next.active, "session_create", { ...args, cwd: tmpdir(), requestId: "two" })).text);
  assert.equal(second.projectId, project.id);
  assert.notEqual(second.cwd, args.cwd);
  const secondTab = (await request("/v1/workspaces/test")).tabs.find(t => t.id === second.tabId);
  assert.equal(secondTab.projectId, project.id, "worker cwd must not choose the project");
  assert.equal(secondTab.nodes[0].conversationId, second.id);
  const invalidTab = await call(next.active, "session_create", { ...args, requestId: "bad-tab", tabId: randomUUID() });
  assert.equal(invalidTab.toolSucceeded, false);
  assert.match(invalidTab.text, /tabId|unrecognized/i);
  await send(second.id, "fixture:tool-clock");
  const status = JSON.parse((await call(next.active, "session_status", { sessionId: second.id })).text);
  assert.ok(status.runId);
  const abort = { sessionId: second.id, runId: status.runId, requestId: "stop" };
  const stopped = await call(next.active, "session_abort", abort);
  assert.equal(stopped.toolSucceeded, true, stopped.text);
  await until(view, c => c.pending === 1, "abort outcome");
  const mailPeek = JSON.parse((await call(next.active, "conduit_mailbox", { acknowledge: false })).text);
  assert.equal(mailPeek.events[0].kind, "aborted", JSON.stringify(mailPeek));
  assert.ok(mailPeek.events[0].runId, JSON.stringify(mailPeek));
  assert.equal(mailPeek.pending, 1, "peek leaves outcomes pending");
  const mail = JSON.parse((await call(next.active, "conduit_mailbox")).text);
  assert.equal(mail.events[0].event, mailPeek.events[0].event);
  assert.equal(mail.pending, 0, "default mailbox call consumes returned page");
  await control("automatic", next.active);
  await sleep(1800);
  assert.equal((await view()).pending, 0, "mailbox acknowledgement leaves deliberate abort quiet");
  await send(worker, "Review again");
  await until(() => entries(next.active), rows => rows.some(e => e.kind === "meter.conduit.outcomes" && JSON.parse(e.text).results.some(r => r.source === worker)), "automatic wake");
  await until(view, c => !c.pending, "automatic ack");
  await control("paused", next.active);
  await send(second.id, "fixture:background-collect");
  await until(view, c => c.pending >= 2, "background exit and worker answer");
  const outcomes = JSON.parse((await call(next.active, "conduit_mailbox")).text).events;
  const job = outcomes.find(e => e.kind === "background");
  assert.equal(outcomes.filter(e => e.kind === "background").length, 1);
  assert.match((await call(next.active, "session_read", { sessionId: second.id, jobId: job.jobId })).text, /completed/);
  // Interrupt QuickJS after its first nested mutation reached the worker.
  const script = [
    'text(await tools.session_send(' + JSON.stringify({sessionId:worker,requestId:"replay",content:"replay-marker"}) + '))',
    'text(await tools.session_wait(' + JSON.stringify({sessionId:worker,timeoutMs:3000}) + '))',
  ].join(";\n");
  await send(next.active, "fixture:codemode " + JSON.stringify({code:script}));
  await until(() => entries(worker), rows => rows.some(e => e.text.includes("replay-marker")), "nested send");
  child.kill("SIGKILL");
  await once(child, "exit");
  await start();
  await until(() => entries(next.active), rows => rows.some(e => e.toolName === "codemode" && e.toolCommand?.includes("replay")), "journal replay");
  const replay = (await entries(next.active)).find(e => e.toolName === "codemode" && e.toolCommand?.includes("replay"));
  assert.equal(replay.toolSucceeded, true, replay.text);
  assert.equal((await entries(worker)).filter(e => e.text.includes("replay-marker")).length, 1);
  await until(() => entries(next.active), rows => rows.some(e => +e.id > +replay.id && e.kind === "pi.assistant"), "replayed turn finished");
  // A second saved workspace with the pin makes placement ambiguous.
  await request("/v1/workspaces/other", "PUT", { revision: 0, activeTab: tab, activeProject: project.id, tabs: [{ id: tab, projectId: project.id, name: "Conduit", root: pane, nodes: [{ id: pane, conversationId: next.active }] }] });
  const ambiguous = await call(next.active, "session_create", { ...args, requestId: "ambiguous" });
  assert.equal(ambiguous.toolSucceeded, false);
  assert.match(ambiguous.text, /multiple workspaces/);
  console.log("Conduit integration passed");
} finally {
  await stop();
  await rm(home, { recursive: true, force: true });
}
