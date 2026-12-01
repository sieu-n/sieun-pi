/**
 * Why a sleeping thread's own turn has not started: pi-pool has no model account for it yet. pi-host lists such a thread as sleeping, as it
 * lists one that sleeps until a job's wake or a retry's backoff, so the row alone does not say which. The thread's file does: the turn's
 * generation task sleeps on the deferred handle `pi-pool-slot` (pi-pool `pool-provider.ts` `slotWait`) and holds when it started, which a
 * restart reads back the same.
 *
 * pi-host reads it for each row it lists as sleeping and puts it on the row as `accountWaitSince`, so the chat server gets it with the thread
 * list from every box. Until 12-01 the chat server read the files itself, so a thread on the Mac, whose file is not on the chat server's
 * box, never showed its wait: a Mac test agent's DM at 18:43 KST on 12-01 slept on the slot with no line (~/work/p491-mac-account-line).
 * One read opens the file read-only for one query: 0.7 ms at the median and 7 to 16 ms at the slowest over 300 thread files on 11-30
 * (~/work/p480-account-wait/page-line/read-cost.mjs), and on 12-01 32 of us-metal02's 7,411 rows held a sleep.
 */
import { SLOT_HANDLE_ID } from "@sieun-pi/pi-pool/durable";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/** The thread's own turn waits for a model account since `since` (ms), its generation task's start. */
export interface AccountWait { for: "account"; since: number }

// The status list and the unary pluses keep the read on the status index, a thread's few open tasks.
const OPEN_TASKS = "SELECT json_extract(record, '$.state.checkpoint.handle.id') AS handle, json_extract(record, '$.startedAt') AS since FROM tasks " +
  "WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing') AND +conversation_id = 1 AND +background = 0";

/**
 * The account wait of the thread's root turn in its pi-durable file: a foreground task of it that is not terminal sleeps on pi-pool's slot,
 * since that task's start. Null when it has none or the file does not exist, and undefined when the read failed, which never means no wait.
 */
export function accountWaitIn(file: string): AccountWait | null | undefined {
  if (!existsSync(file)) return null;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare(OPEN_TASKS).all() as { handle: string | null; since: number | null }[];
    const starts = rows.flatMap(row => (row.handle === SLOT_HANDLE_ID && typeof row.since === "number" ? [row.since] : []));
    return starts.length ? { for: "account", since: Math.min(...starts) } : null;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
