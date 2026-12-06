/**
 * Duty helper: sw factory stays snappy (owner's words, #sw-factory-build, 11-03, msg mw0et67o: "Thread > load messages 이것도 진짜 너무
 * 느리거든? 이거 계속 느린 api 뭔지 꾸준히 (daily) monitoring 하는걸 add to duty and keep it snappy"). It reads the request log
 * (server/request-log.ts) of the last 24 h and gives each route's p90 as the owner waits for it: his own devices' lines (via tailnet) of
 * the window. The headline reads only routes he called in the window. A search, thread open or send metric he made no call of in the
 * window reads his newest FILL_CALLS on it from the log's older lines, else, with none in the log's last 72 h, an estimate from the
 * server's handler time plus his network p50 from his other tailnet lines (the handler time alone when fewer than MIN_NETWORK_LINES of
 * them carry a network time), and each metric says which in `metricSources`. A wait of his over 1 s that his route's p90 does not show is
 * a slow_call row. A slow_api or slow_call row whose wait has a server line of the same call with `late` (request-log.ts) of at least half the
 * wait says the server's loop stood still that long before the handler ran, and the seconds of the window in which a handler began over
 * LOOP_FREEZE_MS behind a stall are one loop_freeze row. A box
 * browser's line, such as a job's walk, never sets a metric; its slowest routes are walk_slow_api rows apart. A call the screen did not
 * wait on says so in `bg` (request-log.ts): a read ahead of any view counts nowhere, and a refresh behind a page already on the screen
 * counts as a 0 ms wait. A client line's `net` is the
 * browser's network time for the call, so a flagged route whose network p90 is far below its wait was held by the page's main thread. *
 * When no tailnet or server line of the window reached search, messages or replies, the helper times a few GETs of that route against the
 * live server itself and says so in `metricSources`; a probe that fails gives no value and a probe_failed row.
 * failed_sends_24h also counts the owner's calls that failed within 20 s of an apps/chat restart or hand-over (the service's Started and
 * Reloading lines in the user journal, scripts/restart-walk-hits.ts), each a restart_hit row apart from the failed_send rows, and
 * restarts_24h counts those lines, each a reload of his open page.
 * The server writes one line per /api request with its handler time, and the web client posts the time it waited for each call (POST
 * /api/timings), which also holds the wait behind another request on the server's one event loop and on the page's main thread: on 11-03
 * a 3.9 s search made a concurrent replies call take 2.17 s while its handler took 0.01 s. The ⌘K search light reads, on a line that
 * carries it, the page's `firstRows`, the owner's key to the first rows on his page, since the dialog shows the rows the page holds before
 * the server answers (p488, 12-01), and the call's own wait on an older line. search_call_p90_ms keeps the call's p90 with no light.
 * `metricSources` in the output names each number's lines, their count and their first and last time. Sends have no light of their own,
 * since the headline holds them; send_p90_ms stays in the output, and on 11-05 the server's send p90 was 14.9 ms over 525 sends in 24 h.
 * The helper also reads GET /api/debug/events, the server's count of the events and JSON text it sent every open page since its start
 * (server/page-events.ts), as the light "idle page KB a minute": what a page that watches no room gets and must parse.
 * The duty's definition is api-speed.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/api-speed.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/api-speed.ts [--data-dir <dir>] [--hours 24] [--server http://127.0.0.1:5184] [--now <ISO time>]
 * With --now the window ends then, as for a replay of a stored run, and the helper sends no probe, since a probe times the server now.
 * The data dir defaults to APPS_CHAT_DATA_DIR, else ~/.pi/agent/chat, and the server to APPS_CHAT_URL, else http://127.0.0.1:5184.
 * Without OUTPUT_FILE the result prints to stdout.
 */
import { spawnSync } from "node:child_process";
import { isMain } from "./main-module.ts";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { PageEventsReport } from "../../server/page-events.ts";
import type { InputDelay, KeySplit, OpenPaint, RequestTiming, TextKind } from "../../server/request-log.ts";
import { parseStarts, RESTART_WINDOW_MS, restartHits } from "../restart-walk-hits.ts";
import type { Item } from "../../web/src/lib/api/types.ts";
import { light } from "./light.ts";

/**
 * Who measured a line: the server's handler time, or a page's wait, `tailnet` for the owner's devices and `client` for a browser on the box,
 * such as a job's walk, or a line from before the server named where the page ran. On 11-03 a thread open in the box Chrome waited 32 ms at
 * p50 for GET /api/rooms at a box load of 12, and up to 2,135 ms while the load sat near 300, so a walk says little about the owner's wait.
 */
export type SpeedSource = "server" | "client" | "tailnet" | "probe";
const sourceOf = (t: RequestTiming): SpeedSource => (t.src === "client" && t.via === "tailnet" ? "tailnet" : t.src);

/**
 * One route's speed from one source. `netP50` and `netP90` come from the client lines that carry the browser's network time, so a client
 * p90 far above its `netP90` is the page's own main thread, not the server or the network.
 */
export interface RouteSpeed {
  route: string; src: SpeedSource; count: number; p50: number; p90: number; max: number; slowestPath: string; netCount?: number; netP50?: number; netP90?: number;
  /** How many of `count` ran behind a page the screen already showed from the page's cache, a wait of 0 ms. */
  shown?: number;
}

/**
 * The wait a line counts as. A refresh behind a page the screen already showed, whose answer changed nothing on it (`bg: "shown"`), is
 * an open the owner waited 0 ms for. A read ahead of any view (`bg: "ahead"`) is no wait of his at all, so no speed counts it. The ms
 * the page was hidden (`hid`, request-log.ts) are no wait of his either, as for a page that reloaded hidden after his Mac woke.
 */
const callWaitOf = (t: RequestTiming): number => (t.bg === "shown" ? 0 : t.ms - (t.hid ?? 0));

/**
 * A line's wait, and on a Cmd K search the time from the owner's key to the first rows on his page (`firstRows`, request-log.ts) when the
 * line carries it, since from p488 on the dialog shows the rows the page holds before the server answers. A search line from before p488
 * counts the call's ms. The hidden ms come off `firstRows` too, clamped at 0: he typed the key on a visible page, so hidden time inside the
 * wait is time he looked away, and when the page hid only after the rows painted the wait counts low by at most that hidden time.
 */
const waitOf = (t: RequestTiming): number =>
  t.firstRows !== undefined && t.bg !== "shown" && `${t.m} ${t.r}` === ROUTES.search ? Math.max(0, t.firstRows - (t.hid ?? 0)) : callWaitOf(t);

/** The routes each metric reads, by `<method> <route pattern>`. */
export const ROUTES = {
  search: "GET /api/search",
  messages: "GET /api/c/:id/items",
  replies: "GET /api/c/:id/replies/:root",
  send: "POST /api/c/:id/send",
} as const;

const percentile = (sorted: readonly number[], q: number): number => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;

/**
 * The lines of the request log's day files that reach into the window ending at `now`, which `readTimings` and `readInputDelays` both
 * read: on 12-01 the second read of the same three files took 1,377 ms.
 */
export function readLog(dir: string, now: number, windowMs: number): string[] {
  const logDir = join(dir, "requests");
  if (!existsSync(logDir)) return [];
  const from = now - windowMs;
  return readdirSync(logDir).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) && Date.parse(name.slice(0, 10)) + 86_400_000 >= from).sort()
    .flatMap(name => readFileSync(join(logDir, name), "utf8").split("\n"));
}

/**
 * The request log's lines in the window ending at `now`; a line that does not parse is skipped, and so is a server line with status 0, a
 * request the caller dropped. A client line with status 0 stays, since it is a call that never reached the server. A client line whose id
 * the log already holds is the same wait stored twice, so only its first copy counts: the server's own check (RequestLog.firstTake) forgets
 * an id after 1 h and at a restart, and on 11-28 the owner's sleeping Mac posted lines .944 to .946 again 60 min and 17 min after the first.
 */
