import { branchSettings } from "./branch-settings.ts";
import { scheduler, ScheduleError, ScheduleCursorExpired } from "./scheduler.ts";
import { scheduleTools } from "./schedule-tools.ts";
import { scheduleRequest } from "../contracts/schemas.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { type ConversationInit } from "@earendil-works/pi-durable";
import { supervisorExtension, prompt, type Command } from "./conduit-tools.ts";
import { activate, register, type Group } from "./conduit-state.ts";
import { mailbox, clip } from "./conduit-mail.ts";
import { conduitCreate, conduitAction, conduitInboxRequest, conduitRequest, conduitStop, conduitModelChange } from "../contracts/schemas.ts";
import { submitConduitRequest, conduitRequestResult } from "./conduit-requests.ts";
import { inspectImage } from "../contracts/images.ts";
import type { ImageAttachment } from "../contracts/schemas.ts";
import { UtilityTitles } from "./utility.ts";
import { utilitySettings } from "../contracts/schemas.ts";
import { claudeProviderId, claudeSessionsBusy } from "./claude-code/session-guard.ts";
import { createCatalog } from "./catalog.ts";
import { deliverBackground, discardBackground, enqueueBackground, recoverBackground } from "./background-queue.ts";
import { admitNotification, conduitNotification, NotificationBusy } from "./notifications.ts";
import "./oauth-setup.ts";
import { fetchCodexUsage } from "./codex-usage.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Conversation, ConversationId, Cursor, EntryId, LiveState } from "@earendil-works/pi-durable";
import { WebSocket, WebSocketServer } from "ws";
import type * as wire from "../contracts/schemas.ts";
import { abortInput, conversationFrame, createInput, cwdInput, defaultSettings, forkInput, layout, projectInput, projectRenameInput, providerSessions, providerSetting, selectionChange, speechSetting, submitInput, toolSettingsChange } from "../contracts/schemas.ts";
import type { z, ZodType } from "zod";
import { abortTarget, admit, completedFork, contextBreakdown, contextTokens, entryDiffs, entryText, entryImages, entryUserMessage, EntryProjections, forkAndAdmit, FrameEncoder, historyCursor, maxFrameBytes, NavigationBusy, openHarness, project, projectEntries, RequestConflict, steerQueued, recallQueued } from "./durable.ts";
import type { Provider } from "./durable.ts";

import { WebSearch } from "./tools/web-search.ts";
import { discoverHistoryTree } from "./tree.ts";
import { dictation, dictationWorkerDirectory } from "./dictation.ts";
import { tts } from "./tts.ts";
import { installSpeech } from "./tts-install.ts";
import { InvalidLayout, LayoutConflict, ProjectNameConflict, Workspaces } from "./workspaces.ts";
import { allocateConduitDirectory } from "./conduit-directory.ts";
import { BackgroundJobs, type BackgroundNotice } from "./background-jobs.ts";
import { userAgentInstructions } from "./agent-prompt.ts";
import { meterHome } from "./paths.ts";

process.umask(0o077);
// Prefer longer prompt-cache retention when the provider supports it.
process.env.PI_CACHE_RETENTION ??= "long";
const data = meterHome();
// PI_PROVIDER is only a test-mode switch. Ordinary providers are selected per conversation.
const provider = process.env.PI_PROVIDER === "fixture" || process.env.PI_PROVIDER === "openai-smoke"
  ? process.env.PI_PROVIDER : "";
