import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { MobileActions } from './mobile-actions.ts';
import { type MeterClient, MeterApiError } from './meter-client.ts';
import { type TelegramTransport, type TelegramUpdate, TelegramRateLimit } from './relay.ts';

const project='10000000-0000-4000-8000-000000000001', conduit='10000000-0000-4000-8000-000000000002';
function message(update_id:number, text:string, from=12, thread?:number):TelegramUpdate {
  return {update_id,message:{from:{id:from},chat:{id:12,type:'private'},text,...(thread ? {message_thread_id:thread}:{})}};
}

test('/new journals owner command, creates once, then provisions and binds',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const state=new TelegramState(db);state.configureOwner('11','12','12');
    let creates=0, topics=0;
    const meter={createConduit:async(name:string)=>{assert.equal(name,'Research');creates++;return {project,conduit};},describeConduit:async()=>({name:'Research',active:'1'}),outcomeHead:async()=>0,resolveConduit:async()=> '1'} as unknown as MeterClient;
    const bot={getMe:async()=>({id:11,username:'test_bot',has_topics_enabled:true}),createForumTopic:async()=>{topics++;return {message_thread_id:42};}} as unknown as TelegramTransport;
    const actions=new MobileActions(state,bot,'11',meter);
    state.receive('11',message(1,'/new Research',99));
    state.receive('11',message(2,'ordinary root message',12,17));
    assert.equal(state.pendingNewJobs('11').length,0);assert.equal(state.work('11').length,0);
    state.receive('11',message(3,'/new Research',12,17));state.receive('11',message(3,'/new Research',12,17));
    await actions.runOnce();await actions.runOnce();await actions.runOnce();
    assert.equal(creates,1);assert.equal(topics,1);assert.equal(state.bindings('11')[0].thread,'42');
    assert.equal(db.prepare('SELECT state FROM telegram_new_jobs').get()?.state,'done');
    assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source LIKE 'provision/%'").get()?.text),/Before sending a turn, use \/model/);
  } finally {db.close();}
});

const service=(id:number, thread:number, from=12):TelegramUpdate=>({update_id:id,message:{message_id:thread,message_thread_id:thread,is_topic_message:true,from:{id:from},chat:{id:12,type:'private'},forum_topic_created:{name:'Research'}}});
const msg=(id:number,thread:number,topic:boolean):TelegramUpdate=>({update_id:id,message:{message_thread_id:thread,is_topic_message:topic,from:{id:12},chat:{id:12,type:'private'},text:'hello'}});
const offerTap=(id:number,token:string,thread:number,from=12):TelegramUpdate=>({update_id:id,callback_query:{from:{id:from},message:{chat:{id:12,type:'private'},message_thread_id:thread},data:token}});
test('manual topic requires positive creation evidence and explicit scoped confirmation; first text is discarded',async()=>{
 const db=new DatabaseSync(':memory:');try{
  const s=new TelegramState(db);s.configureOwner('11','12','12');let token='',creates=0,topics=0;
  const tg={sendConfirmation:async(_c:string,_t:string,_text:string,t:string)=>{token=t;},createForumTopic:async()=>{topics++;return {message_thread_id:80};}} as unknown as TelegramTransport;
  const meter={createConduit:async()=>{creates++;return {project,conduit};},describeConduit:async()=>({active:'1',replyHead:0}),outcomeHead:async()=>0} as unknown as MeterClient;
  const actions=new MobileActions(s,tg,'11',meter);
  s.receive('11',msg(1,10,false));s.receive('11',msg(2,11,true));s.receive('11',service(3,12,99));s.receive('11',msg(4,12,true));
  await actions.runOnce();assert.equal(token,'');assert.equal(creates,0);
  s.receive('11',service(5,21));s.receive('11',msg(6,21,false));await actions.runOnce();assert.equal(token,'');
  s.receive('11',msg(7,21,true));await actions.runOnce();assert.ok(token);assert.equal(s.work('11').length,0);
  s.receive('11',offerTap(8,token,22));s.receive('11',offerTap(9,token,21,99));await actions.runOnce();assert.equal(creates,0);
  s.receive('11',offerTap(10,token,21));s.receive('11',offerTap(11,token,21));await actions.runOnce();await actions.runOnce();await actions.runOnce();
  assert.equal(creates,1);assert.equal(topics,0);assert.equal(s.bindings('11')[0].thread,'21');assert.equal(s.work('11').length,0);
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='manual/21'").get()?.text),/Before sending a turn, use \/model/);
  s.receive('11',msg(12,21,false));assert.equal(s.work('11').length,0);
  s.receive('11',msg(13,21,true));assert.equal(s.work('11').length,1);
 }finally{db.close();}
});
test('interrupted manual creation is uncertain and never automatically retried',async()=>{
 const db=new DatabaseSync(':memory:');try {const s=new TelegramState(db);s.configureOwner('11','12','12');
 s.receive('11',service(1,21));s.receive('11',msg(2,21,true));const job=s.manualJobs('11')[0];assert.ok(s.claimManual('11','12','21','offer_pending'));
 s.manualOfferResult('11','12','21','offered');s.receive('11',offerTap(3,job.token!,21));assert.ok(s.claimManual('11','12','21','confirmed'));s.recover();
 assert.equal(s.manualJobs('11').length,0);assert.equal(db.prepare('SELECT state FROM telegram_manual_topics').get()?.state,'uncertain');
 }finally{db.close();}
});

