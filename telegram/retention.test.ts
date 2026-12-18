import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramState } from "./state.ts";
import { Bridge } from "./bridge.ts";
import type { MeterClient } from "./meter-client.ts";

const project="10000000-0000-4000-8000-000000000001";

test("admission and delivery erase bodies while retaining receipt and deduplication keys",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db), id=s.bind("bot","chat","21","conduit");s.linkProject(id,project,0);
    assert.equal(s.accept("bot","chat","21",7,"input secret"),true);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"input secret", "pending admission must remain recoverable");
    s.markAccepted("bot",7);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"");
    assert.equal(db.prepare("SELECT state FROM telegram_requests").get()?.state,"accepted");
    assert.equal(s.work("bot")[0].state,"accepted");
    assert.equal(s.accept("bot","chat","21",7,"replayed secret"),false);
    s.complete("bot",7,id,1,"answer secret");
    assert.equal(db.prepare("SELECT text FROM telegram_outbox").get()?.text,"answer secret", "pending output must remain deliverable");
    assert.equal(s.claim(id,1,"request/bot/7",0),true);
    assert.equal(s.finish(id,1,"request/bot/7",0,"sent"),true);
    const sent=db.prepare("SELECT state,text FROM telegram_outbox").get();assert.equal(sent?.state,"sent");assert.equal(sent?.text,"");
    // Replayed completion cannot restore or resend cleared text.
    s.complete("bot",7,id,1,"answer secret");
    assert.equal(db.prepare("SELECT text FROM telegram_outbox").get()?.text,"");
    assert.equal(s.claim(id,1,"request/bot/7",0),false);
    assert.equal(s.accept("bot","chat","21",7,"input secret"),false);
  } finally {db.close();}
});

test("accepted input can reconcile a result without retaining or resubmitting its body",async()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db),id=s.bind("bot","chat","21","conduit");s.linkProject(id,project,0);
    s.accept("bot","chat","21",7,"input secret");s.markAccepted("bot",7);
    let submissions=0;
    const meter={resolveConduit:async()=>"1",submitRequest:async()=>{submissions++;throw new Error("must not resubmit");},requestResult:async()=>({status:"done",reason:"",answer:"result"})} as unknown as MeterClient;
    await new Bridge(s,meter,"bot").dispatchOnce();
    assert.equal(submissions,0);assert.equal(s.work("bot").length,0);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"");
    assert.equal(db.prepare("SELECT text FROM telegram_outbox").get()?.text,"result");
  } finally {db.close();}
});

test("revocation clears pending, sending and uncertain bodies without falsifying outcome states",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db), a=s.bind("bot","chat","21","a"), b=s.bind("bot","chat","22","b");
    s.accept("bot","chat","21",1,"queued input");s.accept("bot","chat","22",2,"other input");
    for (const source of ["pending","uncertain","inflight"]) s.enqueue(a,1,source,0,source+" secret");
    s.enqueue(b,1,"other",0,"other output");
    s.claim(a,1,"uncertain",0);s.finish(a,1,"uncertain",0,"uncertain");s.claim(a,1,"inflight",0);
    s.revoke(a);
    const rows=db.prepare("SELECT source,state,text FROM telegram_outbox WHERE binding=? ORDER BY source").all(a);
    assert.deepEqual(rows.map(r=>[r.source,r.state,r.text]),[["inflight","sending",""],["pending","cancelled",""],["uncertain","uncertain",""]]);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox WHERE update_id=1").get()?.text,"");
    assert.equal(db.prepare("SELECT text FROM telegram_inbox WHERE update_id=2").get()?.text,"other input");
    assert.equal(db.prepare("SELECT text FROM telegram_outbox WHERE binding=?").get(b)?.text,"other output");
    s.finish(a,1,"inflight",0,"uncertain");
    assert.equal(db.prepare("SELECT state FROM telegram_outbox WHERE source='inflight'").get()?.state,"uncertain");
    const replacement=s.bind("bot","chat","21","a");assert.notEqual(replacement,a);
    assert.equal(s.accept("bot","chat","21",1,"duplicate"),false);
  } finally {db.close();}
});

