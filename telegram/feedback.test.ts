import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Drafts } from './draft.ts';
import { Bridge } from './bridge.ts';
import type { MeterClient } from './meter-client.ts';

test('queue, thinking, stream and tool gap share one topic preview until the durable answer', {timeout:5000},async()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const state=new TelegramState(db),binding=state.bind('11','12','21','c');
    state.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);
    state.accept('11','12','21',1,'first');
    state.accept('11','12','21',2,'second');
    let now=0,status='queued',text='';
    const calls:Array<[string,number,string]>=[];
    const drafts=new Drafts(state,'11',{
      async sendThinkingDraft(_,topic,id){calls.push([topic,id,'native']);},
      async sendMessageDraft(_,topic,id,value){calls.push([topic,id,value]);}
    },()=>now);
    const meter={resolveConduit:async()=> '1',submitRequest:async()=>({}),
      requestResult:async(_:string,key:string)=>key.endsWith('/2') ? {status:'queued'} :
        {status,progress:text ? {run:'1',attempt:1,text} : undefined,answer:'final'}
    } as unknown as MeterClient;
    const bridge=new Bridge(state,meter,'11',drafts);
    const tick=async(ms:number)=>{now+=ms;await bridge.dispatchOnce();};
    await tick(0);assert.equal(calls.length,0);
    await tick(1000);status='placed';await tick(2000);await tick(18000);
    text='partial';await tick(2000);text='';await tick(2000);
    status='done';await tick(2000);
    assert.deepEqual(calls.map(c=>c[2]),['Queued…','native','native','partial','native']);
    assert.ok(calls.every(([topic,id])=>topic==='21' && id===calls[0][1]));
    assert.deepEqual(db.prepare('SELECT text FROM telegram_outbox').all().map(row=>row.text),['final']);
  } finally {db.close();}
});
