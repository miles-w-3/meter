import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { RuntimeControls } from './runtime-controls.ts';
import { MeterApiError, type MeterClient } from './meter-client.ts';
import { type TelegramTransport, type TelegramUpdate } from './relay.ts';
import { Bridge } from './bridge.ts';

const project='10000000-0000-4000-8000-000000000001',conduit='10000000-0000-4000-8000-000000000002';
const command=(n:number,from=12,thread=21,topic=true):TelegramUpdate=>({update_id:n,message:{from:{id:from},chat:{id:12,type:'private'},message_thread_id:thread,is_topic_message:topic,text:'/replace'}});
const tap=(n:number,token:string,from=12,thread=21):TelegramUpdate=>({update_id:n,callback_query:{from:{id:from},message:{chat:{id:12,type:'private'},message_thread_id:thread},data:token}});
function setup(){const db=new DatabaseSync(':memory:'),s=new TelegramState(db);s.configureOwner('11','12','12');const b=s.bind('11','12','21',conduit);s.linkProject(b,project,0);return {db,s,b};}
function fake(){let options:Array<{label:string;token:string}>=[],posts=0;let busy=false,fail='';
 const tg={sendRootOptions:async(_c:string,_t:string,o:typeof options,thread:string)=>{assert.equal(thread,'21');options=o;}} as unknown as TelegramTransport;
 const meter={runtime:async()=>({conduit,supervisor:'55',status:busy?'running':'idle',pending:0}),replaceConduit:async(p:string,c:string,id:string)=>{posts++;assert.deepEqual([p,c,id],[project,conduit,'55']);if(fail==='busy')throw new MeterApiError(409,'busy');if(fail)throw Error('timeout');}} as unknown as MeterClient;
 return {tg,meter,get options(){return options;},get posts(){return posts;},set busy(v:boolean){busy=v;},set fail(v:string){fail=v;}};
}
test('replacement needs owner/topic confirmation, supports cancellation and rejects replay',async()=>{
 const {db,s}=setup(),f=fake(),r=new RuntimeControls(s,f.meter,f.tg,'11');try {
  s.receive('11',command(1,99));s.receive('11',command(2,12,22));s.receive('11',command(3,12,21,false));await r.runOnce();assert.equal(f.options.length,0);
  s.receive('11',command(4));await r.runOnce();assert.equal(f.options.length,2);const [yes,no]=f.options;
  s.receive('11',tap(5,yes.token,99));s.receive('11',tap(6,yes.token,12,22));await r.runOnce();assert.equal(f.posts,0);
  s.receive('11',tap(7,no.token));s.receive('11',tap(8,yes.token));await r.runOnce();assert.equal(f.posts,0);assert.match(String(db.prepare('SELECT text FROM telegram_outbox').get()?.text),/cancelled/);
  s.receive('11',command(9));await r.runOnce();const ok=f.options[0].token;s.receive('11',tap(10,ok));s.receive('11',tap(11,ok));await r.runOnce();await r.runOnce();assert.equal(f.posts,1);
 }finally{db.close();}
});
test('busy, stale revision and ambiguous operations do not blindly retry',async()=>{
 const {db,s,b}=setup(),f=fake(),r=new RuntimeControls(s,f.meter,f.tg,'11');try {
  f.busy=true;s.receive('11',command(1));await r.runOnce();assert.equal(f.options.length,0);assert.match(String(db.prepare('SELECT text FROM telegram_outbox').get()?.text),/idle/);
  f.busy=false;s.receive('11',command(2));await r.runOnce();const stale=f.options[0].token;s.revoke(b);s.receive('11',tap(3,stale));await r.runOnce();assert.equal(f.posts,0);
 }finally{db.close();}
 const g=setup(),h=fake(),x=new RuntimeControls(g.s,h.meter,h.tg,'11');try {
  g.s.receive('11',command(1));await x.runOnce();g.s.receive('11',tap(2,h.options[0].token));h.fail='timeout';await x.runOnce();g.s.recover();await x.runOnce();assert.equal(h.posts,1);
  assert.match(String(g.db.prepare("SELECT text FROM telegram_outbox WHERE source='replace/11/1'").get()?.text),/unknown/);
 }finally{g.db.close();}
});
test('cancel wins before claim; expired buttons and interrupted apply do not start new attempts',async()=>{
 const {db,s,b}=setup(),f=fake(),r=new RuntimeControls(s,f.meter,f.tg,'11');try {
  s.receive('11',command(1));await r.runOnce();let [yes,no]=f.options;
  s.receive('11',tap(2,yes.token));s.receive('11',tap(3,no.token));await r.runOnce();assert.equal(f.posts,0);
  s.receive('11',command(4));await r.runOnce();[yes]=f.options;db.prepare('UPDATE telegram_replacements SET expires=0 WHERE update_id=4').run();s.receive('11',tap(5,yes.token));await r.runOnce();assert.equal(f.posts,0);
  s.receive('11',command(6));await r.runOnce();[yes]=f.options;s.receive('11',tap(7,yes.token));assert.ok(s.claimReplacement('11',6,b,1));s.recover();await r.runOnce();assert.equal(f.posts,0);
  assert.equal(db.prepare('SELECT state FROM telegram_replacements WHERE update_id=6').get()?.state,'uncertain');
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='replace/11/6'").get()?.text),/unknown after restart/);
 }finally{db.close();}
});

