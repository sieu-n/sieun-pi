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
import { getHeapSpaceStatistics } from "node:v8";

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

/** A GC pause's kind as perf_hooks names it. */
export function gcKind(kind: number | undefined): string {
  return kind === constants.NODE_PERFORMANCE_GC_MAJOR ? "major" : kind === constants.NODE_PERFORMANCE_GC_MINOR ? "minor"
    : kind === constants.NODE_PERFORMANCE_GC_INCREMENTAL ? "incremental" : kind === constants.NODE_PERFORMANCE_GC_WEAKCB ? "weakcb" : "gc";
}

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

  constructor(private readonly dir: string, private readonly log: (line: string) => void = () => {}, everyMs = 60_000) {
    this.timer = setInterval(() => void this.write(), everyMs);
    this.timer.unref();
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
  /** The live bytes the samples stand for, which is near the heap's used size once the sampler ran from the start. */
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
 */
export class HeapSampler {
  private readonly session = new Session();
  private readonly started = Date.now();
  private stopped = false;

  /** The session's calls go out as they are posted, so the sampler runs when the constructor returns. */
  constructor(readonly sampleBytes = HEAP_SAMPLE_BYTES) {
    this.session.connect();
    this.session.post("HeapProfiler.enable");
    this.session.post("HeapProfiler.startSampling", { samplingInterval: sampleBytes });
  }

  async top(count = 30): Promise<HeapHolders> {
    const { profile } = await new Promise<{ profile: { head: HeapNode } }>((resolve, reject) => {
      this.session.post("HeapProfiler.getSamplingProfile", (error, result) => (error ? reject(error) : resolve(result as unknown as { profile: { head: HeapNode } })));
    });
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
    walk(profile.head, undefined);
    const top = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, count).map(([key, bytes]) => [key, Math.round(bytes / MB * 10) / 10] as const);
    return {
      sampleBytes: this.sampleBytes, minutes: Math.round((Date.now() - this.started) / 60_000), sampledMb: Math.round(total / MB),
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
