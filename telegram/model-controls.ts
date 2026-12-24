import { z } from 'zod';
import { modelRef,selection,thinkingLevel } from '../contracts/schemas.ts';
import { MeterApiError, MeterClient } from './meter-client.ts';
import { TelegramRateLimit, type TelegramTransport } from './relay.ts';
import { TelegramState } from './state.ts';

const page=z.object({offset:z.int().min(0).max(1000000),provider:z.string().optional(),thinking:z.boolean().optional()});
const pageSize=12;
const levelName=(s:string)=>s==='xhigh'?'XHigh':s.charAt(0).toUpperCase()+s.slice(1);
function title(id:string) {
  const match=/^gpt-([0-9.]+)-([a-z]+)$/i.exec(id);
  return match ? `GPT-${match[1]} ${levelName(match[2])}` : clean(id);
}
const version=(id:string)=>/^gpt-([0-9.]+)/i.exec(id)?.[1] ?? '';
type Button={label:string;kind:Job['kind'];payload:string};
const nav=(label:string,offset:number,provider?:string):Button=>({label,kind:'picker',payload:JSON.stringify({offset,provider})});
const choice=z.object({supervisor:z.string().regex(/^[1-9][0-9]*$/),expected:selection,model:modelRef});
const apply=choice.extend({thinkingLevel});
const clean=(text:string)=>Array.from(text.replace(/[\u0000-\u001f\u007f]/g,' ')).slice(0,58).join('');
type Job=ReturnType<TelegramState['modelJobs']>[number];

