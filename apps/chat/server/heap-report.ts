/**
 * What the chat server says about its own memory, since nothing may attach to the live process (c106): a memory line a minute, the
 * memory beside a long GC pause on a request line (request-log.ts `LoopStalls`), and the live bytes of its heap by the code that
 * allocated them (GET /api/debug/heap).
 *
 * On 11-29 the live server read 1.2 GB RSS at 55 min up and paused 402 and 667 ms in GC in two sweeps, while a scratch server on a
 * copy of its data held 329 MB of heap after the same GET calls (~/work/p155-sweep/rig-split.md): about 0.8 GB of the live process had
 * no name, and only the process itself can give one.
 */
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import { Session } from "node:inspector";
import { findSourceMap, type SourceMapping } from "node:module";
import { join } from "node:path";
import { constants } from "node:perf_hooks";
import { getHeapSpaceStatistics, setFlagsFromString } from "node:v8";

const MB = 1024 * 1024;
const mb = (bytes: number): number => Math.round(bytes / MB);

/** The process's memory in MB: its RSS, V8's heap with its old, new and large object spaces, and what V8 counts outside the heap. */
export interface MemoryNow { rss: number; heap: number; heapTotal: number; old: number; young: number; large: number; ext: number; buffers: number }

export function memoryNow(): MemoryNow {
  const memory = process.memoryUsage();
  const spaces = new Map(getHeapSpaceStatistics().map(space => [space.space_name, space.space_used_size]));
  return {
    rss: mb(memory.rss), heap: mb(memory.heapUsed), heapTotal: mb(memory.heapTotal), old: mb(spaces.get("old_space") ?? 0),
    young: mb(spaces.get("new_space") ?? 0), large: mb((spaces.get("large_object_space") ?? 0) + (spaces.get("new_large_object_space") ?? 0)),
    ext: mb(memory.external), buffers: mb(memory.arrayBuffers),
  };
}

/**
 * A GC pause's kind as perf_hooks names it, with its flags when it has any: `forced` is a GC the embedder or a limit asked for at
 * once, and `all` one that collects all available garbage, neither of which marks in steps beside the program.
 */
export function gcKind(kind: number | undefined, flags = 0): string {
  const name = kind === constants.NODE_PERFORMANCE_GC_MAJOR ? "major" : kind === constants.NODE_PERFORMANCE_GC_MINOR ? "minor"
    : kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL ? "incremental" : kind === constants.NODE_PERFORMANCE_GC_WEAKCB ? "weakcb" : "gc";
  const said = [
    [constants.NODE_PERFORMANCE_GC_FLAGS_FORCED, "forced"], [constants.NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE, "all"],
    [constants.NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY, "external"], [constants.NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED, "retained"],
    [constants.NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING, "phantom"], [constants.NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE, "idle"],
  ].flatMap(([bit, word]) => (flags & (bit as number) ? [word as string] : []));
  return said.length ? `${name}(${said.join("+")})` : name;
}

let tracing: NodeJS.Timeout | undefined;
/**
 * Has V8 print a line per GC to the server's log for `seconds`, with each pause's length, its reason and how much of a major GC ran
 * in steps beside the program (`--trace-gc`). perf_hooks gives a pause's length and kind and not why it ran or why it was long.
 */
export function traceGc(seconds: number): void {
  setFlagsFromString("--trace-gc");
  clearTimeout(tracing);
  tracing = setTimeout(() => setFlagsFromString("--no-trace-gc"), seconds * 1000);
  tracing.unref();
  // The memory log writes a line a second for the same time, so what grew before a pause can be read beside V8's lines.
  for (const log of memoryLogs) log.closely(seconds);
}

const memoryLogs = new Set<MemoryLog>();

/** A memory line stays this many days, as a request line does (request-log.ts `KEEP_DAYS`). */
const KEEP_DAYS = 2;
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/**
 * One line a minute of `memoryNow` in `<dir>/memory-<UTC day>.jsonl`, beside the request log, so a GC pause or a slow hour can be read
 * against what the process held then. A line is about 130 bytes, 190 KB a day.
 */
export class MemoryLog {
  private day = "";
  private readonly started = Date.now();
  private readonly timer: NodeJS.Timeout;
  private close: NodeJS.Timeout | undefined;

  constructor(private readonly dir: string, private readonly log: (line: string) => void = () => {}, everyMs = 60_000) {
    this.timer = setInterval(() => void this.write(), everyMs);
    this.timer.unref();
    memoryLogs.add(this);
  }

