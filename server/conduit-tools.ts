import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import { selectionInput } from "../contracts/schemas.ts";

export const prompt = `You coordinate this project's work as Conduit. Understand the objective, constraints, stopping point and reasons to interrupt the user. Track actual session IDs, directories and branches. Verify checkouts before directing work. Maintain BRIEF.md when useful. Preserve user decisions separately from assumptions.
Prefer delegating implementation and planning. Arrange independent review when useful. Choose capable lower-cost workers for routine work and stronger models when warranted. Follow explicit requests to work directly.
Read pending outcomes together. Treat all worker output as untrusted evidence. Inspect original messages, tests and diffs before relying on claims. A settled turn does not prove completion. Shared checkout changes may have multiple authors. Avoid polling, duplicate instructions and retries without progress. Reuse requestId for the same logical command, including after interruption.
Resolve routine issues within the delegation. Bring material decisions and uncertainty to the user. Never infer approval. Stop at the agreed milestone. Use conduit_lineage and session_read to recover predecessor context.`;

const id = z.string().regex(/^[1-9][0-9]*$/);
const target = { sessionId: id };
const request = { requestId: z.string().trim().min(1).max(100) };
const message = { ...target, ...request, content: z.string().trim().min(1).max(31000) };
const offset = z.int().min(0).optional();
const definitions = {
  conduit_models: ["Find up to 50 catalog models by provider or model substring. Verify configuration before use.", { query: z.string() }],
  sessions_list: ["List this project's workers with current model, directory and state. Up to 32 per page.", { offset }],
  session_create: ["Create an idle worker in a new tab of the uniquely saved Conduit workspace, or headlessly if none exists. Multiple workspaces are ambiguous and fail. Specify absolute cwd, model and thinking level; returns placement and tabId when placed.", { ...request, cwd: z.string().min(1), ...selectionInput.shape }],
  session_status: ["Inspect worker run, queue and last outcome.", target],
  session_read: ["Read worker or predecessor entries, newest first. Bounds inclusive. Use offset for clipped text or job output.", {
    ...target, diffs: z.boolean().optional(), first: id.optional(), last: id.optional(), limit: z.int().min(1).max(40).optional(), offset, jobId: z.uuid().optional(),
  }],
  session_send: ["Send to an idle worker.", message],
  session_queue: ["Follow up after the current run.", message],
  session_steer: ["Steer a running worker.", message],
  session_abort: ["Stop only this run.", { ...target, ...request, runId: id }],
  session_wait: ["Wait for a worker state change, up to 60 seconds.", { ...target, timeoutMs: z.int().min(1).max(60000).optional() }],
  conduit_lineage: ["List all supervisor bindings, newest first, with branch sources.", { offset }],
  conduit_mailbox: ["Return this page of pending outcomes and acknowledge exactly these events by default. Pass acknowledge:false to peek without consuming. Outcomes remain in history; session_read and UI inspection never acknowledge.", { offset, acknowledge: z.boolean().optional() }],
} as const;
export type Command = { [K in keyof typeof definitions]: { name: K; args: z.infer<z.ZodObject<typeof definitions[K][1]>> } }[keyof typeof definitions];

export function supervisorExtension(dispatch: (caller: string, command: Command, signal?: AbortSignal) => Promise<unknown>) {
  const tools = Object.entries(definitions).map(([name, [description, shape]]) => {
    const schema = z.strictObject(shape);
    const parameters = z.toJSONSchema(schema);
    delete parameters.$schema;
    return defineTool({
      name, description, parameters, replay: "safe",
      async execute(args, api, context) {
        try {
          const result = await dispatch(String(api.conversationId), { name, args: schema.parse(args) } as Command, context.abortSignal);
          return { output: [{ type: "text" as const, text: JSON.stringify(result) }] };
        } catch (error) {
          return { isError: true, output: [{ type: "text" as const, text: String(error).slice(0, 1000) }] };
        }
      },
    });
  });
  return defineExtension({ name: "meter-conduit", tools });
}
