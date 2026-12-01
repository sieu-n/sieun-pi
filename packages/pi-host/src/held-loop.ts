/**
 * The JavaScript stack of a held event loop, written by a worker thread. `loop-stall.ts` and `stall-profile.ts` write their line when the
 * loop comes back, so a loop that never comes back leaves nothing: on 12-01 from 11:50:41Z pi-host pid 1059181 held its loop 13 min, grew to
 * 106.5 GB RSS and 33.1 GB swap, and earlyoom killed it at 12:03:46Z with no line naming the code that ran (~/work/p494-pihost-froze).
 *
 * The main thread stores the clock in a shared buffer every BEAT_MS. A worker reads it every CHECK_MS. Once the beat is HELD_MS old, the
 * worker pauses the main thread through an in-process inspector session (`connectToMainThread`: no port, no outside debugger), writes the
 * paused stack to stderr, which pi-host.service appends to host.log, and resumes it. It writes again every EVERY_MS while the loop stays
 * held. A signal cannot do this: `node --report-on-signal` wrote no report for a process spinning in a `for (;;)` within 3 s, because a held
 * loop never runs the handler. The worker writes with `writeSync` on fd 2, since its `process.stderr` goes through the held main thread.
 */
import { readFileSync, writeSync } from "node:fs";
import { type Debugger, Session } from "node:inspector";
import { isMainThread, Worker, workerData } from "node:worker_threads";

const WORKER_MARK = "pi-host held loop";
/** How often the main thread stores its beat. */
const BEAT_MS = 1_000;
/** How often the worker reads the beat. */
const CHECK_MS = 5_000;
/**
 * The beat age that counts as a held loop. The longest stall `loop-stalls.json` holds for 11-29 to 12-01 is 11,230 ms (11-29, `cpu exec`),
 * and the longest on 11-30 and 12-01 are 4,818 and 3,330 ms; a loop that came back after those wrote its own stall line. 30 s is well
 * above all of them.
 */
export const HELD_MS = 30_000;
/** How often a stack is written while the loop stays held: a 13-minute hold, as on 12-01, writes about 26. */
export const EVERY_MS = 30_000;
/** How many frames a stack line names. */
const FRAMES = 30;
/** How long the worker waits for the pause; a main thread inside one native call, such as a blocking read, pauses only when it returns. */
const PAUSE_WAIT_MS = 10_000;

interface Data { mark: string; beat: SharedArrayBuffer; heldMs: number; everyMs: number; checkMs: number }

export interface HeldLoopOptions { heldMs?: number; everyMs?: number; checkMs?: number }

/** Starts the beat and the worker once per process; the worker never keeps the process alive. Answers a stop for tests. */
export function watchHeldLoop(options: HeldLoopOptions = {}): () => void {
  const beat = new SharedArrayBuffer(8);
  const view = new Float64Array(beat);
  view[0] = Date.now();
  const timer = setInterval(() => { view[0] = Date.now(); }, BEAT_MS);
  timer.unref();
  const data: Data = { mark: WORKER_MARK, beat, heldMs: options.heldMs ?? HELD_MS, everyMs: options.everyMs ?? EVERY_MS, checkMs: options.checkMs ?? CHECK_MS };
  const worker = new Worker(new URL(import.meta.url), { workerData: data });
  worker.unref();
  worker.on("error", error => line(`held-loop watch stopped: ${error instanceof Error ? error.message : String(error)}`));
  return () => {
    clearInterval(timer);
    void worker.terminate();
  };
}

function line(text: string): void {
  try {
    writeSync(2, `${new Date().toISOString()} pi-host ${text}\n`);
  } catch {
    // stderr gone: nothing to write to.
  }
}

/** The process's VmRSS and VmSwap, and the main thread's state and kernel wait channel, from /proc. */
function procNumbers(): string {
  const read = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
  const status = read("/proc/self/status");
  const kb = (key: string): string => {
    const found = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(status)?.[1];
    return found === undefined ? "?" : `${Math.round(Number(found) / 1024)} MB`;
  };
  const stat = read(`/proc/self/task/${process.pid}/stat`);
  const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] || "?";
  const wchan = read(`/proc/self/task/${process.pid}/wchan`).trim() || "?";
  return `rss ${kb("VmRSS")}, swap ${kb("VmSwap")}, main thread state ${state}, wchan ${wchan}`;
}


const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * The source line of a generated position, from a script's inline source map. tsx compiles each .ts file to one or two lines, so the
 * inspector's own line number is 1 for every frame of pi-host's code; the map gives the line of the .ts file. Undefined when it has none.
 */