test("pending and uncertain data survive recovery until no longer needed",()=>{
  const dir=mkdtempSync(join(tmpdir(),"meter-relay-retention-")), path=join(dir,"relay.sqlite");let db=new DatabaseSync(path);
  try {
    let s=new TelegramState(db), id=s.bind("bot","chat","21","conduit");
    s.accept("bot","chat","21",4,"pending input");s.enqueue(id,1,"output",0,"possibly sent");s.claim(id,1,"output",0);
    db.close();db=new DatabaseSync(path);s=new TelegramState(db);s.recover();
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"pending input");
    const output=db.prepare("SELECT state,text FROM telegram_outbox").get();assert.equal(output?.state,"uncertain");assert.equal(output?.text,"possibly sent");
    assert.equal(s.accept("bot","chat","21",4,"replay"),false);assert.equal(s.claim(id,1,"output",0),false);
    s.revoke(id);assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"");
    assert.equal(db.prepare("SELECT text FROM telegram_outbox").get()?.text,"");assert.equal(db.prepare("SELECT state FROM telegram_outbox").get()?.state,"uncertain");
  } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test("admission erasure rolls back with its receipt if storage fails",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db);s.bind("bot","chat","21","conduit");s.accept("bot","chat","21",4,"retry content");
    db.exec("CREATE TRIGGER fail_inbox_scrub BEFORE UPDATE OF text ON telegram_inbox BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>s.markAccepted("bot",4),/fixture failure/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_requests").get()?.n,0);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"retry content");
  } finally {db.close();}
});

test("completion rolls back output and receipt if input erasure fails",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db),id=s.bind("bot","chat","21","conduit");s.accept("bot","chat","21",4,"input");
    db.exec("CREATE TRIGGER fail_inbox_scrub BEFORE UPDATE OF text ON telegram_inbox BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
    assert.throws(()=>s.complete("bot",4,id,1,"output"),/fixture failure/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_requests").get()?.n,0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM telegram_outbox").get()?.n,0);
    assert.equal(db.prepare("SELECT text FROM telegram_inbox").get()?.text,"input");
  } finally {db.close();}
});

test("opening existing state scrubs old terminal and revoked bodies but retains recoverable bodies",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const s=new TelegramState(db), a=s.bind("bot","chat","21","a"),b=s.bind("bot","chat","22","b");
    s.accept("bot","chat","21",1,"old accepted");s.accept("bot","chat","21",2,"old pending");s.accept("bot","chat","22",3,"old revoked");
    db.prepare("INSERT INTO telegram_requests VALUES('bot',1,'accepted')").run();
    s.enqueue(a,1,"sent",0,"old sent");s.enqueue(a,1,"uncertain",0,"keep uncertain");s.enqueue(a,1,"pending",0,"keep pending");s.enqueue(b,1,"revoked",0,"old revoked output");
    db.prepare("UPDATE telegram_outbox SET state='sent' WHERE source='sent'").run();
    db.prepare("UPDATE telegram_outbox SET state='uncertain' WHERE source='uncertain'").run();
    // Simulate rows written by a previous version before revocation cleanup existed.
    db.prepare("UPDATE telegram_bindings SET active=0,revision=2 WHERE id=?").run(b);
    new TelegramState(db);
    assert.deepEqual(db.prepare("SELECT update_id,text FROM telegram_inbox ORDER BY update_id").all().map(r=>[r.update_id,r.text]),[[1,""],[2,"old pending"],[3,""]]);
    assert.deepEqual(db.prepare("SELECT source,state,text FROM telegram_outbox ORDER BY source").all().map(r=>[r.source,r.state,r.text]),[["pending","pending","keep pending"],["revoked","cancelled",""],["sent","sent",""],["uncertain","uncertain","keep uncertain"]]);
    assert.equal(s.accept("bot","chat","21",1,"duplicate"),false);
  } finally {db.close();}
});