export function readTimings(dir: string, now: number, windowMs: number, log: readonly string[] = readLog(dir, now, windowMs)): RequestTiming[] {
  const from = now - windowMs;
  const out: RequestTiming[] = [];
  const taken = new Set<string>();
  for (const line of log) {
    if (!line || line.includes('"src":"input"')) continue;
    try {
      const timing = JSON.parse(line) as RequestTiming;
      if (!(timing.at >= from && timing.at <= now && (timing.s > 0 || (timing.src === "client" && timing.err !== undefined)))) continue;
      if (timing.src === "client" && timing.id !== undefined) {
        if (taken.has(timing.id)) continue;
        taken.add(timing.id);
      }
      out.push(timing);
    } catch { /* a torn last line */ }
  }
  return out;
}

/**
 * The minutes of typing and scrolling the pages measured in the window (request-log.ts `InputDelay`), each id once. They sit in the request
 * log's files beside the request lines, which `readTimings` skips since they carry no status.
 */
export function readInputDelays(dir: string, now: number, windowMs: number, log: readonly string[] = readLog(dir, now, windowMs)): InputDelay[] {
  const from = now - windowMs;
  const out: InputDelay[] = [];
  const taken = new Set<string>();
  for (const line of log) {
    if (!line.includes('"src":"input"')) continue;
    try {
      const input = JSON.parse(line) as InputDelay;
      if (input.src !== "input" || !(input.at >= from && input.at <= now) || !Array.isArray(input.keyMs) || taken.has(input.id)) continue;
      taken.add(input.id);
      out.push(input);
    } catch { /* a torn last line */ }
  }
  return out;
}

/**
 * His typing delay and scroll frames over the window: the p90 of every key of his own devices' minutes, so a minute of 200 keys weighs
 * 200 times a minute of one, and the frames over 50 ms a minute in the minutes he scrolled. A box browser's minute, such as a walk's, counts
 * nowhere. With no key of his the typing value is unset, so its light reads not measured.
 */
export function typingDelay(inputs: readonly InputDelay[]): { keys: number; minutes: number; p90?: number; max?: number; scrollMinutes: number; slowFramesPerMin?: number; forms: Record<string, number>; engines: Record<string, number>; split?: string; text?: string } {
  const own = inputs.filter(input => input.via === "tailnet");
  const keys = own.flatMap(input => input.keyMs).sort((a, b) => a - b);
  const scrolled = own.filter(input => input.frames > 0);
  const tally = (pick: (input: InputDelay) => string) => Object.fromEntries([...new Set(own.map(pick))].map(value => [value, own.filter(input => pick(input) === value).reduce((sum, input) => sum + input.keyMs.length, 0)]));
  return {
    keys: keys.length, minutes: own.length, ...(keys.length ? { p90: percentile(keys, 0.9), max: keys.at(-1)! } : {}), scrollMinutes: scrolled.length,
    ...(scrolled.length ? { slowFramesPerMin: Math.round((scrolled.reduce((sum, input) => sum + input.slowFrames, 0) / scrolled.length) * 10) / 10 } : {}),
    forms: tally(input => input.form), engines: tally(input => `${input.engine}${input.tauri ? " in the Mac app" : ""}`),
    ...splitText(own), ...textText(own),
  };
}

/**
 * His composer keys from the keydown to the frame after the text changed (request-log.ts `TextKind`), plain and an input method's apart,
 * as one sentence: the keys over the window, how many had their input over 50 ms after the keydown and how many reached the page before
 * their keydown, the highest minute p50 and p90, and his last minute's pairs.
 */
function textText(own: readonly InputDelay[]): { text?: string } {
  const minutes = own.filter(input => input.textKeys).sort((a, b) => a.at - b.at);
  const one = (name: string, pick: (input: InputDelay) => TextKind | undefined) => {
    const all = minutes.flatMap(input => { const kind = pick(input); return kind ? [{ at: input.at, kind }] : []; });
    if (!all.length) return "";
    const sum = (part: "keys" | "late" | "first" | "k229" | "later") => all.reduce((total, row) => total + (row.kind[part] ?? 0), 0);
    const last = all.at(-1)!.kind;
    const marked = all.some(row => row.kind.k229 !== undefined) ? `, ${sum("k229")} with keyCode 229, ${sum("later")} with the keydown stamped after the text` : "";
    return `${name} ${sum("keys")} keys in ${all.length} minutes, ${sum("late")} with the input over 50 ms after the keydown, ${sum("first")} with the text before the keydown${marked}, minute p50/p90 ms up to ${
      Math.max(...all.map(row => row.kind.ms[0]))}/${Math.max(...all.map(row => row.kind.ms[1]))}, last minute ${last.ms[0]}/${last.ms[1]} with keydown to input ${last.gap[0]}/${last.gap[1]}`;
  };
  const parts = [one("plain", input => input.textKeys?.plain), one("input method", input => input.textKeys?.ime)].filter(Boolean);
  return parts.length ? { text: `keydown to the frame after the text changed, with no threshold: ${parts.join("; ")}` } : {};
}

/**
 * His last minute with Event Timing parts, as one sentence: the composer's split, the ⌘K box's and other search fields' splits and the display's frame time,
 * and how many of his keys came within 1 s after an open.
 */
function splitText(own: readonly InputDelay[]): { split?: string } {
  const last = own.filter(input => input.keySplit || input.cmdkSplit || input.ctlSplit).sort((a, b) => a.at - b.at).at(-1);
  const soon = own.flatMap(input => (input.afterOpen ? [input.afterOpen] : []));
  const framed = own.filter(input => input.frameSplit).sort((a, b) => a.at - b.at).at(-1);
  const split = framed?.frameSplit;
  const pairText = (name: string, pair?: [number, number]) => (pair ? `${name} ${pair[0]}/${pair[1]}` : "");
  const one = (what: string, split?: KeySplit) => (split ? `${what} ${split.keys} keys, ${split.none} with no entry of 16 ms or more, p50/p90 ms ${
    [pairText("whole", split.ms), pairText("wait", split.wait), pairText("handlers", split.handlers), pairText("to frame", split.toFrame)].filter(Boolean).join(", ")} by longest entry type ${JSON.stringify(split.types)}` : "");
  const sentences = [
    ...(last ? [`his last minute with Event Timing parts, ${new Date(last.at).toISOString()} on a page ${last.ageH} h old: ${
      [one("the composer", last.keySplit), one("the ⌘K box", last.cmdkSplit), one("the search field control", last.ctlSplit)].filter(Boolean).join("; ")}${last.frameMs === undefined ? "" : `; frame time ${last.frameMs} ms`}`] : []),
    ...(soon.length ? [`${soon.reduce((sum, one) => sum + one.keys, 0)} of his keys came within 1 s after an open, their minutes' p90 up to ${Math.max(...soon.map(one => one.p90))} ms`] : []),
    ...(framed && split ? [`his last composer minute split after our handlers, ${new Date(framed.at).toISOString()} ${framed.engine}${framed.tauri ? " in the Mac app" : ""}, ${split.keys} keys, p50/p90 ms: to the frame's start ${
      split.toStart[0]}/${split.toStart[1]}, our render ${split.render[0]}/${split.render[1]}, the browser's present ${split.present[0]}/${split.present[1]}${split.loaf ? `, ${split.loaf.keys} keys in a long animation frame, p90 ms whole ${
      split.loaf.duration}, render ${split.loaf.render}, style and layout ${split.loaf.style}` : ""}`] : []),
  ];
  return sentences.length ? { split: sentences.join("; ") } : {};
}

/**
 * His opens of a room, DM, thread or reply panel over the window (request-log.ts `OpenPaint`), each from his click or key to the frame
 * after its rows painted, less the ms the page was hidden: their p90 and worst, how many drew from the page's kept copy and how many waited
 * on the server, and the count by kind. A box browser's open counts nowhere, and a page load counts in `pageLoads`. With no open of his
 * the p90 is unset, so the light reads not measured: the calls' own waits read 0 ms for every refresh behind a kept page, and on 12-01
 * they read 0 ms over 66 opens.
 */
