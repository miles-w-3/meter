import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { LiveDoc, type LiveState, type Harness } from "@earendil-works/pi-durable";
import type { EntryId, ConversationId, Cursor, JsonObject, Storage, SubmissionId, SubmissionRecord } from "@earendil-works/pi-durable";
import type { BackgroundJob } from "./background-jobs.ts";
import { assistantText, entryText } from "./durable.ts";

export function clip(text: string, offset = 0, limit = 12000) {
  return { text: text.slice(offset, offset + limit), offset, truncated: offset + limit < text.length };
}

export function mailbox(db: DatabaseSync, storage: Storage, harness: Harness) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervision(id TEXT PRIMARY KEY, mode TEXT DEFAULT 'manual', streak INTEGER DEFAULT 0);
    UPDATE supervision SET mode='manual', streak=0 WHERE mode='paused';
    CREATE TABLE IF NOT EXISTS outcomes(
      event TEXT PRIMARY KEY, owner TEXT, source TEXT, kind TEXT, received INTEGER,
      evidence TEXT, body TEXT, batch TEXT, recipient TEXT, processed INTEGER);
    CREATE INDEX IF NOT EXISTS pending_outcomes ON outcomes(owner,processed,received);
    CREATE TABLE IF NOT EXISTS supervisor_replies(
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, answer INTEGER NOT NULL UNIQUE);
    CREATE INDEX IF NOT EXISTS replies_by_owner ON supervisor_replies(owner,seq);
    CREATE TABLE IF NOT EXISTS conduit_jobs(id TEXT PRIMARY KEY, owner TEXT, source TEXT, label TEXT);
    CREATE TABLE IF NOT EXISTS failed_runs(submission INTEGER PRIMARY KEY, run INTEGER);
    CREATE TABLE IF NOT EXISTS scanned(source TEXT PRIMARY KEY, high INTEGER);
    CREATE TABLE IF NOT EXISTS unsettled(id INTEGER PRIMARY KEY, source TEXT);
  `);
  // Task IDs change between generation rounds. Preserve the final abort
  // target even when a new run clears live.runFailure before catch-up.
  function rememberFailure(failure: LiveState["runFailure"]) {
    if (!failure) return;
    for (const id of failure.inputs)
      db.prepare("INSERT OR IGNORE INTO failed_runs VALUES(?,?)").run(id, failure.taskId);
  }
  function put(owner: string, source: string, event: string, kind: string, evidence: object, body: string) {
    db.prepare("INSERT OR IGNORE INTO outcomes(event,owner,source,kind,received,evidence,body) VALUES(?,?,?,?,?,?,?)")
      .run(event, owner, source, kind, Date.now(), JSON.stringify(evidence), body);
  }
  // Jobs are daemon-owned. A process crash leaves no reliable exit code.
  for (const row of db.prepare("SELECT * FROM conduit_jobs").all()) {
    put(String(row.owner), String(row.source), String(row.id), "background",
      { jobId: row.id, label: row.label, status: "daemon interrupted", unavailable: true }, "");
  }
  db.exec("DELETE FROM conduit_jobs");
  function job(owner: string, job: BackgroundJob) {
    if (!job.endedAt) {
      db.prepare("INSERT OR IGNORE INTO conduit_jobs VALUES(?,?,?,?)").run(job.id,owner,job.conversationId,job.label);
      return;
    }
    put(owner, job.conversationId, job.id, "background", { jobId: job.id, label: job.label, status: job.status,
      exitCode: job.exitCode, signal: job.signal, endedAt: job.endedAt, retainedTail: true }, job.output);
    db.prepare("DELETE FROM conduit_jobs WHERE id=?").run(job.id);
  }
  async function record(owner: string, row: SubmissionRecord) {
    const source = String(row.conversationId);
    if (row.status === "queued" || row.status === "placed") {
      db.prepare("INSERT OR IGNORE INTO unsettled VALUES(?,?)").run(row.id, source);
      return;
    }
    if (row.type === "input" && row.entry) {
      const start = (await storage.entry(row.entry, context))?.entry;
      const end = row.answer ? (await storage.entry(row.answer, context))?.entry : undefined;
      const kind = row.status === "done" ? "settled" : row.reason === "aborted" ? "aborted" : "failed";
      // Steers placed into one run share its answer. Never treat a tool error as a failed run.
      if (!end) rememberFailure((await harness.snapshot(LiveDoc, row.conversationId, context))?.runFailure);
      const failed = !end && db.prepare("SELECT run FROM failed_runs WHERE submission=?").get(row.id);
      const run = end?.byTaskId ?? (failed ? failed.run : start?.byTaskId);
      const event = source + ":" + (row.answer ? "answer:" + row.answer : kind + ":" + (run ?? row.id));
      put(owner, source, event, kind, { first: String(row.entry), last: row.answer && String(row.answer),
        runId: run && String(run), submissionId: String(row.id), reason: row.reason,
        unavailable: row.status === "done" && !end },
        end ? entryText(end).slice(0, 65537) : JSON.stringify(row.detail ?? row.reason ?? "No retained conclusion").slice(0, 65537));
    }
    db.prepare("DELETE FROM unsettled WHERE id=?").run(row.id);
  }

  // Submission IDs are monotone, settlement order isn't. Revisit every open
  // admission separately and only advance high after all inserts have landed.
  async function collect(owner: string, source: string) {
    for (const item of db.prepare("SELECT id FROM unsettled WHERE source=?").all(source)) {
      const row = await storage.submission(Number(item.id) as SubmissionId, context);
      if (row) await record(owner, row);
    }
    const high = Number(db.prepare("SELECT high FROM scanned WHERE source=?").get(source)?.high ?? 0);
    let cursor: Cursor | undefined;
    const fresh: SubmissionRecord[] = [];
    do {
      const page = await storage.scanSubmissions({ conversationId: Number(source) as ConversationId, order: "descending" }, 100, cursor, context);
      fresh.push(...page.items.filter(s => s.id > high));
      cursor = page.items.some(s => s.id <= high) ? undefined : page.next;
    } while (cursor);
    if (!fresh.length) return;
    for (const row of fresh.reverse()) await record(owner, row);
    db.prepare("INSERT OR REPLACE INTO scanned VALUES(?,?)").run(source, fresh.at(-1)!.id);
  }
  function pending(owner: string, offset = 0, consuming = false) {
    return db.prepare(`SELECT event,source,received,kind,evidence,substr(body,1,1201) AS preview
      FROM outcomes WHERE owner=? AND processed IS NULL ${consuming ? "AND batch IS NULL" : ""} ORDER BY rowid LIMIT 8 OFFSET ?`).all(owner, offset)
      .map(({ evidence, preview, ...row }) => ({ ...row, ...JSON.parse(String(evidence)), ...clip(String(preview), 0, 1200) }));
  }
  function list(owner: string, offset = 0) {
    const rows = db.prepare(`SELECT event,source,received,kind,evidence,body,batch FROM outcomes
      WHERE owner=? AND processed IS NULL ORDER BY rowid LIMIT 51 OFFSET ?`).all(owner, offset);
    return { events: rows.slice(0, 50).map(row => {
      const evidence = String(row.evidence);
      const body = String(row.body);
      const excerpt = clip(body, 0, 65536);
      return { event: String(row.event), source: String(row.source), kind: String(row.kind),
        received: Number(row.received), evidence, text: excerpt.text, truncated: excerpt.truncated, inFlight: row.batch != null };
    }),
      pending: info(owner).pending, offset, more: rows.length > 50 };
  }
  function selected(owner: string, events: string[], max: number) {
    if (!events.length || events.length > max || new Set(events).size !== events.length)
      throw new Error(`Select 1 to ${max} distinct outcomes`);
    const find = db.prepare("SELECT event FROM outcomes WHERE owner=? AND event=? AND processed IS NULL AND batch IS NULL");
    if (events.some(event => !find.get(owner, event))) throw new Error("Outcome is stale, unavailable, or in flight");
  }
  function dismiss(owner: string, events: string[]) {
    selected(owner, events, 50);
    const update = db.prepare("UPDATE outcomes SET processed=? WHERE owner=? AND event=? AND processed IS NULL AND batch IS NULL");
    for (const event of events) update.run(Date.now(), owner, event);
  }
  function info(owner: string) {
    const row = db.prepare("SELECT mode,streak FROM supervision WHERE id=?").get(owner);
    const count = db.prepare("SELECT count(*) AS n FROM outcomes WHERE owner=? AND processed IS NULL").get(owner);
    return { pending: Number(count!.n), mode: String(row?.mode ?? "manual"), streak: Number(row?.streak ?? 0) };
  }
  const retryAfter = new Map<string, number>();
  function set(owner: string, mode: "manual" | "automatic") {
    retryAfter.delete(owner);
    db.prepare("INSERT OR REPLACE INTO supervision(id,mode) VALUES(?,?)").run(owner, mode);
  }
  async function reconcile(owner: string, active: string) {
    const row = db.prepare("SELECT batch,recipient FROM outcomes WHERE owner=? AND batch IS NOT NULL AND processed IS NULL LIMIT 1").get(owner);
    if (!row) return true;
    const receipt = await storage.submissionByRequest(Number(row.recipient) as ConversationId, String(row.batch), context);
    if (receipt?.status === "queued" || receipt?.status === "placed") return false;
    if (receipt?.status === "done" && active === row.recipient) {
      // Only index completed automatic turns. Store the final entry reference, not
      // a copy of the conversation. A replay after a crash is idempotent.
      if (receipt.answer && String(row.batch).startsWith("auto/")) {
        db.prepare("INSERT OR IGNORE INTO supervisor_replies(owner,answer) VALUES(?,?)").run(owner, Number(receipt.answer));
      }
      db.prepare("UPDATE outcomes SET processed=? WHERE batch=?").run(Date.now(), row.batch);
    } else {
      // Avoid a hot retry loop without changing the selected supervision mode.
      if (info(owner).mode === "automatic") retryAfter.set(owner, Date.now() + 60_000);
      db.prepare("UPDATE outcomes SET batch=NULL,recipient=NULL WHERE batch=?").run(row.batch);
    }
    return true;
  }
  async function deliver(owner: string, active: string, manual: boolean, send: (key: string, data: { results: JsonObject[]; remaining: number }) => Promise<unknown>, events?: string[]) {
    if (!await reconcile(owner, active)) return false;
    const state = info(owner);
    if (!state.pending || (!manual && state.mode !== "automatic")) return false;
    if (!manual) {
      if ((retryAfter.get(owner) ?? 0) > Date.now()) return false;
      const ready = db.prepare("SELECT 1 FROM outcomes WHERE owner=? AND processed IS NULL AND kind!='aborted' AND received<=?").get(owner, Date.now()-750);
      if (!ready) return false;
    }
    if (events) selected(owner, events, 8);
    const batch = manual ? randomUUID() : `auto/${randomUUID()}`;
    const items = events ? events.map(event => {
      const row = db.prepare("SELECT event,source,received,kind,evidence,substr(body,1,1201) AS preview FROM outcomes WHERE owner=? AND event=?").get(owner, event)!;
      const { evidence, preview, ...rest } = row;
      return { ...rest, ...JSON.parse(String(evidence)), ...clip(String(preview), 0, 1200) };
    }) : pending(owner);
    // Bound even pathological JSON escaping without dropping source references.
    while (JSON.stringify(items).length > 24000 && items.some(item => item.text.length)) {
      for (const item of items) {
        item.text = item.text.slice(0, Math.floor(item.text.length / 2));
        item.truncated = true;
      }
    }
    const reserve = db.prepare("UPDATE outcomes SET batch=?,recipient=? WHERE owner=? AND event=? AND processed IS NULL AND batch IS NULL");
    for (const item of items) reserve.run(batch, active, owner, String(item.event));
    try {
      await send(batch, { results: JSON.parse(JSON.stringify(items)) as JsonObject[], remaining: state.pending - items.length });
      if (!manual) db.prepare("UPDATE supervision SET streak=streak+1 WHERE id=?").run(owner);
      return true;
    } catch (error) {
      await reconcile(owner, active);
      throw error;
    }
  }
  function replyHead(owner: string) {
    return Number(db.prepare("SELECT COALESCE(MAX(seq),0) AS head FROM supervisor_replies WHERE owner=?").get(owner)!.head);
  }
  async function replies(owner: string, after: number) {
    const rows = db.prepare("SELECT seq,answer FROM supervisor_replies WHERE owner=? AND seq>? ORDER BY seq LIMIT 8").all(owner, after);
    return Promise.all(rows.map(async row => {
      const entry = await storage.entry(Number(row.answer) as EntryId, context);
      if (!entry) throw new Error("Supervisor answer unavailable");
      return { cursor: Number(row.seq), text: assistantText(entry.entry) };
    }));
  }
  return { replyHead, replies, info, set, collect, pending, list, dismiss, deliver, reconcile, job, rememberFailure };
}
