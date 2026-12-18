import { request } from "node:http";
import { z } from "zod";
import { catalog, conversation, projectRecord, projectRenameInput, conduitRequest, conduitRequestReceipt, conduitRequestResult, scheduleOutcomePage, submitInput, receipt, problem } from "../contracts/schemas.ts";

export class MeterApiError extends Error {
  readonly code: string;
  constructor(status: number, code: string) { super(`Meter request rejected (${status}): ${code}`);this.code=code; }
}
export class MeterCursorExpired extends Error {}

const uuid = z.uuid();
const conversationId = z.string().regex(/^[1-9][0-9]*$/);
const outcomePage = scheduleOutcomePage.required({ events: true, more: true });

// Protected local Meter API only. No direct database or Durable access.
export class MeterClient {
  private readonly socketPath: string;
  constructor(socketPath: string) {
    if (!socketPath.startsWith("/")) throw new Error("Meter socket path must be absolute");
    this.socketPath = socketPath;
  }
  private async call(path: string, method: "GET" | "POST" | "PUT", body?: unknown): Promise<unknown> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({ socketPath: this.socketPath, path, method, headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } }, res => {
        const chunks: Buffer[] = []; let bytes = 0;
        res.on("data", (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) req.destroy(new Error("Meter response too large")); else chunks.push(chunk); });
        res.on("end", () => {
          const raw=Buffer.concat(chunks).toString("utf8");
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            let code="unknown";
            try { const parsed=problem.safeParse(JSON.parse(raw));if (parsed.success && /^[a-z0-9_]{1,80}$/.test(parsed.data.code)) code=parsed.data.code; } catch { /* Do not log server bodies. */ }
            return reject(new MeterApiError(res.statusCode ?? 0,code));
          }
          try { resolve(JSON.parse(raw)); } catch { reject(new Error("Invalid Meter response")); }
        });
        res.on("error", () => reject(new Error("Meter response failed")));
      });
      req.on("error", () => reject(new Error("Meter request failed or outcome unknown")));
      req.setTimeout(10000, () => req.destroy());
      req.end(payload);
    });
  }
  async catalogConduits() {
    const value=catalog.parse(await this.call('/v1/catalog','GET'));
    return value.projects.flatMap(row => row.conduit && uuid.safeParse(row.id).success && conversationId.safeParse(row.conduit.active).success
      ? [{project:row.id,conduit:row.conduit.id}] : []);
  }
  async describeConduit(project: string, expectedConduit: string) {
    uuid.parse(project);uuid.parse(expectedConduit);
    const row=projectRecord.parse(await this.call(`/v1/conduits/${project}`, "GET"));
    if (row.id !== project || row.conduit?.id !== expectedConduit || !conversationId.safeParse(row.conduit.active).success) throw new Error("Conduit is unavailable or changed");
    if (!row.name.trim()) throw new Error("Conduit name unavailable");
    return { active: row.conduit.active, name: row.name };
  }
  async resolveConduit(project: string, expectedConduit: string) { return (await this.describeConduit(project,expectedConduit)).active; }
  async previewConduit(project: string, expectedConduit: string) {
    const info=await this.describeConduit(project,expectedConduit);
    const value=conversation.parse(await this.call(`/v1/conversations/${info.active}`, "GET"));
    if (value.id !== info.active || !value.selection) throw new Error("Conduit selection unavailable");
    return { name:info.name, active:info.active, model:value.selection.model, thinkingLevel:value.selection.thinkingLevel, capabilities:"Ordinary Meter Conduit capabilities and approvals, including coding, shell, files, delegation and schedules where permitted." };
  }
  private projectPath(project: string) { uuid.parse(project);return `/v1/conduits/${project}`; }
  async renameProject(project: string, name: string) {
    uuid.parse(project);const input=projectRenameInput.parse({name});
    const result=projectRecord.parse(await this.call(`/v1/projects/${project}`,"PUT",input));
    if (result.id!==project || result.name!==input.name) throw new Error("invalid rename result");
  }
  async submitRequest(project: string, requestId: string, content: string) {
    const input=conduitRequest.parse({requestId,content});
    return conduitRequestReceipt.parse(await this.call(this.projectPath(project)+"/requests","POST",input));
  }
  async requestResult(project: string, requestId: string) {
    conduitRequest.shape.requestId.parse(requestId);
    return conduitRequestResult.parse(await this.call(this.projectPath(project)+"/requests?requestId="+encodeURIComponent(requestId),"GET"));
  }
  async outcomeHead(project: string) { return scheduleOutcomePage.parse(await this.call(this.projectPath(project)+"/schedule-outcomes?head=1","GET")).cursor; }
  async outcomes(project: string, after: number) {
    z.int().nonnegative().parse(after);
    try { return outcomePage.parse(await this.call(this.projectPath(project)+"/schedule-outcomes?after="+after,"GET")); }
    catch(error) { if (error instanceof MeterApiError && error.code==='schedule_cursor_expired') throw new MeterCursorExpired('Schedule outcomes expired; review missed events before resetting the cursor');throw error; }
  }
  async submit(id: string, requestId: string, content: string) {
    conversationId.parse(id);const input=submitInput.parse({requestId,mode:"followup",content});
    return receipt.parse(await this.call(`/v1/conversations/${id}/messages`,"POST",input)).submissionId;
  }
}
