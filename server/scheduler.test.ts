import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openHarness } from "./durable.ts";
import { Workspaces } from "./workspaces.ts";
import { scheduler } from "./scheduler.ts";
import { nextTime, type Spec } from "./schedule-time.ts";
import { submitScheduled } from "./schedule-admission.ts";

const spec: Spec = { name:"Check", text:"Review", kind:"prompt", start:"2027-01-01T00:01", zone:"UTC", repeat:"once", lifetime:"persistent" };
test("calendar recurrence retains local time, resolves gaps and folds, clamps month ends", () => {
  const at = (start: string, after: string, repeat: Spec["repeat"] = "daily") =>
    new Date(nextTime({...spec, start, repeat, zone:"America/Chicago"},Date.parse(after))).toISOString();
  assert.equal(at("2027-03-13T02:30","2027-03-14T00:00Z"),"2027-03-14T08:00:00.000Z");
  assert.equal(at("2027-03-13T02:30","2027-03-14T08:00Z"),"2027-03-15T07:30:00.000Z");
  assert.equal(at("2027-11-06T01:30","2027-11-07T00:00Z"),"2027-11-07T06:30:00.000Z");
  assert.equal(at("2027-11-06T01:30","2027-11-07T06:30Z"),"2027-11-08T07:30:00.000Z");
  assert.equal(at("2027-01-31T16:00","2027-02-01T00:00Z","monthly"),"2027-02-28T22:00:00.000Z");
  assert.equal(at("2027-01-31T16:00","2027-03-01T00:00Z","monthly"),"2027-03-31T21:00:00.000Z");
  assert.equal(at("2027-03-12T16:00","2027-03-13T00:00Z","weekly"),"2027-03-19T21:00:00.000Z");
  assert.throws(()=>nextTime({...spec,start:"2027-02-30T10:00"},0));
  assert.throws(()=>nextTime({...spec,repeat:"interval",minutes:4},0));
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(),"schedule-"));
  const ws = new Workspaces(join(dir,"app.sqlite"));
  const {harness,storage} = await openHarness(join(dir,"pi.db"),"fixture");
  const create = () => harness.createConversation({ownership:{kind:"ownerless"},agent:{cwd:dir,model:{provider:"faux",modelId:"faux-1"}}},context);
  const c = await create(), target = String(c.id);
  let clock = Date.parse("2027-01-01T00:00Z"), fail = false;
  const s = scheduler({ workspaces:ws, harness,storage,daemon:"test", now:()=>clock, gate:fn=>fn(),
    resolve: async id => (await harness.conversation(Number(id) as typeof c.id,context))!,
    validate: async () => {if(fail) throw new Error("Missing model");} });
  s.stop(); // tests drive ticks explicitly
  return {s,ws,c,target,create,harness,storage,advance:(ms:number)=>{clock+=ms;},fail:()=>{fail=true;},
    close:async()=>{await harness.close(context);ws.db.close();await rm(dir,{recursive:true,force:true});} };
}
test("72 missed intervals do not backfill, reminders survive and stale prompts expire",async()=>{
  const {s,advance,target,c,close}=await fixture();
  try {
    for(const fields of [{repeat:"interval" as const,minutes:60},{kind:"reminder" as const},{}])
      await s.command({action:"create",target,spec:{...spec,...fields}});
    advance(72*3600000);
    await s.tick();await s.tick();
    const v=await s.command({action:"list"});
    assert.deepEqual(v.history.map(r=>r.status).sort(),["missed","missed","recorded"]);
    assert.equal(v.items.find(i=>i.spec.repeat==="interval")?.next,Date.parse("2027-01-04T00:01Z"));
    assert.equal((await c.entries({},20,undefined,context)).items.length,0);
    const delivery=await s.command({action:"poll"});
    assert.ok(delivery.lease);
    advance(61000);
    assert.equal((await s.command({action:"poll"})).history[0].id,delivery.history[0].id);
  } finally {await close();}
});
test("a claimed run recovered after admission follows its original receipt across replacement",async()=>{
  const {s,ws,c,target,create,close}=await fixture();
  try {
    const project=String(ws.register("/test","test")!.id);
    const g={id:randomUUID(),project,tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:target,activated:0,reason:"create"}],workers:[],provisional:[]};
    ws.groups=[g];
    const [t]=(await s.command({action:"create",target,spec})).items;
    await s.command({action:"run",id:t.id,revision:t.revision,confirm:true});
    const key=String(ws.db.prepare("SELECT id FROM schedule_runs").get()!.id);
    await submitScheduled(c,key,t.spec.name,t.spec.text,Date.now(),"human");
    await c.waitForIdle(context);
    const next=await create();
    g.lineage.push({conversation:String(next.id),reason:"replace",activated:1});
    await s.tick();
    const [r]=(await s.command({action:"list"})).history;
    assert.equal(r.status,"completed");assert.equal(r.conversation,target);
    assert.equal((await next.entries({},20,undefined,context)).items.length,0);
    await assert.rejects(s.command({action:"list"},target));
  } finally {await close();}
});
test("pause, edits and deletion fence stale work, three consecutive failures suspend",async()=>{
  const {s,target,advance,fail,close}=await fixture();
  try {
    const [one]=(await s.command({action:"create",target,spec})).items;
    await s.command({action:"pause",id:one.id,revision:one.revision});
    await s.command({action:"pauseAll"});
    advance(120000);await s.command({action:"resumeAll"});
    await assert.rejects(s.command({action:"resume",id:one.id,revision:2}),/Confirm/);
    await s.command({action:"resume",id:one.id,revision:2,confirm:true});
    await s.command({action:"update",id:one.id,revision:3,spec:{...spec,start:"2027-02-01T00:00"}});
    await assert.rejects(s.command({action:"delete",id:one.id,revision:3}),/changed/);
    await s.tick();
    assert.equal((await s.command({action:"list"})).history.length,0);
    await s.command({action:"run",id:one.id,revision:4,confirm:true});
    await s.command({action:"delete",id:one.id,revision:5});
    await s.tick();
    assert.equal((await s.command({action:"list"})).history[0].status,"cancelled");
    const [repeated]=(await s.command({action:"create",target,spec:{...spec,repeat:"interval",minutes:5}})).items;
    fail();advance(240000);
    for(let i=0;i<3;i++){await s.tick();advance(300000);}
    assert.equal((await s.command({action:"list",id:repeated.id})).items[0].state,"suspended");
  } finally {await close();}
});
test("previewing an edit preserves a pending run and scheduled inputs cannot multiply work", async () => {
  const {s,c,target,close} = await fixture();
  try {
    const [task] = (await s.command({action:"create",target,spec:{...spec,text:"fixture:slow"}})).items;
    const [pending] = (await s.command({action:"run",id:task.id,revision:task.revision,confirm:true})).items;
    await s.command({action:"preview",id:task.id,revision:pending.revision,spec});
    assert.equal((await s.command({action:"list"})).items[0].state,"claimed");
    await s.tick();
    await assert.rejects(s.command({action:"create",spec},target),/Scheduled runs/);
    await c.waitForIdle(context);
    await s.tick();
    assert.equal((await s.command({action:"list"})).items[0].state,"finished");
  } finally { await close(); }
});

