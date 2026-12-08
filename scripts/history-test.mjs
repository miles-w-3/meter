import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openHarness } from "../server/durable.ts";
import { Workspaces } from "../server/workspaces.ts";

const root = await mkdtemp(join(tmpdir(), "meter-history-"));
const appDatabase = join(root, "app.sqlite");
const workspaces = new Workspaces(appDatabase);
const project = workspaces.register(root, "Meter");
const outside = workspaces.register(tmpdir(), "Outside");
const { harness, refreshTools } = await openHarness(join(root, "durable.sqlite"), "fixture", undefined, {
  history: {
    enabled: () => workspaces.toolSettings().historyTools,
    projectFor: (id, cwd) => workspaces.projectFor(id, cwd),
  },
});

async function create(project) {
  return harness.createConversation({
    ownership: { kind: "ownerless" },
    agent: { cwd: project.cwd, model: { provider: "faux", modelId: "faux-1" } },
  }, context);
}

async function submit(conversation, content) {
  await conversation.submit({ type: "input", content }, context);
  await conversation.waitForIdle(context);
}

async function call(conversation, name, args) {
  await submit(conversation, `fixture:${name} ${JSON.stringify(args)}`);
  const { items } = await conversation.entries({ order: "descending" }, 12, undefined, context);
  const result = items.flatMap(entry => entry.model ?? []).find(message => message.role === "toolResult" && message.toolName === name);
  assert.ok(result, name + " recorded a result");
  const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
  return result.isError ? { error: text } : JSON.parse(text);
}

