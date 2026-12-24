import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Delivery, RelayStore, TelegramUpdate } from "./relay.ts";
import { splitTelegramText } from './render.ts';
import {parseInboundMedia} from './inbound-media.ts';
import { ExportJournal } from './export-journal.ts';

// Relay-owned transport state. An explicit owner selection creates a binding;
// Meter remains authoritative for Conduits and ordinary capabilities.
export class TelegramState {
  private readonly db: DatabaseSync;
  private readonly exportJournal: ExportJournal;
  constructor(db: DatabaseSync) {
    this.db = db;
    this.exportJournal = new ExportJournal(db);
    // Reduce residual content in SQLite pages; journal/WAL files and backups
    // still require normal private-storage and retention controls.
    db.exec("PRAGMA secure_delete=ON");
    db.exec(`
      CREATE TABLE IF NOT EXISTS telegram_callback_tokens (
        token TEXT PRIMARY KEY, kind TEXT NOT NULL, bot TEXT NOT NULL, owner TEXT NOT NULL, chat TEXT NOT NULL,
        thread TEXT, binding INTEGER, revision INTEGER, action TEXT NOT NULL,
        project TEXT, conduit TEXT, name TEXT, generation INTEGER, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS telegram_operations (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('connect','rename','topic','delete')),
        bot TEXT NOT NULL, update_id INTEGER, binding INTEGER, revision INTEGER, chat TEXT NOT NULL, thread TEXT,
        project TEXT, conduit TEXT, name TEXT, action TEXT, generation INTEGER, state TEXT NOT NULL,
        CHECK(
          (kind='connect' AND update_id IS NOT NULL AND project IS NOT NULL AND conduit IS NOT NULL AND generation IS NOT NULL) OR
          (kind='topic' AND update_id IS NOT NULL AND binding IS NOT NULL AND revision IS NOT NULL AND thread IS NOT NULL AND action IS NOT NULL) OR
          (kind='rename' AND binding IS NOT NULL AND revision IS NOT NULL AND thread IS NOT NULL AND project IS NOT NULL AND conduit IS NOT NULL AND name IS NOT NULL) OR
          (kind='delete' AND binding IS NOT NULL AND thread IS NOT NULL)
        )
      );
      CREATE UNIQUE INDEX IF NOT EXISTS telegram_operation_update ON telegram_operations(kind,bot,update_id) WHERE kind IN ('connect','topic');
      CREATE UNIQUE INDEX IF NOT EXISTS telegram_operation_binding ON telegram_operations(kind,binding) WHERE kind IN ('rename','delete');
      CREATE INDEX IF NOT EXISTS telegram_operation_pending ON telegram_operations(kind,bot,state);
      CREATE TABLE IF NOT EXISTS telegram_model_jobs (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, binding INTEGER NOT NULL, revision INTEGER NOT NULL,
        kind TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, created INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_model_tokens (
        token TEXT PRIMARY KEY, bot TEXT NOT NULL, owner TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL,
        binding INTEGER NOT NULL, revision INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS telegram_replacements (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, owner TEXT NOT NULL, binding INTEGER NOT NULL, revision INTEGER NOT NULL,
        chat TEXT NOT NULL, thread TEXT NOT NULL, project TEXT NOT NULL, conduit TEXT NOT NULL, expected TEXT NOT NULL,
        confirm_token TEXT NOT NULL, cancel_token TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_runtime_observations (
        binding INTEGER NOT NULL, revision INTEGER NOT NULL, supervisor TEXT NOT NULL, target TEXT, observed INTEGER NOT NULL,
        PRIMARY KEY(binding,revision)
      );
      CREATE TABLE IF NOT EXISTS telegram_runtime_commands (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, binding INTEGER NOT NULL, revision INTEGER NOT NULL,
        command TEXT NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL, supervisor TEXT, target TEXT,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_manual_topics (
        bot TEXT NOT NULL, owner TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, name TEXT NOT NULL,
        state TEXT NOT NULL, token TEXT, expires INTEGER, retry_at INTEGER NOT NULL DEFAULT 0,
        project TEXT, conduit TEXT, PRIMARY KEY(bot,chat,thread)
      );
      CREATE TABLE IF NOT EXISTS telegram_provision_notices (
        bot TEXT NOT NULL, key TEXT NOT NULL, owner TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT,
        text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY(bot,key)
      );
      CREATE TABLE IF NOT EXISTS telegram_new_jobs (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, chat TEXT NOT NULL, name TEXT NOT NULL,
        project TEXT, conduit TEXT, state TEXT NOT NULL, PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_bot_names (bot TEXT PRIMARY KEY, username TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_provision_generation (provision TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_provisions (
        id TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, project TEXT NOT NULL,
        conduit TEXT NOT NULL, name TEXT NOT NULL, cursor INTEGER NOT NULL,
        state TEXT NOT NULL, thread TEXT, binding INTEGER, created INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS telegram_provision_unresolved ON telegram_provisions(bot,conduit)
        WHERE state IN ('creating','created','uncertain','cancelled');
      CREATE TABLE IF NOT EXISTS telegram_rate_limits (bot TEXT PRIMARY KEY, retry_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS telegram_controls (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, chat TEXT NOT NULL,
        command TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', retry_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_owners (
        bot TEXT PRIMARY KEY, owner TEXT NOT NULL, chat TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS telegram_bindings (
        id INTEGER PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL,
        thread TEXT NOT NULL, conduit TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS telegram_active_conduit ON telegram_bindings(bot, conduit) WHERE active=1;
      CREATE UNIQUE INDEX IF NOT EXISTS telegram_active_thread ON telegram_bindings(bot, chat, thread) WHERE active=1;
      CREATE TABLE IF NOT EXISTS telegram_inbox (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, binding INTEGER NOT NULL,
        revision INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(bot, update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_projects (
        binding INTEGER PRIMARY KEY, project TEXT NOT NULL, cursor INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS telegram_requests (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_inbound_photos (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, file_id TEXT NOT NULL, bytes BLOB,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_inbound_documents (
        bot TEXT NOT NULL, update_id INTEGER NOT NULL, file_id TEXT NOT NULL, bytes BLOB,
        token TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(bot,update_id)
      );
      CREATE TABLE IF NOT EXISTS telegram_backoff (
        binding INTEGER NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL,
        part INTEGER NOT NULL, retry_at INTEGER NOT NULL,
        PRIMARY KEY(binding,revision,source,part)
      );
      CREATE TABLE IF NOT EXISTS telegram_outbox (
        binding INTEGER NOT NULL, revision INTEGER NOT NULL, source TEXT NOT NULL,
        part INTEGER NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','sent','uncertain','cancelled')),
        PRIMARY KEY(binding, revision, source, part)
      );
    `);
    // Migration and privacy cleanup share one transaction. Existing callback
    // tokens keep their owner, target, expiry and used status across upgrades.
    db.exec("BEGIN IMMEDIATE");
    try {
      const exists=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if (exists('telegram_topic_actions')) {
        if (!db.prepare("SELECT 1 FROM pragma_table_info('telegram_topic_actions') WHERE name='name'").get()) db.exec('ALTER TABLE telegram_topic_actions ADD COLUMN name TEXT');
        if (exists('telegram_rename_proposals')) {
          db.exec(`UPDATE telegram_topic_actions SET name=(SELECT n.name FROM telegram_rename_proposals n WHERE n.bot=telegram_topic_actions.bot AND n.update_id=telegram_topic_actions.update_id)
            WHERE action='rename' AND name IS NULL`);
          db.exec('DROP TABLE telegram_rename_proposals');
        }
        db.exec(`INSERT INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,name,state)
          SELECT 'topic',bot,update_id,binding,revision,chat,thread,action,name,state FROM telegram_topic_actions`);
        db.exec('DROP TABLE telegram_topic_actions');
      } else if (exists('telegram_rename_proposals')) throw new Error('Orphaned legacy rename proposals require local review');
      if (exists('telegram_connect_jobs')) {
        db.exec(`INSERT INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state)
          SELECT 'connect',bot,update_id,chat,project,conduit,generation,state FROM telegram_connect_jobs`);
        db.exec('DROP TABLE telegram_connect_jobs');
      }
      if (exists('telegram_rename_jobs')) {
        db.exec(`INSERT INTO telegram_operations(kind,bot,binding,revision,chat,thread,project,conduit,name,state)
          SELECT 'rename',bot,binding,revision,chat,thread,project,conduit,name,state FROM telegram_rename_jobs`);
        db.exec('DROP TABLE telegram_rename_jobs');
      }
      if (exists('telegram_topic_deletions')) {
        db.exec(`INSERT INTO telegram_operations(kind,bot,binding,chat,thread,state)
          SELECT 'delete',bot,binding,chat,thread,state FROM telegram_topic_deletions`);
        db.exec('DROP TABLE telegram_topic_deletions');
      }
      if (exists('telegram_connect_callbacks')) {
        db.exec(`INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,action,project,conduit,generation,expires,used)
          SELECT token,'connect',bot,owner,chat,'connect',project,conduit,generation,expires,used FROM telegram_connect_callbacks`);
        db.exec('DROP TABLE telegram_connect_callbacks');
      }
      if (exists('telegram_callbacks')) {
        if (exists('telegram_callback_renames')) db.exec(`INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,thread,binding,revision,action,project,conduit,name,expires,used)
          SELECT c.token,'topic',c.bot,c.owner,c.chat,c.thread,c.binding,c.revision,c.action,r.project,r.conduit,r.name,c.expires,c.used
          FROM telegram_callbacks c LEFT JOIN telegram_callback_renames r ON r.token=c.token`);
        else db.exec(`INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,thread,binding,revision,action,expires,used)
          SELECT token,'topic',bot,owner,chat,thread,binding,revision,action,expires,used FROM telegram_callbacks`);
        db.exec('DROP TABLE telegram_callbacks');
        if (exists('telegram_callback_renames')) db.exec('DROP TABLE telegram_callback_renames');
      }
      // Remove any abandoned pre-disable voice journal. Never replay its
      // unadmitted work. Already admitted requests retain their receipt so the
      // ordinary bridge can observe their result, but no audio is processed.
      if (exists('telegram_voice_jobs')) {
        db.exec(`
          UPDATE telegram_inbox SET text='' WHERE EXISTS
            (SELECT 1 FROM telegram_voice_jobs v WHERE v.bot=telegram_inbox.bot AND v.update_id=telegram_inbox.update_id);
          INSERT OR IGNORE INTO telegram_requests(bot,update_id,state)
            SELECT bot,update_id,'done' FROM telegram_voice_jobs;
          DROP TABLE telegram_voice_jobs;
        `);
      }
      // Active pending/uncertain bodies remain available for recovery.
      db.exec(`
      UPDATE telegram_inbox SET text='' WHERE text<>'' AND (
        EXISTS (SELECT 1 FROM telegram_requests r WHERE r.bot=telegram_inbox.bot AND r.update_id=telegram_inbox.update_id AND r.state IN ('accepted','done'))
        OR NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_inbox.binding AND b.revision=telegram_inbox.revision AND b.active=1)
      );
      UPDATE telegram_outbox SET text='' WHERE text<>'' AND (
        state IN ('sent','cancelled') OR NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_outbox.binding AND b.revision=telegram_outbox.revision AND b.active=1)
      );
      UPDATE telegram_outbox SET state='cancelled' WHERE state='pending' AND NOT EXISTS (
        SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_outbox.binding AND b.revision=telegram_outbox.revision AND b.active=1
      );
      `);
      if (!db.prepare("SELECT 1 FROM pragma_table_info('telegram_new_jobs') WHERE name='thread'").get()) db.exec("ALTER TABLE telegram_new_jobs ADD COLUMN thread TEXT");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('telegram_model_jobs') WHERE name='message_id'").get())
        db.exec('ALTER TABLE telegram_model_jobs ADD COLUMN message_id INTEGER');
      if (!db.prepare("SELECT 1 FROM pragma_table_info('telegram_model_jobs') WHERE name='created'").get()) db.exec("ALTER TABLE telegram_model_jobs ADD COLUMN created INTEGER NOT NULL DEFAULT 0");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('telegram_controls') WHERE name='thread'").get())
        db.exec('ALTER TABLE telegram_controls ADD COLUMN thread TEXT');
      for (const table of ['telegram_projects','telegram_provisions']) {
        if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name='reply_cursor'`).get())
          db.exec(`ALTER TABLE ${table} ADD COLUMN reply_cursor INTEGER`);
      }
      db.exec("COMMIT");
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }

  private atomic<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result=operation();this.db.exec("COMMIT");return result; }
    catch (error) { this.db.exec("ROLLBACK");throw error; }
  }

  bind(bot: string, chat: string, thread: string, conduit: string) {
    if (![bot, chat, thread, conduit].every(x => typeof x === "string" && x.length > 0)) throw new Error("invalid binding");
    if (this.db.prepare("SELECT 1 FROM telegram_operations WHERE kind='delete' AND bot=? AND chat=? AND thread=? AND state IN ('pending','sending','uncertain')").get(bot,chat,thread)) throw new Error("Topic deletion requires local review");
    if (this.db.prepare("SELECT 1 FROM telegram_replacements WHERE bot=? AND (conduit=? OR (chat=? AND thread=?)) AND state IN ('applying','uncertain')").get(bot,conduit,chat,thread)) throw new Error('Replacement requires local review');
    const result = this.db.prepare("INSERT INTO telegram_bindings(bot,chat,thread,conduit) VALUES(?,?,?,?)").run(bot, chat, thread, conduit);
    return Number(result.lastInsertRowid);
  }

  revoke(id: number) { this.atomic(()=>this.revokeInTransaction(id)); }

  private revokeInTransaction(id: number) {
    this.db.prepare("UPDATE telegram_bindings SET active=0, revision=revision+1 WHERE id=? AND active=1").run(id);
    this.exportJournal.revoke(id);
    this.db.prepare("UPDATE telegram_inbox SET text='' WHERE binding=? AND text<>''").run(id);
    this.db.prepare("DELETE FROM telegram_inbound_photos WHERE EXISTS (SELECT 1 FROM telegram_inbox i WHERE i.bot=telegram_inbound_photos.bot AND i.update_id=telegram_inbound_photos.update_id AND i.binding=?)").run(id);
    // Revocation blocks delivery, but sending/uncertain states still record
    // whether Telegram may have accepted an in-flight message.
    this.db.prepare("UPDATE telegram_outbox SET text='', state=CASE WHEN state='pending' THEN 'cancelled' ELSE state END WHERE binding=?").run(id);
    this.db.prepare("UPDATE telegram_model_jobs SET state='cancelled',payload='' WHERE binding=? AND state='pending'").run(id);
    this.db.prepare("DELETE FROM telegram_model_tokens WHERE binding=?").run(id);
    this.db.prepare("UPDATE telegram_replacements SET state='cancelled' WHERE binding=? AND state IN ('offer_sending','offered','offer_uncertain','confirmed')").run(id);
    this.db.prepare("UPDATE telegram_operations SET state='cancelled' WHERE kind='topic' AND binding=? AND state='pending'").run(id);
    this.db.prepare("UPDATE telegram_operations SET state='cancelled' WHERE kind='rename' AND binding=? AND state IN ('pending_backend','pending_topic')").run(id);
  }

  issueConnectButton(bot: string, chat: string, project: string, conduit: string, thread: string | null = null) {
    this.assertOwnerChat(bot,chat);
    if (!/^[0-9a-f-]{36}$/i.test(project) || !/^[0-9a-f-]{36}$/i.test(conduit)) throw new Error('invalid Conduit identity');
    const token=`a_${randomUUID()}`;
    const result=this.db.prepare(`INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,action,project,conduit,generation,expires,thread)
      SELECT ?,'connect',o.bot,o.owner,o.chat,'connect',?,?,COALESCE((SELECT MAX(id) FROM telegram_bindings WHERE bot=o.bot AND conduit=?),0),?,?
      FROM telegram_owners o WHERE o.bot=? AND o.chat=?
      AND NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.bot=o.bot AND b.conduit=? AND b.active=1)
      AND NOT EXISTS (SELECT 1 FROM telegram_provisions p WHERE p.bot=o.bot AND p.conduit=? AND p.state IN ('creating','created','uncertain','cancelled'))`).run(token,project,conduit,conduit,Date.now()+300000,thread,bot,chat,conduit,conduit);
    return result.changes===1 ? token : undefined;
  }

  setBotUsername(bot: string, username: string) {
    if (!/^[1-9][0-9]*$/.test(bot)) throw new Error("invalid bot identity");
    if (!username) { this.db.prepare("DELETE FROM telegram_bot_names WHERE bot=?").run(bot); return; }
    if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) throw new Error("invalid bot username");
    this.db.prepare("INSERT INTO telegram_bot_names VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET username=excluded.username").run(bot,username);
  }
  botUsername(bot: string) {
    const row = this.db.prepare("SELECT username FROM telegram_bot_names WHERE bot=?").get(bot);
    return row ? String(row.username) : undefined;
  }
  assertNoUnresolvedProvision(bot: string, conduit: string) {
    if (this.db.prepare("SELECT 1 FROM telegram_provisions WHERE bot=? AND conduit=? AND state IN ('creating','created','uncertain','cancelled')").get(bot,conduit)) throw new Error("Conduit has an unresolved topic provision requiring local review");
  }
  beginProvision(bot: string, chat: string, project: string, conduit: string, name: string, cursor: number, generation?: number, replyCursor: number | null = null) {
    this.assertOwnerChat(bot,chat);
    if (!/^[0-9a-f-]{36}$/i.test(project) || !/^[0-9a-f-]{36}$/i.test(conduit) || !name.trim() || Array.from(name).length > 128 || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("invalid provisioning request");
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM telegram_bindings WHERE bot=? AND conduit=? AND active=1").get(bot,conduit)) throw new Error("Conduit already connected");
      const current=Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM telegram_bindings WHERE bot=? AND conduit=?').get(bot,conduit)!.n);
      if (generation!==undefined && generation!==current) throw new Error('Binding generation changed');
      this.db.prepare("INSERT INTO telegram_provisions(id,bot,chat,project,conduit,name,cursor,state,created,reply_cursor) VALUES(?,?,?,?,?,?,?,'creating',?,?)").run(id,bot,chat,project,conduit,name,cursor,Date.now(),replyCursor);
      if (generation!==undefined) this.db.prepare('INSERT INTO telegram_provision_generation VALUES(?,?)').run(id,generation);
      this.db.exec("COMMIT");
      return id;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  provision(id: string) {
    return this.db.prepare("SELECT id,bot,chat,project,conduit,name,cursor,reply_cursor,state,thread,binding FROM telegram_provisions WHERE id=?").get(id) as undefined | {id:string;bot:string;chat:string;project:string;conduit:string;name:string;cursor:number;reply_cursor:number|null;state:string;thread:string|null;binding:number|null};
  }
  provisions() {
    return this.db.prepare("SELECT id,bot,chat,project,conduit,name,state,thread,binding FROM telegram_provisions ORDER BY created,id").all();
  }
  provisionUncertain(id: string) {
    this.db.prepare("UPDATE telegram_provisions SET state='uncertain' WHERE id=? AND state='creating'").run(id);
  }
  provisionCreated(id: string, thread: number) {
    if (!Number.isSafeInteger(thread) || thread <= 0) throw new Error("Invalid topic ID");
    const changed = this.db.prepare("UPDATE telegram_provisions SET thread=?,state=CASE WHEN state='creating' THEN 'created' ELSE state END WHERE id=? AND state IN ('creating','cancelled') AND thread IS NULL").run(String(thread),id);
    if (changed.changes !== 1) throw new Error("Provision state changed");
  }
  cancelProvision(id: string) {
    return this.db.prepare("UPDATE telegram_provisions SET state='cancelled' WHERE id=? AND state IN ('creating','created','uncertain')").run(id).changes === 1;
  }
  // Local operator attests the ID belongs to the topic created by this intent.
  // Callers must hold the relay singleton lock, so no create call is in flight.
  repairProvision(id: string, thread: number) {
    if (!Number.isSafeInteger(thread) || thread <= 0) throw new Error("Invalid topic ID");
    return this.db.prepare("UPDATE telegram_provisions SET state='created',thread=? WHERE id=? AND state IN ('creating','uncertain') AND thread IS NULL").run(String(thread),id).changes === 1;
  }
  // A local operator has verified no remote topic remains; retain the audit row.
  abandonProvision(id: string) {
    return this.db.prepare("UPDATE telegram_provisions SET state='abandoned' WHERE id=? AND state IN ('creating','created','uncertain','cancelled')").run(id).changes === 1;
  }
  finishProvision(id: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const p = this.provision(id);
      if (!p) throw new Error("Provision not found");
      if (p.state === 'bound' && p.binding) {
        if (!this.isActive(p.binding,1)) throw new Error("Binding was revoked");
        this.db.exec("COMMIT"); return p.binding;
      }
      if (p.state !== 'created' || !p.thread) throw new Error("Provision requires local review");
      const generation=this.db.prepare('SELECT generation FROM telegram_provision_generation WHERE provision=?').get(id);
      if (generation && Number(generation.generation)!==Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM telegram_bindings WHERE bot=? AND conduit=?').get(p.bot,p.conduit)!.n)) throw new Error('Binding generation changed');
      this.assertOwnerChat(p.bot,p.chat);
      const binding = this.bind(p.bot,p.chat,p.thread,p.conduit);
      this.linkProject(binding,p.project,Number(p.cursor),p.reply_cursor);
      this.enqueue(binding,1,`provision/${id}`,0,`Connected to ${p.name}. Before sending a turn, use /model to check or select a model if none is configured. Messages in this topic go to the same Meter Conduit and use its normal capabilities.`);
      this.db.prepare("UPDATE telegram_provisions SET state='bound',binding=? WHERE id=? AND state='created'").run(binding,id);
      this.db.exec("COMMIT");
      return binding;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  isActive(id: number, revision: number) {
    return !!this.db.prepare("SELECT 1 FROM telegram_bindings WHERE id=? AND revision=? AND active=1").get(id,revision);
  }

  // This is an explicit local configuration operation, not Telegram pairing.
  // Identity changes require separate revocation to avoid silently transferring access.
  configureOwner(bot: string, owner: string, chat: string) {
    if (!/^[1-9][0-9]*$/.test(bot) || !/^[1-9][0-9]*$/.test(owner) || !/^[1-9][0-9]*$/.test(chat)) throw new Error("invalid identity");
    const old = this.db.prepare("SELECT owner,chat FROM telegram_owners WHERE bot=?").get(bot);
    if (old && (old.owner !== owner || old.chat !== chat)) throw new Error("owner identity cannot be changed");
    this.db.prepare("INSERT OR IGNORE INTO telegram_owners(bot,owner,chat) VALUES(?,?,?)").run(bot, owner, chat);
  }
  assertOwnerChat(bot: string, chat: string) {
    const row = this.db.prepare("SELECT chat FROM telegram_owners WHERE bot=?").get(bot);
    if (!row || row.chat !== chat) throw new Error("Chat is not locally authorized");
  }
  offset(bot: string) {
    const row = this.db.prepare("SELECT offset FROM telegram_owners WHERE bot=?").get(bot);
    if (!row) throw new Error("bot is not configured");
    return Number(row.offset);
  }
  // Advance only after durable acceptance or discard, including unsupported or
  // unauthenticated updates. Validate identities locally before storing input.
  receive(bot: string, update: TelegramUpdate) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0 || update.update_id >= Number.MAX_SAFE_INTEGER) throw new Error("invalid update ID");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT owner,chat,offset FROM telegram_owners WHERE bot=?").get(bot);
      if (!row) throw new Error("bot is not configured");
      if (update.update_id < Number(row.offset)) { this.db.exec("COMMIT"); return false; }
      const m = update.message;
      const validId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
      let accepted = false;
      const authenticated = m && validId(m.from?.id) && validId(m.chat?.id) && String(m.from.id) === row.owner &&
        String(m.chat.id) === row.chat && m.chat.type === "private" && m.forward_origin === undefined && m.forward_date === undefined;
      // Telegram may omit the topic marker or attach a thread ID to a management
      // command. A thread ID alone never creates a binding or admits a turn.
      const topic = m && (m.is_topic_message === undefined || m.is_topic_message === true) && validId(m.message_thread_id);
      const plain = authenticated && m.photo === undefined && m.document === undefined && m.voice === undefined;
      const text = m?.text;
      const managementText = plain && (m.message_thread_id === undefined || validId(m.message_thread_id)) && typeof text === "string";
      const topicText = plain && topic && typeof text === "string";
      const ordinaryText = topicText && text.length > 0 && text.length <= 32000 && !text.startsWith("/");
      if (topicText) {
        const match=/^\/send(?:@[A-Za-z0-9_]+)?(?:\s+([^\s]+))?\s*$/.exec(text);
        if (match && (match[1]===undefined || ExportJournal.filename(match[1]))) {
          if(this.exportJournal.accept(bot,update.update_id,String(m.from!.id),String(m.chat!.id),String(m.message_thread_id),match[1]??'')) accepted=true;
        } else if (/^\/send(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text)) {
          const bound=this.db.prepare('SELECT id,revision FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1').get(bot,String(m.chat!.id),String(m.message_thread_id));
          if(bound) {this.enqueue(Number(bound.id),Number(bound.revision),`export-invalid/${bot}/${update.update_id}`,0,'Invalid export name. Use /send for instructions, or /send filename with a single simple filename.');accepted=true;}
        }
      }
      // A thread ID is not topic evidence. Require the owner-originated topic
      // creation service message. IDs are independent and the marker is optional.
      if (plain && topic &&
          validId(m.message_id) &&
          m.forum_topic_created && typeof m.forum_topic_created.name === 'string') {
        const name=m.forum_topic_created.name.trim();
        if (name && name.length<=80 && !/[\u0000-\u001f]/.test(name)) {
          this.db.prepare(`INSERT OR IGNORE INTO telegram_manual_topics(bot,owner,chat,thread,name,state)
            SELECT ?,?,?,?,?,'observed' WHERE NOT EXISTS
            (SELECT 1 FROM telegram_bindings WHERE bot=? AND chat=? AND thread=?)`).run(bot,String(m.from!.id),String(m.chat!.id),String(m.message_thread_id),name,bot,String(m.chat!.id),String(m.message_thread_id));
        }
      }
      if (managementText) {
        const command = /^\/(start|help|menu|list|connect)(?:@[A-Za-z0-9_]+)?\s*$/.exec(text);
        if (command) {
          this.db.prepare("INSERT OR IGNORE INTO telegram_controls(bot,update_id,chat,command,thread) VALUES(?,?,?,?,?)").run(bot,update.update_id,String(m.chat!.id),command[1],m.message_thread_id?.toString() ?? null);
          accepted = true;
        }
      }
      if (managementText) {
        const match = /^\/new(?:@[A-Za-z0-9_]+)?\s+([^\r\n]+)$/.exec(text);
        const name = match?.[1].trim();
        if (name && name.length <= 80 && !/[\u0000-\u001f]/.test(name)) {
          // Telegram can create a private topic for the command itself. Only
          // reuse a topic independently observed from its creation event.
          const thread = m.message_thread_id?.toString() ?? null;
          const observed = topic && this.db.prepare(`SELECT state FROM telegram_manual_topics
            WHERE bot=? AND owner=? AND chat=? AND thread=? AND NOT EXISTS
            (SELECT 1 FROM telegram_bindings WHERE bot=? AND chat=? AND thread=?)`)
            .get(bot,row.owner,row.chat,thread,bot,row.chat,thread);
          if (observed) {
            // An explicit command replaces any outstanding offer. Never turn
            // another command during creation into a second provisioning job.
            this.db.prepare(`UPDATE telegram_manual_topics SET state='confirmed', name=?, token=NULL, expires=NULL, retry_at=0
              WHERE bot=? AND owner=? AND chat=? AND thread=?
              AND state IN ('observed','offer_pending','offer_sending','offered','expired','offer_uncertain')`)
              .run(name,bot,row.owner,row.chat,thread);
          } else {
            this.db.prepare("INSERT OR IGNORE INTO telegram_new_jobs(bot,update_id,chat,name,state,thread) VALUES(?,?,?,?,'pending',?)")
              .run(bot,update.update_id,row.chat,name,thread);
          }
          accepted = true;
        }
      }
      if (topicText) {
        const match=/^\/model(?:@[A-Za-z0-9_]+)?(?:\s+([0-9]{1,7}))?\s*$/.exec(text);
        const offset=Number(match?.[1]??0);
        const thinking=/^\/thinking(?:@[A-Za-z0-9_]+)?\s*$/.test(text);
        if((match || thinking) && offset<=1000000) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_model_jobs(bot,update_id,binding,revision,kind,payload,state,created)
            SELECT bot,?,id,revision,'picker',?,'pending',? FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update.update_id,JSON.stringify({offset,thinking}),Date.now(),bot,String(m.chat!.id),String(m.message_thread_id));
          if(result.changes===1) accepted=true;
        }
      }
      if (topicText) {
        const command=/^\/(stop|status|codex|context|workers|queue|replace)(?:@[A-Za-z0-9_]+)?(?:\s+([0-9]{1,7}))?\s*$/.exec(text);
        const offset=command?.[2] === undefined ? 0 : Number(command[2]);
        if (command && offset<=1000000 && (command[2]===undefined || command[1]==='workers' || command[1]==='queue')) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_runtime_commands(bot,update_id,binding,revision,command,created,state,supervisor,target)
            SELECT b.bot,?,b.id,b.revision,?,?,'pending',o.supervisor,o.target FROM telegram_bindings b
            LEFT JOIN telegram_runtime_observations o ON o.binding=b.id AND o.revision=b.revision AND o.observed>?
            WHERE b.bot=? AND b.chat=? AND b.thread=? AND b.active=1`).run(update.update_id,command[1]==='workers' || command[1]==='queue' ? `${command[1]}:${offset}` : command[1],Date.now(),Date.now()-6000,bot,String(m.chat!.id),String(m.message_thread_id));
          if (result.changes===1) accepted=true;
        }
      }
      if (topicText) {
        const command = /^\/(remove|disconnect)(?:@[A-Za-z0-9_]+)?\s*$/.exec(text);
        if (command) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,state)
            SELECT 'topic',bot,?,id,revision,chat,thread,?,'pending' FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update.update_id,command[1],bot,String(m.chat!.id),String(m.message_thread_id));
          accepted = result.changes===1;
        }
        const rename = /^\/rename(?:@[A-Za-z0-9_]+)?\s+([^\r\n]+)$/.exec(text);
        const name=rename?.[1].trim();
        if (name && name.length<=80 && !/[\u0000-\u001f]/.test(name)) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,name,state)
            SELECT 'topic',bot,?,id,revision,chat,thread,'rename',?,'pending' FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update.update_id,name,bot,String(m.chat!.id),String(m.message_thread_id));
          if (result.changes===1) accepted=true;
        }
      }
      // Telegram voice is deliberately disabled, irrespective of host or environment.
      // Never persist its identifier, caption or audio, or dispatch a partial turn.
      if (authenticated && m.is_topic_message===true && validId(m.message_thread_id) && m.voice!==undefined) {
        const b=this.db.prepare("SELECT id,revision FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1").get(bot,String(m.chat!.id),String(m.message_thread_id));
        if (b) {
          this.enqueue(Number(b.id),Number(b.revision),`voice-disabled/${bot}/${update.update_id}`,0,'Voice transcription is disabled in Telegram. Nothing was submitted; please send text instead.');
          accepted=true;
        }
      }
      if (authenticated && topic && m.voice===undefined && (m.photo!==undefined || m.document!==undefined)) {
        const b=this.db.prepare("SELECT id,revision FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1").get(bot,String(m.chat!.id),String(m.message_thread_id));
        if (b) {
          const media=parseInboundMedia(m);
          const count=Number(this.db.prepare("SELECT (SELECT COUNT(*) FROM telegram_inbound_photos WHERE file_id<>'')+(SELECT COUNT(*) FROM telegram_inbound_documents) AS n").get()!.n);
          if (media && count<16) {
            const added=this.db.prepare("INSERT OR IGNORE INTO telegram_inbox(bot,update_id,binding,revision,text) VALUES(?,?,?,?,?)").run(bot,update.update_id,Number(b.id),Number(b.revision),media.caption);
            if (added.changes===1) {
              if (media.kind==='photo') this.db.prepare("INSERT INTO telegram_inbound_photos(bot,update_id,file_id) VALUES(?,?,?)").run(bot,update.update_id,media.fileId);
              else this.db.prepare("INSERT INTO telegram_inbound_documents(bot,update_id,file_id,token) VALUES(?,?,?,?)").run(bot,update.update_id,media.fileId,randomUUID());
            }
          } else this.enqueue(Number(b.id),Number(b.revision),`unsupported-media/${bot}/${update.update_id}`,0,'This media is not supported or exceeds the relay limit. Nothing was submitted.');
          accepted=true;
        }
      }
      if (ordinaryText) {
        const token=`m_${randomUUID()}`;
        const result=this.db.prepare(`UPDATE telegram_manual_topics SET state='offer_pending',token=?,expires=?
          WHERE bot=? AND owner=? AND chat=? AND thread=? AND (state='observed' OR (state IN ('offer_pending','offered','offer_uncertain','expired') AND expires<=?))
          AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_manual_topics.bot AND b.chat=telegram_manual_topics.chat AND b.thread=telegram_manual_topics.thread)`).run(token,Date.now()+300000,bot,String(m.from!.id),String(m.chat!.id),String(m.message_thread_id),Date.now());
        if (result.changes===1) accepted=true;
      }
      const cb=update.callback_query;
      if(cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && validId(cb.message?.message_thread_id) &&
         String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const token=this.db.prepare(`SELECT t.* FROM telegram_model_tokens t JOIN telegram_bindings b ON b.id=t.binding AND b.revision=t.revision AND b.active=1
          WHERE t.bot=? AND t.owner=? AND t.chat=? AND t.thread=? AND t.token=? AND t.used=0 AND t.expires>?`).get(bot,String(cb.from.id),String(cb.message.chat.id),String(cb.message.message_thread_id),cb.data,Date.now());
        if(token) {
          const used=this.db.prepare("UPDATE telegram_model_tokens SET used=1,payload='' WHERE token=? AND used=0").run(cb.data);
          if(used.changes===1) {
            // Invalidate the other choices from this keyboard, not other open menus.
            const group=cb.data.split(':')[0];
            this.db.prepare("DELETE FROM telegram_model_tokens WHERE binding=? AND token GLOB ?").run(token.binding,group+':*');
            this.db.prepare("INSERT OR IGNORE INTO telegram_model_jobs(bot,update_id,binding,revision,kind,payload,state,created,message_id) VALUES(?,?,?,?,?,?,'pending',?,?)").run(bot,update.update_id,Number(token.binding),Number(token.revision),String(token.kind),String(token.payload),Date.now(),validId(cb.message.message_id)?cb.message.message_id:null);
            accepted=true;
          }
        }
      }
      if (cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && validId(cb.message?.message_thread_id) &&
          String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const replace=this.db.prepare(`SELECT r.* FROM telegram_replacements r JOIN telegram_bindings b ON b.id=r.binding AND b.revision=r.revision AND b.active=1
          WHERE r.bot=? AND r.owner=? AND r.chat=? AND r.thread=? AND r.expires>? AND (r.confirm_token=? OR r.cancel_token=?)
          AND r.state IN ('offer_sending','offered','offer_uncertain','confirmed')`).get(bot,String(cb.from.id),String(cb.message.chat.id),String(cb.message.message_thread_id),Date.now(),cb.data,cb.data);
        if (replace) {
          const cancel=cb.data===replace.cancel_token;
          const changed=this.db.prepare(`UPDATE telegram_replacements SET state=? WHERE bot=? AND update_id=? AND state IN ('offer_sending','offered','offer_uncertain'${cancel?",'confirmed'":''})`).run(cancel?'cancelled':'confirmed',bot,Number(replace.update_id));
          if (changed.changes===1) {
            if (cancel) this.enqueue(Number(replace.binding),Number(replace.revision),`replace-cancel/${bot}/${replace.update_id}`,0,'Replacement cancelled; the current supervisor is unchanged.');
            accepted=true;
          }
        }
      }
      if (cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && validId(cb.message?.message_thread_id) &&
          String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const result=this.db.prepare(`UPDATE telegram_manual_topics SET state='confirmed' WHERE bot=? AND owner=? AND chat=? AND thread=? AND token=?
          AND expires>? AND state IN ('offer_sending','offered','offer_uncertain') AND NOT EXISTS
          (SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_manual_topics.bot AND b.chat=telegram_manual_topics.chat AND b.thread=telegram_manual_topics.thread)`).run(bot,String(cb.from.id),String(cb.message.chat.id),String(cb.message.message_thread_id),cb.data,Date.now());
        if (result.changes===1) accepted=true;
      }
      if (cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && (cb.message?.message_thread_id===undefined || validId(cb.message.message_thread_id)) &&
          String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const selected=this.db.prepare(`SELECT c.project,c.conduit,c.generation FROM telegram_callback_tokens c
          WHERE c.kind='connect' AND c.thread IS ? AND c.token=? AND c.bot=? AND c.owner=? AND c.chat=? AND c.used=0 AND c.expires>?
          AND c.generation=COALESCE((SELECT MAX(id) FROM telegram_bindings b WHERE b.bot=c.bot AND b.conduit=c.conduit),0)
          AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=c.bot AND b.conduit=c.conduit AND b.active=1)
          AND NOT EXISTS(SELECT 1 FROM telegram_provisions p WHERE p.bot=c.bot AND p.conduit=c.conduit AND p.state IN ('creating','created','uncertain','cancelled'))`).get(cb.message.message_thread_id?.toString() ?? null,cb.data,bot,String(cb.from.id),String(cb.message.chat.id),Date.now());
        if (selected) {
          const used=this.db.prepare("UPDATE telegram_callback_tokens SET used=1 WHERE token=? AND kind='connect' AND used=0").run(cb.data);
          if (used.changes===1) {
            this.db.prepare("INSERT OR IGNORE INTO telegram_operations(kind,bot,update_id,chat,project,conduit,generation,state) VALUES('connect',?,?,?,?,?,?,'pending')").run(bot,update.update_id,String(cb.message.chat.id),String(selected.project),String(selected.conduit),Number(selected.generation));
            accepted=true;
          }
        }
      }
      if (cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && validId(cb.message?.message_thread_id) &&
          String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const token=this.db.prepare(`SELECT c.binding,c.action,c.project,c.conduit,c.name FROM telegram_callback_tokens c JOIN telegram_bindings b ON b.id=c.binding
          WHERE c.kind='topic' AND c.token=? AND c.bot=? AND c.owner=? AND c.chat=? AND c.thread=? AND c.used=0 AND c.expires>?
          AND b.bot=c.bot AND b.chat=c.chat AND b.thread=c.thread AND b.revision=c.revision AND b.active=1`).get(cb.data,bot,String(cb.from.id),String(cb.message.chat.id),String(cb.message.message_thread_id),Date.now());
        if (token && (token.action==='remove' || token.action==='disconnect' || token.action==='rename')) {
          const used=this.db.prepare("UPDATE telegram_callback_tokens SET used=1 WHERE token=? AND kind='topic' AND used=0").run(cb.data);
          if (used.changes===1) {
            const binding=Number(token.binding);
            if (token.action==='rename') {
              const b=this.db.prepare('SELECT revision FROM telegram_bindings WHERE id=? AND active=1').get(binding);
              if (token.project && token.conduit && token.name && b) this.db.prepare(`INSERT INTO telegram_operations(kind,binding,bot,chat,thread,revision,project,conduit,name,state)
                VALUES('rename',?,?,?,?,?,?,?,?,'pending_backend') ON CONFLICT DO UPDATE SET bot=excluded.bot,chat=excluded.chat,thread=excluded.thread,revision=excluded.revision,project=excluded.project,conduit=excluded.conduit,name=excluded.name,state=excluded.state WHERE telegram_operations.kind='rename' AND telegram_operations.state IN ('done','cancelled')`).run(binding,bot,String(cb.message.chat.id),String(cb.message.message_thread_id),Number(b.revision),String(token.project),String(token.conduit),String(token.name));
            } else {
              this.revokeInTransaction(binding);
              if (token.action==='remove') this.db.prepare("INSERT OR IGNORE INTO telegram_operations(kind,binding,bot,chat,thread,state) VALUES('delete',?,?,?,?,'pending')").run(binding,bot,String(cb.message.chat.id),String(cb.message.message_thread_id));
            }
            accepted=true;
          }
        }
      }
      if (ordinaryText) {
        const bound=this.db.prepare("SELECT id,revision FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1").get(bot,String(m.chat!.id),String(m.message_thread_id));
        if(bound && this.replacementFenced(Number(bound.id),Number(bound.revision))) {
          this.enqueue(Number(bound.id),Number(bound.revision),`replacement-fence/${bot}/${update.update_id}`,0,'Message not accepted: supervisor replacement is in progress or needs local review. Check /status and resend only after review.');
          accepted=true;
        } else if (this.accept(bot, String(m.chat!.id), String(m.message_thread_id), update.update_id, text)) accepted = true;
      }
      this.db.prepare("UPDATE telegram_owners SET offset=? WHERE bot=?").run(update.update_id + 1, bot);
      this.db.exec("COMMIT");
      return accepted;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  // Only accepts an already authenticated private topic message. Recheck the
  // binding in the same statement as insertion; unknown/revoked routes fail.
  accept(bot: string, chat: string, thread: string, update: number, text: string) {
    if (!Number.isSafeInteger(update) || update < 0 || !text) throw new Error("invalid update");
    const result = this.db.prepare(`INSERT OR IGNORE INTO telegram_inbox(bot,update_id,binding,revision,text)
      SELECT b.bot,?,b.id,b.revision,? FROM telegram_bindings b WHERE b.bot=? AND b.chat=? AND b.thread=? AND b.active=1
      AND NOT EXISTS(SELECT 1 FROM telegram_replacements r WHERE r.binding=b.id AND r.revision=b.revision AND r.state IN ('applying','uncertain'))`).run(update, text, bot, chat, thread);
    return result.changes === 1;
  }

  enqueue(id: number, revision: number, source: string, part: number, text: string) {
    if (!source || !Number.isSafeInteger(part) || part < 0 || !text) throw new Error("invalid output");
    return this.db.prepare(`INSERT OR IGNORE INTO telegram_outbox(binding,revision,source,part,text)
      SELECT id,revision,?,?,? FROM telegram_bindings WHERE id=? AND revision=? AND active=1`).run(source, part, text, id, revision).changes === 1;
  }

  // Claim is a one-way transition before network I/O. Crashes or timeouts
  // require review, never automatic replay of a possibly accepted message.
  claim(id: number, revision: number, source: string, part: number) {
    return this.db.prepare(`UPDATE telegram_outbox SET state='sending' WHERE binding=? AND revision=? AND source=? AND part=? AND state='pending'
      AND EXISTS (SELECT 1 FROM telegram_bindings WHERE id=? AND revision=? AND active=1)
      AND NOT EXISTS (SELECT 1 FROM telegram_bindings b JOIN telegram_rate_limits l ON l.bot=b.bot WHERE b.id=telegram_outbox.binding AND l.retry_at>?)
      AND NOT EXISTS (SELECT 1 FROM telegram_backoff d WHERE d.binding=telegram_outbox.binding AND d.revision=telegram_outbox.revision AND d.source=telegram_outbox.source AND d.part=telegram_outbox.part AND d.retry_at>?)
      AND NOT EXISTS (SELECT 1 FROM telegram_outbox prior WHERE prior.binding=? AND prior.revision=? AND prior.source=? AND prior.part<? AND prior.state<>'sent')`).run(id, revision, source, part, id, revision, Date.now(), Date.now(), id, revision, source, part).changes === 1;
  }
  finish(id: number, revision: number, source: string, part: number, outcome: "sent" | "uncertain") {
    if (outcome !== "sent" && outcome !== "uncertain") throw new Error("invalid outcome");
    return this.db.prepare("UPDATE telegram_outbox SET state=?, text=CASE WHEN ?='sent' THEN '' ELSE text END WHERE binding=? AND revision=? AND source=? AND part=? AND state='sending'").run(outcome, outcome, id, revision, source, part).changes === 1;
  }
  retryRateLimited(id: number, revision: number, source: string, part: number, seconds: number) {
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) throw new Error("invalid rate limit");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const active = this.isActive(id,revision);
      const changed = this.db.prepare("UPDATE telegram_outbox SET state=?,text=CASE WHEN ?=0 THEN '' ELSE text END WHERE binding=? AND revision=? AND source=? AND part=? AND state='sending'").run(active ? "pending" : "cancelled",+active,id,revision,source,part).changes;
      if (changed) {
        const retry = Date.now() + Math.ceil(seconds*1000);
        if (active) this.db.prepare("INSERT OR REPLACE INTO telegram_backoff VALUES(?,?,?,?,?)").run(id,revision,source,part,retry);
        this.db.prepare(`INSERT INTO telegram_rate_limits(bot,retry_at) SELECT bot,? FROM telegram_bindings WHERE id=?
          ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)`).run(retry,id);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  recover() {
    this.atomic(()=>{for(const row of this.exportJournal.recover()) if(this.isActive(row.binding,row.revision)) this.enqueue(row.binding,row.revision,`export/${row.bot}/${row.update_id}`,0,'Export interrupted; outcome unknown. It will not be retried automatically; check Telegram before sending again.');});
    for (const row of this.db.prepare("SELECT * FROM telegram_model_jobs WHERE state='sending'").all()) {
      this.finishModelJob(String(row.bot),Number(row.update_id),Number(row.binding),Number(row.revision),row.kind==='apply' ? 'Model change outcome unknown after restart. Check /model before trying again.' : 'Model picker interrupted. Send /model again.','uncertain');
    }
    this.db.prepare("UPDATE telegram_replacements SET state='offer_uncertain' WHERE state='offer_sending'").run();
    for (const row of this.db.prepare("SELECT * FROM telegram_replacements WHERE state='applying'").all()) this.finishReplacement(String(row.bot),Number(row.update_id),Number(row.binding),Number(row.revision),`Replacement outcome unknown after restart (update ${row.update_id}). Messages are rejected until local review; inspect /status and Meter.`,'uncertain');
    for (const row of this.db.prepare("SELECT * FROM telegram_runtime_commands WHERE state='sending'").all()) {
      this.finishRuntime(String(row.bot),Number(row.update_id),Number(row.binding),Number(row.revision),row.command==='stop' ? 'Stop outcome unknown after restart. Check /status before trying again.' : row.command==='replace' ? 'Replacement request interrupted before confirmation. Check /status and try /replace again.' : 'Inspection interrupted. Send the command again.');
    }
    this.db.prepare("UPDATE telegram_manual_topics SET state='offer_uncertain' WHERE state='offer_sending'").run();
    for (const r of this.db.prepare("SELECT bot,chat,thread,state FROM telegram_manual_topics WHERE state IN ('creating','binding')").all()) this.failManual(String(r.bot),String(r.chat),String(r.thread),String(r.state)==='creating'?'create_unknown':'bind_failed');
    for (const r of this.db.prepare("SELECT bot,update_id,state FROM telegram_new_jobs WHERE state IN ('creating','provisioning')").all()) this.failNewJob(String(r.bot),Number(r.update_id),String(r.state)==='creating'?'create_unknown':'topic_unknown');
    this.db.prepare("UPDATE telegram_provision_notices SET state='uncertain' WHERE state='sending'").run();
    this.db.prepare("UPDATE telegram_outbox SET state='uncertain' WHERE state='sending'").run();
    this.db.prepare("UPDATE telegram_controls SET state='uncertain' WHERE state='sending'").run();
    this.db.prepare(`UPDATE telegram_operations SET state='uncertain' WHERE
      (kind IN ('topic','delete','connect') AND state='sending') OR (kind='rename' AND state IN ('backend_sending','topic_sending'))`).run();
  }

  exportJobs(bot:string) {
    return this.exportJournal.pending(bot) as unknown as Array<{update_id:number;binding:number;revision:number;filename:string;chat:string;thread:string;conduit:string;project:string}>;
  }
  claimExport(bot:string,update:number) { return this.exportJournal.claim(bot,update); }
  finishExport(bot:string,update:number,binding:number,revision:number,result:'sent'|'failed'|'uncertain',message:string) {
    this.atomic(()=>{if(this.exportJournal.finish(bot,update,result) && this.isActive(binding,revision)) this.enqueue(binding,revision,`export/${bot}/${update}`,0,message);});
  }

  modelJobs(bot:string) {
    return this.db.prepare(`SELECT j.*,b.chat,b.thread,b.conduit,p.project FROM telegram_model_jobs j JOIN telegram_bindings b ON b.id=j.binding AND b.revision=j.revision AND b.active=1
      JOIN telegram_projects p ON p.binding=b.id WHERE j.bot=? AND j.state='pending' ORDER BY j.update_id`).all(bot) as unknown as Array<{bot:string;update_id:number;binding:number;revision:number;message_id:number|null;kind:'picker'|'levels'|'apply'|'cancel';payload:string;created:number;chat:string;thread:string;project:string;conduit:string}>;
  }
  claimModelJob(bot:string,update:number,binding:number,revision:number) {
    return this.db.prepare(`UPDATE telegram_model_jobs SET state='sending' WHERE bot=? AND update_id=? AND binding=? AND revision=? AND state='pending'
      AND EXISTS(SELECT 1 FROM telegram_bindings b JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat WHERE b.id=? AND b.revision=? AND b.active=1)`).run(bot,update,binding,revision,binding,revision).changes===1;
  }
  modelOptions(bot:string,update:number,binding:number,revision:number,items:Array<{label:string;kind:'picker'|'levels'|'apply'|'cancel';payload:string}>) {
    return this.atomic(()=>{
      const row=this.db.prepare(`SELECT b.chat,b.thread,o.owner FROM telegram_model_jobs j JOIN telegram_bindings b ON b.id=j.binding AND b.revision=j.revision AND b.active=1
        JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat WHERE j.bot=? AND j.update_id=? AND j.binding=? AND j.revision=? AND j.state='sending'`).get(bot,update,binding,revision);
      if(!row) return undefined;
      this.db.prepare("DELETE FROM telegram_model_tokens WHERE bot=? AND (used=1 OR expires<=?)").run(bot,Date.now());
      const group=`z_${randomUUID()}`;
      const options=items.map((item,i)=>{const token=`${group}:${i}`;this.db.prepare(`INSERT INTO telegram_model_tokens(token,bot,owner,chat,thread,binding,revision,kind,payload,expires) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(token,bot,String(row.owner),String(row.chat),String(row.thread),binding,revision,item.kind,item.payload,Date.now()+300000);return {label:item.label,token};});
      this.db.prepare("UPDATE telegram_model_jobs SET state='done',payload='' WHERE bot=? AND update_id=? AND state='sending'").run(bot,update);
      return options;
    });
  }
  finishModelJob(bot:string,update:number,binding:number,revision:number,text:string,outcome:'done'|'uncertain'='done') {
    this.atomic(()=>{
      const changed=this.db.prepare("UPDATE telegram_model_jobs SET state=?,payload='' WHERE bot=? AND update_id=? AND state='sending'").run(outcome,bot,update).changes;
      if(changed && text && this.isActive(binding,revision)) this.enqueue(binding,revision,`model/${bot}/${update}`,0,text);
    });
  }

  prepareReplacement(job:{bot:string;update_id:number;binding:number;revision:number;project:string;conduit:string;chat:string;thread:string},expected:string) {
    return this.atomic(()=>{
      const row=this.db.prepare(`SELECT o.owner FROM telegram_runtime_commands j JOIN telegram_bindings b ON b.id=j.binding AND b.revision=j.revision AND b.active=1
        JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat WHERE j.bot=? AND j.update_id=? AND j.state='sending' AND j.binding=? AND j.revision=?`).get(job.bot,job.update_id,job.binding,job.revision);
      if (!row) return undefined;
      const confirm=`r_${randomUUID()}`,cancel=`r_${randomUUID()}`;
      this.db.prepare(`INSERT INTO telegram_replacements VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, 'offer_sending')`).run(job.bot,job.update_id,String(row.owner),job.binding,job.revision,job.chat,job.thread,job.project,job.conduit,expected,confirm,cancel,Date.now()+300000);
      this.db.prepare("UPDATE telegram_runtime_commands SET state='done' WHERE bot=? AND update_id=? AND state='sending'").run(job.bot,job.update_id);
      return {confirm,cancel};
    });
  }
  replaceOfferResult(bot:string,update:number,state:'offered'|'offer_uncertain') {
    this.db.prepare("UPDATE telegram_replacements SET state=? WHERE bot=? AND update_id=? AND state='offer_sending'").run(state,bot,update);
  }
  replacements(bot:string) {
    return this.db.prepare("SELECT * FROM telegram_replacements WHERE bot=? AND state='confirmed' AND expires>? ORDER BY update_id").all(bot,Date.now()) as unknown as Array<{bot:string;update_id:number;binding:number;revision:number;chat:string;thread:string;project:string;conduit:string;expected:string}>;
  }
  replacementFenced(binding:number,revision:number) {
    return !!this.db.prepare("SELECT 1 FROM telegram_replacements WHERE binding=? AND revision=? AND state IN ('applying','uncertain')").get(binding,revision);
  }
  claimReplacement(bot:string,update:number,binding:number,revision:number) {
    return this.atomic(()=>{
      const claimed=this.db.prepare(`UPDATE telegram_replacements SET state='applying' WHERE bot=? AND update_id=? AND binding=? AND revision=? AND state='confirmed' AND expires>?
        AND EXISTS(SELECT 1 FROM telegram_bindings b JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat WHERE b.id=? AND b.revision=? AND b.active=1 AND o.owner=telegram_replacements.owner)
        AND NOT EXISTS(SELECT 1 FROM telegram_replacements r WHERE r.binding=? AND r.revision=? AND r.state IN ('applying','uncertain'))
        AND NOT EXISTS(SELECT 1 FROM telegram_inbox i LEFT JOIN telegram_requests r ON r.bot=i.bot AND r.update_id=i.update_id WHERE i.binding=? AND i.revision=? AND COALESCE(r.state,'new')<>'done')`).run(bot,update,binding,revision,Date.now(),binding,revision,binding,revision,binding,revision).changes===1;
      if(!claimed && this.isActive(binding,revision)) {
        const changed=this.db.prepare("UPDATE telegram_replacements SET state='cancelled' WHERE bot=? AND update_id=? AND binding=? AND revision=? AND state='confirmed'").run(bot,update,binding,revision).changes;
        if(changed)this.enqueue(binding,revision,`replace-cancel/${bot}/${update}`,0,'Replacement not started: local work is pending, the confirmation expired, or another replacement needs review. Check /status.');
      }
      return claimed;
    });
  }
  replacementStatus() {
    return this.db.prepare("SELECT bot,update_id,binding,revision,chat,thread,project,conduit,expected,state FROM telegram_replacements ORDER BY bot,update_id").all();
  }
  replacementForReview(bot:string,update:number) {
    return this.db.prepare("SELECT bot,update_id,binding,revision,project,conduit,expected,state FROM telegram_replacements WHERE bot=? AND update_id=? AND state='uncertain'").get(bot,update) as undefined | {bot:string;update_id:number;binding:number;revision:number;project:string;conduit:string;expected:string;state:string};
  }
  resolveReplacement(bot:string,update:number) {
    return this.db.prepare("UPDATE telegram_replacements SET state='reviewed' WHERE bot=? AND update_id=? AND state='uncertain'").run(bot,update).changes===1;
  }
  finishReplacement(bot:string,update:number,binding:number,revision:number,text:string,outcome:'done'|'uncertain'='done') {
    this.atomic(()=>{
      if (this.db.prepare("UPDATE telegram_replacements SET state=? WHERE bot=? AND update_id=? AND state='applying'").run(outcome,bot,update).changes===1 && this.isActive(binding,revision)) this.enqueue(binding,revision,`replace/${bot}/${update}`,0,text);
    });
  }

  runtimeJobs(bot:string) {
    return this.db.prepare(`SELECT j.bot,j.update_id,j.binding,j.revision,j.command,j.created,j.supervisor,j.target,b.chat,b.thread,b.conduit,p.project
      FROM telegram_runtime_commands j JOIN telegram_bindings b ON b.id=j.binding AND b.revision=j.revision AND b.active=1
      JOIN telegram_projects p ON p.binding=b.id WHERE j.bot=? AND j.state='pending' ORDER BY j.update_id`).all(bot) as unknown as Array<{bot:string;update_id:number;binding:number;revision:number;command:string;created:number;supervisor:string|null;target:string|null;chat:string;thread:string;conduit:string;project:string}>;
  }
  claimRuntime(bot:string,update:number,binding:number,revision:number) {
    return this.db.prepare(`UPDATE telegram_runtime_commands SET state='sending' WHERE bot=? AND update_id=? AND binding=? AND revision=? AND state='pending'
      AND EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=? AND b.revision=? AND b.active=1)`).run(bot,update,binding,revision,binding,revision).changes===1;
  }
  runtimeTarget(bot:string,update:number,binding:number,revision:number,supervisor:string,target:string) {
    return this.db.prepare(`UPDATE telegram_runtime_commands SET supervisor=?,target=? WHERE bot=? AND update_id=? AND state='sending'
      AND EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=? AND b.revision=? AND b.active=1)`).run(supervisor,target,bot,update,binding,revision).changes===1;
  }
  finishRuntime(bot:string,update:number,binding:number,revision:number,text:string) {
    this.atomic(()=>{
      const result=this.db.prepare("UPDATE telegram_runtime_commands SET state='done' WHERE bot=? AND update_id=? AND state='sending'").run(bot,update);
      if (result.changes===1 && this.isActive(binding,revision)) this.enqueue(binding,revision,`runtime/${bot}/${update}`,0,text);
    });
  }
  observeRuntime(binding:number,revision:number,supervisor:string,target:string|null) {
    this.db.prepare(`INSERT INTO telegram_runtime_observations(binding,revision,supervisor,target,observed)
      SELECT id,revision,?,?,? FROM telegram_bindings WHERE id=? AND revision=? AND active=1
      ON CONFLICT(binding,revision) DO UPDATE SET supervisor=excluded.supervisor,target=excluded.target,observed=excluded.observed`).run(supervisor,target,Date.now(),binding,revision);
  }
  runtimeRoute(binding:number,revision:number) {
    return this.db.prepare('SELECT chat,thread FROM telegram_bindings WHERE id=? AND revision=? AND active=1').get(binding,revision) as undefined | {chat:string;thread:string};
  }
  botRateReady(bot:string) { return !this.db.prepare("SELECT 1 FROM telegram_rate_limits WHERE bot=? AND retry_at>?").get(bot,Date.now()); }
  deferBot(bot:string,seconds:number) {
    if (!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error('invalid rate limit');
    this.db.prepare("INSERT INTO telegram_rate_limits VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)").run(bot,Date.now()+Math.ceil(seconds*1000));
  }
  localQueued(binding:number,revision:number) {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM telegram_inbox i LEFT JOIN telegram_requests r ON r.bot=i.bot AND r.update_id=i.update_id WHERE i.binding=? AND i.revision=? AND COALESCE(r.state,'new')<>'done'").get(binding,revision)!.n);
  }

  creationJobs() {
    return {
      newJobs:this.db.prepare("SELECT bot,update_id,chat,thread,name,project,conduit,state FROM telegram_new_jobs ORDER BY bot,update_id").all(),
      manualTopics:this.db.prepare("SELECT bot,chat,thread,name,project,conduit,state FROM telegram_manual_topics ORDER BY bot,chat,thread").all(),
      notices:this.db.prepare("SELECT bot,key,chat,thread,state FROM telegram_provision_notices ORDER BY bot,key").all(),
    };
  }
  resolveCreation(bot:string,kind:'new'|'manual',id:string,chat?:string) {
    if(kind==='new') return this.db.prepare("UPDATE telegram_new_jobs SET state='reviewed' WHERE bot=? AND update_id=? AND state='uncertain'").run(bot,Number(id)).changes===1;
    return this.db.prepare("UPDATE telegram_manual_topics SET state='reviewed' WHERE bot=? AND chat=? AND thread=? AND state='uncertain'").run(bot,chat??'',id).changes===1;
  }

  private provisionNotice(bot:string,key:string,chat:string,thread:string|null,text:string) {
    this.db.prepare(`INSERT OR IGNORE INTO telegram_provision_notices(bot,key,owner,chat,thread,text)
      SELECT bot,?,owner,chat,?,? FROM telegram_owners WHERE bot=? AND chat=?`).run(key,thread,text,bot,chat);
  }
  provisionNotices(bot:string) {
    return this.db.prepare(`SELECT n.key,n.chat,n.thread,n.text FROM telegram_provision_notices n JOIN telegram_owners o ON o.bot=n.bot AND o.owner=n.owner AND o.chat=n.chat
      WHERE n.bot=? AND n.state='pending' ORDER BY n.rowid`).all(bot) as unknown as Array<{key:string;chat:string;thread:string|null;text:string}>;
  }
  claimProvisionNotice(bot:string,key:string) {
    return this.db.prepare(`UPDATE telegram_provision_notices SET state='sending' WHERE bot=? AND key=? AND state='pending'
      AND EXISTS(SELECT 1 FROM telegram_owners o WHERE o.bot=telegram_provision_notices.bot AND o.owner=telegram_provision_notices.owner AND o.chat=telegram_provision_notices.chat)
      AND NOT EXISTS(SELECT 1 FROM telegram_rate_limits l WHERE l.bot=telegram_provision_notices.bot AND l.retry_at>?)`).run(bot,key,Date.now()).changes===1;
  }
  finishProvisionNotice(bot:string,key:string,result:'sent'|'uncertain') {
    this.db.prepare("UPDATE telegram_provision_notices SET state=?,text=CASE WHEN ?='sent' THEN '' ELSE text END WHERE bot=? AND key=? AND state='sending'").run(result,result,bot,key);
  }
  deferProvisionNotice(bot:string,key:string,seconds:number) {
    if(!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error('invalid rate limit');
    this.atomic(()=>{this.db.prepare("UPDATE telegram_provision_notices SET state='pending' WHERE bot=? AND key=? AND state='sending'").run(bot,key);this.deferBot(bot,seconds);});
  }
  hasUnresolvedCreateName(bot:string,name:string,skipNew?:number,skipManual?:{chat:string;thread:string}) {
    const key=name.trim().toLowerCase();
    const news=this.db.prepare("SELECT update_id,name FROM telegram_new_jobs WHERE bot=? AND state IN ('creating','created','provisioning','uncertain')").all(bot);
    if(news.some(row=>Number(row.update_id)!==skipNew && String(row.name).trim().toLowerCase()===key)) return true;
    const manual=this.db.prepare("SELECT chat,thread,name FROM telegram_manual_topics WHERE bot=? AND state IN ('creating','created','binding','uncertain')").all(bot);
    return manual.some(row=>!(skipManual && row.chat===skipManual.chat && row.thread===skipManual.thread) && String(row.name).trim().toLowerCase()===key);
  }
  failManual(bot:string,chat:string,thread:string,reason:'invalid'|'blocked'|'create_rejected'|'create_unknown'|'bind_failed') {
    this.atomic(()=>{
      const row=this.db.prepare("SELECT state,project,conduit FROM telegram_manual_topics WHERE bot=? AND chat=? AND thread=? AND state IN ('creating','binding')").get(bot,chat,thread);
      if(!row)return;
      this.db.prepare("UPDATE telegram_manual_topics SET state=? WHERE bot=? AND chat=? AND thread=?").run(reason==='invalid' || reason==='blocked' || reason==='create_rejected' ? 'failed':'uncertain',bot,chat,thread);
      const identity=row.project && row.conduit ? ` Project ${String(row.project)}, Conduit ${String(row.conduit)}.` : '';
      const text=reason==='invalid' ? 'Conduit creation was not attempted: the topic name is invalid. Review the name locally.' : reason==='blocked' ? 'Conduit creation was not attempted: an earlier attempt with this name needs local review. Do not retry blindly.' : reason==='create_rejected' ? 'Conduit creation was rejected because that name is already in use; no new Conduit was created. Review the existing project locally.' : reason==='create_unknown' ? `Conduit creation outcome is unknown (topic ${thread}). Do not retry blindly; inspect Meter and run creation-status locally.` : `Conduit was created but binding did not finish or its outcome is uncertain.${identity} Run creation-status locally; do not create another blindly.`;
      this.provisionNotice(bot,`manual/${thread}`,chat,thread,text);
    });
  }
  failNewJob(bot:string,update:number,reason:'invalid'|'blocked'|'create_rejected'|'create_unknown'|'topic_preflight'|'topic_unknown',provisionId?:string) {
    this.atomic(()=>{
      const row=this.db.prepare("SELECT state,chat,thread,project,conduit FROM telegram_new_jobs WHERE bot=? AND update_id=? AND state IN ('creating','provisioning')").get(bot,update);
      if(!row)return;
      this.db.prepare("UPDATE telegram_new_jobs SET state=? WHERE bot=? AND update_id=?").run(reason==='invalid' || reason==='blocked' || reason==='create_rejected' ? 'failed':'uncertain',bot,update);
      const identity=row.project && row.conduit ? ` Project ${String(row.project)}, Conduit ${String(row.conduit)}.` : '';
      const text=reason==='invalid' ? '/new was not attempted: the name is invalid. Correct it and try again.' : reason==='blocked' ? '/new was not attempted: an earlier attempt with this name needs local review. Do not retry blindly.' : reason==='create_rejected' ? '/new was rejected because that name is already in use; no new Conduit was created. Choose another name or inspect the existing project.' : reason==='create_unknown' ? `/new Conduit creation outcome is unknown (update ${update}). Do not retry blindly; inspect Meter and run creation-status locally.` : reason==='topic_preflight' ? `/new created a Conduit but topic provisioning failed before a topic request.${identity} Review locally before reconnecting.` : `/new created a Conduit but topic creation or binding may have occurred.${identity}${provisionId?` Provision ${provisionId}.`:''} Do not retry blindly; review provision-status locally.`;
      this.provisionNotice(bot,`new/${update}`,String(row.chat),row.thread===null?null:String(row.thread),text);
    });
  }

  manualJobs(bot:string) {
    this.db.prepare("UPDATE telegram_manual_topics SET state='expired' WHERE bot=? AND state='offer_pending' AND expires<=?").run(bot,Date.now());
    return this.db.prepare("SELECT bot,owner,chat,thread,name,state,token,project,conduit FROM telegram_manual_topics WHERE bot=? AND state IN ('offer_pending','confirmed','created') AND retry_at<=? ORDER BY rowid").all(bot,Date.now()) as unknown as Array<{bot:string;owner:string;chat:string;thread:string;name:string;state:string;token:string|null;project:string|null;conduit:string|null}>;
  }
  claimManual(bot:string, chat:string, thread:string, state:'offer_pending'|'confirmed'|'created') {
    const next=state==='offer_pending'?'offer_sending':state==='confirmed'?'creating':'binding';
    return this.db.prepare(`UPDATE telegram_manual_topics SET state=? WHERE bot=? AND chat=? AND thread=? AND state=? AND retry_at<=?
      AND EXISTS(SELECT 1 FROM telegram_owners o WHERE o.bot=telegram_manual_topics.bot AND o.owner=telegram_manual_topics.owner AND o.chat=telegram_manual_topics.chat)
      AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_manual_topics.bot AND b.chat=telegram_manual_topics.chat AND b.thread=telegram_manual_topics.thread)
      AND (state<>'offer_pending' OR expires>?)`).run(next,bot,chat,thread,state,Date.now(),Date.now()).changes===1;
  }
  manualOfferResult(bot:string,chat:string,thread:string,result:'offered'|'offer_uncertain'|'offer_pending',retry=0) {
    this.db.prepare("UPDATE telegram_manual_topics SET state=?,retry_at=? WHERE bot=? AND chat=? AND thread=? AND state='offer_sending'").run(result,retry,bot,chat,thread);
  }
  manualCreated(bot:string,chat:string,thread:string,project:string,conduit:string) {
    this.db.prepare("UPDATE telegram_manual_topics SET state='created',project=?,conduit=? WHERE bot=? AND chat=? AND thread=? AND state='creating'").run(project,conduit,bot,chat,thread);
  }
  bindManual(bot:string,chat:string,thread:string,cursor:number,replyCursor:number|null=null) {
    return this.atomic(()=>{
      const row=this.db.prepare(`SELECT m.* FROM telegram_manual_topics m JOIN telegram_owners o ON o.bot=m.bot AND o.owner=m.owner AND o.chat=m.chat
        WHERE m.bot=? AND m.chat=? AND m.thread=? AND m.state='binding' AND m.project IS NOT NULL AND m.conduit IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=m.bot AND b.chat=m.chat AND b.thread=m.thread)`).get(bot,chat,thread);
      if (!row) throw new Error('Manual topic no longer eligible');
      const binding=this.bind(bot,chat,thread,String(row.conduit));
      this.linkProject(binding,String(row.project),cursor,replyCursor);
      this.enqueue(binding,1,`manual/${thread}`,0,`Connected to ${String(row.name)}. Before sending a turn, use /model to check or select a model if none is configured. Messages in this topic go to this Meter Conduit and use its normal capabilities.`);
      this.db.prepare("UPDATE telegram_manual_topics SET state='done' WHERE bot=? AND chat=? AND thread=? AND state='binding'").run(bot,chat,thread);
      return binding;
    });
  }

  pendingNewJobs(bot: string) {
    return this.db.prepare("SELECT bot,update_id,chat,thread,name,project,conduit,state FROM telegram_new_jobs WHERE bot=? AND state IN ('pending','created') ORDER BY update_id").all(bot) as unknown as Array<{bot:string;update_id:number;chat:string;thread:string|null;name:string;project:string|null;conduit:string|null;state:string}>;
  }
  claimNewJob(bot:string, update:number, from:'pending'|'created') {
    return this.db.prepare("UPDATE telegram_new_jobs SET state=? WHERE bot=? AND update_id=? AND state=? AND EXISTS (SELECT 1 FROM telegram_owners o WHERE o.bot=telegram_new_jobs.bot AND o.chat=telegram_new_jobs.chat)").run(from==='pending'?'creating':'provisioning',bot,update,from).changes===1;
  }
  newJobCreated(bot:string, update:number, project:string, conduit:string) {
    this.db.prepare("UPDATE telegram_new_jobs SET state='created',project=?,conduit=? WHERE bot=? AND update_id=? AND state='creating'").run(project,conduit,bot,update);
  }
  finishNewJob(bot:string, update:number, state:'done') {
    this.db.prepare("UPDATE telegram_new_jobs SET state=? WHERE bot=? AND update_id=? AND state IN ('creating','provisioning')").run(state,bot,update);
  }

  pendingRenameJobs(bot: string) {
    return this.db.prepare("SELECT binding,revision,chat,thread,project,conduit,name,state FROM telegram_operations WHERE kind='rename' AND bot=? AND state IN ('pending_backend','pending_topic') ORDER BY binding").all(bot) as unknown as Array<{binding:number;revision:number;chat:string;thread:string;project:string;conduit:string;name:string;state:string}>;
  }
  claimRename(binding: number, revision: number, step: 'backend'|'topic') {
    return this.db.prepare(`UPDATE telegram_operations SET state=? WHERE kind='rename' AND binding=? AND revision=? AND state=?
      AND EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_operations.binding AND b.revision=telegram_operations.revision AND b.active=1)
      AND (?='backend' OR NOT EXISTS(SELECT 1 FROM telegram_rate_limits l WHERE l.bot=telegram_operations.bot AND l.retry_at>?))`).run(step+'_sending',binding,revision,'pending_'+step,step,Date.now()).changes===1;
  }
  finishRename(binding: number, revision: number, step: 'backend'|'topic', success: boolean) {
    const next = success ? (step==='backend'?'pending_topic':'done') : 'uncertain';
    this.db.prepare(`UPDATE telegram_operations SET state=CASE WHEN ?='pending_topic' AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_operations.binding AND b.revision=telegram_operations.revision AND b.active=1) THEN 'cancelled' ELSE ? END WHERE kind='rename' AND binding=? AND revision=? AND state=?`).run(next,next,binding,revision,step+'_sending');
  }
  deferRenameTopic(binding: number, revision: number, bot: string, seconds: number) {
    if (!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error('invalid rate limit');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE telegram_operations SET state=CASE WHEN EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_operations.binding AND b.revision=telegram_operations.revision AND b.active=1) THEN 'pending_topic' ELSE 'cancelled' END WHERE kind='rename' AND binding=? AND revision=? AND state='topic_sending'").run(binding,revision);
      this.db.prepare("INSERT INTO telegram_rate_limits VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)").run(bot,Date.now()+Math.ceil(seconds*1000));
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }

  pendingConnectJobs(bot: string) {
    return this.db.prepare("SELECT update_id,chat,project,conduit,generation FROM telegram_operations WHERE kind='connect' AND bot=? AND state='pending' ORDER BY update_id").all(bot) as unknown as Array<{update_id:number;chat:string;project:string;conduit:string;generation:number}>;
  }
  claimConnectJob(bot: string, update: number) {
    const claimed=this.db.prepare(`UPDATE telegram_operations SET state='sending' WHERE kind='connect' AND bot=? AND update_id=? AND state='pending'
      AND generation=COALESCE((SELECT MAX(id) FROM telegram_bindings b WHERE b.bot=telegram_operations.bot AND b.conduit=telegram_operations.conduit),0)
      AND NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_operations.bot AND b.conduit=telegram_operations.conduit AND b.active=1)
      AND NOT EXISTS (SELECT 1 FROM telegram_provisions p WHERE p.bot=telegram_operations.bot AND p.conduit=telegram_operations.conduit AND p.state IN ('creating','created','uncertain','cancelled'))`).run(bot,update).changes===1;
    if (!claimed) this.db.prepare(`UPDATE telegram_operations SET state='cancelled' WHERE kind='connect' AND bot=? AND update_id=? AND state='pending' AND (
      generation<>COALESCE((SELECT MAX(id) FROM telegram_bindings b WHERE b.bot=telegram_operations.bot AND b.conduit=telegram_operations.conduit),0)
      OR EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_operations.bot AND b.conduit=telegram_operations.conduit AND b.active=1)
      OR EXISTS(SELECT 1 FROM telegram_provisions p WHERE p.bot=telegram_operations.bot AND p.conduit=telegram_operations.conduit AND p.state IN ('creating','created','uncertain','cancelled')))` ).run(bot,update);
    return claimed;
  }
  finishConnectJob(bot: string, update: number, outcome: 'done'|'uncertain') {
    this.db.prepare("UPDATE telegram_operations SET state=? WHERE kind='connect' AND bot=? AND update_id=? AND state='sending'").run(outcome,bot,update);
  }

  pendingTopicActions(bot: string) {
    return this.db.prepare("SELECT update_id FROM telegram_operations WHERE kind='topic' AND bot=? AND state='pending' ORDER BY update_id").all(bot) as unknown as Array<{update_id:number}>;
  }
  issueTopicConfirmation(bot: string, update: number) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row=this.db.prepare(`SELECT a.binding,a.revision,a.chat,a.thread,a.action,a.name,o.owner,b.conduit,p.project FROM telegram_operations a
        JOIN telegram_bindings b ON b.id=a.binding AND b.revision=a.revision AND b.active=1
        JOIN telegram_owners o ON o.bot=a.bot AND o.chat=a.chat
        LEFT JOIN telegram_projects p ON p.binding=a.binding
        WHERE a.kind='topic' AND a.bot=? AND a.update_id=? AND a.state='pending'
        AND NOT EXISTS (SELECT 1 FROM telegram_rate_limits l WHERE l.bot=a.bot AND l.retry_at>?)`).get(bot,update,Date.now());
      if (!row || (row.action==='rename' && (!row.name || !row.project))) { this.db.exec("COMMIT"); return undefined; }
      const token=`c_${randomUUID()}`;
      this.db.prepare("INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,thread,binding,revision,action,project,conduit,name,expires) VALUES(?,'topic',?,?,?,?,?,?,?,?,?,?,?)").run(token,bot,String(row.owner),String(row.chat),String(row.thread),Number(row.binding),Number(row.revision),String(row.action),row.action==='rename' ? String(row.project) : null,row.action==='rename' ? String(row.conduit) : null,row.action==='rename' ? String(row.name) : null,Date.now()+300000);
      this.db.prepare("UPDATE telegram_operations SET state='sending' WHERE kind='topic' AND bot=? AND update_id=? AND state='pending'").run(bot,update);
      this.db.exec("COMMIT");
      return { token, chat:String(row.chat), thread:String(row.thread), action:String(row.action), binding:Number(row.binding), revision:Number(row.revision), name:row.name ? String(row.name) : undefined };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  finishTopicConfirmation(bot: string, update: number, outcome: 'sent'|'uncertain'|'cancelled') {
    this.db.prepare("UPDATE telegram_operations SET state=? WHERE kind='topic' AND bot=? AND update_id=? AND state='sending'").run(outcome,bot,update);
  }
  deferTopicConfirmation(bot: string, update: number, token: string, seconds: number) {
    if (!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error('invalid rate limit');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("DELETE FROM telegram_callback_tokens WHERE token=? AND kind='topic' AND used=0").run(token);
      this.db.prepare("UPDATE telegram_operations SET state=CASE WHEN EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.id=telegram_operations.binding AND b.revision=telegram_operations.revision AND b.active=1) THEN 'pending' ELSE 'cancelled' END WHERE kind='topic' AND bot=? AND update_id=? AND state='sending'").run(bot,update);
      this.db.prepare("INSERT INTO telegram_rate_limits VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)").run(bot,Date.now()+Math.ceil(seconds*1000));
      this.db.exec('COMMIT');
    } catch(error) { this.db.exec('ROLLBACK');throw error; }
  }
  pendingTopicDeletions(bot: string) {
    return this.db.prepare("SELECT binding,chat,thread FROM telegram_operations WHERE kind='delete' AND bot=? AND state='pending' ORDER BY binding").all(bot) as unknown as Array<{binding:number;chat:string;thread:string}>;
  }
  claimTopicDeletion(binding: number) {
    return this.db.prepare(`UPDATE telegram_operations SET state='sending' WHERE kind='delete' AND binding=? AND state='pending'
      AND NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.bot=telegram_operations.bot AND b.chat=telegram_operations.chat AND b.thread=telegram_operations.thread AND b.active=1)
      AND NOT EXISTS (SELECT 1 FROM telegram_rate_limits l WHERE l.bot=telegram_operations.bot AND l.retry_at>?)`).run(binding,Date.now()).changes===1;
  }
  finishTopicDeletion(binding: number, outcome: 'done'|'uncertain') {
    this.db.prepare("UPDATE telegram_operations SET state=? WHERE kind='delete' AND binding=? AND state='sending'").run(outcome,binding);
  }

  deferTopicDeletion(binding: number, bot: string, seconds: number) {
    if (!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error('invalid rate limit');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare("UPDATE telegram_operations SET state='pending' WHERE kind='delete' AND binding=? AND bot=? AND state='sending'").run(binding,bot);
      this.db.prepare("INSERT INTO telegram_rate_limits VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)").run(bot,Date.now()+Math.ceil(seconds*1000));
      this.db.exec('COMMIT');
    } catch(error) {this.db.exec('ROLLBACK');throw error;}
  }

  controls(bot: string) {
    return this.db.prepare("SELECT update_id,chat,command,thread FROM telegram_controls WHERE bot=? AND state='pending' AND retry_at<=? ORDER BY update_id").all(bot,Date.now()) as unknown as Array<{update_id:number;chat:string;command:string;thread:string|null}>;
  }
  claimControl(bot: string, update: number) {
    return this.db.prepare("UPDATE telegram_controls SET state='sending' WHERE bot=? AND update_id=? AND state='pending' AND retry_at<=? AND NOT EXISTS (SELECT 1 FROM telegram_rate_limits WHERE bot=? AND retry_at>?)").run(bot,update,Date.now(),bot,Date.now()).changes === 1;
  }
  finishControl(bot: string, update: number, state: "sent" | "uncertain") {
    this.db.prepare("UPDATE telegram_controls SET state=? WHERE bot=? AND update_id=? AND state='sending'").run(state,bot,update);
  }
  retryControl(bot: string, update: number, seconds: number) {
    if (!Number.isFinite(seconds) || seconds<=0 || seconds>86400) throw new Error("invalid rate limit");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const retry = Date.now()+Math.ceil(seconds*1000);
      const changed = this.db.prepare("UPDATE telegram_controls SET state='pending',retry_at=? WHERE bot=? AND update_id=? AND state='sending'").run(retry,bot,update).changes;
      if (changed) this.db.prepare("INSERT INTO telegram_rate_limits VALUES(?,?) ON CONFLICT(bot) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)").run(bot,retry);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  linkProject(binding: number, project: string, cursor: number, replyCursor: number|null=null) {
    if (!/^[0-9a-f-]{36}$/i.test(project) || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("invalid project or cursor");
    const result = this.db.prepare(`INSERT INTO telegram_projects(binding,project,cursor,reply_cursor)
      SELECT id,?,?,? FROM telegram_bindings WHERE id=? AND active=1`).run(project,cursor,replyCursor,binding);
    if (result.changes !== 1) throw new Error("binding unavailable");
  }
  work(bot: string) {
    return this.db.prepare(`SELECT i.bot,i.update_id,i.binding,i.revision,i.text,p.project,b.conduit,COALESCE(r.state,'new') AS state, m.file_id AS photo_id,m.bytes AS photo_bytes, d.file_id AS document_id,d.bytes AS document_bytes,d.token AS document_token
      FROM telegram_inbox i JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1
      JOIN telegram_projects p ON p.binding=b.id LEFT JOIN telegram_requests r ON r.bot=i.bot AND r.update_id=i.update_id
      LEFT JOIN telegram_inbound_photos m ON m.bot=i.bot AND m.update_id=i.update_id
      LEFT JOIN telegram_inbound_documents d ON d.bot=i.bot AND d.update_id=i.update_id
      WHERE i.bot=? AND COALESCE(r.state,'new')<>'done' ORDER BY i.update_id`).all(bot) as unknown as Array<{bot:string;update_id:number;binding:number;revision:number;text:string;project:string;conduit:string;state:string;photo_id:string|null;photo_bytes:Uint8Array|null;document_id:string|null;document_bytes:Uint8Array|null;document_token:string|null}>;
  }
  bindings(bot: string) {
    return this.db.prepare(`SELECT b.id,b.revision,b.conduit,b.thread,p.project,p.cursor,p.reply_cursor FROM telegram_bindings b JOIN telegram_projects p ON p.binding=b.id WHERE b.bot=? AND b.active=1 ORDER BY b.id`).all(bot) as unknown as Array<{id:number;revision:number;conduit:string;thread:string;project:string;cursor:number;reply_cursor:number|null}>;
  }
  saveInboundPhoto(bot:string,update:number,binding:number,revision:number,bytes:Uint8Array) {
    return this.db.prepare(`UPDATE telegram_inbound_photos SET bytes=? WHERE bot=? AND update_id=? AND bytes IS NULL
      AND EXISTS(SELECT 1 FROM telegram_inbox i JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1 WHERE i.bot=? AND i.update_id=? AND i.binding=? AND i.revision=?)`).run(bytes,bot,update,bot,update,binding,revision).changes===1;
  }
  saveInboundDocument(bot:string,update:number,binding:number,revision:number,bytes:Uint8Array) {
    return this.db.prepare(`UPDATE telegram_inbound_documents SET bytes=? WHERE bot=? AND update_id=? AND bytes IS NULL
      AND EXISTS(SELECT 1 FROM telegram_inbox i JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1 WHERE i.bot=? AND i.update_id=? AND i.binding=? AND i.revision=?)`).run(bytes,bot,update,bot,update,binding,revision).changes===1;
  }
  attemptInboundDocument(bot:string,update:number,binding:number,revision:number) {
    return this.db.prepare(`UPDATE telegram_inbound_documents SET attempted=1 WHERE bot=? AND update_id=? AND done=0
      AND EXISTS(SELECT 1 FROM telegram_inbox i JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1 WHERE i.bot=? AND i.update_id=? AND i.binding=? AND i.revision=?)`).run(bot,update,bot,update,binding,revision).changes===1;
  }
  documentCleanup(bot:string) {
    return this.db.prepare(`SELECT d.bot,d.update_id,d.token FROM telegram_inbound_documents d JOIN telegram_inbox i ON i.bot=d.bot AND i.update_id=d.update_id
      LEFT JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1
      WHERE d.bot=? AND (d.done=1 OR (b.id IS NULL AND d.attempted=0))`).all(bot) as unknown as Array<{bot:string;update_id:number;token:string}>;
  }
  forgetInboundDocument(bot:string,update:number,token:string) {
    this.db.prepare('DELETE FROM telegram_inbound_documents WHERE bot=? AND update_id=? AND token=?').run(bot,update,token);
  }
  revokedInboundDocuments(bot:string) {
    return this.db.prepare(`SELECT d.bot,d.update_id,d.token,p.project FROM telegram_inbound_documents d
      JOIN telegram_inbox i ON i.bot=d.bot AND i.update_id=d.update_id JOIN telegram_projects p ON p.binding=i.binding
      LEFT JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1
      WHERE d.bot=? AND d.attempted=1 AND d.done=0 AND b.id IS NULL`).all(bot) as unknown as Array<{bot:string;update_id:number;token:string;project:string}>;
  }
  finishRevokedInboundDocument(bot:string,update:number,token:string) {
    this.db.prepare("UPDATE telegram_inbound_documents SET done=1,bytes=NULL,file_id='' WHERE bot=? AND update_id=? AND token=?").run(bot,update,token);
  }
  markAccepted(bot: string, update: number) {
    // Admission receipt and erasure must commit together: before this point a
    // crash may require resubmitting the original content with the same key.
    this.atomic(()=>{
      this.db.prepare("INSERT INTO telegram_requests VALUES(?,?,'accepted') ON CONFLICT(bot,update_id) DO NOTHING").run(bot,update);
      this.db.prepare("UPDATE telegram_inbox SET text='' WHERE bot=? AND update_id=?").run(bot,update);
      this.db.prepare("UPDATE telegram_inbound_photos SET file_id='',bytes=NULL WHERE bot=? AND update_id=?").run(bot,update);
      this.db.prepare("UPDATE telegram_inbound_documents SET file_id='' WHERE bot=? AND update_id=?").run(bot,update);
    });
  }
  complete(bot: string, update: number, binding: number, revision: number, text: string) {
    this.atomic(()=>{
      for (const [part,chunk] of splitTelegramText(text).filter(chunk=>chunk.trim()).entries()) this.enqueue(binding,revision,`request/${bot}/${update}`,part,chunk);
      this.db.prepare("INSERT INTO telegram_requests VALUES(?,?,'done') ON CONFLICT(bot,update_id) DO UPDATE SET state='done'").run(bot,update);
      this.db.prepare("UPDATE telegram_inbox SET text='' WHERE bot=? AND update_id=?").run(bot,update);
      this.db.prepare("DELETE FROM telegram_inbound_photos WHERE bot=? AND update_id=?").run(bot,update);
      this.db.prepare("UPDATE telegram_inbound_documents SET done=1,file_id='',bytes=NULL WHERE bot=? AND update_id=?").run(bot,update);
    });
  }
  recordOutcome(binding: number, revision: number, cursor: number, source: string, text: string | undefined, kind: 'schedule'|'reply'='schedule') {
    const column = kind === 'reply' ? 'reply_cursor' : 'cursor';
    this.atomic(()=>{
      const row = this.db.prepare(`SELECT p.${column} AS cursor FROM telegram_projects p JOIN telegram_bindings b ON b.id=p.binding WHERE b.id=? AND b.revision=? AND b.active=1`).get(binding,revision);
      if (!row || (row.cursor !== null && cursor <= Number(row.cursor))) return;
      if (text) for (const [part,chunk] of splitTelegramText(text).filter(chunk=>chunk.trim()).entries()) this.enqueue(binding,revision,source,part,chunk);
      this.db.prepare(`UPDATE telegram_projects SET ${column}=? WHERE binding=?`).run(cursor,binding);
    });
  }

  // Adapter is local to the relay; it never opens Meter's database.
  store(): RelayStore {
    return {
      setBotUsername: async (bot,username) => { this.setBotUsername(bot,username); },
      offset: async bot => this.offset(bot),
      receive: async (bot: string, update: TelegramUpdate) => { this.receive(bot, update); },
      pending: async bot => this.db.prepare(`SELECT o.binding,o.revision,o.source,o.part,o.text,b.chat,b.thread FROM telegram_outbox o
        JOIN telegram_bindings b ON b.id=o.binding AND b.revision=o.revision
        WHERE b.bot=? AND b.active=1 AND o.state='pending' ORDER BY o.binding,o.source,o.part`).all(bot) as Delivery[],
      claim: async d => this.claim(d.binding,d.revision,d.source,d.part),
      finish: async (d,outcome) => { this.finish(d.binding,d.revision,d.source,d.part,outcome); },
      rateLimited: async (d,seconds) => { this.retryRateLimited(d.binding,d.revision,d.source,d.part,seconds); },
    };
  }
}
