/**
 * The owner's own typing and scrolling delay, measured on his page and posted once a minute to POST /api/timings as `input`, which the
 * server writes to the request log (server/request-log.ts `inputDelays`) and the speed duty reads as "his typing delay p90"
 * (scripts/duties/api-speed.ts). On 12-01 he asked "why is typing/scrolling often laggy" (#sw-factory-build p292), and the only numbers
 * were a rig's WebKit on a loaded Linux box with CPU painting, not his Mac app's WKWebView.
 *
 * A key in the composer counts from its keydown's `timeStamp` until the task after the next frame, a requestAnimationFrame and then a
 * MessageChannel post, which runs after that frame's paint. Where the engine has Event Timing (`form: "event"`), a key whose entry came, one
 * of 16 ms or more, takes the entry's duration, which ends at the frame's presentation; the rest keep the frame measure (`form: "raf"`).
 * Where Event Timing runs, each key also splits its entries into the wait before our handlers, our handlers and the rest until the frame's
 * presentation (`KeySplit`), and keys typed in the ⌘K box and in other search or filter fields get the same split apart from the
 * composer's, as controls on the same page. Each composer key with an entry also splits that rest (`FrameSplit`) at the first frame
 * the page stamped after its handlers: the wait for that frame, the page's own render work until the task after the frame, and the
 * browser's present after it; in Chrome a long animation frame of 50 ms or more names the key's frame. A minute also stamps about 20 frames to read the display's frame time. On 12-02 his Chrome posted a key p90 of
 * 56 ms in a page 4 minutes old, every value a multiple of 8 ms, and nothing said which part of a key it was.
 * Each composer key whose text changed also counts, with no threshold, from its keydown to the frame after its text changed (`TextKind`),
 * apart for an input method's text, since in his Mac app on 12-02 a Korean key's input entry joined the key before it and read about the
 * time between two keys (keySplit ms p90 129 ms in the minute he typed most of p240 and p243, 24 to 48 ms in his other minutes).
 * A scroll of a message list runs from its first wheel, touchmove or scroll event until 150 ms pass with none, and stamps every frame in it.
 * While a minute is open, a 100 ms timer counts the main thread's gaps over 50 ms; WebKit has no longtask entries.
 *
 * An open of a room, DM, thread or reply panel counts from the click or key that changed the address, or from the hashchange when no click
 * or key came since the last address change while the window had focus, such as a notification's open. It ends in the first task after the
 * frame whose list of that room or panel no longer shows Loading: a user-blocking `scheduler.postTask` where the engine has one, else the
 * MessageChannel task a key's frame measure takes. The open says whether that list ever showed
 * Loading (`server`) or drew from the page's kept copy at once (`kept`), and how many of its ms the page was hidden. The speed duty's
 * "thread open p90" light reads it (api-speed.ts `openPaints`): before p505 that light counted every refresh behind a kept page as 0 ms,
 * and on 12-01 it read 0 ms over 66 opens, 63 of them such refreshes.
 *
 * A page load that shows a room is an open too (`load: true`), timed from the navigation's start, performance's time origin, so the speed
 * duty reads his first screens apart from his opens (api-speed.ts `pageLoads`). It names in `files` the bytes of the page's own /assets/
 * files it fetched, 0 when the browser's cache held all of them. On 12-02 a fresh profile took 4.9 to 6.5 s to its first rows at 2.5
 * Mbit/s and a 300 ms round trip, and 1.1 to 2.5 s with the files cached (~/work/p486-first-screen/summary.md), and no log held his.
 */

import { MESSAGES_VIEWS, parseHash } from "./router.svelte";

const COMPOSER = "[data-testid=composer-input]";
/** The control keys: a search or filter field (ui/SearchField.svelte) on the same page as the composer, the ⌘K box timed apart (`CMDK`). */
const CONTROL = "input[type=search]";
/** The ⌘K box's palette (pages/search/SearchDialog.svelte), whose field runs our search script on each key. */
const CMDK = "[data-search-palette]";
/** Frames the page stamps once a minute to read the display's frame time. */
const FRAME_SAMPLES = 21;
/**
 * A key this soon after an open's rows painted may wait behind Timeline's draw of the history above them, one timer task of 51 to 353 ms
 * in Chromium after a kept channel's rows show (the speed check's kept room job, 12-02), so the minute counts such keys apart.
 */
const AFTER_OPEN_MS = 1000;
const LIST = "[data-testid=timeline]";
const THREAD = "[data-testid=thread-pane]";
const SCROLL_END_MS = 150;
/** A frame or a main-thread gap this long is one the owner can see: three missed frames at 60 Hz. */
const SLOW_MS = 50;
const TICK_MS = 100;
/** The input types a key does not type: a paste, a drop, a link, a format or an undo, which the toolbar and the mouse make too. */
const NOT_TYPED = /Paste|Drop|Link|Yank|^format|^history/;

export type RoomKind = "channel" | "dm" | "thread" | "other";

/**
 * One open, as `OpenPaint` in server/request-log.ts reads it: its ms, what it opened, where its rows came from and its hidden ms, and for a
 * page load `load` and the bytes of its own files it fetched. `after` is the ms of the MessageChannel task after the same frame when a
 * task the page set in that frame ran before it, the end every open had before 12-02.
 */
export type OpenPaint = { ms: number; room: RoomKind; drew: "kept" | "server"; hid?: number; load?: true; files?: number; marks?: LoadMarks; after?: number };

