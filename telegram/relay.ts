// The relay owns its transport state; Meter remains authoritative for Conduits.
export type TelegramUpdate = {
  update_id: number;
  message?: { from?: { id?: number }; chat?: { id?: number; type?: string }; message_thread_id?: number; text?: string; forward_origin?: unknown; forward_date?: unknown };
  callback_query?: { from?: { id?: number }; message?: { chat?: { id?: number; type?: string }; message_thread_id?: number }; data?: string };
};
export type Delivery = { binding: number; revision: number; source: string; part: number; chat: string; thread: string; text: string };
export interface RelayStore {
  offset(bot: string): Promise<number>;
  receive(bot: string, update: TelegramUpdate): Promise<void>;
  pending(bot: string): Promise<Delivery[]>;
  claim(delivery: Delivery): Promise<boolean>;
  finish(delivery: Delivery, outcome: "sent" | "uncertain"): Promise<void>;
  rateLimited(delivery: Delivery, seconds: number): Promise<void>;
  setBotUsername(bot: string, username: string): Promise<void>;
}
export interface TelegramTransport {
  getMe(): Promise<{ id: number; username?: string; has_topics_enabled?: boolean }>;
  createForumTopic(chat: string, name: string): Promise<{ message_thread_id: number }>;
  getWebhookInfo(): Promise<{ url: string }>;
  getUpdates(offset: number, signal?: AbortSignal): Promise<TelegramUpdate[]>;
  setMyCommands(): Promise<void>;
  sendRoot(chat: string, text: string): Promise<void>;
  sendRootOptions(chat: string, text: string, options: Array<{label:string;token:string}>): Promise<void>;
  sendConfirmation(chat: string, thread: string, text: string, token: string): Promise<void>;
  deleteForumTopic(chat: string, thread: string): Promise<void>;
  editForumTopic(chat: string, thread: string, name: string): Promise<void>;
  sendMessage(chat: string, thread: string, text: string): Promise<void>;
}

export class Relay {
  private readonly bot: string;
  private readonly store: RelayStore;
  private readonly telegram: TelegramTransport;
  constructor(bot: string, store: RelayStore, telegram: TelegramTransport) {
    if (!/^[1-9][0-9]*$/.test(bot)) throw new Error("invalid bot ID");
    this.bot = bot; this.store = store; this.telegram = telegram;
  }
  async connect() {
    const me = await this.telegram.getMe();
    if (!Number.isSafeInteger(me.id) || String(me.id) !== this.bot) throw new Error("bot identity mismatch");
    if (me.has_topics_enabled === false) throw new Error("Bot private topics are not enabled");
    await this.store.setBotUsername(this.bot,me.username ?? "");
    if ((await this.telegram.getWebhookInfo()).url) throw new Error("Telegram webhook is configured; remove it locally before polling");
    await this.store.offset(this.bot);
    await this.telegram.setMyCommands();
  }
  async pollOnce(signal?: AbortSignal) {
    const offset = await this.store.offset(this.bot);
    const updates = await this.telegram.getUpdates(offset,signal);
    // Offset only advances in the relay store, after each update is persisted or
    // discarded. Never skip an earlier update from the same response.
    for (const update of [...updates].sort((a, b) => a.update_id - b.update_id)) {
      if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) throw new Error("invalid Telegram update ID");
      await this.store.receive(this.bot, update);
    }
    return updates.length;
  }
  async deliverOnce() {
    for (const item of await this.store.pending(this.bot)) {
      if (!await this.store.claim(item)) continue;
      try {
        await this.telegram.sendMessage(item.chat, item.thread, item.text);
      } catch (error) {
        // An explicit 429 is a rejected send; a timeout may have succeeded.
        if (error instanceof TelegramRateLimit) await this.store.rateLimited(item,error.retryAfter);
        else await this.store.finish(item, "uncertain");
        continue;
      }
      await this.store.finish(item, "sent");
    }
  }
}

export class TelegramRateLimit extends Error {
  readonly retryAfter: number;
  constructor(seconds: number) { super("Telegram rate limit"); this.retryAfter = seconds; }
}

// The token remains in this transport object and is never sent to the daemon.
// Errors deliberately omit URLs, response bodies and transport exception text.
export class TelegramHttp implements TelegramTransport {
  private readonly token: string;
  constructor(token: string) {
    if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) throw new Error("invalid bot token");
    this.token = token;
  }
  private async call<T>(method: string, body: object, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(40000)]) : AbortSignal.timeout(40000),
      });
    } catch { throw new Error("Telegram transport failed"); }
    let json: { ok?: boolean; result?: T; error_code?: number; parameters?: { retry_after?: number } };
    try { json = await response.json() as typeof json; } catch { throw new Error("Invalid Telegram response"); }
    const retry = json.parameters?.retry_after;
    if ((response.status === 429 || json.error_code === 429) && typeof retry === "number" && Number.isFinite(retry) && retry > 0 && retry <= 86400) throw new TelegramRateLimit(retry);
    if (!response.ok || json.ok !== true || json.result === undefined) throw new Error(`Telegram ${method} failed`);
    return json.result;
  }
  getMe() { return this.call<{ id: number; username?: string; has_topics_enabled?: boolean }>("getMe", {}); }
  getWebhookInfo() { return this.call<{ url: string }>("getWebhookInfo", {}); }
  createForumTopic(chat: string, name: string) { return this.call<{ message_thread_id: number }>("createForumTopic", { chat_id: chat, name }); }
  getUpdates(offset: number, signal?: AbortSignal) { return this.call<TelegramUpdate[]>("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] },signal); }
  async setMyCommands() { await this.call("setMyCommands", { commands: [
    {command:"start",description:"Show help"}, {command:"menu",description:"Show controls"}, {command:"list",description:"List connected Conduits"},
    {command:"connect",description:"Connect a Conduit"}, {command:"rename",description:"Rename this Conduit after confirmation"},
    {command:"disconnect",description:"Disconnect this topic"}, {command:"remove",description:"Remove this topic after confirmation"},
  ] }); }
  async sendRoot(chat: string, text: string) { await this.call("sendMessage", { chat_id: chat, text }); }
  async sendRootOptions(chat: string, text: string, options: Array<{label:string;token:string}>) {
    await this.call("sendMessage", {chat_id:chat,text,reply_markup:{inline_keyboard:options.map(o=>[{text:o.label,callback_data:o.token}])}});
  }
  async sendConfirmation(chat: string, thread: string, text: string, token: string) {
    await this.call("sendMessage", { chat_id: chat, message_thread_id: Number(thread), text, reply_markup: { inline_keyboard: [[{ text: "Confirm", callback_data: token }]] } });
  }
  async deleteForumTopic(chat: string, thread: string) { await this.call("deleteForumTopic", { chat_id: chat, message_thread_id: Number(thread) }); }
  async editForumTopic(chat: string, thread: string, name: string) { await this.call("editForumTopic", { chat_id: chat, message_thread_id: Number(thread), name }); }
  async sendMessage(chat: string, thread: string, text: string) {
    await this.call("sendMessage", { chat_id: chat, message_thread_id: Number(thread), text });
  }
}
