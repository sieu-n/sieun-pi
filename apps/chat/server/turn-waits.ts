/**
 * Why a turn that was asked for has not started: pi-pool has no model account for it yet. pi-host lists such a thread as sleeping, as it
 * lists one that waits for its place in the turn queue, for a retry's backoff or for a job's wake, so the row does not say which. The
 * thread's file does: the turn's generation task sleeps on the deferred handle `pi-pool-slot` (packages/pi-pool/src/durable/pool-provider.ts
 * `slotWait`) and holds when it started, which a restart of pi-host or of this server reads back the same.
 *
 * On 11-30 API portal's comm and work threads slept there from 05:08 KST. The owner's posts p151 to p163 in #1128-api-portal-v2-dev got no
 * reply for 55 to 75 minutes, and nothing on the page said why.
 *
 * A thread is read when its listed row turns sleeping and each time that row changes while it sleeps. A waiting turn asks the pool again
 * every 30 s (`WAIT_ASK_MS`, packages/pi-pool/src/core/pool-cli.ts) and pi-host moves the row at each ask, so a wait is read about twice a
 * minute, and a thread that does not sleep is never read. One read opens the file read-only for one query: 0.7 ms at the median and 7 to
 * 16 ms at the slowest over 300 thread files on 11-30 (~/work/p480-account-wait/page-line/read-cost.mjs).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TurnWait } from "../web/src/lib/api/types.ts";
import type { DurableThread } from "./host/types.ts";

/** The deferred handle id of a task that sleeps until pi-pool has an account slot (`SLOT_HANDLE_ID` in pool-provider.ts). */
const SLOT_HANDLE_ID = "pi-pool-slot";

/** One read of a thread's own turn: its wait, null when it has none, and undefined when the read failed, which never means no wait. */
export type WaitRead = (thread: string) => TurnWait | null | undefined;

// The status list and the unary pluses keep the read on the status index, a thread's few open tasks (fable-sweep.ts `turnOf`).
const OPEN_TASKS = "SELECT json_extract(record, '$.state.checkpoint.handle.id') AS handle, json_extract(record, '$.startedAt') AS since FROM tasks " +
  "WHERE status IN ('pending', 'running', 'waiting', 'sleeping', 'completing') AND +conversation_id = 1 AND +background = 0";

/**
 * Reads a thread's root turn from its pi-durable file under `threadsDir`: it waits for an account while a foreground task of it that is
 * not terminal sleeps on pi-pool's slot, since that task's start. A thread on another box has no file here and reads as no wait.
 */
export function threadFileWait(threadsDir: string): WaitRead {
  return thread => {
    const file = join(threadsDir, `${thread}.sqlite`);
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
  };
}

const same = (a: TurnWait | undefined, b: TurnWait | undefined): boolean => a?.for === b?.for && a?.since === b?.since;

/** The waits a server keeps for the next one, by thread. */
export type KeptWaits = [thread: string, wait: TurnWait][];

/** The waits of the threads a room shows a turn of: each agent's work thread and comm threads. */
export class TurnWaits {
  private readonly read: WaitRead;
  private readonly keep: (waits: KeptWaits) => void;
  /** Each sleeping or waiting thread with the row it was read at; a wait kept from the server before has no row until its first read. */
  private readonly known = new Map<string, { row?: DurableThread; wait?: TurnWait }>();

  /**
   * `kept` are the waits the server before this one knew, and `keep` saves them at each change. A server that starts on a saved thread
   * list serves before its first list read ends, and without them it said for that moment that nobody waited: at the hand-over at
   * 19:03:57Z on 11-30 the line of a turn 3 h 2 min into its wait left the page and came back (~/work/p155-sweep/runs/p480-wait-3).
   */
  constructor(read: WaitRead, kept: KeptWaits = [], keep: (waits: KeptWaits) => void = () => {}) {
    this.read = read;
    this.keep = keep;
    for (const [thread, wait] of kept) this.known.set(thread, { wait });
  }

  /** The wait of the thread's own turn as of the last `follow`. */
  of(thread: string | undefined): TurnWait | undefined {
    return thread === undefined ? undefined : this.known.get(thread)?.wait;
  }

  /**
   * After a thread list read, with every row a room shows a turn of: reads each one that sleeps and whose row is new since its last read,
   * and answers the threads whose wait began, ended or moved. A waiting thread reads running for the moment of each ask and from the
   * moment its turn starts, and the row alone tells neither apart, so a known wait is read again at every call while its row reads
   * anything but sleeping. A failed read keeps what the last one said.
   */
  follow(rows: Iterable<DurableThread>): string[] {
    const changed: string[] = [];
    const listed = new Set<string>();
    for (const row of rows) {
      listed.add(row.id);
      const known = this.known.get(row.id);
      const unsettled = known?.wait !== undefined && row.status !== "sleeping";
      if (known?.row === row && !unsettled) continue;
      const read = row.status === "sleeping" || unsettled ? this.read(row.id) : null;
      const wait = read === undefined ? known?.wait : read ?? undefined;
      if (!same(known?.wait, wait)) changed.push(row.id);
      if (row.status === "sleeping" || wait) this.known.set(row.id, { row, ...(wait ? { wait } : {}) });
      else this.known.delete(row.id);
    }
    for (const [thread, known] of this.known) {
      if (listed.has(thread)) continue;
      this.known.delete(thread);
      if (known.wait) changed.push(thread);
    }
    if (changed.length) this.saveKept();
    return changed;
  }

  /**
   * A thread's status event said its run works or ended: when a wait of it is known, reads its file now and answers whether the wait is
   * over. The next list read finds the same some seconds later: on live on 11-30 a DM's line stayed 8.4 s after Stop ended its turn's wait.
   */
  recheck(thread: string): boolean {
    if (!this.known.get(thread)?.wait || this.read(thread) !== null) return false;
    this.known.delete(thread);
    this.saveKept();
    return true;
  }

  private saveKept(): void {
    this.keep([...this.known].flatMap(([thread, known]): KeptWaits => (known.wait ? [[thread, known.wait]] : [])));
  }
}
