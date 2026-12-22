import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { MobileActions } from './mobile-actions.ts';
import { TelegramRateLimit, type TelegramTransport, type TelegramUpdate } from './relay.ts';
import { type MeterClient } from './meter-client.ts';

class FakeTelegram implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  async sendRootOptions(_chat:string,_text:string,_options:Array<{label:string;token:string}>){}

  confirmations:Array<{chat:string;thread:string;text:string;token:string}>=[];
  deleted:Array<{chat:string;thread:string}>=[];failDelete=false;limit=false;state?:TelegramState;binding=0;
  async getMe(){return {id:11};} async getWebhookInfo(){return {url:''};}
  async createForumTopic(){return {message_thread_id:21};} async getUpdates(){return [] as TelegramUpdate[];}
  async setMyCommands(){} async sendRoot(){} async sendMessage(){}
  async sendConfirmation(chat:string,thread:string,text:string,token:string){this.confirmations.push({chat,thread,text,token});}
  async deleteForumTopic(chat:string,thread:string){
    assert.equal(this.state?.isActive(this.binding,1),false,'revoke before remote delete');
    if(this.limit)throw new TelegramRateLimit(1);
    if(this.failDelete)throw new Error('timeout, remote outcome unknown');
    this.deleted.push({chat,thread});
  }
}
function message(update_id:number,text:string,from=12,thread=21,type='private'):TelegramUpdate {
  return {update_id,message:{from:{id:from},chat:{id:12,type},message_thread_id:thread,is_topic_message:true,text}};
}
function tap(update_id:number,data:string,from=12,thread=21,chat=12,type='private'):TelegramUpdate {
  return {update_id,callback_query:{from:{id:from},message:{chat:{id:chat,type},message_thread_id:thread},data}};
}
function fixture() {
  const db=new DatabaseSync(':memory:'),state=new TelegramState(db);state.configureOwner('11','12','12');
  const binding=state.bind('11','12','21','conduit-a');const fake=new FakeTelegram();fake.state=state;fake.binding=binding;
  return {db,state,binding,fake,actions:new MobileActions(state,fake,'11')};
}

test('confirmed remove revokes first, cancels output and deletes only the topic',async()=>{
  const {db,state,binding,fake,actions}=fixture();
  try {
    state.enqueue(binding,1,'private',0,'not for root');
    state.receive('11',message(1,'/remove'));await actions.runOnce();
    assert.equal(fake.confirmations.length,1);assert.match(fake.confirmations[0].text,/delete this topic and all its messages/);
    assert.match(fake.confirmations[0].text,/Meter history, files, Conduit and schedules are retained/);
    const token=fake.confirmations[0].token;
    state.receive('11',tap(2,token));assert.equal(state.isActive(binding,1),false);
    assert.equal(db.prepare('SELECT state FROM telegram_outbox').get()?.state,'cancelled');
    assert.deepEqual(fake.deleted,[]);await actions.runOnce();
    assert.deepEqual(fake.deleted,[{chat:'12',thread:'21'}]);
    state.receive('11',tap(3,token));await actions.runOnce();assert.equal(fake.deleted.length,1);
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='delete'").get()?.state,'done');
  } finally {db.close();}
});

