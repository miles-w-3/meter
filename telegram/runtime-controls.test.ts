import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { RuntimeControls } from './runtime-controls.ts';
import { TelegramRateLimit, type TelegramTransport, type TelegramUpdate } from './relay.ts';
import { MeterApiError, type MeterClient } from './meter-client.ts';
const project='10000000-0000-4000-8000-000000000001',conduit='10000000-0000-4000-8000-000000000002';
const command=(id:number,text:string,from=12,thread=21,marker=true):TelegramUpdate=>({update_id:id,message:{from:{id:from},chat:{id:12,type:'private'},message_thread_id:thread,is_topic_message:marker,text}});
function fixture() {const db=new DatabaseSync(':memory:'),state=new TelegramState(db);state.configureOwner('11','12','12');const binding=state.bind('11','12','21',conduit);state.linkProject(binding,project,0);state.observeRuntime(binding,1,'55','run-1');return {db,state,binding};}
const snapshot={conduit,supervisor:'55',status:'running' as const,runId:'run-1',pending:2,lastStatus:'failed',lastReason:'offline'};
test('owner topic commands are scoped and stop targets captured run exactly once',async()=>{
 const {db,state}=fixture();try {let posts=0;const meter={runtime:async()=>snapshot,stopRun:async(...args:string[])=>{posts++;assert.deepEqual(args,[project,conduit,'55','run-1']);return {stopped:true};}} as unknown as MeterClient;
 const c=new RuntimeControls(state,meter,{} as TelegramTransport,'11');
 state.receive('11',command(1,'/stop',99));state.receive('11',command(2,'/stop',12,22));state.receive('11',command(3,'/stop',12,21,false));state.receive('11',command(4,'/status'));
 state.receive('11',command(5,'/stop'));state.receive('11',command(5,'/stop'));await c.runOnce();await c.runOnce();assert.equal(posts,1);
 const texts=db.prepare('SELECT text FROM telegram_outbox ORDER BY source').all().map(x=>String(x.text));assert.match(texts[0],/Status: running/);assert.match(texts[0],/Meter queued: 2/);assert.doesNotMatch(texts[0],/offline/);assert.match(texts[1],/captured run/);
 }finally{db.close();}
});
test('expired, changed, ambiguous and recovered stops never replay',async()=>{
 const {db,state}=fixture();try {let posts=0;let mode='stale';const meter={runtime:async()=>snapshot,stopRun:async()=>{posts++;if(mode==='stale')throw new MeterApiError(409,'stale_run');throw new Error('timeout');}} as unknown as MeterClient;const c=new RuntimeControls(state,meter,{} as TelegramTransport,'11');
 state.receive('11',command(1,'/stop'));db.prepare('UPDATE telegram_runtime_commands SET created=0').run();await c.runOnce();assert.equal(posts,0);
 state.receive('11',command(2,'/stop'));await c.runOnce();mode='timeout';state.receive('11',command(3,'/stop'));await c.runOnce();await c.runOnce();assert.equal(posts,2);
 state.receive('11',command(4,'/stop'));assert.ok(state.claimRuntime('11',4,1,1));state.recover();await c.runOnce();assert.equal(posts,2);
 const text=db.prepare('SELECT text FROM telegram_outbox ORDER BY source').all().map(x=>String(x.text)).join('\n');assert.match(text,/expired/);assert.match(text,/changed/);assert.match(text,/unknown/);assert.match(text,/restart/);
 }finally{db.close();}
});
test('revocation during status prevents stop and typing; typing obeys 429',async()=>{
 const {db,state,binding}=fixture();try {let release!:()=>void,started!:()=>void;const block=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let posts=0,typings=0;
 const meter={runtime:async()=>{started();await block;return snapshot;},stopRun:async()=>{posts++;}} as unknown as MeterClient;const tg={sendTyping:async()=>{typings++;throw new TelegramRateLimit(20);}} as unknown as TelegramTransport;
 const c=new RuntimeControls(state,meter,tg,'11');state.receive('11',command(1,'/stop'));const pending=c.runOnce();await entered;state.revoke(binding);release();await pending;await c.typingOnce();assert.equal(posts,0);assert.equal(typings,0);
 const next=state.bind('11','12','22',conduit);state.linkProject(next,project,0);const d=new RuntimeControls(state,{runtime:async()=>snapshot} as unknown as MeterClient,tg,'11');await d.typingOnce();await d.typingOnce();assert.equal(typings,1);assert.equal(state.botRateReady('11'),false);
 }finally{db.close();}
});
test('no fresh observation and a changed run fail closed, even if a different run is now active',async()=>{
 const {db,state}=fixture();try {let posts=0;const meter={runtime:async()=>({...snapshot,runId:'run-2'}),stopRun:async()=>{posts++;}} as unknown as MeterClient;const c=new RuntimeControls(state,meter,{} as TelegramTransport,'11');
 state.receive('11',command(1,'/stop'));await c.runOnce();assert.equal(posts,0);assert.match(String(db.prepare('SELECT text FROM telegram_outbox').get()?.text),/changed/);
 db.prepare('UPDATE telegram_runtime_observations SET observed=0').run();state.receive('11',command(2,'/stop'));await c.runOnce();assert.equal(posts,0);
 assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='runtime/11/2'").get()?.text),/No recent/);
 }finally{db.close();}
});
test('typing is periodic only while running, and reports read failures without leaking details',async()=>{
 const {db,state}=fixture();const original=Date.now;try {let now=100000,typing=0,running=true;Date.now=()=>now;
 const meter={runtime:async()=>{if (!running)return {...snapshot,status:'idle',runId:undefined};return snapshot;}} as unknown as MeterClient;
 const c=new RuntimeControls(state,meter,{sendTyping:async()=>{typing++;}} as unknown as TelegramTransport,'11');
 await c.typingOnce();await c.typingOnce();assert.equal(typing,1);now+=4000;await c.typingOnce();assert.equal(typing,2);running=false;now+=4000;await c.typingOnce();assert.equal(typing,2);
 const failed=new RuntimeControls(state,{runtime:async()=>{throw new Error('private backend info');}} as unknown as MeterClient,{} as TelegramTransport,'11');
 state.receive('11',command(1,'/status'));await failed.runOnce();const text=String(db.prepare('SELECT text FROM telegram_outbox').get()?.text);assert.match(text,/Check the Meter connection/);assert.doesNotMatch(text,/private backend/);
 }finally{Date.now=original;db.close();}
});
test('inspection commands require owner, marked bound topic and support bounded pages',async()=>{
 const {db,state}=fixture();try {
  const calls:Array<[string,number]>=[];
  const meter={inspect:async(_p:string,_c:string,section:string,offset:number)=>{calls.push([section,offset]);if(section==='context')return {section,supervisor:'55',tokens:42,window:1000,estimated:true};if(section==='workers')return {section,supervisor:'55',total:11,offset,more:offset===0,items:offset===0?[{id:'101',status:'running',pending:1}]:[{id:'111',status:'idle',pending:0}]};return {section,supervisor:'55',total:2,offset,more:false,items:[{id:'201',mode:'followUp'}]};}} as unknown as MeterClient;
  const c=new RuntimeControls(state,meter,{} as TelegramTransport,'11');
  state.receive('11',command(1,'/workers',99));state.receive('11',command(2,'/queue',12,21,false));state.receive('11',command(3,'/context',12,22));
  state.receive('11',command(4,'/workers'));state.receive('11',command(5,'/workers 10'));state.receive('11',command(6,'/queue 5'));state.receive('11',command(7,'/context'));state.receive('11',command(8,'/queue 1000001'));
  await c.runOnce();assert.deepEqual(calls,[['workers',0],['workers',10],['queue',5],['context',0]]);
  const output=db.prepare('SELECT text FROM telegram_outbox ORDER BY source').all().map(r=>String(r.text));assert.match(output[0],/Next: \/workers 1/);assert.match(output[1],/111: idle/);assert.match(output[2],/201: followUp/);assert.match(output[3],/estimated 42 tokens of 1000/);
 }finally{db.close();}
});

