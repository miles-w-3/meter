import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { TelegramState } from './state.ts';
import { Exports } from './exports.ts';
import { TelegramHttp, type TelegramUpdate } from './relay.ts';
import { type ExportReader, openExportReader } from './export-reader.ts';
import { mkdtemp, mkdir, writeFile, symlink, link, chmod, rm, rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const conduit='11111111-1111-1111-1111-111111111111';
const project='22222222-2222-2222-2222-222222222222';
function msg(id:number,text:string,from=12,thread=21):TelegramUpdate {return {update_id:id,message:{from:{id:from},chat:{id:12,type:'private'},message_thread_id:thread,is_topic_message:true,text}};}
function fixture(){const db=new DatabaseSync(':memory:'),state=new TelegramState(db);state.configureOwner('11','12','12');const binding=state.bind('11','12','21',conduit);state.linkProject(binding,project,0);return {db,state,binding};}

test('authenticated /send commands reach only scoped exports, never the agent inbox', {timeout:5000},async()=>{
 const {db,state}=fixture();let reads:string[]=[],sends:Array<[string,string,string,string,string]>=[];
 const reader:ExportReader={async read(c,n){reads.push(`${c}/${n}`);return new TextEncoder().encode('data');},async close(){}};
 const transport={async sendExport(c:string,t:string,k:'photo'|'document',n:string,m:string){sends.push([c,t,k,n,m]);return 1;}};
 const worker=new Exports(state,'11','/private/relay',reader,transport);
 try {
  state.receive('11',msg(1,'/send x.txt',99));state.receive('11',msg(2,'/send x.txt',12,22));
  const forwarded=msg(3,'/send x.txt');forwarded.message!.forward_origin={type:'user'};state.receive('11',forwarded);
  state.receive('11',msg(4,'/send ../../secret'));state.receive('11',msg(5,'/send .hidden'));
  state.receive('11',msg(6,'/send'));state.receive('11',msg(7,'/send report.txt'));state.receive('11',msg(8,'/send photo.png'));
  await worker.runOnce();await worker.runOnce();
  assert.deepEqual(reads,[`${conduit}/report.txt`,`${conduit}/photo.png`]);
  assert.deepEqual(sends,[['12','21','document','report.txt','text/plain'],['12','21','photo','photo.png','image/png']]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM telegram_inbox').get()?.n,0);
  const texts=db.prepare('SELECT text FROM telegram_outbox ORDER BY rowid').all().map(r=>String(r.text));
  assert.ok(texts.some(t=>t.includes(`/private/relay/exports/${conduit}`)));assert.ok(texts.some(t=>t.includes('Invalid export name')));
  assert.equal(state.receive('11',msg(7,'/send report.txt')),false);
 }finally{db.close();}
});

test('reader errors, transport uncertainty, restart and revoke do not replay', {timeout:5000},async()=>{
 const {db,state,binding}=fixture();let calls=0;
 const reader:ExportReader={async read(_c,n){if(n==='bad.txt')throw Error('secret');return new Uint8Array([1]);},async close(){}};
 const worker=new Exports(state,'11','/private',reader,{async sendExport(){calls++;throw Error('secret');}});
 try {
  state.receive('11',msg(1,'/send bad.txt'));state.receive('11',msg(2,'/send good.txt'));state.receive('11',msg(3,'/send song.mp3'));
  await worker.runOnce();await worker.runOnce();assert.equal(calls,1);
  assert.deepEqual(db.prepare('SELECT state FROM telegram_export_jobs ORDER BY update_id').all().map(r=>r.state),['failed','uncertain','failed']);
  assert.ok(!JSON.stringify(db.prepare('SELECT text FROM telegram_outbox').all()).includes('secret'));
  state.receive('11',msg(4,'/send crashed.pdf'));assert.equal(state.claimExport('11',4),true);state.recover();
  assert.equal(db.prepare('SELECT state FROM telegram_export_jobs WHERE update_id=4').get()?.state,'uncertain');
  state.receive('11',msg(5,'/send revoked.pdf'));state.revoke(binding);await worker.runOnce();assert.equal(calls,1);
  assert.equal(db.prepare('SELECT filename FROM telegram_export_jobs WHERE update_id=5').get()?.filename,'');
 }finally{db.close();}
});

test('revocation while the file is being read prevents the send', {timeout:5000},async()=>{
 const {db,state,binding}=fixture();let sends=0;
 try {
  state.receive('11',msg(1,'/send a.txt'));
  await new Exports(state,'11','/private',{async read(){state.revoke(binding);return new Uint8Array([1]);},async close(){}},{async sendExport(){sends++;return 1;}}).runOnce();
  assert.equal(sends,0);
 }finally{db.close();}
});

const id='11111111-1111-1111-1111-111111111111';
test('unsupported platforms fail closed', {timeout:5000,skip:process.platform==='linux'},async()=>{
 await assert.rejects(openExportReader('/unused'),/only on Linux/);
});
test('Linux pinned directory rejects symlinks, hardlinks, paths, and unsafe directories', {timeout:5000,skip:process.platform!=='linux'},async()=>{
 const home=await mkdtemp(join(tmpdir(),'meter-export-'));const root=join(home,'exports');let reader:Awaited<ReturnType<typeof openExportReader>>|undefined;
 try {
  reader=await openExportReader(home);const dir=join(root,id);await mkdir(dir,{mode:0o700});
  await writeFile(join(dir,'ok.txt'),'hello');assert.equal(new TextDecoder().decode(await reader.read(id,'ok.txt')),'hello');
  await symlink(join(dir,'ok.txt'),join(dir,'symlink.txt'));await assert.rejects(reader.read(id,'symlink.txt'));
  await link(join(dir,'ok.txt'),join(dir,'hard.txt'));await assert.rejects(reader.read(id,'hard.txt'));await assert.rejects(reader.read(id,'ok.txt'));
  await assert.rejects(reader.read(id,'../ok.txt'));await assert.rejects(reader.read('../bad','ok.txt'));
  await chmod(dir,0o755);await assert.rejects(reader.read(id,'ok.txt'));await chmod(dir,0o700);
  const other='22222222-2222-2222-2222-222222222222';await symlink(dir,join(root,other));await assert.rejects(reader.read(other,'ok.txt'));
  await writeFile(join(dir,'large.txt'),Buffer.alloc(5_000_001));await assert.rejects(reader.read(id,'large.txt'));
  execFileSync('mkfifo',[join(dir,'pipe.txt')],{timeout:1000});await assert.rejects(reader.read(id,'pipe.txt'));
  await writeFile(join(dir,'fresh.txt'),'pinned');
  await rename(root,join(home,'old-root'));await symlink('/tmp',root);
  assert.equal(new TextDecoder().decode(await reader.read(id,'fresh.txt')),'pinned');
  await assert.rejects(openExportReader(home));
 }finally{await reader?.close();await rm(home,{recursive:true,force:true});}
});

test('export rejects unsafe input before upload and redacts transport errors', async t => {
  const http = new TelegramHttp('11:fake_token');
  const data = new TextEncoder().encode('data');
  const upload = t.mock.method(globalThis, 'fetch', async () => { throw Error('private details'); });
  await assert.rejects(http.sendExport('12','21','document','../file.txt','text/plain',data), /Invalid/);
  await assert.rejects(http.sendExport('12','21','photo','x.jpg','image/jpeg',data), /Invalid/);
  assert.equal(upload.mock.callCount(), 0);
  await assert.rejects(http.sendExport('12','21','document','x.txt','text/plain',data),
    (error: unknown) => error instanceof Error && !/private details|fake_token/.test(error.message));
  assert.equal(upload.mock.callCount(), 1);
});
