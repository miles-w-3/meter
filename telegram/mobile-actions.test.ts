import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { MobileActions } from './mobile-actions.ts';
import { Relay, TelegramRateLimit, type TelegramTransport, type TelegramUpdate } from './relay.ts';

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
  return {update_id,message:{from:{id:from},chat:{id:12,type},message_thread_id:thread,text}};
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
