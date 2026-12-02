/**
 * Loaded with `--import` on every thread of slow-first-entry-run.ts, its worker threads too: while the file at SLOW_FIRST_ENTRY_FLAG
 * exists, each prepare of first-entry.ts's statement sleeps SLOW_FIRST_ENTRY_MS in a blocking call first, as the read-only open's first
 * prepare sat 32.5 s in the kernel on 12-02 (first-entry.ts).
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const FIRST_ENTRY_SQL = "SELECT record FROM entries WHERE conversation_id = ? ORDER BY id ASC LIMIT 1";
const flag = process.env.SLOW_FIRST_ENTRY_FLAG;
const sleepMs = Number(process.env.SLOW_FIRST_ENTRY_MS);
const prepare = DatabaseSync.prototype.prepare;

DatabaseSync.prototype.prepare = function (this: DatabaseSync, sql: string, ...rest: unknown[]) {
  if (flag && sql === FIRST_ENTRY_SQL && existsSync(flag)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
  return (prepare as (this: DatabaseSync, sql: string, ...rest: unknown[]) => ReturnType<DatabaseSync["prepare"]>).call(this, sql, ...rest);
} as DatabaseSync["prepare"];
