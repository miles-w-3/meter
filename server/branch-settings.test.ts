import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { AgentDoc, type Conversation } from '@earendil-works/pi-durable';
import { branchSettings } from './branch-settings.ts';
import { completedFork, forkAndAdmit, openHarness } from './durable.ts';

test('fork settings apply before first admission, leave parent unchanged and fence retries',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'meter-branch-')),childDir=join(dir,'child');await mkdir(childDir);
 const opened=await openHarness(join(dir,'db.sqlite'),'fixture');
 try {
  const {harness}=opened,parent=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'off'}},context);
  await parent.submit({type:'input',requestId:'first',content:'hello'},context);await parent.waitForIdle(context);
  const at=(await parent.entries({order:'ascending'},100,undefined,context)).items.find(e=>e.kind==='pi.assistant')!.id;
  const input={requestId:'branch-settings-1',mode:'prompt' as const,content:'next',cwd:childDir,selection:{model:{provider:'faux',modelId:'faux-1'},thinkingLevel:'high' as const}};
  let initialized=0,validated=0;
  const apply=branchSettings(input,{cwd:async value=>{initialized++;return realpath(value);},selection:value=>{assert.equal(value.thinkingLevel,'high');},message:model=>{assert.equal(model?.modelId,'faux-1');}});
  const receipt=await forkAndAdmit(harness,parent,parent,at,input,async (tx,id)=>{
    validated++;const agent=await tx.doc(AgentDoc,id);assert.equal(agent.cwd,await realpath(childDir));assert.equal(agent.thinkingLevel,'high');
  },undefined,apply);
  const child=await harness.conversation(Number(receipt.conversationId) as Conversation['id'],context);assert.ok(child);
  assert.equal((await parent.agent(context)).cwd,dir);assert.equal((await parent.agent(context)).thinkingLevel,'off');
  assert.equal(await completedFork(harness,parent,String(parent.id),String(at),input,receipt.conversationId),true);
  const replay=await forkAndAdmit(harness,parent,parent,at,input,async()=>{throw new Error('must not revalidate admitted request');},undefined,async()=>{throw new Error('must not reinitialize');});
  assert.deepEqual(replay,receipt);assert.equal(initialized,1);assert.equal(validated,1);
  await assert.rejects(forkAndAdmit(harness,parent,parent,at,{...input,cwd:dir},undefined,undefined,apply),/different fork input/);
  await assert.rejects(forkAndAdmit(harness,parent,parent,at,{...input,selection:{...input.selection,thinkingLevel:'low'}},undefined,undefined,apply),/different fork input/);
  assert.equal(await completedFork(harness,parent,String(parent.id),String(at),{...input,cwd:dir},receipt.conversationId),false);
  await child.waitForIdle(context);
 }finally{await opened.harness.close(context);await opened.closeClaude();await rm(dir,{recursive:true,force:true});}
});

test('invalid branch settings abort fork creation and an inherited request remains retryable',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'meter-branch-invalid-'));const opened=await openHarness(join(dir,'db.sqlite'),'fixture');
 try {
  const {harness}=opened,parent=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'}}},context);
  await parent.submit({type:'input',requestId:'first',content:'hello'},context);await parent.waitForIdle(context);
  const at=(await parent.entries({order:'ascending'},100,undefined,context)).items.find(e=>e.kind==='pi.assistant')!.id;
  const input={requestId:'invalid-branch',mode:'prompt' as const,content:'next',cwd:'/not-valid'};
  const apply=branchSettings(input,{cwd:async()=>{throw new Error('invalid cwd');},selection:()=>{},message:()=>{}});
  await assert.rejects(forkAndAdmit(harness,parent,parent,at,input,undefined,undefined,apply),/invalid cwd/);
  const corrected={...input,cwd:dir};const correct=branchSettings(corrected,{cwd:async value=>value,selection:()=>{},message:()=>{}});
  const done=await forkAndAdmit(harness,parent,parent,at,corrected,undefined,undefined,correct);
  assert.ok(done.submissionId);const child=await harness.conversation(Number(done.conversationId) as Conversation['id'],context);await child!.waitForIdle(context);
  assert.equal((await parent.agent(context)).cwd,dir);
 }finally{await opened.harness.close(context);await opened.closeClaude();await rm(dir,{recursive:true,force:true});}
});

test('retry after physical fork but before admission retains original child settings',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'meter-branch-recovery-'));const childDir=join(dir,'child');await mkdir(childDir);
 const opened=await openHarness(join(dir,'db.sqlite'),'fixture');
 try {
  const {harness}=opened,parent=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'}}},context);
  await parent.submit({type:'input',requestId:'first',content:'hello'},context);await parent.waitForIdle(context);
  const at=(await parent.entries({order:'ascending'},100,undefined,context)).items.find(e=>e.kind==='pi.assistant')!.id;
  const input={requestId:'recovery',mode:'prompt' as const,content:'next',cwd:childDir};let count=0;
  const apply=branchSettings(input,{cwd:async value=>{count++;return value;},selection:()=>{},message:()=>{}});
  await assert.rejects(forkAndAdmit(harness,parent,parent,at,input,async()=>{throw new Error('admission unavailable');},undefined,apply),/admission unavailable/);
  assert.equal(count,1);
  const receipt=await forkAndAdmit(harness,parent,parent,at,input,async (tx,id)=>{assert.equal((await tx.doc(AgentDoc,id)).cwd,childDir);},undefined,async()=>{throw new Error('must not initialize twice');});
  assert.equal(count,1);assert.equal(await completedFork(harness,parent,String(parent.id),String(at),input,receipt.conversationId),true);
  const child=await harness.conversation(Number(receipt.conversationId) as Conversation['id'],context);await child!.waitForIdle(context);
 }finally{await opened.harness.close(context);await opened.closeClaude();await rm(dir,{recursive:true,force:true});}
});
