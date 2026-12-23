import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Drafts } from './draft.ts';
import { Bridge } from './bridge.ts';
import { TelegramHttp, TelegramRateLimit, Relay } from './relay.ts';
import { type MeterClient } from './meter-client.ts';
import { telegramHtml, splitTelegramText } from './render.ts';

const project='10000000-0000-4000-8000-000000000001';
test('drafts are isolated, throttled, deduplicated and rotate on attempt', {timeout:5000},async()=>{
 const db=new DatabaseSync(':memory:');try {
  const s=new TelegramState(db),a=s.bind('11','12','21','a'),b=s.bind('11','12','22','b');
  let now=10000;const sent:Array<[string,string,number,string]>=[];
  const d=new Drafts(s,'11',{sendMessageDraft:async (...args)=>{sent.push(args);}},()=>now);
  const p={run:'run',attempt:1,text:'hello'};
  await d.show(a,1,'one',p);await d.show(a,1,'one',{...p,text:'hello world'});assert.equal(sent.length,1);
  now+=2000;await d.show(a,1,'one',{...p,text:'hello world'});assert.equal(sent[0][2],sent[1][2]);
  now+=2000;await d.show(b,1,'two',p);assert.equal(sent[2][1],'22');
  now+=2000;await d.show(a,1,'one',{...p,attempt:2});assert.notEqual(sent[3][2],sent[0][2]);
  s.revoke(b);now+=2000;await d.show(b,1,'two',{...p,text:'secret'});assert.equal(sent.length,4);
 }finally{db.close();}
});

test('draft failures and revocation do not disrupt durable final delivery', {timeout:5000},async()=>{
 const db=new DatabaseSync(':memory:');try {
  const s=new TelegramState(db),id=s.bind('11','12','21','c');s.linkProject(id,project,0);s.accept('11','12','21',1,'hello');
  let status='placed',calls=0;
  const meter={resolveConduit:async()=> '1',submitRequest:async()=>({}),requestResult:async()=>status==='placed'?{status,reason:'',progress:{run:'1',attempt:1,text:'public'}}:{status,reason:'',answer:'final'}} as unknown as MeterClient;
  const drafts=new Drafts(s,'11',{sendMessageDraft:async()=>{calls++;throw new Error('unsupported');}});
  const bridge=new Bridge(s,meter,'11',drafts);await bridge.dispatchOnce();assert.equal(calls,1);status='done';await bridge.dispatchOnce();
  assert.equal(s.work('11').length,0);assert.equal(db.prepare('SELECT text FROM telegram_outbox').get()?.text,'final');
 }finally{db.close();}
});

test('draft rate limits defer bot, and text is bounded plain text', {timeout:5000},async()=>{
 const db=new DatabaseSync(':memory:');try {
  const s=new TelegramState(db),id=s.bind('11','12','21','c');let calls=0;
  const d=new Drafts(s,'11',{sendMessageDraft:async (_c,_t,_id,text)=>{calls++;assert.equal(text.length,4096);throw new TelegramRateLimit(5);}});
  await d.show(id,1,'r',{run:'1',attempt:1,text:'x'.repeat(5000)});assert.equal(s.botRateReady('11'),false);
  await d.show(id,1,'r',{run:'1',attempt:1,text:'y'.repeat(5000)});assert.equal(calls,1);
 }finally{db.close();}
});

test('revocation while progress is in flight suppresses the draft', {timeout:5000},async()=>{
 const db=new DatabaseSync(':memory:');try {
  const s=new TelegramState(db),id=s.bind('11','12','21','c');s.linkProject(id,project,0);s.accept('11','12','21',1,'hello');
  let entered!:()=>void,release!:()=>void;const waiting=new Promise<void>(r=>entered=r),gate=new Promise<void>(r=>release=r);let calls=0;
  const meter={resolveConduit:async()=> '1',submitRequest:async()=>({}),requestResult:async()=>{entered();await gate;return {status:'placed',reason:'',progress:{run:'1',attempt:1,text:'public'}};}} as unknown as MeterClient;
  const bridge=new Bridge(s,meter,'11',new Drafts(s,'11',{sendMessageDraft:async()=>{calls++;}}));
  const run=bridge.dispatchOnce();await waiting;s.revoke(id);release();await run;assert.equal(calls,0);
 }finally{db.close();}
});

