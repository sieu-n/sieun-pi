/**
 * How long this thread's event loop stood still while some work ran, for a test that says the work never holds the loop N ms.
 *
 * A 10 ms timer's wall-clock lateness also counts the time the thread sat runnable with no free CPU, and us-metal02 runs at a load of 100 to
 * 700 on 80 cores. On 11-30, in 30 single runs of the 72 MB context read of context-reads.test.ts at loads of 147 to 583, the timer ran
 * 100 ms late or more in 14, and in 9 of those the loop's own share stayed under 100 ms. `heldMs` leaves that wait out and keeps the rest:
 * CPU work, GC, and a thread that sleeps in a blocking call, which CPU time alone would miss. An idle loop sampled for 100 s at load 621
 * read at most 1 ms held while the timer ran up to 863 ms late (~/work/p457-loud-checks/tail/p457-t2b-context-reads/report.md).
 *
 * In a GC the loop's thread sleeps while V8's helper threads work. That sleep is the GC's cost and counts: at load 30 a 36 ms GC had the
 * thread asleep 34 ms with no helper waiting. Only the part of it in which a helper thread waited for a CPU is left out: on one CPU shared
 * with three busy loops, holds of 52, 81 and 99 ms read 22, 10 and 21 ms that way, and none of 30 runs with free CPUs changed.
 *
 * A hold measured inside a node:test process includes the runner's async hook, which runs for every promise: work that made 200 promises
 * a step held the loop 47 ms (median of 15 runs, 81 at most) under node:test and 21 ms (39 at most) in a plain process, while the 72 MB
 * context read, which makes few, read 13 and 14 ms. A promise-heavy test measures its work in a plain process.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { performance, PerformanceObserver } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const TICK_MS = 10;
/** A read of the clock and of schedstat takes under 0.1 ms; a clock that moved this far across the two lost the CPU between them. */
const TORN_SAMPLE_MS = 1;
/** Linux's per-thread CPU times; without them, as on macOS, `ranMs` reads the wall clock like `heldMs`. */
const SCHEDSTAT = existsSync("/proc/thread-self/schedstat");

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

interface Times { ran: number; waited: number }

/** A thread's ms on a CPU and its ms runnable with no CPU, from Linux's schedstat; zeros where the file is missing, as on macOS. */
function sched(thread: string): Times {
  try {
    const [ran, waited] = readFileSync(`/proc/${thread}/schedstat`, "utf8").split(" ");
    return { ran: Number(ran) / 1e6, waited: Number(waited) / 1e6 };
  } catch {
    return { ran: 0, waited: 0 };
  }
}

/**
 * The clock and this thread's CPU times as of one moment. The thread can lose the CPU between the two reads, and the wait would then miss
 * time the clock holds: an idle loop at load 621 read up to 129 ms held that way, so such a sample is taken again.
 */
function sample(): Times & { at: number } {
  for (;;) {
    const before = performance.now();
    const own = sched("thread-self");
    const at = performance.now();
    if (at - before < TORN_SAMPLE_MS) return { at, ...own };
  }
}

/** The ms each other thread of this process has waited for a CPU, by thread id; empty where /proc has no tasks. */
function helperWaits(): Map<string, number> {
  const waits = new Map<string, number>();
  try {
    const own = readFileSync("/proc/thread-self/stat", "utf8").split(" ")[0];
    for (const thread of readdirSync("/proc/self/task")) if (thread !== own) waits.set(thread, sched(`self/task/${thread}`).waited);
  } catch {
    waits.clear();
  }
  return waits;
}

/** One stretch between two runs of the timer, in ms. */
export interface Gap {
  wall: number;
  /** This thread on a CPU. */
  ran: number;
  /** This thread runnable with no CPU. */
  waited: number;
  /** GC pauses inside the gap, by the wall clock. */
  gc: number;
  /** The longest any other thread of the process waited for a CPU. */
  helperWaited: number;
}

/**
 * The part of a gap the loop's own work held it: the gap past the timer's 10 ms, less the thread's wait for a CPU, less the part of its
 * sleep inside a GC in which a helper thread waited for a CPU.
 */
export function heldIn(gap: Gap): number {
  const asleep = Math.max(0, gap.wall - gap.ran - gap.waited - TICK_MS);
  return gap.wall - TICK_MS - gap.waited - Math.min(asleep, gap.gc, gap.helperWaited);
}

export interface LoopHold<T> {
  value: T;
  /** The longest the loop stood between two runs of a 10 ms timer, past the 10 ms, with the waits for a CPU left out (`heldIn`). */
  heldMs: number;
  /** The same by the wall clock alone, which is `heldMs` on a box with a free CPU and where /proc has no schedstat, as on macOS. */
  lateMs: number;
  /** The wall-clock time `work` took. */
  ms: number;
  /**
   * The most CPU time this thread spent between two runs of the timer: `heldMs` without the thread's sleeps. Work the loop runs itself, such
   * as a ranking that fell back to the loop, shows here; a sleep while a sibling thread waits for a CPU, which `heldMs` counts, does not.
   * Where /proc has no schedstat it is the gap past the timer's 10 ms by the wall clock.
   */
  ranMs: number;
}

/**
 * Runs `work` on this thread's loop and measures the loop's longest hold while it goes. A full GC runs first, so a major GC inside the
 * window frees what `work` made and not what the test's fixture left behind. A gap runs from the sample a tick ends with to the sample the
 * next tick starts with, so a tick's own read of the other threads' times is in no gap.
 */
export async function loopHold<T>(work: () => Promise<T>): Promise<LoopHold<T>> {
  collectGarbage();
  const collections: { start: number; end: number }[] = [];
  const observer = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) collections.push({ start: entry.startTime, end: entry.startTime + entry.duration });
  });
  observer.observe({ entryTypes: ["gc"] });
  const gaps: { from: number; to: number; ran: number; waited: number; helperWaited: number }[] = [];
  let resumed = sample();
  let waits = helperWaits();
  let lateMs = 0;
  const start = resumed.at;
  const tick = (): void => {
    const now = sample();
    const next = helperWaits();
    let helperWaited = 0;
    for (const [thread, waited] of next) helperWaited = Math.max(helperWaited, waited - (waits.get(thread) ?? 0));
    lateMs = Math.max(lateMs, now.at - resumed.at - TICK_MS);
    gaps.push({ from: resumed.at, to: now.at, ran: now.ran - resumed.ran, waited: now.waited - resumed.waited, helperWaited });
    waits = next;
    resumed = sample();
  };
  const timer = setInterval(tick, TICK_MS);
  try {
    const value = await work();
    tick();
    clearInterval(timer);
    const ms = resumed.at - start;
    // A GC's entry reaches the observer's buffer in an immediate after the GC.
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const entry of observer.takeRecords()) collections.push({ start: entry.startTime, end: entry.startTime + entry.duration });
    let heldMs = 0;
    let ranMs = 0;
    for (const gap of gaps) {
      const gc = collections.reduce((sum, one) => sum + Math.max(0, Math.min(one.end, gap.to) - Math.max(one.start, gap.from)), 0);
      heldMs = Math.max(heldMs, heldIn({ wall: gap.to - gap.from, ran: gap.ran, waited: gap.waited, gc, helperWaited: gap.helperWaited }));
      ranMs = Math.max(ranMs, SCHEDSTAT ? gap.ran : gap.to - gap.from - TICK_MS);
    }
    return { value, heldMs, lateMs, ms, ranMs };
  } finally {
    clearInterval(timer);
    observer.disconnect();
  }
}
