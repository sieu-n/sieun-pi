import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { constants, type IntervalHistogram, monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks";

/**
 * How slow the chat service was to the owner each minute, for the Whole system duty's CPU rule (scripts/duties/whole-system.ts): the slowest page
 * or API read it answered and the longest its event loop stalled, so a minute with no request still reads. The chat VP's rule on 10-18 at
 * 11:58Z: a busy box is no harness fault, and a CPU minute is dirty only when the harness itself is slow, such as a read over 1 s.
 */
export interface ChatLatency {
  /** The slowest GET the service answered since the last line, in ms; 0 when it answered none. */
  readMs: number;
  /** That read's route under the chat's base path, with asset hashes cut. */
  read?: string;
  /** The slowest GET that waited on another box (its relay, its daemon through the bridge or Grafana on obs.virev.ai), in ms, and its route; absent when none did. */
  remoteMs?: number;
  remote?: string;
  /**
   * The longest a response took to reach the client after the service handed it over (`res.end` to its `finish`), in ms, and its route;
   * absent when none took over 0 ms. It is the network's time, so `readMs` leaves it out: render.js, the 1.5 MB gzipped diagram renderer, took
   * 2.3 s at 17:57Z, 1.6 s at 18:06Z and 1.2 s at 18:16Z on 10-27 on its way to the Mac in Korea, and d7 counted each minute dirty as the chat's own.
   */
  sendMs?: number;
  send?: string;
  /** The event loop's longest delay since the last line, in ms (perf_hooks monitorEventLoopDelay). */
  loopMs: number;
  /** The longest garbage collection since the last line, in ms, and its kind; absent when none ran. */
  gcMs?: number;
  gc?: GcKind;
  /** The longest a stat of "/" waited for libuv's thread pool since the last line, in ms, a probe still out counted to now (`probePool`). */
  poolMs?: number;
  /**
   * The longest gap between two ticks of the main thread's CPU probe since the last line, in ms, and the ms of it the main thread ran on a CPU
   * and sat runnable waiting for one (`probeCpu`); the rest it was off CPU, blocked in the kernel. Absent where /proc has no schedstat, as on macOS.
   */
  gapMs?: number;
  gapRunMs?: number;
  gapWaitMs?: number;
  /**
   * The major page faults the main thread took inside that gap, each a page read back from swap or a file, from /proc/thread-self/stat. Absent
   * where /proc has none. At 16:04Z on 12-04 the thread sat blocked 2,042 ms inside a minor GC, and nothing said whether it waited on such reads.
   */
  gapFaults?: number;
  /**
   * The ms of `gapRunMs` the main thread spent in the kernel, from the system time in /proc/thread-self/stat at 10 ms a tick. At 01:03Z on 12-06
   * the thread ran 1.3 s of a 1.25 s gap with no CPU profile sample while the box had 41 GB in swap, and nothing said whether that was the
   * chat's own code or the kernel reclaiming pages for its faults.
   */
  gapKernelMs?: number;
  /** The work the main thread started inside that gap, by the names its callers gave `noteWork`; absent when none was named. */
  gapRan?: string[];
}

export type GcKind = "major" | "minor" | "incremental" | "weak";
const GC_KINDS: ReadonlyMap<number, GcKind> = new Map([[constants.NODE_PERFORMANCE_GC_MAJOR, "major"], [constants.NODE_PERFORMANCE_GC_MINOR, "minor"],
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL, "incremental"], [constants.NODE_PERFORMANCE_GC_WEAKCB, "weak"]]);
let longestGc: { ms: number; kind: GcKind } | null = null;
/** A gc entry's kind from its `detail`, which this @types/node leaves off PerformanceEntry; -1 when it has none. */
const gcKindOf = (entry: object): number => {
  const detail: unknown = Reflect.get(entry, "detail");
  const kind: unknown = typeof detail === "object" && detail !== null ? Reflect.get(detail, "kind") : undefined;
  return typeof kind === "number" ? kind : -1;
};

/**
 * Keeps the longest GC of the window. p769's scratch profile on 10-19 found every main-thread run over 1 s was a major GC, and the live
 * service takes no profiler (66797edc), so the latency line names a GC that long beside the loop stall it explains.
 */
export function noteGc(ms: number, kind: number): void {
  const named = GC_KINDS.get(kind);
  if (named && ms > (longestGc?.ms ?? 0)) longestGc = { ms, kind: named };
}

