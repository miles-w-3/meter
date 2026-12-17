import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Workspaces, LayoutConflict } from "./workspaces.ts";
import type { Group } from "./conduit-state.ts";

test("worker projection is retry-safe, revisioned, and never reopens a closed tab", async () => {
  const w = new Workspaces(":memory:");
  try {
    const project = String(w.register("/scratch", "Conduit")!.id);
    const g: Group = { id: randomUUID(), project, tab: randomUUID(), pane: randomUUID(),
      lineage: [{ conversation: "1", activated: 1, reason: "create" }], workers: [], provisional: [] };
    w.groups = [g];
    const initial = { revision: 0, activeProject: project, activeTab: g.tab, tabs: [{ id: g.tab, projectId: project,
      name: "Conduit", root: g.pane, nodes: [{ id: g.pane, conversationId: "1" }] }] };
    assert.equal(w.placementWorkspace(g), undefined);
    await w.save("one", initial, async () => {});
    const stale = w.get("one");
    const worker = { id: "2", placement: { workspace: w.placementWorkspace(g)!, tab: randomUUID(), pane: randomUUID() } };
    // Simulates replay of an intent committed before the SQLite projection.
    w.placeWorker(g, worker);
    w.placeWorker(g, worker);
    const placed = w.get("one");
    assert.equal(placed.revision, 2);
    assert.equal(placed.tabs.length, 2);
    assert.equal(placed.tabs[1].projectId, project);
    assert.equal(placed.activeTab, g.tab);
    await assert.rejects(w.save("one", stale, async () => {}), LayoutConflict);
    placed.tabs.pop();
    await w.save("one", placed, async () => {});
    w.placeWorker(g, worker);
    assert.equal(w.get("one").tabs.length, 1);
    await w.save("two", initial, async () => {});
    assert.throws(() => w.placementWorkspace(g), /multiple workspaces/);
  } finally { w.db.close(); }
});

test("failed placement can be retried after capacity is restored", async () => {
  const w = new Workspaces(":memory:");
  try {
    const project = String(w.register("/scratch", "Conduit")!.id);
    const g: Group = { id: randomUUID(), project, tab: randomUUID(), pane: randomUUID(),
      lineage: [{ conversation: "1", activated: 1, reason: "create" }], workers: [], provisional: [] };
    w.groups = [g];
    const tabs = [{ id: g.tab, projectId: project, name: "Conduit", root: g.pane, nodes: [{ id: g.pane, conversationId: "1" }] }];
    for (let i = 0; i < 23; i++) {
      const id = randomUUID();
      tabs.push({ id: randomUUID(), projectId: project, name: `Extra ${i}`, root: id, nodes: [{ id, conversationId: String(i + 3) }] });
    }
    await w.save("one", { revision: 0, activeProject: project, activeTab: g.tab, tabs }, async () => {});
    const worker = { id: "2", placement: { workspace: "one", tab: randomUUID(), pane: randomUUID() } };
    assert.throws(() => w.placeWorker(g, worker), /24 tab limit/);
    const value = w.get("one");
    assert.equal(value.revision, 1);
    value.tabs.pop();
    await w.save("one", value, async () => {});
    w.placeWorker(g, worker);
    assert.equal(w.get("one").tabs.filter(t => t.id === worker.placement.tab).length, 1);
  } finally { w.db.close(); }
});
