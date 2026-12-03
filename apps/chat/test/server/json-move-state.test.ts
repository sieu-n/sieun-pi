/**
 * `exportsOn()` runs at every export flush on the server's loop. On 12-03 its sqlite read of `db_kinds` waited on chat.sqlite's lock up to
 * 5,767 ms with 21 ms on CPU, so the loop stood still; `open` now keeps the kind's `export_until` in memory, and the call reads no DB.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChatDb } from "../../server/chat-db.ts";
import { JsonMove, type JsonKind } from "../../server/json-move.ts";

const NOTES: JsonKind = {
  kind: "notes",
  migrations: ["CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)"],
  files: dir => (existsSync(join(dir, "notes.json")) ? ["notes.json"] : []),
  load(db, _file, text) {
    const notes = (JSON.parse(text) as { notes: { id: string }[] }).notes;
    db.exec("DELETE FROM notes");
    for (const note of notes) db.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").run(note.id, JSON.stringify(note));
    return notes.length;
  },
  records: (_file, text) => (JSON.parse(text) as { notes: unknown[] }).notes.length,
  count: db => Number((db.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n),
  dump: () => null,
};

/**
 * Another process that takes every lock byte of chat.sqlite's WAL index (bytes 120 to 127 of the -shm file), so a read on this thread's
 * connection waits for a read slot until it lets go 1.5 s later.
 */
const HOLD = `
import fcntl, os, sys, time
fd = os.open(sys.argv[1] + "-shm", os.O_RDWR)
fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 8, 120, os.SEEK_SET)
print("held", flush=True)
time.sleep(1.5)
`;

test("exportsOn answers at once while another process holds chat.sqlite's lock, and turns false once the week of exports ends", async t => {
  const data = mkdtempSync(join(tmpdir(), "json-move-state-"));
  writeFileSync(join(data, "notes.json"), `${JSON.stringify({ v: 1, notes: [{ id: "a" }] })}\n`);
  const chat = new ChatDb(join(data, "chat.sqlite"), { offThread: false });
  t.after(async () => {
    await chat.close();
    rmSync(data, { recursive: true, force: true });
  });
  let now = Date.parse("2026-12-03T00:00:00Z");
  const move = new JsonMove(chat, data, NOTES, { now: () => now });
  move.open();

  const holder = spawn("python3", ["-c", HOLD, join(data, "chat.sqlite")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = (await once(holder.stdout, "data")) as [Buffer];
  assert.equal(line.toString().trim(), "held");
  const began = performance.now();
  const on = move.exportsOn();
  const ms = performance.now() - began;
  await once(holder, "exit");
  assert.equal(on, true, "the week of exports started at open");
  assert.ok(ms < 50, `exportsOn took ${Math.round(ms)} ms while another process held the lock`);

  now += 7 * 86_400_000 - 1;
  assert.equal(move.exportsOn(), true, "the last millisecond of the week still exports");
  now += 1;
  assert.equal(move.exportsOn(), false, "the week of exports ended");
  assert.equal(new JsonMove(chat, data, NOTES, { now: () => now }).open().archived.length, 1, "a later boot reads the same end from the DB");
});