test('a failed delete-intent transaction rolls back revocation, token consumption and polling offset',async()=>{
  const {db,state,binding,fake,actions}=fixture();
  try {
    state.receive('11',message(1,'/remove'));await actions.runOnce();const token=fake.confirmations[0].token;
    db.exec("CREATE TRIGGER fail_delete_intent BEFORE INSERT ON telegram_operations WHEN NEW.kind='delete' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>state.receive('11',tap(2,token)),/fixture failure/);
    assert.equal(state.isActive(binding,1),true);assert.equal(state.offset('11'),2);
    assert.equal(db.prepare('SELECT used FROM telegram_callback_tokens WHERE token=?').get(token)?.used,0);
    db.exec('DROP TRIGGER fail_delete_intent');state.receive('11',tap(2,token));assert.equal(state.isActive(binding,1),false);
    await actions.runOnce();assert.equal(fake.deleted.length,1);
  } finally {db.close();}
});

test('callbacks reject other users, chats, groups, threads, expiry, stale revision and replay',async()=>{
  const {db,state,binding,fake,actions}=fixture();
  try {
    state.receive('11',message(1,'/remove',99));state.receive('11',message(2,'/remove',12,21,'group'));
    await actions.runOnce();assert.equal(fake.confirmations.length,0);
    state.receive('11',message(3,'/remove'));await actions.runOnce();const token=fake.confirmations[0].token;
    state.receive('11',tap(4,token,99));state.receive('11',tap(5,token,12,22));
    state.receive('11',tap(6,token,12,21,99));state.receive('11',tap(7,token,12,21,12,'group'));
    assert.equal(state.isActive(binding,1),true);
    db.prepare('UPDATE telegram_callback_tokens SET expires=0 WHERE token=?').run(token);state.receive('11',tap(8,token));
    assert.equal(state.isActive(binding,1),true);
    state.receive('11',message(9,'/remove'));await actions.runOnce();const stale=fake.confirmations[1].token;
    state.revoke(binding);const next=state.bind('11','12','21','conduit-a');state.receive('11',tap(10,stale));
    await actions.runOnce();assert.equal(state.isActive(next,1),true);assert.deepEqual(fake.deleted,[]);
  } finally {db.close();}
});

test('disconnect retains topic; ambiguous removal is never retried or rebound',async()=>{
  const first=fixture();
  try {
    first.state.receive('11',message(1,'/disconnect'));await first.actions.runOnce();
    first.state.receive('11',tap(2,first.fake.confirmations[0].token));await first.actions.runOnce();
    assert.equal(first.state.isActive(first.binding,1),false);assert.deepEqual(first.fake.deleted,[]);
  } finally {first.db.close();}
  const f=fixture();
  try {
    f.fake.failDelete=true;f.state.receive('11',message(1,'/remove'));await f.actions.runOnce();
    f.state.receive('11',tap(2,f.fake.confirmations[0].token));await f.actions.runOnce();
    assert.equal(f.db.prepare("SELECT state FROM telegram_operations WHERE kind='delete'").get()?.state,'uncertain');
    f.fake.failDelete=false;f.state.recover();await f.actions.runOnce();assert.deepEqual(f.fake.deleted,[]);
    assert.throws(()=>f.state.bind('11','12','21','another-conduit'),/review/);
    assert.equal(f.state.offset('11'),3);
  } finally {f.db.close();}
});

test('explicit deletion rate limit retries only after backoff',async()=>{
  const f=fixture();
  try {
    f.state.receive('11',message(1,'/remove'));await f.actions.runOnce();f.state.receive('11',tap(2,f.fake.confirmations[0].token));
    f.fake.limit=true;await f.actions.runOnce();assert.equal(f.db.prepare("SELECT state FROM telegram_operations WHERE kind='delete'").get()?.state,'pending');
    f.fake.limit=false;await f.actions.runOnce();assert.equal(f.fake.deleted.length,0);
    f.db.prepare('UPDATE telegram_rate_limits SET retry_at=0').run();await f.actions.runOnce();assert.equal(f.fake.deleted.length,1);
  } finally {f.db.close();}
});

const project='10000000-0000-4000-8000-000000000001',conduit='10000000-0000-4000-8000-000000000002';
class Fake implements TelegramTransport {
  buttons:Array<{text:string;token:string}>=[]; edits:Array<{thread:string;name:string}>=[]; fail=false;
  async getMe(){return {id:11};} async getWebhookInfo(){return {url:''};} async createForumTopic(){return {message_thread_id:21};}
  async getUpdates(){return [] as TelegramUpdate[];} async setMyCommands(){} async sendRoot(){} async sendRootOptions(){} async sendMessage(){} async deleteForumTopic(){}
  async sendConfirmation(_chat:string,_thread:string,text:string,token:string){this.buttons.push({text,token});}
  async editForumTopic(_chat:string,thread:string,name:string){if(this.fail)throw new Error('ambiguous');this.edits.push({thread,name});}
}
function msg(id:number,text:string):TelegramUpdate{return {update_id:id,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,text}};}
function renameTap(id:number,token:string):TelegramUpdate{return {update_id:id,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:21},data:token}};}
function renameFixture(failBackend=false) {
  const db=new DatabaseSync(':memory:'),s=new TelegramState(db);s.configureOwner('11','12','12');
  const binding=s.bind('11','12','21',conduit);s.linkProject(binding,project,0);const tg=new Fake(), renamed:string[]=[];
  const m={resolveConduit:async()=> '1',renameProject:async(_p:string,name:string)=>{if(failBackend)throw new Error('name conflict');renamed.push(name);}} as unknown as MeterClient;
  return {db,s,binding,tg,renamed,actions:new MobileActions(s,tg,'11',m)};
}
test('confirmed rename uses Meter first, edits the same topic and retains binding',async()=>{
  const f=renameFixture();try {
    f.s.receive('11',msg(1,'/rename New Name'));await f.actions.runOnce();assert.match(f.tg.buttons[0].text,/shared rename to “New Name”/);
    f.s.receive('11',renameTap(2,f.tg.buttons[0].token));await f.actions.runOnce();assert.deepEqual(f.renamed,['New Name']);assert.deepEqual(f.tg.edits,[]);
    await f.actions.runOnce();assert.deepEqual(f.tg.edits,[{thread:'21',name:'New Name'}]);assert.equal(f.s.isActive(f.binding,1),true);
    f.s.receive('11',renameTap(3,f.tg.buttons[0].token));await f.actions.runOnce();assert.equal(f.renamed.length,1);
    // A completed rename can be replaced by a fresh explicitly confirmed one.
    f.s.receive('11',msg(4,'/rename Another Name'));await f.actions.runOnce();
    f.s.receive('11',renameTap(5,f.tg.buttons[1].token));await f.actions.runOnce();await f.actions.runOnce();
    assert.deepEqual(f.renamed,['New Name','Another Name']);assert.deepEqual(f.tg.edits,[{thread:'21',name:'New Name'},{thread:'21',name:'Another Name'}]);
  }finally{f.db.close();}
});
test('backend rejection or ambiguous topic edit fails closed without automatic replay',async()=>{
  const a=renameFixture(true);try {
    a.s.receive('11',msg(1,'/rename Conflict'));await a.actions.runOnce();a.s.receive('11',renameTap(2,a.tg.buttons[0].token));await a.actions.runOnce();
    assert.equal(a.db.prepare("SELECT state FROM telegram_operations WHERE kind='rename'").get()?.state,'uncertain');await a.actions.runOnce();assert.deepEqual(a.tg.edits,[]);
  }finally{a.db.close();}
  const b=renameFixture();try {
    b.s.receive('11',msg(1,'/rename Changed'));await b.actions.runOnce();b.s.receive('11',renameTap(2,b.tg.buttons[0].token));await b.actions.runOnce();
    b.tg.fail=true;await b.actions.runOnce();assert.equal(b.db.prepare("SELECT state FROM telegram_operations WHERE kind='rename'").get()?.state,'uncertain');
    b.tg.fail=false;b.s.recover();await b.actions.runOnce();assert.deepEqual(b.renamed,['Changed']);assert.deepEqual(b.tg.edits,[]);
  }finally{b.db.close();}
});
test('revoked rename confirmation cannot mutate another binding',async()=>{
  const f=renameFixture();try {
    f.s.receive('11',msg(1,'/rename Changed'));await f.actions.runOnce();const token=f.tg.buttons[0].token;
    f.s.revoke(f.binding);const replacement=f.s.bind('11','12','21','new-conduit');f.s.receive('11',renameTap(2,token));await f.actions.runOnce();
    assert.equal(f.s.isActive(replacement,1),true);assert.deepEqual(f.renamed,[]);assert.deepEqual(f.tg.edits,[]);
  }finally{f.db.close();}
});
