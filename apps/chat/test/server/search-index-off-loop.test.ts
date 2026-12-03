/**
 * This box's index.sqlite is read on a worker thread, so a read that waits on pi-host's lock leaves the server's loop free. On the loop the
 * read held it 2,732 ms with 1 ms on CPU at 05:34:02Z 12-03. Here another process holds the lock for 1.5 s: with the read on the loop a
 * 50 ms timer set before it fired 1,461 ms late; on the worker it fired 1 ms late and the read returns the rows once the lock goes.
 * Run: /home/sieun/work/p551-fence-order/run-test <overlay> apps/chat/test/server/search-index-off-loop.test.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SqliteEntries } from "../../server/search-engine.ts";

const HOLD_MS = 1_500;

const holder = (path: string): string => `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(${JSON.stringify(path)});
db.exec("BEGIN EXCLUSIVE");
process.stdout.write("locked\\n");
setTimeout(() => { db.exec("COMMIT"); db.close(); }, ${HOLD_MS});
`;

test("a read of index.sqlite that waits on its lock leaves the loop free and returns the rows after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-index-off-loop-"));
  const path = join(dir, "index.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE entries (text, thread, conversation, entry_id, kind, author, at)");
  const insert = db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?)");
  insert.run("a wombat", "t1", 1, 1, "pi.user", "owner", 500);
  insert.run("a second wombat", "t1", 1, 2, "pi.assistant", "agent", 501);
  db.close();
  const entries = new SqliteEntries("box", path);
  const child = spawn(process.execPath, ["-e", holder(path)], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  try {
    await new Promise<void>(resolve => child.stdout.once("data", () => resolve()));
    const set = performance.now();
    let late = -1;
    const fired = new Promise<void>(resolve => setTimeout(() => {
      late = performance.now() - set - 50;
      resolve();
    }, 50));
    const page = await entries.read(undefined);
    const readMs = performance.now() - set;
    await fired;
    console.log(`the read took ${Math.round(readMs)} ms; the 50 ms timer fired ${Math.round(late)} ms late`);
    assert.ok(readMs >= HOLD_MS - 200, `the read waited for the lock (${Math.round(readMs)} ms)`);
    assert.ok(late < 500, `the 50 ms timer fired ${Math.round(late)} ms late while the read waited`);
    assert.deepEqual(page.rows.map(row => row.text), ["a wombat", "a second wombat"]);
    assert.equal(page.cursor, "2");
  } finally {
    entries.close();
    await exited;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing index reads as empty, and a failed read rejects with its error while later reads still answer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "search-index-off-loop-"));
  const path = join(dir, "index.sqlite");
  const entries = new SqliteEntries("box", path);
  try {
    assert.deepEqual(await entries.read(undefined), { rows: [], cursor: "0", more: false });
    new DatabaseSync(path).close();
    await assert.rejects(entries.read(undefined), /no such table: entries/);
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE entries (text, thread, conversation, entry_id, kind, author, at)");
    db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?)").run("a wombat", "t1", 1, 1, "pi.user", "owner", 500);
    db.close();
    assert.deepEqual((await entries.read(undefined)).rows.map(row => row.text), ["a wombat"]);
  } finally {
    entries.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
