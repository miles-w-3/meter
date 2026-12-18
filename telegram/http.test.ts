import test from "node:test";
import assert from "node:assert/strict";
import { TelegramHttp, TelegramRateLimit } from "./relay.ts";

test("HTTP adapter registers menu and distinguishes explicit 429 without exposing token",async()=>{
  const original=globalThis.fetch;const requests:Array<{url:string;body:any}>=[];
  try {
    globalThis.fetch=async (url,init)=>{
      requests.push({url:String(url),body:JSON.parse(String(init?.body))});
      if (String(url).endsWith("/setMyCommands")) return new Response(JSON.stringify({ok:true,result:true}),{status:200});
      if (String(url).endsWith("/createForumTopic")) return new Response(JSON.stringify({ok:true,result:{message_thread_id:21}}),{status:200});
      return new Response(JSON.stringify({ok:false,error_code:429,parameters:{retry_after:7}}),{status:429});
    };
    const http=new TelegramHttp("11:fake_token");await http.setMyCommands();
    assert.deepEqual(requests[0].body.commands.map((v:{command:string})=>v.command),["start","menu","list","connect","rename","disconnect","remove"]);
    assert.deepEqual(await http.createForumTopic("12","Investments"),{message_thread_id:21});
    assert.deepEqual(requests[1].body,{chat_id:"12",name:"Investments"});
    await assert.rejects(http.sendMessage("12","21","private"),(e:unknown)=>e instanceof TelegramRateLimit && e.retryAfter===7 && !e.message.includes("fake_token"));
  } finally {globalThis.fetch=original;}
});
