import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeterClient, MeterCursorExpired } from "./meter-client.ts";

const project = "10000000-0000-4000-8000-000000000001";
const conduit = "10000000-0000-4000-8000-000000000002";
test("existing Meter API client pins the Conduit and sends an ordinary followup", async () => {
  const dir = await mkdtemp(join(tmpdir(),"meter-client-"));
  const socket = join(dir,"socket");
  const seen: unknown[] = [];
  const server = createServer((req,res) => {
    if (req.method === "GET" && req.url === "/v1/catalog") { res.end(JSON.stringify({projects:[
      {id:project,name:"Example",cwd:"/tmp",conduit:{id:conduit,active:"42",tab:project,pane:conduit,pending:0,mode:"paused",retired:[]}},
      {id:"10000000-0000-4000-8000-000000000003",name:"Ordinary",cwd:"/tmp"},
    ],conversations:[{id:"99",cwd:"/tmp",model:"faux",title:"Worker"}]}));return; }
    if (req.method === "GET" && req.url?.includes("requests?requestId=")) {res.end(JSON.stringify({status:"done",answer:"untrusted",conversation:"42"}));return;}
    if (req.method === "GET" && req.url?.includes("schedule-outcomes?after=")) {res.statusCode=409;res.end(JSON.stringify({code:"schedule_cursor_expired",message:"old private text"}));return;}
    if (req.method === "GET" && req.url?.includes("schedule-outcomes?head=")) {res.end(JSON.stringify({cursor:-1}));return;}
    if (req.method === "GET") { res.end(JSON.stringify({id:project,name:"Example",cwd:"/tmp",conduit:{id:conduit,active:"42",tab:project,pane:conduit,pending:0,mode:"paused",retired:[]}})); return; }
    const chunks: Buffer[] = [];
    req.on("data", c => chunks.push(c)).on("end", () => { seen.push([req.url,JSON.parse(Buffer.concat(chunks).toString())]); res.end(JSON.stringify({submissionId:"501"})); });
  });
  await new Promise<void>(resolve => server.listen(socket,resolve));
  try {
    const client = new MeterClient(socket);
    assert.deepEqual(await client.catalogConduits(),[{project,conduit}]);
    assert.equal(await client.resolveConduit(project,conduit),"42");
    await assert.rejects(client.resolveConduit(project,project),/unavailable or changed/);
    await assert.rejects(client.requestResult(project,'request'),/Invalid/);
    await assert.rejects(client.outcomeHead(project),/Too small/);
    await assert.rejects(client.outcomes(project,0),(error:unknown)=>error instanceof MeterCursorExpired && !error.message.includes('private text'));
    assert.equal(await client.submit("42","telegram/11/1","hello"),"501");
    assert.deepEqual(seen,[["/v1/conversations/42/messages",{requestId:"telegram/11/1",mode:"followup",content:"hello"}]]);
    await assert.rejects(client.submit("42/../../x","x","hello"),/Invalid/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir,{recursive:true,force:true}); }
});