export function openPaints(inputs: readonly InputDelay[]): { count: number; p90?: number; max?: number; kept: number; server: number; rooms: Record<string, number> } {
  const opens = inputs.filter(input => input.via === "tailnet").flatMap(input => input.opens ?? []).filter(open => !open.load);
  const waits = opens.map(open => Math.max(0, open.ms - (open.hid ?? 0))).sort((a, b) => a - b);
  const rooms: Record<string, number> = {};
  for (const open of opens) rooms[open.room] = (rooms[open.room] ?? 0) + 1;
  return {
    count: waits.length, ...(waits.length ? { p90: percentile(waits, 0.9), max: waits.at(-1)! } : {}),
    kept: opens.filter(open => open.drew === "kept").length, server: opens.filter(open => open.drew === "server").length, rooms,
  };
}

/**
 * His page loads (request-log.ts `OpenPaint` with `load`), each from the navigation's start to the frame after its rows painted, or its first
 * frame when its address showed no room, less the ms the page was hidden: their p90 and worst, and how many fetched some of the page's own files, as after a release,
 * rather than taking all of them from the browser's cache. A box browser's load counts nowhere. On 12-02 no log held his first screens
 * (~/work/p486-first-screen/summary.md).
 */
export function pageLoads(inputs: readonly InputDelay[]): { count: number; p90?: number; max?: number; fetched: number; split?: LoadSplit } {
  const loads = inputs.filter(input => input.via === "tailnet").flatMap(input => input.opens ?? []).filter(open => open.load);
  const waits = loads.map(open => Math.max(0, open.ms - (open.hid ?? 0))).sort((a, b) => a - b);
  const split = loadSplit(loads);
  return { count: waits.length, ...(waits.length ? { p90: percentile(waits, 0.9), max: waits.at(-1)! } : {}), fetched: loads.filter(open => (open.files ?? 0) > 0).length, ...(split ? { split } : {}) };
}

/**
 * The p50 of each part of his page loads that carry marks (request-log.ts `LoadMarks`): the HTML, his own files after it, the bundle's run,
 * the kept pages read from IndexedDB, the mount, and the wait from the mount to the first frame, or to the rows for a room.
 */
export type LoadSplit = { loads: number; html: number; files: number; run: number; kept: number; mount: number; paint: number };

function loadSplit(loads: readonly OpenPaint[]): LoadSplit | undefined {
  const marked = loads.flatMap(open => (open.marks ? [{ ...open.marks, ms: open.ms }] : []));
  if (!marked.length) return undefined;
  const p50 = (part: (m: (typeof marked)[number]) => number) => percentile(marked.map(m => Math.max(0, part(m))).sort((a, b) => a - b), 0.5);
  return {
    loads: marked.length, html: p50(m => m.html), files: p50(m => m.files - m.html), run: p50(m => m.main - Math.max(m.files, m.html)),
    kept: p50(m => m.kept - m.main), mount: p50(m => m.mount - m.kept), paint: p50(m => m.ms - m.mount),
  };
}

/** A line some view waited on, or showed at once: a call that reached the server and was neither a read ahead nor a Not delivered line. */
const counted = (t: RequestTiming): boolean => t.s !== 0 && !t.shown && t.bg !== "ahead";

/** One route's speed from one source's lines, all of the same route and source. */
function summarize(group: readonly RequestTiming[]): RouteSpeed {
  const sorted = group.map(waitOf).sort((a, b) => a - b);
  const slowest = group.reduce((a, b) => (waitOf(b) > waitOf(a) ? b : a));
  const shown = group.filter(t => t.bg === "shown").length;
  const net = group.flatMap(t => (t.net === undefined ? [] : [t.net])).sort((a, b) => a - b);
  return {
    route: `${group[0]!.m} ${group[0]!.r}`, src: sourceOf(group[0]!), count: group.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), max: sorted.at(-1)!, slowestPath: slowest.p,
    ...(net.length ? { netCount: net.length, netP50: percentile(net, 0.5), netP90: percentile(net, 0.9) } : {}),
    ...(shown ? { shown } : {}),
  };
}

/** Each route's speed per source, slowest p90 first. */
export function routeSpeeds(timings: readonly RequestTiming[]): RouteSpeed[] {
  const groups = new Map<string, RequestTiming[]>();
  for (const timing of timings) {
    if (!counted(timing)) continue;
    const key = `${sourceOf(timing)} ${timing.m} ${timing.r}`;
    const group = groups.get(key);
    if (group) group.push(timing);
    else groups.set(key, [timing]);
  }
  return [...groups.values()].map(summarize).sort((a, b) => b.p90 - a.p90);
}

/** The owner's network time: the p50 of `net` on his own devices' answered calls, which also holds those calls' few ms of handler time. */
export interface OwnerNetwork { count: number; p50: number }

export function ownerNetwork(timings: readonly RequestTiming[]): OwnerNetwork | undefined {
  const net = timings.flatMap(t => (sourceOf(t) === "tailnet" && t.s > 0 && !t.shown && t.net !== undefined ? [t.net] : [])).sort((a, b) => a - b);
  return net.length ? { count: net.length, p50: percentile(net, 0.5) } : undefined;
}

/**
 * The fewest of the owner's lines whose network p50 is added to a handler or probe time. His first page load after a quiet spell posts one
 * batch of 1 to 19 lines that wait on a waking link: the 10 such batches of 11-21 and 11-22 had medians of 220 to 793 ms on days whose p50
 * was 212 ms, and on 11-23 the only line of 15 h, at 793 ms, made search read 898 ms on a 105 ms handler and thread open 815 ms on 22 ms.
 * Over his 12,344 lines of those two days, the median of 20 lines in a row passed twice the day's p50 in 4.1% of places and reached
 * 1,378 ms; of 30 in a row, in 2.2% and never past 621 ms.
 */
export const MIN_NETWORK_LINES = 30;

/** A handler's or a probe's p90 as the owner would wait for it: his network p50 added when enough of his lines give one, else the p90 alone. */
function withNetwork(p90: number, head: string, net: OwnerNetwork | undefined): { p90: number; source: string } {
  if (!net) return { p90, source: `${head} alone, since no tailnet request in the window carries the network time` };
  if (net.count < MIN_NETWORK_LINES)
    return { p90, source: `${head} alone, since only ${net.count} tailnet requests in the window carry the network time (p50 ${net.p50} ms) and fewer than ${MIN_NETWORK_LINES} set no metric` };
  return { p90: Math.round((p90 + net.p50) * 10) / 10, source: `${head} plus his network p50 ${net.p50} ms over ${net.count} tailnet requests` };
}

/**
 * How many of the owner's newest requests from the LOOKBACK_MS before the window stand in for a search, thread open or send metric he made
 * no call of in the window, rather than the server's handler time plus a network time: at 16:00 KST 11-23 replies read 251.6 ms from the
 * server's 1.6 ms plus his 250 ms network with no reply open of his in the window, while his reply opens draw from the page at once.
 * A route with any call of his in the window reads over the window's calls alone. Until 11-26 his older lines also filled a window with
 * fewer than 10 of his calls, and on 11-25 the headline read 4,385 ms from his GET /api/usage waits of 23:27 KST 11-23, from before the
 * Usage fix of 00:07 KST 11-24, while his 3 Usage opens in the window waited 0 ms.
 */
export const FILL_CALLS = 10;

/**
 * How far back from now the owner's own requests fill a quiet window. The request log keeps today and the 2 UTC days before, so it holds
 * 48 to 72 h of it.
 */
export const LOOKBACK_MS = 72 * 3_600_000;

const iso = (at: number): string => new Date(at).toISOString().slice(0, 16).replace("T", " ") + "Z";

