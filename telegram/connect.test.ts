import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Controls } from './controls.ts';
import { MobileActions } from './mobile-actions.ts';
import type { TelegramTransport, TelegramUpdate } from './relay.ts';
import type { MeterClient } from './meter-client.ts';

const p='10000000-0000-4000-8000-000000000001', c='10000000-0000-4000-8000-000000000002';
class Fake implements TelegramTransport {
  options:Array<{label:string;token:string}>=[]; roots:string[]=[];created=0;
  async getMe(){return {id:11,username:'meter_test_bot',has_topics_enabled:true};}
  async getWebhookInfo(){return {url:''};} async getUpdates(){return [] as TelegramUpdate[];} async setMyCommands(){}
  async sendRoot(_chat:string,text:string){this.roots.push(text);}
  async sendRootOptions(_chat:string,_text:string,options:Array<{label:string;token:string}>){this.options=options;}
  async sendConfirmation(){} async deleteForumTopic(){} async editForumTopic(){} async sendMessage(){}
  async createForumTopic(){this.created++;return {message_thread_id:21};}
}
function root(update_id:number,text:string):TelegramUpdate {return {update_id,message:{from:{id:12},chat:{id:12,type:'private'},text}};}
function tap(update_id:number,token:string,from=12,chat=12,type='private',thread?:number):TelegramUpdate {
  return {update_id,callback_query:{from:{id:from},message:{chat:{id:chat,type},...(thread?{message_thread_id:thread}:{})},data:token}};
}
function fakeMeter() {
  const projects:Array<{project:string;conduit:string}>=[];let live=true;
  const api={projects,setLive:(v:boolean)=>{live=v;},catalogConduits:async()=>projects,
    previewConduit:async()=>({name:'Catalog Conduit',active:'1',model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'}),
    describeConduit:async()=>{if(!live)throw new Error('Conduit retired');return {name:'Catalog Conduit',active:'1'};},
    resolveConduit:async()=>{if(!live)throw new Error('Conduit retired');return '1';},outcomeHead:async()=>0};
  return api;
}

test('/connect offers daemon catalog Conduits without relay policy and connects only after owner tap',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const m=fakeMeter(),tg=new Fake();
    const meter=m as unknown as MeterClient,controls=new Controls(s,meter,tg,'11'),actions=new MobileActions(s,tg,'11',meter);
    s.receive('11',root(1,'/connect'));await controls.runOnce();assert.match(tg.roots[0],/No unconnected/);
    m.projects.push({project:p,conduit:c});s.receive('11',root(2,'/connect'));await controls.runOnce();
    assert.equal(tg.options.length,1);assert.equal(tg.options[0].label,'Catalog Conduit');const token=tg.options[0].token;
    assert.equal(tg.created,0);assert.equal(s.bindings('11').length,0);
    s.receive('11',tap(3,token,99));s.receive('11',tap(4,token,12,99));s.receive('11',tap(5,token,12,12,'group'));s.receive('11',tap(6,token,12,12,'private',21));
    await actions.runOnce();assert.equal(tg.created,0);
    s.receive('11',tap(7,token));await actions.runOnce();assert.equal(tg.created,1);assert.equal(s.bindings('11').length,1);
    s.receive('11',tap(8,token));await actions.runOnce();assert.equal(tg.created,1);
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='connect'").get()?.state,'done');
  } finally {db.close();}
});

test('binding generation, expiry and owner checks fence stale connect buttons and queued work',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const m=fakeMeter(),tg=new Fake();m.projects.push({project:p,conduit:c});
    const meter=m as unknown as MeterClient,controls=new Controls(s,meter,tg,'11'),actions=new MobileActions(s,tg,'11',meter);
    s.receive('11',root(1,'/connect'));await controls.runOnce();const old=tg.options[0].token;
    const id=s.bind('11','12','21',c);s.revoke(id);s.receive('11',tap(2,old));await actions.runOnce();assert.equal(tg.created,0);
    s.receive('11',root(3,'/connect'));await controls.runOnce();const expired=tg.options[0].token;
    db.prepare('UPDATE telegram_callback_tokens SET expires=0 WHERE token=?').run(expired);s.receive('11',tap(4,expired));await actions.runOnce();assert.equal(tg.created,0);
    s.receive('11',root(5,'/connect'));await controls.runOnce();s.receive('11',tap(6,tg.options[0].token));
    const newer=s.bind('11','12','22',c);s.revoke(newer);await actions.runOnce();assert.equal(tg.created,0);
  } finally {db.close();}
});

test('a selected Conduit that is no longer current is checked before topic creation',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const m=fakeMeter(),tg=new Fake();m.projects.push({project:p,conduit:c});
    const meter=m as unknown as MeterClient,controls=new Controls(s,meter,tg,'11'),actions=new MobileActions(s,tg,'11',meter);
    s.receive('11',root(1,'/connect'));await controls.runOnce();s.receive('11',tap(2,tg.options[0].token));m.setLive(false);
    await actions.runOnce();assert.equal(tg.created,0);assert.equal(s.bindings('11').length,0);
  } finally {db.close();}
});

test('a binding generation change during remote creation prevents stale connection',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const m=fakeMeter(),tg=new Fake();m.projects.push({project:p,conduit:c});
    const meter=m as unknown as MeterClient,controls=new Controls(s,meter,tg,'11'),actions=new MobileActions(s,tg,'11',meter);
    s.receive('11',root(1,'/connect'));await controls.runOnce();s.receive('11',tap(2,tg.options[0].token));
    let release!:()=>void, started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    tg.createForumTopic=async()=>{tg.created++;started();await gate;return {message_thread_id:21};};
    const pending=actions.runOnce();await entered;const binding=s.bind('11','12','22',c);s.revoke(binding);release();await pending;
    assert.equal(tg.created,1);assert.equal(s.bindings('11').length,0);assert.equal(s.provisions()[0].state,'created');
    await actions.runOnce();assert.equal(tg.created,1);
  } finally {db.close();}
});

test('retired or replaced daemon identity fails closed before binding and never blindly retries',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const m=fakeMeter(),tg=new Fake();m.projects.push({project:p,conduit:c});
    const meter=m as unknown as MeterClient,controls=new Controls(s,meter,tg,'11'),actions=new MobileActions(s,tg,'11',meter);
    s.receive('11',root(1,'/connect'));await controls.runOnce();s.receive('11',tap(2,tg.options[0].token));
    let release!:()=>void, started!:()=>void;const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);
    tg.createForumTopic=async()=>{tg.created++;started();await gate;return {message_thread_id:21};};
    const pending=actions.runOnce();await entered;m.setLive(false);release();await pending;
    assert.equal(tg.created,1);assert.equal(s.bindings('11').length,0);
    assert.equal(s.provisions()[0].state,'created');assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='connect'").get()?.state,'uncertain');
    await actions.runOnce();assert.equal(tg.created,1);
  } finally {db.close();}
});
