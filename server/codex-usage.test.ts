import test from 'node:test';
import assert from 'node:assert/strict';
import type { Models } from '@earendil-works/pi-ai';
import { fetchCodexUsage } from './codex-usage.ts';

function models(auth: unknown): Models {
  return {getAuth:async (provider: string, options: {signal?:AbortSignal})=>{assert.equal(provider,'openai-codex');assert.ok(options.signal);return auth;}} as unknown as Models;
}
const auth = {auth:{apiKey:'test-token',headers:{'ChatGPT-Account-ID':'test-account'}}};

test('on-demand usage returns provider windows and never exposes auth or payload', {timeout:5000}, async t => {
  let calls=0;
  t.mock.method(globalThis,'fetch',async (url: string | URL | Request, init?: RequestInit)=>{
    calls++;assert.equal(url,'https://chatgpt.com/backend-api/wham/usage');assert.equal(init?.redirect,'error');assert.ok(init?.signal);
    assert.deepEqual(init?.headers,{Authorization:'Bearer test-token','ChatGPT-Account-ID':'test-account','OpenAI-Beta':'codex-1',originator:'Codex Desktop'});
    return Response.json({secret:'do-not-show',rate_limit:{primary_window:{used_percent:23.5,limit_window_seconds:18000,reset_at:1700000000},secondary_window:{used_percent:81,limit_window_seconds:604800,reset_after_seconds:3600}}});
  });
  assert.equal(await fetchCodexUsage(models(auth)),'Codex usage (provider reported)\n5h: 76.5% remaining; resets 2023-11-14T22:13:20 UTC\n7d: 19% remaining; resets in 1h');
  assert.equal(calls,1);
});

test('JWT account fallback and malformed windows are safe', {timeout:5000}, async t => {
  const token = `x.${Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:'acct'}})).toString('base64url')}.x`;
  t.mock.method(globalThis,'fetch',async (_url: string | URL | Request, init?: RequestInit)=>{
    assert.equal((init?.headers as Record<string,string>)['ChatGPT-Account-ID'],'acct');
    return Response.json({rate_limit:{primary_window:{used_percent:999,reset_at:'secrets'},secondary_window:null}});
  });
  assert.equal(await fetchCodexUsage(models({auth:{apiKey:token}})),'Codex usage (provider reported)\nPrimary: remaining unavailable\nSecondary: unavailable');
});

test('missing auth, rejected auth, network and invalid responses return safe errors', {timeout:5000}, async t => {
  let mode='401';let calls=0;
  t.mock.method(globalThis,'fetch',async ()=>{calls++;if(mode==='network')throw Error('secret network detail');if(mode==='bad')return new Response('{secret');if(mode==='large')return new Response('x'.repeat(65537));if(mode==='empty')return Response.json({secret:'do not print'});return new Response('secret',{status:401});});
  assert.match(await fetchCodexUsage(models(undefined)),/not configured/);assert.equal(calls,0);
  assert.match(await fetchCodexUsage(models(auth)),/authentication was rejected/);
  for(mode of ['network','bad','large','empty']) {
    const result=await fetchCodexUsage(models(auth));assert.match(result,/unavailable/);assert.doesNotMatch(result,/secret|token|account/);
  }
  const failing={getAuth:async()=>{throw new Error('secret credential');}} as unknown as Models;
  assert.doesNotMatch(await fetchCodexUsage(failing),/secret/);
});
