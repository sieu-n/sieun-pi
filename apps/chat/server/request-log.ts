/**
 * How long each /api request took, one JSON line per request in `<data dir>/requests/<UTC day>.jsonl`, for the daily speed duty
 * (scripts/duties/api-speed.ts). The server writes its own handler time (`src: "server"`), and the web client posts the time it waited for
 * each call (`src: "client"`, POST /api/timings), which also holds the wait while another request blocks the server's one event loop. On 11-03
 * a 3.9 s search made a concurrent replies call take 2.17 s where the handler took 0.01 s, so only the client line shows what the owner feels.
 * The log keeps today's file and the 2 UTC days before it, 48 to 72 h of lines, for the duty's 24 h window and its 72 h lookback on a quiet
 * day (`LOOKBACK_MS` in api-speed.ts). An older file is deleted when the day changes.
 */
import { appendFile, mkdir, readdir, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { PerformanceObserver } from "node:perf_hooks";
import { gcKind, memoryNow } from "./heap-report.ts";
import type { StallProfiler } from "../../../packages/pi-host/src/stall-profile.ts";

export type TimingSource = "server" | "client";

/**
 * Where a request came from: `tailnet` for a browser that came through tailscale serve, which sets Tailscale-User-Login and drops a
 * client's own, so the owner's devices; `local` for a browser on the box itself, such as a job's box Chrome walk.
 */
export type ClientVia = "tailnet" | "local";

/**
 * How long the box's kept own addresses stand before the next call reads the network interfaces again. tailscale0 can come up after the
 * server starts, and a box Chrome on the tailnet URL must count as local within a minute of it (p278). Until 12-02 every tailnet request
 * read them: one read took p50 7.4 ms at the box's 47 interfaces (one per docker container), and 136 request-log lines of 12-02 named
 * `getInterfaceAddresses` as their stall. Once a minute costs 7.4 ms in 60 s.
 */
export const OWN_ADDRESS_AGE_MS = 60_000;

/** Whether an address is one of this box's own: a Set lookup, with the interfaces read again once the kept Set is `ageMs` old. */
export const ownAddresses = (read = networkInterfaces, now = Date.now, ageMs = OWN_ADDRESS_AGE_MS): ((address: string) => boolean) => {
  let kept = new Set<string>();
  let readAt = -Infinity;
  return address => {
    if (now() - readAt >= ageMs) {
      kept = new Set(Object.values(read()).flatMap(list => list?.map(one => one.address) ?? []));
      readAt = now();
    }
    return kept.has(address);
  };
};

const ownAddress = ownAddresses();

/**
 * Tailscale serve puts the owner's login on a call from any of his nodes, this box too, and the caller's address in X-Forwarded-For. On
 * 11-24 a job's box Chrome opened the tailnet URL at #/c/ch_general, a fixture room, and its three failed opens counted as his (p278).
 */
export const viaOf = (req: IncomingMessage, isOwn = ownAddress): ClientVia => {
  if (!req.headers["tailscale-user-login"]) return "local";
  const from = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim();
  return from && isOwn(from) ? "local" : "tailnet";
};

/**
 * One request: when it ended, who measured it, its method, route pattern (`/api/c/:id/items`), path, status and duration. A client line
 * also has `net`, the browser's network time for the call when it had one, so `ms - net` is the time the page's own main thread held it.
 * `via` is where the request came from, on a server line since 11-05 and on a client line where the page ran.
 */
export interface RequestTiming {
  at: number; src: TimingSource; m: string; r: string; p: string; s: number; ms: number; net?: number; via?: ClientVia;
  /** On a server line, the first word of a caller's User-Agent when it is no browser, such as `node` (http.ts `uaOf`). */
  ua?: string;
  /** On a client upload line, the ms the page spent encoding the image before the call (web shrink.ts); `ms` leaves it out. */
  enc?: number;
  /** On a client line of an image send, the ms from the owner's Enter until the server stored the message; `ms` is Enter to its bubble. */
  stored?: number;
  /** A server line's split of `ms`: the wait for the request body, the handler's own time after it, and the longest event-loop stall in it. */
  body?: number; run?: number; stall?: number;
  /** On a server line with a stall, the parts of it `LoopStalls.worst` names. */
  stallCpu?: number; stallGc?: number; stallBy?: string;
  /** On a server line, the ms the loop had stood still when the handler began (`LoopStalls.before`): the call may have waited that long before `ms` began. */
  late?: number;
  /** On a server line whose `late` is LATE_BY_MS or more, the parts of that stall as `stallCpu`, `stallGc` and `stallBy` give them (`LoopStalls.behind`). */
  lateCpu?: number; lateGc?: number; lateBy?: string;
  /**
   * On a server line whose `lateGc` or `stallGc` is GC_NOTE_MS or more: the GC pauses in that stall by kind with their ms, such as
   * "major 402, minor 9", and the process's heap used, old space and external memory in MB when the stall ended (heap-report.ts).
   */
  gcKind?: string; heap?: number; old?: number; ext?: number;
  /** On a server line of GET /api/search, where its handler time went by part, with its pending count and filter size (search-engine.ts `SearchSplit`). */
  split?: Record<string, number>;
  /**
   * Why the request failed: the server's error for a refused or failed request, and on a client line the error the page got, with `s` 0 when
   * the call never reached the server, such as during a release restart.
   */
  err?: string;
  /** On a client line, the page gave up on the send and showed it as Not delivered; `ms` is 0, since it times no call. */
  shown?: true;
  /** On a client line, the page's name and the line's number (web client.ts `recordTiming`), which `firstTake` and the speed check read to count a line once. */
  id?: string;
  /**
   * On a client line, the screen did not wait on the call (web client.ts `Wait`): `ahead` is a read ahead of any view, such as a room's
   * page before the owner opens it, and `shown` is a refresh behind a page the screen already showed, whose answer changed nothing on it.
   */
  bg?: "ahead" | "shown";
  /**
   * The names of the call's query parameters, such as `around`, without their values, since a search's `q` holds his words (`queryOf`).
   * `p` drops the query, so before 11-28 the pages around 10 Cmd K hits in one room read as 10 reads of `/api/c/ch_e6bd8de7/items`.
   */
  q?: string;
  /**
   * On a client line of a failed call, what the page was doing when it failed (web client.ts `pageState`): `visible` when the owner could see
   * it, `hidden` for a hidden tab, and `leaving` once the page began to reload or unload, whose own reload aborts its calls. A line without
   * it is from before 11-22, when 49 of 50 failed calls after a restart were the hidden old page's calls aborted by its own reload.
   */
  page?: "visible" | "hidden" | "leaving";
  /**
   * On a client line, the ms of `ms` the page was hidden (web client.ts `hiddenWithin`), which the owner never waited for: a page reloads
   * for a newer build while it is hidden or out of focus (web reload.ts), and its first reads wait in the hidden page's throttled timers.
   */
  hid?: number;
  /**
   * On a client line of GET /api/search, the ms from the owner's key that made the request to the first paint of Cmd K message rows for
   * those words, the page's held rows or the server's answer, whichever came first (web client.ts). The speed duty's search light reads it.
   */
  firstRows?: number;
  /** On a client line of a Cmd K search, how many of the page's own rows its key showed before the answer (web SearchDialog.svelte). */
  held?: number;
}

/**
 * The server's event-loop stalls, so a slow request line tells a blocked or starved process from a slow handler: a stall as long as the
 * request means nothing in the process ran. A timer every 20 ms keeps the stalls over 50 ms from the last minute. On 11-04 at a box load of
 * 200 to 280, an idle node process on us-metal02 stalled over 50 ms 53 times in 120 s, up to 365 ms, while a send and a /read on :5184 took
 * 2,564 ms and 1,880 ms with no other request ending inside them.
 *
 * Each stall also keeps how much of it the loop thread ran on CPU, how much of it was GC, and with a `StallProfiler` the functions that ran
 * in it. On 11-23 and 11-24 the owner's five slowest searches spent 75 to 126 ms in the Meilisearch call while Meilisearch itself answered
 * every one of 1,048 probe searches in 32 ms or less, and in the 50 search lines with a stall the call took 15 ms at the median once the stall
 * was taken out (~/work/p279-search/p279-meili.md): the time was this process's, held by work no request line named.
 */
export class LoopStalls {
  private readonly stalls: Stall[] = [];
  private readonly gc: { start: number; ms: number; kind: string }[] = [];
  private last = performance.now();
  private cpu = process.threadCpuUsage();
  private readonly gcObserver = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) this.gc.push({ start: entry.startTime, ms: entry.duration, kind: gcKind((entry as unknown as { detail?: { kind?: number; flags?: number } }).detail?.kind, (entry as unknown as { detail?: { flags?: number } }).detail?.flags) });
  });
  private readonly timer = setInterval(() => this.tick(), 20);

  constructor(private readonly profiler?: StallProfiler) {
    this.gcObserver.observe({ entryTypes: ["gc"] });
    this.timer.unref();
  }

  private tick(): void {
    const now = performance.now();
    const cpu = process.threadCpuUsage();
    const from = this.last;
    const ms = now - from - 20;
    if (ms > 50) {
      const slice = this.profiler?.take(from, now, "");
      // The memory as the stall ends: a GC pause in it reaches the observer a turn later, so every stall keeps it (about 0.1 ms).
      const { heap, old, ext } = memoryNow();
      this.stalls.push({ end: now, ms, cpu: (cpu.user + cpu.system - this.cpu.user - this.cpu.system) / 1000, mem: { heap, old, ext }, ...(slice ? { by: slice.text.slice(0, STALL_TEXT) } : {}) });
    }
    this.last = now;
    this.cpu = cpu;
    while (this.stalls.length && this.stalls[0]!.end < now - 60_000) this.stalls.shift();
    while (this.gc.length && this.gc[0]!.start < now - 60_000) this.gc.shift();
  }

  /**
   * The ms the loop had stood still when a handler began at `at` (performance.now()): the stall still open then, else one that ended in the
   * `LATE_MS` before it, else 0. A request that arrives while the loop stands still waits in its socket, and its line's `ms` starts only
   * when the handler runs: on 11-28 the board clock held the loop 1.6 to 3.4 s twice a minute, and 34 sweep calls that waited 1.0 to 3.5 s
   * in it had server lines of 1 to 219 ms with no stall (~/work/p155-sweep/rig-split.md).
   */
  before(at: number): number {
    const open = at - this.last - 20;
    if (open > 50) return open;
    const stall = this.stalls.findLast(each => each.end <= at && each.end > at - LATE_MS);
    return stall ? stall.ms : 0;
  }

  /**
   * The parts of the stall a handler that began at `at` began behind, once the stall timer has recorded it: the CPU ms, the GC ms and what
   * ran. A handler behind a stall is often fast, so its line's own `stall` is empty and nothing named what held the loop: on 11-28 after
   * 99a06e4e7 and a86e5a70a, handlers began 453 and 614 ms late at 23:56:12Z and 23:57:27Z on lines of 0.5 to 14 ms with no stall.
   * A line asks when its response closed; a handler that began and closed in the turn the stall ended asks before the timer ran, and gets none.
   */
  behind(at: number): ({ lateCpu: number; lateGc?: number; lateBy?: string } & GcNote) | undefined {
    const stall = this.stalls.findLast(each => each.end - each.ms - 20 <= at && each.end > at - LATE_MS);
    if (!stall || stall.ms < LATE_BY_MS) return undefined;
    const gc = this.gcIn(stall);
    return { lateCpu: Math.round(stall.cpu), ...(gc ? { lateGc: Math.round(gc) } : {}), ...(stall.by ? { lateBy: stall.by } : {}), ...this.gcNote(stall, gc) };
  }

  private pausesIn(stall: Stall): { ms: number; kind: string }[] {
    const start = stall.end - stall.ms - 20;
    return this.gc.filter(pause => pause.start < stall.end && pause.start + pause.ms > start);
  }

  /** The GC ms inside a stall. */
  private gcIn(stall: Stall): number {
    return this.pausesIn(stall).reduce((sum, pause) => sum + pause.ms, 0);
  }

  /** For a stall with GC_NOTE_MS or more of GC: its pauses by kind, longest first, and the memory the stall ended with. */
  private gcNote(stall: Stall, gc: number): GcNote {
    if (gc < GC_NOTE_MS) return {};
    const kinds = new Map<string, number>();
    for (const pause of this.pausesIn(stall)) kinds.set(pause.kind, (kinds.get(pause.kind) ?? 0) + pause.ms);
    return { gcKind: [...kinds].sort((a, b) => b[1] - a[1]).map(([kind, ms]) => `${kind} ${Math.round(ms)}`).join(", "), ...stall.mem };
  }

  /** The longest stall that ended after `since` (performance.now()), counting one still running now. */
  longest(since: number): number {
    return this.worst(since).stall;
  }

  /**
   * The longest stall that ended after `since`, with the ms of it the loop thread ran on CPU and spent in GC, and what the profiler saw run
   * in it. GC pauses reach the observer a turn after they end, so a request line asks once its response closed.
   */
  worst(since: number): StallPart {
    const now = performance.now();
    const open = Math.min(now - this.last - 20, now - since);
    let worst: Stall | undefined;
    for (const stall of this.stalls) if (stall.end > since && (!worst || Math.min(stall.ms, stall.end - since) > Math.min(worst.ms, worst.end - since))) worst = stall;
    const ms = worst ? Math.min(worst.ms, worst.end - since) : 0;
    if (open > 50 && open >= ms) return { stall: open };
    if (!worst) return { stall: 0 };
    const gc = this.gcIn(worst);
    return { stall: ms, stallCpu: Math.round(worst.cpu), ...(gc ? { stallGc: Math.round(gc) } : {}), ...(worst.by ? { stallBy: worst.by } : {}), ...this.gcNote(worst, gc) };
  }

  stop(): void {
    clearInterval(this.timer);
    this.gcObserver.disconnect();
    this.profiler?.stop();
  }
}