await mkdir(data, { recursive: true, mode: 0o700 });
const directory = await lstat(data);
if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o077)) {
  throw new Error("Workspace data directory must be private and owned by the current user: " + data);
}
const lock = new DatabaseSync(join(data, "writer-lock.sqlite"));
lock.exec("BEGIN EXCLUSIVE");
const transport = process.env.PI_TRANSPORT || "unix";
if (transport !== "unix" && transport !== "tcp") throw new Error("PI_TRANSPORT must be unix or tcp");
const tcp = transport === "tcp";
const token = tcp ? randomBytes(32).toString("hex") : "";
const socketPath = join(data, "workspace.sock");
const endpointPath = join(data, "endpoint.json");
if (!tcp) {
  const previous = await lstat(socketPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (previous) {
    if (!previous.isSocket()) throw new Error("Refusing to replace a non-socket path");
    await unlink(socketPath);
  }
}
function allowed(req: IncomingMessage) {
  if (req.headers.origin) return false;
  if (!tcp) return true;
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(req.headers.authorization ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
const idPath = join(data, "server-id");
let id = (await readFile(idPath, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "";
})).trim();
if (!id) {
  id = randomUUID();
  const temp = idPath + "." + randomUUID();
  await writeFile(temp, id + "\n", { flag: "wx" });
  await rename(temp, idPath);
}
const workspaces = new Workspaces(join(data, "app.sqlite"));
const webSearch = new WebSearch(() => workspaces.toolSettings());

const backgroundJobs = new BackgroundJobs(notice => queueBackgroundNotice(notice));
const supervisor = supervisorExtension(dispatch);
let schedules: ReturnType<typeof scheduler>;
const scheduling = scheduleTools((...args) => schedules.command(...args));
const { harness, storage, model, models, plugins, refreshTools, setClaudeEnabled, closeClaude } = await openHarness(
  join(data, "durable.sqlite"), provider as Provider, webSearch, {
    claudeEnabled: workspaces.providerEnabled(claudeProviderId),
    claudeSessions: workspaces.providerSessions(claudeProviderId),
    computedDiffs: () => workspaces.toolSettings().computedDiffs,
    webFetchEnabled: () => workspaces.toolSettings().webFetch.enabled,
    supervisor, scheduling, backgroundJobs,
    history: {
      enabled: () => workspaces.toolSettings().historyTools,
      projectFor: (conversationId, cwd) => workspaces.projectFor(conversationId, cwd),
    },
  },
);
const generation = randomUUID();
const capabilities = ["schedules", "conduit", "history", "retry-submit", "steer", "followup", "abort-target", "catalog", "workspace-layouts", "model-inventory", "model-defaults", "conversation-models", "tool-settings", "background-jobs"];
const automaticDictationDir = process.env.PI_DICTATION_DEFAULT_DIR === "1" ? process.env.PI_DICTATION_DIR : undefined;
const dictationDir = dictationWorkerDirectory(automaticDictationDir ? undefined : process.env.PI_DICTATION_DIR, data, automaticDictationDir || dirname(process.execPath), process.env.METER_DICTATION_ENGINE === "parakeet");
const voice = dictation(dictationDir, data);
const speechDir = process.env.PI_SPEECH_DIR ||
  (existsSync(join(dirname(process.execPath), "meter-tts")) ? dirname(process.execPath) : data);
// The deterministic fixture worker has no real model; never enable this in normal provider mode.
const fixtureSpeech = provider === "fixture" && process.env.PI_TTS_TEST_FIXTURE === "1";
// Import the previous speech settings file once; subsequent updates use app.sqlite.
let speechSettingData = workspaces.speechSettings();
if (!speechSettingData) {
  try { speechSettingData = speechSetting.parse(JSON.parse(await readFile(join(data, "speech-settings.json"), "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Invalid speech settings; using defaults"); }
}
let speechEnabled = speechSettingData?.enabled ?? false;
let speechTableMode = speechSettingData?.tableMode ?? "adaptive";
let speechReadWhileGenerating = speechSettingData?.readWhileGenerating ?? true;
let speechSpeed = speechSettingData?.speed ?? 125;
workspaces.saveSpeechSettings({ enabled: speechEnabled, tableMode: speechTableMode, readWhileGenerating: speechReadWhileGenerating, speed: speechSpeed });
const speech = tts(speechDir, data, undefined, fixtureSpeech ? path => existsSync(join(path, "manifest.json")) : undefined, () => speechSpeed);
declare const METER_GIT_REVISION: string;
declare const METER_GIT_DIRTY: boolean;
const revision = typeof METER_GIT_REVISION === "string" ? METER_GIT_REVISION : undefined;
const dirty = typeof METER_GIT_DIRTY === "boolean" ? METER_GIT_DIRTY : undefined;

// Fixed window: a busy monitor cannot postpone delivery indefinitely.
const wakeups = new Map<string, NodeJS.Timeout>();
function scheduleBackground(conversation: Awaited<ReturnType<typeof conversationFor>>) {
  const id = String(conversation.id);
  if (wakeups.has(id)) return;
  wakeups.set(id, setTimeout(() => {
    wakeups.delete(id);
    void deliverBackground(conversation).catch(error => console.error("Background delivery failed:", error));
  }, 750));
}
async function queueBackgroundNotice(notice: BackgroundNotice) {
  const binding = workspaces.groupFor(notice.job.conversationId);
  if (binding && binding.lineage.at(-1)?.conversation !== notice.job.conversationId) return;
  const conversation = await conversationFor(notice.job.conversationId);
  if (await enqueueBackground(conversation, notice)) scheduleBackground(conversation);
}

function reply(res: ServerResponse, status: number, body?: unknown) {
  if (body === undefined) res.writeHead(status).end();
  else res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

class Problem extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
async function parseBody<T>(req: IncomingMessage, schema: ZodType<T>, maxBytes = 224_000): Promise<T> {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new Problem(400, "invalid_request", "Expected a JSON body");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new Problem(400, "invalid_request", "Request body too large");
    chunks.push(chunk);
  }
  try { return schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
  catch { throw new Problem(400, "invalid_request", "Invalid JSON request fields"); }
}

async function conversationFor(value: string) {
  const number = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Problem(404, "not_found", "Conversation not found");
  }
  const conversation = await harness.conversation(number as ConversationId, context);
  if (!conversation) throw new Problem(404, "not_found", "Conversation not found");
  return conversation;
}

const titles = new UtilityTitles(workspaces, models);
const { metadata, processConversationTitle, catalog } = createCatalog(harness, workspaces, provider, conversationFor, id => titles.pending(id));

async function canonicalCwd(cwd: string) {
  if (!isAbsolute(cwd)) throw new Problem(400, "invalid_cwd", "Use an absolute execution-host directory");
  try {
    const path = await realpath(cwd);
    if ((await stat(path)).isDirectory()) return path;
  } catch { /* Invalid or inaccessible directory. */ }
  throw new Problem(400, "invalid_cwd", "Working directory is not accessible");
}

async function history(conversation: Conversation, before: string | null, at?: EntryId) {
  let maxEntryId: EntryId | undefined = at;
  if (before !== null) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(before)) throw new Problem(400, "invalid_cursor", "Invalid history cursor");
    const value = Number(Buffer.from(before, "base64url").toString("ascii"));
    if (!Number.isSafeInteger(value) || value < 1 || historyCursor(value) !== before) {
      throw new Problem(400, "invalid_cursor", "Invalid history cursor");
    }
    if (value === 1) return { entries: [] };
    maxEntryId = (at === undefined ? value - 1 : Math.min(at, value - 1)) as EntryId;
  }
  const page = await conversation.entries({ maxEntryId, order: "descending" }, 48, undefined, context);
  const entries = [...page.items].reverse();
  return { entries: projectEntries(entries).projected, before: page.next && entries.length ? historyCursor(entries[0].id) : undefined };
}

// Serialize cwd changes with input admission for the same conversation.
const controls = new Map<string, Promise<unknown>>();
async function control<T>(id: string, operation: () => Promise<T>) {
  const previous = controls.get(id);
  const current = (previous?.catch(() => undefined) ?? Promise.resolve()).then(operation);
  controls.set(id, current);
  try { return await current; }
  finally { if (controls.get(id) === current) controls.delete(id); }
}

function validateSelection(value: { model: { provider: string; modelId: string }; thinkingLevel: z.infer<typeof selectionChange>["thinkingLevel"] }) {
  const selected = models.getModel(value.model.provider, value.model.modelId);
  if (!selected) throw new Problem(400, "invalid_model", "Model is not in the current catalog");
  if (!getSupportedThinkingLevels(selected).includes(value.thinkingLevel)) throw new Problem(400, "invalid_thinking", "Thinking level is not supported by this model");
}

function currentDefaults(): z.infer<typeof wire.settings> {
  const saved = workspaces.defaults();
  if (saved) return { ...saved, source: "saved" };
  return { model: model ?? null, thinkingLevel: null, source: model ? provider === "fixture" ? "fixture" : "environment" : "unconfigured" };
}

// Admission and session-limit updates share a gate. A check alone is not
// enough: another client could start a run before reconfiguration finishes.
let sessionGate: Promise<void> = Promise.resolve();
async function withSessionGate<T>(operation: () => Promise<T>): Promise<T> {
  const previous = sessionGate;
  let release!: () => void;
  sessionGate = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try { return await operation(); } finally { release(); }
}

const mail = mailbox(workspaces.db, storage, harness);
workspaces.supervision = mail.info;
backgroundJobs.lifecycle = job => {
  const g = workspaces.groups.find(g => g.workers.some(w => w.id === job.conversationId));
  if (g) mail.job(g.id, job);
};
const workers = new Set<string>();
const dirtyWorkers = new Set<string>();
harness.observeCommits({
  advance({ changes }) {
    if (!workers.size) return;
    for (const change of changes) {
      if (change.type === "submission" && workers.has(String(change.value.conversationId)))
        dirtyWorkers.add(String(change.value.conversationId));
      if (change.type === "document" && change.kind === "change" && change.record.kind === "pi.live" &&
        workers.has(String(change.conversationId)) && change.value.runFailure)
        mail.rememberFailure((change.value as LiveState).runFailure);
    }
  },
  end() {},
});
async function projectBindings() {
  workspaces.groups = (await harness.snapshot(register, context))?.groups ?? [];
  for (const g of workspaces.groups) {
    for (const { conversation } of g.lineage) workspaces.associate(conversation, g.project);
    for (const worker of g.workers) {
      try { workspaces.placeWorker(g, worker); }
      catch (error) { console.error("Conduit worker placement", worker.id, error); }
      if (workers.has(worker.id)) continue;
      workspaces.associate(worker.id, g.project);
      workers.add(worker.id);
      dirtyWorkers.add(worker.id);
    }
  }
}
await projectBindings();
schedules = scheduler({
  workspaces, storage, harness, daemon: id, resolve: conversationFor, gate: withSessionGate,
  validate: async c => { writable(String(c.id)); checkModel((await c.agent(context)).model); },
});
workspaces.onClosing = schedules.closing;
await schedules.start();
harness.resume();

function group(project: string) {
  const g = workspaces.groups.find(g => g.project === project);
  if (!g) throw new Problem(404, "not_found", "Conduit not found");
  return g;
}
function activeGroup(caller: string) {
  const g = workspaces.groups.find(g => g.lineage.at(-1)?.conversation === caller);
  if (!g) throw new NavigationBusy("No active Conduit authority");
  return g;
}
function writable(id: string) {
  const g = workspaces.groupFor(id);
  if (g && g.lineage.at(-1)?.conversation !== id) throw new NavigationBusy("Historical supervisor is read-only");
}
function projectView(project: string) {
  group(project);
  return workspaces.decorate(workspaces.db.prepare("SELECT * FROM projects WHERE id=?").get(project)!);
}
function workerInit(project?: string, request?: string, fingerprint?: string, placement?: Group["workers"][number]["placement"]): ConversationInit | undefined {
  if (!project || !workspaces.groups.some(g => g.project === project)) return;
  return async (tx, id) => {
    const g = (await tx.doc(register)).groups.find(g => g.project === project)!;
    g.workers.push(request ? { id: String(id), request, fingerprint: fingerprint!, ...(placement ? { placement } : {}) } : { id: String(id) });
  };
}
async function createSupervisor(input: z.infer<typeof conduitCreate>, previous?: Group) {
  if (input.selection) validateSelection(input.selection);
  const defaults = currentDefaults();
  const old = previous?.lineage.at(-1)?.conversation;
  const agent = old ? await (await conversationFor(old)).agent(context) : undefined;
  const instructions = await userAgentInstructions(workspaces.toolSettings().userAgentsMd);
  let root: string;
  let project: string;
  if (previous) {
    root = await canonicalCwd(projectView(previous.project).cwd);
    project = previous.project;
  } else {
    workspaces.assertProjectNameAvailable(input.name);
    root = await allocateConduitDirectory(data, input.name, path => !!workspaces.projectAtCwd(path));
    try {
      const created = workspaces.register(root, input.name);
      if (!created) throw new Problem(409, "project_exists", "A project already uses this directory. Select it or rename it instead.");
      project = String(created.id);
    } catch (error) {
      // Remove only our own empty reservation, and never a directory another
      // project registered while allocation was in progress.
      if (!workspaces.projectAtCwd(root)) await rmdir(root).catch(() => {});
      throw error;
    }
  }
  await harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { cwd: root, model: input.selection?.model ?? agent?.model ?? defaults.model ?? undefined,
      thinkingLevel: input.selection?.thinkingLevel ?? agent?.thinkingLevel ?? defaults.thinkingLevel ?? undefined,
      instructions: [instructions, prompt].filter(Boolean).join("\n\n"), extensions: { add: [supervisor] } },
    init: async (tx, id) => {
      if (old) return activate(tx, project, old, id);
      (await tx.doc(register)).groups.push({ id: randomUUID(), project, tab: randomUUID(), pane: randomUUID(),
        lineage: [{ conversation: String(id), reason: "create", activated: Date.now() }], workers: [], provisional: [] });
    },
  }, context);
  await projectBindings();
  if (!previous && input.supervision === "automatic") mail.set(projectView(project).conduit!.id, "automatic");
  return projectView(project);
}