/**
 * A route's p90 as the owner waits for it, and the text that says where it came from. His own devices' lines set it: the window's, and
 * when the window holds none, his newest FILL_CALLS on the route from the LOOKBACK_MS before the window. Only a
 * route he made no request of in all that time reads an estimate, the server's handler p90 plus his network p50 from his other calls when
 * at least MIN_NETWORK_LINES of them carry one, and its source says it is an estimate. A box browser's line never sets it. On 11-05 the
 * send metric read 288 ms from 255 job walks in the box Chrome, which waits for the box's CPU, while the server answered sends at 15 ms p90
 * and the owner made no send over the tailnet. `before` holds his counted tailnet lines of the lookback that came before the window.
 */
export interface OwnerSpeed { route: string; p90: number; source: string; speed: RouteSpeed }

export function ownerSpeed(speeds: readonly RouteSpeed[], route: string, net: OwnerNetwork | undefined, before: readonly RequestTiming[] = []): OwnerSpeed | undefined {
  const own = speeds.find(s => s.src === "tailnet" && s.route === route);
  const shownNote = (s: RouteSpeed): string => (s.shown ? `, ${s.shown} of them behind a page the screen already showed (0 ms)` : "");
  const count = own?.count ?? 0;
  const older = count ? [] : before.filter(t => `${t.m} ${t.r}` === route).sort((a, b) => a.at - b.at).slice(-FILL_CALLS);
  if (older.length) {
    const speed = summarize(older);
    const lastAt = older.at(-1)!.at;
    return { route, p90: speed.p90, source: `the owner's devices, his newest ${speed.count} requests, from ${iso(older[0]!.at)} to ${iso(lastAt)}, since he made none in the window${shownNote(speed)}`, speed };
  }
  if (own) return { route, p90: own.p90, source: `the owner's devices, ${own.count} requests${shownNote(own)}`, speed: own };
  const server = speeds.find(s => s.src === "server" && s.route === route);
  if (!server) return undefined;
  const handler = `an estimate, since the owner made no request of this route in the request log's last ${LOOKBACK_MS / 3_600_000} h: the server's handler p90 ${server.p90} ms over ${server.count} requests`;
  return { route, ...withNetwork(server.p90, handler, net), speed: server };
}

const WHO: Record<SpeedSource, string> = {
  tailnet: "the owner's devices",
  client: "browsers on the box, such as job walks, or pages from before the server named where a page ran",
  server: "the server's own handler time",
  probe: "the helper's own calls from the box",
};

/**
 * A flagged route's finding: who measured it, then the network time, then where the rest went. A wait at least twice its network p90 was
 * held by the page's main thread in long tasks (render, markdown, the hello lists), as GET /api/rooms was on 11-03 at 654 ms p50 against a
 * 7.2 ms handler; otherwise the network or the server held it.
 */
export function finding(s: RouteSpeed, frozen?: RequestTiming): string {
  const head = `${s.route} p90 ${s.p90} ms, p50 ${s.p50} ms, max ${s.max} ms over ${s.count} requests from ${WHO[s.src]}`;
  const held = frozen ? `${stoodStill(frozen)} on its slowest call, so the server held that wait` : "the network or the server held the wait";
  const net = s.netP90 === undefined
    ? s.src === "server" ? "" : "; no line carries the network time yet, so read the server's line for this route beside it"
    : `; on the ${s.netCount} lines that carry the network time, the network and the server took p90 ${s.netP90} ms, p50 ${s.netP50} ms, so ${
      s.p90 >= 2 * s.netP90 ? "the page's main thread held the rest in long tasks; trace a page load in the box Chrome to find them" : held}`;
  return `${head}${net}; the slowest was ${s.slowestPath}`;
}

/**
 * How long before a client line's `at` its call can have ended at the server: the page posts its lines in a batch 10 s after the first of
 * them (web client.ts `sendTimings`), and a batch that failed goes again 10 s later.
 */
const POSTED_WITHIN_MS = 25_000;

/**
 * The server's line of an owner's wait when its handler began behind a loop stall of at least half the wait (`late`, request-log.ts
 * `LoopStalls.before`): the same method and path, ended in the POSTED_WITHIN_MS and the wait before the page posted its line. Such a call
 * waited in its socket while the server's loop stood still, and its server line's own ms starts only when the handler runs: on 11-28, 34
 * walk calls that waited 1.0 to 3.5 s behind the board clock had server lines of 1 to 219 ms (~/work/p155-sweep/rig-split.md), and this
 * helper read each such wait as "the network or the server held the wait".
 */
export function frozenBehind(t: RequestTiming, late: readonly RequestTiming[]): RequestTiming | undefined {
  const wait = waitOf(t);
  return late.filter(s => s.m === t.m && s.p === t.p && (s.late ?? 0) >= wait / 2 && s.at <= t.at + 1000 && s.at >= t.at - POSTED_WITHIN_MS - t.ms)
    .sort((a, b) => (b.late ?? 0) - (a.late ?? 0))[0];
}

/** The owner's longest counted wait on `route` in `timings`. */
const ownSlowest = (timings: readonly RequestTiming[], route: string): RequestTiming | undefined =>
  timings.filter(t => sourceOf(t) === "tailnet" && counted(t) && `${t.m} ${t.r}` === route).reduce<RequestTiming | undefined>((a, b) => (a && waitOf(a) >= waitOf(b) ? a : b), undefined);

const stoodStill = (s: RequestTiming): string => `the server's loop stood still ${Math.round(s.late ?? 0)} ms before the handler ran (the server's line at ${new Date(s.at).toISOString()})`;

/**
 * What a late line says ran in the stall before it (`lateCpu`, `lateBy`, request-log.ts `LoopStalls.behind`): the loop thread's CPU ms, and
 * the profile's top functions without its stack. CPU far under the stall means the box gave the process no core, which no code here holds.
 */
function ranIn(t: RequestTiming): string {
  if (t.lateCpu === undefined) return "";
  const top = t.lateBy?.split(" | its stack:")[0]?.replace(/^profile self: /, "").replace(/\/\S*\/apps\/chat\//g, "");
  return `, with ${t.lateCpu} ms of it on CPU${top ? ` in ${top}` : ""}`;
}

/**
 * A handler that began this far behind a loop stall counts as a freeze. Before 99a06e4e7 each pass of the board clock held the loop 304 to
 * 488 ms, and after it a pass held 21 to 41 ms in a replay on the live data, so a line over 300 ms is a hold that came back or a new one.
 */
export const LOOP_FREEZE_MS = 300;
/** A new server process reads its state in its first minute: on 11-28 `late` read up to 1,802 ms 20 s after a start, and under 500 ms after the minute. */
const AFTER_START_MS = 60_000;

/**
 * The window's loop freezes: the seconds in which a handler began over LOOP_FREEZE_MS behind a stall, outside the AFTER_START_MS after a
 * start of the server (`restarts`), with the worst line and the second of the minute most of them fall on, since work on a timer freezes
 * the loop at the same second each time (the board clock's pass did at seconds 10 and 40 on 11-28).
 */
export function loopFreezes(timings: readonly RequestTiming[], restarts: readonly number[]): { seconds: number; afterStart: number; worst: RequestTiming; second: number; onSecond: number } | undefined {
  const began = (t: RequestTiming): number => t.at - t.ms;
  const frozen = timings.filter(t => t.src === "server" && (t.late ?? 0) > LOOP_FREEZE_MS);
  const starting = (t: RequestTiming): boolean => restarts.some(start => began(t) >= start && began(t) - start <= AFTER_START_MS);
  const kept = frozen.filter(t => !starting(t));
  if (!kept.length) return undefined;
  const seconds = [...new Set(kept.map(t => Math.floor(began(t) / 1000)))];
  const onSecond = new Map<number, number>();
  for (const second of seconds) onSecond.set(second % 60, (onSecond.get(second % 60) ?? 0) + 1);
  const [second, count] = [...onSecond].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]!;
  return {
    seconds: seconds.length, afterStart: new Set(frozen.filter(starting).map(t => Math.floor(began(t) / 1000))).size,
    worst: kept.reduce((a, b) => ((b.late ?? 0) > (a.late ?? 0) ? b : a)), second, onSecond: count,
  };
}

