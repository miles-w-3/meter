import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Conversation, Harness, Storage, SubmissionId } from "@earendil-works/pi-durable";
import type { layout, scheduleItem, scheduleRequest, scheduleRun, scheduleView } from "../contracts/schemas.ts";
import { display, nextTime, type Spec } from "./schedule-time.ts";
import { receipt, scheduledRun, submitScheduled } from "./schedule-admission.ts";
import type { Workspaces } from "./workspaces.ts";

type Layout = z.infer<typeof layout>;
type Request = z.infer<typeof scheduleRequest>;
type View = z.infer<typeof scheduleView>;
type Item = z.infer<typeof scheduleItem>;
type Task = Omit<Item, "conversation" | "display" | "actions"> & { failures: number };
type Run = z.infer<typeof scheduleRun> & { revision: number; kind: Spec["kind"]; manual: boolean };
type Actor = { key: string; project: string; conduit: boolean };
type Host = {
  workspaces: Workspaces; harness: Harness; storage: Storage; daemon: string;
  resolve(id: string): Promise<Conversation>;
  validate(c: Conversation): Promise<void>;
  gate<T>(fn: () => Promise<T>): Promise<T>;
  now?: () => number;
};
export class ScheduleError extends Error {}
export class ScheduleCursorExpired extends ScheduleError {}
const missing = () => new ScheduleError("Schedule or target unavailable");
const integer = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
};
const grace = integer("METER_SCHEDULE_GRACE_MINUTES", 60) * 60000;
const limit = integer("METER_SCHEDULE_LIMIT", 20);
const minimum = integer("METER_SCHEDULE_MIN_MINUTES", 5);
const threshold = integer("METER_SCHEDULE_FAILURES", 3);
const historyAge = 90 * 86400000;
const ongoing = ["claimed", "queued", "running"];