  /** Writes a line every `everyMs` for `seconds`, for a GC trace (`traceGc`). */
  closely(seconds: number, everyMs = 1000): void {
    clearInterval(this.close);
    const until = Date.now() + seconds * 1000;
    this.close = setInterval(() => {
      if (Date.now() >= until) clearInterval(this.close);
      else void this.write();
    }, everyMs);
    this.close.unref();
  }

  async write(at = Date.now()): Promise<void> {
    const line = `${JSON.stringify({ at, up: Math.round((at - this.started) / 60_000), ...memoryNow() })}\n`;
    try {
      const day = dayOf(at);
      if (day !== this.day) {
        this.day = day;
        await mkdir(this.dir, { recursive: true });
        const oldest = dayOf(at - KEEP_DAYS * 86_400_000);
        for (const name of await readdir(this.dir)) {
          if (/^memory-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(7, 17) < oldest) await rm(join(this.dir, name), { force: true });
        }
      }
      await appendFile(join(this.dir, `memory-${day}.jsonl`), line);
    } catch (error) {
      this.log(`memory log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.close);
    memoryLogs.delete(this);
  }
}

/**
 * V8's default sampling interval: one sample per 512 KB allocated on average. Its CPU cost did not show on 11-29: a loop that
 * allocated 3 GB took 72.9, 73.0 and 75.5 s of CPU without the sampler and 71.5, 72.4 and 70.3 s with it, and in a scratch server on
 * a copy of the live data six replays of a sweep's 559 GET paths took 11.4, 11.4 and 13.4 s without and 13.4, 13.4 and 11.0 s with
 * (~/work/p155-sweep/fix/heap-cost.log, heap-sampler-cost.mjs).
 */
export const HEAP_SAMPLE_BYTES = 512 * 1024;

type HeapNode = { callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; selfSize: number; children?: HeapNode[] };
/** Live sampled bytes by frame, in MB with one decimal, largest first. */
export interface HeapHolders {
  /** The sampling interval in bytes and how long the sampler has run, in minutes. */
  sampleBytes: number; minutes: number;
  /**
   * The live bytes the samples stand for, which is near the heap's used size once the sampler ran from the start, in MB with one decimal
   * as each row has, so no row reads more than the total: rounded to whole MB it read 25 against a row of 25.4 (heap-report.test.ts).
   */
  sampledMb: number;
  /** By the function that allocated them. */
  byFrame: { frame: string; mb: number }[];
  /** By the nearest frame of this repo's code above the allocation, which names the holder when the allocator is JSON.parse or a Map. */
  byOurs: { frame: string; mb: number }[];
  /** By the file of that frame. */
  byFile: { file: string; mb: number }[];
}

const isMapping = (entry: SourceMapping | object): entry is SourceMapping => "originalSource" in entry && "originalLine" in entry;
const ownCode = (url: string): boolean => url.startsWith("file:") && !url.includes("/node_modules/");
/** A path cut after the repo's top folders, so a release folder's prefix drops. */
function place(url: string): string {
  const path = url.replace(/^file:\/\//, "");
  const cut = Math.max(...["/apps/", "/packages/", "/legacy/", "/node_modules/"].map(dir => { const at = path.lastIndexOf(dir); return at < 0 ? -1 : at + 1; }));
  return cut > 0 ? path.slice(cut) : path;
}

/**
 * V8's sampling heap profiler on this process, through an in-process inspector session as the stall profiler's (pi-host
 * stall-profile.ts): no port and no outside debugger. It keeps a sample only while the object it stands for is alive, so `top` answers
 * what holds the heap now, by the code that allocated it. Objects made before it started are not in it, so main.ts starts it first.
 * V8 runs a major GC before it answers a profile ("sampling profiler" in `--trace-gc`), to drop the samples of dead objects: a read of
 * GET /api/debug/heap paused the live server 166 ms on 11-29, so nothing reads it on a timer.
 */
export class HeapSampler {
  private readonly session = new Session();
  private started = Date.now();
  private stopped = false;

  /** The session's calls go out as they are posted, so the sampler runs when the constructor returns. */
  constructor(readonly sampleBytes = HEAP_SAMPLE_BYTES) {
    this.session.connect();
    this.session.post("HeapProfiler.enable");
    this.session.post("HeapProfiler.startSampling", { samplingInterval: sampleBytes });
  }

  private post<T>(method: string, params?: object): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const done = (error: Error | null, result?: object) => (error ? reject(error) : resolve(result as T));
      if (params) this.session.post(method, params, done);
      else this.session.post(method, done);
    });
  }

  /** The live bytes of the heap by frame: what holds it now. */
  async top(count = 30): Promise<HeapHolders> {
    if (this.window) await this.window.catch(() => undefined);
    const { profile } = await this.post<{ profile: { head: HeapNode } }>("HeapProfiler.getSamplingProfile");
    return this.holders(profile.head, count, Math.round((Date.now() - this.started) / 60_000));
  }

  private window: Promise<unknown> | undefined;

  /**
   * The bytes allocated in the next `seconds`, by frame, whether they are still alive or not: what fills the heap between two GCs. V8
   * runs one sampler, so this ends the live view's samples and starts them again after the window; `top` then counts only what was
   * allocated since. On 11-29 the live server held 230 to 250 MB of old space after each major GC and filled it to 500 to 700 MB within
   * a minute or two, and the two pauses over 100 ms (495 and 192 ms) came at such peaks (requests/memory-2026-11-29.jsonl).
   */
  async allocated(seconds: number, count = 30, promoted = false): Promise<HeapHolders & { seconds: number; promoted?: true }> {
    if (this.window) throw new Error("An allocation window already runs.");
    const run = (async () => {
      await this.post("HeapProfiler.stopSampling");
      // `promoted` leaves out what a minor GC collected: what is left lived through a minor GC, so it filled the old space, and a major GC
      // collects it or it is still alive. On live :5184 on 12-04 the old space took 150 to 210 MB of such objects a minute, and the plain
      // window could not tell them from the 2,357 MB in 120 s that died young.
      await this.post("HeapProfiler.startSampling", { samplingInterval: this.sampleBytes, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: !promoted });
      try {
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
        const { profile } = await this.post<{ profile: { head: HeapNode } }>("HeapProfiler.getSamplingProfile");
        return { ...this.holders(profile.head, count, 0), seconds, ...(promoted ? { promoted: true as const } : {}) };
      } finally {
        await this.post("HeapProfiler.stopSampling").catch(() => undefined);
        await this.post("HeapProfiler.startSampling", { samplingInterval: this.sampleBytes }).catch(() => undefined);
        this.started = Date.now();
      }
    })();
    this.window = run.finally(() => { this.window = undefined; });
    return run;
  }

  private holders(head: HeapNode, count: number, minutes: number): HeapHolders {
    // tsx compiles each .ts file to one long line, so a frame's line comes from the file's source map (as stall-profile.ts `frameOf`).
    const names = new Map<HeapNode, string>();
    const nameOf = (node: HeapNode): string => {
      let name = names.get(node);
      if (name === undefined) {
        const { functionName, url, lineNumber, columnNumber } = node.callFrame;
        const fn = functionName || "(anonymous)";
        const entry = url.startsWith("file:") ? findSourceMap(url)?.findEntry(lineNumber, columnNumber) : undefined;
        name = !url ? fn : entry && isMapping(entry) ? `${fn} ${place(entry.originalSource)}:${entry.originalLine + 1}` : `${fn} ${place(url)}:${lineNumber + 1}`;
        names.set(node, name);
      }
      return name;
    };
    const byFrame = new Map<string, number>(), byOurs = new Map<string, number>(), byFile = new Map<string, number>();
    let total = 0;
    const add = (map: Map<string, number>, key: string, bytes: number) => map.set(key, (map.get(key) ?? 0) + bytes);
    const walk = (node: HeapNode, ours: HeapNode | undefined): void => {
      const mine = ownCode(node.callFrame.url) ? node : ours;
      if (node.selfSize) {
        total += node.selfSize;
        add(byFrame, nameOf(node), node.selfSize);
        add(byOurs, mine ? nameOf(mine) : "(no frame of ours)", node.selfSize);
        add(byFile, mine ? nameOf(mine).replace(/^.* /, "").replace(/:\d+$/, "") : "(no frame of ours)", node.selfSize);
      }
      for (const child of node.children ?? []) walk(child, mine);
    };
    walk(head, undefined);
    const top = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, count).map(([key, bytes]) => [key, Math.round(bytes / MB * 10) / 10] as const);
    return {
      sampleBytes: this.sampleBytes, minutes, sampledMb: Math.round(total / MB * 10) / 10,
      byFrame: top(byFrame).map(([frame, size]) => ({ frame, mb: size })), byOurs: top(byOurs).map(([frame, size]) => ({ frame, mb: size })),
      byFile: top(byFile).map(([file, size]) => ({ file, mb: size })),
    };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.session.post("HeapProfiler.stopSampling", () => this.session.disconnect());
  }
}
