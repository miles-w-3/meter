import test, { type TestContext } from "node:test";
import { ModelControls } from './model-controls.ts';
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { TelegramState } from "./state.ts";
import { MeterApiError, MeterClient } from "./meter-client.ts";
import { Bridge } from "./bridge.ts";
import { Provisioner } from "./provision.ts";
import { Controls } from "./controls.ts";
import { MobileActions } from "./mobile-actions.ts";
import { RuntimeControls } from "./runtime-controls.ts";
import { Relay, type TelegramTransport, type TelegramUpdate } from "./relay.ts";

class FakeTelegram implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  choices:Array<{label:string;token:string}>=[];
  async sendRootOptions(_chat:string,_text:string,options:Array<{label:string;token:string}>){this.choices=options;}

  confirmation?: {chat:string;thread:string;token:string};
  async sendConfirmation(chat:string,thread:string,_text:string,token:string){this.confirmation={chat,thread,token};}
  async deleteForumTopic(_chat:string,_thread:string){}

  created: Array<{chat:string;name:string}>=[];
  async createForumTopic(chat:string,name:string){this.created.push({chat,name});return {message_thread_id:20+this.created.length};}

  updates: TelegramUpdate[]=[];
  sent: Array<{thread:string;text:string}>=[];
  typing:string[]=[]; async sendTyping(_chat:string,thread:string){this.typing.push(thread);}
  async setMyCommands(){} async sendRoot(_chat:string,_text:string){}
  async getMe(){return {id:11,username:"meter_test_bot",has_topics_enabled:true};} async getWebhookInfo(){return {url:""};}
  async getUpdates(offset:number){return this.updates.filter(x=>x.update_id>=offset);}
  async sendMessage(_chat:string,thread:string,text:string){this.sent.push({thread,text});}
}
function call(socket:string,path:string,method="GET",input?:unknown):Promise<any> {
  return new Promise((resolve,reject)=>{
    const body=input===undefined?undefined:JSON.stringify(input);
    const req=request({socketPath:socket,path,method,headers:body?{"content-type":"application/json","content-length":Buffer.byteLength(body)}:{}},res=>{
      let text="";res.setEncoding("utf8").on("data",c=>text+=c).on("end",()=>{
        if(!res.statusCode || res.statusCode>=300) return reject(new Error(`fixture HTTP ${res.statusCode}: ${text}`));
        resolve(text?JSON.parse(text):undefined);
      });
    }); req.on("error",reject); req.end(body);
  });
}
async function until(fn:()=>Promise<boolean>){for(let i=0;i<150;i++){if(await fn().catch(()=>false)) return; await sleep(50);}throw new Error("fixture timed out");}

// Each scenario gets its own durable daemon, workspace and relay. The only
// simulated boundary is Telegram; no credentials or live polling are needed.
async function fixture(t: TestContext, picker = false) {
  const dir = await mkdtemp(join(tmpdir(), 'meter-telegram-'));
  const home = join(dir, 'home'), socket = join(home, 'workspace.sock');
  const db = new DatabaseSync(join(dir, 'relay.sqlite'));
  const child = spawn(process.execPath, [resolve('server/main.ts')], {
    env: { PATH: process.env.PATH, HOME: dir, METER_HOME: home, PI_PROVIDER: 'fixture',
      PI_TRANSPORT: 'unix', PI_FIXTURE_MODEL_PICKER: picker ? '1' : '0' }, stdio: 'ignore'
  });
  t.after(async () => {
    db.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.kill();
      try { await exited; } finally { clearTimeout(timer); }
    }
    await rm(dir, {recursive:true, force:true});
  });
  await until(async () => !!(await call(socket, '/v1/server')).ready);
  return {socket, db};
}

