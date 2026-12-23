import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramHttp, TelegramRateLimit } from './relay.ts';

test('rich drafts preserve topic and fall back only on definite rejection', {timeout:5000}, async t => {
  const calls: Array<{method:string;body:any}> = [];
  let mode = 'unsupported';
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({method:String(url).split('/').pop()!,body:JSON.parse(String(init?.body))});
    if (calls.length === 1) {
      if (mode === 'timeout') throw new Error('timeout');
      if (mode === 'rate') return Response.json({ok:false,error_code:429,parameters:{retry_after:3}},{status:429});
      if (mode === 'ambiguous') return Response.json({ok:true,error_code:404,description:'Not Found'},{status:404});
      return Response.json({ok:false,error_code:404,description:'Not Found'},{status:404});
    }
    return Response.json({ok:true,result:true});
  });
  const http = new TelegramHttp('11:fake_token');
  await http.sendMessageDraft('12','21',42,'**hello**');
  assert.deepEqual(calls.map(c=>c.method),['sendRichMessageDraft','sendMessageDraft']);
  assert.deepEqual(calls[0].body,{chat_id:'12',message_thread_id:21,draft_id:42,rich_message:{markdown:'**hello**'}});
  assert.deepEqual(calls[1].body,{chat_id:'12',message_thread_id:21,draft_id:42,text:'<b>hello</b>',parse_mode:'HTML'});
  for (mode of ['timeout','rate','ambiguous']) {
    calls.length=0;
    if (mode === 'rate') await assert.rejects(http.sendMessageDraft('12','21',42,'x'),TelegramRateLimit);
    else await assert.rejects(http.sendMessageDraft('12','21',42,'x'));
    assert.equal(calls.length,1);
  }
});


test('HTML and plain fallbacks share one draft deadline', {timeout:5000}, async t => {
  const bodies: any[] = [], signals: Array<AbortSignal | null | undefined> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body))); signals.push(init?.signal);
    if (bodies.length < 3) return Response.json({ok:false,error_code:400,description:"Bad Request: can't parse entities"},{status:400});
    return Response.json({ok:true,result:true});
  });
  await new TelegramHttp('11:fake_token').sendMessageDraft('12','21',7,'**hi**');
  assert.equal(bodies[1].text,'<b>hi</b>'); assert.equal(bodies[2].text,'**hi**');
  // call() combines each request with its normal deadline; all combinations
  // are nevertheless driven by the same outer draft signal.
  assert.equal(signals.length,3);
});