/**
 * Where a page load's time went, each mark in ms from the navigation's start: the HTML's last byte (`html`), the last byte of the page's own
 * /assets/ files (`files`), main.ts's first line after the bundle ran (`main`), the kept pages read from IndexedDB (`kept`) and the mount
 * (`mount`). On 12-02 his Mac app's release reloads took 1.0 to 3.6 s and no line said which part (~/work/d2-page-load/summary.md).
 */
export type LoadMarks = { html: number; files: number; main: number; kept: number; mount: number } & Partial<LoadWire>;

/**
 * How the HTML's own request spent its time, each in ms from the navigation's start: the DNS answer (`dns`), the TCP connection
 * (`tcp`), the TLS handshake (`tls`) and the first byte (`first`). A load on a kept connection reads all four near 0. On 12-02 his phone's
 * cold load took 2,543 ms to the HTML's last byte, about 7 round trips, and no mark said where (~/work/d2-page-load/summary.md).
 */
export type LoadWire = { dns: number; tcp: number; tls: number; first: number };

const markAt = (name: string): number => Math.round(performance.getEntriesByName(name, "mark")[0]?.startTime ?? 0);

function loadMarks(): LoadMarks {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const files = performance.getEntriesByType("resource").filter(entry => new URL(entry.name, location.href).pathname.startsWith("/assets/"));
  return {
    ...(nav ? { dns: Math.round(nav.domainLookupEnd), tcp: Math.round(nav.secureConnectionStart || nav.connectEnd), tls: Math.round(nav.connectEnd), first: Math.round(nav.responseStart) } : {}),
    html: Math.round(nav?.responseEnd ?? 0), files: Math.round(Math.max(0, ...files.map(entry => (entry as PerformanceResourceTiming).responseEnd))),
    main: markAt("main"), kept: markAt("main:kept"), mount: markAt("main:mount"),
  };
}

/**
 * The body bytes the page fetched of its own /assets/ files so far, from Resource Timing: 0 when the browser's cache held every one. A file
 * counts its encoded body only when some bytes crossed the network, since WebKit 27.2 gave a cached module a 300 B transferSize with no body
 * and Chromium gives a cached file its body size with a transferSize of 0 (~/work/p486-first-screen/rig, 12-02).
 */
const fetchedFiles = (): number => Math.round(performance.getEntriesByType("resource").reduce((sum, entry) => {
  const timing = entry as PerformanceResourceTiming;
  return sum + (new URL(entry.name, location.href).pathname.startsWith("/assets/") && timing.transferSize > 0 ? timing.encodedBodySize || 0 : 0);
}, 0));

/** One minute in which the owner typed or scrolled, as the page posts it (server/request-log.ts `InputDelay` reads it). */
export type InputMinute = {
  id: string;
  /** Each key's delay in ms, in the order typed. */
  keyMs: number[];
  /** Frames stamped while a scroll ran, how many took over SLOW_MS, their ms together and the longest. */
  frames: number;
  slowFrames: number;
  slowMs: number;
  frameMax: number;
  /** Gaps of the 100 ms timer over SLOW_MS while the minute was open, and the longest. */
  gaps: number;
  gapMax: number;
  /** Hours since the page loaded. */
  ageH: number;
  room: RoomKind;
  page: "visible" | "hidden";
  engine: "webkit" | "chromium" | "other";
  tauri: boolean;
  /** A page whose main pointer is a finger, such as his phone's; a mouse page has no field. His loads came only as "chromium", so a phone load and a desktop Chrome load could not be told apart on 12-03. */
  touch?: true;
  form: "event" | "raf";
  /** The opens whose rows painted in this minute; a minute with none leaves the field out. */
  opens?: OpenPaint[];
  /**
   * Where Event Timing runs, the parts of the composer keys (`KeySplit`), and as controls on the same page those of the keys typed in the
   * ⌘K box, which runs about 18 ms of our script a key in the box's Chrome, and in a search or filter field elsewhere.
   */
  keySplit?: KeySplit;
  cmdkSplit?: KeySplit;
  ctlSplit?: KeySplit;
  /** The median gap of about 20 requestAnimationFrame callbacks stamped in this minute while the page was visible: 17 at 60 Hz, 8 at 120 Hz. */
  frameMs?: number;
  /** The composer keys typed within AFTER_OPEN_MS after an open's rows painted, and the p90 of their `keyMs`; a minute with none has no field. */
  afterOpen?: { keys: number; p90: number };
  /**
   * The composer keys whose text changed, apart by kind (`TextKind`): `plain` for text the key typed itself, `ime` for an input method's
   * text, such as a Korean syllable while it is being composed. A minute with no such key has no field, and one with no key of a kind leaves
   * that kind out.
   */
  textKeys?: { plain?: TextKind; ime?: TextKind };
  /** Where Event Timing runs, the composer keys' `toFrame` split at the page's own frame (`FrameSplit`); a minute with no such key has no field. */
  frameSplit?: FrameSplit;
};

/**
 * The composer keys whose Event Timing entries and a frame the page stamped after their handlers both came, each key's time from its
 * last handler's end to the frame's presentation in three parts, as p50 and p90: `toStart` until the requestAnimationFrame callback of the
 * first frame that started after the handlers, `render` from that callback to the first task after the frame (a user-blocking
 * `scheduler.postTask` where the engine has one, else a MessageChannel post), which is our style, layout, paint and the other rAF
 * callbacks on the main thread, and `present` from that task to the entry's presentation end, the browser's raster, composite and
 * display. An entry's duration is rounded to 8 ms, so `present` is too, and a page's rAF callback set before ours counts in `toStart`.
 * On 12-02 his Chrome's `toFrame` read 40/53 ms and nothing said whose part it was. `loaf` counts the keys whose frame was a long
 * animation frame (Chrome, 50 ms or more) and the p90 of those frames' whole, render and style-and-layout ms.
 */
