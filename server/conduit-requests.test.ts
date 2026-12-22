import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openHarness } from "./durable.ts";
import { register } from "./conduit-state.ts";
import { conduitRequestResult, submitConduitRequest } from "./conduit-requests.ts";

test("Conduit request receipt survives replacement, conflicts fail, and result contains final text only", async () => {
  const dir=await mkdtemp(join(tmpdir(),"meter-conduit-request-"));
  const {harness,storage}=await openHarness(join(dir,"durable.sqlite"),"fixture");
  try {
    const create=()=>harness.createConversation({ownership:{kind:"ownerless"},agent:{cwd:dir,model:{provider:"faux",modelId:"faux-1"}}},context);
    const a=await create(), b=await create(), conduit=randomUUID();
    await harness.commit(async tx => { (await tx.doc(register)).groups.push({id:conduit,project:randomUUID(),tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:String(a.id),activated:1,reason:"create"}],workers:[],provisional:[]}); },context);
    const first=await submitConduitRequest(a,conduit,"external-1","hello",async()=>{});
    await a.waitForIdle(context);
    await harness.commit(async tx => { (await tx.doc(register)).groups[0].lineage.push({conversation:String(b.id),activated:2,reason:"replace"}); },context);
    assert.deepEqual(await submitConduitRequest(b,conduit,"external-1","hello",async()=>{}),first);
    await assert.rejects(submitConduitRequest(b,conduit,"external-1","changed",async()=>{}),/different content/);
    const result=await conduitRequestResult(harness,storage,conduit,"external-1");
    assert.equal(result?.status,"done"); assert.equal(result?.conversation,String(a.id)); assert.ok(result?.answer);
    assert.equal((await b.entries({},10,undefined,context)).items.length,0);
    assert.equal(await conduitRequestResult(harness,storage,randomUUID(),"external-1"),undefined);
  } finally { await harness.close(context); await rm(dir,{recursive:true,force:true}); }
});

test('image and caption are admitted in one retry-safe Conduit turn',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'meter-conduit-image-'));const {harness}=await openHarness(join(dir,'durable.sqlite'),'fixture');
  try {
    const c=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'}}},context),id=randomUUID();
    await harness.commit(async tx=>{(await tx.doc(register)).groups.push({id,project:randomUUID(),tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:String(c.id),activated:1,reason:'create'}],workers:[],provisional:[]});},context);
    const images=[{mimeType:'image/png' as const,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nm0AAAAAASUVORK5CYII='}];
    const first=await submitConduitRequest(c,id,'image-1','caption',async()=>{},images);
    assert.deepEqual(await submitConduitRequest(c,id,'image-1','caption',async()=>{throw Error('must not validate replay');},images),first);
    await assert.rejects(submitConduitRequest(c,id,'image-1','different',async()=>{},images),/different content/);
    await assert.rejects(submitConduitRequest(c,id,'image-1','caption',async()=>{},[{...images[0],data:images[0].data+'AAAA'}]),/different content/);
    await c.waitForIdle(context);
    const entries=(await c.entries({},100,undefined,context)).items;
    const {entryImages,entryText}=await import('./durable.ts');
    const imageEntries=entries.filter(e=>entryImages(e).length>0);assert.equal(imageEntries.length,1);
    assert.equal(entryImages(imageEntries[0])[0].data,images[0].data);assert.match(entryText(imageEntries[0]),/caption/);
  }finally{await harness.close(context);await rm(dir,{recursive:true,force:true});}
});