export function sourceLine(mapUrl: string | undefined, line: number, column: number): number | undefined {
  const data = mapUrl?.startsWith("data:application/json;base64,") ? mapUrl.slice(mapUrl.indexOf(",") + 1) : undefined;
  if (!data) return undefined;
  let mappings: string;
  try {
    mappings = (JSON.parse(Buffer.from(data, "base64").toString("utf8")) as { mappings?: unknown }).mappings as string;
  } catch {
    return undefined;
  }
  if (typeof mappings !== "string") return undefined;
  const fields = [0, 0, 0, 0, 0];
  let found: number | undefined;
  const lines = mappings.split(";");
  for (let at = 0; at < lines.length && at <= line; at++) {
    fields[0] = 0;
    for (const segment of lines[at]!.split(",")) {
      if (!segment) continue;
      let field = 0, value = 0, shift = 0;
      for (const ch of segment) {
        const digit = B64.indexOf(ch);
        value += (digit & 31) << shift;
        if (digit & 32) { shift += 5; continue; }
        fields[field] = fields[field]! + (value & 1 ? -(value >>> 1) : value >>> 1);
        field++; value = 0; shift = 0;
      }
      if (at === line && fields[0]! <= column && field >= 4) found = fields[2]! + 1;
    }
  }
  return found;
}

/** The worker: reads the beat and writes the main thread's stack while the loop is held. */
async function watch(data: Data): Promise<void> {
  const view = new Float64Array(data.beat);
  let lastWrite = 0;
  let busy = false;
  const check = async (): Promise<void> => {
    const age = Date.now() - view[0]!;
    if (age < data.heldMs) { lastWrite = 0; return; }
    if (busy || (lastWrite && Date.now() - lastWrite < data.everyMs)) return;
    busy = true;
    lastWrite = Date.now();
    const since = new Date(view[0]!).toISOString().slice(11, 23);
    // A session per stack: connected for good, it made the process print "Waiting for the debugger to disconnect..." at its exit.
    const session = new Session();
    session.connectToMainThread();
    const post = <T>(method: string, params: object = {}): Promise<T> =>
      new Promise((resolve, reject) => session.post(method, params, (error, result) => (error ? reject(error) : resolve(result as T))));
    const scripts = new Map<string, { url: string; map?: string }>();
    session.on("Debugger.scriptParsed", message => {
      const { scriptId, url, sourceMapURL } = message.params;
      scripts.set(scriptId, { url, ...(typeof sourceMapURL === "string" && sourceMapURL.startsWith("data:") ? { map: sourceMapURL } : {}) });
    });
    try {
      // Debugger.enable runs on the main thread too, so a main thread inside one native call would hold it with no line written.
      let late: NodeJS.Timeout | undefined;
      await Promise.race([
        post("Debugger.enable"),
        new Promise((_resolve, reject) => { late = setTimeout(() => reject(new Error(`the main thread took no debugger call within ${PAUSE_WAIT_MS / 1000} s, so it sits in one native call`)), PAUSE_WAIT_MS); }),
      ]).finally(() => clearTimeout(late));
      const paused = new Promise<Debugger.CallFrame[] | undefined>(resolve => {
        const timer = setTimeout(() => resolve(undefined), PAUSE_WAIT_MS);
        session.once("Debugger.paused", message => { clearTimeout(timer); resolve(message.params.callFrames); });
      });
      await post("Debugger.pause");
      const frames = await paused;
      const stack = frames?.slice(0, FRAMES).map(frame => {
        const script = scripts.get(frame.location.scriptId);
        const url = frame.url || script?.url || "";
        const at = sourceLine(script?.map, frame.location.lineNumber, frame.location.columnNumber ?? 0) ?? frame.location.lineNumber + 1;
        return `${frame.functionName || "(anonymous)"} ${url.replace(/^file:\/\//, "").replace(/^.*\/packages\//, "")}:${at}`;
      });
      if (frames) await post("Debugger.resume");
      line(`loop held ${Math.round(age / 1000)} s since ${since}Z | ${procNumbers()} | ${stack ? `its stack: ${stack.join(" < ")}` : `no pause within ${PAUSE_WAIT_MS / 1000} s, so the main thread sits in one native call`}`);
    } catch (error) {
      line(`loop held ${Math.round(age / 1000)} s since ${since}Z | ${procNumbers()} | stack read failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // Disconnecting ends the debugger on the main thread and drops a pause still pending, so the main thread runs on.
      session.disconnect();
      busy = false;
    }
  };
  setInterval(() => void check(), data.checkMs);
}

function isData(value: unknown): value is Data {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.mark === WORKER_MARK && v.beat instanceof SharedArrayBuffer && ["heldMs", "everyMs", "checkMs"].every(key => typeof v[key] === "number");
}

if (!isMainThread && isData(workerData)) void watch(workerData);
