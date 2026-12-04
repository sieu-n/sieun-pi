/**
 * agent-folder.ts's memory store thread: runs each request it gets on the agent's `memory.sqlite` (pi-harness `memoryRequest`) and answers
 * with its result or the error that stopped it. A store's first open in a process writes its schema row, which waits on any writer of the
 * store for up to its busy_timeout: on the loop that held the server 1,086 ms at 21:15:14Z 12-04.
 */
import { statSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { closeMemoryStores, memoryDbPath, memoryRequest, type MemoryRequest } from "../../../packages/pi-harness/src/core/memory-store.ts";

/** The inode of each store file this thread has open, so a store removed or replaced since is opened again instead of read from the old file. */
const opened = new Map<string, number>();
const inode = (file: string): number | undefined => statSync(file, { throwIfNoEntry: false })?.ino;

parentPort!.on("message", ({ dir, request }: { dir: string; request: MemoryRequest }) => {
  try {
    const file = memoryDbPath(dir);
    if (opened.has(file) && opened.get(file) !== inode(file)) {
      closeMemoryStores();
      opened.clear();
    }
    const answer = memoryRequest(dir, request);
    const now = inode(file);
    if (now !== undefined) opened.set(file, now);
    parentPort!.postMessage({ answer });
  } catch (error) {
    parentPort!.postMessage({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
