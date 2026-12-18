import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { setupOwner } from './setup.ts';
import { meterHome,relayPaths } from '../server/paths.ts';

test('shared paths preserve Meter defaults and relay overrides',()=>{
  assert.equal(meterHome({},'darwin','/home/test'),'/home/test/Library/Application Support/meter');
  assert.equal(meterHome({XDG_CONFIG_HOME:'/config'},'linux','/home/test'),'/config/meter');
  assert.deepEqual(relayPaths({METER_HOME:'/meter'},'linux','/home/test'),{meter:'/meter',relay:'/meter/telegram',socket:'/meter/workspace.sock',token:'/meter/telegram/bot-token'});
  assert.deepEqual(relayPaths({METER_HOME:'/meter',METER_TELEGRAM_HOME:'/relay',METER_SOCKET:'/sock',METER_TELEGRAM_TOKEN_FILE:'/secret'},'linux','/home/test'),{meter:'/meter',relay:'/relay',socket:'/sock',token:'/secret'});
});
test('setup discovers bot but requires explicit owner and confirmation; no automatic binding',async()=>{
  const db=new DatabaseSync(':memory:');try {
    const state=new TelegramState(db), bot={getMe:async()=>({id:11,username:'example_bot',has_topics_enabled:true})};
    const output:string[]=[];let answers=['12','no'];
    await assert.rejects(setupOwner(state,bot,async()=>answers.shift()!,x=>output.push(x)),/not confirmed/);
    assert.throws(()=>state.offset('11'),/not configured/);
    answers=['12','YES'];assert.deepEqual(await setupOwner(state,bot,async()=>answers.shift()!,x=>output.push(x)),{bot:'11',owner:'12'});
    assert.equal(state.offset('11'),0);assert.deepEqual(state.bindings('11'),[]);assert.ok(output.some(x=>x.includes('coding')));
    await assert.rejects(setupOwner(state,{getMe:async()=>({id:11,username:'example_bot',has_topics_enabled:false})},async()=>'',()=>{}),/topics/);
  } finally {db.close();}
});
