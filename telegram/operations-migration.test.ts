import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramState } from './state.ts';

function legacy(db:DatabaseSync) {
  db.exec(`
    CREATE TABLE telegram_connect_jobs(bot TEXT NOT NULL,update_id INTEGER NOT NULL,chat TEXT NOT NULL,project TEXT NOT NULL,conduit TEXT NOT NULL,generation INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(bot,update_id));
    CREATE TABLE telegram_rename_jobs(binding INTEGER PRIMARY KEY,bot TEXT NOT NULL,chat TEXT NOT NULL,thread TEXT NOT NULL,revision INTEGER NOT NULL,project TEXT NOT NULL,conduit TEXT NOT NULL,name TEXT NOT NULL,state TEXT NOT NULL);
    CREATE TABLE telegram_topic_actions(bot TEXT NOT NULL,update_id INTEGER NOT NULL,binding INTEGER NOT NULL,revision INTEGER NOT NULL,chat TEXT NOT NULL,thread TEXT NOT NULL,action TEXT NOT NULL,name TEXT,state TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(bot,update_id));
    CREATE TABLE telegram_topic_deletions(binding INTEGER PRIMARY KEY,bot TEXT NOT NULL,chat TEXT NOT NULL,thread TEXT NOT NULL,state TEXT NOT NULL);
  `);
}

test('all legacy operation kinds migrate atomically and retain distinct crash states and binding fences',()=>{
  const db=new DatabaseSync(':memory:');try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');
    const a=s.bind('11','12','21','a'),b=s.bind('11','12','22','b'),c=s.bind('11','12','23','c'),d=s.bind('11','12','24','d');
    s.revoke(d);legacy(db);
    db.prepare("INSERT INTO telegram_connect_jobs VALUES('11',1,'12','project','connect-conduit',0,'sending')").run();
    db.prepare("INSERT INTO telegram_connect_jobs VALUES('11',2,'12','project','other-conduit',0,'pending')").run();
    db.prepare("INSERT INTO telegram_rename_jobs VALUES(?,'11','12','22',1,'project','b','new name','backend_sending')").run(b);
    db.prepare("INSERT INTO telegram_rename_jobs VALUES(?,'11','12','23',1,'project','c','ready name','pending_topic')").run(c);
    db.prepare("INSERT INTO telegram_topic_actions VALUES('11',3,?,1,'12','21','disconnect',NULL,'pending')").run(a);
    db.prepare("INSERT INTO telegram_topic_actions VALUES('11',4,?,1,'12','22','remove',NULL,'sending')").run(b);
    db.prepare("INSERT INTO telegram_topic_deletions VALUES(?,'11','12','24','sending')").run(d);
    new TelegramState(db);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('telegram_connect_jobs','telegram_rename_jobs','telegram_topic_actions','telegram_topic_deletions')").get()?.n,0);
    const before=db.prepare('SELECT kind,bot,update_id,binding,revision,chat,thread,project,conduit,name,action,generation,state FROM telegram_operations ORDER BY id').all();
    assert.deepEqual(before.map(r=>[r.kind,r.update_id,r.binding,r.state]),[['topic',3,a,'pending'],['topic',4,b,'sending'],['connect',1,null,'sending'],['connect',2,null,'pending'],['rename',null,b,'backend_sending'],['rename',null,c,'pending_topic'],['delete',null,d,'sending']]);
    assert.equal(before.find(r=>r.kind==='rename' && r.binding===c)?.name,'ready name');
    const migrated=new TelegramState(db);migrated.recover();
    assert.deepEqual(db.prepare('SELECT kind,update_id,binding,state FROM telegram_operations ORDER BY id').all().map(r=>[r.kind,r.update_id,r.binding,r.state]),[['topic',3,a,'pending'],['topic',4,b,'uncertain'],['connect',1,null,'uncertain'],['connect',2,null,'pending'],['rename',null,b,'uncertain'],['rename',null,c,'pending_topic'],['delete',null,d,'uncertain']]);
    assert.ok(migrated.issueTopicConfirmation('11',3));
    assert.throws(()=>migrated.bind('11','12','24','other'),/review/);
    migrated.revoke(c);assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='rename' AND binding=?").get(c)?.state,'cancelled');
    assert.equal(migrated.claimRename(c,1,'topic'),false);
  } finally {db.close();}
});

test('migrated operations survive reopen with replay deduplication and uncertain-delete fencing',()=>{
  const dir=mkdtempSync(join(tmpdir(),'meter-operation-migration-')),path=join(dir,'relay.sqlite');let db=new DatabaseSync(path);
  try {
    let s=new TelegramState(db);s.configureOwner('11','12','12');const active=s.bind('11','12','21','a'),removed=s.bind('11','12','22','b');
    s.revoke(removed);s.accept('11','12','21',3,'pending input');legacy(db);
    db.prepare("INSERT INTO telegram_topic_actions VALUES('11',9,?,1,'12','21','remove',NULL,'sending')").run(active);
    db.prepare("INSERT INTO telegram_topic_deletions VALUES(?,'11','12','22','uncertain')").run(removed);
    db.close();db=new DatabaseSync(path);s=new TelegramState(db);db.close();
    db=new DatabaseSync(path);s=new TelegramState(db);s.recover();
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='topic'").get()?.state,'uncertain');
    assert.equal(db.prepare("SELECT state FROM telegram_operations WHERE kind='delete'").get()?.state,'uncertain');
    assert.equal(db.prepare('SELECT text FROM telegram_inbox WHERE update_id=3').get()?.text,'pending input');
    assert.equal(s.receive('11',{update_id:9,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,text:'/remove'}}),false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_operations WHERE kind='topic'").get()?.n,1);
    assert.equal(s.claimTopicDeletion(removed),false);assert.throws(()=>s.bind('11','12','22','other'),/review/);
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test('operation migration rolls back every legacy table on key collision',()=>{
  const db=new DatabaseSync(':memory:');try {
    new TelegramState(db);legacy(db);
    db.prepare("INSERT INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state) VALUES('connect','11',7,'12','p','c',0,'done')").run();
    db.prepare("INSERT INTO telegram_connect_jobs VALUES('11',7,'12','p','c',0,'pending')").run();
    db.prepare("INSERT INTO telegram_topic_actions VALUES('11',8,1,1,'12','21','remove',NULL,'pending')").run();
    assert.throws(()=>new TelegramState(db),/UNIQUE/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_operations WHERE kind='topic'").get()?.n,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_operations WHERE kind='connect'").get()?.n,1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('telegram_connect_jobs','telegram_rename_jobs','telegram_topic_actions','telegram_topic_deletions')").get()?.n,4);
  } finally {db.close();}
});