try {
  assert.equal(workspaces.toolSettings().historyTools, true);
  const original = await create(project);
  await submit(original, "The historical compiler [decision] was to keep the first pass.");
  const historical = (await original.entries({ order: "ascending" }, 1, undefined, context)).items[0];
  const branch = await original.fork(historical.id, { ownership: { kind: "ownerless" } }, context);
  await submit(original, "The COLDSPELL change only happened on the parent.");
  const another = await create(project);
  await submit(another, "The other session also knows COLDSPELL.");
  const unrelated = await create(outside);
  await submit(unrelated, "The outside project also knows COLDSPELL.");
  const outsideEntry = (await unrelated.entries({ order: "ascending" }, 1, undefined, context)).items[0];

  const own = await call(branch, "history_search", { query: "[DECISION]" });
  assert.deepEqual(own.matches.map(match => [match.conversationId, match.entryId]), [[branch.id, historical.id]]);
  const detail = await call(branch, "history_read", { entryId: historical.id, before: 0, after: 0 });
  assert.equal(detail.entries[0].text, "The historical compiler [decision] was to keep the first pass.");
  assert.deepEqual((await call(branch, "history_search", { query: "compiler first" })).matches.map(match => match.entryId), [historical.id]);
  assert.deepEqual((await call(branch, "history_search", { query: "COLDSPELL" })).matches, []);

  const fromProject = await call(branch, "history_search", { query: "COLDSPELL", scope: "project" });
  assert.ok(fromProject.matches.some(match => match.conversationId === original.id));
  assert.ok(fromProject.matches.some(match => match.conversationId === another.id));
  assert.ok(fromProject.matches.every(match => match.conversationId !== unrelated.id));
  const otherMatch = fromProject.matches.find(match => match.conversationId === another.id);
  const otherDetail = await call(branch, "history_read", { conversationId: another.id, entryId: otherMatch.entryId, before: 0, after: 0 });
  assert.match(otherDetail.entries[0].text, /other session/);
  assert.match((await call(branch, "history_read", { entryId: otherMatch.entryId })).error, /outside this conversation's history path/i);
  assert.match((await call(branch, "history_read", { conversationId: unrelated.id, entryId: outsideEntry.id })).error, /outside the current project/i);

  await writeFile(join(root, "notes.txt"), "A retained tool result with LogEvidence here.");
  await submit(branch, "fixture:tools");
  const toolHit = (await call(branch, "history_search", { query: "LogEvidence" })).matches[0];
  assert.equal(toolHit.kind, "pi.tool-result");
  assert.match(toolHit.snippet, /retained tool result/);

  const longText = "0123456789 ".repeat(500) + "TailEvidence noted at the end.";
  await submit(branch, longText);
  const deep = (await call(branch, "history_search", { query: "TailEvidence", limit: 1 })).matches[0];
  assert.ok(deep.offset > 4000);
  const tail = await call(branch, "history_read", { entryId: deep.entryId, offset: deep.offset, before: 0, after: 0 });
  assert.match(tail.entries[0].text, /TailEvidence noted at the end\./);

  const archived = await create(project);
  await submit(archived, "OldEvidence survives beyond the first search page.");
  await archived.commit(async tx => {
    for (let index = 0; index < 400; index++) {
      await tx.appendEntry(archived.id, { kind: "fixture.history-filler" });
    }
  }, context);
  const recent = await call(archived, "history_search", { query: "OldEvidence" });
  assert.deepEqual(recent.matches, []);
  assert.equal(recent.limited, true);
  assert.equal(recent.scanLimitReached, true);
  assert.ok(recent.nextBeforeEntryId > 0);
  const continued = await call(archived, "history_search", { query: "OldEvidence", beforeEntryId: recent.nextBeforeEntryId });
  assert.match(continued.matches[0].snippet, /survives beyond/);

  // More matches than both the result limit and the underlying storage page:
  // repeated calls must return every entry once, newest first.
  const paged = await create(project);
  await paged.commit(async tx => {
    for (let index = 0; index < 40; index++) {
      await tx.appendEntry(paged.id, { kind: "fixture.page", model: [{ role: "user", content: `PAGEEVIDENCE item ${index}`, timestamp: Date.now() }] });
    }
  }, context);
  const expected = (await paged.entries({ order: "descending" }, 100, undefined, context)).items
    .filter(entry => entry.kind === "fixture.page").map(entry => entry.id);
  assert.equal(expected.length, 40);
  const actual = [];
  let beforeEntryId;
  do {
    const result = await call(paged, "history_search", { query: "PAGEEVIDENCE", limit: 3, ...(beforeEntryId ? { beforeEntryId } : {}) });
    assert.equal(result.scanLimitReached, false);
    assert.ok(result.matches.every(match => match.exact));
    actual.push(...result.matches.map(match => match.entryId));
    if (result.nextBeforeEntryId) assert.equal(result.nextBeforeEntryId, result.matches.at(-1).entryId);
    beforeEntryId = result.nextBeforeEntryId;
  } while (beforeEntryId);
  assert.deepEqual(actual, expected, "pagination must not skip, repeat, or reorder matches");

  const branchParent = await create(project);
  await submit(branchParent, "BRANCHPAGE first");
  await submit(branchParent, "BRANCHPAGE second");
  const forkPoint = (await branchParent.entries({ order: "descending" }, 10, undefined, context)).items.find(entry => entry.kind === "pi.user");
  const fork = await branchParent.fork(forkPoint.id, { ownership: { kind: "ownerless" } }, context);
  await submit(branchParent, "BRANCHPAGE parent-only");
  const branchResults = [];
  let branchCursor;
  do {
    const result = await call(fork, "history_search", { query: "BRANCHPAGE", limit: 1, ...(branchCursor ? { beforeEntryId: branchCursor } : {}) });
    branchResults.push(...result.matches.map(match => match.snippet));
    branchCursor = result.nextBeforeEntryId;
  } while (branchCursor);
  assert.equal(branchResults.length, 2);
  assert.match(branchResults[0], /second/);
  assert.match(branchResults[1], /first/);
  assert.ok(branchResults.every(text => !text.includes("parent-only")));

  const mixed = await create(project);
  await submit(mixed, "red blue older exact");
  await submit(mixed, "red intervening blue newer nonexact");
  const mixedResult = await call(mixed, "history_search", { query: "red blue", limit: 2 });
  assert.deepEqual(mixedResult.matches.map(match => match.exact), [false, true]);
  assert.ok(mixedResult.matches[0].entryId > mixedResult.matches[1].entryId);
  const boundedProject = await call(branch, "history_search", { query: "COLDSPELL", scope: "project", limit: 1 });
  assert.equal(boundedProject.limited, true);
  assert.equal(boundedProject.nextBeforeEntryId, undefined);
  assert.match((await call(branch, "history_search", { query: "COLDSPELL", scope: "project", beforeEntryId: 2 })).error, /conversation scope/i);

  workspaces.updateToolSettings({ historyTools: false });
  refreshTools();
  const reopened = new Workspaces(appDatabase);
  try {
    assert.equal(reopened.toolSettings().historyTools, false);
  } finally {
    reopened.db.close();
  }
  assert.match((await call(branch, "history_search", { query: "compiler" })).error, /tool|disabled/i);
  assert.match((await call(branch, "history_read", { entryId: historical.id })).error, /tool|disabled/i);
  workspaces.updateToolSettings({ historyTools: true });
  refreshTools();
  assert.equal((await call(branch, "history_read", { entryId: historical.id })).entries[0].entryId, historical.id);
  console.log("History tools passed branch, project, excerpts, and persistent toggle checks");
} finally {
  await harness.close(context);
  workspaces.db.close();
  await rm(root, { recursive: true, force: true });
}
