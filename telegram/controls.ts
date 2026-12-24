import { MeterClient } from "./meter-client.ts";
import { TelegramRateLimit, type TelegramTransport } from "./relay.ts";
import { TelegramState } from "./state.ts";

// Root discovery uses Meter's catalog, not a relay-maintained permission list.
export class Controls {
  private readonly state: TelegramState;
  private readonly meter: MeterClient;
  private readonly telegram: TelegramTransport;
  private readonly bot: string;
  constructor(state: TelegramState, meter: MeterClient, telegram: TelegramTransport, bot: string) {
    this.state=state; this.meter=meter; this.telegram=telegram; this.bot=bot;
  }
  async runOnce() {
    for (const control of this.state.controls(this.bot)) {
      let text: string;
      let listing: Array<{id:number;revision:number;line:string}> | undefined;
      let options: Array<{label:string;token:string}> | undefined;
      if (control.command === "connect") {
        options=[];
        const lines:string[]=[];
        for (const a of await this.meter.catalogConduits()) {
          if (options.length>=40) break;
          try {
            const preview=await this.meter.previewConduit(a.project,a.conduit);
            const token=this.state.issueConnectButton(this.bot,control.chat,a.project,a.conduit,control.thread);
            if (!token) continue;
            const name=preview.name.replace(/[\r\n\u0000-\u001f]/g," ").slice(0,60);
            options.push({label:name,token});
            lines.push(`${name} — ${JSON.stringify(preview.model)}; thinking ${String(preview.thinkingLevel)}`);
          } catch { /* Do not reveal or offer unavailable projects. */ }
        }
        text=options.length ? Array.from("Select a Meter Conduit to connect. It retains ordinary Meter capabilities and approvals.\n"+lines.join("\n")).slice(0,3500).join("") : "No unconnected Conduits available.";
      } else if (control.command === "list") {
        listing = [];
        const username = this.state.botUsername(this.bot);
        for (const b of this.state.bindings(this.bot)) {
          try {
            const item = await this.meter.describeConduit(b.project,b.conduit);
            const target = username && /^[1-9][0-9]*$/.test(b.thread) ? `https://t.me/${username}/${b.thread}` : `topic ${b.thread}`;
            if (this.state.isActive(b.id,b.revision)) listing.push({id:b.id,revision:b.revision,line:`${item.name.replace(/[\r\n\u0000-\u001f]/g," ")} — ${target}`});
          } catch { /* Missing or retired supervisors are not listed. */ }
        }
        text = "";
      } else {
        text = `Meter commands
/new NAME — create a Conduit and topic
/connect — link an existing Conduit
/list — show connected topics

In a connected topic, send text to start work.
/status — model, context and current work
/codex — Codex allowance and reset times
/model — choose a model and thinking level
/thinking — adjust the current model’s thinking level
/context — estimated context usage
/workers · /queue — list workers or queued work
/stop — stop the current run
/send — file export instructions

/rename — rename after confirmation
/replace — replace an idle supervisor after confirmation
/disconnect — unlink the topic
/remove — delete the topic after confirmation, keeping Meter data
/help — show these commands. Voice transcription is disabled.`;
      }
      if (listing) {
        const lines = listing.filter(b => this.state.isActive(b.id,b.revision)).map(b => b.line);
        text = lines.length ? Array.from("Connected Conduits:\n" + lines.join("\n")).slice(0,3500).join("") : "No connected active Conduits.";
      }
      if (!this.state.claimControl(this.bot,control.update_id)) continue;
      try {
        if (options?.length) await this.telegram.sendRootOptions(control.chat,text,options,control.thread ?? undefined);
        else if (control.thread) await this.telegram.sendMessage(control.chat,control.thread,text);
        else await this.telegram.sendRoot(control.chat,text);
        this.state.finishControl(this.bot,control.update_id,"sent");
      } catch (error) {
        if (error instanceof TelegramRateLimit) this.state.retryControl(this.bot,control.update_id,error.retryAfter);
        else this.state.finishControl(this.bot,control.update_id,"uncertain");
      }
    }
  }
}
