import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userAgentInstructions } from "./agent-prompt.ts";
import { Workspaces } from "./workspaces.ts";
import { openHarness } from "./durable.ts";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

test("user instructions respect the setting and read only the home AGENTS.md", async () => {
  const home = await mkdtemp(join(tmpdir(), "meter-prompt-"));
  try {
    assert.equal(await userAgentInstructions(false, home), undefined);
    assert.equal(await userAgentInstructions(true, home), undefined);
    await writeFile(join(home, "AGENTS.md"), "\ufefffirst instructions");
    assert.equal(await userAgentInstructions(false, home), undefined);
    const snapshot = await userAgentInstructions(true, home);
    assert.equal(snapshot, `User instructions from ${join(home, "AGENTS.md")}:\n\nfirst instructions`);
    await writeFile(join(home, "AGENTS.md"), "changed");
    assert.match(snapshot!, /first instructions/);
    assert.match((await userAgentInstructions(true, home))!, /changed/);
    await rm(join(home, "AGENTS.md"));
    await mkdir(join(home, "AGENTS.md"));
    await assert.rejects(userAgentInstructions(true, home));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("conversation retains its instructions through requests, forks, and restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "meter-prompt-session-"));
  const db = join(home, "durable.sqlite");
  let opened: Awaited<ReturnType<typeof openHarness>> | undefined;
  try {
    await writeFile(join(home, "AGENTS.md"), "original marker");
    opened = await openHarness(db, "fixture");
    const conversation = await opened.harness.createConversation({ ownership: { kind: "ownerless" }, agent: {
      cwd: home, model: opened.model, instructions: await userAgentInstructions(true, home),
    } }, context);
    await conversation.submit({ type: "input", requestId: "first", content: "hello" }, context);
    await conversation.waitForIdle(context);
    const original = await conversation.context(context);
    assert.match(JSON.stringify(original.messages), /original marker/);
    await writeFile(join(home, "AGENTS.md"), "changed marker");
    await conversation.submit({ type: "input", requestId: "second", content: "hello again" }, context);
    await conversation.waitForIdle(context);
    const later = await conversation.context(context);
    assert.match(JSON.stringify(later.messages), /original marker/);
    assert.doesNotMatch(JSON.stringify(later.messages), /changed marker/);
    const entries = await conversation.entries({ order: "ascending" }, 100, undefined, context);
    const at = entries.items.find((entry) => entry.kind === "pi.assistant")!.id;
    const fork = await conversation.fork(at, { ownership: { kind: "ownerless" } }, context);
    assert.match((await fork.agent(context)).instructions!, /original marker/);
    const id = conversation.id;
    await opened.harness.close(context);
    await opened.closeClaude();
    opened = await openHarness(db, "fixture");
    const restored = await opened.harness.conversation(id, context);
    assert.match((await restored!.agent(context)).instructions!, /original marker/);
  } finally {
    if (opened) { await opened.harness.close(context); await opened.closeClaude(); }
    await rm(home, { recursive: true, force: true });
  }
});

test("agent prompt setting defaults on and persists", () => {
  const store = new Workspaces(":memory:");
  try {
    assert.equal(store.toolSettings().userAgentsMd, true);
    store.updateToolSettings({ userAgentsMd: true });
    assert.equal(store.toolSettings().userAgentsMd, true);
    store.updateToolSettings({ computedDiffs: false });
    assert.equal(store.toolSettings().userAgentsMd, true);
    store.updateToolSettings({ userAgentsMd: false });
    assert.equal(store.toolSettings().userAgentsMd, false);
  } finally {
    store.db.close();
  }
});