function fixture(){const db=new DatabaseSync(':memory:'),s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21',conduit);s.linkProject(binding,project,0);return{db,s,binding};}
const text=(update_id:number,thread:number|undefined,value:string,marker?:boolean):TelegramUpdate=>({update_id,message:{from:{id:12},chat:{id:12,type:'private'},...(thread===undefined?{}:{message_thread_id:thread}),...(marker===undefined?{}:{is_topic_message:marker}),text:value}});
const tap=(update_id:number,data:string,thread=21):TelegramUpdate=>({update_id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:thread},data}});

test('live-shaped topic evidence and exact bound routes do not infer missing threads',{timeout:5000},async()=>{
 const {db,s}=fixture();try {
  s.receive('11',text(1,undefined,'root'));s.receive('11',text(2,900,'main assigned thread'));s.receive('11',text(3,21,'explicit main',false));assert.equal(s.work('11').length,0);
  s.receive('11',text(4,21,'bound without optional marker'));s.receive('11',text(5,21,'/status'));assert.equal(s.work('11')[0].text,'bound without optional marker');assert.equal(s.runtimeJobs('11')[0].command,'status');
  s.receive('11',{update_id:6,message:{message_id:12498,message_thread_id:432822,from:{id:12},chat:{id:12,type:'private'},forum_topic_created:{name:'Research'}}});
  let token='';const tg={sendConfirmation:async(_c:string,t:string,_m:string,v:string)=>{assert.equal(t,'432822');token=v;}} as unknown as TelegramTransport;
  s.receive('11',text(7,undefined,'ambiguous opener'));await new MobileActions(s,tg,'11',{} as MeterClient).runOnce();assert.equal(token,'');
  s.receive('11',text(8,432822,'first in topic'));await new MobileActions(s,tg,'11',{} as MeterClient).runOnce();assert.ok(token);
  assert.equal(s.work('11').length,1);
 }finally{db.close();}
});

test('expired or uncertain unconfirmed offers rotate safely but never reoffer after confirmation',{timeout:5000},async()=>{
 const {db,s}=fixture();try {
  s.receive('11',{update_id:1,message:{message_id:12498,message_thread_id:432822,from:{id:12},chat:{id:12,type:'private'},forum_topic_created:{name:'Topic'}}});
  let sends:string[]=[],attempt=0,creates=0;const tg={sendConfirmation:async(_c:string,_t:string,_m:string,token:string)=>{sends.push(token);if(attempt++===0)throw Error('timeout');}} as unknown as TelegramTransport;
  const meter={createConduit:async()=>{creates++;return {project,conduit};}} as unknown as MeterClient;const a=new MobileActions(s,tg,'11',meter);
  s.receive('11',text(2,432822,'hello'));await a.runOnce();assert.equal(db.prepare('SELECT state FROM telegram_manual_topics').get()?.state,'offer_uncertain');
  s.receive('11',text(3,432822,'not yet'));await a.runOnce();assert.equal(sends.length,1);
  db.prepare('UPDATE telegram_manual_topics SET expires=0').run();s.receive('11',text(4,432822,'retry offer'));await a.runOnce();assert.equal(sends.length,2);assert.notEqual(sends[0],sends[1]);
  s.receive('11',tap(5,sends[0],432822));await a.runOnce();assert.equal(creates,0);
  s.receive('11',tap(6,sends[1],432822));await a.runOnce();assert.equal(creates,1);db.prepare('UPDATE telegram_manual_topics SET expires=0').run();s.receive('11',text(7,432822,'no retry'));await a.runOnce();assert.equal(creates,1);
 }finally{db.close();}
});

