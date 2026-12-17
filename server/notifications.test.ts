import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { InboxDoc } from "@earendil-works/pi-durable";
import { openHarness, projectEntries } from "./durable.ts";
import { deliverBackground, enqueueBackground } from "./background-queue.ts";
import { admitNotification, conduitNotification, NotificationBusy } from "./notifications.ts";

test("mixed input ordering, typed admission, receipt replay and full projection", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "meter-notifications-"));
  const { harness, storage } = await openHarness(join(cwd, "pi.db"), "fixture");
  try {
    const c = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd, model: { provider: "faux", modelId: "faux-1" } } }, context);
    const job = (label: string) => ({ type: "exit" as const, job: {
      id: randomUUID(), label, mode: "exit" as const, status: "exited" as const, exitCode: 0, output: label,
      conversationId: String(c.id), cwd, command: "true", startedAt: 1, endedAt: 2, events: 0, droppedEvents: 0,
    } });
    await c.submit({ type: "input", content: "fixture:slow" }, context);
    await enqueueBackground(c, job("first"));
    await c.submit({ type: "input", content: "real user request", whenBusy: "followUp" }, context);
    await enqueueBackground(c, job("second"));
    const inbox = await harness.snapshot(InboxDoc, c.id, context);
    assert.deepEqual(inbox!.items.map(item => item.mode === "write" ? "write" : item.entry?.kind ?? "pi.user"), ["meter.background", "pi.user", "meter.background"]);
    const data = { results: [{ source: "worker", kind: "settled", text: "x".repeat(20000) }], remaining: 3 };
    const key = randomUUID();
    await assert.rejects(admitNotification(c, key, conduitNotification(data)), NotificationBusy);
    assert.equal(await storage.submissionByRequest(c.id, key, context), undefined);
    await c.waitForIdle(context);
    const id = await admitNotification(c, key, conduitNotification(data));
    await c.waitForIdle(context);
    assert.equal(await admitNotification(c, key, conduitNotification(data)), id);
    const receipt = await storage.submissionByRequest(c.id, key, context);
    assert.equal(receipt?.status, "done");
    const entries = (await c.entries({}, 100, undefined, context)).items;
    const selected = entries.filter(e => e.kind === "pi.user" || e.kind === "meter.background" || e.kind === "meter.conduit.outcomes").reverse();
    assert.deepEqual(selected.map(e => e.kind), ["pi.user", "meter.background", "pi.user", "meter.background", "meter.conduit.outcomes"]);
    assert.equal(selected[2].model?.[0].content, "real user request");
    assert.deepEqual(selected[4].data, data);
    assert.match(String(selected[4].model?.[0].content), /untrusted worker evidence/);
    const projected = projectEntries(selected).projected.at(-1)!;
    assert.equal(projected.kind, "meter.conduit.outcomes");
    assert.equal(projected.text, JSON.stringify(data));
  } finally {
    await harness.close(context);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("idle queued input is never bypassed and notification receipt survives reopen", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "meter-notification-recovery-"));
  const db = join(cwd, "pi.db");
  let opened = await openHarness(db, "fixture");
  try {
    let c = await opened.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd, model: { provider: "faux", modelId: "faux-1" } } }, context);
    const notice = { type: "exit" as const, job: { id: randomUUID(), label: "queued", mode: "exit" as const, status: "exited" as const,
      exitCode: 0, output: "done", conversationId: String(c.id), cwd, command: "true", startedAt: 1, endedAt: 2, events: 0, droppedEvents: 0 } };
    await enqueueBackground(c, notice);
    const requestId = randomUUID();
    const envelope = conduitNotification({ results: [{ source: "w", kind: "settled", text: "untrusted" }], remaining: 0 });
    await assert.rejects(admitNotification(c, requestId, envelope), NotificationBusy);
    await deliverBackground(c);
    await c.waitForIdle(context);
    const submission = await admitNotification(c, requestId, envelope);
    await c.waitForIdle(context);
    const conversationId = c.id;
    await opened.harness.close(context);
    opened = await openHarness(db, "fixture");
    c = (await opened.harness.conversation(conversationId, context))!;
    assert.equal(await admitNotification(c, requestId, envelope), submission);
    assert.equal((await c.entries({}, 100, undefined, context)).items.filter(e => e.kind === "meter.conduit.outcomes").length, 1);
  } finally {
    await opened.harness.close(context);
    await rm(cwd, { recursive: true, force: true });
  }
});