export type FrameSplit = { keys: number; toStart: Pair; render: Pair; present: Pair; loaf?: { keys: number; duration: number; render: number; style: number } };

/**
 * The composer keys of one kind whose text changed in a minute, with no Event Timing threshold. `ms` runs from the keydown's timeStamp to
 * the frame that drew the key's last text change: the end of the change's input entry when one came, which is 16 ms or more, else the
 * requestAnimationFrame callback of the next frame. A MessageChannel task after that frame waited behind the page's other tasks: on a
 * loaded box on 12-02 it read 276 ms p50 where the keydown entries read 190. `gap` runs from the keydown's timeStamp to that input event's timeStamp. `late` counts the keys whose gap passed
 * SLOW_MS, and `first` the keys whose text reached the page before their keydown did, which WebKit on the Mac does for an input method.
 * `k229` counts the keys whose keydown had keyCode 229, an input method's, and `later` the keys whose keydown's timeStamp came after their
 * text's input event's, which would mean the keydown was stamped when it reached the page rather than when he pressed it.
 */
export type TextKind = { keys: number; ms: Pair; gap: Pair; late: number; first: number; k229: number; later: number };

/** A p50 and a p90 in whole ms. */
export type Pair = [number, number];

/**
 * One minute of keys, each split over its Event Timing entries for keydown, keypress, beforeinput and input, the way web-vitals splits an
 * interaction: `wait` from the keydown to the first handler of ours, `handlers` the time all their handlers ran, the input event's Svelte
 * flush included, `toFrame` from the last handler's end to the frame's presentation, and `ms` from the keydown to that frame. An entry comes
 * only at 16 ms or more, so `none` counts the keys with none, which the pairs leave out, and `types` the event type of each key's longest entry.
 */
export type KeySplit = { keys: number; none: number; ms?: Pair; wait?: Pair; handlers?: Pair; toFrame?: Pair; types: Record<string, number> };

/** Where a key was typed: the composer, the ⌘K box, or another search or filter field. */
type Field = "composer" | "cmdk" | "filter";
/** One Event Timing entry of a key, as `PerformanceEventTiming` gives it. */
type Seen = { name: string; start: number; processingStart: number; processingEnd: number; duration: number };
/** A key; `ime` marks a keydown with keyCode 229, one an input method took. */
type Key = { field: Field; stamp: number; at: number; index?: number; entries: Seen[]; afterOpen?: true; ime?: true };
/**
 * One text change of a field, its input event: the event's timeStamp and its beforeinput's, whether an input method made it, the key it
 * belongs to once known, the time of the next frame's requestAnimationFrame callback, and whether it came before its key's keydown.
 */
type Change = { field: Field; stamp: number; at: number; before?: number; ime: boolean; key?: Key; frameAt?: number; first?: true };
/** A frame the page stamped after a composer key or text change: its rAF callback's time and the time of the first task after it. */
type Stamp = { raf: number; after: number };
/** A long animation frame's start, end, render start and style-and-layout start, as `PerformanceLongAnimationFrameTiming` gives them. */
type Loaf = { start: number; end: number; renderStart: number; styleStart: number };
/** An Event Timing entry with the interactionId the spec gives it, which TypeScript's DOM types still leave out. */
type EventEntry = PerformanceEventTiming & { interactionId?: number };

type Minute = {
  keyMs: number[];
  /** Each key's index in `keyMs` by its event's timeStamp, which an Event Timing entry's startTime repeats. */
  byStamp: Map<number, Key>;
  /** Each key by the interactionId of its keydown entry, which an engine may give its keypress too. */
  byInteraction: Map<number, Key>;
  keys: Key[];
  /** The last key of each field. */
  last: Partial<Record<Field, Key>>;
  /** The text changes of the minute, and in WebKit an input method's changes that wait for their keydown, by field. */
  changes: Change[];
  held: Partial<Record<Field, Change[]>>;
  /** The timeStamp of each field's beforeinput whose input has not come yet. */
  beforeStamp: Partial<Record<Field, number>>;
  /** The beforeinput and input entries by their startTime, which the event's timeStamp repeats, joined to their keys when the minute closes. */
  textEntries: Map<number, Seen[]>;
  /** The frames stamped after composer keys and text changes, and the long animation frames, in the order they came. */
  stamps: Stamp[];
  loafs: Loaf[];
  frameMs?: number;
  frames: number;
  slowFrames: number;
  slowMs: number;
  frameMax: number;
  gaps: number;
  gapMax: number;
  rooms: Map<RoomKind, number>;
  page: "visible" | "hidden";
  opens: OpenPaint[];
};

const freshMinute = (): Minute => ({ keyMs: [], byStamp: new Map(), byInteraction: new Map(), keys: [], last: {}, changes: [], held: {}, beforeStamp: {}, textEntries: new Map(), stamps: [], loafs: [], frames: 0, slowFrames: 0, slowMs: 0, frameMax: 0, gaps: 0, gapMax: 0, rooms: new Map(), page: "visible", opens: [] });

/**
 * The engine from a feature only it has, since a user agent string can name another: Chromium alone takes `-webkit-app-region`, and WebKit
 * on the Mac and iOS alone has GestureEvent. Playwright WebKit 27.2 and the box's Chrome 155 both answered so on 12-01.
 */
const engineOf = (): InputMinute["engine"] => (CSS.supports("-webkit-app-region", "drag") ? "chromium" : "GestureEvent" in window ? "webkit" : "other");

