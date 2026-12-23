import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RelayRunner } from './runner.ts';
import { TelegramState } from './state.ts';
import { Bridge } from './bridge.ts';
import { MeterApiError, type MeterClient } from './meter-client.ts';

test('long polling does not block stages, stage errors are isolated, and one poller stops',async()=>{
  const abort=new AbortController(),reports:string[]=[];let polls=0,active=0,maxActive=0,stage=0;
  const runner=new RelayRunner(async signal=>{
    polls++;active++;maxActive=Math.max(maxActive,active);
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));active--;return 0;
  },[async()=>{throw new Error('one binding');},async()=>{stage++;abort.abort();}],x=>reports.push(x),1);
  await runner.run(abort.signal);
  assert.equal(polls,1);assert.equal(maxActive,1);assert.equal(active,0);assert.equal(stage,1);assert.deepEqual(reports,['stage 1']);
});

test('shutdown waits for a processing operation already in flight',async()=>{
  const abort=new AbortController();let release!:()=>void,started!:()=>void;
  const gate=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>started=r);let finished=false;
  const runner=new RelayRunner(async signal=>{await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));return 0;},[async()=>{started();await gate;finished=true;}],()=>{},1);
  const running=runner.run(abort.signal);await entered;abort.abort();await Promise.resolve();assert.equal(finished,false);
  release();await running;assert.equal(finished,true);
});

test('one failed Conduit does not block another or reorder its own queued inputs',async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const s=new TelegramState(db),a=s.bind('bot','chat','21','a'),b=s.bind('bot','chat','22','b');
    const p='10000000-0000-4000-8000-000000000001',q='10000000-0000-4000-8000-000000000002';
    s.linkProject(a,p,0);s.linkProject(b,q,0);s.accept('bot','chat','21',1,'first');s.accept('bot','chat','21',2,'second');s.accept('bot','chat','22',3,'other');
    const sent:string[]=[];const meter={resolveConduit:async(project:string)=>{if(project===p)throw new Error('unavailable');return '1';},submitRequest:async(_p:string,key:string)=>{sent.push(key);return {};},requestResult:async()=>({status:'done',reason:'',answer:'ok'})} as unknown as MeterClient;
    await assert.rejects(new Bridge(s,meter,'bot').dispatchOnce(),/dispatches failed/);
    assert.deepEqual(sent,['client/bot/3']);assert.deepEqual(s.work('bot').map(r=>r.update_id),[1,2]);
    // On recovery a permanently invalid first turn must not block the next one.
    const recovered={...meter,resolveConduit:async()=> '1',submitRequest:async (_p:string,key:string)=>{
      if(key==='client/bot/1') throw new MeterApiError(400,'invalid_request');
      sent.push(key);
    }};
    await new Bridge(s,recovered as unknown as MeterClient,'bot').dispatchOnce();
    assert.deepEqual(sent,['client/bot/3','client/bot/2']);
    assert.equal(s.work('bot').length,0);
  } finally {db.close();}
});

test('dispatch failure provides one durable actionable notice without duplicating a retry',async()=>{
  const db=new DatabaseSync(':memory:');try {
    const s=new TelegramState(db),binding=s.bind('11','12','21','conduit');s.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);s.accept('11','12','21',1,'hello');
    const meter={resolveConduit:async()=>{throw new Error('private transport details');}} as unknown as MeterClient;
    const bridge=new Bridge(s,meter,'11');await assert.rejects(bridge.dispatchOnce());await assert.rejects(bridge.dispatchOnce());
    const rows=db.prepare('SELECT text FROM telegram_outbox').all();assert.equal(rows.length,1);assert.match(String(rows[0].text),/retry safely/);assert.doesNotMatch(String(rows[0].text),/private transport/);assert.equal(s.work('11').length,1);
  }finally{db.close();}
});

test('feedback runs independently of a blocked processing stage and shutdown waits for it',async()=>{
  const abort=new AbortController();let releaseStage!:()=>void,releaseFeedback!:()=>void,started!:()=>void;
  const stageGate=new Promise<void>(r=>releaseStage=r), feedbackGate=new Promise<void>(r=>releaseFeedback=r), entered=new Promise<void>(r=>started=r);
  let feedbackDone=false;
  const runner=new RelayRunner(async signal=>{await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));return 0;},[async()=>{await stageGate;}],()=>{},1,async()=>{started();await feedbackGate;feedbackDone=true;});
  const run=runner.run(abort.signal);await entered;abort.abort();releaseStage();await Promise.resolve();assert.equal(feedbackDone,false);
  releaseFeedback();await run;assert.equal(feedbackDone,true);
});

test('bridge notifies feedback only after successful admission',async()=>{
 const db=new DatabaseSync(':memory:');try {
  const state=new TelegramState(db),binding=state.bind('bot','chat','21','a');state.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);state.accept('bot','chat','21',1,'hello');
  let admitted=0, fail=true;
  const meter={resolveConduit:async()=> '1',submitRequest:async()=>{if(fail)throw new Error('unknown');},requestResult:async()=>({status:'queued'})} as unknown as MeterClient;
  const bridge=new Bridge(state,meter,'bot',undefined,undefined,id=>{assert.equal(id,binding);admitted++;});
  await assert.rejects(bridge.dispatchOnce());assert.equal(admitted,0);fail=false;await bridge.dispatchOnce();assert.equal(admitted,1);
 }finally{db.close();}
});