test('typing is topic-scoped and independent across running bindings, with prompt idle rechecks',async()=>{
 const {db,state}=fixture();const original=Date.now;try {
  let now=100000;Date.now=()=>now;
  const other='10000000-0000-4000-8000-000000000003';const second=state.bind('11','12','22',other);state.linkProject(second,project,0);
  let first=false,secondRunning=true;const sent:string[]=[];
  const meter={runtime:async(_p:string,c:string)=>({...snapshot,status:(c===conduit?first:secondRunning)?'running':'idle'})} as unknown as MeterClient;
  const c=new RuntimeControls(state,meter,{sendTyping:async(_chat:string,thread:string)=>{sent.push(thread);}} as unknown as TelegramTransport,'11');
  await c.typingOnce();assert.deepEqual(sent,['22']);first=true;c.admitted(1);now+=500;await c.typingOnce();assert.deepEqual(sent,['22','21']);
  secondRunning=false;now+=3000;await c.typingOnce();assert.deepEqual(sent,['22','21','21']);
  state.revoke(second);now+=3000;await c.typingOnce();assert.deepEqual(sent,['22','21','21','21']);
 }finally{Date.now=original;db.close();}
});

test('shutdown during runtime observation prevents new typing',async()=>{
 const {db,state}=fixture();try {
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let sent=0;
  const c=new RuntimeControls(state,{runtime:async()=>{started();await gate;return snapshot;}} as unknown as MeterClient,{sendTyping:async()=>{sent++;}} as unknown as TelegramTransport,'11');
  const abort=new AbortController();const pending=c.typingOnce(abort.signal);await entered;abort.abort();release();await pending;assert.equal(sent,0);
 }finally{db.close();}
});

