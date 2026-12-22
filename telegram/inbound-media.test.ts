import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Bridge } from './bridge.ts';
import { type MeterClient } from './meter-client.ts';
import { type TelegramUpdate, TelegramHttp } from './relay.ts';

const project='10000000-0000-4000-8000-000000000001';

const jpeg=Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDOooor70/TD//Z','base64');

test('authenticated bound photo and caption survive uncertain admission as one byte-identical turn', {timeout:10000}, async()=>{
 const db=new DatabaseSync(':memory:');try {
  const s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21','conduit');s.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);
  const msg=(id:number,owner=12,thread=21):TelegramUpdate=>({update_id:id,message:{from:{id:owner},chat:{id:12,type:'private'},message_thread_id:thread,is_topic_message:true,photo:[{file_id:'fixture',file_size:jpeg.length}],caption:'describe'}});
  s.receive('11',msg(1,99));s.receive('11',msg(2,12,22));s.receive('11',msg(3));s.receive('11',msg(3));
  let downloads=0,calls=0;const seen:Array<{key:string;text:string;images:unknown}>=[];
  const transport={downloadMedia:async()=>{downloads++;return jpeg;}};
  const meter={resolveConduit:async()=> '1',submitRequest:async(_p:string,key:string,text:string,images:unknown)=>{seen.push({key,text,images});if(++calls===1)throw Error('unknown after admission');return {};},requestResult:async()=>({status:'done',answer:'ok'})} as unknown as MeterClient;
  const bridge=new Bridge(s,meter,'11',undefined,transport);
  await assert.rejects(bridge.dispatchOnce(),/dispatches failed/);
  await bridge.dispatchOnce();assert.equal(downloads,1);assert.deepEqual(seen[0],seen[1]);assert.equal(seen[0].key,'client/11/3');assert.equal(seen[0].text,'describe');
  const images=seen[0].images as Array<{mimeType:string;data:string}>;assert.equal(images[0].mimeType,'image/jpeg');assert.deepEqual(Buffer.from(images[0].data,'base64'),jpeg);
  assert.equal(s.work('11').length,0);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_inbound_photos').get()?.n,0);
 }finally{db.close();}
});

test('revocation during download prevents submission', {timeout:5000}, async()=>{
 const db=new DatabaseSync(':memory:');try {const s=new TelegramState(db);s.configureOwner('11','12','12');const b=s.bind('11','12','21','c');s.linkProject(b,'10000000-0000-4000-8000-000000000001',0);
 s.receive('11',{update_id:1,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,photo:[{file_id:'x',file_size:jpeg.length}]}});
 let calls=0;const bridge=new Bridge(s,{resolveConduit:async()=> '1',submitRequest:async()=>{calls++;}} as unknown as MeterClient,'11',undefined,{downloadMedia:async()=>{s.revoke(b);return jpeg;}});
 await bridge.dispatchOnce();assert.equal(calls,0);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_inbound_photos').get()?.n,0);
 }finally{db.close();}
});

test('document caption and stable private file survive ambiguous admission, then clean up', {timeout:10000}, async()=>{
 const {readFile,stat}=await import('node:fs/promises');const db=new DatabaseSync(':memory:');let path='';
 try {
  const s=new TelegramState(db);s.configureOwner('11','12','12');const binding=s.bind('11','12','21','conduit');s.linkProject(binding,'10000000-0000-4000-8000-000000000001',0);
  const bytes=Buffer.from('private document');
  s.receive('11',{update_id:1,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,document:{file_id:'doc1',file_size:bytes.length,mime_type:'text/plain',file_name:'../../unsafe.txt'},caption:'Please inspect'}});
  let calls=0,downloads=0;const content:string[]=[];
  const meter={resolveConduit:async()=> '1',submitRequest:async(_p:string,_key:string,text:string)=>{content.push(text);path=text.match(/\/[^\n]*\/conduit-inbound-[a-f0-9-]+\/document/)?.[0]??'';assert.ok(path);assert.deepEqual(await readFile(path),bytes);if(++calls===1)throw Error('unknown');return {};},requestResult:async()=>({status:'done',answer:'ok'})} as unknown as MeterClient;
  const bridge=new Bridge(s,meter,'11',undefined,{downloadMedia:async()=>{downloads++;return bytes;}});
  await assert.rejects(bridge.dispatchOnce());await bridge.dispatchOnce();assert.deepEqual(content,[content[0],content[0]]);assert.match(content[0],/^Please inspect/);assert.doesNotMatch(content[0],/unsafe\.txt/);assert.equal(downloads,1);
  assert.deepEqual(await readFile(path),bytes);await bridge.dispatchOnce();await assert.rejects(stat(path),{code:'ENOENT'});
  assert.equal(db.prepare('SELECT count(*) AS n FROM telegram_inbound_documents').get()?.n,0);
 }finally { if(path) { const {rm}=await import('node:fs/promises');const {dirname}=await import('node:path');await rm(dirname(path),{recursive:true,force:true}); } db.close(); }
});