test("conduit outcome cursors are non-destructive and exclude other targets",async()=>{
  const {s,ws,target,close}=await fixture();
  try {
    const project=String(ws.register("/outcomes","outcomes")!.id), id=randomUUID();
    ws.groups=[{id,project,tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:target,activated:0,reason:"create"}],workers:[],provisional:[]}];
    const [item]=(await s.command({action:"create",target,spec:{...spec,kind:"reminder",text:"remember"}})).items;
    await s.command({action:"run",id:item.id,revision:item.revision,confirm:true});
    await s.tick();
    const one=await s.outcomes(id,0), again=await s.outcomes(id,0);
    assert.equal(one.events.length,1); assert.equal(one.events[0].status,"recorded");
    assert.equal(one.events[0].text,"remember"); assert.deepEqual(one,again);
    assert.equal((await s.outcomes(id,one.cursor)).events.length,0);
    assert.equal((await s.outcomes(randomUUID(),0)).events.length,0);
    assert.equal(s.outcomeHead(id),one.cursor);
    assert.equal((await s.command({action:"poll"})).history.length,1);
  } finally {await close();}
});

test("completed prompt outcomes expose only final assistant text and never worker-target outcomes",async()=>{
  const {s,ws,target,c,create,close}=await fixture();
  try {
    const project=String(ws.register("/outcome-prompt","prompt")!.id), id=randomUUID(), worker=await create();
    ws.groups=[{id,project,tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:target,activated:0,reason:"create"}],workers:[{id:String(worker.id)}],provisional:[]}];
    ws.associate(String(worker.id),project);
    for(const dest of [target,String(worker.id)]) {
      const [item]=(await s.command({action:"create",target:dest,spec})).items;
      await s.command({action:"run",id:item.id,revision:item.revision,confirm:true});
    }
    await s.tick(); await Promise.all([c.waitForIdle(context),worker.waitForIdle(context)]); await s.tick();
    const page=await s.outcomes(id,0);
    assert.equal(page.events.length,1); assert.equal(page.events[0].status,"completed");
    assert.ok(page.events[0].answer); assert.equal(page.events[0].conversation,target);
  } finally {await close();}
});

