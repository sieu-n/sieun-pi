/**
 * search-engine.ts's index reader thread: its own read-only connection to this box's pi-host index.sqlite, which answers each cursor it gets
 * with `readIndexRows`' page, or with the error that kept it from reading. The read waits on pi-host's writer for up to the connection's
 * busy_timeout, which held the server's loop 2,732 ms with 1 ms on CPU at 05:34:02Z 12-03 while the read ran on it.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { openIndexReadOnly, readIndexRows } from "../../../packages/pi-host/src/durable/index-db.ts";

const { path } = workerData as { path: string };
let db: DatabaseSync | undefined;
parentPort!.on("message", (cursor: string | undefined) => {
  try {
    if (!db && !existsSync(path)) return parentPort!.postMessage({ page: { rows: [], cursor: cursor ?? "0", more: false } });
    db ??= openIndexReadOnly(path);
    parentPort!.postMessage({ page: readIndexRows(db, cursor) });
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
