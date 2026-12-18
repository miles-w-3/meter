import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDocFamily, type Conversation, type Harness, type Storage, type SubmissionId } from "@earendil-works/pi-durable";
import { register } from "./conduit-state.ts";
import { NavigationBusy } from "./durable.ts";
import { admitWithReceipt } from "./admission.ts";

const requests = defineDocFamily({
  kind: "meter.conduit.request", scope: "session", family: true, version: 1,
  initial: (_key: string) => ({ fingerprint: "", conversation: "", submission: "" }), checkpointWhen: () => true,
});
const keyFor = (conduit: string, request: string) => createHash("sha256").update(JSON.stringify([conduit,request])).digest("hex");

// The session-wide receipt and admission are committed together. A retry can
// resolve a different current supervisor without submitting to it again.
export function submitConduitRequest(c: Conversation, conduit: string, request: string, content: string, validate: () => Promise<void>) {
  const key = keyFor(conduit,request);
  const fingerprint = createHash("sha256").update(content).digest("hex");
  return c.commit(async tx => {
    const row = await tx.doc(requests,key,key);
    return admitWithReceipt(fingerprint,row.fingerprint,row.submission ? {conversation:row.conversation,submission:row.submission} : undefined,async()=>{
      const g = (await tx.doc(register)).groups.find(g => g.id === conduit);
      if (!g || g.lineage.at(-1)?.conversation !== String(c.id)) throw new NavigationBusy("Supervisor changed");
      await validate();
      const submission = await c.submit(tx, { type:"input", requestId:`conduit-request/${key}`, content, whenBusy:"followUp" });
      return {conversation:String(c.id),submission:String(submission)};
    },value=>{row.fingerprint=fingerprint;row.conversation=value.conversation;row.submission=value.submission;},"Request ID already used with different content");
  },context);
}

export async function conduitRequestResult(harness: Harness, storage: Storage, conduit: string, request: string) {
  const row = await harness.snapshot(requests,keyFor(conduit,request),context);
  if (!row?.submission) return undefined;
  const submission = await storage.submission(Number(row.submission) as SubmissionId,context);
  if (!submission || String(submission.conversationId) !== row.conversation) throw new Error("Conduit request receipt is inconsistent");
  let answer: string | undefined;
  if (submission.status === "done" && submission.answer) {
    const entry = await storage.entry(submission.answer,context);
    if (!entry) throw new Error("Conduit request answer is unavailable");
    answer = (entry.entry.model ?? []).flatMap(m => m.role !== "assistant" ? [] : typeof m.content === "string" ? [m.content] : m.content.flatMap(b => b.type === "text" ? [b.text] : [])).join("\n");
  }
  return { conversation: row.conversation, submission: row.submission, status: submission.status, reason: submission.reason ?? "", ...(answer === undefined ? {} : { answer }) };
}
