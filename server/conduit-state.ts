import { AgentDoc, defineDoc, InboxDoc, LiveDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { NavigationBusy } from "./durable.ts";

type Binding = {
  conversation: string; activated: number; reason: string; retired?: number;
  parent?: string; at?: string; request?: string;
};
export type Group = {
  id: string; project: string; tab: string; pane: string;
  lineage: Binding[]; workers: { id: string; request?: string; fingerprint?: string; placement?: { workspace: string; tab: string; pane: string } }[];
  provisional: string[];
};

// This register lives in Pi's transaction domain. SQLite layout and membership
// projections can always be rebuilt after a crash between the two stores.
export const register = defineDoc({
  kind: "meter.conduits", scope: "session", version: 1,
  initial: () => ({ groups: [] as Group[] }), checkpointWhen: () => true,
});

export async function activate(tx: Tx, project: string, old: string, id: ConversationId, source?: {
  parent: string; at: string; request: string;
}) {
  const group = (await tx.doc(register)).groups.find(g => g.project === project)!;
  const previous = group.lineage.at(-1)!;
  if (previous.conversation !== old) throw new NavigationBusy("Supervisor changed");
  const prior = Number(old) as ConversationId;
  if ((await tx.doc(LiveDoc, prior)).run || (await tx.doc(InboxDoc, prior)).items.length)
    throw new NavigationBusy("Wait for the supervisor to finish");
  const agent = await tx.doc(AgentDoc, prior);
  const next = await tx.doc(AgentDoc, id);
  if (source) {
    next.extensions = { add: ["meter-conduit"] };
    if (agent.instructions) next.instructions = agent.instructions;
    if (agent.cwd) next.cwd = agent.cwd;
    group.provisional = group.provisional.filter(value => value !== String(id));
  }
  delete agent.extensions;
  delete agent.instructions;
  previous.retired = Date.now();
  group.lineage.push({ conversation: String(id), activated: previous.retired, reason: source ? "jump" : "replace", ...source });
}