test("independent bridge routes fake topics through isolated fixture daemon and schedule outcomes",{timeout:30000},async t=>{
  const {socket, db} = await fixture(t);
  const a=await call(socket,"/v1/conduits","POST",{name:"Alpha"});
  const b=await call(socket,"/v1/conduits","POST",{name:"Beta"});
  const state=new TelegramState(db);state.configureOwner("11","12","12");
  const meter=new MeterClient(socket),bridge=new Bridge(state,meter,"11"),tg=new FakeTelegram(),relay=new Relay("11",state.store(),tg);
  const preview=await meter.previewConduit(a.id,a.conduit.id);
  assert.equal(preview.name,"Alpha");assert.equal((preview.model as {provider:string}).provider,"faux");assert.equal(preview.thinkingLevel,"off");
  const layoutBefore=await call(socket,"/v1/workspaces/test");
  await new Provisioner(state,meter,tg,"11").create("12",a.id,a.conduit.id);
  assert.deepEqual(tg.created,[{chat:"12",name:"Alpha"}]);
  assert.deepEqual(await call(socket,"/v1/workspaces/test"),layoutBefore);
  assert.ok((await call(socket,"/v1/catalog")).projects.some((p:{id:string})=>p.id===a.id));
  await relay.deliverOnce();assert.match(tg.sent[0].text,/Connected to Alpha/);tg.sent=[];
  await relay.connect();
  tg.updates=[{update_id:1,message:{from:{id:12},chat:{id:12,type:"private"},text:"/connect"}}];
  await relay.pollOnce();await new Controls(state,meter,tg,"11").runOnce();
  const beta=tg.choices.find(choice=>choice.label==="Beta");assert.ok(beta);
  assert.equal(tg.created.length,1,"catalog display must not create a topic");
  tg.updates.push({update_id:2,callback_query:{from:{id:12},message:{chat:{id:12,type:"private"}},data:beta.token}});
  await relay.pollOnce();await new MobileActions(state,tg,"11",meter).runOnce();
  assert.deepEqual(tg.created[1],{chat:"12",name:"Beta"});
  assert.deepEqual(await call(socket,"/v1/workspaces/test"),layoutBefore);
  await relay.deliverOnce();tg.sent=[];
  tg.updates.push({update_id:3,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:21,is_topic_message:true,text:"hello alpha"}},
    {update_id:4,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:22,is_topic_message:true,text:"hello beta"}},
    {update_id:5,message:{from:{id:99},chat:{id:12,type:"private"},message_thread_id:21,is_topic_message:true,text:"unauthorized"}});
  await relay.pollOnce();await bridge.dispatchOnce();
  await until(async()=>{await bridge.dispatchOnce();return state.work("11").length===0;});
  await relay.deliverOnce();assert.deepEqual(tg.sent.map(x=>x.thread).sort(),["21","22"]);
  const entriesA=await call(socket,`/v1/conversations/${a.conduit.active}/entries`);
  assert.equal(entriesA.entries.filter((e:{kind:string;text:string})=>e.kind==="pi.user" && e.text.includes("hello alpha")).length,1);
  // Simulate a crash after Meter commits but before the relay stores its receipt.
  tg.updates.push({update_id:6,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:21,is_topic_message:true,text:"retry after replacement"}});
  await relay.pollOnce();
  await meter.submitRequest(a.id,"client/11/6","retry after replacement");
  await until(async()=>(await meter.requestResult(a.id,"client/11/6")).status==="done");
  const replaced=await call(socket,"/v1/conduits","PUT",{action:"replace",expected:a.conduit.active,projectId:a.id});
  await bridge.dispatchOnce(); await relay.deliverOnce();
  assert.equal((await call(socket,`/v1/conversations/${a.conduit.active}/entries`)).entries.filter((e:{text:string})=>e.text.includes("retry after replacement")).length,1);
  assert.equal((await call(socket,`/v1/conversations/${replaced.conduit.active}/entries`)).entries.length,0);
  const item=(await call(socket,"/v1/schedules","POST",{action:"create",target:replaced.conduit.active,spec:{name:"Check",text:"reminder alpha",kind:"reminder",start:"2027-01-01T00:00",zone:"UTC",repeat:"once",lifetime:"persistent"}})).items[0];
  await call(socket,"/v1/schedules","POST",{action:"run",id:item.id,revision:item.revision,confirm:true});
  await until(async()=>{await bridge.schedulesOnce();await relay.deliverOnce();return tg.sent.some(x=>x.text==="reminder alpha");});
  assert.equal(tg.sent.find(x=>x.text==="reminder alpha")?.thread,"21");
  // Telegram's service message is the only evidence used for manual onboarding.
  tg.updates.push({update_id:7,message:{message_id:77,message_thread_id:77,is_topic_message:true,from:{id:12},chat:{id:12,type:'private'},forum_topic_created:{name:'Research'}}},
    {update_id:8,message:{message_thread_id:77,is_topic_message:true,from:{id:12},chat:{id:12,type:'private'},text:'do not submit'}});
  await relay.pollOnce();const actions=new MobileActions(state,tg,'11',meter);await actions.runOnce();
  assert.equal(tg.confirmation?.thread,'77');assert.equal(tg.created.length,2);
  tg.updates.push({update_id:9,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:77},data:tg.confirmation!.token}});
  await relay.pollOnce();await actions.runOnce();await actions.runOnce();
  const manual=state.bindings('11').find(b=>b.thread==='77');assert.ok(manual);assert.equal(tg.created.length,2);
  assert.equal((await call(socket,`/v1/conversations/${await meter.resolveConduit(manual.project,manual.conduit)}/entries`)).entries.length,0);
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nm0AAAAAASUVORK5CYII=';
  await assert.rejects(meter.submitRequest(manual.project,'integration-image-1','describe image',[{mimeType:'image/png',data:'bm90cG5n'}]),(error:unknown)=>error instanceof Error && 'code' in error && error.code==='invalid_image');
  const image=await meter.submitRequest(manual.project,'integration-image-1','describe image',[{mimeType:'image/png',data:png}]);
  assert.deepEqual(await meter.submitRequest(manual.project,'integration-image-1','describe image',[{mimeType:'image/png',data:png}]),image);
  await assert.rejects(meter.submitRequest(manual.project,'integration-image-1','changed',[{mimeType:'image/png',data:png}]));
  await until(async()=>(await meter.requestResult(manual.project,'integration-image-1')).status==='done');
  const imageEntries=(await call(socket,`/v1/conversations/${image.conversation}/entries`)).entries;
  assert.equal(imageEntries.filter((e:{text:string})=>e.text.includes('describe image')).length,1);

  await meter.submitRequest(manual.project,'integration-progress-1','fixture:slow');
  let progress='';await until(async()=>{const value=await meter.requestResult(manual.project,'integration-progress-1');if(value.progress) progress=value.progress.text;return !!progress;});
  assert.ok(progress.includes('streamed model output'));
  await until(async()=>(await meter.requestResult(manual.project,'integration-progress-1')).status==='done');

  const manualProject=await call(socket,`/v1/conduits/${manual.project}`);
  assert.equal(manualProject.conduit.mode,'automatic');
  const workerCommand='fixture:session_create '+JSON.stringify({requestId:'fixture-worker-1',cwd:manualProject.cwd,model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'});
  await meter.submitRequest(manual.project,'integration-create-worker',workerCommand);
  await until(async()=>(await meter.requestResult(manual.project,'integration-create-worker')).status==='done');
  const workersBefore=await meter.inspect(manual.project,manual.conduit,'workers');assert.equal(workersBefore.section,'workers');if(workersBefore.section!=='workers') throw new Error('bad worker view');assert.equal(workersBefore.total,1);

  // The backend fences stop against both the active supervisor and exact run.
  await meter.submitRequest(manual.project,'integration-stop-1','fixture:tool-clock');
  await until(async()=>(await meter.runtime(manual.project,manual.conduit)).status==='running');
  const running=await meter.runtime(manual.project,manual.conduit);assert.ok(running.runId);
  await assert.rejects(meter.stopRun(manual.project,manual.conduit,running.supervisor,'wrong-run'));
  const runtimeControls=new RuntimeControls(state,meter,tg,'11');await runtimeControls.typingOnce();assert.ok(tg.typing.includes('77'));
  tg.updates.push({update_id:10,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:77,is_topic_message:true,text:'/status'}},
    {update_id:11,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:77,is_topic_message:true,text:'/stop'}});
  await relay.pollOnce();await runtimeControls.runOnce();await relay.deliverOnce();
  assert.ok(tg.sent.some(m=>m.thread==='77' && m.text.includes('Status: running')));
  assert.ok(tg.sent.some(m=>m.thread==='77' && m.text.includes('Stop requested')));
  await until(async()=>(await meter.runtime(manual.project,manual.conduit)).status!=='running');
  await assert.rejects(meter.stopRun(manual.project,manual.conduit,running.supervisor,running.runId!));
  tg.updates.push({update_id:12,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:77,is_topic_message:true,text:'/replace'}});
  await relay.pollOnce();await runtimeControls.runOnce();
  let confirm=tg.choices.find(c=>c.label==='Replace');assert.ok(confirm);assert.ok(tg.choices.some(c=>c.label==='Cancel'));
  await meter.submitRequest(manual.project,'replacement-race','fixture:tool-clock');
  await until(async()=>(await meter.runtime(manual.project,manual.conduit)).status==='running');
  tg.updates.push({update_id:13,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:77},data:confirm.token}});
  await relay.pollOnce();await runtimeControls.runOnce();await relay.deliverOnce();
  assert.equal((await call(socket,`/v1/conduits/${manual.project}`)).conduit.active,running.supervisor);
  assert.ok(tg.sent.some(m=>m.thread==='77' && m.text.includes('rejected') && m.text.includes('busy')));
  const race=await meter.runtime(manual.project,manual.conduit);assert.ok(race.runId);await meter.stopRun(manual.project,manual.conduit,race.supervisor,race.runId);
  await until(async()=>(await meter.runtime(manual.project,manual.conduit)).status!=='running');
  tg.updates.push({update_id:14,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:77,is_topic_message:true,text:'/replace'}});
  await relay.pollOnce();await runtimeControls.runOnce();confirm=tg.choices.find(c=>c.label==='Replace');assert.ok(confirm);
  tg.updates.push({update_id:15,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:77},data:confirm.token}});
  await relay.pollOnce();await runtimeControls.runOnce();await relay.deliverOnce();
  const changed=await call(socket,`/v1/conduits/${manual.project}`);assert.notEqual(changed.conduit.active,running.supervisor);
  const workersAfter=await meter.inspect(manual.project,manual.conduit,'workers');assert.equal(workersAfter.section,'workers');if(workersAfter.section!=='workers') throw new Error('bad worker view');assert.deepEqual(workersAfter.items.map(w=>w.id),workersBefore.items.map(w=>w.id));
  assert.ok((await call(socket,`/v1/conversations/${running.supervisor}/entries`)).entries.some((e:{text:string})=>e.text.includes('describe image')));
  await assert.rejects(meter.replaceConduit(manual.project,manual.conduit,running.supervisor));
  await assert.rejects(meter.stopRun(manual.project,manual.conduit,running.supervisor,running.runId!));

  // A worker wakes the supervisor independently of direct requests. Only its
  // final reply is delivered, once, to the original topic after replacement.
  const sentBefore=tg.sent.length;
  await meter.submit(workersAfter.items[0].id,'worker-wakeup','Finish the delegated task');
  await until(async()=>{
    await bridge.schedulesOnce();await relay.deliverOnce();
    return tg.sent.length>sentBefore;
  });
  await bridge.schedulesOnce();await relay.deliverOnce();
  const replies=await meter.describeConduit(manual.project,manual.conduit,0);
  assert.equal(replies.replies?.length,1);
  assert.deepEqual(tg.sent.slice(sentBefore),[{thread:'77',text:replies.replies![0].text}]);

  state.revoke(manual.id);
  await bridge.connect('12','78',manual.project,manual.conduit);
  await bridge.schedulesOnce();await relay.deliverOnce();
  assert.equal(tg.sent.length,sentBefore+1,'reconnecting must not replay earlier supervisor replies');

  const inspectProject=await call(socket,'/v1/conduits','POST',{name:'Inspection'});
  await meter.submitRequest(inspectProject.id,'inspect-running','fixture:tool-clock');
  await until(async()=>(await meter.runtime(inspectProject.id,inspectProject.conduit.id)).status==='running');
  for(let n=0;n<11;n++) await meter.submitRequest(inspectProject.id,`inspect-queue-${n}`,`private queued body ${n}`);
  const first=await meter.inspect(inspectProject.id,inspectProject.conduit.id,'queue',0);
  assert.equal(first.section,'queue');if(first.section!=='queue') throw new Error('bad inspection');
  assert.equal(first.total,11);assert.equal(first.items.length,10);assert.equal(first.more,true);assert.doesNotMatch(JSON.stringify(first),/private queued body/);
  const second=await meter.inspect(inspectProject.id,inspectProject.conduit.id,'queue',10);
  assert.equal(second.section,'queue');if(second.section!=='queue') throw new Error('bad inspection');assert.equal(second.items.length,1);assert.equal(second.more,false);
  const contextInfo=await meter.inspect(inspectProject.id,inspectProject.conduit.id,'context');assert.equal(contextInfo.section,'context');if(contextInfo.section==='context') assert.equal(contextInfo.estimated,true);
  const workerInfo=await meter.inspect(inspectProject.id,inspectProject.conduit.id,'workers');assert.equal(workerInfo.section,'workers');if(workerInfo.section==='workers') assert.equal(workerInfo.total,0);
  await assert.rejects(meter.inspect(inspectProject.id,manual.conduit,'queue'));


});

