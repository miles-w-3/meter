import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {TelegramState} from './state.ts';
import {ModelControls} from './model-controls.ts';
import {MeterApiError,type MeterClient} from './meter-client.ts';
import type {TelegramTransport,TelegramUpdate} from './relay.ts';
const project='10000000-0000-4000-8000-000000000001',conduit='10000000-0000-4000-8000-000000000002';
const msg=(update_id:number,text='/model',from=12,thread=21,marked=true):TelegramUpdate=>({update_id,message:{from:{id:from},chat:{id:12,type:'private'},message_thread_id:thread,is_topic_message:marked,text}});
const tap=(update_id:number,data:string,from=12,thread=21,chat=12):TelegramUpdate=>({update_id,callback_query:{from:{id:from},message:{chat:{id:chat,type:'private'},message_thread_id:thread},data}});
function setup(){const db=new DatabaseSync(':memory:'),state=new TelegramState(db);state.configureOwner('11','12','12');const b=state.bind('11','12','21',conduit);state.linkProject(b,project,0);let options:Array<{label:string;token:string}>=[],posts=0,mode='ok';
 const snapshot={conduit,supervisor:'55',selection:{model:{provider:'faux',modelId:'old'},thinkingLevel:'off'},models:[{provider:'faux',modelId:'new',name:'New',contextWindow:100,reasoning:true,thinkingLevels:['off','high']}]};
 const meter={modelPicker:async()=>snapshot,changeConduitModel:async(_p:string,input:unknown)=>{posts++;assert.deepEqual(input,{conduit,supervisor:'55',expected:snapshot.selection,model:{provider:'faux',modelId:'new'},thinkingLevel:'high'});if(mode==='timeout')throw Error('timeout');if(mode==='busy')throw new MeterApiError(409,'busy');}} as unknown as MeterClient;
 const tg={sendRootOptions:async(_c:string,_text:string,opts:typeof options,thread:string)=>{assert.equal(thread,'21');options=opts;}} as unknown as TelegramTransport;
 return {db,state,b,snapshot,meter,tg,actions:new ModelControls(state,meter,tg,'11'),get options(){return options;},get posts(){return posts;},set mode(v:string){mode=v;}};
}
test('model picker isolates owner/topic, scopes callbacks, supports levels, single attempt and replay safety',{timeout:5000},async()=>{
 const f=setup();try{
  f.state.receive('11',msg(1,'/model',99));f.state.receive('11',msg(2,'/model',12,22));f.state.receive('11',msg(3,'/model',12,21,false));await f.actions.runOnce();assert.equal(f.options.length,0);
  f.state.receive('11',msg(4));await f.actions.runOnce();assert.equal(f.options[0].label,'new');const first=f.options[0].token;
  f.state.receive('11',tap(5,first,99));f.state.receive('11',tap(6,first,12,22));f.state.receive('11',tap(7,first,12,21,99));await f.actions.runOnce();assert.equal(f.options.length,2);
  f.state.receive('11',tap(8,first));await f.actions.runOnce();assert.deepEqual(f.options.map(o=>o.label),['Off','High','← Back','Cancel']);const high=f.options[1].token;
  f.state.receive('11',tap(9,high));f.state.receive('11',tap(10,high));await f.actions.runOnce();await f.actions.runOnce();assert.equal(f.posts,1);assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/9'").get()?.text),/✓/);
 }finally{f.db.close();}
});
test('stale, expired, revoked and ambiguous jobs fail closed',{timeout:5000},async()=>{
 const f=setup();try{
  f.state.receive('11',msg(1));await f.actions.runOnce();let token=f.options[0].token;f.db.prepare('UPDATE telegram_model_tokens SET expires=0 WHERE token=?').run(token);f.state.receive('11',tap(2,token));await f.actions.runOnce();assert.equal(f.posts,0);
  f.state.receive('11',msg(3));await f.actions.runOnce();token=f.options[0].token;f.snapshot.supervisor='56';f.state.receive('11',tap(4,token));await f.actions.runOnce();assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/4'").get()?.text),/changed/);
  f.snapshot.supervisor='55';f.state.receive('11',msg(5));await f.actions.runOnce();f.state.receive('11',tap(6,f.options[0].token));await f.actions.runOnce();token=f.options[1].token;f.mode='timeout';f.state.receive('11',tap(7,token));await f.actions.runOnce();f.state.recover();await f.actions.runOnce();assert.equal(f.posts,1);assert.equal(f.db.prepare('SELECT state FROM telegram_model_jobs WHERE update_id=7').get()?.state,'uncertain');
  f.state.receive('11',msg(8));await f.actions.runOnce();token=f.options[0].token;f.state.revoke(f.b);f.state.receive('11',tap(9,token));await f.actions.runOnce();assert.equal(f.posts,1);
 }finally{f.db.close();}
});
test('an existing selection still fences model changes while relay work is queued',{timeout:5000},async()=>{
 const f=setup();try{
  f.state.receive('11',msg(1,'pending turn'));
  f.state.receive('11',msg(2));await f.actions.runOnce();f.state.receive('11',tap(3,f.options[0].token));await f.actions.runOnce();
  f.state.receive('11',tap(4,f.options[1].token));await f.actions.runOnce();
  assert.equal(f.posts,0);assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/4'").get()?.text),/Relay work is outstanding/);
 }finally{f.db.close();}
});
test('empty configured inventory and busy backend return actionable notices',{timeout:5000},async()=>{
 const f=setup();try{
  const models=f.snapshot.models;f.snapshot.models=[];f.state.receive('11',msg(1));await f.actions.runOnce();assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/1'").get()?.text),/No configured/);
  f.snapshot.models=models;f.state.receive('11',msg(2));await f.actions.runOnce();f.state.receive('11',tap(3,f.options[0].token));await f.actions.runOnce();f.mode='busy';f.state.receive('11',tap(4,f.options[1].token));await f.actions.runOnce();assert.equal(f.posts,1);assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/4'").get()?.text),/busy/);
 }finally{f.db.close();}
});
test('model pages are bounded and delayed confirmed jobs expire before mutation',{timeout:5000},async()=>{
 const f=setup();try {
  const first=f.snapshot.models[0];f.snapshot.models=Array.from({length:11},(_,i)=>({...first,modelId:`m${i}`}));
  f.state.receive('11',msg(1,'/model'));await f.actions.runOnce();assert.equal(f.options.length,12);assert.equal(f.options[10].label,'m10');
  f.state.receive('11',msg(2,'/model 10'));await f.actions.runOnce();assert.equal(f.options[0].label,'m10');
  f.state.receive('11',tap(3,f.options[0].token));await f.actions.runOnce();const high=f.options.find(o=>o.label==='High')!;f.state.receive('11',tap(4,high.token));
  f.db.prepare('UPDATE telegram_model_jobs SET created=0 WHERE update_id=4').run();await f.actions.runOnce();assert.equal(f.posts,0);assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/4'").get()?.text),/expired/);
 }finally{f.db.close();}
});
test('opening older model job storage migrates and fails closed for delayed work',{timeout:5000},async()=>{
 const db=new DatabaseSync(':memory:');try {
  db.exec("CREATE TABLE telegram_model_jobs(bot TEXT NOT NULL,update_id INTEGER NOT NULL,binding INTEGER NOT NULL,revision INTEGER NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL,PRIMARY KEY(bot,update_id))");
  const state=new TelegramState(db);state.configureOwner('11','12','12');const b=state.bind('11','12','21',conduit);state.linkProject(b,project,0);
  db.prepare("INSERT INTO telegram_model_jobs(bot,update_id,binding,revision,kind,payload,state) VALUES(?,?,?,?,'apply',?,'pending')").run('11',1,b,1,JSON.stringify({supervisor:'55',expected:{model:null,thinkingLevel:'off'},model:{provider:'faux',modelId:'new'},thinkingLevel:'off'}));
  let called=0;const meter={changeConduitModel:async()=>{called++;}} as unknown as MeterClient;await new ModelControls(state,meter,{} as TelegramTransport,'11').runOnce();
  assert.equal(called,0);assert.match(String(db.prepare('SELECT text FROM telegram_outbox').get()?.text),/expired/);
 }finally{db.close();}
});
test('availability is rechecked before showing levels and in-flight apply is never replayed after recovery',{timeout:5000},async()=>{
 const f=setup();try{
  f.state.receive('11',msg(1));await f.actions.runOnce();const token=f.options[0].token;f.snapshot.models=[];f.state.receive('11',tap(2,token));await f.actions.runOnce();assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/2'").get()?.text),/no longer configured/);assert.equal(f.posts,0);
  f.snapshot.models=[{provider:'faux',modelId:'new',name:'New',contextWindow:100,reasoning:true,thinkingLevels:['off','high']}];
  f.state.receive('11',msg(3));await f.actions.runOnce();f.state.receive('11',tap(4,f.options[0].token));await f.actions.runOnce();f.state.receive('11',tap(5,f.options[1].token));
  assert.ok(f.state.claimModelJob('11',5,f.b,1));f.state.recover();await f.actions.runOnce();assert.equal(f.posts,0);assert.equal(f.db.prepare('SELECT state FROM telegram_model_jobs WHERE update_id=5').get()?.state,'uncertain');assert.match(String(f.db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/5'").get()?.text),/unknown after restart/);
 }finally{f.db.close();}
});

test('one keyboard shows Astra first, navigates back and cancels without applying',async t=>{
  const f=setup();t.after(()=>f.db.close());
  const base=f.snapshot.models[0];
  f.snapshot.models=['gpt-6.1-terra','gpt-6.3-astra',...Array.from({length:9},(_,i)=>`gpt-5-${i}`)].map(modelId=>({...base,modelId}));
  let rows:Array<Array<{label:string;token:string}>>=[];
  const edits:Array<number|null>=[];
  f.tg.modelMenu=async(_chat,_thread,id,_text,buttons)=>{edits.push(id);rows=buttons;};
  f.state.receive('11',msg(1));await f.actions.runOnce();
  assert.equal(rows[0][0].label,'GPT-6.3 Astra');assert.equal(rows.flat().length,12);
  let id=1;
  for(const name of ['GPT-6.3 Astra','← Back','Cancel']) {
    const cb=tap(++id,rows.flat().find(b=>b.label===name)!.token);
    cb.callback_query!.message!.message_id=42;
    f.state.receive('11',cb);await f.actions.runOnce();
  }
  assert.deepEqual(edits,[null,42,42,42]);assert.equal(rows.length,0);assert.equal(f.posts,0);
});
test('/thinking opens only supported levels for the current model',{timeout:5000},async()=>{
 const f=setup();try {
  f.snapshot.selection.model.modelId='new';
  f.state.receive('11',msg(1,'/thinking',99));f.state.receive('11',msg(2,'/thinking',12,22));
  await f.actions.runOnce();assert.equal(f.options.length,0);
  f.state.receive('11',msg(3,'/thinking'));await f.actions.runOnce();
  assert.deepEqual(f.options.map(o=>o.label),['✓ Off','High','← Back','Cancel']);
  f.state.receive('11',tap(4,f.options[1].token));await f.actions.runOnce();assert.equal(f.posts,1);
 }finally{f.db.close();}
});
