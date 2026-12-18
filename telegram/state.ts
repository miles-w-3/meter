import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { Delivery, RelayStore, TelegramUpdate } from "./relay.ts";

function splitText(text: string) {
  const chars = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < chars.length; i += 3500) parts.push(chars.slice(i,i+3500).join(""));
  return parts;
}

// Relay-owned transport state. An explicit owner selection creates a binding;
// Meter remains authoritative for Conduits and ordinary capabilities.
export class TelegramState {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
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
    const result = this.db.prepare("INSERT INTO telegram_bindings(bot,chat,thread,conduit) VALUES(?,?,?,?)").run(bot, chat, thread, conduit);
    return Number(result.lastInsertRowid);
  }

  revoke(id: number) { this.atomic(()=>this.revokeInTransaction(id)); }

  private revokeInTransaction(id: number) {
    this.db.prepare("UPDATE telegram_bindings SET active=0, revision=revision+1 WHERE id=? AND active=1").run(id);
    this.db.prepare("UPDATE telegram_inbox SET text='' WHERE binding=? AND text<>''").run(id);
    // Revocation blocks delivery, but sending/uncertain states still record
    // whether Telegram may have accepted an in-flight message.
    this.db.prepare("UPDATE telegram_outbox SET text='', state=CASE WHEN state='pending' THEN 'cancelled' ELSE state END WHERE binding=?").run(id);
    this.db.prepare("UPDATE telegram_operations SET state='cancelled' WHERE kind='topic' AND binding=? AND state='pending'").run(id);
    this.db.prepare("UPDATE telegram_operations SET state='cancelled' WHERE kind='rename' AND binding=? AND state IN ('pending_backend','pending_topic')").run(id);
  }

  issueConnectButton(bot: string, chat: string, project: string, conduit: string) {
    this.assertOwnerChat(bot,chat);
    if (!/^[0-9a-f-]{36}$/i.test(project) || !/^[0-9a-f-]{36}$/i.test(conduit)) throw new Error('invalid Conduit identity');
    const token=`a_${randomUUID()}`;
    const result=this.db.prepare(`INSERT INTO telegram_callback_tokens(token,kind,bot,owner,chat,action,project,conduit,generation,expires)
      SELECT ?,'connect',o.bot,o.owner,o.chat,'connect',?,?,COALESCE((SELECT MAX(id) FROM telegram_bindings WHERE bot=o.bot AND conduit=?),0),?
      FROM telegram_owners o WHERE o.bot=? AND o.chat=?
      AND NOT EXISTS (SELECT 1 FROM telegram_bindings b WHERE b.bot=o.bot AND b.conduit=? AND b.active=1)
      AND NOT EXISTS (SELECT 1 FROM telegram_provisions p WHERE p.bot=o.bot AND p.conduit=? AND p.state IN ('creating','created','uncertain','cancelled'))`).run(token,project,conduit,conduit,Date.now()+300000,bot,chat,conduit,conduit);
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
  beginProvision(bot: string, chat: string, project: string, conduit: string, name: string, cursor: number, generation?: number) {
    this.assertOwnerChat(bot,chat);
    if (!/^[0-9a-f-]{36}$/i.test(project) || !/^[0-9a-f-]{36}$/i.test(conduit) || !name.trim() || Array.from(name).length > 128 || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("invalid provisioning request");
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM telegram_bindings WHERE bot=? AND conduit=? AND active=1").get(bot,conduit)) throw new Error("Conduit already connected");
      const current=Number(this.db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM telegram_bindings WHERE bot=? AND conduit=?').get(bot,conduit)!.n);
      if (generation!==undefined && generation!==current) throw new Error('Binding generation changed');
      this.db.prepare("INSERT INTO telegram_provisions(id,bot,chat,project,conduit,name,cursor,state,created) VALUES(?,?,?,?,?,?,?,'creating',?)").run(id,bot,chat,project,conduit,name,cursor,Date.now());
      if (generation!==undefined) this.db.prepare('INSERT INTO telegram_provision_generation VALUES(?,?)').run(id,generation);
      this.db.exec("COMMIT");
      return id;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  provision(id: string) {
    return this.db.prepare("SELECT id,bot,chat,project,conduit,name,cursor,state,thread,binding FROM telegram_provisions WHERE id=?").get(id) as undefined | {id:string;bot:string;chat:string;project:string;conduit:string;name:string;cursor:number;state:string;thread:string|null;binding:number|null};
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
      this.linkProject(binding,p.project,Number(p.cursor));
      this.enqueue(binding,1,`provision/${id}`,0,`Connected to ${p.name}. Messages in this topic go to the same Meter Conduit and use its normal capabilities.`);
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
      if (authenticated && m.message_thread_id === undefined && typeof m.text === "string") {
        const command = /^\/(start|menu|list|connect)(?:@[A-Za-z0-9_]+)?\s*$/.exec(m.text);
        if (command) {
          this.db.prepare("INSERT OR IGNORE INTO telegram_controls(bot,update_id,chat,command) VALUES(?,?,?,?)").run(bot,update.update_id,String(m.chat!.id),command[1]);
          accepted = true;
        }
      }
      if (authenticated && validId(m.message_thread_id) && typeof m.text === 'string') {
        const command = /^\/(remove|disconnect)(?:@[A-Za-z0-9_]+)?\s*$/.exec(m.text);
        if (command) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,state)
            SELECT 'topic',bot,?,id,revision,chat,thread,?,'pending' FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update.update_id,command[1],bot,String(m.chat!.id),String(m.message_thread_id));
          accepted = result.changes===1;
        }
        const rename = /^\/rename(?:@[A-Za-z0-9_]+)?\s+([^\r\n]+)$/.exec(m.text);
        const name=rename?.[1].trim();
        if (name && name.length<=80 && !/[\u0000-\u001f]/.test(name)) {
          const result=this.db.prepare(`INSERT OR IGNORE INTO telegram_operations(kind,bot,update_id,binding,revision,chat,thread,action,name,state)
            SELECT 'topic',bot,?,id,revision,chat,thread,'rename',?,'pending' FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update.update_id,name,bot,String(m.chat!.id),String(m.message_thread_id));
          if (result.changes===1) accepted=true;
        }
      }
      const cb=update.callback_query;
      if (cb && validId(cb.from?.id) && validId(cb.message?.chat?.id) && cb.message?.message_thread_id===undefined &&
          String(cb.from.id)===row.owner && String(cb.message.chat.id)===row.chat && cb.message.chat.type==='private' && typeof cb.data==='string') {
        const selected=this.db.prepare(`SELECT c.project,c.conduit,c.generation FROM telegram_callback_tokens c
          WHERE c.kind='connect' AND c.token=? AND c.bot=? AND c.owner=? AND c.chat=? AND c.used=0 AND c.expires>?
          AND c.generation=COALESCE((SELECT MAX(id) FROM telegram_bindings b WHERE b.bot=c.bot AND b.conduit=c.conduit),0)
          AND NOT EXISTS(SELECT 1 FROM telegram_bindings b WHERE b.bot=c.bot AND b.conduit=c.conduit AND b.active=1)
          AND NOT EXISTS(SELECT 1 FROM telegram_provisions p WHERE p.bot=c.bot AND p.conduit=c.conduit AND p.state IN ('creating','created','uncertain','cancelled'))`).get(cb.data,bot,String(cb.from.id),String(cb.message.chat.id),Date.now());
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
      if (m && validId(m.from?.id) && validId(m.chat?.id) && validId(m.message_thread_id) &&
          String(m.from.id) === row.owner && String(m.chat.id) === row.chat && m.chat.type === "private" &&
          m.forward_origin === undefined && m.forward_date === undefined && typeof m.text === "string" &&
          m.text.length > 0 && m.text.length <= 32000 && !m.text.startsWith("/")) {
        accepted = this.accept(bot, String(m.chat.id), String(m.message_thread_id), update.update_id, m.text);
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
      SELECT bot,?,id,revision,? FROM telegram_bindings WHERE bot=? AND chat=? AND thread=? AND active=1`).run(update, text, bot, chat, thread);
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
    this.db.prepare("UPDATE telegram_outbox SET state='uncertain' WHERE state='sending'").run();
    this.db.prepare("UPDATE telegram_controls SET state='uncertain' WHERE state='sending'").run();
    this.db.prepare(`UPDATE telegram_operations SET state='uncertain' WHERE
      (kind IN ('topic','delete','connect') AND state='sending') OR (kind='rename' AND state IN ('backend_sending','topic_sending'))`).run();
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
    return this.db.prepare("SELECT update_id,chat,command FROM telegram_controls WHERE bot=? AND state='pending' AND retry_at<=? ORDER BY update_id").all(bot,Date.now()) as unknown as Array<{update_id:number;chat:string;command:string}>;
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
  linkProject(binding: number, project: string, cursor: number) {
    if (!/^[0-9a-f-]{36}$/i.test(project) || !Number.isSafeInteger(cursor) || cursor < 0) throw new Error("invalid project or cursor");
    const result = this.db.prepare(`INSERT INTO telegram_projects(binding,project,cursor)
      SELECT id,?,? FROM telegram_bindings WHERE id=? AND active=1`).run(project,cursor,binding);
    if (result.changes !== 1) throw new Error("binding unavailable");
  }
  work(bot: string) {
    return this.db.prepare(`SELECT i.bot,i.update_id,i.binding,i.revision,i.text,p.project,b.conduit,COALESCE(r.state,'new') AS state
      FROM telegram_inbox i JOIN telegram_bindings b ON b.id=i.binding AND b.revision=i.revision AND b.active=1
      JOIN telegram_projects p ON p.binding=b.id LEFT JOIN telegram_requests r ON r.bot=i.bot AND r.update_id=i.update_id
      WHERE i.bot=? AND COALESCE(r.state,'new')<>'done' ORDER BY i.update_id`).all(bot) as unknown as Array<{bot:string;update_id:number;binding:number;revision:number;text:string;project:string;conduit:string;state:string}>;
  }
  bindings(bot: string) {
    return this.db.prepare(`SELECT b.id,b.revision,b.conduit,b.thread,p.project,p.cursor FROM telegram_bindings b JOIN telegram_projects p ON p.binding=b.id WHERE b.bot=? AND b.active=1 ORDER BY b.id`).all(bot) as unknown as Array<{id:number;revision:number;conduit:string;thread:string;project:string;cursor:number}>;
  }
  markAccepted(bot: string, update: number) {
    // Admission receipt and erasure must commit together: before this point a
    // crash may require resubmitting the original content with the same key.
    this.atomic(()=>{
      this.db.prepare("INSERT INTO telegram_requests VALUES(?,?,'accepted') ON CONFLICT(bot,update_id) DO NOTHING").run(bot,update);
      this.db.prepare("UPDATE telegram_inbox SET text='' WHERE bot=? AND update_id=?").run(bot,update);
    });
  }
  complete(bot: string, update: number, binding: number, revision: number, text: string) {
    this.atomic(()=>{
      for (const [part,chunk] of splitText(text).entries()) this.enqueue(binding,revision,`request/${bot}/${update}`,part,chunk);
      this.db.prepare("INSERT INTO telegram_requests VALUES(?,?,'done') ON CONFLICT(bot,update_id) DO UPDATE SET state='done'").run(bot,update);
      this.db.prepare("UPDATE telegram_inbox SET text='' WHERE bot=? AND update_id=?").run(bot,update);
    });
  }
  recordOutcome(binding: number, revision: number, cursor: number, source: string, text: string | undefined) {
    this.atomic(()=>{
      const row = this.db.prepare(`SELECT p.cursor FROM telegram_projects p JOIN telegram_bindings b ON b.id=p.binding WHERE b.id=? AND b.revision=? AND b.active=1`).get(binding,revision);
      if (!row || cursor <= Number(row.cursor)) return;
      if (text) for (const [part,chunk] of splitText(text).entries()) this.enqueue(binding,revision,source,part,chunk);
      this.db.prepare("UPDATE telegram_projects SET cursor=? WHERE binding=?").run(cursor,binding);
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