test('revoked in-flight document is retained until its receipt becomes terminal', {timeout:10000}, async()=>{
 const {stat,rm}=await import('node:fs/promises');const {dirname}=await import('node:path');const db=new DatabaseSync(':memory:');let path='';
 try {const s=new TelegramState(db);s.configureOwner('11','12','12');const b=s.bind('11','12','21','c');s.linkProject(b,'10000000-0000-4000-8000-000000000001',0);const bytes=Buffer.from('safe');
  s.receive('11',{update_id:1,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,document:{file_id:'d',file_size:4,mime_type:'text/plain'}}});
  let status='placed';const meter={resolveConduit:async()=> '1',submitRequest:async(_p:string,_key:string,text:string)=>{path=text.match(/\/[^\n]*\/conduit-inbound-[a-f0-9-]+\/document/)?.[0]??'';s.revoke(b);return {};},requestResult:async()=>({status,answer:'ok'})} as unknown as MeterClient;
  const bridge=new Bridge(s,meter,'11',undefined,{downloadMedia:async()=>bytes});await bridge.dispatchOnce();assert.ok(path);await bridge.dispatchOnce();await stat(path);
  status='done';await bridge.dispatchOnce();await assert.rejects(stat(path),{code:'ENOENT'});assert.equal(db.prepare('SELECT count(*) AS n FROM telegram_inbound_documents').get()?.n,0);
 }finally{if(path)await rm(dirname(path),{recursive:true,force:true});db.close();}
});

test('document journal recreates the same private path after restart and retries the same turn', {timeout:10000}, async()=>{
 const {mkdtemp,rm,readFile,stat}=await import('node:fs/promises');const {join,dirname}=await import('node:path');const {tmpdir}=await import('node:os');const home=await mkdtemp(join(tmpdir(),'conduit-document-restart-'));let db=new DatabaseSync(join(home,'state.sqlite'));let path='';
 try {
  let s=new TelegramState(db);s.configureOwner('11','12','12');const b=s.bind('11','12','21','c');s.linkProject(b,'10000000-0000-4000-8000-000000000001',0);const bytes=Buffer.from('restart fixture');
  s.receive('11',{update_id:1,message:{from:{id:12},chat:{id:12,type:'private'},message_thread_id:21,is_topic_message:true,document:{file_id:'d',file_size:bytes.length,mime_type:'text/plain'},caption:'caption'}});
  const bodies:string[]=[];let attempt=0;
  const meter={resolveConduit:async()=> '1',submitRequest:async(_p:string,_key:string,text:string)=>{bodies.push(text);path=text.match(/\/[^\n]*\/conduit-inbound-[a-f0-9-]+\/document/)?.[0]??'';assert.deepEqual(await readFile(path),bytes);if(++attempt===1)throw Error('ambiguous');return {};},requestResult:async()=>({status:'done',answer:'ok'})} as unknown as MeterClient;
  const media={downloadMedia:async()=>bytes};await assert.rejects(new Bridge(s,meter,'11',undefined,media).dispatchOnce());
  await rm(dirname(path),{recursive:true,force:true});db.close();db=new DatabaseSync(join(home,'state.sqlite'));s=new TelegramState(db);
  const bridge=new Bridge(s,meter,'11',undefined,media);await bridge.dispatchOnce();assert.deepEqual(bodies,[bodies[0],bodies[0]]);await bridge.dispatchOnce();await assert.rejects(stat(path),{code:'ENOENT'});
 }finally{if(path)await rm(dirname(path),{recursive:true,force:true});db.close();await rm(home,{recursive:true,force:true});}
});

test('unsupported photos and voice never submit a caption or notify another topic', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const state = new TelegramState(db);
  state.configureOwner('11','12','12');
  state.linkProject(state.bind('11','12','21','conduit'), project, 0);
  const chat = {id:12, type:'private'};
  let id = 0;
  for (const media of [{photo:[{file_id:'missing-size'}]}, {voice:{file_id:'voice'}}]) {
    const message = {chat, from:{id:12}, message_thread_id:21, is_topic_message:true, caption:'private', ...media};
    for (const override of [{from:{id:99}}, {message_thread_id:22}, {forward_origin:{type:'user'}}])
      state.receive('11',{update_id:++id, message:{...message,...override}});
    const update = {update_id:++id, message};
    state.receive('11',update);
    state.receive('11',update);
  }
  assert.deepEqual(state.work('11'), []);
  const notices = await state.store().pending('11');
  assert.deepEqual(notices.map(n=>n.thread), ['21','21']);
  assert.match(notices[0].text, /not supported/);
  assert.match(notices[1].text, /disabled/);
  assert.ok(notices.every(n=>!n.text.includes('private')));
});

test('untrusted metadata cannot redirect downloads or bypass the file limit', async t => {
  const http = new TelegramHttp('11:fake_token');
  let downloads = 0;
  let file = {file_path:'../secret', file_size:4};
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url).endsWith('/getFile')) return Response.json({ok:true, result:file});
    downloads++;
    assert.equal(init.redirect, 'error');
    return new Response('data');
  });
  for (const invalid of [file, {file_path:'documents/file_2.mp3', file_size:4},
                        {file_path:'documents/file_2.txt', file_size:2_000_001}]) {
    file = invalid;
    await assert.rejects(http.downloadMedia('abc','document'), /metadata/);
  }
  assert.equal(downloads, 0);
  file = {file_path:'documents/file_2.txt', file_size:3};
  await assert.rejects(http.downloadMedia('abc','document'), /size/);
  file.file_size = 4;
  assert.deepEqual(await http.downloadMedia('abc','document'), Buffer.from('data'));
});
