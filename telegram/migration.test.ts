import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';

function legacy(db:DatabaseSync) {
  db.exec(`CREATE TABLE telegram_connect_callbacks(token TEXT PRIMARY KEY,bot TEXT,owner TEXT,chat TEXT,project TEXT,conduit TEXT,generation INTEGER,expires INTEGER,used INTEGER);
    CREATE TABLE telegram_callbacks(token TEXT PRIMARY KEY,bot TEXT,owner TEXT,chat TEXT,thread TEXT,binding INTEGER,revision INTEGER,action TEXT,expires INTEGER,used INTEGER);
    CREATE TABLE telegram_callback_renames(token TEXT PRIMARY KEY,project TEXT,conduit TEXT,name TEXT);
    CREATE TABLE telegram_rename_proposals(bot TEXT,update_id INTEGER,name TEXT,PRIMARY KEY(bot,update_id));
    CREATE TABLE telegram_topic_actions(bot TEXT NOT NULL,update_id INTEGER NOT NULL,binding INTEGER NOT NULL,revision INTEGER NOT NULL,chat TEXT NOT NULL,thread TEXT NOT NULL,action TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(bot,update_id));`);
}
test('legacy callback tokens migrate atomically with identity, expiry, used state and rename target',()=>{
  const db=new DatabaseSync(':memory:');try {
    const s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21','conduit-a');
    s.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);
    legacy(db);
    db.prepare("INSERT INTO telegram_topic_actions VALUES('11',9,?,1,'12','21','rename','pending')").run(binding);
    db.prepare("INSERT INTO telegram_rename_proposals VALUES('11',9,'pending name')").run();
    const until=Date.now()+60000;
    db.prepare('INSERT INTO telegram_callbacks VALUES(?,?,?,?,?,?,?,?,?,?)').run('c-old','11','12','12','21',binding,1,'rename',until,0);
    db.prepare('INSERT INTO telegram_callback_renames VALUES(?,?,?,?)').run('c-old','project','conduit-a','old name');
    db.prepare('INSERT INTO telegram_connect_callbacks VALUES(?,?,?,?,?,?,?,?,?)').run('a-old','11','12','12','p','c',0,until,1);
    new TelegramState(db);
    const a=db.prepare('SELECT kind,used,expires FROM telegram_callback_tokens WHERE token=?').get('a-old');
    assert.deepEqual([a?.kind,a?.used,a?.expires],['connect',1,until]);
    const c=db.prepare('SELECT kind,action,project,conduit,name,binding,revision FROM telegram_callback_tokens WHERE token=?').get('c-old');
    assert.deepEqual([c?.kind,c?.action,c?.project,c?.conduit,c?.name,c?.binding,c?.revision],['topic','rename','project','conduit-a','old name',binding,1]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('telegram_callbacks','telegram_callback_renames','telegram_connect_callbacks','telegram_rename_proposals')").get()?.n,0);
    assert.equal(s.issueTopicConfirmation('11',9)?.name,'pending name');
    s.receive('11',{update_id:1,callback_query:{from:{id:12},message:{chat:{id:12,type:'private'},message_thread_id:21},data:'c-old'}});
    assert.equal(db.prepare("SELECT name FROM telegram_operations WHERE kind='rename'").get()?.name,'old name');
  } finally {db.close();}
});
test('callback migration rolls back on conflicting legacy tokens',()=>{
  const db=new DatabaseSync(':memory:');try {
    new TelegramState(db);legacy(db);const until=Date.now()+60000;
    db.prepare('INSERT INTO telegram_connect_callbacks VALUES(?,?,?,?,?,?,?,?,?)').run('duplicate','11','12','12','p','c',0,until,0);
    db.prepare('INSERT INTO telegram_callbacks VALUES(?,?,?,?,?,?,?,?,?,?)').run('duplicate','11','12','12','21',1,1,'remove',until,0);
    assert.throws(()=>new TelegramState(db),/UNIQUE/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM telegram_callback_tokens').get()?.n,0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('telegram_callbacks','telegram_connect_callbacks','telegram_rename_proposals')").get()?.n,3);
  } finally {db.close();}
});