test('safe HTML escapes arbitrary markup and renders complete bold, inline and fenced code', {timeout:5000},()=>{
 const input='**bold** <script>& `x < y`\n```js\nconst s = "</code>";\n```';
 const rendered=telegramHtml(input);
 assert.equal(rendered,'<b>bold</b> &lt;script&gt;&amp; <code>x &lt; y</code>\n<pre><code>const s = "&lt;/code&gt;";\n</code></pre>');
 assert.equal(telegramHtml('unterminated ```x <y &'), 'unterminated ```x &lt;y &amp;');
});
test('splitting bounds UTF-16 and preserves scalars, graphemes and all content', {timeout:5000},()=>{
 const text='😀'.repeat(1900)+'e\u0301'+'Z'.repeat(3502);const chunks=splitTelegramText(text);
 assert.equal(chunks.join(''),text);assert.ok(chunks.every(chunk=>chunk.length<=3500));
 assert.ok(chunks.every(chunk=>!/[\uD800-\uDBFF]$/.test(chunk) && !/^[\uDC00-\uDFFF\u0301]/.test(chunk)));
});
test('rich final fallback requires an explicit format rejection', {timeout:5000},async()=>{
 const original=globalThis.fetch;let mode:'entity'|'timeout'|'rate'='entity',calls:Array<any>=[];
 try {
  globalThis.fetch=async(_url,init)=>{calls.push(JSON.parse(String(init?.body)));if(mode==='timeout')throw Error('private failure');if(mode==='rate')return Response.json({ok:false,error_code:429,parameters:{retry_after:3}},{status:429});if(calls.length===1)return Response.json({ok:false,error_code:400,description:"Bad Request: can't parse entities"},{status:400});return Response.json({ok:true,result:{message_id:1}});};
  const http=new TelegramHttp('11:fake_token');await http.sendRichMessage('12','21','**test**');assert.equal(calls.length,2);assert.deepEqual(calls[0].rich_message,{markdown:'**test**'});assert.equal(calls[0].message_thread_id,21);assert.equal(calls[1].text,'<b>test</b>');assert.equal(calls[1].parse_mode,'HTML');
  mode='timeout';calls=[];await assert.rejects(http.sendRichMessage('12','21','x'));assert.equal(calls.length,1);
  mode='rate';calls=[];await assert.rejects(http.sendRichMessage('12','21','x'),TelegramRateLimit);assert.equal(calls.length,1);
 }finally{globalThis.fetch=original;}
});

test('durable relay sends rich outbox once and keeps controls plain', {timeout:5000},async()=>{
 const original=globalThis.fetch,db=new DatabaseSync(':memory:');const calls:Array<{url:string;body:any}>=[];
 try {
  globalThis.fetch=async(url,init)=>{calls.push({url:String(url),body:JSON.parse(String(init?.body))});return Response.json({ok:true,result:{message_id:99}});};
  const state=new TelegramState(db);state.configureOwner('11','12','12');const binding=state.bind('11','12','21','conduit');state.enqueue(binding,1,'request/11/1',0,'`safe`');state.enqueue(binding,1,'control/1',0,'plain');
  const relay=new Relay('11',state.store(),new TelegramHttp('11:fake_token'));await relay.deliverOnce();state.recover();await relay.deliverOnce();
  assert.equal(calls.length,2);const rich=calls.find(c=>c.url.endsWith('/sendRichMessage'));assert.deepEqual(rich?.body.rich_message,{markdown:'`safe`'});assert.equal(rich?.body.message_thread_id,21);assert.equal(calls.find(c=>c.url.endsWith('/sendMessage'))?.body.text,'plain');
  assert.equal(db.prepare("SELECT count(*) AS n FROM telegram_outbox WHERE state='sent'").get()?.n,2);
 }finally{globalThis.fetch=original;db.close();}
});

test('rate limiting preserves retry delay without exposing credentials', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ok:false,error_code:429,parameters:{retry_after:7}}, {status:429}));
  await assert.rejects(new TelegramHttp('11:fake_token').sendMessage('12','21','private'),
    (e: unknown) => e instanceof TelegramRateLimit && e.retryAfter === 7 && !e.message.includes('fake_token'));
});