async function state(id: string) {
  const c = await conversationFor(id);
  const live = await harness.snapshot(LiveDoc, c.id, context);
  const inbox = await harness.snapshot(InboxDoc, c.id, context);
  const last = (await storage.scanSubmissions({ conversationId: c.id, order: "descending" }, 1, undefined, context)).items[0];
  return { ...await metadata(c), runId: live?.run && String(live.run.taskId), pending: inbox?.items.length ?? 0,
    status: live?.run ? "running" : live?.runFailure ? "failed" : "idle", failure: live?.runFailure?.reason,
    last: last && { submissionId: String(last.id), status: last.status, reason: last.reason, answer: last.answer && String(last.answer) } };
}
async function dispatch(caller: string, command: Command, signal?: AbortSignal): Promise<unknown> {
  await sessionGate;
  signal?.throwIfAborted();
  const g = activeGroup(caller);
  if (command.name === "conduit_models") {
    const query = command.args.query.toLowerCase();
    return models.getModels().filter(m => (m.provider + "/" + m.id).toLowerCase().includes(query))
      .slice(0, 50).map(m => ({ provider: m.provider, modelId: m.id, thinkingLevels: getSupportedThinkingLevels(m) }));
  }
  if (command.name === "conduit_lineage") {
    const offset = command.args.offset ?? 0;
    return { total: g.lineage.length, bindings: g.lineage.slice().reverse().slice(offset, offset + 50) };
  }
  if (command.name === "conduit_mailbox") {
    const events = mail.pending(g.id, command.args.offset, command.args.acknowledge !== false);
    if (command.args.acknowledge !== false && events.length) mail.dismiss(g.id, events.map((event: { event: string }) => event.event));
    return { ...mail.info(g.id), events };
  }
  if (command.name === "sessions_list") {
    const offset = command.args.offset ?? 0;
    return { total: g.workers.length, sessions: await Promise.all(g.workers.slice(offset, offset + 32).map(w => state(w.id))) };
  }
  if (command.name === "session_create") {
    const args = command.args;
    return withSessionGate(async () => {
      const current = activeGroup(caller);
      const request = args.requestId;
      const fingerprint = JSON.stringify([args.cwd, args.model.provider, args.model.modelId, args.thinkingLevel]);
      const saved = current.workers.find(w => w.request === request);
      if (saved) {
        if (saved.fingerprint !== fingerprint) throw new RequestConflict("Worker request changed");
        workspaces.placeWorker(current, saved);
        return { ...await state(saved.id), placement: saved.placement ? "tab" : "headless", tabId: saved.placement?.tab };
      }
      if (current.workers.filter(w => w.request).length >= 64) throw new Error("Project limit of 64 supervisor-created workers reached");
      validateSelection(args);
      const workspace = workspaces.placementWorkspace(current);
      const placement = workspace ? { workspace, tab: randomUUID(), pane: randomUUID() } : undefined;
      const cwd = await canonicalCwd(args.cwd);
      const instructions = await userAgentInstructions(workspaces.toolSettings().userAgentsMd);
      signal?.throwIfAborted();
      const c = await harness.createConversation({ ownership: { kind: "ownerless" },
        agent: { cwd, instructions, model: args.model, thinkingLevel: args.thinkingLevel },
        init: workerInit(g.project, request, fingerprint, placement) }, context);
      await projectBindings();
      const worker = workspaces.groups.find(group => group.id === g.id)!.workers.find(w => w.id === String(c.id))!;
      workspaces.placeWorker(current, worker);
      return { ...await state(String(c.id)), placement: placement ? "tab" : "headless", tabId: placement?.tab };
    });
  }
  const id = command.args.sessionId;
  const worker = g.workers.some(w => w.id === id);
  if (!worker && !(command.name === "session_read" && g.lineage.some(b => b.conversation === id)))
    throw new Error("Target outside this worker group");
  const c = await conversationFor(id);
  if (command.name === "session_status") return state(id);
  if (command.name === "session_read") {
    const a = command.args;
    if (a.jobId) {
      const row = workspaces.db.prepare("SELECT body FROM outcomes WHERE event=? AND owner=? AND source=?").get(a.jobId, g.id, id);
      return row ? clip(String(row.body), a.offset) : { unavailable: true };
    }
    const page = await c.entries({ order: "descending", minEntryId: a.first ? Number(a.first) as EntryId : undefined,
      maxEntryId: a.last ? Number(a.last) as EntryId : undefined }, a.limit ?? 10, undefined, context);
    const entries = page.items.map(e => {
      const tool = e.model?.find(m => m.role === "toolResult");
      const assistant = e.model?.find(m => m.role === "assistant");
      const calls = assistant?.content.filter(b => b.type === "toolCall");
      const body = a.diffs ? JSON.stringify(entryDiffs(e)) :
        [entryText(e), assistant?.errorMessage, calls?.length && JSON.stringify(calls)].filter(Boolean).join("\n");
      return { conversationId: String(e.conversationId), entryId: String(e.id), kind: e.kind,
        tool: tool?.toolName, failed: tool?.isError, ...clip(body, a.offset, Math.floor(24000 / page.items.length)) };
    });
    return { entries, truncated: !!page.next || entries.some(e => e.truncated), unavailable: !entries.length };
  }
  if (command.name === "session_wait") {
    const initial = await state(id);
    const until = Date.now() + (command.args.timeoutMs ?? 15000);
    while (Date.now() < until) {
      await sleep(Math.min(500, until - Date.now()), undefined, { signal });
      activeGroup(caller);
      const current = await state(id);
      if (JSON.stringify(initial) !== JSON.stringify(current)) return { current, timeout: false };
    }
    return { current: await state(id), timeout: true };
  }
  return withSessionGate(() => control(id, async () => {
    activeGroup(caller);
    signal?.throwIfAborted();
    if (command.name === "session_abort") {
      const { runId, requestId } = command.args;
      const saved = workspaces.db.prepare("SELECT run FROM conduit_stops WHERE owner=? AND request=?").get(g.id, requestId);
      if (saved && saved.run !== id + "/" + runId) throw new RequestConflict("Stop target changed");
      if (!saved && !await abortTarget(harness, c, runId)) throw new NavigationBusy("Stale run");
      workspaces.db.prepare("INSERT OR IGNORE INTO conduit_stops VALUES(?,?,?)").run(g.id, requestId, id + "/" + runId);
      return { stopped: runId };
    }
    const { content, requestId } = command.args;
    const agent = await c.agent(context);
    await canonicalCwd(agent.cwd ?? "");
    signal?.throwIfAborted();
    const submissionId = await admit(c, { requestId: "conduit/" + g.id + "/" + requestId,
      mode: command.name === "session_send" ? "prompt" : command.name === "session_queue" ? "followup" : "steer",
      content: "[Conduit " + g.id + "]\n" + content },
      async () => checkModel(agent.model));
    return { submissionId };
  }));
}

async function changeSelection(conversation: Conversation, input: z.infer<typeof selectionChange>, binding?: {id: string; project: string}) {
  await conversation.commit(async (tx) => {
    if (binding) {
      const group = (await tx.doc(register)).groups.find(g => g.id === binding.id && g.project === binding.project);
      if (group?.lineage.at(-1)?.conversation !== String(conversation.id)) throw new Problem(409, "stale_conduit", "Conduit or supervisor changed");
    }
    const live = await tx.doc(LiveDoc, conversation.id);
    const inbox = await tx.doc(InboxDoc, conversation.id);
    if (live.run || inbox.items.length) throw new Problem(409, "busy", "Wait for the conversation and queued messages to finish");
    const agent = await tx.doc(AgentDoc, conversation.id);
    if ((agent.model?.provider ?? null) !== (input.expected.model?.provider ?? null) ||
        (agent.model?.modelId ?? null) !== (input.expected.model?.modelId ?? null) ||
        (agent.thinkingLevel ?? "off") !== input.expected.thinkingLevel) {
      throw new Problem(409, "selection_conflict", "Model selection changed in another window");
    }
    agent.model = input.model;
    agent.thinkingLevel = input.thinkingLevel;
  }, context);
}

// Use the admission transaction: a separate snapshot can queue behind this commit.
function validateMessageAdmission(images?: ImageAttachment[]): ConversationInit {
  return async (tx, id) => {
    const agent = await tx.doc(AgentDoc, id);
    checkMessage(agent.model, images);
  };
}

function checkMessage(selected: { provider: string; modelId: string } | undefined, images?: ImageAttachment[]) {
  if (!selected) throw new Problem(409, "model_unconfigured", "Set a default model and create a new conversation");
  const model = models.getModel(selected.provider, selected.modelId);
  if (!model) throw new Problem(409, "model_unavailable", "The conversation's model is not in the current catalog");
  if (!images?.length) return;
  if (!model.input.includes("image")) throw new Problem(400, "vision_unsupported", "The selected model does not support image input");
  for (const image of images) {
    if (inspectImage(Buffer.from(image.data, "base64"))?.mimeType !== image.mimeType)
      throw new Problem(400, "invalid_image", "Invalid image signature or dimensions");
  }
}

function checkModel(selected?: { provider: string; modelId: string }) {
  if (!selected || !models.getModel(selected.provider, selected.modelId))
    throw new NavigationBusy("Choose an available model first");
}

function previewing(g: Group, pendingOnly = false) {
  return workspaces.db.prepare("SELECT body FROM layouts WHERE instr(body,?)>0").all(g.pane)
    .some(row => layout.parse(JSON.parse(String(row.body))).tabs.some(t =>
      t.nodes.some(n => n.id === g.pane && n.conversationId === g.lineage.at(-1)!.conversation && (pendingOnly ? n.pendingFork : n.treePosition))));
}
async function processMail(g: Group, manual: boolean, events?: string[]) {
  const id = g.lineage.at(-1)!.conversation;
  activeGroup(id);
  if (!await mail.reconcile(g.id, id)) return false;
  const info = mail.info(g.id);
  if (!info.pending || (!manual && info.mode !== "automatic") || previewing(g)) return false;
  const c = await conversationFor(id);
  if ((await harness.snapshot(LiveDoc, c.id, context))?.run || (await harness.snapshot(InboxDoc, c.id, context))?.items.length) return false;
  const agent = await c.agent(context);
  try {
    return await mail.deliver(g.id, id, manual, (requestId, data) =>
      admitNotification(c, requestId, conduitNotification(data), async () => checkModel(agent.model)), events);
  } catch (error) {
    if (error instanceof NotificationBusy) return false;
    throw error;
  }
}
workspaces.db.exec("CREATE TABLE IF NOT EXISTS conduit_stops(owner TEXT,request TEXT,run TEXT,PRIMARY KEY(owner,request))");
let sweep = 0;
async function tick() {
  // An observer is a latency hint only. Rescan on restart and once a minute.
  const full = sweep++ % 40 === 0;
  for (const g of workspaces.groups) {
    for (const w of g.workers) {
      if (full) {
        try { workspaces.placeWorker(g, w); }
        catch (error) { console.error("Conduit worker placement", w.id, error); }
      }
      if (!dirtyWorkers.delete(w.id) && !full) continue;
      try { await mail.collect(g.id, w.id); }
      catch (error) { dirtyWorkers.add(w.id); console.error("Conduit collection", w.id, error); }
    }
    if (!mail.info(g.id).pending) continue;
    const id = g.lineage.at(-1)!.conversation;
    try { await withSessionGate(() => control(id, () => processMail(g, false))); }
    catch (error) { console.error("Conduit delivery", g.id, error); }
  }
}
let collecting: Promise<void> | undefined;
const collection = setInterval(() => {
  if (!collecting && workspaces.groups.length) collecting = tick().finally(() => { collecting = undefined; });
}, 1500);
collection.unref();