export function scheduler(host: Host) {
  const { workspaces: ws, storage, harness } = host;
  const db = ws.db;
  const now = host.now ?? Date.now;
  db.exec(`
    CREATE TABLE IF NOT EXISTS schedules(id TEXT PRIMARY KEY, due INTEGER, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS schedule_due ON schedules(due);
    CREATE TABLE IF NOT EXISTS schedule_runs(id TEXT PRIMARY KEY, schedule TEXT, started INTEGER, active INTEGER, body TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS schedule_one ON schedule_runs(schedule) WHERE active=1;
    CREATE INDEX IF NOT EXISTS schedule_history ON schedule_runs(schedule,started);
    CREATE TABLE IF NOT EXISTS schedule_delivery(id TEXT PRIMARY KEY, lease TEXT, expires INTEGER, delivered INTEGER);
    CREATE TABLE IF NOT EXISTS schedule_settings(id INTEGER PRIMARY KEY, paused INTEGER);
    CREATE TABLE IF NOT EXISTS schedule_commands(id TEXT PRIMARY KEY, result TEXT, created INTEGER);
    CREATE TABLE IF NOT EXISTS schedule_outcomes(seq INTEGER PRIMARY KEY AUTOINCREMENT, occurrence TEXT UNIQUE NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS schedule_outcome_target ON schedule_outcomes(target,seq);
    CREATE TABLE IF NOT EXISTS schedule_outcome_floor(target TEXT PRIMARY KEY, seq INTEGER NOT NULL);
  `);

  // Older outcomes copied entire run bodies. A live run is authoritative;
  // retain orphaned legacy rows until cleanup can record their cursor floor.
  db.exec("UPDATE schedule_outcomes SET body='' WHERE body<>'' AND EXISTS (SELECT 1 FROM schedule_runs r WHERE r.id=schedule_outcomes.occurrence)");

  function atomic<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function tasks(): Task[] {
    return db.prepare("SELECT body FROM schedules ORDER BY due IS NULL,due").all().map(r => JSON.parse(String(r.body)));
  }
  function save(t: Task) {
    db.prepare("INSERT OR REPLACE INTO schedules VALUES(?,?,?)").run(t.id, t.state === "active" && t.next ? t.next : null, JSON.stringify(t));
  }
  function store(r: Run) {
    db.prepare(`INSERT INTO schedule_runs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      body=excluded.body,active=excluded.active`).run(r.id,r.schedule,r.started,+ongoing.includes(r.status),JSON.stringify(r));
  }
  function active(id: string): Run | undefined {
    const row = db.prepare("SELECT body FROM schedule_runs WHERE schedule=? AND active=1").get(id);
    if (row) return JSON.parse(String(row.body));
  }
  const paused = () => !!db.prepare("SELECT paused FROM schedule_settings WHERE id=1").get()?.paused;
  function panes(except?: string, replacement?: Layout) {
    const ids = new Set<string>();
    for (const row of db.prepare("SELECT id FROM layouts").all()) {
      const value = row.id === except ? replacement! : ws.get(String(row.id));
      for (const tab of value.tabs) for (const node of tab.nodes) if (node.conversationId) ids.add(node.conversationId);
    }
    return ids;
  }
  const resolveId = (t: Task) => t.target.startsWith("conduit/")
    ? ws.groups.find(g => "conduit/" + g.id === t.target && g.project === t.project)?.lineage.at(-1)?.conversation ?? ""
    : t.target;
  async function identity(id: string): Promise<Actor> {
    const g = ws.groupFor(id);
    if (g) {
      if (g.lineage.at(-1)?.conversation !== id) throw missing();
      return { key: "conduit/" + g.id, project: g.project, conduit: true };
    }
    await host.resolve(id);
    const project = ws.db.prepare("SELECT project_id FROM conversation_projects WHERE conversation_id=?").get(id);
    return { key: id, project: String(project?.project_id ?? ""), conduit: false };
  }
  const visible = (actor: Actor | undefined, t: Task) => !actor || (actor.conduit ? actor.project === t.project : actor.key === t.target);
  const edit = (actor: Actor | undefined, t: Task) => visible(actor,t) && (!actor || actor.conduit || actor.key === t.creator);
  function describe(t: Task, actor?: Actor): Item {
    const { failures: _, ...data } = t;
    const run = active(t.id);
    const actions: string[] = [];
    if (edit(actor,t) && t.state !== "deleted") {
      actions.push("delete");
      if (t.state !== "finished") {
        actions.push("update");
        if (t.next || run?.status === "claimed") actions.push(t.state === "active" ? "pause" : "resume");
        if (!run && !paused() && t.state === "active") actions.push("run");
      }
    }
    return { ...data, conversation: resolveId(t), display: display(t.next,t.spec.zone), actions,
      state: run && t.state === "active" ? run.status : t.state };
  }
  function advance(t: Task, time: number) {
    t.next = t.spec.repeat === "once" ? 0 : nextTime(t.spec,time,1);
  }
  function suspend(t: Task, reason: string) {
    t.state = "suspended"; t.reason = reason; t.revision++;
  }
  function finish(t: Task, r: Run, status: string, detail = "") {
    r.status = status; r.detail = detail; r.finished = now();
    t.last = status + (detail ? " · " + detail : "");
    if (!t.next && t.state !== "deleted" && t.revision !== r.revision) t.state = "finished";
    if (t.revision === r.revision && t.state === "active") {
      if (status === "failed") t.failures++;
      else if (status === "completed" || status === "recorded") t.failures = 0;
      if (t.failures >= threshold) suspend(t, "Repeated failures");
      else if (!t.next) t.state = "finished";
    }
    store(r); save(t);
    db.prepare("INSERT OR IGNORE INTO schedule_outcomes(occurrence,target,body) VALUES(?,?,'')").run(r.id,t.target);
  }
  function cancelClaim(t: Task) {
    const r = active(t.id);
    if (r?.status === "claimed") {
      if (!t.next) t.next = r.due;
      finish(t,r,"cancelled","Cancelled before admission");
    }
  }
  function claim(t: Task, manual: boolean) {
    const time = now(), due = manual ? time : t.next;
    const r: Run = { id: randomUUID(), schedule:t.id, project:t.project, revision:t.revision, manual,
      kind:t.spec.kind, name:t.spec.name, text:t.spec.text, due, started:time, finished:0, attempts:0,
      conversation:resolveId(t), submission:"", status:"claimed", detail:"" };
    if (!manual || t.spec.repeat === "once") advance(t,time);
    save(t); store(r);
    return r;
  }
  async function reconcile(t: Task, r: Run) {
    if (r.status === "claimed") {
      const existing = await receipt(harness,r.id);
      if (!existing?.submission) return;
      Object.assign(r, existing, {status:"queued"});
      store(r);
    }
    const s = await storage.submission(Number(r.submission) as SubmissionId,context);
    if (!s || String(s.conversationId) !== r.conversation || s.requestId !== "schedule/" + r.id)
      throw new Error("Missing scheduled submission " + r.id);
    if (s.status === "queued" || s.status === "placed") {
      const status = s.status === "queued" ? "queued" : "running";
      if (r.status !== status) { r.status = status; store(r); }
      return;
    }
    if (s.answer) {
      const answer = (await storage.entry(s.answer,context))?.entry;
      r.tokens = answer?.model?.find(m => m.role === "assistant")?.usage.totalTokens;
    }
    atomic(() => finish(t,r,s.status === "done" ? "completed" : s.reason === "aborted" ? "aborted" : "failed",s.reason ?? ""));
  }
  async function dispatch(t: Task, r: Run) {
    if (paused() || t.state !== "active" || t.revision !== r.revision) return;
    const time = now(), id = resolveId(t);
    const late = time-r.due;
    if (!r.manual && ((t.spec.repeat !== "once" && late > 60000) ||
        (t.spec.repeat === "once" && r.kind === "prompt" && late > grace))) {
      atomic(() => finish(t,r,"missed","Past delivery window"));
      return;
    }
    try {
      const actual = await identity(id);
      if (actual.key !== t.target || actual.project !== t.project ||
          (t.creator.startsWith("conduit/") && !ws.groups.some(g => g.project === t.project && "conduit/"+g.id === t.creator)))
        throw missing();
      if (t.spec.lifetime === "open" && !panes().has(id)) throw new Error("Last pane closed");
    } catch (error) {
      atomic(() => { suspend(t,String(error)); t.next ||= r.due; finish(t,r,"suspended",t.reason); });
      return;
    }
    r.conversation = id;
    r.attempts++;
    store(r);
    if (r.kind === "reminder") {
      atomic(() => {
        db.prepare("INSERT OR IGNORE INTO schedule_delivery(id) VALUES(?)").run(r.id);
        finish(t,r,"recorded",late > 60000 ? "Late reminder" : "");
      });
      return;
    }
    try {
      const c = await host.resolve(id);
      await host.validate(c);
      const accepted = await submitScheduled(c,r.id,r.name,r.text,r.due,t.creator);
      Object.assign(r, accepted, {status:"queued"});
      store(r);
    } catch (error) {
      // A storage error may follow a successful commit. Never infer failure
      // without first looking up the session-wide admission receipt.
      await reconcile(t,r);
      if (r.status === "claimed") atomic(() => finish(t,r,"failed",String(error).slice(0,500)));
    }
  }
  let cleanup = 0;
  async function tick() {
    const time = now();
    if (time >= cleanup) {
      atomic(() => {
        // Persist each target's high-water mark before pruning, so a reader
        // can distinguish an empty page from missed retained history.
        db.prepare(`INSERT INTO schedule_outcome_floor(target,seq)
          SELECT o.target,MAX(o.seq) FROM schedule_outcomes o LEFT JOIN schedule_runs r ON r.id=o.occurrence
          WHERE r.id IS NULL OR (r.active=0 AND r.started<?) GROUP BY o.target
          ON CONFLICT(target) DO UPDATE SET seq=MAX(seq,excluded.seq)`).run(time-historyAge);
        db.prepare(`DELETE FROM schedule_outcomes WHERE occurrence IN (
          SELECT o.occurrence FROM schedule_outcomes o LEFT JOIN schedule_runs r ON r.id=o.occurrence
          WHERE r.id IS NULL OR (r.active=0 AND r.started<?))`).run(time-historyAge);
        db.prepare("DELETE FROM schedule_runs WHERE active=0 AND started<?").run(time-historyAge);
        db.exec("DELETE FROM schedule_delivery WHERE id NOT IN (SELECT id FROM schedule_runs)");
        db.prepare("DELETE FROM schedule_commands WHERE created<?").run(time-historyAge);
        db.exec("DELETE FROM schedules WHERE due IS NULL AND json_extract(body,'$.state') IN ('finished','deleted') AND id NOT IN (SELECT schedule FROM schedule_runs)");
      });
      cleanup = time + 86400000;
    }
    const global = paused();
    const rows = db.prepare(`SELECT body FROM schedules WHERE (due<=? AND ?=0)
      OR id IN (SELECT schedule FROM schedule_runs WHERE active=1)`).all(time,+global);
    for (const row of rows) {
      const t: Task = JSON.parse(String(row.body));
      let run = active(t.id);
      if (run) {
        await reconcile(t,run);
        if (ongoing.includes(run.status)) {
          if (run.status === "claimed") await dispatch(t,run);
          if (!global && t.next && t.next <= time && t.state === "active") {
            advance(t,time); save(t);
          }
          continue;
        }
      }
      if (!global && t.state === "active" && t.next && t.next <= time) {
        run = atomic(() => claim(t,false));
        await dispatch(t,run);
      }
    }
  }

  function base(): View {
    return { daemon:host.daemon, paused:paused(), attention:false, message:"", items:[], history:[], more:false };
  }
  function poll(input: Request) {
    const v = base();
    if (input.action === "ack") {
      if (input.lease) db.prepare("UPDATE schedule_delivery SET delivered=?,lease=NULL WHERE lease=?").run(now(),input.lease);
      return v;
    }
    v.attention = !!db.prepare(`SELECT 1 FROM schedules WHERE json_extract(body,'$.state')='suspended'
      OR json_extract(body,'$.last') LIKE 'failed%' OR json_extract(body,'$.last') LIKE 'missed%' LIMIT 1`).get();
    const row = db.prepare(`SELECT r.body FROM schedule_delivery d JOIN schedule_runs r ON r.id=d.id
      WHERE d.delivered IS NULL AND (d.expires IS NULL OR d.expires<=?) ORDER BY r.started LIMIT 1`).get(now());
    if (row) {
      const r = JSON.parse(String(row.body));
      v.lease = randomUUID();
      db.prepare("UPDATE schedule_delivery SET lease=?,expires=? WHERE id=?").run(v.lease,now()+60000,r.id);
      v.history = [r];
    }
    return v;
  }
  function list(actor: Actor | undefined, input: Request) {
    const v = base();
    const allowed = tasks().filter(t => visible(actor,t) && (!input.id || input.id === t.id));
    if (input.id && !allowed.length) throw missing();
    v.items = allowed.filter(t => t.state !== "deleted").map(t => describe(t,actor));
    const keys = JSON.stringify(allowed.map(t => t.id));
    const rows = db.prepare(`SELECT r.body,d.delivered FROM schedule_runs r LEFT JOIN schedule_delivery d ON d.id=r.id
      WHERE r.schedule IN (SELECT value FROM json_each(?)) ORDER BY r.started DESC,r.rowid DESC LIMIT 31 OFFSET ?`)
      .all(keys,input.offset ?? 0);
    v.more = rows.length > 30;
    v.history = rows.slice(0,30).map(row => {
      const r = JSON.parse(String(row.body));
      if (row.delivered) r.delivered = row.delivered;
      return r;
    });
    v.attention = v.items.some(t => t.state === "suspended" || /^(failed|missed)/.test(t.last));
    return v;
  }
  function unpause(t: Task, confirmed: boolean) {
    if (t.next && t.next <= now()) {
      if (t.spec.repeat !== "once") advance(t,now());
      else if (!confirmed) throw new ScheduleError("Confirm running the overdue one-time task now");
      else t.next = now();
    }
    if (!t.next) throw new ScheduleError("This occurrence was already consumed");
    t.state = "active"; t.reason = ""; t.failures = 0;
  }

  async function command(input: Request, caller?: string, key?: string, signal?: AbortSignal) {
    return host.gate(async () => {
      signal?.throwIfAborted();
      const actor = caller ? await identity(caller) : undefined;
      const { action } = input;
      if (action === "list") return list(actor,input);
      if (action === "poll" || action === "ack") {
        if (actor) throw missing();
        return poll(input);
      }
      if (actor && (action === "pauseAll" || action === "resumeAll")) throw missing();
      if (key) {
        const prior = db.prepare("SELECT result FROM schedule_commands WHERE id=?").get(key);
        if (prior) return JSON.parse(String(prior.result)) as View;
      }
      if (caller && !["pause","delete"].includes(action) && await scheduledRun(harness,storage,await host.resolve(caller)))
        throw new ScheduleError("Scheduled runs cannot create, alter or trigger further work");
      const result = base();
      const creating = action === "create" || (action === "preview" && !input.id);
      const all = tasks();
      let t = all.find(item => item.id === input.id);
      if (creating) {
        const target = input.target ?? caller;
        if (!target || (actor && !actor.conduit && target !== caller)) throw missing();
        const dest = await identity(target).catch(() => { throw missing(); });
        if (actor?.conduit && actor.project !== dest.project) throw missing();
        if (!input.spec) throw new ScheduleError("Schedule details required");
        t = { id:randomUUID(), creator:actor?.key ?? "human", target:dest.key, project:dest.project, spec:input.spec,
          state:"active", reason:"", next:0, last:"", failures:0, revision:1 };
      }
      signal?.throwIfAborted();
      const view = atomic(() => {
        if (action === "pauseAll" || action === "resumeAll") {
          const stop = action === "pauseAll";
          if (stop !== paused()) {
            for (const item of all.filter(x => x.state === "active")) {
              if (stop) cancelClaim(item);
              else if (item.next && item.next <= now()) {
                if (item.spec.repeat === "once") suspend(item,"Overdue during global pause");
                else advance(item,now());
              }
              save(item);
            }
            db.prepare("INSERT OR REPLACE INTO schedule_settings VALUES(1,?)").run(+stop);
          }
          result.paused = stop;
          return result;
        }
        if (!t || !edit(actor,t) || t.state === "deleted" || (t.state === "finished" && action !== "delete")) throw missing();
        if (!creating && input.revision !== t.revision) throw new ScheduleError("Schedule changed. Refresh and try again.");
        const accepted = active(t.id);
        if (!creating && action !== "run" && action !== "preview") { cancelClaim(t); t.revision++; }
        if (creating || action === "update" || action === "preview") {
          if (!input.spec?.text.trim()) throw new ScheduleError("Enter a message");
          t.spec = { ...input.spec, lifetime:input.spec.lifetime ?? t.spec.lifetime ?? (t.target.startsWith("conduit/") ? "persistent" : "open") };
          try { t.next = nextTime(t.spec,now(),minimum); }
          catch (e) { throw new ScheduleError(String(e)); }
          if (t.next <= now()) throw new ScheduleError("Choose a future date");
          if (creating && all.filter(x => x.target === t!.target && !["finished","deleted"].includes(x.state)).length >= limit)
            throw new ScheduleError("Schedule limit reached for this target");
          if (t.spec.lifetime === "open" && !panes().has(resolveId(t))) suspend(t,"No saved pane");
          result.message = (action === "preview" ? "Next" : action === "create" ? "Scheduled" : "Updated") + " · " + display(t.next,t.spec.zone);
        } else if (action === "run") {
          if (paused() || accepted || t.state !== "active") throw new ScheduleError("Paused or already running");
          if (!input.confirm && t.spec.repeat === "once" && !actor) throw new ScheduleError("Confirm consuming this one-time task");
          t.revision++;
          claim(t,true);
          result.message = t.spec.repeat === "once" ? "One-time occurrence consumed" : "Run requested. Cadence unchanged";
        } else if (action === "resume") {
          if (t.state === "active") throw new ScheduleError("Already active");
          if (t.spec.lifetime === "open" && !panes().has(resolveId(t))) throw new ScheduleError("Open the conversation or change lifetime");
          unpause(t,!!input.confirm);
        } else {
          t.state = action === "delete" ? "deleted" : "paused";
          t.reason = action === "pause" ? "Paused explicitly" : "";
          if (action === "delete") t.next = 0;
          if (accepted?.submission) result.message = "Already handed off to conversation " + accepted.conversation + " · submission " + accepted.submission;
        }
        if (action !== "preview") save(t);
        result.items = [describe(t,actor)];
        result.message ||= t.spec.name + " · " + t.state;
        if (key) db.prepare("INSERT INTO schedule_commands VALUES(?,?,?)").run(key,JSON.stringify(result),now());
        return result;
      });
      arm();
      return view;
    });
  }

  // Called at the synchronous layout write boundary after async validation.
  function closing(workspace: string, before: Layout, after: Layout, choice: Layout["scheduleClose"]) {
    const old = new Set(before.tabs.flatMap(t => t.nodes.map(n => n.conversationId)).filter(Boolean));
    for (const tab of after.tabs) for (const node of tab.nodes) old.delete(node.conversationId);
    if (!old.size || !db.prepare("SELECT 1 FROM schedules LIMIT 1").get()) return;
    const remaining = panes(workspace,after);
    const affected = tasks().filter(t => t.state === "active" && old.has(resolveId(t)) && !remaining.has(resolveId(t)));
    if (!affected.length) return;
    const count = affected.filter(t => t.spec.lifetime === "open").length;
    if (choice === "ask") throw new ScheduleError("Last pane · " + count + " while open, " + (affected.length-count) + " persistent");
    for (const t of affected) {
      if (choice === "keep") {
        if (t.spec.lifetime === "persistent") continue;
        t.spec.lifetime = "persistent";
        const run = active(t.id);
        if (run && run.revision === t.revision) {
          run.revision++;
          store(run);
        }
      }
      else if (choice === "pause" || t.spec.lifetime === "open") {
        cancelClaim(t);
        t.state = choice === "pause" ? "paused" : "suspended";
        t.reason = "Last pane closed";
      } else continue;
      t.revision++; save(t);
    }
  }
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  function arm(retry = false) {
    clearTimeout(timer);
    if (stopped) return;
    const due = paused() ? undefined : db.prepare("SELECT min(due) AS due FROM schedules").get()?.due;
    const pending = db.prepare("SELECT body FROM schedule_runs WHERE active=1 ORDER BY started DESC LIMIT 1").get();
    const delay = pending ? (JSON.parse(String(pending.body)).status === "claimed" ? 20 : 1500) : 30000;
    timer = setTimeout(() => {
      void host.gate(tick).then(() => arm(), e => { console.error("Scheduler",e); arm(true); });
    }, retry ? 5000 : Math.max(10,Math.min(delay,due ? Number(due)-now() : delay)));
    timer.unref();
  }
  async function outcomes(conduit: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new ScheduleError("Invalid outcome cursor");
    const target="conduit/"+conduit;
    const floor=Number(db.prepare("SELECT seq FROM schedule_outcome_floor WHERE target=?").get(target)?.seq ?? 0);
    if (after<floor) throw new ScheduleCursorExpired("Schedule outcome cursor expired; review missed outcomes before resetting to the current head");
    const rows = db.prepare(`SELECT o.seq,r.body FROM schedule_outcomes o JOIN schedule_runs r ON r.id=o.occurrence
      WHERE o.target=? AND o.seq>? ORDER BY o.seq LIMIT 101`).all(target,after);
    const events = [];
    for (const row of rows.slice(0,100)) {
      const run = JSON.parse(String(row.body)) as Run;
      let answer: string | undefined;
      if (run.status === "completed" && run.submission) {
        const submission = await storage.submission(Number(run.submission) as SubmissionId,context);
        if (!submission || String(submission.conversationId) !== run.conversation || !submission.answer) throw new Error("Schedule outcome answer unavailable");
        const entry = await storage.entry(submission.answer,context);
        if (!entry) throw new Error("Schedule outcome answer unavailable");
        answer = (entry.entry.model ?? []).flatMap(m => m.role !== "assistant" ? [] : typeof m.content === "string" ? [m.content] : m.content.flatMap(b => b.type === "text" ? [b.text] : [])).join("\n");
      }
      events.push({ cursor: Number(row.seq), ...run, ...(answer === undefined ? {} : { answer }) });
    }
    return { events, more: rows.length > 100, cursor: events.at(-1)?.cursor ?? after };
  }
  function outcomeHead(conduit: string) {
    const target="conduit/"+conduit;
    const head=Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS head FROM schedule_outcomes WHERE target=?").get(target)?.head ?? 0);
    const floor=Number(db.prepare("SELECT seq FROM schedule_outcome_floor WHERE target=?").get(target)?.seq ?? 0);
    return Math.max(head,floor);
  }
  return { command, closing, tick, outcomes, outcomeHead, async start() { await host.gate(tick); arm(); },
    stop() { stopped = true; clearTimeout(timer); } };
}
