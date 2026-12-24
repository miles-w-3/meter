import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramState } from "./state.ts";
import { Bridge } from "./bridge.ts";
import { Controls } from "./controls.ts";
import { Relay, TelegramRateLimit, type TelegramTransport, type TelegramUpdate } from "./relay.ts";
import type { MeterClient } from "./meter-client.ts";

class Fake implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  async sendRootOptions(_chat:string,_text:string,_options:Array<{label:string;token:string}>){}

  async sendConfirmation(_chat:string,_thread:string,_text:string,_token:string){}
  async deleteForumTopic(_chat:string,_thread:string){}

  async createForumTopic(_chat:string,_name:string):Promise<{message_thread_id:number}>{throw new Error("not implemented");}

  updates: TelegramUpdate[]=[]; roots:string[]=[]; sent:string[]=[]; commands=0; limited=false;
  async getMe(){return {id:11};} async getWebhookInfo(){return {url:""};}
  async getUpdates(offset:number){return this.updates.filter(u=>u.update_id>=offset);}
  async setMyCommands(){this.commands++;} async sendRoot(_chat:string,text:string){this.roots.push(text);}
  async sendMessage(_chat:string,_thread:string,text:string){if(this.limited)throw new TelegramRateLimit(5);this.sent.push(text);}
}
const project="10000000-0000-4000-8000-000000000001", conduit="10000000-0000-4000-8000-000000000002";
function root(id:number,from:number,chat:number,text:string):TelegramUpdate{return {update_id:id,message:{from:{id:from},chat:{id:chat,type:"private"},text}};}

test("owner-only root commands are durable, registered, deduplicated, and exclude revoked topics",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");
    const a=s.bind("11","12","21",conduit);s.linkProject(a,project,0);
    const fake=new Fake(),relay=new Relay("11",s.store(),fake);
    const meter={describeConduit:async()=>({name:"Personal",active:"1"})} as unknown as MeterClient;
    const controls=new Controls(s,meter,fake,"11");
    fake.updates=[root(1,99,12,"/start"),root(2,12,12,"/start"),root(3,12,12,"/help"),root(4,12,12,"/list"),root(5,12,13,"/list")];
    await relay.connect();await relay.pollOnce();await relay.pollOnce();
    assert.equal(fake.commands,1); assert.equal(s.controls("11").length,3);
    await controls.runOnce();await controls.runOnce();
    assert.equal(fake.roots.length,3);assert.match(fake.roots[1],/\/codex[\s\S]*\/thinking/);assert.match(fake.roots[2],/Personal — topic 21/);
    s.revoke(a);fake.updates.push(root(6,12,12,"/list"));
    // No callback operations are enabled, including stale/replayed ones.
    fake.updates.push({update_id:7,callback_query:{from:{id:12},data:"old-button"}} as unknown as TelegramUpdate);
    await relay.pollOnce();await controls.runOnce();
    assert.equal(fake.roots[3],"No connected active Conduits.");
    assert.equal(s.offset("11"),8);assert.equal(s.controls("11").length,0);
  } finally { db.close(); }
});

test("explicit 429 backs off, retries after deadline, and revocation cancels unsent output",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.configureOwner("11","12","12");const id=s.bind("11","12","21",conduit);
    s.enqueue(id,1,"event",0,"private");const fake=new Fake();fake.limited=true;
    const relay=new Relay("11",s.store(),fake);await relay.deliverOnce();fake.limited=false;
    await relay.deliverOnce();assert.deepEqual(fake.sent,[]);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox").get()?.state,"pending");
    db.prepare("UPDATE telegram_backoff SET retry_at=0").run(); db.prepare("UPDATE telegram_rate_limits SET retry_at=0").run(); await relay.deliverOnce();
    assert.deepEqual(fake.sent,["private"]);
    s.enqueue(id,1,"second",0,"pending"); s.revoke(id);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox WHERE source='second'").get()?.state,"cancelled");
  } finally {db.close();}
});

test("local revocation from a second connection fences a queued dispatch while running",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"meter-relay-revoke-")),path=join(dir,"relay.sqlite");
  const a=new DatabaseSync(path),b=new DatabaseSync(path);
  try {
    const s=new TelegramState(a),local=new TelegramState(b);s.configureOwner("11","12","12");
    const id=s.bind("11","12","21",conduit);s.linkProject(id,project,0);s.accept("11","12","21",1,"queued");
    let release!:()=>void, started!:()=>void;const block=new Promise<void>(r=>release=r), entered=new Promise<void>(r=>started=r);let submissions=0;
    const meter={resolveConduit:async()=>{started();await block;return "1";},submitRequest:async()=>{submissions++;return {};}} as unknown as MeterClient;
    const run=new Bridge(s,meter,"11").dispatchOnce();await entered;local.revoke(id);release();await run;
    assert.equal(submissions,0);assert.equal(s.work("11").length,0);
  } finally {a.close();b.close();rmSync(dir,{recursive:true,force:true});}
});

test('owner can request help in an unbound private thread',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');
    const u=root(1,12,12,'/start');u.message!.message_thread_id=41;
    s.receive('11',u);
    assert.equal(s.controls('11')[0].thread,'41');
    const fake=new Fake();await new Controls(s,{} as MeterClient,fake,'11').runOnce();
    assert.match(fake.sent[0],/connect/);assert.equal(fake.roots.length,0);
  } finally {db.close();}
});