test('an older feedback read cannot overwrite a newer control observation',async()=>{
 const {db,state}=fixture();try {
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let reads=0,sent=0;
  const meter={runtime:async()=>{if (++reads===1){started();await gate;return snapshot;}return {...snapshot,runId:'run-2'};}} as unknown as MeterClient;
  const c=new RuntimeControls(state,meter,{sendTyping:async()=>{sent++;}} as unknown as TelegramTransport,'11');
  const pending=c.typingOnce();await entered;state.receive('11',command(1,'/status'));await c.runOnce();release();await pending;
  assert.equal(db.prepare('SELECT target FROM telegram_runtime_observations').get()?.target,'run-2');assert.equal(sent,0);
 }finally{db.close();}
});

test('/status shows model, thinking, estimated context and overlapping queues',async()=>{
 const {db,state}=fixture();try {
  const meter={runtime:async()=>({...snapshot,activity:'using tools',elapsedSeconds:72}),modelPicker:async()=>({supervisor:'55',selection:{model:{provider:'test',modelId:'example'},thinkingLevel:'high'}}),inspect:async()=>({section:'context',supervisor:'55',tokens:234,window:1000,estimated:true})} as unknown as MeterClient;
  state.receive('11',command(1,'/status'));await new RuntimeControls(state,meter,{} as TelegramTransport,'11').runOnce();
  const output=String(db.prepare('SELECT text FROM telegram_outbox').get()?.text);
  assert.match(output,/Status: running/);assert.match(output,/using tools · 1m 12s elapsed/);assert.match(output,/test\/example.*thinking high/);assert.match(output,/estimated 234 tokens \/ 1000/);assert.match(output,/Meter queued: 2.*Relay outstanding: 0.*overlap/);
 }finally{db.close();}
});

test('/status degrades safely when detail reads fail or reference a replacement',async()=>{
 const {db,state}=fixture();try {
  const meter={runtime:async()=>({...snapshot,failure:'secret failure',lastReason:'secret reason'}),modelPicker:async()=>({supervisor:'56',selection:{model:{provider:'private',modelId:'other'},thinkingLevel:'high'}}),inspect:async()=>{throw new Error('private details');}} as unknown as MeterClient;
  state.receive('11',command(1,'/status'));await new RuntimeControls(state,meter,{} as TelegramTransport,'11').runOnce();
  const output=String(db.prepare('SELECT text FROM telegram_outbox').get()?.text);assert.match(output,/Model: unavailable/);assert.match(output,/Context: unavailable/);assert.match(output,/run failed/);assert.doesNotMatch(output,/secret|private|other/);
 }finally{db.close();}
});

test('revocation during status detail reads suppresses the response',async()=>{
 const {db,state,binding}=fixture();try {
  let release!:()=>void,started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
  const meter={runtime:async()=>({...snapshot,activity:'using tools',elapsedSeconds:72}),modelPicker:async()=>{started();await gate;return {supervisor:'55',selection:{model:null,thinkingLevel:'off'}};},inspect:async()=>({section:'context',supervisor:'55',tokens:0,window:null})} as unknown as MeterClient;
  state.receive('11',command(1,'/status'));const pending=new RuntimeControls(state,meter,{} as TelegramTransport,'11').runOnce();await entered;state.revoke(binding);release();await pending;
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_outbox').get()?.n,0);
 }finally{db.close();}
});
test('/codex only reads provider usage for the owner in a bound topic',{timeout:5000},async()=>{
 const {db,state}=fixture();try {
  let reads=0;
  const meter={inspect:async(p:string,c:string,section:string)=>{reads++;assert.deepEqual([p,c,section],[project,conduit,'codex']);return {section,summary:'5h: 80% remaining'};}} as unknown as MeterClient;
  state.receive('11',command(1,'/codex',99));state.receive('11',command(2,'/codex',12,22));state.receive('11',command(3,'/codex'));
  await new RuntimeControls(state,meter,{} as TelegramTransport,'11').runOnce();
  assert.equal(reads,1);assert.equal(db.prepare('SELECT text FROM telegram_outbox').get()?.text,'5h: 80% remaining');
 }finally{db.close();}
});
