import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramHttp, TelegramRateLimit } from './relay.ts';

test('thinking draft uses native empty text in its topic', {timeout:5000}, async t => {
  const calls: Array<{url:string; body:unknown; signal:AbortSignal | null | undefined}> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({url:String(url),body:JSON.parse(String(init?.body)),signal:init?.signal});
    return Response.json({ok:true,result:true});
  });
  await new TelegramHttp('11:fake_token').sendThinkingDraft('12','21',42);
  assert.equal(calls.length,1);
  assert.ok(calls[0].url.endsWith('/sendMessageDraft'));
  assert.deepEqual(calls[0].body,{chat_id:'12',message_thread_id:21,draft_id:42,text:''});
  assert.ok(calls[0].signal);
});

test('thinking draft falls back to literal only on definite rejection', {timeout:5000}, async t => {
  let mode = 'rejection'; const calls: Array<{url:string;body:any}> = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({url:String(url),body:JSON.parse(String(init?.body))});
    if (calls.length > 1) return Response.json({ok:true,result:true});
    if (mode === 'timeout') throw new Error('network');
    if (mode === 'rate') return Response.json({ok:false,error_code:429,parameters:{retry_after:3}},{status:429});
    if (mode === 'conflict') return Response.json({ok:false,error_code:400,description:'Bad Request'},{status:500});
    if (mode === 'result') return Response.json({ok:false,error_code:400,description:'Bad Request',result:true},{status:400});
    if (mode === 'invalid') return new Response('not json',{status:400});
    return Response.json({ok:false,error_code:400,description:'Bad Request: text is empty'},{status:400});
  });
  const http = new TelegramHttp('11:fake_token');
  await http.sendThinkingDraft('12','21',42);
  assert.equal(calls.length,2);
  assert.ok(calls.every(call=>call.url.endsWith('/sendMessageDraft')));
  assert.deepEqual(calls[1].body,{chat_id:'12',message_thread_id:21,draft_id:42,text:'Thinking…'});
  for (mode of ['timeout','rate','conflict','result','invalid']) {
    calls.length=0;
    if (mode === 'rate') await assert.rejects(http.sendThinkingDraft('12','21',42),TelegramRateLimit);
    else await assert.rejects(http.sendThinkingDraft('12','21',42));
    assert.equal(calls.length,1,mode);
  }
});