/**
 * One stat of "/" a second, timed, so the line says how long any file read waited for a thread of libuv's pool (UV_THREADPOOL_SIZE in
 * deploy/linux/sieun-pi-chat.service). From 03:42:20Z to 03:47:50Z on 10-26 us-metal02's chat answered api/accounts and a chat's duties in
 * 2.3 to 10.7 s and its projections took up to 36.6 s against 134 ms of their own code, while its event loop stalled at most 273 ms and its
 * kernel reads went unread, which a full thread pool would explain, and no reading said whether it was full.
 */
const POOL_PROBE_MS = 1000;
let longestPool = 0;
const probesOut = new Set<number>();
function probePool(): void {
  const started = performance.now();
  probesOut.add(started);
  void stat("/").catch(() => {}).finally(() => {
    probesOut.delete(started);
    longestPool = Math.max(longestPool, performance.now() - started);
  });
}
/** The window's longest pool wait, with each probe still out counted up to `now`. */
export function poolWait(now = performance.now()): number {
  let longest = longestPool;
  for (const started of probesOut) longest = Math.max(longest, now - started);
  return longest;
}

/**
 * The main thread's ns on a CPU and ns runnable waiting for one since it started, from Linux schedstat, and its major page faults since it
 * started, from its stat; null where /proc has no schedstat.
 */
export interface ThreadSched { run: number; wait: number; faults?: number; kernel?: number }
/** The major fault count of a /proc stat line: the 10th field after the command's closing parenthesis. */
export const majorFaults = (stat: string): number | undefined => {
  const value = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[9]);
  return Number.isFinite(value) ? value : undefined;
};
/** The system time of a /proc stat line in ns: the 13th field after the command's closing parenthesis, in ticks of 10 ms. */
export const kernelNs = (stat: string): number | undefined => {
  const value = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[12]);
  return Number.isFinite(value) ? value * 1e7 : undefined;
};
const readSched = (): ThreadSched | null => {
  try {
    const [run, wait] = readFileSync("/proc/thread-self/schedstat", "utf8").split(" ").map(Number);
    if (!Number.isFinite(run) || !Number.isFinite(wait)) return null;
    const stat = readFileSync("/proc/thread-self/stat", "utf8");
    const faults = majorFaults(stat);
    const kernel = kernelNs(stat);
    return { run: run!, wait: wait!, ...faults === undefined ? {} : { faults }, ...kernel === undefined ? {} : { kernel } };
  } catch { return null; }
};

/**
 * A tick of the main thread every 50 ms, which reads its schedstat, so the longest gap between two ticks says what held the loop: run time is
 * the chat's own code or GC, wait time the run queue, and the rest a block in the kernel such as a swap-in. At 04:23:48Z on 12-02 the loop
 * stalled 1,182 ms on us-metal02 and the CPU profile held 1.09 s with no sample, which fits both run-queue wait and a block, and nothing said which.
 */
const CPU_PROBE_MS = 50;
let lastTick: { at: number; sched: ThreadSched } | null = null;
let longestGap: { ms: number; runMs: number; waitMs: number; faults?: number; kernelMs?: number; ran: string[] } | null = null;

/**
 * The last main-thread runs that named themselves, so the longest gap says which of them it held. At 06:55Z on 12-02 the loop stalled 2.4 s,
 * 2.3 s of it on a CPU, and only a service.log line 6 s before it ("hosts: copy mac: full list answered") hinted that the Mac's full list ran.
 */
const recentWork: { name: string; at: number }[] = [];
const RECENT_WORK = 32;
/** Marks the start of a main-thread run that may be long, such as a copy's full list or the catalog's index; `at` is for a test. */
export function noteWork(name: string, at = performance.now()): void {
  recentWork.push({ name, at });
  if (recentWork.length > RECENT_WORK) recentWork.shift();
}

/** Starts the probe's count of gaps at `at` ms with no gap recorded; exported so a test can feed readings. */
export function startCpuWindow(at: number, sched: ThreadSched | null): void { lastTick = sched ? { at, sched } : null; }

