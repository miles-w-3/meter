import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc, type Cursor, type Harness } from "@earendil-works/pi-durable";

export const claudeProviderId = "pi-claude-cli";

export async function claudeSessionsBusy(harness: Harness, stats: {
  activeTurns: number; parkedWaitingForTools: number;
}) {
  if (stats.activeTurns || stats.parkedWaitingForTools) return true;
  // Between provider calls Pi may still be executing tools. A failed run's
  // retained inbox has no active owner and cannot be disrupted by eviction.
  return harness.commit(async tx => {
    let cursor: Cursor | undefined;
    do {
      const page = await tx.scanConversations({ order: "descending" }, 80, cursor);
      for (const row of page.items) {
        if (!(await tx.doc(LiveDoc, row.id)).run) continue;
        if ((await tx.doc(AgentDoc, row.id)).model?.provider === claudeProviderId) return true;
      }
      cursor = page.next;
    } while (cursor);
    return false;
  }, context);
}
