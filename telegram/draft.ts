import { randomInt } from 'node:crypto';
import { TelegramRateLimit } from './relay.ts';
import type { TelegramState } from './state.ts';

// Ephemeral, deliberately independent of the durable outbox. Never retry a
// failed draft immediately, and never let its failure affect request delivery.
export class Drafts {
  private readonly entries = new Map<number,{key:string;id:number;text:string;next:number}>();
  private nextBot = 0;
  private readonly state:TelegramState;
  private readonly bot:string;
  private readonly transport:{sendMessageDraft(chat:string,thread:string,id:number,text:string):Promise<void>};
  private readonly now:()=>number;
  constructor(state: TelegramState, bot:string,
    transport:{sendMessageDraft(chat:string,thread:string,id:number,text:string):Promise<void>},
    now:()=>number = Date.now) { this.state=state;this.bot=bot;this.transport=transport;this.now=now; }

  retain(bindings:Set<number>) {
    for (const id of this.entries.keys()) if (!bindings.has(id)) this.entries.delete(id);
  }
  async show(binding:number, revision:number, request:string, progress:{run:string;attempt:number;text:string}) {
    const now=this.now(), key=JSON.stringify([revision,request,progress.run,progress.attempt]);
    let entry=this.entries.get(binding);
    if (!entry || entry.key!==key) {
      entry={key,id:randomInt(1,0x80000000),text:'',next:0};
      this.entries.set(binding,entry);
    }
    const text=progress.text.slice(0,4096).toWellFormed();
    if (!text.trim() || text===entry.text || now<entry.next || now<this.nextBot || !this.state.botRateReady(this.bot)) return;
    const route=this.state.runtimeRoute(binding,revision);
    if (!route) return;
    // Charge before the await, including on failure.
    entry.next=now+2000;this.nextBot=now+1000;
    try {
      await this.transport.sendMessageDraft(route.chat,route.thread,entry.id,text);
      entry.text=text;
    } catch (error) {
      if (error instanceof TelegramRateLimit) this.state.deferBot(this.bot,error.retryAfter);
    }
  }
}