/** A handler that begins this soon after a stall ended began right behind it: the stall timer and the waiting requests run in the same loop turn. */
const LATE_MS = 50;
/** A line names what ran in the stall its handler began behind from this length on, the `late` the speed duty's target leaves no room for (api-speed.ts). */
export const LATE_BY_MS = 100;
/** A line says which kind of GC paused and what the process held from this much GC in its stall on, the pause length the speed duty's target leaves no room for. */
export const GC_NOTE_MS = 100;
/** What a line carries beside a long GC pause (`RequestTiming.gcKind`). */
type GcNote = { gcKind?: string; heap?: number; old?: number; ext?: number };

/** One stall: when it ended, its length and the loop thread's CPU ms in it (performance.now() ms), and the profiler's summary of it. */
interface Stall { end: number; ms: number; cpu: number; by?: string; mem?: { heap: number; old: number; ext: number } }

/** A stall's profile summary is cut to this many characters on a request line: 5 functions and a 12-frame stack fit in about 900. */
const STALL_TEXT = 1_000;

/**
 * A server line's longest stall: its ms, the ms of it the loop thread ran on CPU (much less than `stall` means it waited for a core or on a
 * blocking call) and spent in GC, and the functions with the most self time in it and the stack under the top one (pi-host stall-profile.ts).
 */
