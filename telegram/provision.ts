import { MeterClient } from "./meter-client.ts";
import { TelegramState } from "./state.ts";
import type { TelegramTransport } from "./relay.ts";

export class ProvisionNeedsReview extends Error {
  readonly id: string;
  constructor(id: string) { super(`Topic provisioning ${id} needs local review; do not retry creation blindly`); this.id=id; }
}

// One local opt-in creates at most one remote topic attempt. No topic listing or
// user-created topic auto-binding is used. The journal persists across crashes.
export async function resumeKnownProvision(state: TelegramState, meter: MeterClient, bot: string, id: string) {
  const p=state.provision(id);
  if (!p || p.bot!==bot || (p.state!=="created" && p.state!=="bound")) throw new ProvisionNeedsReview(id);
  try {
    await meter.resolveConduit(p.project,p.conduit);
    return state.finishProvision(id);
  } catch { throw new ProvisionNeedsReview(id); }
}

export class Provisioner {
  private readonly state: TelegramState;
  private readonly meter: MeterClient;
  private readonly telegram: TelegramTransport;
  private readonly bot: string;
  constructor(state: TelegramState, meter: MeterClient, telegram: TelegramTransport, bot: string) {
    this.state=state;this.meter=meter;this.telegram=telegram;this.bot=bot;
  }
  async create(chat: string, project: string, conduit: string, bindingGeneration?: number) {
    this.state.assertOwnerChat(this.bot,chat);
    const me=await this.telegram.getMe();
    if (!Number.isSafeInteger(me.id) || String(me.id)!==this.bot) throw new Error("Bot identity mismatch");
    if (me.has_topics_enabled !== true) throw new Error("Bot private topics are not enabled");
    if (!me.username) throw new Error("Bot username is required for topic links");
    this.state.setBotUsername(this.bot,me.username);
    const projectInfo=await this.meter.describeConduit(project,conduit,null);
    const name=projectInfo.name.trim();
    if (!name || Array.from(name).length>128) throw new Error("Conduit name is not a valid topic label");
    const cursor=await this.meter.outcomeHead(project);
    const id=this.state.beginProvision(this.bot,chat,project,conduit,name,cursor,bindingGeneration,projectInfo.replyHead);
    let thread: number;
    try {
      const topic=await this.telegram.createForumTopic(chat,name);
      thread=topic.message_thread_id;
      if (!Number.isSafeInteger(thread) || thread<=0) throw new Error("Invalid topic response");
    } catch {
      try { this.state.provisionUncertain(id); } catch { /* The intent still blocks retries if the journal is unavailable. */ }
      throw new ProvisionNeedsReview(id);
    }
    // A cancellation can race the HTTP request; keep the returned topic ID for
    // local repair, but a cancelled attempt must never become a binding.
    try { this.state.provisionCreated(id,thread); }
    catch { throw new ProvisionNeedsReview(id); }
    return this.resume(id);
  }
  async resume(id: string) {
    return resumeKnownProvision(this.state,this.meter,this.bot,id);
  }
}
