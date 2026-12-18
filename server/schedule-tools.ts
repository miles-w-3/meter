import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import { scheduleSpec, type scheduleRequest, type scheduleView } from "../contracts/schemas.ts";

type Request = z.infer<typeof scheduleRequest>;
type View = z.infer<typeof scheduleView>;
const id = z.string().min(1).max(160);
const change = { id, revision: z.int().positive() };
const create = { spec: scheduleSpec, target: id.optional().describe("Current conversation ID. Omit for yourself. Active Conduit may choose a project worker.") };
const ops = {
  create: ["Schedule a reminder (no model) or prompt. start is local YYYY-MM-DDTHH:mm, zone an IANA name. Use interval with minutes, or once/daily/weekly/monthly. Resolve ambiguous times with the user. Return the receipt.", create],
  list: ["Inspect available schedules and recent history. Supply id for detail. offset pages through history.", { id: id.optional(), offset: z.int().nonnegative().optional() }],
  update: ["Replace schedule settings. Target and creator stay fixed.", { ...change, spec: scheduleSpec }],
  pause: ["Pause future occurrences.", change],
  resume: ["Resume without backfill. Explicit confirmation required for an overdue one-time task.", { ...change, confirm: z.boolean().optional() }],
  run: ["Run now. Consumes a one-time task. Recurring cadence is preserved.", change],
  delete: ["Cancel future occurrences. Accepted work continues.", change],
} as const;

export function scheduleTools(invoke: (r: Request, caller: string, key: string, signal?: AbortSignal) => Promise<View>) {
  const tools = Object.entries(ops).map(([action, [description, fields]]) => {
    const schema = z.strictObject(fields);
    const parameters = z.toJSONSchema(schema);
    delete parameters.$schema;
    return defineTool({
      name: "schedule_" + action, description, parameters, replay: "safe",
      async execute(args, api, ctx) {
        try {
          const input = { ...schema.parse(args), action } as Request;
          const result = await invoke(input, String(api.conversationId), String(api.taskId), ctx.abortSignal);
          const { message, items, history, more, paused } = result;
          const data = action === "list" ? { items, history, more, paused } : { receipt: message, item: items[0] };
          return { output: [{ type: "text" as const, text: JSON.stringify(data) }] };
        } catch (e) {
          return { isError: true, output: [{ type: "text" as const, text: String(e).slice(0,500) }] };
        }
      },
    });
  });
  return defineExtension({ name: "meter-schedules", tools });
}