export interface StallPart extends GcNote { stall: number; stallCpu?: number; stallGc?: number; stallBy?: string }

/** A client sample as POST /api/timings takes it; the server names its route. */
export interface ClientTiming {
  id?: string; m: string; p: string; s: number; ms: number; net?: number; enc?: number; stored?: number; err?: string; shown?: true; bg?: "ahead" | "shown"; page?: "visible" | "hidden" | "leaving"; hid?: number; q?: string; firstRows?: number; held?: number;
  /** What a refresh behind a kept page changed on the screen, which made it his wait: `+p27,p26:thread+deliveries,-p3` (web stores.svelte.ts `changed`). */
  why?: string;
}

/** A line's `q`: the names of the query parameters of `url`, comma-joined in their first order, or nothing when it has none. */
export function queryOf(url = ""): { q?: string } {
  const at = url.indexOf("?");
  const q = at < 0 ? "" : [...new Set(new URLSearchParams(url.slice(at + 1)).keys())].join(",");
  return q ? { q } : {};
}

/**
 * How long the server remembers a client line id. A page posts a failed batch again 10 s later and keeps trying while the server is away,
 * and a restart takes the port about 20 s after the reload (journal, 11-25 21:21Z); the longest gap seen between a stored batch and its
 * second post is 45 s.
 */