/** Takes one tick at `at` ms; exported so a test can feed readings. */
export function noteCpuTick(at: number, sched: ThreadSched | null): void {
  if (!sched) return;
  const last = lastTick;
  lastTick = { at, sched };
  if (!last || at - last.at <= (longestGap?.ms ?? 0)) return;
  const ran = [...new Set(recentWork.filter(work => work.at >= last.at && work.at <= at).map(work => work.name))];
  const faults = sched.faults !== undefined && last.sched.faults !== undefined ? { faults: sched.faults - last.sched.faults } : {};
  const kernel = sched.kernel !== undefined && last.sched.kernel !== undefined ? { kernelMs: (sched.kernel - last.sched.kernel) / 1e6 } : {};
  longestGap = { ms: at - last.at, runMs: (sched.run - last.sched.run) / 1e6, waitMs: (sched.wait - last.sched.wait) / 1e6, ...faults, ...kernel, ran };
}
const probeCpu = (): void => { noteCpuTick(performance.now(), readSched()); };

/** api/hosts waits on each other box's relay over the network, up to 35 s by design (hosts.ts), so its time says nothing about this box. */
const REMOTE_READS = new Set(["api/hosts"]);
let slowest = { ms: 0, route: "" };
let slowestRemote = { ms: 0, route: "" };
let slowestSend = { ms: 0, route: "" };
/** A read in progress: whether it waited on another box, and for how many ms of it when that part is known. */
interface Reading { remote: boolean; waitedMs?: number }
const reading = new AsyncLocalStorage<Reading>();

/**
 * Marks the request in progress as one that waited on another box, so its time goes to `remoteMs` and not to this box's `readMs`. The relay
 * calls (hosts.ts), a copy brought up to date (host-catalogs.ts), a remote daemon attach (chat-threads.ts), each otel query (usage/otel.ts) and each usage store read (usage/store.ts)
 * call it. On 10-22 d7 counted 15:01, 15:16 and 15:27Z as us-metal02 CPU minutes from a Mac chat's older page that waited 1.6 to 2.4 s on
 * the Mac relay, and 16:29 and 16:30Z from a Prompt view that read a 5 MB capture through it (1.2 to 16.6 s in three reads on 10-22 with the box at its usual load). On 10-23
 * the slowest read of 130 watch minutes was an api/usage read waiting on LGTM's Prometheus at obs.virev.ai, 12 to 30 s in 117 of them, with
 * the loop under 1 s, and d7 counted all ten us-metal02 minutes from 08:09 to 08:18Z dirty from it.
 *
 * `waitedMs`, when the caller knows it, is the part of the read spent on the other box; the rest still counts to this box's `readMs`. A merged
 * api/search runs this box's query beside its peers' and waits only for what is left of theirs (pi-history PEER_WAIT_HEADER), so a slow
 * query here stays a slow read here.
 */
export function waitedOnHost(waitedMs?: number): void {
  const read = reading.getStore();
  if (!read) return;
  read.remote = true;
  if (waitedMs !== undefined) read.waitedMs = (read.waitedMs ?? 0) + waitedMs;
}
let loop: IntervalHistogram | null = null;

/**
 * The route of a request path under `base`, its query dropped and a content hash such as app.3f9c1a.js cut to app.js. The page itself, `base`
 * with nothing after it, is "shell": its empty route left the latency line without a `read`, and d7 named the 1.68 s shell at 23:57Z on 10-23 "a read".
 */
export const readRoute = (url: string, base: string): string => {
  const path = url.split("?")[0]!;
  return (path.startsWith(base) ? path.slice(base.length) : path).replace(/\.[0-9a-f]{6,}(?=\.\w+$)/, "").slice(0, 80) || "shell";
};

/** Starts the event loop monitor, the GC observer and the pool probe once. */
function watchLoop(): IntervalHistogram {
  if (!loop) {
    loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();
    new PerformanceObserver(list => { for (const entry of list.getEntries()) noteGc(entry.duration, gcKindOf(entry)); })
      .observe({ entryTypes: ["gc"] });
    setInterval(probePool, POOL_PROBE_MS).unref();
    if (readSched()) setInterval(probeCpu, CPU_PROBE_MS).unref();
  }
  return loop;
}

