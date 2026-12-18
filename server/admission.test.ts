import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { admit,openHarness } from './durable.ts';

test('conversation admission preserves retry fingerprint and invokes hooks exactly once',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'meter-admission-'));
  const {harness}=await openHarness(join(dir,'durable.sqlite'),'fixture');
  try {
    const c=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'}}},context);
    let checks=0,hooks=0;
    const input={requestId:'same',mode:'prompt' as const,content:'hello'};
    const first=await admit(c,input,async()=>{checks++;},async()=>{hooks++;});await c.waitForIdle(context);
    assert.equal(await admit(c,input,async()=>{throw new Error('must not revalidate');}),first);
    await assert.rejects(admit(c,{...input,content:'changed'}),/different input/);
    await assert.rejects(admit(c,{...input,mode:'followup'}),/different input/);
    assert.equal(checks,1);assert.equal(hooks,1);
  } finally {await harness.close(context);await rm(dir,{recursive:true,force:true});}
});
