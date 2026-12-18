import { MeterClient, MeterCursorExpired } from "./meter-client.ts";
import { TelegramState } from "./state.ts";

// Runs in the relay process. Bindings are explicitly created locally; no topic
// discovered from incoming traffic is ever auto-bound.
export class Bridge {
  private readonly state: TelegramState;
  private readonly meter: MeterClient;
  private readonly bot: string;
  constructor(state: TelegramState, meter: MeterClient, bot: string) { this.state=state; this.meter=meter; this.bot=bot; }
  async connect(chat: string, thread: string, project: string, conduit: string) {
    this.state.assertOwnerChat(this.bot,chat);
    this.state.assertNoUnresolvedProvision(this.bot,conduit);
    if (!/^[1-9][0-9]*$/.test(thread) || !Number.isSafeInteger(Number(thread))) throw new Error("Invalid topic ID");
    await this.meter.resolveConduit(project,conduit);
    const head = await this.meter.outcomeHead(project);
    const id = this.state.bind(this.bot,chat,thread,conduit);
    try { this.state.linkProject(id,project,head); }
    catch (error) { this.state.revoke(id); throw error; }
    return id;
  }
  async dispatchOnce() {
    let failures=0;
    const blocked=new Set<number>();
    for (const item of this.state.work(this.bot)) {
      if (blocked.has(item.binding)) continue;
      try {
      await this.meter.resolveConduit(item.project,item.conduit);
      // The local owner may revoke while the daemon request above is pending.
      if (!this.state.isActive(item.binding,item.revision)) continue;
      const key = `client/${this.bot}/${item.update_id}`;
      if (item.state === "new") {
        await this.meter.submitRequest(item.project,key,item.text);
        this.state.markAccepted(item.bot,item.update_id);
      }
      const result = await this.meter.requestResult(item.project,key);
      if (result.status === "done") this.state.complete(item.bot,item.update_id,item.binding,item.revision,result.answer || "[No final text returned]");
      else if (result.status !== "queued" && result.status !== "placed") this.state.complete(item.bot,item.update_id,item.binding,item.revision,`Request interrupted or failed: ${result.reason || result.status}. Send a new message to retry.`);
      } catch { failures++;blocked.add(item.binding); }
    }
    if (failures) throw new Error("One or more Conduit dispatches failed");
  }
  async schedulesOnce() {
    let failures=0,expired=false;
    for (const binding of this.state.bindings(this.bot)) {
      try {
      await this.meter.resolveConduit(binding.project,binding.conduit);
      const page = await this.meter.outcomes(binding.project,binding.cursor);
      for (const event of page.events) {
        let text: string | undefined;
        if (event.status === "recorded") text = event.text;
        else if (event.status === "completed") text = event.answer || "[Scheduled prompt returned no final text]";
        else if (event.status === "failed" || event.status === "suspended" || event.status === "missed") text = `Scheduled task ${event.name}: ${event.status}${event.detail ? " — " + event.detail : ""}`;
        this.state.recordOutcome(binding.id,binding.revision,event.cursor,`schedule/${event.id}`,text);
      }
      } catch (error) { failures++;if (error instanceof MeterCursorExpired) expired=true; }
    }
    if (expired) throw new MeterCursorExpired("Schedule outcomes expired; review missed events before resetting the cursor");
    if (failures) throw new Error("One or more Conduit schedule reads failed");
  }
}