function roomOf(target: Element): RoomKind {
  if (target.closest(THREAD)) return "thread";
  const id = /^#\/c\/([^/?]+)/.exec(location.hash)?.[1] ?? "";
  return id.startsWith("dm_") ? "dm" : id.startsWith("ch_") ? "channel" : "other";
}

/** The field a key or input event's target is in, or none for a target the page does not time. */
function fieldOf(target: Element): Field | undefined {
  if (target.closest(COMPOSER)) return "composer";
  if (!target.matches(CONTROL)) return undefined;
  return target.closest(CMDK) ? "cmdk" : "filter";
}

const seenOf = (entry: PerformanceEventTiming): Seen => ({ name: entry.name, start: entry.startTime, processingStart: entry.processingStart, processingEnd: entry.processingEnd, duration: entry.duration });

/** Adds an entry to its key once; a keyup is a later frame of its own, so it stays out. */
function keep(key: Key, entry: Seen): void {
  if (entry.name === "keyup" || key.entries.some(seen => seen.name === entry.name && seen.start === entry.start)) return;
  key.entries.push(entry);
}

/**
 * Joins each text change still held for its keydown to the field's last key, then hands every joined change's beforeinput and input
 * entries to its key, so a key's parts count the entries of its own text and never those of the key after it.
 */
function settle(done: Minute): void {
  for (const [field, held] of Object.entries(done.held) as [Field, Change[]][]) {
    for (const change of held) change.key = done.keys.findLast(key => key.field === field && key.at <= change.at);
  }
  done.held = {};
  for (const change of done.changes) {
    if (!change.key) continue;
    for (const stamp of [change.before, change.stamp]) for (const seen of stamp === undefined ? [] : done.textEntries.get(stamp) ?? []) keep(change.key, seen);
  }
}

/** The composer keys whose text changed, as `TextKind` by kind; a key whose last change's frame had not come when the minute closed stays out. */
function textKeysOf(done: Minute): Pick<InputMinute, "textKeys"> {
  const byKey = new Map<Key, Change[]>();
  for (const change of done.changes) if (change.key?.field === "composer") byKey.set(change.key, [...(byKey.get(change.key) ?? []), change]);
  type Row = { ms: number; gap: number; first: boolean; k229: boolean; later: boolean };
  const rows: Record<"plain" | "ime", Row[]> = { plain: [], ime: [] };
  for (const [key, changes] of byKey) {
    const last = changes.reduce((a, b) => (b.stamp > a.stamp ? b : a));
    const entryEnd = Math.max(0, ...(done.textEntries.get(last.stamp) ?? []).map(seen => seen.start + seen.duration));
    const end = entryEnd || last.frameAt;
    if (end === undefined) continue;
    rows[key.ime || changes.some(change => change.ime) ? "ime" : "plain"].push({
      ms: Math.max(0, end - key.stamp), gap: Math.max(0, last.stamp - key.stamp), first: changes.some(change => change.first), k229: !!key.ime, later: key.stamp > last.stamp,
    });
  }
  const kind = (all: Row[]): TextKind | undefined => (all.length ? {
    keys: all.length, ms: pair(all.map(row => row.ms))!, gap: pair(all.map(row => row.gap))!, late: all.filter(row => row.gap > SLOW_MS).length, first: all.filter(row => row.first).length,
    k229: all.filter(row => row.k229).length, later: all.filter(row => row.later).length,
  } : undefined);
  const [plain, ime] = [kind(rows.plain), kind(rows.ime)];
  return plain || ime ? { textKeys: { ...(plain ? { plain } : {}), ...(ime ? { ime } : {}) } } : {};
}

/** A key's parts over its entries, and the type of its longest entry, the first on a tie; none for a key with no entry. */
function partsOf(key: Key): { type: string; ms: number; wait: number; handlers: number; toFrame: number } | undefined {
  if (!key.entries.length) return undefined;
  const end = Math.max(...key.entries.map(seen => seen.start + seen.duration));
  const longest = key.entries.reduce((a, b) => (b.duration > a.duration ? b : a));
  return {
    type: longest.name, ms: end - key.stamp, wait: Math.max(0, Math.min(...key.entries.map(seen => seen.processingStart)) - key.stamp),
    handlers: key.entries.reduce((sum, seen) => sum + Math.max(0, seen.processingEnd - seen.processingStart), 0),
    toFrame: Math.max(0, end - Math.max(...key.entries.map(seen => seen.processingEnd))),
  };
}

/** The p50 and p90 of some ms, taken the way server/request-log.ts takes a minute's key p50 and p90. */
function pair(values: number[]): Pair | undefined {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => Math.round(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!);
  return [at(0.5), at(0.9)];
}

function splitOf(keys: Key[]): KeySplit | undefined {
  if (!keys.length) return undefined;
  const timed = keys.flatMap(key => partsOf(key) ?? []);
  const types: Record<string, number> = {};
  for (const one of timed) types[one.type] = (types[one.type] ?? 0) + 1;
  const parts = { ms: pair(timed.map(e => e.ms)), wait: pair(timed.map(e => e.wait)), handlers: pair(timed.map(e => e.handlers)), toFrame: pair(timed.map(e => e.toFrame)) };
  return { keys: keys.length, none: keys.length - timed.length, ...(timed.length ? parts : {}), types };
}

/** The p90 of some ms in whole ms. */
const p90 = (values: number[]): number => pair(values)![1];