/** Times a GET from now until its response is sent, and starts the event loop monitor on the first one. */
export function timeRead(req: IncomingMessage, res: ServerResponse, base: string): void {
  watchLoop();
  const read: Reading = { remote: false };
  reading.enterWith(read);
  if (req.method !== "GET") return;
  const started = performance.now();
  // The service's part of a read ends when it hands the whole response to `res.end`; the rest, up to `finish`, is the network's.
  let ended: number | undefined;
  const end = res.end;
  res.end = function (this: ServerResponse, ...args: unknown[]) { ended ??= performance.now(); return Reflect.apply(end, this, args) as ServerResponse; } as ServerResponse["end"];
  res.once("finish", () => {
    const route = readRoute(req.url ?? "/", base);
    const finished = performance.now();
    const ms = Math.round((ended ?? finished) - started);
    const sent = Math.round(finished - (ended ?? finished));
    if (sent > slowestSend.ms) slowestSend = { ms: sent, route };
    if (read.remote && ms > slowestRemote.ms) slowestRemote = { ms, route };
    const own = !read.remote ? ms : read.waitedMs !== undefined ? Math.max(0, ms - Math.round(read.waitedMs)) : 0;
    if (!REMOTE_READS.has(route) && own > slowest.ms) slowest = { ms: own, route };
  });
}

/** A window another process of this service timed (`foldLatency`), whose loop stall the histogram here cannot hold. */
let foldedLoopMs = 0;

/** The latency of the window so far, which stays open; undefined before the server timed its first request. */
export function peekLatency(): ChatLatency | undefined {
  if (!loop) return undefined;
  return { readMs: slowest.ms, ...slowest.route ? { read: slowest.route } : {},
    ...slowestRemote.ms ? { remoteMs: slowestRemote.ms, remote: slowestRemote.route } : {},
    ...slowestSend.ms ? { sendMs: slowestSend.ms, send: slowestSend.route } : {}, loopMs: Math.max(Math.round(loop.max / 1e6), foldedLoopMs),
    ...longestGc ? { gcMs: Math.round(longestGc.ms), gc: longestGc.kind } : {}, poolMs: Math.round(poolWait()),
    ...longestGap ? { gapMs: Math.round(longestGap.ms), gapRunMs: Math.round(longestGap.runMs), gapWaitMs: Math.round(longestGap.waitMs),
      ...longestGap.faults !== undefined ? { gapFaults: longestGap.faults } : {},
      ...longestGap.kernelMs !== undefined ? { gapKernelMs: Math.round(longestGap.kernelMs) } : {}, ...longestGap.ran.length ? { gapRan: longestGap.ran } : {} } : {} };
}

/** The latency since the last take, then starts a new window; undefined before the server timed its first request. */
export function takeLatency(): ChatLatency | undefined {
  const taken = peekLatency();
  if (!taken) return undefined;
  slowest = { ms: 0, route: "" };
  longestPool = 0;
  slowestRemote = { ms: 0, route: "" };
  slowestSend = { ms: 0, route: "" };
  longestGc = null;
  longestGap = null;
  // The probe counts the next gap from now. Until 12-06 it kept its last tick, so a gap that began before a take-over's window started over
  // went into that window: the 02:57:31Z line read a 1,071 ms gap, 965 ms of it waiting for a CPU, beside a 116 ms loop stall.
  startCpuWindow(performance.now(), readSched());
  foldedLoopMs = 0;
  loop!.reset();
  return taken;
}

/**
 * Adds the window the process this one took over from timed since its last watch line (src/chat-handoff.ts), so the next line here holds
 * the reads that process answered after it: each slowest stays the slower of the two.
 */
export function foldLatency(other: ChatLatency): void {
  watchLoop();
  if (other.readMs > slowest.ms) slowest = { ms: other.readMs, route: other.read ?? "" };
  if ((other.remoteMs ?? 0) > slowestRemote.ms) slowestRemote = { ms: other.remoteMs!, route: other.remote ?? "" };
  if ((other.sendMs ?? 0) > slowestSend.ms) slowestSend = { ms: other.sendMs!, route: other.send ?? "" };
  foldedLoopMs = Math.max(foldedLoopMs, other.loopMs);
  if (other.gcMs !== undefined && other.gc && other.gcMs > (longestGc?.ms ?? 0)) longestGc = { ms: other.gcMs, kind: other.gc };
  longestPool = Math.max(longestPool, other.poolMs ?? 0);
  if (other.gapMs !== undefined && other.gapMs > (longestGap?.ms ?? 0)) {
    longestGap = { ms: other.gapMs, runMs: other.gapRunMs ?? 0, waitMs: other.gapWaitMs ?? 0, ...other.gapFaults === undefined ? {} : { faults: other.gapFaults },
      ...other.gapKernelMs === undefined ? {} : { kernelMs: other.gapKernelMs }, ran: other.gapRan ?? [] };
  }
}
