/**
 * Why a turn that was asked for has not started: pi-pool has no model account for it yet. pi-host lists such a thread as sleeping, as it
 * lists one that waits for a retry's backoff or for a job's wake, so the status alone does not say which. pi-host reads the thread's file
 * on its own box for each row it lists as sleeping, and a row whose root turn sleeps on pi-pool's account slot carries `accountWaitSince`
 * (packages/pi-host/src/durable/account-wait.ts). Every box's rows come here the same way, through the local pi-host or a box's relay.
 *
 * On 11-30 API portal's comm and work threads slept there from 05:08 KST. The owner's posts p151 to p163 in #1128-api-portal-v2-dev got no
 * reply for 55 to 75 minutes, and nothing on the page said why. Until 12-01 this server read the thread files itself, so a thread on the
 * Mac, whose file is not on this box, never showed its wait (~/work/p491-mac-account-line).
 */
import type { TurnWait } from "../web/src/lib/api/types.ts";
import type { DurableThread } from "./host/types.ts";

/** The account wait a listed row says its own turn has: only while the row sleeps, since a row that works or ended waits for nothing. */
export function rowWait(row: Pick<DurableThread, "status" | "accountWaitSince">): TurnWait | undefined {
  return row.status === "sleeping" && row.accountWaitSince !== undefined ? { for: "account", since: row.accountWaitSince } : undefined;
}

const same = (a: TurnWait | undefined, b: TurnWait | undefined): boolean => a?.for === b?.for && a?.since === b?.since;

/** The waits a server keeps for the next one, by thread. */
export type KeptWaits = [thread: string, wait: TurnWait][];

/** The waits of the threads a room shows a turn of: each agent's work thread and comm threads. */
export class TurnWaits {
  private readonly keep: (waits: KeptWaits) => void;
  /** Each thread whose turn waits, as its last listed row said. */
  private readonly known = new Map<string, TurnWait>();

  /**
   * `kept` are the waits the server before this one knew, and `keep` saves them at each change. A server that starts on a saved thread
   * list serves before its first list read ends, and without them it said for that moment that nobody waited: at the hand-over at
   * 19:03:57Z on 11-30 the line of a turn 3 h 2 min into its wait left the page and came back (~/work/p155-sweep/runs/p480-wait-3).
   */
  constructor(kept: KeptWaits = [], keep: (waits: KeptWaits) => void = () => {}) {
    this.keep = keep;
    for (const [thread, wait] of kept) this.known.set(thread, wait);
  }

  /** The wait of the thread's own turn as of the last `follow`. */
  of(thread: string | undefined): TurnWait | undefined {
    return thread === undefined ? undefined : this.known.get(thread);
  }

  /** After a thread list read, with every row a room shows a turn of: answers the threads whose wait began, ended or moved. */
  follow(rows: Iterable<DurableThread>): string[] {
    const changed: string[] = [];
    const listed = new Set<string>();
    for (const row of rows) {
      listed.add(row.id);
      const wait = rowWait(row);
      if (same(this.known.get(row.id), wait)) continue;
      changed.push(row.id);
      if (wait) this.known.set(row.id, wait);
      else this.known.delete(row.id);
    }
    for (const thread of this.known.keys()) {
      if (listed.has(thread)) continue;
      this.known.delete(thread);
      changed.push(thread);
    }
    if (changed.length) this.saveKept();
    return changed;
  }

  /**
   * A thread's status event said its run works or ended, which no account wait outlasts: answers whether a known wait ended here. The next
   * list read finds the same some seconds later: on live on 11-30 a DM's line stayed 8.4 s after Stop ended its turn's wait.
   */
  ended(thread: string): boolean {
    if (!this.known.delete(thread)) return false;
    this.saveKept();
    return true;
  }

  private saveKept(): void {
    this.keep([...this.known]);
  }
}