test('null-selection recovery permits /model despite an unadmitted turn and then retries it',{timeout:12000},async t=>{
  const {socket,db} = await fixture(t, true);
  await call(socket,'/v1/settings/defaults','PUT',{model:null,thinkingLevel:null});
  const p=await call(socket,'/v1/conduits','POST',{name:'No default'}),meter=new MeterClient(socket),s=new TelegramState(db);
  s.configureOwner('11','12','12');const binding=s.bind('11','12','21',p.conduit.id);s.linkProject(binding,p.id,0);
  const snapshot=await meter.modelPicker(p.id,p.conduit.id);assert.deepEqual(snapshot.selection,{model:null,thinkingLevel:'off'});
  let buttons:Array<{label:string;token:string}>=[],pickerText='';
  const tg={sendRootOptions:async(_chat:string,text:string,options:typeof buttons)=>{pickerText=text;buttons=options;}} as unknown as TelegramTransport;
  const actions=new ModelControls(s,meter,tg,'11'),bridge=new Bridge(s,meter,'11');
  const msg=(update_id:number,text:string)=>s.receive('11',{update_id,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,text}});
  const tap=(update_id:number,token:string)=>s.receive('11',{update_id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:21},data:token}});
  msg(1,'hello');await assert.rejects(bridge.dispatchOnce());assert.equal(s.localQueued(binding,1),1);
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='dispatch-wait/11/1'").get()?.text),/\/model/);
  msg(2,'/model');await actions.runOnce();assert.match(pickerText,/Current: none/);
  tap(3,buttons.find(b=>b.label==='faux/faux-1')!.token);await actions.runOnce();
  tap(4,buttons.find(b=>b.label==='off')!.token);await actions.runOnce();
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/4'").get()?.text),/changed in place/);
  assert.deepEqual((await meter.modelPicker(p.id,p.conduit.id)).selection,{model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'});
  await bridge.dispatchOnce();assert.equal(db.prepare('SELECT state FROM telegram_requests WHERE update_id=1').get()?.state,'accepted');
});

