import { randomInt } from 'node:crypto';
import { TelegramRateLimit } from './relay.ts';
import type { TelegramState } from './state.ts';

type Preview = 'queued' | 'thinking' | {run:string;attempt:number;text:string};
interface Transport {
  sendMessageDraft(chat:string,thread:string,id:number,text:string):Promise<void>;
  sendThinkingDraft?(chat:string,thread:string,id:number):Promise<void>;
}
interface Entry {
  key:string; id:number; generation?:string; next:number; refresh:number; sent?:string;
}

// Drafts expire after 30s. Refresh from fresh receipts only, never from a
// detached timer that could race a final answer or a revoked binding.
export class Drafts {
  private readonly entries = new Map<number,Entry>();
  private nextBot = 0;
  private readonly state:TelegramState;
  private readonly bot:string;
  private readonly transport:Transport;
  private readonly now:()=>number;
  constructor(state: TelegramState, bot:string, transport:Transport, now:()=>number = Date.now) {
    this.state=state;this.bot=bot;this.transport=transport;this.now=now;
  }
  retain(bindings:Set<number>) {
    for (const id of this.entries.keys()) if (!bindings.has(id)) this.entries.delete(id);
  }
  async show(binding:number, revision:number, request:string, preview:Preview) {
    const now=this.now(), key=JSON.stringify([revision,request]);
    const generation=typeof preview==='object' ? JSON.stringify([preview.run,preview.attempt]) : undefined;
    let entry=this.entries.get(binding);
    if (!entry || entry.key!==key || (generation && entry.generation && generation!==entry.generation)) {
      // Skip transient states on quick replies. Actual text is ready immediately.
      entry={key,id:randomInt(1,0x80000000),next:now+(generation ? 0 : 600),refresh:0};
      this.entries.set(binding,entry);
    }
    if (generation && !entry.generation) {
      entry.generation=generation;
      if (!entry.sent) entry.next=now;
    }
    const text=typeof preview==='object' ? preview.text.slice(0,4096).toWellFormed() : preview==='queued' ? 'Queued…' : 'Thinking…';
    const signature=(generation ? 'text:' : 'state:')+text;
    if (!text.trim() || (entry.sent===signature && now<entry.refresh) || now<entry.next || now<this.nextBot || !this.state.botRateReady(this.bot)) return;
    const route=this.state.runtimeRoute(binding,revision);
    if (!route) return;
    entry.next=now+2000;this.nextBot=now+1000;
    try {
      if (preview==='thinking' && this.transport.sendThinkingDraft)
        await this.transport.sendThinkingDraft(route.chat,route.thread,entry.id);
      else await this.transport.sendMessageDraft(route.chat,route.thread,entry.id,text);
      entry.sent=signature;entry.refresh=now+18000;
    } catch (error) {
      if (error instanceof TelegramRateLimit) this.state.deferBot(this.bot,error.retryAfter);
    }
  }
}