const SEEN_MS = 3_600_000;

/** Today's file and the 2 UTC days before it stay: the duty's whole 24 h window and 48 to 72 h of its 72 h lookback (`LOOKBACK_MS`). */
const KEEP_DAYS = 2;

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

export class RequestLog {
  private day = "";
  private pending = Promise.resolve();
  /** The client line ids taken in the last `SEEN_MS`, with when, oldest first. */
  private readonly seen = new Map<string, number>();

  constructor(readonly dir: string, private readonly log: (line: string) => void = () => {}) {}

  write(timing: RequestTiming): void {
    const round = (ms: number | undefined) => (ms === undefined ? undefined : Math.round(ms * 10) / 10);
    this.append(timing.at, `${JSON.stringify({ ...timing, ms: round(timing.ms), firstRows: round(timing.firstRows), body: round(timing.body), run: round(timing.run), stall: timing.stall ? round(timing.stall) : undefined,
      split: timing.split && Object.fromEntries(Object.entries(timing.split).map(([part, ms]) => [part, round(ms)])) })}\n`);
  }

  /** One minute of the owner's typing and scrolling, in the same file as the request lines. */
  writeInput(input: InputDelay): void {
    this.append(input.at, `${JSON.stringify(input)}\n`);
  }

  private append(at: number, line: string): void {
    const day = dayOf(at);
    this.pending = this.pending.then(async () => {
      if (day !== this.day) {
        this.day = day;
        await mkdir(this.dir, { recursive: true });
        await this.prune(day);
      }
      await appendFile(join(this.dir, `${day}.jsonl`), line);
    }).catch(error => this.log(`request log: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Whether the client line `id` (the page's name and the line's number, client.ts `recordTiming`) is new, which also marks it taken. A page
   * posts a batch again when its fetch fails, and a fetch can fail after the batch was stored: on 11-25 at 21:24Z and 21:35Z the owner's page
   * posted the same 11 and 5 lines a second time 45 s and 13 s after the first (requests/2026-11-25.jsonl).
   */
  firstTake(id: string, at: number): boolean {
    for (const [old, when] of this.seen) {
      if (when > at - SEEN_MS) break;
      this.seen.delete(old);
    }
    if (this.seen.has(id)) return false;
    this.seen.set(id, at);
    return true;
  }

  /** Resolves once every line written so far is on disk. */
  flushed(): Promise<void> {
    return this.pending;
  }

  private async prune(today: string): Promise<void> {
    const oldest = dayOf(Date.parse(today) - KEEP_DAYS * 86_400_000);
    for (const name of await readdir(this.dir)) {
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && name.slice(0, 10) < oldest) await rm(join(this.dir, name), { force: true });
    }
  }
}

/** The client samples of a POST /api/timings body; anything else in it is dropped. */
export function clientTimings(body: unknown): ClientTiming[] {
  const samples = (body as { samples?: unknown } | null)?.samples;
  if (!Array.isArray(samples)) return [];
  return samples.filter((sample): sample is ClientTiming => {
    const { m, p, s, ms } = (sample ?? {}) as Record<string, unknown>;
    return typeof m === "string" && typeof p === "string" && p.startsWith("/api/") && typeof s === "number" && typeof ms === "number" && Number.isFinite(ms) && ms >= 0;
  }).map(({ id, m, p, s, ms, net, enc, stored, err, shown, bg, page, hid, q, why, firstRows, held }) => ({
    ...(typeof id === "string" && id && id.length <= 40 ? { id } : {}), m, p: p.split("?")[0]!, s, ms, ...(typeof net === "number" && Number.isFinite(net) && net >= 0 ? { net } : {}),
    ...(typeof enc === "number" && Number.isFinite(enc) && enc >= 0 ? { enc } : {}),
    ...(typeof stored === "number" && Number.isFinite(stored) && stored >= 0 ? { stored } : {}),
    ...(typeof firstRows === "number" && Number.isFinite(firstRows) && firstRows >= 0 ? { firstRows } : {}),
    ...(Number.isInteger(held) && (held as number) >= 0 ? { held: held as number } : {}),
    ...(typeof err === "string" && err ? { err: err.slice(0, 500) } : {}), ...(shown === true ? { shown } : {}),
    ...(bg === "ahead" || bg === "shown" ? { bg } : {}), ...(typeof q === "string" && /^[\w.,-]{1,200}$/.test(q) ? { q } : {}),
    ...(page === "visible" || page === "hidden" || page === "leaving" ? { page } : {}),
    ...(typeof hid === "number" && Number.isFinite(hid) && hid > 0 ? { hid: Math.min(hid, ms) } : {}),
    ...(typeof why === "string" && /^[\w.,:+-]{1,200}$/.test(why) ? { why } : {}),
  }));
}

export type RoomKind = "channel" | "dm" | "thread" | "other";

/**
 * One minute in which the owner typed in a composer or scrolled a message list, as his page measured it (web input-delay.ts) and posted it in
 * POST /api/timings `input`: each key's ms from its keydown to the frame after it painted, the scroll frames and how many took over 50 ms,
 * the main thread's gaps over 50 ms, the page's age in hours, the room kind, the engine and whether Event Timing gave the keys' times. The
 * server adds `keys` and the key p50, p90 and worst from `keyMs`. The speed duty reads `keyMs` of every line as "his typing delay p90"
 * (api-speed.ts). On 12-01 he asked "why is typing/scrolling often laggy" (#sw-factory-build p292).
 */
export interface InputDelay {
  at: number; src: "input"; id: string; via?: ClientVia;
  /** The opens of a room, DM, thread or reply panel whose rows painted in this minute (`OpenPaint`); a minute with none has no field. */
  opens?: OpenPaint[];
  keys: number; keyP50?: number; keyP90?: number; keyMax?: number; keyMs: number[];
  frames: number; slowFrames: number; slowMs: number; frameMax: number; gaps: number; gapMax: number;
  ageH: number; room: RoomKind; page: "visible" | "hidden"; engine: "webkit" | "chromium" | "other"; tauri: boolean; form: "event" | "raf";
  /** The page's main pointer is a finger, as on his phone (input-delay.ts `touch`). */
  touch?: true;
  /** Where Event Timing runs, the parts (`KeySplit`) of the composer keys, of the ⌘K box's keys and of other search or filter fields' keys; a line from before 12-02 has none. */
  keySplit?: KeySplit; cmdkSplit?: KeySplit; ctlSplit?: KeySplit;
  /** The display's frame time, the median gap of about 20 frames the page stamped in this minute while visible. */
  frameMs?: number;
  /** The composer keys typed within 1 s after an open's rows painted, and the p90 of their ms; a minute with none has no field. */
  afterOpen?: { keys: number; p90: number };
  /** The composer keys whose text changed, plain and an input method's apart (`TextKind`); a line from before 12-02 has none. */
  textKeys?: { plain?: TextKind; ime?: TextKind };
  /** Where Event Timing runs, the composer keys' time after their handlers split at the page's own frame (`FrameSplit`); a line from before 12-02 has none. */
  frameSplit?: FrameSplit;
}

/**
 * The composer keys' time from their last handler's end to the frame's presentation (web input-delay.ts `FrameSplit`), as p50 and p90:
 * `toStart` until the rAF callback of the first frame after the handlers, `render` from it to the first task after that frame, the page's
 * own main-thread render, and `present` from that task to the presentation, the browser's part. `loaf` counts the keys whose frame was a
 * long animation frame in Chrome and the p90 ms of those frames' whole, render and style and layout.
 */
export interface FrameSplit { keys: number; toStart: Pair; render: Pair; present: Pair; loaf?: { keys: number; duration: number; render: number; style: number } }

/**
 * The composer keys of one kind whose text changed in a minute (web input-delay.ts `TextKind`), with no threshold: `ms` from the keydown to
 * the frame after the key's last text change and `gap` from the keydown to that change's input event, each as p50 and p90, `late` the keys
 * whose gap passed 50 ms and `first` the keys whose text reached the page before their keydown, as WebKit on the Mac sends an input method's.
 * `k229` counts the keys whose keydown had keyCode 229 and `later` those whose keydown was stamped after their text; a line from before
 * 12-03 has neither.
 */
export interface TextKind { keys: number; ms: Pair; gap: Pair; late: number; first: number; k229?: number; later?: number }

/** A p50 and a p90 in whole ms. */
export type Pair = [number, number];

/**
 * One minute of keys split over each key's Event Timing entries (web input-delay.ts `KeySplit`): `wait` before our first handler,
 * `handlers` all of them together, `toFrame` from the last one's end to the frame's presentation and `ms` from the keydown to that frame,
 * each as p50 and p90 over the keys with an entry; `none` counts the keys with no entry of 16 ms or more, and `types` the event type of
 * each key's longest entry.
 */
export interface KeySplit { keys: number; none: number; ms?: Pair; wait?: Pair; handlers?: Pair; toFrame?: Pair; types: Record<string, number> }

/**
 * One open the page timed (web input-delay.ts `watchOpens`): `ms` from the owner's click or key that changed the address to the task after
 * the frame whose list of that room or panel no longer showed Loading, what kind of room or panel it opened, whether that list showed
 * Loading first and so waited on the server (`server`) or drew from the page's kept copy (`kept`), and the ms of it the page was hidden.
 * `after` is the open's old end, the MessageChannel task after that frame, when a task the page set in the frame ran before it.
 * The speed duty's "thread open p90" light reads `ms - hid` of every open of his (api-speed.ts `openPaints`). A page load is one with
 * `load` (room "other" when its address showed no room), timed from the navigation's start, and `files`, the bytes of the page's own
 * /assets/ files it fetched (api-speed.ts `pageLoads`).
 */
export interface OpenPaint { ms: number; room: RoomKind; drew: "kept" | "server"; hid?: number; load?: true; files?: number; marks?: LoadMarks; after?: number }

/**
 * A page load's marks in ms from the navigation's start (web/src/lib/input-delay.ts `LoadMarks`): the HTML's last byte, its own files' last
 * byte, main.ts's start, the kept pages read and the mount.
 */
export interface LoadMarks { html: number; files: number; main: number; kept: number; mount: number; dns?: number; tcp?: number; tls?: number; first?: number }
const MARKS = ["html", "files", "main", "kept", "mount"] as const;
/** The HTML request's own marks (input-delay.ts `LoadWire`), which a page before them leaves out. */
const WIRE = ["dns", "tcp", "tls", "first"] as const;

/** A load's `marks` rounded, undefined when the open has none, null when one is wrong. */
function marksOf(raw: unknown): LoadMarks | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object") return null;
  const marks = raw as Record<string, unknown>;
  if (!MARKS.every(key => ms(marks[key])) || !WIRE.every(key => marks[key] === undefined || ms(marks[key]))) return null;
  return Object.fromEntries([...MARKS, ...WIRE].flatMap(key => (marks[key] === undefined ? [] : [[key, Math.round(marks[key] as number)]]))) as unknown as LoadMarks;
}

const ms = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const oneOf = <T extends string>(value: unknown, all: readonly T[]): value is T => all.includes(value as T);

/** The minutes of a POST /api/timings body's `input`, each with every field checked; a minute with a bad field is dropped whole. */
export function inputDelays(body: unknown): Omit<InputDelay, "at" | "src" | "via">[] {
  const input = (body as { input?: unknown } | null)?.input;
  if (!Array.isArray(input)) return [];
  return input.flatMap(raw => {
    const { id, keyMs, frames, slowFrames, slowMs, frameMax, gaps, gapMax, ageH, room, page, engine, tauri, touch, form, opens, keySplit, cmdkSplit, ctlSplit, frameMs, afterOpen, textKeys, frameSplit } = (raw ?? {}) as Record<string, unknown>;
    const paints = opensOf(opens);
    const text = textKeysOf(textKeys);
    const framed = frameSplitOf(frameSplit);
    if (text === null || framed === null) return [];
    const split = splitOf(keySplit);
    const ctl = splitOf(ctlSplit);
    const cmdk = splitOf(cmdkSplit);
    const soon = afterOpen as { keys?: unknown; p90?: unknown } | undefined;
    if (!paints || split === null || ctl === null || cmdk === null || !(frameMs === undefined || ms(frameMs)) || !(soon === undefined || (typeof soon === "object" && soon && ms(soon.keys) && ms(soon.p90)))) return [];
    if (!(typeof id === "string" && /^[\w.-]{1,40}$/.test(id) && Array.isArray(keyMs) && keyMs.every(ms) && [frames, slowFrames, slowMs, frameMax, gaps, gapMax, ageH].every(ms)
      && oneOf(room, ["channel", "dm", "thread", "other"] as const) && oneOf(page, ["visible", "hidden"] as const) && oneOf(engine, ["webkit", "chromium", "other"] as const)
      && typeof tauri === "boolean" && (touch === undefined || touch === true) && oneOf(form, ["event", "raf"] as const))) return [];
    const keys = (keyMs as number[]).map(Math.round);
    const sorted = [...keys].sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)];
    return [{
      id, keys: keys.length, ...(keys.length ? { keyP50: at(0.5), keyP90: at(0.9), keyMax: sorted.at(-1) } : {}), keyMs: keys,
      frames: frames as number, slowFrames: slowFrames as number, slowMs: slowMs as number, frameMax: frameMax as number, gaps: gaps as number, gapMax: gapMax as number,
      ageH: ageH as number, room, page, engine, tauri, ...(touch === true ? { touch: true as const } : {}), form, ...(paints.length ? { opens: paints } : {}),
      ...(split ? { keySplit: split } : {}), ...(cmdk ? { cmdkSplit: cmdk } : {}), ...(ctl ? { ctlSplit: ctl } : {}), ...(frameMs === undefined ? {} : { frameMs: Math.round(frameMs as number) }),
      ...(soon ? { afterOpen: { keys: Math.round(soon.keys as number), p90: Math.round(soon.p90 as number) } } : {}), ...(text ? { textKeys: text } : {}),
      ...(framed ? { frameSplit: framed } : {}),
    }];
  });
}

/** A minute's `frameSplit` with every field checked and rounded: undefined when the line has none, null when one is wrong. */
function frameSplitOf(raw: unknown): FrameSplit | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { keys, toStart, render, present, loaf } = raw as Record<string, unknown>;
  const pairOf = (value: unknown): Pair | undefined => {
    if (!Array.isArray(value) || value.length !== 2) return undefined;
    const [low, high]: unknown[] = value;
    return ms(low) && ms(high) ? [Math.round(low), Math.round(high)] : undefined;
  };
  const [start, own, browser] = [pairOf(toStart), pairOf(render), pairOf(present)];
  if (!(ms(keys) && keys > 0 && start && own && browser)) return null;
  const out: FrameSplit = { keys: Math.round(keys), toStart: start, render: own, present: browser };
  if (loaf === undefined) return out;
  const long = (loaf ?? {}) as Record<string, unknown>;
  if (!(typeof loaf === "object" && loaf && (["keys", "duration", "render", "style"] as const).every(part => ms(long[part])) && (long.keys as number) <= keys)) return null;
  return { ...out, loaf: { keys: Math.round(long.keys as number), duration: Math.round(long.duration as number), render: Math.round(long.render as number), style: Math.round(long.style as number) } };
}

/** A minute's `textKeys` with every field checked and rounded: undefined when the line has none, null when one is wrong. */
function textKeysOf(raw: unknown): InputDelay["textKeys"] | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: NonNullable<InputDelay["textKeys"]> = {};
  const pairOf = (value: unknown): Pair | undefined => {
    if (!Array.isArray(value) || value.length !== 2) return undefined;
    const [low, high]: unknown[] = value;
    return ms(low) && ms(high) ? [Math.round(low), Math.round(high)] : undefined;
  };
  for (const [kind, one] of Object.entries(raw)) {
    if (kind !== "plain" && kind !== "ime") return null;
    const { keys, ms: took, gap, late, first, k229, later } = (one ?? {}) as Record<string, unknown>;
    const [msPair, gapPair] = [pairOf(took), pairOf(gap)];
    const count = (value: unknown) => ms(value) && ms(keys) && value <= keys;
    if (!(ms(keys) && keys > 0 && msPair && gapPair && count(late) && count(first) && (k229 === undefined || count(k229)) && (later === undefined || count(later)))) return null;
    out[kind] = {
      keys: Math.round(keys), ms: msPair, gap: gapPair, late: Math.round(late as number), first: Math.round(first as number),
      ...(k229 === undefined ? {} : { k229: Math.round(k229 as number) }), ...(later === undefined ? {} : { later: Math.round(later as number) }),
    };
  }
  return out.plain || out.ime ? out : null;
}

/** A minute's `keySplit` or `ctlSplit` with every field checked and rounded: undefined when the line has none, null when one is wrong. */
function splitOf(raw: unknown): KeySplit | undefined | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { keys, none, types, ...pairs } = raw as Record<string, unknown>;
  if (!(ms(keys) && ms(none) && none <= keys && types && typeof types === "object" && !Array.isArray(types))) return null;
  const typeCounts = Object.entries(types as Record<string, unknown>);
  if (!typeCounts.every(([type, count]) => /^[a-z]{1,20}$/.test(type) && ms(count))) return null;
  const out: KeySplit = { keys: Math.round(keys), none: Math.round(none), types: Object.fromEntries(typeCounts.map(([type, count]) => [type, Math.round(count as number)])) };
  for (const [part, value] of Object.entries(pairs)) {
    if (!(["ms", "wait", "handlers", "toFrame"] as const).includes(part as "ms") || !(Array.isArray(value) && value.length === 2 && value.every(ms))) return null;
    const [low, high] = value as [number, number];
    out[part as "ms" | "wait" | "handlers" | "toFrame"] = [Math.round(low), Math.round(high)];
  }
  return out;
}

/** A minute's `opens`, each with every field checked and its ms rounded: none for a minute without the field, undefined when one is wrong. */
function opensOf(raw: unknown): OpenPaint[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return undefined;
  const out: OpenPaint[] = [];
  for (const one of raw) {
    const { ms: took, room, drew, hid, load, files, marks: rawMarks, after } = (one ?? {}) as Record<string, unknown>;
    const marks = marksOf(rawMarks);
    if (!(ms(took) && oneOf(room, ["channel", "dm", "thread", "other"] as const) && oneOf(drew, ["kept", "server"] as const) && (hid === undefined || ms(hid))
      && (load === undefined ? files === undefined && marks === undefined : load === true && ms(files) && marks !== null) && (after === undefined || (ms(after) && after >= took)))) return undefined;
    out.push({
      ms: Math.round(took), room, drew, ...(hid ? { hid: Math.round(Math.min(hid, took)) } : {}), ...(load === true ? { load: true as const, files: Math.round(files as number), ...(marks ? { marks } : {}) } : {}),
      ...(after === undefined ? {} : { after: Math.round(after) }),
    });
  }
  return out;
}