/** The composer keys' `toFrame` split at the first frame stamped after each key's handlers (`FrameSplit`); none when no key has both. */
function frameSplitOf(done: Minute): Pick<InputMinute, "frameSplit"> {
  const rows: { toStart: number; render: number; present: number; loaf?: Loaf }[] = [];
  for (const key of done.keys) {
    if (key.field !== "composer" || !key.entries.length) continue;
    const handled = Math.max(...key.entries.map(seen => seen.processingEnd));
    const end = Math.max(...key.entries.map(seen => seen.start + seen.duration));
    const frame = done.stamps.find(stamp => stamp.raf >= handled);
    if (!frame || frame.raf >= end) continue;
    const loaf = done.loafs.find(one => one.start <= frame.raf && frame.raf <= one.end);
    rows.push({ toStart: frame.raf - handled, render: frame.after - frame.raf, present: Math.max(0, end - frame.after), ...(loaf ? { loaf } : {}) });
  }
  if (!rows.length) return {};
  const long = rows.flatMap(row => (row.loaf ? [row.loaf] : []));
  const loaf = long.length ? { loaf: {
    keys: long.length, duration: p90(long.map(one => one.end - one.start)), render: p90(long.map(one => (one.renderStart ? one.end - one.renderStart : 0))),
    style: p90(long.map(one => (one.styleStart ? one.end - one.styleStart : 0))),
  } } : {};
  return { frameSplit: { keys: rows.length, toStart: pair(rows.map(row => row.toStart))!, render: pair(rows.map(row => row.render))!, present: pair(rows.map(row => row.present))!, ...loaf } };
}

const busiestRoom = (minute: Minute): RoomKind => [...minute.rooms].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "other";

let started = false;

