// Runs src/tmp-sweep.ts's pi-host index queries on their own thread. node:sqlite blocks the thread it runs on while SQLite reads its pages,
// and one query over the 5.8 GB index waited up to 2.4 s on the disk with 21 ms of CPU on 12-06.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { file, sql, queries, liveSince, pattern } = workerData;

function named() {
  const found = [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(sql);
    for (const { name, phrase, since } of queries) {
      for (const row of rows.iterate(phrase, since, liveSince)) {
        if ([...String(row.text).matchAll(new RegExp(pattern, "g"))].some(match => match[1] === name)) {
          found.push([name, row.thread]);
          break;
        }
      }
    }
  } finally {
    db.close();
  }
  return found;
}

try {
  parentPort.postMessage({ found: named() });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
