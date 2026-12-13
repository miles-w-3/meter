import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc, InboxDoc } from "@earendil-works/pi-durable";
import { openHarness } from "../server/durable.ts";
import { claudeProviderId, claudeSessionsBusy } from "../server/claude-code/session-guard.ts";

const root = await mkdtemp(join(tmpdir(), "meter-activity-"));
const { harness } = await openHarness(join(root, "test.sqlite"), "fixture");
const busy = (activeTurns = 0, parkedWaitingForTools = 0) =>
  claudeSessionsBusy(harness, { activeTurns, parkedWaitingForTools, parkedIdle: 1 });
try {
  const c = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { cwd: root } }, context);
  await c.commit(async tx => {
    const agent = await tx.doc(AgentDoc, c.id);
    agent.model = { provider: claudeProviderId, modelId: "test" };
    const live = await tx.doc(LiveDoc, c.id);
    live.runFailure = { taskId: 1, reason: "model_error", inputs: [] };
    const inbox = await tx.doc(InboxDoc, c.id);
    for (let i = 0; i < 9; i++) {
      const { id } = await tx.createSubmission({ type: "input", conversationId: c.id, status: "queued" });
      inbox.items.push({ id, mode: "followUp", content: "exit", entry: { kind: "meter.background", data: { notice: "exit" } } });
    }
  }, context);
  assert.equal(await busy(), false);
  assert.equal(await busy(1), true);
  assert.equal(await busy(0, 1), true);
  await c.commit(async tx => {
    const live = await tx.doc(LiveDoc, c.id);
    delete live.runFailure;
    live.run = { taskId: 2, inputs: [] };
  }, context);
  assert.equal(await busy(), true);
  await c.commit(async tx => {
    (await tx.doc(AgentDoc, c.id)).model = { provider: "faux", modelId: "faux-1" };
  }, context);
  assert.equal(await busy(), false);
  assert.equal((await harness.snapshot(InboxDoc, c.id, context)).items.length, 9);
  console.log("Claude activity guard passed");
} finally {
  await harness.close(context);
  await rm(root, { recursive: true, force: true });
}