/** Starts the measuring once; main.ts calls it after the mount. `window.__inputDelayMinuteMs` shortens the minute for a spec. */
export function watchInputDelay(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  const minuteMs = (window as unknown as { __inputDelayMinuteMs?: number }).__inputDelayMinuteMs ?? 60_000;
  const pageName = Math.random().toString(36).slice(2, 10);
  const engine = engineOf();
  const tauri = "__TAURI_INTERNALS__" in window;
  const touch = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const eventTiming = typeof PerformanceObserver === "function" && (PerformanceObserver.supportedEntryTypes ?? []).includes("event");
  let count = 0;
  let minute: Minute | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let lastTick = 0;
  let lastInput = 0;
  let lastOpenPaint = Number.NEGATIVE_INFINITY;
  const unsent: InputMinute[] = [];

  const open = (): Minute => {
    if (minute) return minute;
    minute = freshMinute();
    flushTimer = setTimeout(() => flush(false), minuteMs);
    lastTick = performance.now();
    tickTimer = setInterval(tick, TICK_MS);
    sampleFrames(minute);
    return minute;
  };

  /** Stamps FRAME_SAMPLES frames and keeps their median gap on the minute, unless the page hid or the minute closed before the last one. */
  const sampleFrames = (sampled: Minute) => {
    if (document.visibilityState === "hidden") return;
    const stamps: number[] = [];
    const next = (at: number) => {
      if (minute !== sampled || document.visibilityState === "hidden") return;
      stamps.push(at);
      if (stamps.length < FRAME_SAMPLES) return void requestAnimationFrame(next);
      sampled.frameMs = pair(stamps.slice(1).map((stamp, n) => stamp - stamps[n]!))![0];
    };
    requestAnimationFrame(next);
  };

  const tick = () => {
    const now = performance.now();
    const gap = now - lastTick - TICK_MS;
    lastTick = now;
    if (!minute || document.visibilityState === "hidden" || gap <= SLOW_MS) return;
    minute.gaps++;
    minute.gapMax = Math.max(minute.gapMax, Math.round(gap));
  };

  const post = (beacon: boolean) => {
    if (!unsent.length) return;
    const lines = unsent.splice(0);
    const body = JSON.stringify({ input: lines });
    if (beacon && navigator.sendBeacon?.("/api/timings", new Blob([body], { type: "application/json" }))) return;
    void fetch("/api/timings", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true })
      .then(response => (response.status >= 500 ? unsent.unshift(...lines) : undefined), () => unsent.unshift(...lines));
  };

  const postWhenQuiet = () => {
    const wait = lastInput + 1000 - performance.now();
    if (wait > 0) return void setTimeout(postWhenQuiet, wait);
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => post(false), { timeout: 10_000 });
    else post(false);
  };

  const splits = (done: Minute): Pick<InputMinute, "keySplit" | "cmdkSplit" | "ctlSplit"> => {
    const of = (field: Field) => splitOf(done.keys.filter(key => key.field === field));
    const [keySplit, cmdkSplit, ctlSplit] = [of("composer"), of("cmdk"), of("filter")];
    return { ...(keySplit ? { keySplit } : {}), ...(cmdkSplit ? { cmdkSplit } : {}), ...(ctlSplit ? { ctlSplit } : {}) };
  };

  const afterOpenOf = (done: Minute): Pick<InputMinute, "afterOpen"> => {
    const ms = done.keys.flatMap(key => (key.afterOpen && key.index !== undefined && Number.isFinite(done.keyMs[key.index]) ? [done.keyMs[key.index]!] : []));
    return ms.length ? { afterOpen: { keys: ms.length, p90: pair(ms)![1] } } : {};
  };

  const flush = (leaving: boolean) => {
    clearTimeout(flushTimer);
    clearInterval(tickTimer);
    const done = minute;
    minute = undefined;
    if (!done) return;
    const keyMs = done.keyMs.filter(Number.isFinite);
    settle(done);
    if (keyMs.length || done.keys.length || done.frames || done.opens.length) {
      unsent.push({
        id: `${pageName}.${++count}`, keyMs, frames: done.frames, slowFrames: done.slowFrames, slowMs: Math.round(done.slowMs), frameMax: Math.round(done.frameMax),
        gaps: done.gaps, gapMax: done.gapMax, ageH: Math.round(performance.now() / 36_000) / 100, room: busiestRoom(done), page: done.page, engine, tauri, ...(touch ? { touch: true as const } : {}),
        form: eventTiming ? "event" : "raf", ...(done.opens.length ? { opens: done.opens } : {}),
        ...(eventTiming ? splits(done) : {}), ...(done.frameMs === undefined ? {} : { frameMs: done.frameMs }), ...afterOpenOf(done), ...textKeysOf(done),
        ...(eventTiming ? frameSplitOf(done) : {}),
      });
    }
    if (leaving) post(true);
    else postWhenQuiet();
  };

  let roomTarget: Element | undefined;
  let roomHash = "";
  let room: RoomKind = "other";
  const seen = (target: Element, now: number): Minute => {
    const current = open();
    if (target !== roomTarget || location.hash !== roomHash) {
      roomTarget = target;
      roomHash = location.hash;
      room = roomOf(target);
    }
    current.rooms.set(room, (current.rooms.get(room) ?? 0) + 1);
    current.page = document.visibilityState === "hidden" ? "hidden" : "visible";
    lastInput = now;
    return current;
  };

  type Waiting = { minute: Minute; index: number; at: number };
  let waiting: Waiting[] = [];
  const painted: Waiting[][] = [];
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    const now = performance.now();
    for (const key of painted.shift() ?? []) if (Number.isNaN(key.minute.keyMs[key.index])) key.minute.keyMs[key.index] = Math.round(now - key.at);
  };
  const frame = () => {
    painted.push(waiting);
    waiting = [];
    channel.port2.postMessage(0);
  };

  // A text change belongs to the key that typed it. In Chromium that is its field's last keydown, which ran before it. WebKit on the Mac
  // sends an input method's text to the page before the key's keydown (WebViewImpl::interpretKeyEvent calls setCompositionAsync, or
  // insertTextAsync for a committed syllable, while the input method handles the key, and sends the key after it; the
  // InputMethodUsesCorrectKeyEventOrder setting that changes this is off, and stays off for Korean 2-Set), and a key it types itself
  // inserts its text in the keydown's own task. So in WebKit each change waits for the next keydown of its field and joins whichever
  // keydown reached the page nearer in time to it: the one before, which typed it in its own task, or the one after, which the input
  // method sent right behind its text. Until 12-02 every change joined the last keydown, and from d9615daf3 an input method's change joined
  // the next keydown only when that keydown had keyCode 229 and a timeStamp no later than the change's; in his Mac app on 12-02 that still
  // joined 98 of 98 Korean keys to the key before (gap p50 141 ms, about his time between two keys, and 0 counted as first).
  const textFirst = engine === "webkit";
  const claim = (current: Minute, key: Key) => {
    const previous = current.last[key.field];
    current.last[key.field] = key;
    const held = current.held[key.field];
    if (!held?.length) return;
    current.held[key.field] = [];
    for (const change of held) {
      if (!previous || key.at - change.at < change.at - previous.at) Object.assign(change, { key, first: true as const });
      else change.key = previous;
    }
  };

  // A composer key or text change stamps the next frame's rAF callback and the first task after that frame, which `frameSplitOf` joins
  // to each key's handlers. Chromium runs a timer the page set in the frame before a MessageChannel task (see `watchOpens`), so the task
  // is a user-blocking `scheduler.postTask` where the engine has one.
  const scheduler = (globalThis as { scheduler?: { postTask?: (task: () => void, options: { priority: "user-blocking" }) => Promise<void> } }).scheduler;
  const afterFrame = new MessageChannel();
  const afterQueue: (() => void)[] = [];
  afterFrame.port1.onmessage = () => afterQueue.shift()?.();
  let stamping = false;
  const stampFrame = (current: Minute) => {
    if (stamping) return;
    stamping = true;
    requestAnimationFrame(() => {
      stamping = false;
      const raf = performance.now();
      const done = () => void current.stamps.push({ raf, after: performance.now() });
      if (scheduler?.postTask) void scheduler.postTask(done, { priority: "user-blocking" });
      else {
        afterQueue.push(done);
        afterFrame.port2.postMessage(0);
      }
    });
  };

  let framing: Change[] = [];
  const textFrame = (at: number) => {
    for (const change of framing) change.frameAt = at;
    framing = [];
  };

  document.addEventListener("beforeinput", (event) => {
    const field = event.target instanceof Element ? fieldOf(event.target) : undefined;
    if (field) open().beforeStamp[field] = event.timeStamp;
  }, { capture: true, passive: true });
  document.addEventListener("input", (event) => {
    const field = event.target instanceof Element ? fieldOf(event.target) : undefined;
    if (!field) return;
    const current = open();
    lastInput = performance.now();
    const before = current.beforeStamp[field];
    delete current.beforeStamp[field];
    if (!(event instanceof InputEvent) || NOT_TYPED.test(event.inputType)) return;
    const ime = event.isComposing || event.inputType.includes("Composition");
    const change: Change = { field, stamp: event.timeStamp, at: performance.now(), ime, ...(before === undefined ? {} : { before }) };
    current.changes.push(change);
    if (textFirst) (current.held[field] ??= []).push(change);
    else change.key = current.last[field];
    if (!framing.length) requestAnimationFrame(textFrame);
    framing.push(change);
    if (eventTiming && field === "composer") stampFrame(current);
  }, { capture: true, passive: true });

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    const field = target instanceof Element ? fieldOf(target) : undefined;
    if (!field) return;
    const ime = event.keyCode === 229 ? { ime: true as const } : {};
    if (field !== "composer") {
      const current = open();
      current.page = document.visibilityState === "hidden" ? "hidden" : "visible";
      lastInput = performance.now();
      const key: Key = { field, stamp: event.timeStamp, at: performance.now(), entries: [], ...ime };
      current.keys.push(key);
      claim(current, key);
      current.byStamp.set(event.timeStamp, key);
      return;
    }
    const at = performance.now();
    const current = seen(target as Element, at);
    const index = current.keyMs.push(Number.NaN) - 1;
    const key: Key = { field, stamp: event.timeStamp, at, index, entries: [], ...ime, ...(event.timeStamp - lastOpenPaint < AFTER_OPEN_MS ? { afterOpen: true as const } : {}) };
    current.keys.push(key);
    claim(current, key);
    current.byStamp.set(event.timeStamp, key);
    if (!waiting.length) requestAnimationFrame(frame);
    waiting.push({ minute: current, index, at: event.timeStamp });
    if (eventTiming) stampFrame(current);
  }, { capture: true, passive: true });

  // A key's keydown entry, and in Chromium its keypress's, carry the keydown's timeStamp; another engine may tie a keypress by the keydown's
  // interactionId only, and a batch can hold it before the keydown that names the interaction, so the stamps go first. Beforeinput and
  // input entries carry their own event's timeStamp and wait in `textEntries` until the minute closes and knows each change's key.
  if (eventTiming) {
    new PerformanceObserver((list) => {
      const current = minute;
      if (!current) return;
      const entries = list.getEntries() as EventEntry[];
      const rest: EventEntry[] = [];
      for (const entry of entries) {
        if (entry.name === "beforeinput" || entry.name === "input") {
          const same = current.textEntries.get(entry.startTime) ?? [];
          if (!same.some(seen => seen.name === entry.name)) current.textEntries.set(entry.startTime, [...same, seenOf(entry)]);
          continue;
        }
        const key = current.byStamp.get(entry.startTime);
        if (!key) {
          rest.push(entry);
          continue;
        }
        if (entry.name === "keydown" && entry.interactionId) current.byInteraction.set(entry.interactionId, key);
        if (entry.name === "keydown" && key.index !== undefined) current.keyMs[key.index] = Math.round(entry.duration);
        keep(key, seenOf(entry));
      }
      for (const entry of rest) {
        const key = entry.interactionId ? current.byInteraction.get(entry.interactionId) : undefined;
        if (key) keep(key, seenOf(entry));
      }
    }).observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
  }

  if (eventTiming && (PerformanceObserver.supportedEntryTypes ?? []).includes("long-animation-frame")) {
    new PerformanceObserver((list) => {
      const current = minute;
      if (!current) return;
      for (const entry of list.getEntries() as (PerformanceEntry & { renderStart: number; styleAndLayoutStart: number })[]) {
        current.loafs.push({ start: entry.startTime, end: entry.startTime + entry.duration, renderStart: entry.renderStart, styleStart: entry.styleAndLayoutStart });
      }
    }).observe({ type: "long-animation-frame" });
  }

  let scrolling = false;
  let lastFrame = 0;
  let lastScroll = 0;
  let lastList: EventTarget | null = null;
  const stamp = (at: number) => {
    const current = minute;
    if (!current) return void (scrolling = false);
    const gap = at - lastFrame;
    lastFrame = at;
    current.frames++;
    if (gap > SLOW_MS) {
      current.slowFrames++;
      current.slowMs += gap;
    }
    current.frameMax = Math.max(current.frameMax, gap);
    if (performance.now() - lastScroll > SCROLL_END_MS) scrolling = false;
    else requestAnimationFrame(stamp);
  };
  const onScroll = (event: Event) => {
    const target = event.target;
    if (target !== lastList) {
      if (!(target instanceof Element) || !target.closest(LIST)) return;
      lastList = target;
    }
    lastScroll = performance.now();
    seen(target as Element, lastScroll);
    if (scrolling) return;
    scrolling = true;
    lastFrame = event.timeStamp;
    requestAnimationFrame(stamp);
  };
  for (const type of ["wheel", "touchmove", "scroll"]) document.addEventListener(type, onScroll, { capture: true, passive: true });

  watchOpens((paint) => {
    open().opens.push(paint);
    lastInput = performance.now();
    lastOpenPaint = lastInput;
  });

  addEventListener("pagehide", () => flush(true));
}

