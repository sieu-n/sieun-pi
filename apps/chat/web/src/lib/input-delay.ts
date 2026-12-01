/**
 * The owner's own typing and scrolling delay, measured on his page and posted once a minute to POST /api/timings as `input`, which the
 * server writes to the request log (server/request-log.ts `inputDelays`) and the speed duty reads as "his typing delay p90"
 * (scripts/duties/api-speed.ts). On 12-01 he asked "why is typing/scrolling often laggy" (#sw-factory-build p292), and the only numbers
 * were a rig's WebKit on a loaded Linux box with CPU painting, not his Mac app's WKWebView.
 *
 * A key in the composer counts from its keydown's `timeStamp` until the task after the next frame, a requestAnimationFrame and then a
 * MessageChannel post, which runs after that frame's paint. Where the engine has Event Timing (`form: "event"`), a key whose entry came, one
 * of 16 ms or more, takes the entry's duration, which ends at the frame's presentation; the rest keep the frame measure (`form: "raf"`).
 * A scroll of a message list runs from its first wheel, touchmove or scroll event until 150 ms pass with none, and stamps every frame in it.
 * While a minute is open, a 100 ms timer counts the main thread's gaps over 50 ms; WebKit has no longtask entries.
 *
 * An open of a room, DM, thread or reply panel counts from the click or key that changed the address, or from the hashchange when no click
 * or key came since the last address change while the window had focus, such as a notification's open. It ends in the task after the frame
 * whose list of that room or panel no longer shows Loading, the same frame measure a key takes. The open says whether that list ever showed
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
const LIST = "[data-testid=timeline]";
const THREAD = "[data-testid=thread-pane]";
const SCROLL_END_MS = 150;
/** A frame or a main-thread gap this long is one the owner can see: three missed frames at 60 Hz. */
const SLOW_MS = 50;
const TICK_MS = 100;

export type RoomKind = "channel" | "dm" | "thread" | "other";

/**
 * One open, as `OpenPaint` in server/request-log.ts reads it: its ms, what it opened, where its rows came from and its hidden ms, and for a
 * page load `load` and the bytes of its own files it fetched.
 */
export type OpenPaint = { ms: number; room: RoomKind; drew: "kept" | "server"; hid?: number; load?: true; files?: number };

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
  form: "event" | "raf";
  /** The opens whose rows painted in this minute; a minute with none leaves the field out. */
  opens?: OpenPaint[];
};

type Minute = {
  keyMs: number[];
  /** Each key's index in `keyMs` by its event's timeStamp, which an Event Timing entry's startTime repeats. */
  byStamp: Map<number, number>;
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

const freshMinute = (): Minute => ({ keyMs: [], byStamp: new Map(), frames: 0, slowFrames: 0, slowMs: 0, frameMax: 0, gaps: 0, gapMax: 0, rooms: new Map(), page: "visible", opens: [] });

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
  const eventTiming = typeof PerformanceObserver === "function" && (PerformanceObserver.supportedEntryTypes ?? []).includes("event");
  let count = 0;
  let minute: Minute | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let tickTimer: ReturnType<typeof setInterval> | undefined;
  let lastTick = 0;
  let lastInput = 0;
  const unsent: InputMinute[] = [];

  const open = (): Minute => {
    if (minute) return minute;
    minute = freshMinute();
    flushTimer = setTimeout(() => flush(false), minuteMs);
    lastTick = performance.now();
    tickTimer = setInterval(tick, TICK_MS);
    return minute;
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

  const flush = (leaving: boolean) => {
    clearTimeout(flushTimer);
    clearInterval(tickTimer);
    const done = minute;
    minute = undefined;
    if (!done) return;
    const keyMs = done.keyMs.filter(Number.isFinite);
    if (keyMs.length || done.frames || done.opens.length) {
      unsent.push({
        id: `${pageName}.${++count}`, keyMs, frames: done.frames, slowFrames: done.slowFrames, slowMs: Math.round(done.slowMs), frameMax: Math.round(done.frameMax),
        gaps: done.gaps, gapMax: done.gapMax, ageH: Math.round(performance.now() / 36_000) / 100, room: busiestRoom(done), page: done.page, engine, tauri,
        form: eventTiming ? "event" : "raf", ...(done.opens.length ? { opens: done.opens } : {}),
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

  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.closest(COMPOSER)) return;
    const current = seen(target, performance.now());
    const index = current.keyMs.push(Number.NaN) - 1;
    current.byStamp.set(event.timeStamp, index);
    if (!waiting.length) requestAnimationFrame(frame);
    waiting.push({ minute: current, index, at: event.timeStamp });
  }, { capture: true, passive: true });

  if (eventTiming) {
    new PerformanceObserver((list) => {
      if (!minute) return;
      for (const entry of list.getEntries()) {
        const index = entry.name === "keydown" ? minute.byStamp.get(entry.startTime) : undefined;
        if (index !== undefined) minute.keyMs[index] = Math.round(entry.duration);
      }
    }).observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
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

/**
 * Times each open of a room or a thread panel (see the top of this file) and hands it to `took` once its rows painted. A new open, or an
 * address that no longer shows the waited list, drops the one still waiting.
 */
function watchOpens(took: (open: OpenPaint) => void): void {
  let acted: number | undefined;
  const act = (event: Event) => void (acted = event.timeStamp);
  for (const type of ["click", "keydown"]) document.addEventListener(type, act, { capture: true, passive: true });
  addEventListener("blur", () => (acted = undefined));

  type Waiting = { view: View; thread: boolean; at: number; sawLoading: boolean; hid: number; hiddenAt?: number; files?: number };
  let waiting: Waiting | undefined;
  let shown = viewOf(location.hash);

  const channel = new MessageChannel();
  let painted: Waiting | undefined;
  channel.port1.onmessage = () => {
    const done = painted;
    painted = undefined;
    if (!done) return;
    const ms = Math.round(performance.now() - done.at);
    took({
      ms, room: kindOf(done.view, done.thread), drew: done.sawLoading ? "server" : "kept", ...(done.hid ? { hid: Math.min(ms, Math.round(done.hid)) } : {}),
      ...(done.files === undefined ? {} : { load: true as const, files: done.files }),
    });
  };

  let looking = false;
  const check = () => {
    const open = waiting;
    looking = !!open;
    if (!open) return;
    const list = listOf(open.view, open.thread);
    if (!list || loadingIn(list)) {
      if (list) open.sawLoading = true;
      requestAnimationFrame(check);
      return;
    }
    looking = false;
    waiting = undefined;
    painted = open;
    channel.port2.postMessage(0);
  };

  // main.ts starts this right after the mount, before the first frame, so the page load's rows paint at the earliest in that frame. A page
  // a release reloaded while hidden (api/reload.ts) counts as hidden from its start.
  if (shown) {
    waiting = { view: shown, thread: false, at: 0, sawLoading: false, hid: 0, files: fetchedFiles(), ...(document.visibilityState === "hidden" ? { hiddenAt: 0 } : {}) };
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
      if (waiting && (next?.room !== waiting.view.room || (waiting.thread && next?.thread !== waiting.view.thread))) waiting = undefined;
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