test('/new failure notices retain origin, distinguish rejection, ambiguity and topic preflight',{timeout:5000},async()=>{
 for(const mode of ['conflict','timeout','preflight'] as const) {
  const {db,s}=fixture();try {const sent:Array<{chat:string;thread:string;text:string}>=[];let creates=0;
   const tg={getMe:async()=>{throw Error('offline before topic call');},sendMessage:async(chat:string,thread:string,message:string)=>{sent.push({chat,thread,text:message});}} as unknown as TelegramTransport;
   const meter={createConduit:async()=>{creates++;if(mode==='conflict')throw new MeterApiError(409,'project_name_exists');if(mode==='timeout')throw Error('unknown');return {project,conduit};}} as unknown as MeterClient;
   s.receive('11',text(1,77,'/new Research'));const a=new MobileActions(s,tg,'11',meter);await a.runOnce();await a.runOnce();await a.runOnce();
   assert.equal(creates,1);assert.equal(sent.length,1);assert.equal(sent[0].chat,'12');assert.equal(sent[0].thread,'77');
   if(mode==='conflict'){assert.match(sent[0].text,/no new Conduit was created/);assert.equal(db.prepare('SELECT state FROM telegram_new_jobs').get()?.state,'failed');}
   if(mode==='timeout'){assert.match(sent[0].text,/unknown.*Do not retry blindly/);assert.equal(db.prepare('SELECT state FROM telegram_new_jobs').get()?.state,'uncertain');}
   if(mode==='preflight'){assert.match(sent[0].text,/before a topic request/);assert.match(sent[0].text,new RegExp(project));assert.equal(db.prepare('SELECT state FROM telegram_new_jobs').get()?.state,'uncertain');}
  }finally{db.close();}
 }
});

test('manual creation failure is reported once to same topic; notice 429 retries safely',{timeout:5000},async()=>{
 const {db,s}=fixture();try {let token='',calls=0,notice='';let limited=true;
 const tg={sendConfirmation:async(_c:string,_t:string,_m:string,v:string)=>{token=v;},sendMessage:async(_c:string,t:string,m:string)=>{assert.equal(t,'432822');if(limited)throw new TelegramRateLimit(1);notice=m;}} as unknown as TelegramTransport;
 const meter={createConduit:async()=>{calls++;throw Error('timeout');}} as unknown as MeterClient;const a=new MobileActions(s,tg,'11',meter);
 s.receive('11',{update_id:1,message:{message_id:12498,message_thread_id:432822,from:{id:12},chat:{id:12,type:'private'},forum_topic_created:{name:'Topic'}}});s.receive('11',text(2,432822,'hello'));await a.runOnce();s.receive('11',tap(3,token,432822));await a.runOnce();
 assert.equal(calls,1);assert.equal(db.prepare('SELECT state FROM telegram_provision_notices').get()?.state,'pending');limited=false;await a.runOnce();assert.equal(notice,'');
 db.prepare('UPDATE telegram_rate_limits SET retry_at=0').run();await a.runOnce();assert.match(notice,/unknown.*Do not retry blindly/);assert.equal(db.prepare('SELECT state FROM telegram_provision_notices').get()?.state,'sent');await a.runOnce();assert.equal(calls,1);
 }finally{db.close();}
});

test('recovery of an in-flight create persists notice without replay',{timeout:5000},async()=>{
 const {db,s}=fixture();try {s.receive('11',text(1,77,'/new Pending'));assert.ok(s.claimNewJob('11',1,'pending'));s.recover();
 assert.equal(db.prepare('SELECT state FROM telegram_new_jobs').get()?.state,'uncertain');const notice=s.provisionNotices('11')[0];assert.equal(notice.thread,'77');assert.match(notice.text,/unknown/);
 let count=0;const tg={sendMessage:async()=>{count++;throw Error('send outcome ambiguous');}} as unknown as TelegramTransport;const a=new MobileActions(s,tg,'11',{} as MeterClient);await a.runOnce();s.recover();await a.runOnce();assert.equal(count,1);assert.equal(db.prepare('SELECT state FROM telegram_provision_notices').get()?.state,'uncertain');
 }finally{db.close();}
});

