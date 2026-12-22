import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { abortTarget, admit, openHarness } from "./durable.ts";
import { LiveDoc } from "@earendil-works/pi-durable";
import { mailbox } from "./conduit-mail.ts";
import { admitNotification, conduitNotification } from "./notifications.ts";

test("interrupted batches are recoverable and a later arrival needs its own acknowledgement", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "meter-mail-"));
  const db = new DatabaseSync(":memory:");
  const { harness, storage } = await openHarness(join(cwd, "pi.db"), "fixture");
  try {
    const c = await harness.createConversation({ ownership: { kind: "ownerless" },
      agent: { cwd, model: { provider: "faux", modelId: "faux-1" } } }, context);
    const active = String(c.id);
    const m = mailbox(db, storage, harness);
    const job = { id: randomUUID(), label: "Test", conversationId: "9", cwd, command: "true",
      startedAt: 1, endedAt: 2, status: "exited", mode: "exit", output: "fixture:slow", events: 0, droppedEvents: 0 } as const;
    m.job("owner", job);
    m.job("owner", job);
    assert.equal(m.info("owner").pending, 1);
    m.set("owner", "automatic");
    await m.deliver("owner", active, true, (requestId, data) => admitNotification(c, requestId, conduitNotification(data)));
    const live = await harness.snapshot(LiveDoc, c.id, context);
    assert.ok(await abortTarget(harness, c, String(live!.run!.taskId)));
    await c.waitForIdle(context);
    await m.reconcile("owner", active);
    assert.equal(m.info("owner").mode, "automatic");
    assert.equal(m.info("owner").pending, 1);
    await m.deliver("owner", active, true, (requestId, data) => admitNotification(c, requestId, conduitNotification(data)));
    const second = randomUUID();
    m.job("owner", { ...job, id: second });
    await c.waitForIdle(context);
    await m.reconcile("owner", active);
    assert.deepEqual(m.pending("owner").map(x => x.jobId), [second]);
  } finally {
    await harness.close(context);
    db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("selected delivery and dismissal reject stale, foreign and in-flight outcomes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "meter-inbox-"));
  const db = new DatabaseSync(":memory:");
  const { harness, storage } = await openHarness(join(cwd, "pi.db"), "fixture");
  try {
    const c = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd, model: { provider: "faux", modelId: "faux-1" } } }, context);
    const m = mailbox(db, storage, harness);
    const job = { id: randomUUID(), label: "Test", conversationId: "9", cwd, command: "true", startedAt: 1, endedAt: 2,
      status: "exited", mode: "exit", output: "contents", events: 0, droppedEvents: 0 } as const;
    const one = job.id, two = randomUUID(), foreign = randomUUID();
    m.job("owner", job); m.job("owner", { ...job, id: two }); m.job("other", { ...job, id: foreign });
    assert.throws(() => m.dismiss("owner", [one, foreign]), /stale/);
    assert.equal(m.info("owner").pending, 2);
    assert.throws(() => m.dismiss("owner", [one, one]), /distinct/);
    assert.equal(m.list("owner").events[0].text, "contents");
    await m.deliver("owner", String(c.id), true, requestId => admit(c, { requestId, mode: "prompt", content: "fixture:slow" }), [two]);
    assert.equal(m.list("owner").events.find(e => e.event === two)?.inFlight, true);
    assert.throws(() => m.dismiss("owner", [two]), /in flight/);
    m.dismiss("owner", [one]);
    assert.throws(() => m.dismiss("owner", [one]), /stale/);
    const live = await harness.snapshot(LiveDoc, c.id, context);
    assert.ok(await abortTarget(harness, c, String(live!.run!.taskId)));
    await c.waitForIdle(context); await m.reconcile("owner", String(c.id));
    assert.deepEqual(m.list("owner").events.map(e => e.event), [two]);
    await assert.rejects(m.deliver("owner", String(c.id), true, async () => {}, Array.from({ length: 9 }, (_, i) => String(i))), /1 to 8/);
  } finally { await harness.close(context); db.close(); await rm(cwd, { recursive: true, force: true }); }
});

test("bulk dismissal retains outcomes and is atomic for stale selections", async () => {
  const db = new DatabaseSync(":memory:");
  const cwd = await mkdtemp(join(tmpdir(), "meter-dismiss-"));
  const { harness, storage } = await openHarness(join(cwd, "pi.db"), "fixture");
  try {
    const m = mailbox(db, storage, harness);
    const base = { id: randomUUID(), label: "Test", conversationId: "9", cwd, command: "true", startedAt: 1, endedAt: 2,
      status: "exited", mode: "exit", output: "retained", events: 0, droppedEvents: 0 } as const;
    const second = randomUUID();
    m.job("owner", base); m.job("owner", { ...base, id: second });
    assert.throws(() => m.dismiss("owner", [base.id, "missing"]), /stale/);
    assert.equal(m.info("owner").pending, 2);
    m.dismiss("owner", [base.id, second]);
    assert.equal(m.info("owner").pending, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM outcomes WHERE body='retained'").get()!.n, 2);
  } finally { await harness.close(context); db.close(); await rm(cwd, { recursive: true, force: true }); }
});

test('automatic supervision stays enabled beyond eight deliveries and legacy paused becomes manual', async () => {
  const db = new DatabaseSync(':memory:');
  const cwd = await mkdtemp(join(tmpdir(), 'meter-auto-'));
  const { harness, storage } = await openHarness(join(cwd, 'pi.db'), 'fixture');
  try {
    const m = mailbox(db, storage, harness);
    db.exec("INSERT INTO supervision VALUES('legacy','paused',8)");
    assert.equal(mailbox(db, storage, harness).info('legacy').mode, 'manual');
    m.set('owner', 'automatic');
    for (let i=0; i<10; i++) {
      m.job('owner', {id:randomUUID(), label:'Test', conversationId:'9', cwd, command:'true', startedAt:1, endedAt:2, status:'exited', mode:'exit', output:'ok', events:0, droppedEvents:0});
      db.exec('UPDATE outcomes SET received=0');
      assert.equal(await m.deliver('owner', '1', false, async batch => {
        db.prepare('UPDATE outcomes SET processed=1 WHERE batch=?').run(batch);
      }), true);
    }
    assert.equal(m.info('owner').mode, 'automatic');
  } finally { await harness.close(context); db.close(); await rm(cwd, {recursive:true,force:true}); }
});
