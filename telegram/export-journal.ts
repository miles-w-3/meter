import type { DatabaseSync } from 'node:sqlite';

// The caller must create this table before polling and call accept() in the
// same transaction that advances the Telegram offset. This module does not
// open files or send messages.
export class ExportJournal {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_export_jobs (
      bot TEXT NOT NULL, update_id INTEGER NOT NULL, owner TEXT NOT NULL,
      binding INTEGER NOT NULL, revision INTEGER NOT NULL, filename TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sending','sent','failed','uncertain')),
      PRIMARY KEY(bot,update_id)
    )`);
  }
  static filename(name:string) {
    return /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(name) && !name.includes('..');
  }
  // Invoke only after validating that the update is an unforwarded message
  // from the owner in the private chat, in the surrounding receive transaction.
  accept(bot:string, update:number, owner:string, chat:string, thread:string, filename:string) {
    if ((filename !== '' && !ExportJournal.filename(filename)) || !Number.isSafeInteger(update) || update<0) return false;
    return this.db.prepare(`INSERT OR IGNORE INTO telegram_export_jobs(bot,update_id,owner,binding,revision,filename,state)
      SELECT b.bot,?,o.owner,b.id,b.revision,?,'pending' FROM telegram_bindings b
      JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat
      JOIN telegram_projects p ON p.binding=b.id
      WHERE b.bot=? AND b.chat=? AND b.thread=? AND b.active=1 AND o.owner=?`).run(update,filename,bot,chat,thread,owner).changes===1;
  }
  pending(bot:string) {
    return this.db.prepare(`SELECT j.update_id,j.binding,j.revision,j.filename,b.chat,b.thread,b.conduit,p.project
      FROM telegram_export_jobs j JOIN telegram_bindings b ON b.id=j.binding AND b.revision=j.revision AND b.active=1
      JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat AND o.owner=j.owner
      JOIN telegram_projects p ON p.binding=b.id
      WHERE j.bot=? AND j.state='pending' ORDER BY j.update_id`).all(bot);
  }
  claim(bot:string, update:number) {
    return this.db.prepare(`UPDATE telegram_export_jobs SET state='sending' WHERE bot=? AND update_id=? AND state='pending'
      AND EXISTS(SELECT 1 FROM telegram_bindings b JOIN telegram_owners o ON o.bot=b.bot AND o.chat=b.chat
        WHERE b.id=telegram_export_jobs.binding AND b.revision=telegram_export_jobs.revision AND b.active=1 AND o.owner=telegram_export_jobs.owner)`).run(bot,update).changes===1;
  }
  finish(bot:string, update:number, state:'sent'|'failed'|'uncertain') {
    return this.db.prepare("UPDATE telegram_export_jobs SET state=?, filename='' WHERE bot=? AND update_id=? AND state='sending'").run(state,bot,update).changes===1;
  }
  revoke(binding:number) {
    this.db.prepare("UPDATE telegram_export_jobs SET state='failed',filename='' WHERE binding=? AND state='pending'").run(binding);
  }
  // A claimed job may have reached Telegram; never automatically retry it.
  recover() {
    const rows=this.db.prepare("SELECT bot,update_id,binding,revision FROM telegram_export_jobs WHERE state='sending'").all() as unknown as Array<{bot:string;update_id:number;binding:number;revision:number}>;
    this.db.prepare("UPDATE telegram_export_jobs SET state='uncertain',filename='' WHERE state='sending'").run();
    return rows;
  }
}
