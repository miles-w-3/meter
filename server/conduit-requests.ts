import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc, defineDocFamily, type Conversation, type Harness, type Storage, type SubmissionId, type LiveState, type ConversationId } from "@earendil-works/pi-durable";
import { register } from "./conduit-state.ts";
import type { ImageAttachment } from "../contracts/schemas.ts";
import { assistantText, NavigationBusy, userContent } from "./durable.ts";
import { admitWithReceipt } from "./admission.ts";

const requests = defineDocFamily({
  kind: "meter.conduit.request", scope: "session", family: true, version: 1,
  initial: (_key: string) => ({ fingerprint: "", conversation: "", submission: "" }), checkpointWhen: () => true,
});
const keyFor = (conduit: string, request: string) => createHash("sha256").update(JSON.stringify([conduit,request])).digest("hex");

// The session-wide receipt and admission are committed together. A retry can
// resolve a different current supervisor without submitting to it again.
export function submitConduitRequest(c: Conversation, conduit: string, request: string, content: string, validate: (model?: {provider:string;modelId:string}) => Promise<void>, images?: ImageAttachment[]) {
  const key = keyFor(conduit,request);
  // Preserve legacy text-only fingerprints across upgrades. For image requests,
  // fingerprint the entire ordered payload so a retry cannot change media.
  const fingerprint = images?.length
    ? `images-v1:${createHash("sha256").update(JSON.stringify([content,images])).digest("hex")}`
    : createHash("sha256").update(content).digest("hex");
  return c.commit(async tx => {
    const row = await tx.doc(requests,key,key);
    return admitWithReceipt(fingerprint,row.fingerprint,row.submission ? {conversation:row.conversation,submission:row.submission} : undefined,async()=>{
      const g = (await tx.doc(register)).groups.find(g => g.id === conduit);
      if (!g || g.lineage.at(-1)?.conversation !== String(c.id)) throw new NavigationBusy("Supervisor changed");
      const agent=await tx.doc(AgentDoc,c.id);
      await validate(agent.model);
      const submission = await c.submit(tx, { type:"input", requestId:`conduit-request/${key}`, content: userContent(content, images), whenBusy:"followUp" });
      return {conversation:String(c.id),submission:String(submission)};
    },value=>{row.fingerprint=fingerprint;row.conversation=value.conversation;row.submission=value.submission;},"Request ID already used with different content");
  },context);
}

// A live generation is attributable only when this exact request is its sole
// placed input. Filter all typed reasoning, tool calls and tool output.
export function requestProgress(live:LiveState|undefined,submission:string) {
  if (!live?.run || live.run.inputs.length!==1 || String(live.run.inputs[0])!==submission || !live.generation?.message) return undefined;
  const text=live.generation.message.content.flatMap(block=>block.type==='text' ? [block.text] : []).join('');
  if (!text) return undefined;
  return {run:String(live.run.taskId),attempt:live.generation.attempt,text:text.slice(0,32000).toWellFormed()};
}

export async function conduitRequestResult(harness: Harness, storage: Storage, conduit: string, request: string) {
  const row = await harness.snapshot(requests,keyFor(conduit,request),context);
  if (!row?.submission) return undefined;
  const submission = await storage.submission(Number(row.submission) as SubmissionId,context);
  if (!submission || String(submission.conversationId) !== row.conversation) throw new Error("Conduit request receipt is inconsistent");
  let answer: string | undefined;
  let outputLimited=false;
  if (submission.status === "done" && submission.answer) {
    const entry = await storage.entry(submission.answer,context);
    if (!entry) throw new Error("Conduit request answer is unavailable");
    answer = assistantText(entry.entry);
    outputLimited=entry.entry.model?.findLast(message=>message.role==='assistant')?.stopReason==='length';
  }
  const progress=submission.status==='placed' ? requestProgress(await harness.snapshot(LiveDoc,Number(row.conversation) as ConversationId,context),row.submission) : undefined;
  return { conversation: row.conversation, submission: row.submission, status: submission.status, reason: submission.reason ?? "", ...(answer === undefined ? {} : { answer }), ...(outputLimited ? {outputLimited:true} : {}), ...(progress ? {progress} : {}) };
}
