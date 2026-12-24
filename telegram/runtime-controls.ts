import { MeterApiError, MeterClient } from './meter-client.ts';
import { TelegramRateLimit, type TelegramTransport } from './relay.ts';
import { TelegramState } from './state.ts';

// A stop is a single, journaled attempt against the supervisor/run captured by
// the status read. Never replay an ambiguous POST. The backend fences both IDs.
export class RuntimeControls {
  private nextTyping=new Map<number,number>();
  private observations=new Map<number,number>();
  private observationSerial=0;
  private beginObservation(binding:number) { const serial=++this.observationSerial; this.observations.set(binding,serial); return serial; }
  // Wake the shared feedback loop after confirmed admission, not for queued work.
  admitted(binding:number) { this.nextTyping.delete(binding); }
  private readonly state:TelegramState; private readonly meter:MeterClient; private readonly telegram:TelegramTransport; private readonly bot:string;
  constructor(state:TelegramState,meter:MeterClient,telegram:TelegramTransport,bot:string) {this.state=state;this.meter=meter;this.telegram=telegram;this.bot=bot;}
  async runOnce() {
    for (const job of this.state.runtimeJobs(this.bot)) {
      if (job.command==='replace' && !this.state.botRateReady(this.bot)) continue;
      if (!this.state.claimRuntime(this.bot,job.update_id,job.binding,job.revision)) continue;
      let posted=false, message:string;
      try {
        if (job.command==='stop' && Date.now()-job.created>15000) throw new Error('expired');
        const parsed=/^(context|workers|queue|codex)(?::([0-9]+))?$/.exec(job.command);
        if (parsed) {
          const section=parsed[1] as 'context'|'workers'|'queue'|'codex', offset=Number(parsed[2] ?? 0);
          const result=await this.meter.inspect(job.project,job.conduit,section,offset);
          if (result.section!==section) throw new Error('Mismatched inspection response');
          if (!this.state.isActive(job.binding,job.revision)) continue;
          if (result.section==='codex') message=result.summary;
          else if (result.section==='context') message=`Context: estimated ${result.tokens} tokens${result.window===null ? '; model window unavailable' : ` of ${result.window} model window`}. Supervisor ${result.supervisor}.`;
          else {
            const lines=result.items.map(item=>result.section==='workers' && 'status' in item ? `${item.id}: ${item.status}, queued ${item.pending}` : `${item.id}: ${'mode' in item ? item.mode : ''}`);
            message=`${result.section==='workers'?'Workers':'Queue'}: ${result.total} total, offset ${result.offset}.\n${lines.length ? lines.join('\n') : '(none)'}`;
            if (result.more) message+=`\nNext: /${result.section} ${result.offset+result.items.length}`;
          }
          this.state.finishRuntime(this.bot,job.update_id,job.binding,job.revision,message);
          continue;
        }
        const observation=this.beginObservation(job.binding);
        const current=await this.meter.runtime(job.project,job.conduit,job.command==='status');
        if (!this.state.isActive(job.binding,job.revision)) continue;
        if (this.observations.get(job.binding)===observation) this.state.observeRuntime(job.binding,job.revision,current.supervisor,current.status==='running' ? current.runId ?? null : null);
        if (job.command==='replace') {
          if (this.state.replacementFenced(job.binding,job.revision)) {
            message='A previous replacement is still in flight or needs local review. Do not retry; review it locally.';
          } else if (current.status==='running' || current.pending || this.state.localQueued(job.binding,job.revision)) {
            message='Replacement requires an idle supervisor and empty Meter and relay queues. Wait, then try /replace again.';
          } else {
            const offer=this.state.prepareReplacement(job,current.supervisor);
            if (!offer) continue;
            try {
              await this.telegram.sendRootOptions(job.chat,'Replace this idle supervisor? History and workers are retained; the current supervisor becomes historical. This does not cancel workers or schedules.',[{label:'Replace',token:offer.confirm},{label:'Cancel',token:offer.cancel}],job.thread);
              this.state.replaceOfferResult(this.bot,job.update_id,'offered');
            } catch(error) {
              if (error instanceof TelegramRateLimit) this.state.deferBot(this.bot,error.retryAfter);
              this.state.replaceOfferResult(this.bot,job.update_id,'offer_uncertain');
              this.state.enqueue(job.binding,job.revision,`replace-offer/${this.bot}/${job.update_id}`,0,'Could not reliably deliver the replacement confirmation. Check the topic before requesting /replace again.');
            }
            continue;
          }
        } else if (job.command==='status') {
          // These are separate best-effort snapshots. Do not associate data from
          // a replacement supervisor with the runtime we just observed.
          const [modelResult,contextResult]=await Promise.allSettled([
            Promise.resolve().then(()=>this.meter.modelPicker(job.project,job.conduit)),
            Promise.resolve().then(()=>this.meter.inspect(job.project,job.conduit,'context',0)),
          ]);
          if (!this.state.isActive(job.binding,job.revision)) continue;
          const model=modelResult.status==='fulfilled' && modelResult.value.supervisor===current.supervisor ? modelResult.value.selection : undefined;
          const context=contextResult.status==='fulfilled' && contextResult.value.section==='context' && contextResult.value.supervisor===current.supervisor ? contextResult.value : undefined;
          const safe=(value:string)=>Array.from(value.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ')).slice(0,100).join('');
          const selected=model ? model.model ? `${safe(model.model.provider)}/${safe(model.model.modelId)} · thinking ${safe(model.thinkingLevel)}` : `none · thinking ${safe(model.thinkingLevel)}` : 'unavailable';
          const usage=context ? `estimated ${context.tokens} tokens${context.window===null ? ' (model window unavailable)' : ` / ${context.window}`}` : 'unavailable';
          // A submission is counted as relay outstanding even when Meter has
          // admitted it; the two numbers are not additive.
          const lines=[`Status: ${current.status}.`,`Model: ${selected}.`,`Context: ${usage}.`,`Meter queued: ${current.pending}. Relay outstanding: ${this.state.localQueued(job.binding,job.revision)} (may overlap).`];
          const seconds=current.elapsedSeconds;
          if (current.activity) lines.splice(1,0,`Activity: ${current.activity}${seconds===undefined ? '' : ` · ${Math.floor(seconds/60)}m ${seconds%60}s elapsed`}.`);
          else if (current.lastStatus && ['done','unanswered','queued','placed'].includes(current.lastStatus)) lines.push(`Last request: ${current.lastStatus}.`);
          if (current.failure) lines.push('A run failed. Review Meter before retrying.');
          message=lines.join('\n');
        } else if (!job.supervisor) {
          message='No recent run observation was available. Check /status, then send /stop again if needed.';
        } else if (!job.target) {
          message='No run was observed when /stop arrived. Queued messages were not removed; check /status.';
        } else if (current.supervisor!==job.supervisor || current.runId!==job.target || current.status!=='running') {
          message='The observed run or supervisor changed before stop; nothing was stopped. Check /status.';
        } else {
          if (Date.now()-job.created>15000) throw new Error('expired');
          if (!this.state.runtimeTarget(this.bot,job.update_id,job.binding,job.revision,job.supervisor,job.target)) continue;
          posted=true;
          await this.meter.stopRun(job.project,job.conduit,job.supervisor,job.target);
          message='Stop requested for the captured run. Queued messages were not removed; use /status to check progress.';
        }
      } catch(error) {
        if (error instanceof MeterApiError && (error.code==='stale_run' || error.code==='stale_conduit')) message='The run or supervisor changed before stop; nothing was stopped by this request. Check /status.';
        else if (error instanceof Error && error.message==='expired') message='Stop request expired before it could be safely applied. Check /status and send /stop again if needed.';
        else if (posted) message='Stop outcome is unknown. Check /status before trying again; the stop is not retried automatically.';
        else message=`Could not read the Conduit information. Check the Meter connection and retry the command.`;
      }
      this.state.finishRuntime(this.bot,job.update_id,job.binding,job.revision,message);
    }
    for (const job of this.state.replacements(this.bot)) {
      if (!this.state.claimReplacement(this.bot,job.update_id,job.binding,job.revision)) continue;
      let posted=false,message:string,uncertain=false;
      try {
        if (this.state.localQueued(job.binding,job.revision)) throw new Error('local_queue');
        if (!this.state.isActive(job.binding,job.revision)) continue;
        posted=true;
        await this.meter.replaceConduit(job.project,job.conduit,job.expected);
        message='Supervisor replaced. Workers, Conduit and prior history are retained; the new supervisor starts a new conversation.';
      } catch(error) {
        if (error instanceof Error && error.message==='local_queue') message='Replacement cancelled because the relay has outstanding work. Wait, then try /replace again.';
        else if (error instanceof MeterApiError && (error.code==='busy' || error.code==='stale_conduit')) message='Replacement was rejected because the supervisor changed or is busy. Check /status and try again when idle.';
        else if (posted) {uncertain=true;message=`Replacement outcome unknown (update ${job.update_id}). Messages are rejected until local review; inspect /status and Meter. It will not be retried automatically.`;}
        else message='Replacement could not be started. Check /status and try again.';
      }
      this.state.finishReplacement(this.bot,job.update_id,job.binding,job.revision,message,uncertain?'uncertain':'done');
    }
  }
  // One shared feedback loop, independent of durable relay processing.
  async typingOnce(signal?:AbortSignal) {
    const bindings=this.state.bindings(this.bot), active=new Set(bindings.map(b=>b.id));
    for (const key of this.nextTyping.keys()) if (!active.has(key)) this.nextTyping.delete(key);
    for (const key of this.observations.keys()) if (!active.has(key)) this.observations.delete(key);
    for (const b of bindings) {
      if (signal?.aborted) break;
      if ((this.nextTyping.get(b.id) ?? 0)>Date.now()) continue;
      const due=Date.now()+4000;
      this.nextTyping.set(b.id,due);
      const observation=this.beginObservation(b.id);
      try {
        const runtime=await this.meter.runtime(b.project,b.conduit);
        if (signal?.aborted || !this.state.isActive(b.id,b.revision)) continue;
        if (this.observations.get(b.id)!==observation) continue;
        this.state.observeRuntime(b.id,b.revision,runtime.supervisor,runtime.status==='running' ? runtime.runId ?? null : null);
        if (runtime.status==='running' && this.nextTyping.get(b.id)===due) this.nextTyping.set(b.id,Date.now()+3000);
        if (runtime.status!=='running' || !this.telegram.sendTyping || !this.state.botRateReady(this.bot)) continue;
        // The binding read after await must match the original revision.
        const route=this.state.runtimeRoute(b.id,b.revision);
        if (route) await this.telegram.sendTyping(route.chat,route.thread);
      } catch(error) { if (error instanceof TelegramRateLimit) this.state.deferBot(this.bot,error.retryAfter); }
    }
  }
}
