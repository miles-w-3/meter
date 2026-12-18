import { DatabaseSync } from "node:sqlite";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { relayPaths } from "../server/paths.ts";
import { setupOwner } from "./setup.ts";
import { TelegramState } from "./state.ts";
import { MeterClient } from "./meter-client.ts";
import { Bridge } from "./bridge.ts";
import { Relay, TelegramHttp } from "./relay.ts";
import { RelayRunner } from "./runner.ts";
import { Controls } from "./controls.ts";
import { MobileActions } from "./mobile-actions.ts";
import { Provisioner, resumeKnownProvision } from "./provision.ts";

// Experimental headless client; no token is passed to Meter.
process.umask(0o077);
const {relay:home,socket,token:tokenFile}=relayPaths();
if (!isAbsolute(home) || !isAbsolute(socket) || !isAbsolute(tokenFile)) throw new Error("Relay, socket and token paths must be absolute");
await mkdir(home,{recursive:true,mode:0o700});
const info = await lstat(home);
if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("Relay directory must be private and owned by this user");
const [command,...args] = process.argv.slice(2);
// A running relay owns this separate singleton lock. Revocation deliberately
// does not acquire it: SQLite serializes the short transport-state transaction.
const lock = ["revoke","provision-status","cancel-provision"].includes(command) ? undefined : new DatabaseSync(join(home,"relay-lock.sqlite"));
lock?.exec("BEGIN EXCLUSIVE");
const db = new DatabaseSync(join(home,"relay.sqlite"));
db.exec("PRAGMA busy_timeout=5000");
// A concurrent local revoke normally bypasses the poller lock. It must not
// migrate legacy callback tables while an older relay still uses them.
let migrationLock: DatabaseSync | undefined;
if (!lock && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name IN ('telegram_callbacks','telegram_connect_callbacks','telegram_rename_proposals','telegram_connect_jobs','telegram_rename_jobs','telegram_topic_actions','telegram_topic_deletions') LIMIT 1").get()) {
  migrationLock=new DatabaseSync(join(home,"relay-lock.sqlite"));
  try { migrationLock.exec("BEGIN EXCLUSIVE"); }
  catch { migrationLock.close();db.close();throw new Error("Stop the older relay before migrating its local state"); }
}
let state: TelegramState;
try { state=new TelegramState(db); }
finally { if (migrationLock) { migrationLock.exec("ROLLBACK");migrationLock.close(); } }
async function readToken() {
  const secret = await lstat(tokenFile);
  if (!secret.isFile() || secret.isSymbolicLink() || secret.uid !== process.getuid?.() || (secret.mode & 0o077)) throw new Error("Token file must be private and owned by this user");
  return (await readFile(tokenFile,"utf8")).trim();
}
try {
  if (command === "setup") {
    if (args.length || !stdin.isTTY || !stdout.isTTY) throw new Error("setup requires an interactive terminal and no arguments");
    const telegram=new TelegramHttp(await readToken());
    const rl=createInterface({input:stdin,output:stdout});
    try { await setupOwner(state,telegram,prompt=>rl.question(prompt),message=>console.log(message)); }
    finally { rl.close(); }
  } else if (command === "preview") {
    const [project,conduit] = args;
    if (args.length !== 2) throw new Error("preview requires project and Conduit IDs");
    console.log(JSON.stringify(await new MeterClient(socket).previewConduit(project,conduit),null,2));
  } else if (command === "provision") {
    const [bot,owner,chat,project,conduit,confirmation] = args;
    if (args.length !== 6 || confirmation !== "--confirm-owner-access") throw new Error("Provisioning grants the Telegram owner the Conduit's ordinary Meter capabilities, including coding and delegation. Supply bot owner chat project conduit IDs and --confirm-owner-access to opt in.");
    state.configureOwner(bot,owner,chat);
    const meter = new MeterClient(socket);
    console.log(JSON.stringify(await meter.previewConduit(project,conduit),null,2));
    const binding = await new Provisioner(state,meter,new TelegramHttp(await readToken()),bot).create(chat,project,conduit);
    console.log(`Binding ${binding} created; introduction queued for the relay`);
  } else if (command === "provision-status") {
    if (args.length) throw new Error("provision-status takes no arguments");
    console.log(JSON.stringify(state.provisions(),null,2));
  } else if (command === "cancel-provision") {
    if (args.length !== 1 || !/^[0-9a-f-]{36}$/i.test(args[0])) throw new Error("cancel-provision requires a provision ID");
    if (!state.cancelProvision(args[0])) throw new Error("Provision cannot be cancelled");
    console.log("Provision cancelled; any possibly created Telegram topic requires local review");
  } else if (command === "repair-provision") {
    const [bot,id,thread,confirmation] = args;
    if (args.length !== 4 || confirmation !== "--confirm-verified-created-topic" || !/^[1-9][0-9]*$/.test(bot) || !/^[0-9a-f-]{36}$/i.test(id) || !/^[1-9][0-9]*$/.test(thread) || !Number.isSafeInteger(Number(thread))) throw new Error("repair-provision requires bot, provision ID, verified thread ID, and --confirm-verified-created-topic");
    const p=state.provision(id);
    if (!p || p.bot!==bot) throw new Error("Provision not found");
    const meter=new MeterClient(socket);
    await meter.resolveConduit(p.project,p.conduit);
    if (!state.repairProvision(id,Number(thread))) throw new Error("Provision cannot be repaired this way");
    const binding=await resumeKnownProvision(state,meter,bot,id);
    console.log(`Binding ${binding} created; introduction queued for the relay`);
  } else if (command === "abandon-provision") {
    const [id,confirmation] = args;
    if (args.length !== 2 || !/^[0-9a-f-]{36}$/i.test(id) || confirmation !== "--confirm-no-remote-topic") throw new Error("Only after verifying no topic exists, supply provision ID and --confirm-no-remote-topic");
    if (!state.abandonProvision(id)) throw new Error("Provision cannot be abandoned");
    console.log("Provision abandoned; its audit record remains");
  } else if (command === "resume-provision") {
    const [bot,id] = args;
    if (args.length !== 2 || !/^[1-9][0-9]*$/.test(bot) || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("resume-provision requires bot and provision IDs");
    const binding=await resumeKnownProvision(state,new MeterClient(socket),bot,id);
    console.log(`Binding ${binding} created; introduction queued for the relay`);
  } else if (command === "pair") {
    const [bot,owner,chat,thread,project,conduit,confirmation] = args;
    if (args.length !== 7 || confirmation !== "--confirm-owner-access" || !/^[1-9][0-9]*$/.test(thread)) throw new Error("Pairing grants the Telegram owner the Conduit's ordinary Meter capabilities, including coding and delegation. Supply bot owner chat thread project conduit IDs and --confirm-owner-access to opt in.");
    state.configureOwner(bot,owner,chat);
    const id=await new Bridge(state,new MeterClient(socket),bot).connect(chat,thread,project,conduit);
    console.log(`Local binding ${id} created`);
  } else if (command === "revoke") {
    if (args.length !== 1 || !/^[1-9][0-9]*$/.test(args[0])) throw new Error("revoke requires a binding ID");
    state.revoke(Number(args[0]));
    console.log("Binding revoked; no backend data deleted");
  } else if (command === "run") {
    if (args.length>1 || (args[0] && !/^[1-9][0-9]*$/.test(args[0]))) throw new Error("run accepts an optional bot ID");
    const token = await readToken();
    const telegram = new TelegramHttp(token);
    const me=await telegram.getMe();
    if (!Number.isSafeInteger(me.id) || me.id<=0 || (args[0] && args[0]!==String(me.id))) throw new Error("Bot identity mismatch");
    const bot=String(me.id);
    const relay = new Relay(bot,state.store(),telegram);
    const meter = new MeterClient(socket);
    const bridge = new Bridge(state,meter,bot);
    const controls = new Controls(state,meter,telegram,bot);
    const actions = new MobileActions(state,telegram,bot,meter);
    state.recover();
    const stopping=new AbortController();
    const stop=()=>stopping.abort();
    process.once("SIGTERM",stop);process.once("SIGINT",stop);
    try {
      await relay.connect();
      const runner=new RelayRunner(signal=>relay.pollOnce(signal),[
        ()=>bridge.dispatchOnce(),()=>bridge.schedulesOnce(),()=>controls.runOnce(),()=>actions.runOnce(),()=>relay.deliverOnce(),
      ],where=>console.error(`Relay ${where} failed; retrying. Inspect local connection and binding status.`));
      await runner.run(stopping.signal);
    } finally { process.off("SIGTERM",stop);process.off("SIGINT",stop); }
  } else throw new Error("Use setup, preview, provision, provision-status, resume-provision, repair-provision, cancel-provision, abandon-provision, pair, revoke, or run");
} finally { db.close(); if (lock) { lock.exec("ROLLBACK"); lock.close(); } }
