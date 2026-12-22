import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {BACKGROUND_CONTEXT as context} from '@earendil-works/chord/context';
import {normalizeContext} from '@earendil-works/pi-ai/utils/transcript';
import {convertMessages} from '@earendil-works/pi-ai/api/openai-completions';
import {openHarness} from './durable.ts';
import {register} from './conduit-state.ts';
import {submitConduitRequest} from './conduit-requests.ts';
const jpeg='/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDOooor70/TD//Z';

test('Conduit admission preserves JPEG through durable input and provider request conversion', {timeout:15000}, async()=>{
 const dir=await mkdtemp(join(tmpdir(),'conduit-jpeg-'));const {harness}=await openHarness(join(dir,'db.sqlite'),'fixture');
 try {
  const c=await harness.createConversation({ownership:{kind:'ownerless'},agent:{cwd:dir,model:{provider:'faux',modelId:'faux-1'}}},context),id=randomUUID();
  await harness.commit(async tx=>{(await tx.doc(register)).groups.push({id,project:randomUUID(),tab:randomUUID(),pane:randomUUID(),lineage:[{conversation:String(c.id),activated:1,reason:'create'}],workers:[],provisional:[]});},context);
  const image={mimeType:'image/jpeg' as const,data:jpeg};
  const first=await submitConduitRequest(c,id,'jpeg-1','caption',async()=>{},[image]);
  assert.deepEqual(await submitConduitRequest(c,id,'jpeg-1','caption',async()=>{},[image]),first);
  await c.waitForIdle(context);
  const entries=(await c.entries({},100,undefined,context)).items;
  const message=entries.flatMap(entry=>entry.model ?? []).find(m=>m.role==='user' && Array.isArray(m.content) && m.content.some(x=>x.type==='image' && x.mimeType==='image/jpeg'));
  assert.ok(message && Array.isArray(message.content));
  const block=message.content.find(x=>x.type==='image');assert.ok(block && block.type==='image');
  assert.equal(block.mimeType,'image/jpeg');assert.deepEqual(Buffer.from(block.data,'base64'),Buffer.from(jpeg,'base64'));
  const model={id:'fixture',provider:'openai',api:'openai-completions',input:['text','image']} as Parameters<typeof convertMessages>[0];
  const output=convertMessages(model,normalizeContext({messages:[message]}),{} as Parameters<typeof convertMessages>[2]);
  const wire=JSON.stringify(output);assert.ok(wire.includes('data:image/jpeg;base64,'+jpeg));
 }finally{await harness.close(context);await rm(dir,{recursive:true,force:true});}
});
