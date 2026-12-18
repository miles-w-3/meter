import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';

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
    s.receive('11',{update_id:3,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,text:'/disconnect'}});
    db.exec("CREATE TRIGGER fail_operation_cancel BEFORE UPDATE ON telegram_operations WHEN OLD.kind='topic' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>s.revoke(id),/fixture failure/);
    assert.equal(s.isActive(id,1),true);assert.equal(db.prepare('SELECT text FROM telegram_inbox').get()?.text,'pending input');
    assert.equal(db.prepare('SELECT text FROM telegram_outbox').get()?.text,'pending output');
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='topic'").get()?.state,'pending');
  }finally{db.close();}
});

test('journal schema preserves kind-specific required fields and uniqueness',()=>{
  const db=new DatabaseSync(':memory:');try {
    new TelegramState(db);
    assert.throws(()=>db.prepare("INSERT INTO telegram_operations(kind,bot,chat,state) VALUES('delete','11','12','pending')").run(),/CHECK/);
    db.prepare("INSERT INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state) VALUES('connect','11',1,'12','p','c',0,'pending')").run();
    assert.throws(()=>db.prepare("INSERT INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state) VALUES('connect','11',1,'12','p','c',0,'pending')").run(),/UNIQUE/);
  }finally{db.close();}
});