async function inventory(): Promise<z.infer<typeof wire.modelInventory>> {
  const providers = await Promise.all(models.getProviders().map(async (item): Promise<z.infer<typeof wire.providerInfo>> => {
    const plugin = plugins.get(item.id);
    const methods = plugin?.externalAuth ? [] : [
      ...(item.auth.apiKey ? [{ type: "api_key" as const, name: item.auth.apiKey.name, interactive: !!item.auth.apiKey.login }] : []),
      ...(item.auth.oauth ? [{ type: "oauth" as const, name: item.auth.oauth.name, interactive: true }] : []),
    ];
    const externalAuth = plugin?.externalAuth?.instruction;
    const catalogSource = plugin?.catalogSource?.();
    const enabled = plugin?.enabled?.();
    const sessions = plugin?.sessions?.get();
    const rawSessionStats = enabled ? await plugin?.sessionStats?.().catch(() => undefined) : undefined;
    const busy = sessions && rawSessionStats ? await claudeSessionsBusy(harness, rawSessionStats) : undefined;
    const sessionStats = rawSessionStats === undefined ? undefined : {
      ...rawSessionStats,
      processes: await Promise.all(rawSessionStats.processes.map(async (process) => ({
        ...process,
        ...(process.conversationId !== undefined
          ? { conversationTitle: await processConversationTitle(process.conversationId) }
          : {}),
      }))),
    };
    if (enabled === false) return { id: item.id, name: item.name, methods, status: "unconfigured", source: "Disabled", externalAuth, catalogSource, enabled, sessions, sessionsBusy: busy, sessionStats };
    try {
      if (plugin?.externalAuth) {
        const status = await plugin.externalAuth.status(AbortSignal.timeout(3000));
        return { id: item.id, name: item.name, methods, ...status, externalAuth, catalogSource, enabled, sessions, sessionsBusy: busy, sessionStats };
      }
      const check = await models.checkAuth(item.id, { signal: AbortSignal.timeout(3000) });
      return { id: item.id, name: item.name, methods, status: check ? "configured" : "unconfigured", source: check?.source, catalogSource };
    } catch {
      return { id: item.id, name: item.name, methods, status: "unknown", externalAuth, catalogSource, enabled, sessions, sessionsBusy: busy, sessionStats };
    }
  }));
  return { providers, models: models.getModels().map((item) => ({
    provider: item.provider, modelId: item.id, name: item.name, contextWindow: item.contextWindow,
    reasoning: item.reasoning, thinkingLevels: getSupportedThinkingLevels(item),
  })) };
}

let providerSettingTail: Promise<void> = Promise.resolve();
async function changeProviderSetting(enabled: boolean) {
  const operation = providerSettingTail.then(async () => {
    const previous = workspaces.providerEnabled(claudeProviderId);
    await setClaudeEnabled(enabled);
    try { workspaces.setProviderEnabled(claudeProviderId, enabled); }
    catch (error) { await setClaudeEnabled(previous); throw error; }
  });
  providerSettingTail = operation.catch(() => {});
  await operation;
}

// Apply and persist under the admission gate; restore the prior limits if either fails.
async function changeProviderSessions(value: z.infer<typeof providerSessions>) {
  const plugin = plugins.get(claudeProviderId);
  if (!plugin?.sessions) throw new Problem(404, "not_found", "Provider sessions are unavailable");
  const operation = providerSettingTail.then(async () => {
    await withSessionGate(async () => {
      const previous = plugin.sessions!.get();
      const processLimitsChanged =
        previous.keepaliveMinutes !== value.keepaliveMinutes ||
        previous.toolWaitMinutes !== value.toolWaitMinutes ||
        previous.maxParked !== value.maxParked;
      if (processLimitsChanged) {
        const stats = await plugin.sessionStats?.();
        if (!stats) throw new Problem(503, "unavailable", "Cannot verify Claude Code activity");
        if (await claudeSessionsBusy(harness, stats))
          throw new Problem(409, "busy", "Wait for the active Claude Code run or tool call to finish");
      }
      try {
        await plugin.sessions!.set(value);
        workspaces.setProviderSessions(claudeProviderId, value);
      } catch (error) {
        await plugin.sessions!.set(previous).catch(() => {});
        throw error;
      }
    });
  });
  providerSettingTail = operation.catch(() => {});
  await operation;
}

