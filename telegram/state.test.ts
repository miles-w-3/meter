import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramState } from './state.ts';

test("bindings isolate topics and revocation prevents input and pending output", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = new TelegramState(db);
    const a = state.bind("bot", "chat", "1", "investments");
    const b = state.bind("bot", "chat", "2", "travel");
    assert.throws(() => state.bind("bot", "chat", "3", "investments"));
    assert.throws(() => state.bind("bot", "chat", "1", "other"));
    assert.equal(state.accept("bot", "chat", "1", 100, "private"), true);
    assert.equal(state.accept("bot", "chat", "2", 100, "duplicate"), false);
    assert.equal(state.accept("bot", "other", "1", 101, "wrong chat"), false);
    assert.equal(state.enqueue(a, 1, "request/100", 0, "answer"), true);
    assert.equal(state.enqueue(b, 1, "request/100", 0, "other answer"), true);
    state.revoke(a);
    assert.equal(state.accept("bot", "chat", "1", 102, "revoked"), false);
    assert.equal(state.claim(a, 1, "request/100", 0), false);
    assert.equal(state.enqueue(a, 1, "new", 0, "no"), false);
    assert.equal(state.claim(b, 1, "request/100", 0), true);
    assert.equal(state.finish(b, 1, "request/100", 0, "sent"), true);
    const replacement = state.bind("bot", "chat", "3", "investments");
    assert.notEqual(replacement, a);
    assert.equal(state.claim(replacement, 1, "request/100", 0), false);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox WHERE binding=?").get(a)?.state, "cancelled");
  } finally { db.close(); }
});

test("persistent deduplication and uncertain sends survive recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "meter-telegram-"));
  let db = new DatabaseSync(join(dir, "app.sqlite"));
  try {
    let state = new TelegramState(db);
    const id = state.bind("bot", "chat", "thread", "conduit");
    assert.equal(state.accept("bot", "chat", "thread", 22, "hello"), true);
    assert.equal(state.enqueue(id, 1, "occurrence/1", 0, "reminder"), true);
    assert.equal(state.enqueue(id, 1, "occurrence/1", 0, "reminder"), false);
    assert.equal(state.claim(id, 1, "occurrence/1", 0), true);
    db.close();
    db = new DatabaseSync(join(dir, "app.sqlite"));
    state = new TelegramState(db);
    state.recover();
    assert.equal(state.accept("bot", "chat", "thread", 22, "hello"), false);
    assert.equal(state.claim(id, 1, "occurrence/1", 0), false);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox").get()?.state, "uncertain");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('shared operation journal keeps kinds, dedup keys and revocation transitions isolated',()=>{
  const db=new DatabaseSync(':memory:');try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21','a');
    db.prepare("INSERT INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state) VALUES('connect','11',7,'12','p','other',0,'pending')").run();
    db.prepare("INSERT INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,state) VALUES('topic','11',7,?,1,'12','21','remove','pending')").run(binding);
    assert.equal(s.claimConnectJob('11',7),true);s.finishConnectJob('11',7,'done');
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='topic'").get()?.state,'pending');
    assert.ok(s.issueTopicConfirmation('11',7));
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='connect'").get()?.state,'done');
    db.prepare("INSERT INTO telegram_operations(kind,bot,binding,revision,chat,thread,project,conduit,name,state) VALUES('rename','11',?,1,'12','21','p','a','name','pending_topic')").run(binding);
    db.prepare("INSERT INTO telegram_operations(kind,bot,binding,chat,thread,state) VALUES('delete','11',?,'12','21','pending')").run(binding);
    s.revoke(binding);
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='rename'").get()?.state,'cancelled');
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='delete'").get()?.state,'pending');
    assert.equal(s.claimTopicDeletion(binding),true);
    assert.equal(s.claimRename(binding,1,'topic'),false);
  }finally{db.close();}
});

test('revocation rolls back binding, payload scrubbing and operation cancellation together',()=>{
  const db=new DatabaseSync(':memory:');try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const id=s.bind('11','12','21','a');
    s.accept('11','12','21',2,'pending input');s.enqueue(id,1,'answer',0,'pending output');
    s.receive('11',{update_id:3,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,text:'/disconnect'}});
    db.exec("CREATE TRIGGER fail_operation_cancel BEFORE UPDATE ON telegram_operations WHEN OLD.kind='topic' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>s.revoke(id),/fixture failure/);
    assert.equal(s.isActive(id,1),true);assert.equal(db.prepare('SELECT text FROM telegram_inbox').get()?.text,'pending input');
    assert.equal(db.prepare('SELECT text FROM telegram_outbox').get()?.text,'pending output');
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='topic'").get()?.state,'pending');
  }finally{db.close();}
});