test('429 followed by expiry rotates the offer token only after a fresh message',{timeout:5000},async()=>{
 const {db,s}=fixture();try {let tokens:string[]=[],limited=true;
  const tg={sendConfirmation:async(_c:string,_t:string,_m:string,token:string)=>{tokens.push(token);if(limited)throw new TelegramRateLimit(500);}} as unknown as TelegramTransport;
  s.receive('11',{update_id:1,message:{message_id:12498,message_thread_id:432822,from:{id:12},chat:{id:12,type:'private'},forum_topic_created:{name:'Topic'}}});s.receive('11',text(2,432822,'hello'));
  const a=new MobileActions(s,tg,'11',{} as MeterClient);await a.runOnce();assert.equal(tokens.length,1);db.prepare('UPDATE telegram_manual_topics SET expires=0,retry_at=0').run();db.prepare('UPDATE telegram_rate_limits SET retry_at=0').run();
  await a.runOnce();assert.equal(tokens.length,1);limited=false;s.receive('11',text(3,432822,'request fresh offer'));await a.runOnce();assert.equal(tokens.length,2);assert.notEqual(tokens[0],tokens[1]);
 }finally{db.close();}
});

test('unresolved create blocks another same-name /new without any second remote call',{timeout:5000},async()=>{
 const {db,s}=fixture();try {let creates=0;const sent:string[]=[];const tg={sendMessage:async(_c:string,_t:string,t:string)=>{sent.push(t);}} as unknown as TelegramTransport;
 const meter={createConduit:async()=>{creates++;throw Error('unknown');}} as unknown as MeterClient;const a=new MobileActions(s,tg,'11',meter);
 s.receive('11',text(1,77,'/new Research'));await a.runOnce();s.receive('11',text(2,77,'/new research'));await a.runOnce();assert.equal(creates,1);assert.equal(db.prepare('SELECT state FROM telegram_new_jobs WHERE update_id=2').get()?.state,'failed');assert.ok(sent.some(x=>x.includes('earlier attempt')));
 }finally{db.close();}
});

test('legacy /new journal gains nullable origin thread without rewriting jobs',{timeout:5000},()=>{
 const db=new DatabaseSync(':memory:');try {
  db.exec("CREATE TABLE telegram_new_jobs(bot TEXT NOT NULL,update_id INTEGER NOT NULL,chat TEXT NOT NULL,name TEXT NOT NULL,project TEXT,conduit TEXT,state TEXT NOT NULL,PRIMARY KEY(bot,update_id))");
  db.prepare("INSERT INTO telegram_new_jobs(bot,update_id,chat,name,state) VALUES('11',1,'12','old','pending')").run();
  const s=new TelegramState(db);s.configureOwner('11','12','12');assert.equal(s.pendingNewJobs('11')[0].thread,null);
 }finally{db.close();}
});

test('local creation review records attestation and never replays a create itself',{timeout:5000},()=>{
 const {db,s}=fixture();try {s.receive('11',text(1,77,'/new Example'));assert.ok(s.claimNewJob('11',1,'pending'));s.failNewJob('11',1,'create_unknown');
 assert.equal(s.hasUnresolvedCreateName('11','example'),true);assert.ok(s.resolveCreation('11','new','1'));assert.equal(s.hasUnresolvedCreateName('11','EXAMPLE'),false);assert.equal(s.pendingNewJobs('11').length,0);assert.equal(s.resolveCreation('11','new','1'),false);
 }finally{db.close();}
});

test('/new in an auto-created private topic binds the original thread without another prompt', async t => {
  const {db,s}=fixture(); t.after(()=>db.close());
  const edits:string[]=[];
  let creates=0;
  const meter={
    async createConduit(name:string){assert.equal(name,'Finance');creates++;return {project,conduit:'10000000-0000-4000-8000-000000000003'};},
    async describeConduit(){return {replyHead:0};}, async outcomeHead(){return 0;}
  } as unknown as MeterClient;
  const transport={async editForumTopic(chat:string,thread:string,name:string){edits.push(`${chat}/${thread}/${name}`);}} as unknown as TelegramTransport;
  const actions=new MobileActions(s,transport,'11',meter);
  s.receive('11',service(1,918));
  s.receive('11',text(2,918,'/new Finance'));
  s.receive('11',text(3,918,'/new Finance'));
  await actions.runOnce(); await actions.runOnce();
  assert.equal(creates,1);
  assert.deepEqual(edits,['12/918/Finance']);
  assert.equal(s.pendingNewJobs('11').length,0);
  s.receive('11',text(4,918,'hello'));
  assert.deepEqual(s.work('11').map(item=>item.text),['hello']);
});