let stopping = false;
let speechInstall: AbortController | undefined;
async function route(req: IncomingMessage, res: ServerResponse) {
  if (!allowed(req)) throw new Problem(401, "unauthorized", "Unauthorized local endpoint");
  const url = new URL(req.url ?? "/", "http://workspace");
  if (url.pathname === "/v1/server" && req.method === "GET") {
    const status = voice.status;
    return reply(res, 200, {
      id, protocol: "v1", ready: true, provider, revision, dirty, generation, transport: tcp ? "tcp" : "unix",
      dictationEngine: voice.engine, dictation: status,
      agentPath: process.env.PATH, agentPathSource: process.env.METER_AGENT_PATH_SOURCE,
      storage: { dataDirectory: data, conversations: join(data, "durable.sqlite"), workspace: join(data, "app.sqlite") },
      capabilities: status === "ready" ? [...capabilities, "dictation"] : capabilities,
    } satisfies z.infer<typeof wire.serverInfo>);
  }
  if (stopping) throw new Problem(503, "server_stopping", "Backend is shutting down");
  if (url.pathname === "/v1/schedules" && req.method === "POST") {
    return reply(res, 200, await schedules.command(await parseBody(req, scheduleRequest)));
  }
  if (url.pathname === "/v1/tts/status" && req.method === "GET") {
    return reply(res, 200, { status: speech.status, downloading: !!speechInstall, enabled: speechEnabled, tableMode: speechTableMode, readWhileGenerating: speechReadWhileGenerating, speed: speechSpeed });
  }
  if (url.pathname === "/v1/tts/settings" && req.method === "PUT") {
    const update = await parseBody(req, speechSetting, 1024);
    const setting = { enabled: update.enabled ?? speechEnabled, tableMode: update.tableMode ?? speechTableMode, readWhileGenerating: update.readWhileGenerating ?? speechReadWhileGenerating, speed: update.speed ?? speechSpeed };
    workspaces.saveSpeechSettings(setting);
    speechEnabled = setting.enabled;
    speechTableMode = setting.tableMode;
    speechReadWhileGenerating = setting.readWhileGenerating;
    speechSpeed = setting.speed;
    if (!speechEnabled) speech.close();
    return reply(res, 200, { status: speech.status, downloading: !!speechInstall, enabled: speechEnabled, tableMode: speechTableMode, readWhileGenerating: speechReadWhileGenerating, speed: speechSpeed });
  }
  if (url.pathname === "/v1/tts/install" && req.method === "POST") {
    if (speechInstall) throw new Problem(409, "busy", "Speech model download already in progress");
    const controller = new AbortController();
    speechInstall = controller;
    try {
      await installSpeech(data, AbortSignal.any([controller.signal, AbortSignal.timeout(15 * 60_000)]));
      return reply(res, 200, { status: speech.status, downloading: false, enabled: speechEnabled, tableMode: speechTableMode, readWhileGenerating: speechReadWhileGenerating, speed: speechSpeed });
    } finally { if (speechInstall === controller) speechInstall = undefined; }
  }
  if (url.pathname === "/v1/server/stop" && req.method === "POST") {
    res.once("finish", shutdown);
    return reply(res, 202);
  }
  if (url.pathname === "/v1/models" && req.method === "GET") {
    if (models instanceof ModelRuntime) {
      await models.refresh({ allowNetwork: false });
      const error = models.getError();
      if (error) throw new Problem(500, "model_refresh_failed", error);
    }
    return reply(res, 200, await inventory());
  }
  const providerControl = url.pathname.match(/^\/v1\/providers\/([^/]+)$/);
  if (providerControl && req.method === "PUT") {
    if (providerControl[1] !== claudeProviderId) throw new Problem(404, "not_found", "Provider setting is unavailable");
    const { enabled, sessions } = await parseBody(req, providerSetting);
    if (sessions !== undefined) await changeProviderSessions(sessions);
    if (enabled !== undefined) await changeProviderSetting(enabled);
    return reply(res, 200, await inventory());
  }
  const providerRefresh = url.pathname.match(/^\/v1\/providers\/([^/]+)\/refresh$/);
  if (providerRefresh && req.method === "POST") {
    const plugin = plugins.get(providerRefresh[1]);
    if (!plugin?.externalAuth || !(models instanceof ModelRuntime)) throw new Problem(404, "not_found", "Provider refresh is unavailable");
    if (plugin.enabled?.() === false) throw new Problem(409, "provider_disabled", "Enable the provider before refreshing it");
    const signal = AbortSignal.timeout(30_000);
    await plugin.externalAuth.refresh(signal);
    const auth = await plugin.externalAuth.status(signal);
    if (auth.status === "configured") {
      const result = await models.refresh({ providers: [plugin.provider.id], allowNetwork: true, force: true, signal });
      const error = result.errors.get(plugin.provider.id);
      if (error) throw new Problem(500, "model_refresh_failed", error.message);
    }
    return reply(res, 200, await inventory());
  }
  if (url.pathname === "/v1/settings/tools") {
    if (req.method === "GET") return reply(res, 200, webSearch.status());
    if (req.method === "PATCH") {
      workspaces.updateToolSettings(await parseBody(req, toolSettingsChange));
      refreshTools();
      return reply(res, 200, webSearch.status());
    }
  }
  if (url.pathname === "/v1/settings/utility") {
    if (req.method === "GET") return reply(res, 200, titles.settings);
    if (req.method === "PUT") {
      const value = await parseBody(req, utilitySettings);
      if (value.enabled && !value.model) throw new Problem(400, "invalid_model", "Choose a utility model first");
      if (value.enabled && value.model) {
        if (value.model.provider === claudeProviderId) throw new Problem(400, "invalid_model", "Claude Code requires a conversation session");
        validateSelection({ model: value.model, thinkingLevel: value.thinkingLevel });
      }
      titles.configure(value);
      return reply(res, 200, titles.settings);
    }
  }
  if (url.pathname === "/v1/settings/defaults") {
    if (req.method === "GET") return reply(res, 200, currentDefaults());
    if (req.method === "PUT") {
      const value = await parseBody(req, defaultSettings);
      if (!value.model && value.thinkingLevel) throw new Problem(400, "invalid_model", "Choose a model before setting thinking level");
      if (value.model) {
        const selected = models.getModel(value.model.provider, value.model.modelId);
        if (!selected) throw new Problem(400, "invalid_model", "Model is not in the current catalog");
        if (value.thinkingLevel && !getSupportedThinkingLevels(selected).includes(value.thinkingLevel)) {
          throw new Problem(400, "invalid_thinking", "Thinking level is not supported by this model");
        }
      }
      workspaces.saveDefaults(value);
      return reply(res, 200, currentDefaults());
    }
  }
  if (url.pathname === "/v1/conduits/inbox" && req.method === "POST") {
    const input = await parseBody(req, conduitInboxRequest);
    return reply(res, 200, await withSessionGate(() => control(input.expected, async () => {
      const g = activeGroup(input.expected);
      if (g.project !== input.projectId) throw new NavigationBusy("Project changed");
      await mail.reconcile(g.id, input.expected);
      if (input.action === "dismiss") {
        try { mail.dismiss(g.id, input.events ?? []); } catch (error) { throw new NavigationBusy(String(error)); }
      } else if (input.action === "process") {
        if (mail.info(g.id).mode !== "manual") throw new NavigationBusy("Selected processing requires manual mode");
        try {
          if (!await processMail(g, true, input.events ?? [])) throw new NavigationBusy("No pending outcomes or supervisor is busy or browsing history");
        } catch (error) { throw new NavigationBusy(String(error)); }
      }
      return mail.list(g.id, input.offset);
    })));
  }
  if (url.pathname === "/v1/conduits" && req.method === "POST") {
    const input = await parseBody(req, conduitCreate);
    return reply(res, 201, await withSessionGate(() => createSupervisor(input)));
  }
  const conduitModel=url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)\/model$/);
  if (conduitModel && req.method==='GET') {
    const expected=url.searchParams.get('conduit');
    if(!expected || !/^[a-f0-9-]{36}$/i.test(expected)) throw new Problem(400,'invalid_conduit','Expected Conduit ID required');
    const result=await withSessionGate(async()=>{
      const g=group(conduitModel[1]);if(g.id!==expected) throw new Problem(409,'stale_conduit','Conduit changed');
      if(models instanceof ModelRuntime) {await models.refresh({allowNetwork:false});if(models.getError()) throw new Problem(500,'model_refresh_failed','Model inventory unavailable');}
      const inventoryNow=await inventory();
      const configured=new Set(inventoryNow.providers.filter(p=>p.status==='configured' && p.enabled!==false).map(p=>p.id));
      const supervisor=g.lineage.at(-1)!.conversation,c=await conversationFor(supervisor),agent=await c.agent(context);
      return {conduit:g.id,supervisor,selection:{model:agent.model??null,thinkingLevel:agent.thinkingLevel??'off'},models:inventoryNow.models.filter(m=>configured.has(m.provider) && m.thinkingLevels.length>0)};
    });
    return reply(res,200,result);
  }
  if (conduitModel && req.method==='PUT') {
    const input=await parseBody(req,conduitModelChange);
    const result=await withSessionGate(()=>control(input.supervisor,async()=>{
      const g=group(conduitModel[1]);
      if(g.id!==input.conduit || g.lineage.at(-1)?.conversation!==input.supervisor) throw new Problem(409,'stale_conduit','Conduit or supervisor changed');
      if(models instanceof ModelRuntime) {await models.refresh({allowNetwork:false});if(models.getError()) throw new Problem(500,'model_refresh_failed','Model inventory unavailable');}
      const inventoryNow=await inventory();
      const configured=inventoryNow.providers.some(p=>p.id===input.model.provider && p.status==='configured' && p.enabled!==false);
      const offered=inventoryNow.models.some(m=>m.provider===input.model.provider && m.modelId===input.model.modelId && m.thinkingLevels.includes(input.thinkingLevel));
      if(!configured || !offered) throw new Problem(409,'model_unavailable','Model, credentials or thinking level unavailable');
      validateSelection(input);
      const c=await conversationFor(input.supervisor);
      await changeSelection(c, input, {id: input.conduit, project: conduitModel[1]});
      return metadata(c);
    }));
    return reply(res,200,result);
  }
  const inspect = url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)\/inspect$/);
  if (inspect && req.method==='GET') {
    const expected=url.searchParams.get('conduit'),section=url.searchParams.get('section'),raw=url.searchParams.get('offset') ?? '0';
    if (!expected || !/^[a-f0-9-]{36}$/i.test(expected) || !['context','workers','queue','codex'].includes(section ?? '') || !/^(0|[1-9][0-9]{0,6})$/.test(raw) || Number(raw)>1000000) throw new Problem(400,'invalid_inspect','Invalid inspection parameters');
    if (section==='codex') {
      // Never hold the session gate during provider I/O.
      const check=()=>withSessionGate(async()=>{
        if (group(inspect[1]).id!==expected) throw new Problem(409,'stale_conduit','Conduit changed');
      });
      await check();
      const summary=await fetchCodexUsage(models);
      await check();
      return reply(res,200,{section,summary});
    }
    const offset=Number(raw),limit=10;
    const result=await withSessionGate(async()=>{
      const g=group(inspect[1]);
      if (g.id!==expected) throw new Problem(409,'stale_conduit','Conduit changed');
      const supervisor=g.lineage.at(-1)!.conversation;
      const c=await conversationFor(supervisor);
      if (section==='context') {
        const active=await c.context(context),agent=await c.agent(context);
        const model=agent.model && models.getModel(agent.model.provider,agent.model.modelId);
        return {section:'context',supervisor,tokens:contextTokens(active),window:model?.contextWindow ?? null,estimated:true};
      }
      if (section==='workers') {
        const workers=g.workers.slice(offset,offset+limit);
        const items=await Promise.all(workers.map(async w=>{const item=await state(w.id);return {id:w.id,status:item.status,pending:item.pending};}));
        return {section:'workers',supervisor,total:g.workers.length,offset,more:offset+items.length<g.workers.length,items};
      }
      const inbox=await harness.snapshot(InboxDoc,c.id,context),all=inbox?.items ?? [];
      const items=all.slice(offset,offset+limit).map(item=>({id:String(item.id),mode:String(item.mode)}));
      return {section:'queue',supervisor,total:all.length,offset,more:offset+items.length<all.length,items};
    });
    return reply(res,200,result);
  }
  const runtime = url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)\/runtime$/);
  if (runtime && req.method === 'GET') {
    const expected=url.searchParams.get('conduit');
    if (!expected || !/^[a-f0-9-]{36}$/i.test(expected)) throw new Problem(400,'invalid_conduit','Expected Conduit ID required');
    const result=await withSessionGate(async()=>{
      const g=group(runtime[1]);
      if (g.id!==expected) throw new Problem(409,'stale_conduit','Conduit changed');
      const supervisor=g.lineage.at(-1)!.conversation;
      const current=await state(supervisor);
      let elapsedSeconds:number|undefined,activity:string|undefined;
      if (current.runId && url.searchParams.get('details')==='1') {
        const live=await harness.snapshot(LiveDoc,(await conversationFor(supervisor)).id,context);
        if (live?.run && String(live.run.taskId)===current.runId) {
          activity=live.tools?.length ? 'using tools' : live.generation ? 'generating' : 'working';
          const task=await harness.getTask(live.run.taskId,context).catch(()=>undefined);
          if (task?.startedAt!=null) elapsedSeconds=Math.max(0,Math.floor((Date.now()-task.startedAt)/1000));
        }
      }
      return {conduit:g.id,supervisor,activity,elapsedSeconds,status:current.status,runId:current.runId,pending:current.pending,failure:current.failure,lastStatus:current.last?.status,lastReason:current.last?.reason};
    });
    return reply(res,200,result);
  }
  if (runtime && req.method === 'POST') {
    const input=await parseBody(req,conduitStop);
    await withSessionGate(()=>control(input.supervisor,async()=>{
      const g=group(runtime[1]);
      if (g.id!==input.conduit || g.lineage.at(-1)?.conversation!==input.supervisor) throw new Problem(409,'stale_conduit','Conduit or supervisor changed');
      const c=await conversationFor(input.supervisor);
      if (!await abortTarget(harness,c,input.target)) throw new Problem(409,'stale_run','The active run changed');
    }));
    return reply(res,200,{stopped:true});
  }
  const conduitOutcomes = url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)\/schedule-outcomes$/);
  if (conduitOutcomes && req.method === "GET") {
    const g = group(conduitOutcomes[1]);
    if (url.searchParams.get("head") === "1") return reply(res, 200, { cursor: schedules.outcomeHead(g.id) });
    const raw = url.searchParams.get("after") ?? "0";
    if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Problem(400, "invalid_cursor", "Invalid outcome cursor");
    return reply(res, 200, await schedules.outcomes(g.id,Number(raw)));
  }
  const conduitRequests = url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)\/requests$/);
  if (conduitRequests && req.method === "POST") {
    const input = await parseBody(req, conduitRequest, 11_300_000);
    const result = await withSessionGate(async () => {
      const g = group(conduitRequests[1]);
      const c = await conversationFor(g.lineage.at(-1)!.conversation);
      return submitConduitRequest(c, g.id, input.requestId, input.content, async selected => {
        checkMessage(selected, input.images);
      }, input.images);
    });
    return reply(res, 202, result);
  }
  if (conduitRequests && req.method === "GET") {
    const request = url.searchParams.get("requestId");
    if (!request || request.length > 160) throw new Problem(400, "invalid_request", "A request ID is required");
    const g = group(conduitRequests[1]);
    const result = await conduitRequestResult(harness,storage,g.id,request);
    if (!result) throw new Problem(404, "not_found", "Request not found");
    return reply(res, 200, result);
  }
  const conduit = url.pathname.match(/^\/v1\/conduits\/([a-f0-9-]+)$/);
  if (conduit && req.method === "GET") {
    const view = projectView(conduit[1]);
    const after = url.searchParams.get("repliesAfter");
    if (after === null) return reply(res, 200, view);
    const id = view.conduit!.id;
    if (after === "head") return reply(res, 200, { ...view, replyHead: mail.replyHead(id) });
    if (!/^(0|[1-9][0-9]*)$/.test(after) || !Number.isSafeInteger(Number(after)))
      throw new Problem(400, "invalid_cursor", "Invalid supervisor reply cursor");
    return reply(res, 200, { ...view, replies: await mail.replies(id, Number(after)) });
  }
  if (url.pathname === "/v1/conduits" && req.method === "PUT") {
    const { projectId, action, expected, expectedConduit } = await parseBody(req, conduitAction);
    return reply(res, 200, await withSessionGate(() => control(expected, async () => {
      const g = activeGroup(expected);
      if (g.project !== projectId || (expectedConduit && expectedConduit !== g.id)) throw new NavigationBusy("Project or Conduit changed");
      if (action === "replace") {
        if (previewing(g, true) || !await mail.reconcile(g.id, expected)) throw new NavigationBusy("Finish the current send first");
        return createSupervisor({ name: projectView(projectId).name }, g);
      }
      if (action === "process") {
        if (!await processMail(g, true)) throw new NavigationBusy("No pending outcomes or supervisor is busy or browsing history");
      } else mail.set(g.id, action);
      return projectView(projectId);
    })));
  }
  if (url.pathname === "/v1/catalog" && req.method === "GET") {
    return reply(res, 200, await catalog());
  }
  if (url.pathname === "/v1/directories/resolve" && req.method === "POST") {
    const { cwd } = await parseBody(req, cwdInput);
    return reply(res, 200, { cwd: await canonicalCwd(cwd) });
  }
  if (url.pathname === "/v1/projects" && req.method === "POST") {
    const { cwd, name } = await parseBody(req, projectInput);
    const created = workspaces.register(await canonicalCwd(cwd), name);
    if (!created) throw new Problem(409, "project_exists", "A project already uses this directory. Select it or rename it instead.");
    return reply(res, 201, created);
  }
  const projectPath = url.pathname.match(/^\/v1\/projects\/([a-zA-Z0-9_-]{1,64})$/);
  if (projectPath && req.method === "PUT") {
    const { name } = await parseBody(req, projectRenameInput);
    const updated = workspaces.renameProject(projectPath[1], name);
    if (!updated) throw new Problem(404, "not_found", "Project not found");
    return reply(res, 200, workspaces.decorate(updated));
  }
  const workspace = url.pathname.match(/^\/v1\/workspaces\/([a-zA-Z0-9_-]{1,64})$/);
  if (workspace) {
    if (req.method === "GET") return reply(res, 200, workspaces.get(workspace[1]));
    if (req.method === "PUT") {
      const requested = await parseBody(req, layout, 11_500_000);
      const previous = workspaces.get(workspace[1]);
      const oldNodes = new Map(previous.tabs.flatMap((tab) => tab.nodes.map((node) => [node.id, node] as const)));
      const changes = requested.tabs.flatMap((tab) => tab.nodes).filter((node) => {
        if (!node.treePosition || !node.conversationId) return false;
        const old = oldNodes.get(node.id);
        return old?.conversationId !== node.conversationId || old?.treePosition?.conversationId !== node.treePosition.conversationId || old?.treePosition?.entryId !== node.treePosition.entryId;
      });
      const resumes = requested.tabs.flatMap((tab) => tab.nodes).filter((node) => {
        const old = oldNodes.get(node.id);
        return !!old?.treePosition && !old.pendingFork && !node.treePosition && old.conversationId === node.conversationId;
      });
      const sources = [...new Set([...changes.map((node) => oldNodes.get(node.id)?.conversationId ?? node.conversationId!), ...resumes.map((node) => node.conversationId!)])].sort();
      const save = async () => {
        const newNodes = new Map(requested.tabs.flatMap((tab) => tab.nodes.map((node) => [node.id, node] as const)));
        for (const old of oldNodes.values()) {
          if (!old.pendingFork || !old.treePosition || !old.conversationId) continue;
          const next = newNodes.get(old.id);
          if (next && next.conversationId === old.conversationId && JSON.stringify(next.treePosition) === JSON.stringify(old.treePosition) && JSON.stringify(next.pendingFork) === JSON.stringify(old.pendingFork)) continue;
          if (!next?.conversationId || next.treePosition || next.pendingFork || !await completedFork(harness, await conversationFor(old.conversationId), old.treePosition.conversationId, old.treePosition.entryId, old.pendingFork, next.conversationId)) {
            throw new InvalidLayout("Resolve the pending branch send before changing or closing this pane");
          }
        }
        for (const node of changes) {
          const oldConversation = oldNodes.get(node.id)?.conversationId;
          if (oldConversation && oldConversation !== node.conversationId) throw new InvalidLayout("Tree selection cannot change the attached conversation");
          const attached = await conversationFor(node.conversationId!);
          const parent = await conversationFor(node.treePosition!.conversationId);
          const entry = node.treePosition!.entryId;
          if (!/^[1-9][0-9]*$/.test(entry) || !Number.isSafeInteger(Number(entry))) throw new InvalidLayout("Invalid tree entry");
          const tree = await discoverHistoryTree(harness, attached.id);
          if (!tree?.branches.some((branch) => branch.conversationId === String(parent.id))) throw new InvalidLayout("Tree position is outside the conversation tree");
          const at = Number(entry) as EntryId;
          const selected = await parent.entries({ minEntryId: at, maxEntryId: at }, 1, undefined, context);
          if (!selected.items.some((item) => item.id === at)) throw new InvalidLayout("Tree entry is not on the selected path");
        }
        for (const id of sources) {
          const attached = await conversationFor(id);
          const busy = await attached.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, attached.id);
            const inbox = await tx.doc(InboxDoc, attached.id);
            return !!live.run || inbox.items.length > 0;
          }, context);
          if (busy) throw new Problem(409, "busy", "Wait for the current conversation and queued messages to finish");
        }
        for (const node of requested.tabs.flatMap((tab) => tab.nodes)) {
          const isResume = resumes.includes(node);
          if (node.resumeEntryId && !isResume) throw new InvalidLayout("Unexpected live-tail selection");
          if (!isResume) continue;
          if (!node.resumeEntryId) throw new InvalidLayout("Live-tail selection is required");
          const attached = await conversationFor(node.conversationId!);
          let before: string | null = null;
          let current: string | undefined;
          do {
            const page = await history(attached, before);
            current = [...page.entries].reverse().find((entry) => entry.text !== "" || entry.toolName !== undefined || entry.imageCount !== undefined)?.id;
            before = current ? null : page.before ?? null;
          } while (before);
          if (current !== node.resumeEntryId) throw new Problem(409, "stale_position", "The current conversation advanced. Reopen the tree and select its current position.");
        }
        // resumeEntryId is a transition check. Legacy restore markers are no longer used.
        const clean = { ...requested, tabs: requested.tabs.map((tab) => ({ ...tab, nodes: tab.nodes.map(({ resumeEntryId: _resume, ...node }) => {
          if (!node.treePosition) return node;
          const { restoreEntryId: _restore, ...treePosition } = node.treePosition;
          return { ...node, treePosition };
        }) })) };
        return workspaces.save(workspace[1], clean, conversationFor);
      };
      const locked = (index: number): Promise<z.infer<typeof layout>> => index === sources.length ? save() : control(sources[index], () => locked(index + 1));
      return reply(res, 200, await withSessionGate(() => locked(0)));
    }
  }
  if (url.pathname === "/v1/conversations" && req.method === "POST") {
    const { cwd, projectId, selection } = await parseBody(req, createInput);
    if (selection) validateSelection(selection);
    if (projectId && !workspaces.projectExists(projectId)) throw new Problem(404, "not_found", "Project not found");
    const defaults = currentDefaults();
    const instructions = await userAgentInstructions(workspaces.toolSettings().userAgentsMd);
    const resolved = await canonicalCwd(cwd);
    const conversation = await withSessionGate(async () => {
      const init = workerInit(projectId);
      const created = await harness.createConversation({
        init, ownership: { kind: "ownerless" },
        agent: { cwd: resolved, model: selection?.model ?? defaults.model ?? undefined,
          thinkingLevel: selection?.thinkingLevel ?? defaults.thinkingLevel ?? undefined, instructions },
      }, context);
      if (init) await projectBindings();
      return created;
    });
    titles.created(String(conversation.id));
    if (projectId) workspaces.associate(String(conversation.id), projectId);
    return reply(res, 201, await metadata(conversation));
  }
  const treePath = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/tree$/);
  if (treePath && req.method === "GET") {
    const conversation = await conversationFor(treePath[1]);
    const tree = await discoverHistoryTree(harness, conversation.id);
    if (!tree) throw new Problem(404, "not_found", "Conversation not found");
    return reply(res, 200, tree);
  }
  const forkPath = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/fork-messages$/);
  if (req.method === "POST" && forkPath) {
    const input = await parseBody(req, forkInput, 11_300_000);
    const attached = await conversationFor(forkPath[1]);
    const parent = await conversationFor(input.parentConversationId);
    if (!/^[1-9][0-9]*$/.test(input.at) || !Number.isSafeInteger(Number(input.at))) {
      throw new Problem(400, "invalid_entry", "Choose an entry ID");
    }
    const tree = await discoverHistoryTree(harness, attached.id);
    if (!tree?.branches.some((branch) => branch.conversationId === String(parent.id))) {
      throw new Problem(404, "not_found", "Conversation is not in the current history tree");
    }
    const at = Number(input.at) as EntryId;
    const selected = await parent.entries({ minEntryId: at, maxEntryId: at }, 1, undefined, context);
    if (!selected.items.some((entry) => entry.id === at)) {
      throw new Problem(404, "not_found", "Entry is not on this conversation's history path");
    }
    const receipt = await withSessionGate(() => control(forkPath[1], async () => {
      const g = workspaces.groupFor(forkPath[1]);
      const project = workspaces.groups.find(t => t.workers.some(w => w.id === forkPath[1]))?.project;
      if (g && g.lineage.at(-1)?.conversation !== forkPath[1] &&
        !g.lineage.some(b => b.request === input.requestId)) throw new NavigationBusy("Retired supervisor");
      if (g && !g.lineage.some(b => b.conversation === input.parentConversationId))
        throw new NavigationBusy("Invalid supervisor branch");
      if (g && !await mail.reconcile(g.id, g.lineage.at(-1)!.conversation)) throw new NavigationBusy("Supervisor is busy");
      if (g && !g.lineage.some(b => b.request === input.requestId)) {
        const pending = workspaces.db.prepare("SELECT body FROM layouts WHERE instr(body,?)>0").all(g.pane)
          .some(row => layout.parse(JSON.parse(String(row.body))).tabs.some(t => t.id === g.tab && t.nodes.some(n =>
            n.id === g.pane && n.conversationId === forkPath[1] && n.treePosition?.conversationId === input.parentConversationId &&
            n.treePosition.entryId === input.at && n.pendingFork?.requestId === input.requestId &&
            n.pendingFork.content === input.content && JSON.stringify(n.pendingFork.images ?? []) === JSON.stringify(input.images ?? []) &&
            n.pendingFork.cwd === input.cwd && JSON.stringify(n.pendingFork.selection ?? null) === JSON.stringify(input.selection ?? null))));
        if (!pending) throw new NavigationBusy("Continue through the pinned supervisor pane");
      }
      return forkAndAdmit(harness, attached, parent, at, {
        requestId: input.requestId, mode: "prompt", content: input.content, images: input.images, cwd: input.cwd, selection: input.selection,
      }, validateMessageAdmission(input.images), g ? (tx, id) => activate(tx, g.project, forkPath[1], id, {
        request: input.requestId, parent: input.parentConversationId, at: input.at,
      }) : workerInit(project), async (tx, id) => {
        await branchSettings(input,{cwd:canonicalCwd,selection:validateSelection,message:checkMessage})(tx,id);
        if (g) {
          const agent = await tx.doc(AgentDoc, id);
          const target = (await tx.doc(register)).groups.find(t => t.id === g.id)!;
          if (target.lineage.at(-1)?.conversation !== forkPath[1]) throw new NavigationBusy("Retired supervisor");
          target.provisional.push(String(id));
          delete agent.extensions;
          delete agent.instructions;
        }
      });
    }).finally(projectBindings));
    return reply(res, 202, receipt);
  }
  const pathMatch = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/path$/);
  if (req.method === "GET" && pathMatch) {
    const conversation = await conversationFor(pathMatch[1]);
    const at = url.searchParams.get("at");
    if (!at || !/^[1-9][0-9]*$/.test(at) || !Number.isSafeInteger(Number(at))) {
      throw new Problem(400, "invalid_entry", "Choose an entry ID");
    }
    const entryId = Number(at) as EntryId;
    const selected = await conversation.entries({ minEntryId: entryId, maxEntryId: entryId }, 1, undefined, context);
    if (!selected.items.some((entry) => entry.id === entryId)) {
      throw new Problem(404, "not_found", "Entry is not on this conversation's history path");
    }
    const [page, active] = await Promise.all([
      history(conversation, url.searchParams.get("before"), entryId),
      conversation.context(context, { at: entryId }),
    ]);
    return reply(res, 200, { ...page, contextTokens: contextTokens(active) });
  }
  const titlePath = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/title$/);
  if (titlePath && req.method === "PUT") {
    const { name } = await parseBody(req, projectRenameInput);
    const conversation = await conversationFor(titlePath[1]);
    workspaces.renameConversation(titlePath[1], name);
    return reply(res, 200, await metadata(conversation));
  }
  const messagePath = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/entries\/([1-9][0-9]*)\/message$/);
  if (req.method === "GET" && messagePath) {
    const id = Number(messagePath[2]) as EntryId;
    if (!Number.isSafeInteger(id)) throw new Problem(400, "invalid_entry", "Invalid entry ID");
    const conversation = await conversationFor(messagePath[1]);
    const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
    const entry = page.items.find((item) => item.id === id);
    const message = entry && entryUserMessage(entry);
    if (!message) throw new Problem(404, "not_found", "User message not found on this conversation's history path");
    return reply(res, 200, message);
  }
  const imagePath = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/entries\/([1-9][0-9]*)\/images$/);
  if (req.method === "GET" && imagePath) {
    const id = Number(imagePath[2]) as EntryId;
    if (!Number.isSafeInteger(id)) throw new Problem(400, "invalid_entry", "Invalid entry ID");
    const conversation = await conversationFor(imagePath[1]);
    const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
    const entry = page.items.find((item) => item.id === id);
    if (!entry) throw new Problem(404, "not_found", "Message not found");
    return reply(res, 200, { images: entryImages(entry) });
  }
  const outputPath = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/entries\/([1-9][0-9]*)\/output$/);
  if (req.method === "GET" && outputPath) {
    const id = Number(outputPath[2]) as EntryId;
    if (!Number.isSafeInteger(id)) throw new Problem(400, "invalid_entry", "Invalid entry ID");
    const conversation = await conversationFor(outputPath[1]);
    const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
    const result = page.items.find((entry) => entry.id === id && entry.model?.some((message) => message.role === "toolResult"));
    if (!result) throw new Problem(404, "not_found", "Tool result not found");
    return reply(res, 200, { text: entryText(result) });
  }
  const diffPath = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/entries\/([1-9][0-9]*)\/diffs$/);
  if (req.method === "GET" && diffPath) {
    const id = Number(diffPath[2]) as EntryId;
    if (!Number.isSafeInteger(id)) throw new Problem(400, "invalid_entry", "Invalid entry ID");
    const conversation = await conversationFor(diffPath[1]);
    const page = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
    const result = page.items.find((entry) => entry.id === id && entry.model?.some((message) => message.role === "toolResult"));
    if (!result) throw new Problem(404, "not_found", "Tool result not found");
    return reply(res, 200, entryDiffs(result));
  }
  const queuedDelete = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/queue\/(background|[1-9][0-9]*|[a-f0-9-]{36})$/);
  if (queuedDelete && req.method === "DELETE") {
    const conversation = await conversationFor(queuedDelete[1]);
    await control(queuedDelete[1], () => discardBackground(conversation, queuedDelete[2]));
    return reply(res, 204);
  }
  const queued = url.pathname.match(/^\/v1\/conversations\/([1-9][0-9]*)\/queue\/([1-9][0-9]*|[a-f0-9-]{36})\/(steer|recall)$/);
  if (queued && req.method === "POST") {
    const conversation = await conversationFor(queued[1]);
    if (queued[3] === "recall") {
      const result = await control(queued[1], () => recallQueued(conversation, queued[2]));
      if (!result) throw new Problem(409, "stale_queue", "Message is no longer queued");
      return reply(res, 200, result);
    }
    if (!await control(queued[1], () => steerQueued(conversation, queued[2]))) {
      throw new Problem(409, "stale_queue", "Message is no longer queued on an active run");
    }
    return reply(res, 202);
  }
  const bgMatch = url.pathname.match(/^\/v1\/conversations\/([^/]+)\/background(?:\/([0-9a-f-]+)\/stop)?$/);
  if (bgMatch) {
    await conversationFor(bgMatch[1]);
    if (req.method === "GET" && !bgMatch[2]) {
      const now = Date.now();
      return reply(res, 200, { jobs: backgroundJobs.list(bgMatch[1]).filter(job => !job.endedAt || now - job.endedAt < 30_000) });
    }
    if (req.method === "POST" && bgMatch[2]) {
      if (!backgroundJobs.list(bgMatch[1]).some(job => job.id === bgMatch[2])) throw new Problem(404, "not_found", "Background job not found");
      return reply(res, 200, await backgroundJobs.stop(bgMatch[1], bgMatch[2]));
    }
  }
  const match = url.pathname.match(/^\/v1\/conversations\/([^/]+)(?:\/(entries|messages|abort|cwd|model))?$/);
  if (match) {
    const conversation = await conversationFor(match[1]);
    if (req.method === "GET" && !match[2]) return reply(res, 200, await metadata(conversation));
    if (req.method === "GET" && match[2] === "entries") return reply(res, 200, await history(conversation, url.searchParams.get("before")));
    if (req.method === "PUT" && match[2] === "cwd") {
      if (workspaces.groupFor(match[1])) throw new NavigationBusy("Supervisor directory is fixed");
      const input = await parseBody(req, cwdInput);
      const cwd = await canonicalCwd(input.cwd);
      const updated = await control(match[1], async () => {
        const live = await harness.snapshot(LiveDoc, conversation.id, context);
        if (live?.run) throw new Problem(409, "busy", "Wait for the conversation to finish before changing its directory");
        const before = await metadata(conversation);
        if (before.projectId) workspaces.associate(before.id, before.projectId);
        await conversation.configure({ cwd }, context);
        return metadata(conversation);
      });
      return reply(res, 200, updated);
    }
    if (req.method === "PUT" && match[2] === "model") {
      const input = await parseBody(req, selectionChange);
      validateSelection(input);
      const updated = await control(match[1], async () => {
        writable(match[1]);
        await changeSelection(conversation, input);
        return metadata(conversation);
      });
      return reply(res, 200, updated);
    }
    if (req.method === "POST" && match[2] === "messages") {
      const input = await parseBody(req, submitInput, 11_300_000);
      const submissionId = await withSessionGate(() => control(match[1], async () => {
        writable(match[1]);
        const finish = titles.reserve(match[1]);
        let accepted = false;
        try {
          const receipt = await admit(conversation, input, validateMessageAdmission(input.images));
          accepted = true;
          return receipt;
        } finally {
          finish?.(accepted ? input.content : undefined);
        }
      }));
      return reply(res, 202, { submissionId });
    }
    if (req.method === "POST" && match[2] === "abort") {
      const { target } = await parseBody(req, abortInput);
      if (!await abortTarget(harness, conversation, target)) throw new Problem(409, "stale_run", "The active run changed");
      return reply(res, 202);
    }
  }
  throw new Problem(404, "not_found", "Unknown endpoint");
}

