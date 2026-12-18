import test from "node:test";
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
import { MeterClient } from "./meter-client.ts";
import { Bridge } from "./bridge.ts";
import { Provisioner } from "./provision.ts";
import { Controls } from "./controls.ts";
import { MobileActions } from "./mobile-actions.ts";
import { Relay, type TelegramTransport, type TelegramUpdate } from "./relay.ts";

class FakeTelegram implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  choices:Array<{label:string;token:string}>=[];
  async sendRootOptions(_chat:string,_text:string,options:Array<{label:string;token:string}>){this.choices=options;}

  async sendConfirmation(_chat:string,_thread:string,_text:string,_token:string){}
  async deleteForumTopic(_chat:string,_thread:string){}

  created: Array<{chat:string;name:string}>=[];
  async createForumTopic(chat:string,name:string){this.created.push({chat,name});return {message_thread_id:20+this.created.length};}

  updates: TelegramUpdate[]=[];
  sent: Array<{thread:string;text:string}>=[];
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

test("independent bridge routes fake topics through isolated fixture daemon and schedule outcomes",{timeout:30000},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"meter-relay-integration-"));
  const home=join(dir,"home"),socket=join(home,"workspace.sock");
  const child=spawn(process.execPath,[resolve("server/main.ts")],{env:{PATH:process.env.PATH ?? "/usr/bin:/bin",HOME:dir,METER_HOME:home,PI_PROVIDER:"fixture",PI_TRANSPORT:"unix"},stdio:"ignore"});
  const db=new DatabaseSync(join(dir,"relay.sqlite"));
  try {
    await until(async()=>!!(await call(socket,"/v1/server")).ready);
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
    tg.updates.push({update_id:3,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:21,text:"hello alpha"}},
      {update_id:4,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:22,text:"hello beta"}},
      {update_id:5,message:{from:{id:99},chat:{id:12,type:"private"},message_thread_id:21,text:"unauthorized"}});
    await relay.pollOnce();await bridge.dispatchOnce();
    await until(async()=>{await bridge.dispatchOnce();return state.work("11").length===0;});
    await relay.deliverOnce();assert.deepEqual(tg.sent.map(x=>x.thread).sort(),["21","22"]);
    const entriesA=await call(socket,`/v1/conversations/${a.conduit.active}/entries`);
    assert.equal(entriesA.entries.filter((e:{kind:string;text:string})=>e.kind==="pi.user" && e.text.includes("hello alpha")).length,1);
    // Simulate a crash after Meter commits but before the relay stores its receipt.
    tg.updates.push({update_id:6,message:{from:{id:12},chat:{id:12,type:"private"},message_thread_id:21,text:"retry after replacement"}});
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
  } finally { db.close(); child.kill(); await once(child,"exit").catch(()=>{}); await rm(dir,{recursive:true,force:true}); }
});
