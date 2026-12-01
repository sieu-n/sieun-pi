/**
 * Whether the only work a thread file can run is a generation that asks pi-pool again for an account or for its place in line.
 *
 * A run with no account sleeps as a deferred generation (`pool-provider.ts` `slotWait` and `turnWait`): pi-durable wakes the task when
 * its poll is due, 30 s at most (`WAIT_ASK_MS`), the task asks pi-pool again and sleeps again. The Harness counts that ask as work
 * (`Wake.active`), and the thread's row keeps it as `wake_active`, which reopens the file after a crash. The row's status said running
 * for as long as the ask took, with no model call: on 11-30 a job read Working on sw factory 1,061 times in 952 s and 990 of those ended
 * within 5 s, and of 46 such rows followed in 40 s all 46 held one generation in its poll (~/work/p445-agents-reds/flips/README.md).
 * `DurableThreads.statusOf` reads such a thread as it reads between two asks.
 */
import { SLOT_HANDLE_ID, TURN_HANDLE_ID } from "@sieun-pi/pi-pool/durable";

/** The fields of a task record this file reads (pi-durable's `TaskRecord`). */
export interface LiveTask {
  readonly id: number;
  readonly kind: string;
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
}

/** pi-durable's generation task (`generation.js`). */
const GENERATION = "pi.generation";

/** A generation that waits for pi-pool: asleep until its next ask, or asking now. */
export function waitsForPool(task: LiveTask): boolean {
  if (task.kind !== GENERATION) return false;
  const checkpoint = task.state.checkpoint as { phase?: unknown; handle?: { id?: unknown } } | undefined;
  return checkpoint?.phase === "poll" && (checkpoint.handle?.id === SLOT_HANDLE_ID || checkpoint.handle?.id === TURN_HANDLE_ID);
}

type Part = "pool" | "busy" | "parked";

/** One thread file's tasks that are not over, each as its newest stored record reads. */
export class LiveTasks {
  private readonly parts = new Map<number, Part>();
  private pool = 0;
  private busy = 0;

  /** Takes a task's record as a commit stored it, or as the Harness holds it when the file opens. */
  note(task: LiveTask): void {
    const was = this.parts.get(task.id);
    if (was === "pool") this.pool--;
    else if (was === "busy") this.busy--;
    const status = task.state.status;
    if (status === "terminal") {
      this.parts.delete(task.id);
      return;
    }
    const part: Part = waitsForPool(task) ? "pool" : status === "running" || status === "pending" ? "busy" : "parked";
    this.parts.set(task.id, part);
    if (part === "pool") this.pool++;
    else if (part === "busy") this.busy++;
  }

  /** True while a generation waits for pi-pool and no other task runs or is about to. A task that sleeps or waits on another counts once a commit reserves it. */
  get onlyPoolWaits(): boolean {
    return this.pool > 0 && this.busy === 0;
  }
}
