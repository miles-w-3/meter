import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramState } from "./state.ts";

test("bindings isolate topics and revocation prevents input and pending output", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const state = new TelegramState(db);
    const a = state.bind("bot", "chat", "1", "investments");
    const b = state.bind("bot", "chat", "2", "travel");
    assert.throws(() => state.bind("bot", "chat", "3", "investments"));
    assert.throws(() => state.bind("bot", "chat", "1", "other"));
    assert.equal(state.accept("bot", "chat", "1", 100, "private"), true);
    assert.equal(state.accept("bot", "chat", "2", 100, "duplicate"), false);
    assert.equal(state.accept("bot", "other", "1", 101, "wrong chat"), false);
    assert.equal(state.enqueue(a, 1, "request/100", 0, "answer"), true);
    assert.equal(state.enqueue(b, 1, "request/100", 0, "other answer"), true);
    state.revoke(a);
    assert.equal(state.accept("bot", "chat", "1", 102, "revoked"), false);
    assert.equal(state.claim(a, 1, "request/100", 0), false);
    assert.equal(state.enqueue(a, 1, "new", 0, "no"), false);
    assert.equal(state.claim(b, 1, "request/100", 0), true);
    assert.equal(state.finish(b, 1, "request/100", 0, "sent"), true);
    const replacement = state.bind("bot", "chat", "3", "investments");
    assert.notEqual(replacement, a);
    assert.equal(state.claim(replacement, 1, "request/100", 0), false);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox WHERE binding=?").get(a)?.state, "cancelled");
  } finally { db.close(); }
});

test("persistent deduplication and uncertain sends survive recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "meter-telegram-"));
  let db = new DatabaseSync(join(dir, "app.sqlite"));
  try {
    let state = new TelegramState(db);
    const id = state.bind("bot", "chat", "thread", "conduit");
    assert.equal(state.accept("bot", "chat", "thread", 22, "hello"), true);
    assert.equal(state.enqueue(id, 1, "occurrence/1", 0, "reminder"), true);
    assert.equal(state.enqueue(id, 1, "occurrence/1", 0, "reminder"), false);
    assert.equal(state.claim(id, 1, "occurrence/1", 0), true);
    db.close();
    db = new DatabaseSync(join(dir, "app.sqlite"));
    state = new TelegramState(db);
    state.recover();
    assert.equal(state.accept("bot", "chat", "thread", 22, "hello"), false);
    assert.equal(state.claim(id, 1, "occurrence/1", 0), false);
    assert.equal(db.prepare("SELECT state FROM telegram_outbox").get()?.state, "uncertain");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
