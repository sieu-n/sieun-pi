/**
 * How long this thread's event loop stood still while some work ran, for a test that says the work never holds the loop N ms.
 *
 * A 10 ms timer's wall-clock lateness also counts the time the thread sat runnable with no free CPU, and us-metal02 runs at a load of 100 to
 * 700 on 80 cores. On 11-30, in 30 single runs of the 72 MB context read of context-reads.test.ts at loads of 147 to 583, the timer ran
 * 100 ms late or more in 14, and in 9 of those the loop's own share stayed under 100 ms. `heldMs` leaves that wait out and keeps the rest:
 * CPU work, GC, and a thread that sleeps in a blocking call, which CPU time alone would miss. An idle loop sampled for 100 s at load 621
 * read at most 1 ms held while the timer ran up to 863 ms late (~/work/p457-loud-checks/tail/p457-t2b-context-reads/report.md).
 */
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const TICK_MS = 10;
/** A read of the clock and of schedstat takes under 0.1 ms; a clock that moved this far across the two lost the CPU between them. */
const TORN_SAMPLE_MS = 1;

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

/** The ms this thread has waited for a CPU while runnable, from Linux's /proc/thread-self/schedstat, or 0 where the file is missing. */
function cpuWaitMs(): number {
  try {
    return Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]) / 1e6;
  } catch {
    return 0;
  }
}

/**
 * The clock and the thread's CPU wait as of one moment. The thread can lose the CPU between the two reads, and the wait would then miss
 * time the clock holds: an idle loop at load 621 read up to 129 ms held that way, so such a sample is taken again.
 */
function sample(): { at: number; waited: number } {
  for (;;) {
    const before = performance.now();
    const waited = cpuWaitMs();
    const at = performance.now();
    if (at - before < TORN_SAMPLE_MS) return { at, waited };
  }
}

export interface LoopHold<T> {
  value: T;
  /** The longest the loop stood between two runs of a 10 ms timer, past the 10 ms, with the thread's wait for a CPU left out. */
  heldMs: number;
  /** The same by the wall clock alone, which is `heldMs` on a box with a free CPU and where /proc has no schedstat, as on macOS. */
  lateMs: number;
  /** The wall-clock time `work` took. */
  ms: number;
}

/**
 * Runs `work` on this thread's loop and measures the loop's longest hold while it goes. A full GC runs first, so a major GC inside the
 * window frees what `work` made and not what the test's fixture left behind.
 */
export async function loopHold<T>(work: () => Promise<T>): Promise<LoopHold<T>> {
  collectGarbage();
  let heldMs = 0;
  let lateMs = 0;
  let last = sample();
  const tick = (): void => {
    const now = sample();
    const late = now.at - last.at - TICK_MS;
    lateMs = Math.max(lateMs, late);
    heldMs = Math.max(heldMs, late - (now.waited - last.waited));
    last = now;
  };
  const timer = setInterval(tick, TICK_MS);
  const start = last.at;
  try {
    const value = await work();
    tick();
    return { value, heldMs, lateMs, ms: performance.now() - start };
  } finally {
    clearInterval(timer);
  }
}