test('fixture daemon model picker applies in place and fences busy, CAS, unavailable and stale callbacks',{timeout:12000},async t=>{
  const {socket,db} = await fixture(t, true);
  const p=await call(socket,'/v1/conduits','POST',{name:'Model fixture'}),meter=new MeterClient(socket),s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21',p.conduit.id);s.linkProject(binding,p.id,0);
  let buttons:Array<{label:string;token:string}>=[];const tg={sendRootOptions:async(_chat:string,_text:string,options:typeof buttons,thread:string)=>{assert.equal(thread,'21');buttons=options;}} as unknown as TelegramTransport;
  const actions=new ModelControls(s,meter,tg,'11');const command=(update_id:number)=>s.receive('11',{update_id,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,text:'/model'}});
  const tap=(update_id:number,token:string)=>s.receive('11',{update_id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:21},data:token}});
  const before=await meter.modelPicker(p.id,p.conduit.id);assert.equal(before.supervisor,p.conduit.active);assert.ok(before.models.some(m=>m.provider==='faux'&&m.modelId==='faux-2'));
  command(1);await actions.runOnce();assert.ok(buttons.some(b=>b.label==='faux/faux-2'));tap(2,buttons.find(b=>b.label==='faux/faux-2')!.token);await actions.runOnce();assert.ok(buttons.some(b=>b.label==='high'));assert.ok(!buttons.some(b=>b.label==='xhigh'));tap(3,buttons.find(b=>b.label==='high')!.token);await actions.runOnce();
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/3'").get()?.text),/changed in place/);const after=await meter.modelPicker(p.id,p.conduit.id);assert.equal(after.supervisor,before.supervisor);assert.deepEqual(after.selection,{model:{provider:'faux',modelId:'faux-2'},thinkingLevel:'high'});
  command(4);await actions.runOnce();tap(5,buttons.find(b=>b.label==='faux/faux-1')!.token);await actions.runOnce();const selectionStale=buttons.find(b=>b.label==='off')!.token;
  await meter.changeConduitModel(p.id,{conduit:p.conduit.id,supervisor:before.supervisor,expected:after.selection,model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'});
  tap(6,selectionStale);await actions.runOnce();assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/6'").get()?.text),/selection changed elsewhere/);
  const current=await meter.modelPicker(p.id,p.conduit.id);
  const data={conduit:p.conduit.id,supervisor:before.supervisor,expected:current.selection,model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'};
  await assert.rejects(meter.changeConduitModel(p.id,{...data,expected:{model:null,thinkingLevel:'off'}}),(e:unknown)=>e instanceof MeterApiError && e.code==='selection_conflict');
  await assert.rejects(meter.changeConduitModel(p.id,{...data,model:{provider:'missing',modelId:'nope'}}),(e:unknown)=>e instanceof MeterApiError && e.code==='model_unavailable');
  await meter.submitRequest(p.id,'model-busy-fixture','fixture:tool-clock');await until(async()=>(await meter.runtime(p.id,p.conduit.id)).status==='running');
  await assert.rejects(meter.changeConduitModel(p.id,data),(e:unknown)=>e instanceof MeterApiError && e.code==='busy');
  const run=await meter.runtime(p.id,p.conduit.id);assert.ok(run.runId);await meter.stopRun(p.id,p.conduit.id,run.supervisor,run.runId);await until(async()=>(await meter.runtime(p.id,p.conduit.id)).status!=='running');
  command(7);await actions.runOnce();tap(8,buttons[0].token);await actions.runOnce();const stale=buttons[0].token;
  const replaced=await meter.replaceConduit(p.id,p.conduit.id,before.supervisor);assert.notEqual(replaced.conduit?.active,before.supervisor);tap(9,stale);await actions.runOnce();
  assert.match(String(db.prepare("SELECT text FROM telegram_outbox WHERE source='model/11/9'").get()?.text),/changed/);assert.equal((await meter.modelPicker(p.id,p.conduit.id)).supervisor,replaced.conduit?.active);
});

const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDOooor70/TD//Z','base64');
test('a photo and a document each reach Meter once with their captions', {timeout:12000}, async t => {
  const {socket, db} = await fixture(t);
  const project = await call(socket, '/v1/conduits', 'POST', {name:'Inbound'});
  const state = new TelegramState(db);
  state.configureOwner('11','12','12');
  state.linkProject(state.bind('11','12','21',project.conduit.id), project.id, 0);
  const msg = {from:{id:12}, chat:{id:12,type:'private'}, message_thread_id:21, is_topic_message:true};
  const doc = Buffer.from('fixture text document');
  state.receive('11',{update_id:1,message:{...msg,photo:[{file_id:'p',file_size:jpeg.length}],caption:'photo caption'}});
  state.receive('11',{update_id:2,message:{...msg,document:{file_id:'d',file_size:doc.length,mime_type:'text/plain'},caption:'document caption'}});
  const bridge = new Bridge(state, new MeterClient(socket), '11', undefined, {
    async downloadMedia(id) { return id === 'p' ? jpeg : doc; }
  });
  await until(async () => { await bridge.dispatchOnce(); return state.work('11').length === 0; });
  await bridge.dispatchOnce();
  const path = `/v1/conversations/${project.conduit.active}/entries`;
  const entries = (await call(socket,path)).entries as Array<{kind:string; text:string; id:string}>;
  const turns = entries.filter(e => e.kind === 'pi.user');
  assert.equal(turns.length, 2);
  const photo = turns.find(e => e.text === 'photo caption');
  assert.ok(photo);
  assert.deepEqual((await call(socket, `${path}/${photo.id}/images`)).images,
    [{mimeType:'image/jpeg', data:jpeg.toString('base64')}]);
  assert.ok(turns.some(e => e.text.includes('document caption')));
  assert.deepEqual(state.documentCleanup('11'), []);
});
