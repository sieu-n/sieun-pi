/**
 * Whether the only work a thread file can run is a task that looks whether its wait is over and sleeps again: a generation that asks
 * pi-pool again for an account or for its place in line, or a held delivery that reads a child's pending `board.wake` again.
 *
 * A run with no account sleeps as a deferred generation (`pool-provider.ts` `slotWait` and `turnWait`): pi-durable wakes the task when
 * its poll is due, 30 s at most (`WAIT_ASK_MS`), the task asks pi-pool again and sleeps again. The Harness counts that ask as work
 * (`Wake.active`), and the thread's row keeps it as `wake_active`, which reopens the file after a crash. The row's status said running
 * for as long as the ask took, with no model call: on 11-30 a job read Working on sw factory 1,061 times in 952 s and 990 of those ended
 * within 5 s, and of 46 such rows followed in 40 s all 46 held one generation in its poll (~/work/p445-agents-reds/flips/README.md).
 * `DurableThreads.statusOf` reads such a thread as it reads between two asks.
 *
 * A delivery whose child set a `board.wake` sleeps `wakePollMs`, 30 s, between reads of the child's pending wakes (`children.ts`, the
 * `hold` phase), and each read is the same kind of look. With 9201be514 live, on 12-01 from 06:35Z the status of 5 work threads said
 * working for under 1 s 371 times in 952 s with no model call, 263 of them CRM developer VP's, whose file held 11 such deliveries; all 8
 * such moments followed live were a polled hold that ran and slept again (~/work/p445-agents-reds/flips/deliver-trace.log).
 * A polled hold that runs can also be waiting for a `bash()` handle its child left running, and that reads asleep here too.
 */
import { SLOT_HANDLE_ID, TURN_HANDLE_ID } from "@sieun-pi/pi-pool/durable";

/** The fields of a task record this file reads (pi-durable's `TaskRecord`). */
export interface LiveTask {
  readonly id: number;
  readonly kind: string;
  readonly conversationId?: number;
  readonly startedAt?: number;
  readonly state: { readonly status: string; readonly checkpoint?: unknown };
}

/**
 * What a conversation's turn waits for in pi-pool, in the fields of Prime's `RLMSubagentActivity` (kind "waiting"): `rlm.list_subagents`
 * and `rlm.collect` give it to the parent (rlm.ts `row`). `since` is the generation's start, since each new ask moves the handle's
 * `askedAt`; `resumeAt` is the slot time pi-pool named, which a place in the turn queue has none of.
 */
export interface PoolWait { readonly waitingFor: string; readonly since: number; readonly resumeAt?: number }

/** The pool wait of a generation that `waitsForPool`, else undefined. */
export function poolWaitOf(task: LiveTask): PoolWait | undefined {
  if (!waitsForPool(task) || typeof task.startedAt !== "number") return undefined;
  const handle = (task.state.checkpoint as { handle: { id: string; data?: { retryAt?: unknown; position?: unknown; total?: unknown } } }).handle;
  const data = handle.data ?? {};
  if (handle.id === SLOT_HANDLE_ID) {
    return { waitingFor: "a pi-pool account slot", since: task.startedAt, ...(typeof data.retryAt === "number" ? { resumeAt: Math.round(data.retryAt * 1000) } : {}) };
  }
  const place = typeof data.position === "number" && typeof data.total === "number" ? `, place ${data.position} of ${data.total}` : "";
  return { waitingFor: `its turn in pi-pool's queue${place}`, since: task.startedAt };
}

/** pi-durable's generation task (`generation.js`). */
const GENERATION = "pi.generation";

/** The delivery task of `children.ts` (`DeliverTask`). */
const DELIVER = "rlm.deliver";

/** A generation that waits for pi-pool: asleep until its next ask, or asking now. */
export function waitsForPool(task: LiveTask): boolean {
  if (task.kind !== GENERATION) return false;
  const checkpoint = task.state.checkpoint as { phase?: unknown; handle?: { id?: unknown } } | undefined;
  return checkpoint?.phase === "poll" && (checkpoint.handle?.id === SLOT_HANDLE_ID || checkpoint.handle?.id === TURN_HANDLE_ID);
}

/** A delivery held for its child's `board.wake` that has slept at least once: asleep until its next read of the wakes, or reading now. */
export function readsWakes(task: LiveTask): boolean {
  if (task.kind !== DELIVER) return false;
  const checkpoint = task.state.checkpoint as { phase?: unknown; polled?: unknown } | undefined;
  return checkpoint?.phase === "hold" && checkpoint.polled === true;
}

type Part = "look" | "busy" | "parked";

/** One thread file's tasks that are not over, each as its newest stored record reads. */
export class LiveTasks {
  private readonly parts = new Map<number, Part>();
  /** The pool wait of each generation that has one, by task id, with its conversation. */
  private readonly waits = new Map<number, { conversation: number; wait: PoolWait }>();
  private looks = 0;
  private busy = 0;

  /** Takes a task's record as a commit stored it, or as the Harness holds it when the file opens. */
  note(task: LiveTask): void {
    const was = this.parts.get(task.id);
    if (was === "look") this.looks--;
    else if (was === "busy") this.busy--;
    const conversation = task.conversationId;
    const wait = task.state.status === "terminal" ? undefined : poolWaitOf(task);
    if (wait && conversation !== undefined) this.waits.set(task.id, { conversation, wait });
    else this.waits.delete(task.id);
    const status = task.state.status;
    if (status === "terminal") {
      this.parts.delete(task.id);
      return;
    }
    const part: Part = waitsForPool(task) || readsWakes(task) ? "look" : status === "running" || status === "pending" ? "busy" : "parked";
    this.parts.set(task.id, part);
    if (part === "look") this.looks++;
    else if (part === "busy") this.busy++;
  }

  /**
   * True while a generation waits for pi-pool or a delivery reads wakes, and no other task runs or is about to. A task that sleeps or
   * waits on another counts once a commit reserves it.
   */
  get onlyWaits(): boolean {
    return this.looks > 0 && this.busy === 0;
  }

  /** The pool wait of the conversation's turn, the oldest when it holds more than one generation that waits. */
  waitOf(conversation: number): PoolWait | undefined {
    let out: PoolWait | undefined;
    for (const held of this.waits.values()) if (held.conversation === conversation && (!out || held.wait.since < out.since)) out = held.wait;
    return out;
  }
}