/** The routes a send of the owner's goes through: the post, its retry and the image upload it waits on. */
const SEND_ROUTES = new Set([ROUTES.send, "POST /api/c/:id/send/:requestId/retry", "POST /api/uploads"]);

/**
 * The sends a page saw as Not delivered, each once. A server line that refused one (status 400 to 499) counts, since the page never
 * retries a refusal, and it is the only line a tab too old to post timings leaves. A page's `shown` line counts when its last call never
 * reached the server (status 0) or failed there (500 and up), which the page tried again first; its 4xx repeats the server's line. A failed
 * call that a later try landed is no failure. On 11-04 at 03:09Z three of the owner's sends answered 400 and showed Not delivered, and no
 * metric counted them.
 */
export function failedSends(timings: readonly RequestTiming[]): RequestTiming[] {
  return timings.filter(t => SEND_ROUTES.has(`${t.m} ${t.r}`) && (t.src === "server" ? t.s >= 400 && t.s < 500 : t.shown === true && (t.s === 0 || t.s >= 500)));
}

/**
 * A failed send from a browser on the box (`via` local), such as a job's walk, is not the owner's. A line with no `via` is from before the
 * server named where a request came from and may be his, so it counts. On 11-05 the duty counted 8 failed sends, and 3 of them were a job's
 * walk in a test room, one a deliberate blob:walk6 upload.
 */
const fromBox = (t: RequestTiming): boolean => t.via === "local";

const who = (t: RequestTiming): string => (t.via ? `${t.src} via ${t.via}` : t.src);

/** A slow route's flagged excerpt: the owner's own wait with its network split, or the fallback reading with its source. */
const slowExcerpt = (o: OwnerSpeed, frozen?: RequestTiming): string =>
  o.speed.src === "tailnet" ? finding(o.speed, frozen) : `${o.route} p90 about ${o.p90} ms for the owner: ${o.source}; the slowest was ${o.speed.slowestPath}`;

/**
 * The helper's own GETs of one metric route against the live server, for a route no request of the window reached: the wall time of each
 * call, or why the probe failed. On 11-06 the owner had made no call since 11-05 00Z, so search, messages and replies had no value and the
 * duty read as unmeasured each day he was away.
 */
export type Probe = { route: string; at: number; path: string; ms: number[] } | { route: string; at: number; path?: string; error: string };

/** The metric routes the helper probes when the window holds no tailnet or server line of theirs. */
export const PROBED = [ROUTES.search, ROUTES.messages, ROUTES.replies] as const;

/** The metric routes no server or owner line of the window reached and no owner line of the lookback (`before`) reached either. */
export const unmeasured = (speeds: readonly RouteSpeed[], before: readonly RequestTiming[] = []): string[] =>
  PROBED.filter(route => !speeds.some(s => s.route === route && s.src !== "client") && !before.some(t => `${t.m} ${t.r}` === route));

/** A probed route's p90 as the owner would wait for it: the probe's wall-time p90 plus his network p50 when enough of the window's lines give one. */
export function probeSpeed(probe: Probe, net: OwnerNetwork | undefined): OwnerSpeed | undefined {
  if (!("ms" in probe) || !probe.ms.length) return undefined;
  const sorted = [...probe.ms].sort((a, b) => a - b);
  const speed: RouteSpeed = { route: probe.route, src: "probe", count: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), max: sorted.at(-1)!, slowestPath: probe.path };
  const head = `a probe from the box at ${new Date(probe.at).toISOString()}, since the owner made no call in the window: ${speed.count} GETs of ${probe.path} took p90 ${speed.p90} ms`;
  return { route: probe.route, ...withNetwork(speed.p90, head, net), speed };
}

const PROBE_CALLS = 5;
const SEARCH_QUERY = "duty";

