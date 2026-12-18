import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { defaultSettings, layout, projectRecord, providerSessions, speechSetting, toolSettings, toolSettingsChange } from "../contracts/schemas.ts";

type Layout = z.infer<typeof layout>;

export class LayoutConflict extends Error {}
export class InvalidLayout extends Error {}
export class ProjectNameConflict extends Error {
  constructor() { super("A project with this name already exists. Choose a different name."); }
}

const projectNameKey = (name: string) => name.trim().toLowerCase();

function conversationIDs(value: Layout) {
  const conversations = new Set<string>();
  const liveAttachments = new Set<string>();
  const allIDs = new Set<string>();
  const unique = (id: string) => {
    if (allIDs.has(id)) throw new InvalidLayout("Duplicate tab or pane ID");
    allIDs.add(id);
  };
  if (value.activeTab && !value.tabs.some((tab) => tab.id === value.activeTab)) {
    throw new InvalidLayout("Active tab is invalid");
  }
  for (const tab of value.tabs) {
    unique(tab.id);
    const nodes = new Map(tab.nodes.map((node) => [node.id, node]));
    for (const node of tab.nodes) unique(node.id);
    const visited = new Set<string>();
    function walk(id: string, depth: number) {
      const node = nodes.get(id);
      if (!node || visited.has(id) || depth > 8) throw new InvalidLayout("Invalid split tree");
      visited.add(id);
      const split = [node.axis, node.ratio, node.first, node.second];
      if (node.conversationId || node.empty || node.clientManaged) {
        if (split.some((part) => part !== undefined) ||
            (node.conversationId && (node.empty || node.clientManaged || node.cwd)) ||
            (node.clientManaged && (node.empty || node.treePosition || node.pendingFork || node.resumeEntryId)) ||
            (node.treePosition && !node.conversationId) ||
            (node.pendingFork && (!node.treePosition || (!node.pendingFork.content.trim() && !node.pendingFork.images?.length)))) {
          throw new InvalidLayout("Invalid pane fields");
        }
        if (node.conversationId) {
          if (!node.treePosition) {
            if (liveAttachments.has(node.conversationId) && tab.projectId) throw new InvalidLayout("Conversation is already open");
            liveAttachments.add(node.conversationId);
          }
          conversations.add(node.conversationId);
          if (node.treePosition) conversations.add(node.treePosition.conversationId);
        }
        return;
      }
      if (node.cwd || node.name || node.treePosition || node.pendingFork || node.widthShare !== undefined || !node.axis || node.ratio === undefined || !node.first || !node.second) throw new InvalidLayout("Split is incomplete");
      walk(node.first, depth + 1);
      walk(node.second, depth + 1);
    }
    walk(tab.root, 0);
    if (visited.size !== nodes.size) throw new InvalidLayout("Unreachable pane");
  }
  return conversations;
}