const server = createServer({ requestTimeout: 7000 }, (req, res) => {
  void route(req, res).catch((error: unknown) => {
    const known = error instanceof Problem ? error :
      error instanceof ScheduleCursorExpired ? new Problem(409, "schedule_cursor_expired", error.message) :
      error instanceof ScheduleError ? new Problem(409, error.message.startsWith("Last pane ·") ? "schedule_close" : "schedule_conflict", error.message) :
      error instanceof ProjectNameConflict ? new Problem(409, "project_name_exists", error.message) :
      error instanceof LayoutConflict ? new Problem(409, "layout_conflict", error.message) :
      error instanceof InvalidLayout ? new Problem(400, "invalid_layout", error.message) :
      error instanceof RequestConflict ? new Problem(409, "request_conflict", error.message) :
      error instanceof NavigationBusy ? new Problem(409, "busy", error.message) :
      error instanceof Error && error.constructor.name === "ConversationBusy" ? new Problem(409, "busy", "Conversation already running") :
      error instanceof Error && error.constructor.name === "ConversationIdle" ? new Problem(409, "idle", "Steering requires an active run") : undefined;
    if (!known) console.error(error);
    if (!res.headersSent) reply(res, known?.status ?? 500, { code: known?.code ?? "internal", message: known?.message ?? "Server error" } satisfies z.infer<typeof wire.problem>);
  });
});
const sockets = new WebSocketServer({ noServer: true, maxPayload: 512 });
const voiceSockets = new WebSocketServer({ noServer: true, maxPayload: voice.maxAudioFrame });
const speechSockets = new WebSocketServer({ noServer: true, maxPayload: 16_384 });
const responsive = new WeakSet<WebSocket>();
const heartbeat = setInterval(() => {
  for (const ws of sockets.clients) {
    if (!responsive.delete(ws)) ws.terminate();
    else ws.ping();
  }
}, 10_000);
heartbeat.unref();

