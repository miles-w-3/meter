import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { MobileActions } from './mobile-actions.ts';
import type { TelegramTransport,TelegramUpdate } from './relay.ts';
import type { MeterClient } from './meter-client.ts';
const project='10000000-0000-4000-8000-000000000001',conduit='10000000-0000-4000-8000-000000000002';
class Fake implements TelegramTransport {
  buttons:Array<{text:string;token:string}>=[]; edits:Array<{thread:string;name:string}>=[]; fail=false;
  async getMe(){return {id:11};} async getWebhookInfo(){return {url:''};} async createForumTopic(){return {message_thread_id:21};}
  async getUpdates(){return [] as TelegramUpdate[];} async setMyCommands(){} async sendRoot(){} async sendRootOptions(){} async sendMessage(){} async deleteForumTopic(){}
  async sendConfirmation(_chat:string,_thread:string,text:string,token:string){this.buttons.push({text,token});}
  async editForumTopic(_chat:string,thread:string,name:string){if(this.fail)throw new Error('ambiguous');this.edits.push({thread,name});}
}
function msg(id:number,text:string):TelegramUpdate{return {update_id:id,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,text}};}
function tap(id:number,token:string):TelegramUpdate{return {update_id:id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:21},data:token}};}
function fixture(failBackend=false) {
  const db=new DatabaseSync(':memory:'),s=new TelegramState(db);s.configureOwner('11','12','12');
  const binding=s.bind('11','12','21',conduit);s.linkProject(binding,project,0);const tg=new Fake(), renamed:string[]=[];
  const m={resolveConduit:async()=> '1',renameProject:async(_p:string,name:string)=>{if(failBackend)throw new Error('name conflict');renamed.push(name);}} as unknown as MeterClient;
  return {db,s,binding,tg,renamed,actions:new MobileActions(s,tg,'11',m)};
}
test('confirmed rename uses Meter first, edits the same topic and retains binding',async()=>{
  const f=fixture();try {
    f.s.receive('11',msg(1,'/rename New Name'));await f.actions.runOnce();assert.match(f.tg.buttons[0].text,/shared rename to “New Name”/);
    f.s.receive('11',tap(2,f.tg.buttons[0].token));await f.actions.runOnce();assert.deepEqual(f.renamed,['New Name']);assert.deepEqual(f.tg.edits,[]);
    await f.actions.runOnce();assert.deepEqual(f.tg.edits,[{thread:'21',name:'New Name'}]);assert.equal(f.s.isActive(f.binding,1),true);
    f.s.receive('11',tap(3,f.tg.buttons[0].token));await f.actions.runOnce();assert.equal(f.renamed.length,1);
    // A completed rename can be replaced by a fresh explicitly confirmed one.
    f.s.receive('11',msg(4,'/rename Another Name'));await f.actions.runOnce();
    f.s.receive('11',tap(5,f.tg.buttons[1].token));await f.actions.runOnce();await f.actions.runOnce();
    assert.deepEqual(f.renamed,['New Name','Another Name']);assert.deepEqual(f.tg.edits,[{thread:'21',name:'New Name'},{thread:'21',name:'Another Name'}]);
  }finally{f.db.close();}
});
test('backend rejection or ambiguous topic edit fails closed without automatic replay',async()=>{
  const a=fixture(true);try {
    a.s.receive('11',msg(1,'/rename Conflict'));await a.actions.runOnce();a.s.receive('11',tap(2,a.tg.buttons[0].token));await a.actions.runOnce();
    assert.equal(a.db.prepare("SELECT state FROM telegram_operations WHERE kind='rename'").get()?.state,'uncertain');await a.actions.runOnce();assert.deepEqual(a.tg.edits,[]);
  }finally{a.db.close();}
  const b=fixture();try {
    b.s.receive('11',msg(1,'/rename Changed'));await b.actions.runOnce();b.s.receive('11',tap(2,b.tg.buttons[0].token));await b.actions.runOnce();
    b.tg.fail=true;await b.actions.runOnce();assert.equal(b.db.prepare("SELECT state FROM telegram_operations WHERE kind='rename'").get()?.state,'uncertain');
    b.tg.fail=false;b.s.recover();await b.actions.runOnce();assert.deepEqual(b.renamed,['Changed']);assert.deepEqual(b.tg.edits,[]);
  }finally{b.db.close();}
});
test('revoked rename confirmation cannot mutate another binding',async()=>{
  const f=fixture();try {
    f.s.receive('11',msg(1,'/rename Changed'));await f.actions.runOnce();const token=f.tg.buttons[0].token;
    f.s.revoke(f.binding);const replacement=f.s.bind('11','12','21','new-conduit');f.s.receive('11',tap(2,token));await f.actions.runOnce();
    assert.equal(f.s.isActive(replacement,1),true);assert.deepEqual(f.renamed,[]);assert.deepEqual(f.tg.edits,[]);
  }finally{f.db.close();}
});
