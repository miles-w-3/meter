import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { openHarness, project } from "../server/durable.ts";
import { deliverBackground, discardBackground, enqueueBackground, recoverBackground, readResults } from "../server/background-queue.ts";
import { BackgroundJobs } from "../server/background-jobs.ts";
import { backgroundTools } from "../server/tools/background.ts";

const root = await mkdtemp(join(tmpdir(), "meter-results-"));
const db = join(root, "test.sqlite");
let { harness } = await openHarness(db, "fixture");
let c = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd: root, model: { provider: "faux", modelId: "faux-1" } } }, ctx);
const jobs = new BackgroundJobs(n => enqueueBackground(c, n));
const enqueue = (id = randomUUID()) => enqueueBackground(c, { type: "exit", job: {
  id, label: "test", mode: "exit", status: "exited", exitCode: 0, output: "passed",
} });
const inbox = () => harness.snapshot(InboxDoc, c.id, ctx);
const queue = async () => project({ conversation: { id: c.id }, entries: [], docs: { "pi.inbox": await inbox() } }).queued;
const tool = backgroundTools(jobs).find(t => t.name === "bg_output");
let taskId = 1;
const read = async args => {
  const result = await tool.execute(args, { conversationId: c.id, taskId: taskId++, commit: f => c.commit(f, ctx) }, ctx);
  assert.equal(result.isError, false);
  return JSON.parse(result.output[0].text);
};
try {
  for (let i = 0; i < 9; i++) await enqueue();
  assert.equal((await inbox()).items.length, 1);
  assert.equal((await queue()).length, 9);
  const id = c.id;
  await harness.close(ctx);
  ({ harness } = await openHarness(db, "fixture", undefined, { backgroundJobs: jobs }));
  c = await harness.conversation(id, ctx);
  const [first, second] = await queue();
  await discardBackground(c, first.id);
  await discardBackground(c, first.id);
  assert.equal((await read({ collect: true, acknowledge: false })).results.length, 8);
  await read({ id: second.background.jobId });
  assert.equal((await queue()).length, 7);
  const collect = () => c.commit(tx => readResults(tx, id, "replay", undefined, undefined, true), ctx);
  const answer = await collect();
  assert.equal(JSON.parse(answer).results.length, 7);
  assert.equal((await queue()).length, 0);
  await enqueue();
  assert.equal(await collect(), answer);
  await enqueue();
  await deliverBackground(c);
  await c.waitForIdle(ctx);
  const entries = (await c.entries({}, 100, undefined, ctx)).items;
  const notices = entries.filter(e => e.kind === "meter.background");
  assert.equal(notices.length, 1);
  assert.equal(notices[0].model[0].content.match(/Background exit/g).length, 2);
  assert.equal(entries.filter(e => e.kind === "pi.assistant").length, 1);
  const job = jobs.start({ conversationId: String(id), cwd: root, command: "sleep 0.2; echo done", label: "test" });
  assert.equal((await read({ id: job.id })).status, "running");
  for (let i = 0; i < 100 && !jobs.list(String(id))[0].endedAt; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal((await read({ id: job.id, acknowledge: false })).output, "done\n");
  assert.equal((await queue()).length, 1);
  await read({ id: job.id });
  assert.equal((await queue()).length, 0);

  // Exercise real Pi tool dispatch during generation. No redundant follow-up.
  await c.submit({ type: "input", content: "fixture:background-collect" }, ctx);
  await c.waitForIdle(ctx);
  const after = (await c.entries({}, 100, undefined, ctx)).items;
  const collected = after.flatMap(e => e.model ?? []).find(m => m.role === "toolResult" && m.toolName === "bg_output");
  assert.equal(collected?.isError, false, JSON.stringify(collected));
  assert.match(collected.content[0].text, /completed/);
  assert.equal(after.filter(e => e.kind === "meter.background").length, 1);
  assert.equal((await queue()).length, 0);
  let orphan;
  await c.commit(async tx => {
    const live = await tx.doc(LiveDoc, id);
    orphan = (await tx.createSubmission({ conversationId: id, type: "input", status: "queued" })).id;
    live.runFailure = { reason: "model_error", taskId: 42, inputs: [orphan] };
    const q = await tx.doc(InboxDoc, id);
    const user = await tx.createSubmission({ conversationId: id, type: "input", status: "queued" });
    q.items.push({ id: user.id, mode: "followUp", content: "keep this" });
    for (let i = 0; i < 9; i++) {
      const queued = await tx.createSubmission({ conversationId: id, type: "input", status: "queued" });
      q.items.push({ id: queued.id, mode: "followUp", content: "exit " + i, entry: { kind: "meter.background", data: { jobId: randomUUID(), mode: "exit", notice: "exit" } } });
    }
  }, ctx);
  assert.equal(await recoverBackground(c), false);
  assert.equal((await inbox()).items.length, 2);
  assert.equal((await queue()).length, 10);
  assert.equal((await c.commit(tx => tx.submission(orphan), ctx)).status, "unanswered");
  assert.equal(await enqueue(), false);
  await deliverBackground(c);
  assert.equal((await harness.snapshot(LiveDoc, id, ctx)).runFailure.reason, "model_error");
  await discardBackground(c, "background");
  assert.deepEqual((await queue()).map(q => q.text), ["keep this"]);
  console.log("Background queue tests passed");
} finally {
  await jobs.dispose();
  await harness.close(ctx);
  await rm(root, { recursive: true, force: true });
}
