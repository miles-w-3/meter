import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { TelegramState } from "./state.ts";
import { Relay, type TelegramTransport, type TelegramUpdate } from "./relay.ts";


class FakeTelegram implements TelegramTransport {
  async editForumTopic(_chat:string,_thread:string,_name:string){}

  async sendRootOptions(_chat:string,_text:string,_options:Array<{label:string;token:string}>){}

  async sendConfirmation(_chat:string,_thread:string,_text:string,_token:string){}
  async deleteForumTopic(_chat:string,_thread:string){}

  async createForumTopic(_chat:string,_name:string):Promise<{message_thread_id:number}>{throw new Error("not implemented");}

  updates: TelegramUpdate[] = [];
  sent: { chat: string; thread: string; text: string }[] = [];
  webhook = "";
  failSend = false;
  commands = 0; roots: string[] = [];
  async setMyCommands() { this.commands++; }
  async sendRoot(_chat: string, text: string) { this.roots.push(text); }
  async getMe() { return { id: 11 }; }
  async getWebhookInfo() { return { url: this.webhook }; }
  async getUpdates(offset: number) { return this.updates.filter(u => u.update_id >= offset); }
  async sendMessage(chat: string, thread: string, text: string) {
    if (this.failSend) throw new Error("ambiguous network failure");
    this.sent.push({ chat, thread, text });
  }
}
function message(id: number, from: number, chat: number, thread: number, text: string, type = "private"): TelegramUpdate {
  return { update_id: id, message: { from: { id: from }, chat: { id: chat, type }, message_thread_id: thread, is_topic_message: true, text } };
}

test("fake Telegram polling authenticates before persisting, deduplicates and routes delivery by topic", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = new TelegramState(db);
    state.configureOwner("11", "12", "12");
    const a = state.bind("11", "12", "21", "conduit-a");
    const b = state.bind("11", "12", "22", "conduit-b");
    const tg = new FakeTelegram(), store = state.store(), relay = new Relay("11", store, tg);
    tg.webhook = "https://example.invalid/";
    await assert.rejects(relay.connect(), /webhook/);
    tg.webhook = "";
    await relay.connect();
    assert.equal(tg.commands,1);
    tg.updates = [message(7,12,12,22,"travel"), message(1,99,12,21,"intruder"), message(2,12,12,21,"group", "group"),
      message(3,12,99,21,"wrong chat"), message(4,12,12,99,"unknown topic"), message(5,12,12,21,"/list"),
      message(6,12,12,21,"investments"), message(8,12,12,21,"forwarded")];
    tg.updates[7].message!.forward_origin = { type: "user" };
    await relay.pollOnce(); await relay.pollOnce();
    assert.equal(state.offset("11"), 9);
    const rows = db.prepare("SELECT binding,text FROM telegram_inbox ORDER BY update_id").all();
    assert.deepEqual(rows.map(x => [x.binding,x.text]), [[a,"investments"],[b,"travel"]]);
    // The following simulates daemon-correlated answers, not real inference.
    state.enqueue(b,1,"request/7",0,"travel reply");
    state.enqueue(a,1,"request/6",0,"investment reply");
    await relay.deliverOnce(); await relay.deliverOnce();
    assert.deepEqual(tg.sent.map(x => [x.thread,x.text]), [["21","investment reply"],["22","travel reply"]]);
    state.enqueue(a,1,"request/9",0,"must not leak"); state.revoke(a);
    await relay.deliverOnce();
    assert.equal(tg.sent.length,2);
    tg.updates.push(message(9,12,12,21,"after revoke"));
    await relay.pollOnce();
    assert.equal(db.prepare("SELECT count(*) AS n FROM telegram_inbox").get()?.n,2);
  } finally { db.close(); }
});

test("ambiguous send is not automatically retried", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const s = new TelegramState(db); s.configureOwner("11", "12", "12");
    const id = s.bind("11", "12", "21", "conduit-a");
    s.enqueue(id,1,"event",0,"private answer");
    s.enqueue(id,1,"event",1,"second part");
    const tg = new FakeTelegram(), relay = new Relay("11", s.store(), tg);
    tg.failSend = true; await relay.deliverOnce(); tg.failSend = false; await relay.deliverOnce();
    assert.deepEqual(db.prepare("SELECT state FROM telegram_outbox ORDER BY part").all().map(r => r.state), ["uncertain", "pending"]);
    assert.deepEqual(tg.sent, []);
  } finally { db.close(); }
});
