import { request } from "node:http";
import { z } from "zod";
import { type ImageAttachment, catalog, conversation, projectRecord, conduitCreate, conduitRuntime, conduitStop, conduitInspect, conduitModelPicker, conduitModelChange, projectRenameInput, conduitRequest, conduitRequestReceipt, conduitRequestResult, scheduleOutcomePage, submitInput, receipt, problem } from "../contracts/schemas.ts";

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
  async createConduit(name: string) {
    const input=conduitCreate.parse({name,supervision:"automatic"});
    const result=projectRecord.parse(await this.call('/v1/conduits','POST',input));
    const project=uuid.parse(result.id), conduit=uuid.parse(result.conduit?.id);
    conversationId.parse(result.conduit?.active);
    return {project,conduit};
  }
  async modelPicker(project:string,conduit:string) {
    uuid.parse(project);uuid.parse(conduit);
    return conduitModelPicker.parse(await this.call(`/v1/conduits/${project}/model?conduit=${encodeURIComponent(conduit)}`,'GET'));
  }
  async changeConduitModel(project:string,input:unknown) {
    uuid.parse(project);const data=conduitModelChange.parse(input);
    const value=conversation.parse(await this.call(`/v1/conduits/${project}/model`,'PUT',data));
    if(value.id!==data.supervisor || value.selection?.model?.provider!==data.model.provider || value.selection?.model?.modelId!==data.model.modelId || value.selection.thinkingLevel!==data.thinkingLevel) throw new Error('Invalid model change result');
    return value;
  }
  async inspect(project:string,conduit:string,section:'context'|'workers'|'queue'|'codex',offset=0) {
    uuid.parse(project);uuid.parse(conduit);z.int().min(0).max(1000000).parse(offset);
    return conduitInspect.parse(await this.call(`/v1/conduits/${project}/inspect?conduit=${encodeURIComponent(conduit)}&section=${section}&offset=${offset}`,'GET'));
  }
  async replaceConduit(project:string,conduit:string,expected:string) {
    uuid.parse(project);uuid.parse(conduit);conversationId.parse(expected);
    const result=projectRecord.parse(await this.call('/v1/conduits', 'PUT', {projectId: project, action: 'replace', expected, expectedConduit: conduit}));
    if (result.id!==project || result.conduit?.id!==conduit || result.conduit.active===expected) throw new Error('Invalid replacement result');
    return result;
  }
  async runtime(project:string, conduit:string, details=false) {
    uuid.parse(project);uuid.parse(conduit);
    return conduitRuntime.parse(await this.call(`/v1/conduits/${project}/runtime?conduit=${encodeURIComponent(conduit)}${details?'&details=1':''}`,'GET'));
  }
  async stopRun(project:string, conduit:string, supervisor:string, target:string) {
    uuid.parse(project);
    const body=conduitStop.parse({conduit,supervisor,target});
    const result=z.object({stopped:z.literal(true)}).parse(await this.call(`/v1/conduits/${project}/runtime`,'POST',body));
    return result;
  }
  async catalogConduits() {
    const value=catalog.parse(await this.call('/v1/catalog','GET'));
    return value.projects.flatMap(row => row.conduit && uuid.safeParse(row.id).success && conversationId.safeParse(row.conduit.active).success
      ? [{project:row.id,conduit:row.conduit.id}] : []);
  }
  async describeConduit(project: string, expectedConduit: string, after?: number | null) {
    uuid.parse(project);uuid.parse(expectedConduit);
    const path = this.projectPath(project);
    const query = after === undefined ? '' : `?repliesAfter=${after ?? 'head'}`;
    const row = projectRecord.extend({
      replyHead: z.int().nonnegative().optional(),
      replies: z.array(z.object({cursor: z.int().positive(), text: z.string()})).optional(),
    }).parse(await this.call(path + query, "GET"));
    if (row.id !== project || row.conduit?.id !== expectedConduit || !conversationId.safeParse(row.conduit.active).success) throw new Error("Conduit is unavailable or changed");
    if (!row.name.trim()) throw new Error("Conduit name unavailable");
    return { active: row.conduit.active, name: row.name, replyHead: row.replyHead, replies: row.replies };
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
  async submitRequest(project: string, requestId: string, content: string, images?: ImageAttachment[]) {
    const parsed=conduitRequest.safeParse({requestId,content,...(images?.length ? {images} : {})});
    if (!parsed.success) throw new MeterApiError(400, 'invalid_request');
    const input=parsed.data;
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
