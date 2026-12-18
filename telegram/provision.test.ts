import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TelegramState } from "./state.ts";
import { Provisioner, ProvisionNeedsReview, resumeKnownProvision } from "./provision.ts";
import { Relay, type TelegramTransport, type TelegramUpdate } from "./relay.ts";
import { Controls } from "./controls.ts";
import { Bridge } from "./bridge.ts";
import type { MeterClient } from "./meter-client.ts";

const project="10000000-0000-4000-8000-000000000001", conduit="10000000-0000-4000-8000-000000000002";
class FakeTelegram implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  async sendRootOptions(_chat:string,_text:string,_options:Array<{label:string;token:string}>){}

  async sendConfirmation(_chat:string,_thread:string,_text:string,_token:string){}
  async deleteForumTopic(_chat:string,_thread:string){}

  creates:Array<{chat:string;name:string}>=[]; sent:Array<{thread:string;text:string}>=[]; roots:string[]=[];
  fail=false; updates:TelegramUpdate[]=[];
  async getMe(){return {id:11,username:"meter_test_bot",has_topics_enabled:true};}
  async getWebhookInfo(){return {url:""};} async getUpdates(offset:number){return this.updates.filter(u=>u.update_id>=offset);}
  async setMyCommands(){} async sendRoot(_chat:string,text:string){this.roots.push(text);}
  async sendMessage(_chat:string,thread:string,text:string){this.sent.push({thread,text});}
  async createForumTopic(chat:string,name:string){this.creates.push({chat,name});if(this.fail)throw new Error("ambiguous timeout");return {message_thread_id:21};}
}
function meter() {return {describeConduit:async()=>({name:"Investments",active:"1"}),resolveConduit:async()=>"1",outcomeHead:async()=>42} as unknown as MeterClient;}

test("explicit provisioning creates and binds one topic, queues an introduction, and lists a link",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");const tg=new FakeTelegram(), m=meter();
    const prov=new Provisioner(s,m,tg,"11"), id=await prov.create("12",project,conduit);
    assert.deepEqual(tg.creates,[{chat:"12",name:"Investments"}]);
    assert.equal(s.bindings("11")[0].cursor,42);
    assert.equal(s.provisions()[0].state,"bound");
    await assert.rejects(prov.create("12",project,conduit),/already connected/);
    assert.equal(tg.creates.length,1);
    const relay=new Relay("11",s.store(),tg);await relay.deliverOnce();
    assert.equal(tg.sent.length,1);assert.equal(tg.sent[0].thread,"21");assert.match(tg.sent[0].text,/Connected to Investments/);
    tg.updates=[{update_id:1,message:{from:{id:12},chat:{id:12,type:"private"},text:"/list"}}];
    await relay.connect();await relay.pollOnce();await new Controls(s,m,tg,"11").runOnce();
    assert.match(tg.roots[0],/https:\/\/t\.me\/meter_test_bot\/21/);
    s.enqueue(id,1,"private",0,"must not deliver");s.revoke(id);await relay.deliverOnce();
    assert.equal(tg.sent.length,1);
    tg.updates.push({update_id:2,message:{from:{id:12},chat:{id:12,type:"private"},text:"/list"}});
    await relay.pollOnce();await new Controls(s,m,tg,"11").runOnce();
    assert.equal(tg.roots[1],"No connected active Conduits.");
    await assert.rejects(prov.resume(String(s.provisions()[0].id)),/review/);
  } finally {db.close();}
});

test("revoking a new binding cancels its unsent introduction",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");const tg=new FakeTelegram();
    const id=await new Provisioner(s,meter(),tg,"11").create("12",project,conduit);
    s.revoke(id);await new Relay("11",s.store(),tg).deliverOnce();
    assert.deepEqual(tg.sent,[]);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox").get()?.state,"cancelled");
  } finally {db.close();}
});

test("uncertain or interrupted creation persists and never blindly creates another topic",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"meter-provision-")),path=join(dir,"relay.sqlite");let db=new DatabaseSync(path);
  try {
    let s=new TelegramState(db);s.configureOwner("11","12","12");const tg=new FakeTelegram();tg.fail=true;
    let id="";
    await assert.rejects(new Provisioner(s,meter(),tg,"11").create("12",project,conduit),(e:unknown)=>{if(e instanceof ProvisionNeedsReview){id=e.id;return true;}return false;});
    assert.equal(s.provision(id)?.state,"uncertain");db.close();db=new DatabaseSync(path);s=new TelegramState(db);
    tg.fail=false;await assert.rejects(new Provisioner(s,meter(),tg,"11").create("12",project,conduit));
    await assert.rejects(new Bridge(s,meter(),"11").connect("12","21",project,conduit),/unresolved/);
    assert.equal(tg.creates.length,1);assert.equal(s.bindings("11").length,0);
    assert.equal(s.cancelProvision(id),true);await assert.rejects(new Provisioner(s,meter(),tg,"11").create("12",project,conduit));
    assert.equal(tg.creates.length,1);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test("local verified recovery attaches a known topic, and abandon preserves an audit record",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");
    const id=s.beginProvision("11","12",project,conduit,"Investments",42);s.provisionUncertain(id);
    assert.equal(s.repairProvision(id,21),true);
    assert.ok(await resumeKnownProvision(s,meter(),"11",id));
    assert.equal(s.provision(id)?.state,"bound");
    s.revoke(Number(s.provision(id)?.binding));
    const second=s.beginProvision("11","12",project,conduit,"Investments",42);s.provisionUncertain(second);
    assert.equal(s.abandonProvision(second),true);assert.equal(s.provision(second)?.state,"abandoned");
    assert.ok(s.beginProvision("11","12",project,conduit,"Investments",42));
  } finally {db.close();}
});

test("topic support and configured private chat are required before a remote create",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");const tg=new FakeTelegram();
    await assert.rejects(new Provisioner(s,meter(),tg,"11").create("13",project,conduit),/not locally authorized/);
    tg.getMe=async()=>({id:11,username:"meter_test_bot",has_topics_enabled:false});
    await assert.rejects(new Provisioner(s,meter(),tg,"11").create("12",project,conduit),/not enabled/);
    assert.equal(tg.creates.length,0);assert.equal(s.provisions().length,0);
  } finally {db.close();}
});

test("a known created topic can resume without another Telegram call",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");
    const id=s.beginProvision("11","12",project,conduit,"Investments",42);s.provisionCreated(id,21);
    const binding=await resumeKnownProvision(s,meter(),"11",id);
    assert.equal(await resumeKnownProvision(s,meter(),"11",id),binding);
    assert.equal(s.bindings("11").length,1);
  } finally {db.close();}
});

test("cancellation racing topic creation never activates a binding",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");const tg=new FakeTelegram();
    let release!:()=>void, started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    tg.createForumTopic=async()=>{started();await gate;return {message_thread_id:21};};
    const pending=new Provisioner(s,meter(),tg,"11").create("12",project,conduit);await entered;
    const id=String(s.provisions()[0].id);assert.equal(s.cancelProvision(id),true);release();
    await assert.rejects(pending,/review/);assert.equal(s.provision(id)?.thread,"21");assert.equal(s.provision(id)?.state,"cancelled");assert.equal(s.bindings("11").length,0);
  } finally {db.close();}
});
