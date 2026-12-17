import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Conversation, Cursor, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { z } from "zod";
import type * as wire from "../contracts/schemas.ts";
import type { Workspaces } from "./workspaces.ts";

export function createCatalog(harness: Harness, workspaces: Workspaces, provider: string, conversationFor: (id: string) => Promise<Conversation>, titlePending = (_id: string) => false) {
  const titles = new Map<string, string>();
  async function titleFor(conversation: Conversation, id: string, complete?: readonly EntryRecord[]) {
    if (titles.has(id)) return titles.get(id);
    const entries = complete ?? (await conversation.entries({ order: "ascending" }, 24, undefined, context)).items;
    const first = entries.filter((entry) => entry.kind === "pi.user")
      .flatMap((entry) => entry.model ?? []).find((message) => message.role === "user");
    if (!first) return;
    const plain = typeof first.content === "string" ? first.content : first.content
      .flatMap((block) => block.type === "text" ? [block.text] : []).join(" ");
    const line = (plain.split(/\r?\n/u).map((line) => line.trim())
      .find((line) => line && (provider !== "fixture" || !line.startsWith("fixture:"))) ?? "")
      .replace(/\s+/gu, " ");
    if (!line) return;
    const chars = [...line];
    const title = chars.length > 48 ? chars.slice(0, 47).join("").replace(/\s+\S*$/u, "") + "…" : line;
    titles.set(id, title);
    return title;
  }

  async function processConversationTitle(id: string): Promise<string | undefined> {
    const saved = workspaces.conversationTitle(id);
    if (saved !== undefined) return saved;
    const cached = titles.get(id);
    if (cached !== undefined) return cached;
    try {
      return await titleFor(await conversationFor(id), id);
    } catch {
      return undefined;
    }
  }

  async function metadata(conversation: Conversation): Promise<z.infer<typeof wire.conversation>> {
    const agent = await conversation.agent(context);
    const id = String(conversation.id);
    const cwd = agent.cwd ?? "";
    const tail = await conversation.entries({ order: "descending" }, 8, undefined, context);
    const lastActivity = tail.items.flatMap((entry) => [...(entry.model ?? [])].reverse())
      .find((message) => Number.isSafeInteger(message.timestamp) && message.timestamp >= 0)?.timestamp;
    const fallback = workspaces.conversationTitle(id) ?? await titleFor(conversation, id, tail.next ? undefined : [...tail.items].reverse());
    return {
      id, cwd, lastActivity,
      title: workspaces.conversationTitle(id) ?? fallback, titlePending: titlePending(id) || undefined,
      projectId: workspaces.projectFor(id, cwd),
      model: agent.model ? agent.model.provider + "/" + agent.model.modelId : "unconfigured",
      selection: { model: agent.model ?? null, thinkingLevel: agent.thinkingLevel },
    };
  }

  async function catalog() {
    const conversations: z.infer<typeof wire.catalog>["conversations"] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await harness.commit((tx) => tx.scanConversations({ order: "descending" }, 80, cursor), context);
      for (const row of page.items) {
        // History segments are presented through their tree, not as unrelated sessions.
        if (row.parent && !workspaces.groups.some(g => g.workers.some(w => w.id === String(row.id)) ||
          g.lineage.some(b => b.conversation === String(row.id)))) continue;
        const conversation = await harness.conversation(row.id, context);
        if (conversation) conversations.push(await metadata(conversation));
      }
      cursor = page.next;
    } while (cursor);
    return { projects: workspaces.projects(), conversations } satisfies z.infer<typeof wire.catalog>;
  }

  return { metadata, processConversationTitle, catalog };
}
