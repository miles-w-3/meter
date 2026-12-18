import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDocFamily, LiveDoc, type Conversation, type Harness, type Storage } from "@earendil-works/pi-durable";

// The dispatch key outlives a particular Conduit conversation. Record the
// actual recipient and submission in the very commit that admits the input.
const receipts = defineDocFamily({
  kind: "meter.schedule.dispatch", scope: "session", family: true, version: 1,
  initial: (_key: string) => ({ conversation: "", submission: "" }), checkpointWhen: () => true,
});

export function receipt(harness: Harness, key: string) {
  return harness.snapshot(receipts, key, context);
}
export function submitScheduled(c: Conversation, key: string, name: string, text: string, due: number, creator: string) {
  return c.commit(async tx => {
    const row = await tx.doc(receipts, key, key);
    if (!row.submission) {
      const submission = await c.submit(tx, {
        type: "input", requestId: "schedule/" + key, whenBusy: "followUp",
        entry: { kind: "meter.schedule", data: { key, name, due, creator } },
        content: "[Scheduled · " + name + " · " + new Date(due).toISOString() + " · " + creator + "]\n" + text,
      });
      row.conversation = String(c.id);
      row.submission = String(submission);
    }
    return { conversation: row.conversation, submission: row.submission };
  }, context);
}

export async function scheduledRun(harness: Harness, storage: Storage, c: Conversation) {
  const live = await harness.snapshot(LiveDoc, c.id, context);
  for (const input of live?.run?.inputs ?? []) {
    const record = await storage.submission(input, context);
    if (record?.requestId?.startsWith("schedule/")) return true;
  }
  return false;
}
