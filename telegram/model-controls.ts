import { z } from 'zod';
import { modelRef,selection,thinkingLevel } from '../contracts/schemas.ts';
import { MeterApiError, MeterClient } from './meter-client.ts';
import { TelegramRateLimit, type TelegramTransport } from './relay.ts';
import { TelegramState } from './state.ts';

const page=z.object({offset:z.int().min(0).max(1000000)});
const choice=z.object({supervisor:z.string().regex(/^[1-9][0-9]*$/),expected:selection,model:modelRef});
const apply=choice.extend({thinkingLevel});
const clean=(text:string)=>Array.from(text.replace(/[\u0000-\u001f\u007f]/g,' ')).slice(0,58).join('');
type Job=ReturnType<TelegramState['modelJobs']>[number];

// Buttons and one-shot jobs are durable. The backend performs the authority,
// credential, supported-level, idle and selection CAS checks at mutation time.
export class ModelControls {
  private readonly state:TelegramState;private readonly meter:MeterClient;private readonly telegram:TelegramTransport;private readonly bot:string;
  constructor(state:TelegramState,meter:MeterClient,telegram:TelegramTransport,bot:string){this.state=state;this.meter=meter;this.telegram=telegram;this.bot=bot;}
  private async offer(job:Job,text:string,items:Array<{label:string;kind:'levels'|'apply';payload:string}>) {
    const options=this.state.modelOptions(this.bot,job.update_id,job.binding,job.revision,items);
    if(!options || !this.state.isActive(job.binding,job.revision)) return;
    try {await this.telegram.sendRootOptions(job.chat,text,options,job.thread);}
    catch(error) {
      if(error instanceof TelegramRateLimit)this.state.deferBot(this.bot,error.retryAfter);
      this.state.enqueue(job.binding,job.revision,`model-offer/${this.bot}/${job.update_id}`,0,'Model picker delivery was uncertain. Check the topic and send /model again if needed.');
    }
  }
  async runOnce() {
    for(const job of this.state.modelJobs(this.bot)) {
      if(job.kind!=='apply' && !this.state.botRateReady(this.bot)) continue;
      if(!this.state.claimModelJob(this.bot,job.update_id,job.binding,job.revision)) continue;
      let posted=false;
      try {
        if(job.kind==='picker') {
          const {offset}=page.parse(JSON.parse(job.payload));
          const snapshot=await this.meter.modelPicker(job.project,job.conduit);
          if(!this.state.isActive(job.binding,job.revision)) continue;
          const rows=snapshot.models.slice(offset,offset+10);
          if(!rows.length){this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,offset?'No models on this page. Send /model to start again.':'No configured and available models. Configure a provider in Meter, then send /model again.');continue;}
          const items=rows.map(row=>({label:clean(`${row.provider}/${row.modelId}`),kind:'levels' as const,payload:JSON.stringify({supervisor:snapshot.supervisor,expected:snapshot.selection,model:{provider:row.provider,modelId:row.modelId}})}));
          const current=snapshot.selection.model ? `${snapshot.selection.model.provider}/${snapshot.selection.model.modelId}` : 'none';
          const next=offset+rows.length<snapshot.models.length ? `\nNext page: /model ${offset+rows.length}` : '';
          await this.offer(job,`Select a configured model. Current: ${clean(current)}; thinking ${snapshot.selection.thinkingLevel}. Models ${offset+1}–${offset+rows.length} of ${snapshot.models.length}.${next}`,items);
        } else if(job.kind==='levels') {
          const selected=choice.parse(JSON.parse(job.payload));const snapshot=await this.meter.modelPicker(job.project,job.conduit);
          if(!this.state.isActive(job.binding,job.revision)) continue;
          if(snapshot.supervisor!==selected.supervisor || JSON.stringify(snapshot.selection)!==JSON.stringify(selected.expected)) {this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,'The supervisor or selection changed. Send /model again.');continue;}
          const model=snapshot.models.find(m=>m.provider===selected.model.provider && m.modelId===selected.model.modelId);
          if(!model || !model.thinkingLevels.length){this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,'That model is no longer configured or available. Send /model again.');continue;}
          const items=model.thinkingLevels.map(level=>({label:level,kind:'apply' as const,payload:JSON.stringify({...selected,thinkingLevel:level})}));
          await this.offer(job,`Select a supported thinking level for ${clean(`${model.provider}/${model.modelId}`)}.`,items);
        } else {
          const selected=apply.parse(JSON.parse(job.payload));
          if(Date.now()-job.created>30000) {this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,'Model selection expired before it could be applied. Send /model again.');continue;}
          // A missing model prevents admission, so waiting for locally queued
          // work would deadlock recovery. Meter still checks the expected null
          // selection and rejects a running or backend-queued conversation.
          if(selected.expected.model && this.state.localQueued(job.binding,job.revision)) {this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,'Relay work is outstanding. Wait for it to finish, then send /model again.');continue;}
          if(!this.state.isActive(job.binding,job.revision)) continue;
          posted=true;
          await this.meter.changeConduitModel(job.project,{conduit:job.conduit,...selected});
          this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,`Model changed in place to ${clean(`${selected.model.provider}/${selected.model.modelId}`)}; thinking ${selected.thinkingLevel}.`);
        }
      } catch(error) {
        let text:string,outcome:'done'|'uncertain'='done';
        if(error instanceof MeterApiError && error.code==='busy') text='The Conduit is busy or has queued work. Wait and send /model again.';
        else if(error instanceof MeterApiError && error.code==='stale_conduit') text='The active supervisor or Conduit changed. Send /model again.';
        else if(error instanceof MeterApiError && error.code==='selection_conflict') text='The model selection changed elsewhere. Send /model again.';
        else if(error instanceof MeterApiError && ['model_unavailable','invalid_model','invalid_thinking'].includes(error.code)) text='That model, thinking level or provider credentials are no longer available. Check Meter and send /model again.';
        else if(posted){outcome='uncertain';text='Model change outcome is unknown. Check /model before trying again; the attempt will not be retried automatically.';}
        else text='Model inventory is unavailable. Check Meter and provider credentials, then send /model again.';
        this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,text,outcome);
      }
    }
  }
}