/** What an address shows that an open waits for: a room's list, or a thread's or reply panel's list beside it. */
type View = { room: string; thread?: string };

function viewOf(hash: string): View | undefined {
  const route = parseHash(hash);
  const head = route.page === "messages" ? route.rest[0] : undefined;
  if (!head || (MESSAGES_VIEWS as readonly string[]).includes(head)) return undefined;
  return { room: head, ...(route.params.thread ? { thread: route.params.thread } : {}) };
}

/** The list an open waits for: the room's own list, outside any thread panel, or the named panel's. */
function listOf(view: View, thread: boolean): HTMLElement | undefined {
  if (thread) return document.querySelector<HTMLElement>(`${THREAD}[data-thread="${CSS.escape(view.thread ?? "")}"] ${LIST}`) ?? undefined;
  const lists = document.querySelectorAll<HTMLElement>(`[data-conversation="${CSS.escape(view.room)}"] ${LIST}`);
  return [...lists].find(list => !list.closest(THREAD));
}

/** A Timeline shows Loading as its only `.state` child holding a LoadingText while its first page is not there (Timeline.svelte). */
const loadingIn = (list: HTMLElement): boolean => !!list.querySelector(":scope > .state > .loading");

function kindOf(view: View, thread: boolean): RoomKind {
  if (thread) return "thread";
  const kind = document.querySelector<HTMLElement>(`[data-conversation="${CSS.escape(view.room)}"]`)?.dataset.kind;
  return kind === "dm" ? "dm" : kind === "channel" ? "channel" : "other";
}

