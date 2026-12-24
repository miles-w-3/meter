import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Bridge } from './bridge.ts';
import type { MeterClient } from './meter-client.ts';
import { terminalResult } from './terminal-result.ts';

test('terminal result preserves final text and makes absent or limited answers clear',()=>{
 assert.equal(terminalResult({status:'done',reason:'',answer:'  hello\n'}),'  hello\n');
 assert.match(terminalResult({status:'done',reason:'',answer:' \n'})!,/completed without final text/);
 assert.match(terminalResult({status:'done',reason:'',answer:'partial',outputLimited:true})!,/^partial\n\n.*output limit.*incomplete/);
 assert.match(terminalResult({status:'done',reason:'',outputLimited:true})!,/output limit.*without returning final text/);
 assert.equal(terminalResult({status:'placed',reason:''}),undefined);
});

test('terminal reasons use safe, actionable messages without forwarding unknown backend text',()=>{
 const cases:Record<string,RegExp>={aborted:/stopped/,interrupted:/interrupted/,model_error:/model.*error/,restart_limit:/repeated interruptions/,no_model:/\/model/,nothing_to_answer:/without an answer/,turn_limit:/turn limit/,recalled:/recalled/,discarded_after_recall:/discarded/,reset:/reset/,stale:/no longer valid/};
 for(const [reason,pattern] of Object.entries(cases)) assert.match(terminalResult({status:'unanswered',reason})!,pattern);
 const unknown=terminalResult({status:'unanswered',reason:'private provider body and secret'})!;
 assert.match(unknown,/without an answer/);assert.doesNotMatch(unknown,/private|secret/);
 assert.equal(terminalResult({status:'future-status',reason:'private'}),undefined);
});

test('bridge durably reports terminal outcomes and retains unknown status for review',async()=>{
 const db=new DatabaseSync(':memory:');try {
  const state=new TelegramState(db),binding=state.bind('bot','chat','21','a');state.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);
  let result:{status:string;reason:string;answer?:string;outputLimited?:boolean}={status:'done',reason:'',answer:'partial',outputLimited:true};
  const meter={resolveConduit:async()=> '1',submitRequest:async()=>({}),requestResult:async()=>result} as unknown as MeterClient;
  const bridge=new Bridge(state,meter,'bot');state.accept('bot','chat','21',1,'hello');await bridge.dispatchOnce();
  assert.equal(state.work('bot').length,0);assert.match(String(db.prepare('SELECT text FROM telegram_outbox').get()?.text),/partial[\s\S]*output limit/);
  result={status:'unanswered',reason:'model_error'};state.accept('bot','chat','21',2,'next');await bridge.dispatchOnce();
  assert.match(db.prepare('SELECT text FROM telegram_outbox ORDER BY source').all().map(x=>String(x.text)).join('\n'),/model returned an error/);
  result={status:'future-status',reason:'secret'};state.accept('bot','chat','21',3,'next');await assert.rejects(bridge.dispatchOnce());
  assert.equal(state.work('bot').length,1);assert.doesNotMatch(JSON.stringify(db.prepare('SELECT text FROM telegram_outbox').all()),/secret/);
 }finally{db.close();}
});