export class Workspaces {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS speech_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tool_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_settings (
        id TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_sessions (
        id TEXT PRIMARY KEY, body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, cwd TEXT NOT NULL UNIQUE, name TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS utility_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS untitled_conversations (
        conversation_id TEXT PRIMARY KEY
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversation_titles (
        conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversation_projects (
        conversation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conduit_placements (
        conversation_id TEXT PRIMARY KEY
      ) STRICT;
      CREATE TABLE IF NOT EXISTS layouts (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL, body TEXT NOT NULL
      ) STRICT;
    `);
  }

  defaults() {
    const row = this.db.prepare("SELECT body FROM settings WHERE id=1").get();
    return row ? defaultSettings.parse(JSON.parse(String(row.body))) : undefined;
  }

  saveDefaults(value: z.infer<typeof defaultSettings>) {
    this.db.prepare("INSERT INTO settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(JSON.stringify(value));
  }

  speechSettings() {
    const row = this.db.prepare("SELECT body FROM speech_settings WHERE id=1").get();
    return row ? speechSetting.parse(JSON.parse(String(row.body))) : undefined;
  }

  saveSpeechSettings(value: z.infer<typeof speechSetting>) {
    this.db.prepare("INSERT INTO speech_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(JSON.stringify(value));
  }

  toolSettings() {
    const row = this.db.prepare("SELECT body FROM tool_settings WHERE id=1").get();
    return toolSettings.parse(row ? JSON.parse(String(row.body)) : {
      webSearch: { enabled: true, providers: { brave: true, exa: true, firecrawl: true } },
    });
  }

  updateToolSettings({ webFetch, webSearch: change, historyTools, showThinking, userAgentsMd, computedDiffs, diffLayout, diffInline }: z.infer<typeof toolSettingsChange>) {
    const value = this.toolSettings();
    if (webFetch?.enabled !== undefined) value.webFetch.enabled = webFetch.enabled;
    if (change?.enabled !== undefined) value.webSearch.enabled = change.enabled;
    if (change?.provider) value.webSearch.providers[change.provider.id] = change.provider.enabled;
    if (historyTools !== undefined) value.historyTools = historyTools;
    if (showThinking !== undefined) value.showThinking = showThinking;
    if (userAgentsMd !== undefined) value.userAgentsMd = userAgentsMd;
    if (computedDiffs !== undefined) value.computedDiffs = computedDiffs;
    if (diffLayout !== undefined) value.diffLayout = diffLayout;
    if (diffInline !== undefined) value.diffInline = diffInline;
    this.db.prepare("INSERT INTO tool_settings VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(JSON.stringify(value));
  }

  providerEnabled(id: string): boolean {
    const row = this.db.prepare("SELECT enabled FROM provider_settings WHERE id=?").get(id);
    return row?.enabled === 1;
  }

  setProviderEnabled(id: string, enabled: boolean) {
    this.db.prepare("INSERT INTO provider_settings VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled").run(id, Number(enabled));
  }

  /** Saved session limits, or undefined for the provider's defaults. */
  providerSessions(id: string): z.infer<typeof providerSessions> | undefined {
    const row = this.db.prepare("SELECT body FROM provider_sessions WHERE id=?").get(id);
    if (!row) return undefined;
    try {
      const parsed = providerSessions.safeParse(JSON.parse(String(row.body)));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  setProviderSessions(id: string, value: z.infer<typeof providerSessions>) {
    this.db.prepare("INSERT INTO provider_sessions VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body").run(id, JSON.stringify(value));
  }

  groups: import("./conduit-state.ts").Group[] = [];
  supervision?: (id: string) => { mode: string; pending: number };

  groupFor(id: string) {
    return this.groups.find(g => g.lineage.some(b => b.conversation === id) || g.provisional.includes(id));
  }

  decorate(row: Record<string, unknown>) {
    const g = this.groups.find(g => g.project === row.id);
    return projectRecord.parse(!g ? row : { ...row, conduit: {
      id: g.id, tab: g.tab, pane: g.pane, active: g.lineage.at(-1)!.conversation,
      retired: g.lineage.slice(0,-1).map(b => b.conversation), ...this.supervision!(g.id),
    } });
  }

  // A saved pane is a view. Repair obsolete bindings on read without
  // overwriting the user's other panes or changing their active focus.
  restore(value: Layout) {
    for (const g of this.groups) {
      const tab = value.tabs.find(t => t.id === g.tab);
      const node = tab?.nodes.find(n => n.id === g.pane);
      const active = g.lineage.at(-1)!.conversation;
      if (node && node.conversationId !== active) {
        node.conversationId = active;
        delete node.treePosition;
        delete node.pendingFork;
      }
    }
    return value;
  }

  private checkPins(before: Layout, next: Layout) {
    for (const g of this.groups) {
      const tab = next.tabs.find(t => t.id === g.tab);
      const opened = before.tabs.some(t => t.id === g.tab) || next.activeProject === g.project || next.tabs.some(t => t.projectId === g.project);
      const active = g.lineage.at(-1)!.conversation;
      if (opened && (tab?.projectId !== g.project || next.tabs.find(t => t.projectId === g.project) !== tab || tab.name !== "Conduit" ||
          !tab.nodes.some(n => n.id === g.pane && n.conversationId === active)))
        throw new InvalidLayout("Keep the pinned Conduit tab and supervisor pane");
      for (const t of next.tabs) for (const n of t.nodes) {
        if (n.conversationId === active && (t !== tab || n.id !== g.pane))
          throw new InvalidLayout("Conduit is already pinned");
      }
    }
  }

  projects() {
    const rows = this.db.prepare("SELECT id, cwd, name FROM projects ORDER BY name, cwd").all();
    return rows.map(row => this.decorate(row));
  }

  projectExists(id: string) {
    return !!this.db.prepare("SELECT 1 FROM projects WHERE id=?").get(id);
  }

  projectFor(conversation: string, cwd: string): string | undefined {
    const found = this.db.prepare(`
      SELECT project_id AS id FROM conversation_projects WHERE conversation_id=?
      UNION ALL SELECT id FROM projects WHERE cwd=? LIMIT 1
    `).get(conversation, cwd);
    return found ? String(found.id) : undefined;
  }

  conversationTitle(conversation: string): string | undefined {
    const row = this.db.prepare("SELECT title FROM conversation_titles WHERE conversation_id=?").get(conversation);
    return row ? String(row.title) : undefined;
  }

  renameConversation(conversation: string, title: string) {
    this.db.prepare("INSERT INTO conversation_titles VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET title=excluded.title").run(conversation, title);
  }

  associate(conversation: string, project: string) {
    this.db.prepare("INSERT OR IGNORE INTO conversation_projects VALUES (?, ?)").run(conversation, project);
  }

  projectAtCwd(cwd: string) {
    return this.db.prepare("SELECT id, cwd, name FROM projects WHERE cwd=?").get(cwd);
  }

  assertProjectNameAvailable(name: string, except?: string) {
    const key = projectNameKey(name);
    if (this.db.prepare("SELECT id, name FROM projects").all().some(row => String(row.id) !== except && projectNameKey(String(row.name)) === key))
      throw new ProjectNameConflict();
  }

  register(cwd: string, name: string) {
    // An existing directory is never renamed by registration, even if the
    // submitted name conflicts with some other project.
    if (this.projectAtCwd(cwd)) return undefined;
    this.assertProjectNameAvailable(name);
    return this.db.prepare(`
      INSERT INTO projects VALUES (?, ?, ?) ON CONFLICT(cwd) DO NOTHING
      RETURNING id, cwd, name
    `).get(randomUUID(), cwd, name.trim());
  }

  renameProject(id: string, name: string) {
    const current = this.db.prepare("SELECT name FROM projects WHERE id=?").get(id);
    if (!current) return undefined;
    // Old databases may contain duplicates. An unchanged normalized name is
    // allowed, but no operation can create an additional collision.
    if (projectNameKey(String(current.name)) !== projectNameKey(name)) this.assertProjectNameAvailable(name, id);
    return this.db.prepare("UPDATE projects SET name=? WHERE id=? RETURNING id, cwd, name").get(name.trim(), id);
  }

  // The supervisor has no window identity. Only a unique saved workspace with
  // its pin can be selected without guessing which user's layout to change.
  placementWorkspace(g: import("./conduit-state.ts").Group) {
    const matches = this.db.prepare("SELECT id, body FROM layouts").all().filter(row => {
      const value = layout.parse(JSON.parse(String(row.body)));
      return value.tabs.some(t => t.id === g.tab && t.projectId === g.project &&
        t.nodes.some(n => n.id === g.pane));
    });
    if (matches.length > 1) throw new InvalidLayout("Conduit is open in multiple workspaces; worker placement is ambiguous");
    if (!matches.length) return undefined;
    const value = layout.parse(JSON.parse(String(matches[0].body)));
    if (value.tabs.length >= 24) throw new InvalidLayout("Workspace has reached the 24 tab limit");
    return String(matches[0].id);
  }

  // The worker intent is committed in Durable first. A separate SQLite marker
  // makes projection crash-recoverable without reopening tabs the user closed.
  placeWorker(g: import("./conduit-state.ts").Group, worker: import("./conduit-state.ts").Group["workers"][number]) {
    const p = worker.placement;
    if (!p) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT 1 FROM conduit_placements WHERE conversation_id=?").get(worker.id)) {
        const row = this.db.prepare("SELECT body FROM layouts WHERE id=?").get(p.workspace);
        if (!row) throw new InvalidLayout("Worker workspace no longer exists");
        const value = this.restore(layout.parse(JSON.parse(String(row.body))));
        if (!value.tabs.some(t => t.id === g.tab && t.projectId === g.project && t.nodes.some(n => n.id === g.pane)))
          throw new InvalidLayout("Conduit is no longer open in the worker workspace");
        if (value.tabs.length >= 24) throw new InvalidLayout("Workspace has reached the 24 tab limit");
        const names = new Set(value.tabs.filter(t => t.projectId === g.project).map(t => (t.name ?? "Main").toLowerCase()));
        let n = 1;
        while (names.has(`worker ${n}`)) n++;
        value.tabs.push({ id: p.tab, projectId: g.project, name: `Worker ${n}`, root: p.pane,
          nodes: [{ id: p.pane, conversationId: worker.id }] });
        value.revision++;
        layout.parse(value);
        this.db.prepare("UPDATE layouts SET revision=?, body=? WHERE id=?").run(value.revision, JSON.stringify(value), p.workspace);
        this.db.prepare("INSERT INTO conduit_placements VALUES (?)").run(worker.id);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  get(id: string): Layout {
    const row = this.db.prepare("SELECT body FROM layouts WHERE id=?").get(id);
    return row ? this.restore(layout.parse(JSON.parse(String(row.body)))) : { revision: 0, tabs: [] };
  }

  onClosing?: (id: string, before: Layout, next: Layout, choice: Layout["scheduleClose"]) => void;

  async save(id: string, current: Layout, verify: (id: string) => Promise<unknown>): Promise<Layout> {
    const previous = this.get(id);
    if (previous.revision !== current.revision) throw new LayoutConflict("Workspace changed. Reload layout before editing.");
    // Preserve legacy duplicate names, but never allow a save to introduce another.
    const counts = (value: Layout) => {
      const result = new Map<string, number>();
      for (const tab of value.tabs) {
        if (!tab.projectId) continue;
        const key = tab.projectId + "\0" + (tab.name ?? "Main").trim().toLowerCase();
        result.set(key, (result.get(key) ?? 0) + 1);
      }
      return result;
    };
    const before = counts(previous);
    for (const [key, count] of counts(current)) {
      if (count > 1 && count > (before.get(key) ?? 0)) throw new InvalidLayout("Tab names must be unique within a project");
    }
    const active = current.tabs.find((tab) => tab.id === current.activeTab);
    if (active?.projectId && active.projectId !== current.activeProject) throw new InvalidLayout("Active tab belongs to another project");
    const projects = new Set(current.tabs.map((tab) => tab.projectId));
    projects.add(current.activeProject);
    for (const id of current.closedProjects ?? []) projects.add(id);
    if (current.activeProject && current.closedProjects?.includes(current.activeProject)) throw new InvalidLayout("Active project is closed");
    for (const id of projects) {
      if (id && !this.projectExists(id)) throw new InvalidLayout("Unknown project");
    }
    for (const id of conversationIDs(current)) await verify(id);
    this.checkPins(previous, current);
    const { scheduleClose, ...saved } = current;
    const next = { ...saved, revision: current.revision + 1 };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.onClosing?.(id, previous, next, scheduleClose);
      const result = this.db.prepare(`
        INSERT INTO layouts (id, revision, body)
        SELECT ?, ?, ? WHERE ? = 0 OR EXISTS(SELECT 1 FROM layouts WHERE id = ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, body=excluded.body WHERE layouts.revision=?
      `).run(id, next.revision, JSON.stringify(next), current.revision, id, current.revision);
      if (!result.changes) throw new LayoutConflict("Workspace changed. Reload layout before editing.");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
    return next;
  }
}
