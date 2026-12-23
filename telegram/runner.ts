import { setTimeout as sleep } from "node:timers/promises";
import { TelegramRateLimit } from "./relay.ts";
import { MeterCursorExpired } from "./meter-client.ts";

// One sequential long-poll loop and one independent sequential processing
// loop. Both settle before their owner closes SQLite or releases its lock.
export class RelayRunner {
  private readonly poll: (signal: AbortSignal) => Promise<number>;
  private readonly stages: Array<() => Promise<unknown>>;
  private readonly report: (where: string) => void;
  private readonly interval: number;
  private readonly feedback?: (signal: AbortSignal) => Promise<unknown>;
  constructor(poll: (signal: AbortSignal) => Promise<number>, stages: Array<() => Promise<unknown>>, report: (where: string) => void, interval=500, feedback?: (signal: AbortSignal) => Promise<unknown>) {
    this.poll=poll;this.stages=stages;this.report=report;this.interval=interval;this.feedback=feedback;
  }
  async run(signal: AbortSignal) {
    const wait=async (ms:number) => { try { await sleep(ms,undefined,{signal}); } catch { if (!signal.aborted) throw new Error("Relay wait failed"); } };
    const polling=async()=>{
      let reported=false;
      while (!signal.aborted) {
        try { const count=await this.poll(signal);reported=false;if (!count) await wait(this.interval); }
        catch (error) {
          if (signal.aborted) break;
          if (!reported) this.report("poll");reported=true;
          await wait(error instanceof TelegramRateLimit ? error.retryAfter*1000 : 3000);
        }
      }
    };
    const processing=async()=>{
      const reported=new Map<number,string>();
      while (!signal.aborted) {
        for (let i=0;i<this.stages.length && !signal.aborted;i++) {
          try { await this.stages[i]();reported.delete(i); }
          catch (error) {
            const message=error instanceof MeterCursorExpired ? "schedule cursor expired; local review required" : `stage ${i+1}`;
            if (reported.get(i)!==message) this.report(message);
            reported.set(i,message);
          }
        }
        if (!signal.aborted) await wait(this.interval);
      }
    };
    const feedback=async()=>{
      let reported=false;
      while (!signal.aborted && this.feedback) {
        try { await this.feedback(signal); reported=false; }
        catch { if (!reported && !signal.aborted) this.report("feedback"); reported=true; }
        if (!signal.aborted) await wait(this.interval);
      }
    };
    await Promise.all([polling(),processing(),feedback()]);
  }
}