async function getJson(base: string, path: string): Promise<{ ms: number; body: unknown }> {
  const started = performance.now();
  const res = await fetch(new URL(path, base));
  const text = await res.text();
  const ms = Math.round((performance.now() - started) * 10) / 10;
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}: ${text.slice(0, 200)}`);
  return { ms, body: JSON.parse(text) as unknown };
}

const why = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The conversation ids the window's requests named, busiest first, then the live server's rooms. */
async function conversations(base: string, timings: readonly RequestTiming[]): Promise<string[]> {
  const counts = new Map<string, number>();
  for (const t of timings) {
    const id = /^\/api\/c\/([^/?]+)/.exec(t.p)?.[1];
    if (id) counts.set(decodeURIComponent(id), (counts.get(decodeURIComponent(id)) ?? 0) + 1);
  }
  const rooms = await getJson(base, "/api/rooms").then(r => (r.body as { id: string }[]).map(room => room.id), () => []);
  return [...new Set([...[...counts].sort((a, b) => b[1] - a[1]).map(([id]) => id), ...rooms])];
}

/** The first of the candidates whose latest page answers and gives `pick` a path to probe. */
async function firstPath(base: string, ids: readonly string[], pick: (items: readonly Item[]) => string | undefined): Promise<string | undefined> {
  for (const id of ids) {
    const page = await getJson(base, `/api/c/${encodeURIComponent(id)}/items`).then(r => r.body as { items?: Item[] }, () => undefined);
    const tail = page?.items && pick(page.items);
    if (tail !== undefined) return `/api/c/${encodeURIComponent(id)}${tail}`;
  }
  return undefined;
}

const repliesTail = (items: readonly Item[]): string | undefined => {
  const root = items.find(item => item.kind === "message" && (item.thread?.replies ?? 0) > 0);
  return root && `/replies/${encodeURIComponent(root.id)}`;
};

/**
 * Probes each route against the live server at `base` with a few GETs: search with a plain query, the busiest conversation's latest
 * messages, and a thread's replies on a real root post. The CLI runs it before apiSpeed, whose window ends before the probe's own lines.
 */
export async function probeRoutes(base: string, routes: readonly string[], timings: readonly RequestTiming[]): Promise<Probe[]> {
  if (!routes.length) return [];
  const at = Date.now();
  const ids = await conversations(base, timings);
  const pathOf = async (route: string): Promise<string | undefined> =>
    route === ROUTES.search ? `/api/search?q=${SEARCH_QUERY}` : firstPath(base, ids, route === ROUTES.messages ? () => "/items" : repliesTail);
  const out: Probe[] = [];
  for (const route of routes) {
    const path = await pathOf(route);
    if (!path) {
      out.push({ route, at, error: route === ROUTES.replies ? `no conversation the log or ${base}/api/rooms names has a post with replies` : `no conversation the log or ${base}/api/rooms names answers its items` });
      continue;
    }
    try {
      const ms: number[] = [];
      for (let i = 0; i < PROBE_CALLS; i++) ms.push((await getJson(base, path)).ms);
      out.push({ route, at, path, ms });
    } catch (error) {
      out.push({ route, at, path, error: why(error) });
    }
  }
  return out;
}

/**
 * The apps/chat service's Started and Reloading lines from `since` on, from the user journal: each release's restart or hand-over. An
 * unreadable journal gives none, so the count reads low rather than failing the duty.
 */
export function readRestarts(since: number, unit = "sieun-pi-apps-chat.service"): number[] {
  const out = spawnSync("journalctl", ["--user", "-u", unit, "-o", "short-unix", "--no-pager", "--since", `@${Math.floor(since / 1000)}`], { encoding: "utf8", maxBuffer: 1 << 26 });
  return out.status === 0 ? parseStarts(out.stdout) : [];
}

/** The owner's counted tailnet lines from before `from`, the start of the window, which fill a route he used little in it (ownerSpeed). */
export const ownBefore = (all: readonly RequestTiming[], from: number): RequestTiming[] => all.filter(t => t.at < from && sourceOf(t) === "tailnet" && counted(t));

/** A wait of the owner's this long shows as a slow_call row when the p90 of its route reads lower, as on a day he made a few calls. */
export const SLOW_CALL_MS = 1000;
const SLOW_CALL_ROWS = 5;

/**
 * The targets of the lights. 1 s for his slowest route is Nielsen's limit for keeping the user's flow (nngroup.com, Response Times: The 3
 * Important Limits). He chose to keep the full ⌘K results at about 235 ms from Korea ("Keep about 235 ms, since first matches already show
 * at once", 11-20, msg mwodh95a), and 260 ms is the top of the 228 to 260 ms measured at 200 ms latency. Since p488 the search light reads
 * his key to the first rows on his page where a line carries it, the wait he sees, and the server call's p90 is search_call_p90_ms.
 * 200 ms for a thread open is the agent factory brief's of 11-03, read since p505 (12-01) from his click or key to the rows on his screen
 * (`openPaints`), and no call of his may fail.
 * A page that watched nothing got 3,350 KB of events a minute on live :5184 at 04:50 KST 11-30, 1,720 KB of it `jobs` events no page read
 * and 630 KB a status it held; with the `jobs` event gone it got 1,543 KB a minute at 14:50 KST, 30 KB of it such statuses
 * (~/work/p466-mac-memory/socket-events/before-kinds-1.txt, estimate.jsonl). Since 12-01 a row whose time alone moved goes as its id in a
 * `times` event (e659ab188): while the cards of 12 agents moved, a page got 80 KB a minute at 09:47Z where a socket that took the rows whole got
 * 297 KB, and 341 and 641 KB a minute in two reads before it; over the next 110 minutes it got 17.5 KB a minute
 * (~/work/p466-mac-memory/times-event/measure.md). 300 KB is the least of those whole-row reads, so those rows, the `jobs` event or the
 * held statuses coming back read red.
 * 50 ms for his typing delay p90 is the p495 target (12-01): RAIL's budget for the work after an input, so a key shows within 100 ms (web.dev/rail).
 */
export const TARGETS = { slowestMs: 1000, searchMs: 260, threadOpenMs: 200, failedSends: 0, idlePageKbPerMin: 300, typingMs: 50, indexBusyMinPerHour: 10 };

/**
 * The owner's own waits of SLOW_CALL_MS or more in the window that the p90 of their route does not show: the slowest of each route, with
 * how many of that route's waits passed SLOW_CALL_MS, slowest first. A p90 over 20 or more requests is not their slowest, so one slow call
 * of a busy route would show in no metric.
 */
export function slowCalls(timings: readonly RequestTiming[], p90Of: (route: string) => number | undefined): { line: RequestTiming; count: number }[] {
  const byRoute = new Map<string, { line: RequestTiming; count: number }>();
  for (const t of timings) {
    const route = `${t.m} ${t.r}`;
    if (sourceOf(t) !== "tailnet" || !counted(t) || waitOf(t) < SLOW_CALL_MS || waitOf(t) <= (p90Of(route) ?? 0)) continue;
    const seen = byRoute.get(route);
    byRoute.set(route, { line: seen && waitOf(seen.line) >= waitOf(t) ? seen.line : t, count: (seen?.count ?? 0) + 1 });
  }
  return [...byRoute.values()].sort((a, b) => waitOf(b.line) - waitOf(a.line)).slice(0, SLOW_CALL_ROWS);
}

/**
 * The server's count of what it sent every open page, or null when the read failed. Each of the helper's own reads of the server is one
 * call on the box.
 */
export async function readPageEvents(base: string): Promise<PageEventsReport | null> {
  try {
    const res = await fetch(new URL("/api/debug/events", base));
    return res.ok ? await res.json() as PageEventsReport : null;
  } catch {
    return null;
  }
}

/** One agent message the server still keeps for a box, as GET /api/agent-messages lists it (app.ts `agentMessagesWaiting`). */
export interface HeldMessage { requestId: string; from: string; to: string; name: string; box: string; at: number; away: boolean; upSince?: number }

/** An hour after a box came up and stayed up, a message the server still keeps for it is a fault: a box that is up takes it in seconds. */
export const HELD_AFTER_UP_MS = 3600_000;

/** The kept agent messages whose box has been up without a break for `HELD_AFTER_UP_MS` since the later of the send and the box's up. */
export function heldTooLong(waiting: readonly HeldMessage[], now: number): HeldMessage[] {
  return waiting.filter(m => !m.away && m.upSince !== undefined && now - Math.max(m.at, m.upSince) > HELD_AFTER_UP_MS);
}

/** The agent messages the server keeps for a box (GET /api/agent-messages), or null when the read failed. */
export async function readHeldMessages(base: string): Promise<HeldMessage[] | null> {
  try {
    const res = await fetch(new URL("/api/agent-messages", base));
    return res.ok ? ((await res.json()) as { waiting: HeldMessage[] }).waiting : null;
  } catch {
    return null;
  }
}

/** One finished Meilisearch task as GET /tasks lists it. */
export interface MeiliTaskRow { batchUid: number | null; type: string; startedAt: string | null; finishedAt: string | null; details?: { receivedDocuments?: number } }

/** The minutes of each UTC hour Meilisearch spent indexing, with the documents it took, busiest first. */
export interface IndexBusy { hours: { hour: string; busyMin: number; docs: number }[] }

/**
 * Meilisearch's busy minutes by hour from its finished tasks: each batch once, its run split across the hours it spans. From 15:00Z to
 * 21:00Z 12-04 it indexed 43 to 53 min of each hour at about 2 cores, and no number of the duty showed it (p581).
 */
export function indexBusy(tasks: readonly MeiliTaskRow[], from: number, to: number): IndexBusy {
  const hours = new Map<number, { ms: number; docs: number }>();
  const batches = new Set<number>();
  for (const task of tasks) {
    if (!task.startedAt || !task.finishedAt) continue;
    const start = Math.max(Date.parse(task.startedAt), from);
    const end = Math.min(Date.parse(task.finishedAt), to);
    const first = Math.floor(start / 3600_000) * 3600_000;
    const row = hours.get(first) ?? { ms: 0, docs: 0 };
    row.docs += task.details?.receivedDocuments ?? 0;
    hours.set(first, row);
    if (end <= start || (task.batchUid !== null && batches.has(task.batchUid))) continue;
    if (task.batchUid !== null) batches.add(task.batchUid);
    for (let hour = first; hour < end; hour += 3600_000) {
      const spent = hours.get(hour) ?? { ms: 0, docs: 0 };
      spent.ms += Math.min(end, hour + 3600_000) - Math.max(start, hour);
      hours.set(hour, spent);
    }
  }
  return {
    hours: [...hours].map(([hour, row]) => ({ hour: new Date(hour).toISOString().slice(0, 13) + "Z", busyMin: Math.round(row.ms / 6000) / 10, docs: row.docs }))
      .sort((a, b) => b.busyMin - a.busyMin),
  };
}

/** Meilisearch's finished tasks of the window, read with the key the server uses, or null when the read failed. */
export async function readIndexBusy(now: number, windowMs: number, env = process.env): Promise<IndexBusy | null> {
  try {
    const url = env.APPS_CHAT_MEILI_URL ?? "http://127.0.0.1:7700";
    const key = readFileSync(resolve(env.APPS_CHAT_MEILI_KEY_FILE ?? join(homedir(), ".config/meilisearch/master.key")), "utf8").trim();
    const tasks: MeiliTaskRow[] = [];
    for (let from: number | null | undefined; from !== null;) {
      const res = await fetch(new URL(`/tasks?statuses=succeeded,failed&limit=1000&afterFinishedAt=${new Date(now - windowMs).toISOString()}${from === undefined ? "" : `&from=${from}`}`, url),
        { headers: { authorization: `Bearer ${key}` } });
      if (!res.ok) return null;
      const page = await res.json() as { results: MeiliTaskRow[]; next: number | null };
      tasks.push(...page.results.filter(task => task.type.startsWith("document")));
      from = page.next;
    }
    return indexBusy(tasks, now - windowMs, now);
  } catch {
    return null;
  }
}

/** The fewest minutes a server has run for its count to say a rate: a new server sends each page its rows again in its first minute. */
const PAGE_EVENTS_MINUTES = 10;

/**
 * `restarts` are the service's restart and hand-over times (readRestarts). The owner's tailnet calls that failed within 20 s of one count in
 * failed_sends_24h beside his Not delivered sends, each as a restart_hit row: on 11-22 his page logged 152 failed calls within 20 s of a
 * restart, across 32 of 94 restarts, mostly GET /api/later ('TypeError: Load failed'), and no metric counted them.
 */
/**
 * The helper's output; `n` is the count of request log lines it read in the window. The lights are his slowest route's p90 (the headline),
 * the thread open p90 (`openPaints`, his click to the rows on screen), the ⌘K search p90 and his typing delay p90 (`typingDelay`), one headline
 * and 3 lights (c133); a speed with no call, estimate or probe to read is amber, and so is a window with no open or no key of his. His failed calls and, with `pageEvents` (the answer of GET
 * /api/debug/events, null when it did not read, none in a replay), the JSON text a minute the server sent every open page since its start,
 * are metrics with flagged rows and never a light; each failed send of his and each restart hit is a flagged row with `color: "red"`.
 */
export function apiSpeed(dir: string, now: number, windowMs: number, probes: readonly Probe[] = [], restarts: readonly number[] = [], pageEvents?: PageEventsReport | null,
  log: readonly string[] = readLog(dir, now, Math.max(windowMs, LOOKBACK_MS)), searchIndex?: IndexBusy | null, waiting?: readonly HeldMessage[] | null) {
  const all = readTimings(dir, now, Math.max(windowMs, LOOKBACK_MS), log);
  const timings = all.filter(t => t.at >= now - windowMs);
  const before = ownBefore(all, now - windowMs);
  const speeds = routeSpeeds(timings);
  const net = ownerNetwork(timings);
  const probed = (route: string): OwnerSpeed | undefined => {
    const probe = probes.find(p => p.route === route);
    return probe && probeSpeed(probe, net);
  };
  const speedOf = (route: string): OwnerSpeed | undefined => ownerSpeed(speeds, route, net, before) ?? probed(route);
  const failed = failedSends(timings);
  const owners = failed.filter(t => !fromBox(t));
  const walks = failed.filter(fromBox);
  const counted = new Set(owners);
  const hits = restartHits(restarts, timings).filter(hit => !counted.has(hit.line));
  // The headline reads the routes he called in the window, so a wait leaves it 24 h after he made it.
  const slowest = speeds.filter(s => s.src === "tailnet").flatMap(s => speedOf(s.route) ?? []).sort((a, b) => b.p90 - a.p90).slice(0, 3);
  const walkSlowest = speeds.filter(s => s.src === "client").slice(0, 3);
  const [search, messages, replies, send] = [ROUTES.search, ROUTES.messages, ROUTES.replies, ROUTES.send].map(speedOf);
  const metrics: Record<string, number> = {};
  if (slowest.length) metrics.slowest_api_p90_ms = slowest[0]!.p90;
  if (search) metrics.search_p90_ms = search.p90;
  // The server call he waited for on the same lines of his the search light reads, as the light read it before p488; no light shows it (c133).
  const ownSearches = ownBefore(timings, Infinity).filter(t => `${t.m} ${t.r}` === ROUTES.search);
  const searchLines = search?.speed.src !== "tailnet" ? []
    : ownSearches.length ? ownSearches : before.filter(t => `${t.m} ${t.r}` === ROUTES.search).sort((a, b) => a.at - b.at).slice(-FILL_CALLS);
  if (searchLines.length) metrics.search_call_p90_ms = percentile(searchLines.map(callWaitOf).sort((a, b) => a - b), 0.9);
  const firstRowsNote = searchLines.length
    ? `; ${searchLines.filter(t => t.firstRows !== undefined).length} of them carry firstRows, his key to the first rows on his page, and the rest count the call's ms` : "";
  if (messages) metrics.thread_open_p90_ms_messages = messages.p90;
  if (replies) metrics.thread_open_p90_ms_replies = replies.p90;
  if (messages || replies) metrics.thread_open_call_p90_ms = Math.max(messages?.p90 ?? 0, replies?.p90 ?? 0);
  if (send) metrics.send_p90_ms = send.p90;
  metrics.failed_sends_24h = owners.length + hits.length;
  // Each start or hand-over of the server reloads his open page. Releases join one every 30 min since p550, so a day holds about 48 at
  // most; the card's lights are full (c133), so the count stays here.
  metrics.restarts_24h = restarts.filter(at => at > now - windowMs && at <= now).length;
  const sent = pageEvents?.total;
  if (sent) {
    metrics.idle_page_kb_per_min = sent.kbPerMin;
    metrics.idle_page_events_per_min = sent.eventsPerMin;
  }
  // Meilisearch's busiest hour has no light (c133); over its target it is a red flagged row, and a failed read is one that says not measured.
  const busiest = searchIndex?.hours[0];
  if (busiest) metrics.search_index_busy_min_max_hour = busiest.busyMin;
  const late = timings.filter(t => t.src === "server" && (t.late ?? 0) > 0);
  /** The server line the route's slowest wait of the owner's began behind, when a loop stall explains at least half of it. */
  const frozenOn = (route: string): RequestTiming | undefined => {
    const slowestWait = ownSlowest(timings, route);
    return slowestWait && frozenBehind(slowestWait, late);
  };
  const freezes = loopFreezes(timings, restarts);
  const inputs = readInputDelays(dir, now, windowMs, log);
  const typing = typingDelay(inputs);
  const opens = openPaints(inputs);
  if (opens.p90 !== undefined) metrics.thread_open_p90_ms = opens.p90;
  metrics.thread_opens = opens.count;
  const loads = pageLoads(inputs);
  if (loads.p90 !== undefined) metrics.page_load_p90_ms = loads.p90;
  metrics.page_loads = loads.count;
  if (typing.p90 !== undefined) metrics.typing_p90_ms = typing.p90;
  metrics.typing_keys = typing.keys;
  if (typing.slowFramesPerMin !== undefined) metrics.scroll_slow_frames_per_min = typing.slowFramesPerMin;
  // A failed send of his reads first, red, in his words, and the wait moves into the headline's target text; the label stays, so the
  // card's bars of past runs still find the headline by it (duty-view.ts lightRows).
  const wait = light("slowest api p90", metrics.slowest_api_p90_ms, "<=", TARGETS.slowestMs, " ms");
  const failedCount = metrics.failed_sends_24h;
  const headline = failedCount > 0 ? { ...wait, value: `${failedCount} of your sends failed`, target: `${wait.target}; the wait reads ${wait.value}`, color: "red" as const } : wait;
  return {
    lights: [
      headline,
      light("thread open p90", metrics.thread_open_p90_ms, "<=", TARGETS.threadOpenMs, " ms", opens.count),
      light("⌘K search p90", metrics.search_p90_ms, "<=", TARGETS.searchMs, " ms"),
      light("his typing delay p90", metrics.typing_p90_ms, "<=", TARGETS.typingMs, " ms", typing.keys),
    ],
    n: timings.length,
    metrics,
    slowest,
    metricSources: Object.fromEntries([
      ...Object.entries({ slowest: slowest[0], search, messages, replies, send }).flatMap(([key, speed]) => (speed ? [[key, `${speed.route}: ${speed.source}${key === "search" ? firstRowsNote : ""}`]] : [])),
      ["threadOpen", `the owner's devices, ${opens.count} opens from his click or key to their rows on screen, ${opens.kept} drawn from the page's kept copy and ${
        opens.server} after the server answered, by kind ${JSON.stringify(opens.rooms)}${opens.max === undefined ? "" : `, the worst ${opens.max} ms`}; thread_open_call_p90_ms is the larger call p90 of messages and replies`],
      ["pageLoad", `the owner's devices, ${loads.count} page loads from the navigation's start to the rows of the room they showed, ${loads.fetched} of them fetched some of the page's own files rather than taking all from the browser's cache${loads.max === undefined ? "" : `, the worst ${loads.max} ms`}${loads.split ? `; p50 ms of each part over ${loads.split.loads} loads with marks: html ${loads.split.html}, files ${loads.split.files}, bundle run ${loads.split.run}, kept pages ${loads.split.kept}, mount ${loads.split.mount}, to paint ${loads.split.paint}` : ""}`],
      ["typing", `the owner's devices, ${typing.keys} keys in ${typing.minutes} minutes of the composer, by timing form ${JSON.stringify(typing.forms)} and engine ${JSON.stringify(typing.engines)}${typing.max === undefined ? "" : `, the worst ${typing.max} ms`}; scroll frames over 50 ms a minute over his ${typing.scrollMinutes} minutes of scrolling${typing.split ? `; ${typing.split}` : ""}${typing.text ? `; ${typing.text}` : ""}`],
    ]),
    network: net,
    routes: speeds,
    flagged: [
      ...[...owners.map(t => ["failed_send", t] as const), ...walks.map(t => ["walk_failed_send", t] as const)].map(([kind, t]) => ({
        kind, sig: `${who(t)}:${t.m} ${t.r}:${t.s}`, ...(kind === "failed_send" ? { color: "red" as const } : {}),
        excerpt: `${new Date(t.at).toISOString()} ${t.m} ${t.p} ${t.s ? `answered ${t.s}` : "never reached the server"} (${who(t)}${t.shown ? ", Not delivered after the page's tries" : ""}): ${t.err ?? "no reason logged"}`,
      })),
      ...hits.map(({ line: t, restart }) => ({
        kind: "restart_hit", sig: `restart:${t.m} ${t.r}:${t.s}`, color: "red" as const,
        excerpt: `${new Date(t.at).toISOString()} ${t.m} ${t.p} ${t.s ? `answered ${t.s}` : "never reached the server"} on the owner's page, logged ${Math.round((t.at - restart) / 100) / 10} s after the apps/chat restart or hand-over at ${new Date(restart).toISOString()}: ${t.err ?? "no reason logged"}`,
      })),
      ...(pageEvents && sent && sent.minutes >= PAGE_EVENTS_MINUTES && sent.kbPerMin > TARGETS.idlePageKbPerMin ? [{
        kind: "idle_page_events", sig: "idle_page_events",
        excerpt: `the server sent every open page ${sent.kbPerMin} KB and ${sent.eventsPerMin} events a minute over its ${sent.minutes} minutes, a page that watches no room too; by type since the start: ${
          pageEvents.byType.slice(0, 5).map(row => `${row.type} ${row.kb} KB in ${row.events} events`).join(", ")}`,
      }] : []),
      ...(searchIndex === null ? [{ kind: "search_index_not_measured", sig: "search_index_busy", excerpt: "Meilisearch's task list did not read, so the minutes it spent indexing each hour are not measured" }]
        : busiest && busiest.busyMin > TARGETS.indexBusyMinPerHour ? [{
          kind: "search_index_busy", sig: "search_index_busy", color: "red" as const,
          excerpt: `Meilisearch indexed ${busiest.busyMin} min of the hour from ${busiest.hour} (${busiest.docs} documents), over the ${TARGETS.indexBusyMinPerHour} min target; ${
            searchIndex!.hours.filter(h => h.busyMin > TARGETS.indexBusyMinPerHour).length} of ${searchIndex!.hours.length} hours passed it`,
        }] : []),
      ...(waiting === null ? [{ kind: "held_messages_not_measured", sig: "agent_message_held", excerpt: "GET /api/agent-messages did not read, so agent messages held for a box are not measured" }]
        : heldTooLong(waiting ?? [], now).map(m => ({
          kind: "agent_message_held", sig: `agent_message_held:${m.requestId}`, color: "red" as const,
          excerpt: `an agent message from ${m.from} to ${m.name} (${m.to}) on ${m.box}, kept since ${new Date(m.at).toISOString()}, still waits ${
            Math.round((now - Math.max(m.at, m.upSince!)) / 60_000)} min after ${m.box} came up at ${new Date(m.upSince!).toISOString()} and stayed up; read the outbox lines of ${m.requestId} in the server log`,
        }))),
      ...probes.flatMap(p => ("error" in p ? [{ kind: "probe_failed", sig: `probe:${p.route}`, excerpt: `${p.route} has no value: a probe from the box at ${new Date(p.at).toISOString()} failed: ${p.error}` }] : [])),
      ...slowest.map(o => ({ kind: "slow_api", sig: `${o.speed.src}:${o.route}`, excerpt: slowExcerpt(o, frozenOn(o.route)) })),
      ...slowCalls(timings, route => speedOf(route)?.p90).map(({ line: t, count }) => ({ line: t, count, frozen: frozenBehind(t, late) })).map(({ line: t, count, frozen }) => ({
        kind: "slow_call", sig: `slow_call:${t.m} ${t.r}`,
        excerpt: `${new Date(t.at).toISOString()} ${t.m} ${t.p} waited ${waitOf(t)} ms on the owner's page${t.net === undefined ? "" : `, ${t.net} ms of it on the network`}, above the p90 of ${
          speedOf(`${t.m} ${t.r}`)?.p90 ?? 0} ms its route reads${count > 1 ? `; ${count} of his waits on this route in the window passed ${SLOW_CALL_MS} ms` : ""}${frozen ? `; ${stoodStill(frozen)}` : ""}`,
      })),
      ...(freezes ? [{
        kind: "loop_freeze", sig: "loop_freeze",
        excerpt: `a handler began over ${LOOP_FREEZE_MS} ms behind a stall of the server's loop in ${freezes.seconds} seconds of the window${
          freezes.afterStart ? `, and in ${freezes.afterStart} more within ${AFTER_START_MS / 1000} s after a start of the server, which are left out` : ""}; the worst was ${
          Math.round(freezes.worst.late ?? 0)} ms at ${new Date(freezes.worst.at - freezes.worst.ms).toISOString()} before ${freezes.worst.m} ${freezes.worst.p}${ranIn(freezes.worst)}; ${
          freezes.onSecond} of the ${freezes.seconds} fall on second ${freezes.second} of a minute`,
      }] : []),
      ...walkSlowest.map(s => ({ kind: "walk_slow_api", sig: `${s.src}:${s.route}`, excerpt: finding(s) })),
    ],
  };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { "data-dir": { type: "string" }, hours: { type: "string" }, server: { type: "string" }, now: { type: "string" } } });
  const dir = resolve(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"));
  const base = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const now = values.now ? Date.parse(values.now) : Date.now();
  const windowMs = Number(values.hours ?? 24) * 3600_000;
  const log = readLog(dir, now, Math.max(windowMs, LOOKBACK_MS));
  const all = readTimings(dir, now, Math.max(windowMs, LOOKBACK_MS), log);
  const timings = all.filter(t => t.at >= now - windowMs);
  const probes = values.now ? [] : await probeRoutes(base, unmeasured(routeSpeeds(timings), ownBefore(all, now - windowMs)), timings);
  const pageEvents = values.now ? undefined : await readPageEvents(base);
  const searchIndex = values.now ? undefined : await readIndexBusy(now, windowMs);
  const held = values.now ? undefined : await readHeldMessages(base);
  const json = JSON.stringify(apiSpeed(dir, now, windowMs, probes, readRestarts(now - windowMs - RESTART_WINDOW_MS), pageEvents, log, searchIndex, held), null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