server.on("upgrade", (req, socket, head) => {
  if (!allowed(req) || stopping) return socket.destroy();
  if (req.url === "/v1/tts") {
    speechSockets.handleUpgrade(req, socket, head, ws => {
      if (!speechEnabled) { ws.send(JSON.stringify({ type: "error", message: "Text-to-speech is disabled in Voice settings" })); ws.close(1008); }
      else speech.attach(ws);
    });
    return;
  }
  if (req.url === "/v1/dictation") {
    voiceSockets.handleUpgrade(req, socket, head, voice.attach);
    return;
  }
  const match = req.url?.match(/^\/v1\/conversations\/([1-9][0-9]*)\/stream$/);
  if (!match) return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => {
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => responsive.add(ws));
    responsive.add(ws);
    void attach(ws, match[1], req.headers["x-meter-partial-deltas"] === "1").catch((error) => {
      if (!(error instanceof Problem)) console.error(error);
      ws.close(error instanceof Problem ? 1008 : 1011, error instanceof Problem ? error.message : "Watch failed");
    });
  });
});

// Validate outgoing stream frames against the contract in development and
// tests. Release builds, compiled by Bun, skip it: one malformed entry must not
// end every frame of a conversation.
const strictFrames = process.env.METER_STRICT_FRAMES ? process.env.METER_STRICT_FRAMES === "1" : !process.versions.bun;
// Close code for a view that cannot be streamed at all; the client stops retrying.
const closeViewTooLarge = 4413;