let screenDrawn: () => void = () => undefined;
/**
 * Settles once the page load's open ended, or a later address dropped it, so main.ts loads the pages the first screen does not draw after
 * it (lib/shell/lazy-pages.svelte.ts) and they take none of that screen's link.
 */
export const firstScreen = new Promise<void>(resolve => (screenDrawn = resolve));

/**
 * Times each open of a room or a thread panel (see the top of this file) and hands it to `took` once its rows painted. A new open, or an
 * address that no longer shows the waited list, drops the one still waiting.
 */
function watchOpens(took: (open: OpenPaint) => void): void {
  let acted: number | undefined;
  const act = (event: Event) => void (acted = event.timeStamp);
  for (const type of ["click", "keydown"]) document.addEventListener(type, act, { capture: true, passive: true });
  addEventListener("blur", () => (acted = undefined));

  /** An open still waiting for its rows; a page load whose address shows no room or thread has no `view` and ends at its first frame. */
  type Waiting = { view?: View; thread: boolean; at: number; sawLoading: boolean; hid: number; hiddenAt?: number; files?: number; marks?: LoadMarks };
  let waiting: Waiting | undefined;
  let shown = viewOf(location.hash);

  // The open ends in the first task after the frame that drew its rows. Where the engine has `scheduler.postTask`, a user-blocking task
  // marks it, since Chromium runs a timer the page set in that frame before a MessageChannel task: on 12-02 Timeline's draw of the history
  // above (51 to 353 ms) ran first in 20 of 20 kept channel opens, and the open read about 90 ms after its rows showed. The MessageChannel
  // task's reading goes along as `after` when it came later (~/work/d2-kept-open/summary.md).
  const scheduler = (globalThis as { scheduler?: { postTask?: (task: () => void, options: { priority: "user-blocking" }) => Promise<void> } }).scheduler;
  const channel = new MessageChannel();
  let painted: (Waiting & { ms?: number }) | undefined;
  const ended = (done: Waiting, ms: number, after?: number) => {
    screenDrawn();
    took({
      ms, room: done.view ? kindOf(done.view, done.thread) : "other", drew: done.sawLoading ? "server" : "kept", ...(done.hid ? { hid: Math.min(ms, Math.round(done.hid)) } : {}),
      ...(done.files === undefined ? {} : { load: true as const, files: done.files, ...(done.marks ? { marks: done.marks } : {}) }), ...(after !== undefined && after > ms ? { after } : {}),
    });
  };
  channel.port1.onmessage = () => {
    const done = painted;
    painted = undefined;
    if (!done) return;
    const now = Math.round(performance.now() - done.at);
    ended(done, done.ms ?? now, now);
  };
  const stamp = (open: Waiting & { ms?: number }) => {
    if (painted === open) open.ms = Math.round(performance.now() - open.at);
  };

  let looking = false;
  const check = () => {
    const open = waiting;
    looking = !!open;
    if (!open) return;
    const list = open.view ? listOf(open.view, open.thread) : undefined;
    if (open.view && (!list || loadingIn(list))) {
      if (list) open.sawLoading = true;
      requestAnimationFrame(check);
      return;
    }
    looking = false;
    waiting = undefined;
    painted = open;
    if (scheduler?.postTask) void scheduler.postTask(() => stamp(open), { priority: "user-blocking" });
    channel.port2.postMessage(0);
  };

  // main.ts starts this right after the mount, before the first frame, so the page load's rows paint at the earliest in that frame. A page
  // a release reloaded while hidden (api/reload.ts) counts as hidden from its start. A load at an address with no room, such as Messages'
  // home, counts too, as room "other" at its first frame: his first line of 12-02 (page coj8ekxd) had no load, and its only reads at the
  // load were Later, his settings and reads ahead, so it showed no room.
  {
    waiting = { ...(shown ? { view: shown } : {}), thread: false, at: 0, sawLoading: false, hid: 0, files: fetchedFiles(), marks: loadMarks(), ...(document.visibilityState === "hidden" ? { hiddenAt: 0 } : {}) };
    looking = true;
    requestAnimationFrame(check);
  }

  addEventListener("hashchange", (event) => {
    const next = viewOf(location.hash);
    const before = shown;
    shown = next;
    const roomOpen = !!next && next.room !== before?.room;
    const threadOpen = !!next?.thread && !roomOpen && next.thread !== before?.thread;
    if (!next || (!roomOpen && !threadOpen)) {
      if (waiting && (next?.room !== waiting.view?.room || (waiting.thread && next?.thread !== waiting.view?.thread))) {
        waiting = undefined;
        screenDrawn();
      }
      return;
    }
    const at = acted ?? event.timeStamp;
    acted = undefined;
    waiting = { view: next, thread: threadOpen, at, sawLoading: false, hid: 0 };
    if (!looking) {
      looking = true;
      requestAnimationFrame(check);
    }
  });

  document.addEventListener("visibilitychange", () => {
    const open = waiting;
    if (!open) return;
    const now = performance.now();
    if (document.visibilityState === "hidden") open.hiddenAt = now;
    else if (open.hiddenAt !== undefined) {
      open.hid += now - open.hiddenAt;
      open.hiddenAt = undefined;
    }
  });
}