// Buttons and one-shot jobs are durable. The backend performs the authority,
// credential, supported-level, idle and selection CAS checks at mutation time.
export class ModelControls {
  private readonly state:TelegramState;private readonly meter:MeterClient;private readonly telegram:TelegramTransport;private readonly bot:string;
  constructor(state:TelegramState,meter:MeterClient,telegram:TelegramTransport,bot:string){this.state=state;this.meter=meter;this.telegram=telegram;this.bot=bot;}
  private async offer(job:Job,text:string,items:Button[],navigation:Button[]) {
    navigation.push({label:'Cancel',kind:'cancel',payload:'{}'});
    const options=this.state.modelOptions(this.bot,job.update_id,job.binding,job.revision,[...items,...navigation]);
    if(!options || !this.state.isActive(job.binding,job.revision)) return;
    const rows=[];
    let i=0;
    if(items.length%2) rows.push([options[i++]]);
    for(;i<items.length;i+=2) rows.push(options.slice(i,i+2));
    rows.push(options.slice(i));
    try {
      if(this.telegram.modelMenu) await this.telegram.modelMenu(job.chat,job.thread,job.message_id,text,rows);
      else await this.telegram.sendRootOptions(job.chat,text,options,job.thread);
    } catch(error) {
      if(error instanceof TelegramRateLimit)this.state.deferBot(this.bot,error.retryAfter);
      this.state.enqueue(job.binding,job.revision,`model-offer/${this.bot}/${job.update_id}`,0,'Model picker delivery was uncertain. Check the topic and send /model again if needed.');
    }
  }
  private async finish(job:Job,text:string,outcome:'done'|'uncertain'='done') {
    if(job.message_id && this.telegram.modelMenu && this.state.isActive(job.binding,job.revision)) {
      try {
        await this.telegram.modelMenu(job.chat,job.thread,job.message_id,text,[]);
        text='';
      } catch(error) {
        if(error instanceof TelegramRateLimit) this.state.deferBot(this.bot,error.retryAfter);
        // Fall back to the normal outbox, never repeat the model change.
      }
    }
    this.state.finishModelJob(this.bot,job.update_id,job.binding,job.revision,text,outcome);
  }
  private async levels(job:Job,snapshot:Awaited<ReturnType<MeterClient['modelPicker']>>,selected:z.infer<typeof choice>,back?:z.infer<typeof page>) {
    const model=snapshot.models.find(m=>m.provider===selected.model.provider && m.modelId===selected.model.modelId);
    if(!model || !model.thinkingLevels.length){await this.finish(job,'That model is no longer configured or available. Send /model again.');return;}
    const items=model.thinkingLevels.map(level=>({label:(level===snapshot.selection.thinkingLevel && model.modelId===selected.expected.model?.modelId?'✓ ':'')+levelName(level),kind:'apply' as const,payload:JSON.stringify({...selected,thinkingLevel:level})}));
    await this.offer(job,`${title(model.modelId)} · Select thinking level`,items,[nav('← Back',back?.offset??0,back?.provider)]);
  }
  async runOnce() {
    for(const job of this.state.modelJobs(this.bot)) {
      if(job.kind!=='apply' && !this.state.botRateReady(this.bot)) continue;
      if(!this.state.claimModelJob(this.bot,job.update_id,job.binding,job.revision)) continue;
      let posted=false;
      try {
        if(job.kind==='cancel') {
          await this.finish(job,'Model selection cancelled.');
        } else if(job.kind==='picker') {
          const {offset,provider,thinking}=page.parse(JSON.parse(job.payload));
          const snapshot=await this.meter.modelPicker(job.project,job.conduit);
          const current=snapshot.selection.model;
          if (thinking) {
            if (!current) await this.finish(job,'Choose a model with /model first.');
            else await this.levels(job,snapshot,{supervisor:snapshot.supervisor,expected:snapshot.selection,model:current});
            continue;
          }
          const providers=[...new Set(snapshot.models.map(m=>m.provider))];
          const pickProvider=providers.length>1 && !provider;
          const activeProvider=provider ?? providers[0];
          const heading=current ? `${title(current.modelId)} · ${levelName(snapshot.selection.thinkingLevel)}` : 'None';
          const models=snapshot.models.filter(m=>m.provider===activeProvider)
            .sort((a,b)=>version(b.modelId).localeCompare(version(a.modelId),'en',{numeric:true}));
          const count=pickProvider?providers.length:models.length;
          if(offset>=count) {await this.finish(job,offset?'No models on this page. Send /model to start again.':'No configured and available models. Configure a provider in Meter, then send /model again.');continue;}
          const items = pickProvider ? providers.slice(offset,offset+pageSize).map(p=>nav((p===current?.provider?'✓ ':'')+clean(p),0,p))
            : models.slice(offset,offset+pageSize).map(row=>({
              label:(current?.provider===row.provider && current.modelId===row.modelId?'✓ ':'')+title(row.modelId),
              kind:'levels' as const,
              payload:JSON.stringify({supervisor:snapshot.supervisor,expected:snapshot.selection,model:{provider:row.provider,modelId:row.modelId},back:{offset,provider}})
            }));
          const navigation:Button[]=[];
          if(offset) navigation.push(nav('← Prev',Math.max(0,offset-pageSize),provider));
          if(offset+pageSize<count) navigation.push(nav('Next →',offset+pageSize,provider));
          if(provider) navigation.push(nav('Providers',Math.floor(providers.indexOf(provider)/pageSize)*pageSize));
          await this.offer(job,`Current: ${heading}\nSelect a ${pickProvider?'provider':'model'}.`,items,navigation);
        } else if(job.kind==='levels') {
          const {back,...selected}=choice.extend({back:page.optional()}).parse(JSON.parse(job.payload));const snapshot=await this.meter.modelPicker(job.project,job.conduit);
          if(!this.state.isActive(job.binding,job.revision)) continue;
          if(snapshot.supervisor!==selected.supervisor || JSON.stringify(snapshot.selection)!==JSON.stringify(selected.expected)) {await this.finish(job,'The supervisor or selection changed. Send /model again.');continue;}
          await this.levels(job,snapshot,selected,back);
        } else {
          const selected=apply.parse(JSON.parse(job.payload));
          if(Date.now()-job.created>30000) {await this.finish(job,'Model selection expired before it could be applied. Send /model again.');continue;}
          // A missing model prevents admission, so waiting for locally queued
          // work would deadlock recovery. Meter still checks the expected null
          // selection and rejects a running or backend-queued conversation.
          if(selected.expected.model && this.state.localQueued(job.binding,job.revision)) {await this.finish(job,'Relay work is outstanding. Wait for it to finish, then send /model again.');continue;}
          if(!this.state.isActive(job.binding,job.revision)) continue;
          posted=true;
          await this.meter.changeConduitModel(job.project,{conduit:job.conduit,...selected});
          await this.finish(job,`✓ ${title(selected.model.modelId)} · ${levelName(selected.thinkingLevel)}`);
        }
      } catch(error) {
        let text:string,outcome:'done'|'uncertain'='done';
        if(error instanceof MeterApiError && error.code==='busy') text='The Conduit is busy or has queued work. Wait and send /model again.';
        else if(error instanceof MeterApiError && error.code==='stale_conduit') text='The active supervisor or Conduit changed. Send /model again.';
        else if(error instanceof MeterApiError && error.code==='selection_conflict') text='The model selection changed elsewhere. Send /model again.';
        else if(error instanceof MeterApiError && ['model_unavailable','invalid_model','invalid_thinking'].includes(error.code)) text='That model, thinking level or provider credentials are no longer available. Check Meter and send /model again.';
        else if(posted){outcome='uncertain';text='Model change outcome is unknown. Check /model before trying again; the attempt will not be retried automatically.';}
        else text='Model inventory is unavailable. Check Meter and provider credentials, then send /model again.';
        await this.finish(job,text,outcome);
      }
    }
  }
}