async function attach(ws: WebSocket, id: string, deltas: boolean) {
  const conversation = await conversationFor(id);
  if (ws.readyState !== WebSocket.OPEN) return;
  const binding = workspaces.groupFor(id);
  if ((!binding || binding.lineage.at(-1)?.conversation === id) && await recoverBackground(conversation)) scheduleBackground(conversation);
  const watch = await conversation.watch(context, { min: 48, max: 96 });
  ws.once("close", () => { void watch.stop(); });
  if (ws.readyState !== WebSocket.OPEN) return watch.stop();
  const projections = new EntryProjections();
  const encoder = new FrameEncoder(generation, maxFrameBytes, deltas);
  let committed: EntryId | undefined;
  let usage: { tokens: number; window: number; breakdown: ReturnType<typeof contextBreakdown>; estimated: true } | undefined;
  // Task start times survive reconnects and server restarts; cache them per
  // watch so streaming tool output doesn't query storage on every update.
  const started = new Map<string, number>();
  const frame = async (value: typeof watch.value) => {
    const last = value.entries.at(-1)?.id;
    const projected = project(value, projections);
    const slots = (value.docs["pi.live"] as LiveState | undefined)?.tools?.slice(0, 24) ?? [];
    const active = new Set<string>();
    await Promise.all(slots.map(async (slot, index) => {
      if (slot.status !== "running" || slot.taskId === undefined) return;
      const id = String(slot.taskId);
      active.add(id);
      let timestamp = started.get(id);
      if (timestamp === undefined) {
        // A missing or temporarily unreadable task must not break the stream.
        const task = await harness.getTask(slot.taskId, context).catch(() => undefined);
        timestamp = task?.startedAt;
        if (timestamp !== undefined) started.set(id, timestamp);
      }
      if (timestamp !== undefined && projected.tools[index]) projected.tools[index].startedAt = timestamp;
    }));
    for (const id of started.keys()) if (!active.has(id)) started.delete(id);
    const model = projected.selection?.model;
    const window = model && models.getModel(model.provider, model.modelId)?.contextWindow;
    if (window && (!usage || usage.window !== window || last !== committed)) {
      const active = await conversation.context(context);
      usage = { tokens: contextTokens(active), window, breakdown: contextBreakdown(active), estimated: true };
      committed = last;
    } else if (!window) usage = undefined;
    return { ...projected, contextUsage: usage };
  };
  const send = (view: Awaited<ReturnType<typeof frame>>) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    // A client this far behind gets a fresh snapshot when it reconnects.
    if (ws.bufferedAmount > maxFrameBytes) return ws.terminate();
    const next = encoder.next(view);
    if (!next) return ws.close(closeViewTooLarge, "Conversation view is too large to stream");
    if (strictFrames) conversationFrame.parse(next.frame);
    ws.send(next.json);
  };
  send(await frame(watch.value));
  if (ws.readyState !== WebSocket.OPEN) return watch.stop();
  // Each update is a change to the frame before it, so build frames one at a
  // time and in order, always from the latest value; values that arrive while a
  // frame is being built are coalesced.
  let latest: typeof watch.value | undefined;
  let pumping = false;
  const pump = async () => {
    pumping = true;
    try {
      while (latest && ws.readyState === WebSocket.OPEN) {
        const value = latest;
        latest = undefined;
        send(await frame(value));
      }
    } catch (error) {
      console.error(error);
      ws.close(1011, "Watch failed");
    } finally {
      pumping = false;
    }
  };
  watch.start(async (call) => {
    if (call.kind !== "value") return ws.close();
    latest = call.value;
    if (!pumping) void pump();
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  schedules.stop();
  titles.cancel();
  clearInterval(heartbeat);
  clearInterval(collection);
  for (const ws of sockets.clients) ws.terminate();
  voice.close();
  speechInstall?.abort();
  speech.close();
  for (const timer of wakeups.values()) clearTimeout(timer);
  void backgroundJobs.dispose().then(() => collecting).then(() => providerSettingTail).then(() => sessionGate).then(() => harness.close(context)).then(async () => {
    await closeClaude();
    if (models instanceof ModelRuntime) await models.settleCredentialWrites();
    workspaces.db.close();
    lock.close();
    if (tcp) await unlink(endpointPath).catch((error) => {
      if (error.code !== "ENOENT") console.error(error);
    });
    server.close();
    process.exit(0);
  }, (error) => {
    console.error(error);
    process.exit(1);
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
await new Promise<void>((ready, fail) => {
  server.once("error", fail);
  if (tcp) server.listen(0, "127.0.0.1", ready);
  else server.listen(socketPath, ready);
});
if (tcp) {
  const { port } = server.address() as AddressInfo;
  const temp = endpointPath + "." + generation;
  await writeFile(temp, JSON.stringify({ port, token }), { mode: 0o600, flag: "wx" });
  await rename(temp, endpointPath);
} else {
  await chmod(socketPath, 0o600);
}
console.log("Workspace ready", transport, provider);