test("outcome payloads use run history, migrate old copies, and report expired cursors",async()=>{
  const {s,ws,c,target,harness,storage,advance,close}=await fixture();
  try {
    const project=String(ws.register('/retention','retention')!.id),id=randomUUID();
    ws.groups=[{id,project,tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:target,activated:0,reason:'create'}],workers:[],provisional:[]}];
    const [item]=(await s.command({action:'create',target,spec:{...spec,kind:'reminder'}})).items;
    await s.command({action:'run',id:item.id,revision:item.revision,confirm:true});await s.tick();
    const page=await s.outcomes(id,0);assert.equal(page.events.length,1);
    assert.equal(ws.db.prepare('SELECT body FROM schedule_outcomes').get()?.body,'');
    ws.db.exec('UPDATE schedule_outcomes SET body=(SELECT body FROM schedule_runs WHERE id=occurrence)');
    const other=scheduler({workspaces:ws,harness,storage,daemon:'test',gate:fn=>fn(),resolve:async()=>c,validate:async()=>{}});other.stop();
    assert.equal(ws.db.prepare('SELECT body FROM schedule_outcomes').get()?.body,'');
    assert.equal((await s.outcomes(id,0)).events[0].id,page.events[0].id);
    // Other targets may have interleaved sequence numbers; pruning one must
    // neither consume nor expire another target's retained outcomes.
    const otherId=randomUUID(),otherRun={...page.events[0],id:randomUUID(),started:Date.parse('2027-03-31T00:00Z')};
    ws.db.prepare('INSERT INTO schedule_runs VALUES(?,?,?,?,?)').run(otherRun.id,otherRun.schedule,otherRun.started,0,JSON.stringify(otherRun));
    ws.db.prepare("INSERT INTO schedule_outcomes(occurrence,target,body) VALUES(?,?,'')").run(otherRun.id,'conduit/'+otherId);
    advance(91*86400000);await s.tick();
    assert.equal(ws.db.prepare('SELECT count(*) AS n FROM schedule_outcomes').get()?.n,1);
    assert.equal((await s.outcomes(otherId,0)).events[0].id,otherRun.id);
    await assert.rejects(s.outcomes(id,0),/cursor expired/);
    assert.equal(s.outcomeHead(id),page.cursor);
    assert.deepEqual((await s.outcomes(id,page.cursor)).events,[]);
    assert.deepEqual((await s.outcomes(randomUUID(),0)).events,[]);
  } finally {await close();}
});