function fixture(){const db=new DatabaseSync(':memory:'),s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21',conduit);s.linkProject(binding,project,0);return{db,s,binding};}
const text=(update_id:number,thread:number|undefined,value:string,marker?:boolean):TelegramUpdate=>({update_id,message:{from:{id:12},chat:{id:12,type:'private'},...(thread===undefined?{}:{message_thread_id:thread}),...(marker===undefined?{}:{is_topic_message:marker}),text:value}});
const confirm=(update_id:number,data:string,thread=21):TelegramUpdate=>({update_id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:thread},data}});

test('replacement fence rejects concurrent input and unknown outcome until explicit review',{timeout:5000},async()=>{
 for(const fail of [false,true]) {
  const {db,s,binding}=fixture();try {
   let options:Array<{label:string;token:string}>=[],start!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>start=r),gate=new Promise<void>(r=>release=r);let supervisor='old',submissions:string[]=[];
   const meter={runtime:async()=>({supervisor:'55',status:'idle',pending:0}),replaceConduit:async()=>{start();await gate;if(fail)throw Error('timeout');supervisor='new';},resolveConduit:async()=>supervisor,submitRequest:async(_p:string,_key:string,body:string)=>{submissions.push(`${supervisor}:${body}`);},requestResult:async()=>({status:'done',answer:'ok'})} as unknown as MeterClient;
   const tg={sendRootOptions:async(_c:string,_t:string,o:typeof options)=>{options=o;}} as unknown as TelegramTransport;const actions=new RuntimeControls(s,meter,tg,'11');
   s.receive('11',text(1,21,'/replace'));await actions.runOnce();s.receive('11',confirm(2,options[0].token));const pending=actions.runOnce();await entered;
   assert.equal(s.replacementFenced(binding,1),true);s.receive('11',text(3,21,'during POST'));assert.equal(s.work('11').length,0);assert.equal(s.accept('11','12','21',99,'direct'),false);
   release();await pending;
   if(fail){assert.equal(s.replacementFenced(binding,1),true);s.receive('11',text(4,21,'after unknown'));assert.equal(s.work('11').length,0);assert.ok(s.resolveReplacement('11',1));}
   else assert.equal(s.replacementFenced(binding,1),false);
   s.receive('11',text(5,21,'after review'));await new Bridge(s,meter,'11').dispatchOnce();assert.deepEqual(submissions,[`${fail?'old':'new'}:after review`]);
   assert.match(db.prepare("SELECT text FROM telegram_outbox WHERE source='replacement-fence/11/3'").get()!.text as string,/not accepted/);
  }finally{db.close();}
 }
});

test('queued message before replacement claim cancels attempt atomically',{timeout:5000},async()=>{
 const {db,s}=fixture();try{let options:Array<{label:string;token:string}>=[],posts=0;const tg={sendRootOptions:async(_c:string,_t:string,o:typeof options)=>{options=o;}} as unknown as TelegramTransport;
 const meter={runtime:async()=>({supervisor:'55',status:'idle',pending:0}),replaceConduit:async()=>{posts++;}} as unknown as MeterClient;const a=new RuntimeControls(s,meter,tg,'11');
 s.receive('11',text(1,21,'/replace'));await a.runOnce();s.receive('11',confirm(2,options[0].token));s.receive('11',text(3,21,'before claim'));await a.runOnce();assert.equal(posts,0);assert.equal(s.work('11')[0].text,'before claim');assert.equal(db.prepare('SELECT state FROM telegram_replacements').get()?.state,'cancelled');
 }finally{db.close();}
});

test('revocation cannot bypass an in-flight replacement fence through rebinding',{timeout:5000},async()=>{
 const {db,s,binding}=fixture();try {let options:Array<{label:string;token:string}>=[],started!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
 const tg={sendRootOptions:async(_c:string,_t:string,o:typeof options)=>{options=o;}} as unknown as TelegramTransport;const meter={runtime:async()=>({supervisor:'55',status:'idle',pending:0}),replaceConduit:async()=>{started();await gate;throw Error('timeout');}} as unknown as MeterClient;const a=new RuntimeControls(s,meter,tg,'11');
 s.receive('11',text(1,21,'/replace'));await a.runOnce();s.receive('11',confirm(2,options[0].token));const run=a.runOnce();await entered;s.revoke(binding);
 assert.throws(()=>s.bind('11','12','22',conduit),/review/);assert.throws(()=>s.bind('11','12','21','different'),/review/);release();await run;
 assert.throws(()=>s.bind('11','12','22',conduit),/review/);assert.ok(s.resolveReplacement('11',1));assert.ok(s.bind('11','12','22',conduit));
 }finally{db.close();}
});
