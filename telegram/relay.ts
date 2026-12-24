import { telegramHtml } from './render.ts';
// The relay owns its transport state; Meter remains authoritative for Conduits.
export type TelegramUpdate = {
  update_id: number;
  message?: { from?: { id?: number }; chat?: { id?: number; type?: string }; message_id?: number; message_thread_id?: number; is_topic_message?: boolean; forum_topic_created?: { name?: string }; photo?: unknown; document?: unknown; voice?: {file_id?:string; file_size?:number; duration?:number; mime_type?:string}; caption?: string; text?: string; forward_origin?: unknown; forward_date?: unknown };
  callback_query?: { id?: string; from?: { id?: number }; message?: { message_id?: number; chat?: { id?: number; type?: string }; message_thread_id?: number }; data?: string };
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
  answerCallback?(id:string): Promise<void>;
  modelMenu?(chat:string,thread:string,message:number|null,text:string,rows:Array<Array<{label:string;token:string}>>): Promise<void>;
  sendRootOptions(chat: string, text: string, options: Array<{label:string;token:string}>, thread?: string): Promise<void>;
  sendConfirmation(chat: string, thread: string, text: string, token: string): Promise<void>;
  deleteForumTopic(chat: string, thread: string): Promise<void>;
  editForumTopic(chat: string, thread: string, name: string): Promise<void>;
  sendMessage(chat: string, thread: string, text: string): Promise<void>;
  sendRichMessage?(chat: string, thread: string, text: string): Promise<void>;
  sendTyping?(chat: string, thread: string): Promise<void>;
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
      const id=update.callback_query?.id;
      if (id && this.telegram.answerCallback) await this.telegram.answerCallback(id).catch(()=>{});
    }
    return updates.length;
  }
  async deliverOnce() {
    for (const item of await this.store.pending(this.bot)) {
      if (!await this.store.claim(item)) continue;
      try {
        // These namespaces also contain some notices; the store currently has
        // no separate assistant-output content kind.
        if (/^(request|reply|schedule)\//.test(item.source) && this.telegram.sendRichMessage)
          await this.telegram.sendRichMessage(item.chat, item.thread, item.text);
        else await this.telegram.sendMessage(item.chat, item.thread, item.text);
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

export class TelegramEntityError extends Error {
  constructor() { super('Telegram rejected message entities'); }
}

class TelegramThinkingRejected extends Error {
  constructor() { super('Telegram rejected thinking draft'); }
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
    let json: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    try { json = await response.json() as typeof json; } catch { throw new Error("Invalid Telegram response"); }
    const retry = json.parameters?.retry_after;
    if ((response.status === 429 || json.error_code === 429) && typeof retry === "number" && Number.isFinite(retry) && retry > 0 && retry <= 86400) throw new TelegramRateLimit(retry);
    // Only a consistent, explicit client rejection of the empty draft permits
    // the literal placeholder fallback. Never retry an uncertain outcome.
    if (method === 'sendMessageDraft' && (body as {text?:unknown}).text === '' &&
        response.status === 400 && json.error_code === 400 && json.ok === false &&
        json.result === undefined && typeof json.description === 'string' && json.description.trim() !== '') throw new TelegramThinkingRejected();
    // A second send is safe only after an explicit format/method rejection.
    if (json.ok === false && response.status === json.error_code && typeof json.description === 'string' &&
        (((method === 'sendRichMessage' || method === 'sendRichMessageDraft') && json.error_code === 404 && /^not found$/i.test(json.description.trim())) ||
         (json.error_code === 400 && /can't parse entities|cannot parse entities/i.test(json.description)) ||
         ((method === 'sendRichMessage' || method === 'sendRichMessageDraft') && json.error_code === 400 && /can't parse|cannot parse|invalid (?:rich message|markdown)/i.test(json.description)))) throw new TelegramEntityError();
    if (!response.ok || json.ok !== true || json.result === undefined) throw new Error(`Telegram ${method} failed`);
    return json.result;
  }
  getMe() { return this.call<{ id: number; username?: string; has_topics_enabled?: boolean }>("getMe", {}); }
  getWebhookInfo() { return this.call<{ url: string }>("getWebhookInfo", {}); }
  createForumTopic(chat: string, name: string) { return this.call<{ message_thread_id: number }>("createForumTopic", { chat_id: chat, name }); }
  getUpdates(offset: number, signal?: AbortSignal) { return this.call<TelegramUpdate[]>("getUpdates", { offset, timeout: 30, allowed_updates: ["message", "callback_query"] },signal); }
  async setMyCommands() { await this.call("setMyCommands", { commands: [
    {command:"help",description:"List commands"}, {command:"thinking",description:"Change thinking level"}, {command:"codex",description:"Show Codex allowance and resets"},
    {command:"start",description:"Show help"}, {command:"menu",description:"Show controls"}, {command:"list",description:"List connected Conduits"}, {command:"send",description:"Send a file from this Conduit export directory"},
    {command:"connect",description:"Connect a Conduit"}, {command:"new",description:"Create a Conduit and topic"}, {command:"rename",description:"Rename this Conduit after confirmation"},
    {command:"model",description:"Choose model and thinking"}, {command:"status",description:"Show topic work status"}, {command:"context",description:"Show estimated context usage"}, {command:"workers",description:"List workers"}, {command:"queue",description:"List queued work"}, {command:"replace",description:"Replace idle supervisor after confirmation"}, {command:"stop",description:"Stop the current run"},
    {command:"disconnect",description:"Disconnect this topic"}, {command:"remove",description:"Remove this topic after confirmation"},
  ] }); }
  async sendRoot(chat: string, text: string) { await this.call("sendMessage", { chat_id: chat, text }); }
  async answerCallback(id:string) {
    await this.call('answerCallbackQuery',{callback_query_id:id},AbortSignal.timeout(2000));
  }
  async modelMenu(chat:string,thread:string,message:number|null,text:string,rows:Array<Array<{label:string;token:string}>>) {
    const reply_markup={inline_keyboard:rows.map(row=>row.map(o=>({text:o.label,callback_data:o.token})))};
    const target=message ? {message_id:message} : {message_thread_id:Number(thread)};
    await this.call(message ? 'editMessageText' : 'sendMessage',{chat_id:chat,...target,text,reply_markup});
  }
  async sendRootOptions(chat: string, text: string, options: Array<{label:string;token:string}>, thread?: string) {
    await this.call("sendMessage", {chat_id:chat,...(thread ? {message_thread_id:Number(thread)} : {}),text,reply_markup:{inline_keyboard:options.map(o=>[{text:o.label,callback_data:o.token}])}});
  }
  async sendConfirmation(chat: string, thread: string, text: string, token: string) {
    await this.call("sendMessage", { chat_id: chat, message_thread_id: Number(thread), text, reply_markup: { inline_keyboard: [[{ text: "Confirm", callback_data: token }]] } });
  }
  async deleteForumTopic(chat: string, thread: string) { await this.call("deleteForumTopic", { chat_id: chat, message_thread_id: Number(thread) }); }
  async editForumTopic(chat: string, thread: string, name: string) { await this.call("editForumTopic", { chat_id: chat, message_thread_id: Number(thread), name }); }
  // Fixed-host bounded inbound transport. Voice/audio are not supported.
  async downloadMedia(fileId:string,kind:'photo'|'document',signal?:AbortSignal) {
    if(!/^[A-Za-z0-9_-]{1,256}$/.test(fileId) || (kind!=='photo' && kind!=='document')) throw new Error('Invalid media request');
    const metadata=await this.call<{file_path?:unknown;file_size?:unknown}>('getFile',{file_id:fileId},signal);
    const cap=2_000_000;
    const path=metadata.file_path,size=metadata.file_size;
    const allowed=kind==='photo' ? /^photos\/file_[0-9]+\.(?:jpg|jpeg|png)$/i : /^documents\/file_[0-9]+\.(?:pdf|txt|md|csv|png|jpg|jpeg)$/i;
    if(typeof path!=='string' || !allowed.test(path) || typeof size!=='number' || !Number.isSafeInteger(size) || size<=0 || size>cap) throw new Error('Invalid media metadata');
    let response:Response;
    try {response=await fetch(`https://api.telegram.org/file/bot${this.token}/${path}`,{redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(30000)]):AbortSignal.timeout(30000)});}
    catch {throw new Error('Media download failed');}
    if(response.status===429) {
      const retry=Number(response.headers.get('retry-after'));
      if(Number.isFinite(retry) && retry>0 && retry<=86400) throw new TelegramRateLimit(retry);
    }
    if(!response.ok || !response.body) throw new Error('Media download failed');
    const declared=response.headers.get('content-length');
    if(declared!==null && (!/^[0-9]+$/.test(declared) || Number(declared)>cap || Number(declared)!==size)) {await response.body.cancel().catch(()=>{});throw new Error('Invalid media size');}
    const reader=response.body.getReader(),chunks:Buffer[]=[];let total=0;
    try {
      while(true) {const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>cap || total>size)throw new Error('Invalid media size');chunks.push(Buffer.from(value));}
      if(total!==size)throw new Error('Invalid media size');
      return Buffer.concat(chunks,total);
    } catch(error) {if(error instanceof Error && error.message==='Invalid media size')throw error;throw new Error('Media download failed');}
    finally {await reader.cancel().catch(()=>{});}
  }
  // The scoped export worker supplies bytes; this transport never opens paths
  // or infers files from assistant text.
  async sendExport(chat:string,thread:string,kind:'photo'|'document',name:string,mime:string,data:Uint8Array,caption='') {
    if(!/^[1-9][0-9]*$/.test(chat) || !/^[1-9][0-9]*$/.test(thread) || !Number.isSafeInteger(Number(chat)) || !Number.isSafeInteger(Number(thread))) throw new Error('Invalid export destination');
    if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(name) || name.includes('..') || caption.length>1024 || !caption.isWellFormed() || !data.length || data.length>5_000_000) throw new Error('Invalid export');
    const allowed=kind==='photo' ? ['image/jpeg','image/png'] : kind==='document' ? ['text/plain','application/pdf','image/jpeg','image/png'] : [];
    const extensions:Record<string,RegExp>={'text/plain':/\.(?:txt|md|csv)$/i,'application/pdf':/\.pdf$/i,'image/png':/\.png$/i,'image/jpeg':/\.jpe?g$/i};
    if(!allowed.includes(mime) || !extensions[mime]?.test(name) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(caption)) throw new Error('Invalid export type');
    if(mime==='text/plain') {try{const decoded=new TextDecoder('utf-8',{fatal:true}).decode(data);if(decoded.includes('\0'))throw new Error();}catch{throw new Error('Invalid export type');}}
    const starts=(signature:number[])=>signature.every((value,index)=>data[index]===value);
    if(mime==='image/png' && !starts([137,80,78,71,13,10,26,10])) throw new Error('Invalid export type');
    if(mime==='image/jpeg' && !starts([255,216,255])) throw new Error('Invalid export type');
    if(mime==='application/pdf' && !starts([37,80,68,70,45])) throw new Error('Invalid export type');
    const method=kind==='photo'?'sendPhoto':'sendDocument', field=kind==='photo'?'photo':'document';
    const form=new FormData();form.set('chat_id',chat);form.set('message_thread_id',thread);if(caption)form.set('caption',caption);
    form.set(field,new Blob([Uint8Array.from(data)],{type:mime}),name);
    let response:Response;
    try {response=await fetch(`https://api.telegram.org/bot${this.token}/${method}`,{method:'POST',body:form,signal:AbortSignal.timeout(40000)});}
    catch {throw new Error('Telegram export transport failed or outcome unknown');}
    let json:{ok?:boolean;result?:{message_id?:number};error_code?:number;parameters?:{retry_after?:number}};
    try {json=await response.json() as typeof json;}catch{throw new Error('Telegram export response invalid or outcome unknown');}
    const retry=json.parameters?.retry_after;
    if((response.status===429 || json.error_code===429) && typeof retry==='number' && Number.isFinite(retry) && retry>0 && retry<=86400) throw new TelegramRateLimit(retry);
    if(!response.ok || json.ok!==true || !Number.isSafeInteger(json.result?.message_id) || json.result!.message_id!<=0) throw new Error('Telegram export rejected or outcome unknown');
    return json.result!.message_id!;
  }
  // All draft attempts share the same deadline, including the plain fallback.
  async sendMessageDraft(chat: string, thread: string, id: number, text: string) {
    const target = {chat_id:chat,message_thread_id:Number(thread),draft_id:id};
    const signal = AbortSignal.timeout(2000);
    try { await this.call('sendRichMessageDraft', {...target,rich_message:{markdown:text}}, signal); }
    catch (error) {
      if (!(error instanceof TelegramEntityError)) throw error;
      await this.sendHtmlWithFallback('sendMessageDraft', target, text, signal);
    }
  }
  async sendThinkingDraft(chat: string, thread: string, id: number) {
    const target = {chat_id:chat,message_thread_id:Number(thread),draft_id:id};
    const signal = AbortSignal.timeout(2000);
    try { await this.call('sendMessageDraft', {...target,text:''}, signal); }
    catch (error) {
      if (!(error instanceof TelegramThinkingRejected)) throw error;
      await this.call('sendMessageDraft', {...target,text:'Thinking…'}, signal);
    }
  }
  async sendTyping(chat: string, thread: string) { await this.call("sendChatAction", {chat_id:chat,message_thread_id:Number(thread),action:"typing"}, AbortSignal.timeout(2000)); }
  async sendMessage(chat: string, thread: string, text: string) {
    await this.call('sendMessage', {chat_id:chat,message_thread_id:Number(thread),text});
  }
  private async sendHtmlWithFallback(method: string, target: object, text: string, signal?: AbortSignal) {
    try { await this.call(method, {...target,text:telegramHtml(text),parse_mode:'HTML'}, signal); }
    catch (error) {
      if (!(error instanceof TelegramEntityError)) throw error;
      await this.call(method, {...target,text}, signal);
    }
  }
  async sendRichMessage(chat: string, thread: string, text: string) {
    const target = {chat_id:chat,message_thread_id:Number(thread)};
    try { await this.call('sendRichMessage', {...target,rich_message:{markdown:text}}); }
    catch (error) {
      if (!(error instanceof TelegramEntityError)) throw error;
      await this.sendHtmlWithFallback('sendMessage', target, text);
    }
  }
}
