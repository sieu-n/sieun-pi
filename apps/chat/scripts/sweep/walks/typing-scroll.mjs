// A walk for the sweep's rig container: how long does a key take to show in the composer, and how smooth is a scroll up the room, in
// WebKit (the engine of the owner's Mac app) and Chromium, and what takes the time? The owner asked "why is typing/scrolling often laggy"
// (#sw-factory-build p292, 12-01). It measures; it changes nothing in the app.
//
// It opens the chat the rig's proxy fronts, live :5184, in a 1512 x 945 window at 2 device pixels a px with the Mac app's layout
// (window.__TAURI_INTERNALS__), on #sw-factory-build, the room he types in. Each engine gets two pages: `fresh`, just loaded, and `old`,
// after the opens of his own day (<sweep data>/p466/nav.json, the page-memory walk's plan). Each page is measured under three loads, and
// in each load the page's own socket events are dropped (all but hello, list_part, answer, pong and a whole `items` list it asked for),
// so the load is the same in every run:
//   quiet  nothing more.
//   busy   the recorded frames of a busy stretch of a real page's socket on that room (<sweep data>/p495/busy.jsonl, record-live.mjs in
//          ~/work/p495-typing-scroll-lag), each handed to the page's socket handler at its recorded time, in its own task.
//   worst7 the pi-host restart of 12-01 11:39Z: every row of GET /api/jobs?archived=1 sent as a whole `job` event 7 times, 0.8 s
//          apart, with hostState flipping between "away" and "up" (about 51,000 events, as the page got 51,791 in 5 minutes).
//   worst2 the same restart since the relay fix 94f8d002c: each row sent once away and once up.
// A round is 200 characters typed into the composer at 8 a second (keyboard.type, 125 ms a key), the draft cleared with select all and
// Backspace (nothing is sent), then 10 s of wheel steps up the room at about 60 a second (down again once the top is reached).
// The page script (`meter`) stamps, while a round runs:
//   - per key: the keydown's timeStamp, the first animation frame after it (`raf`), and a MessageChannel task posted from that frame,
//     which runs once the frame's style, layout and paint are done (`paint`). A key's delay is paint - timeStamp.
//   - every animation frame, every gap over 50 ms between ticks of a 10 ms timer, and in Chromium the longtask and event-timing entries.
//   - every socket message handled, by event type: the handler's own time (`sync`) and the time until two microtasks later (`all`),
//     which holds the Svelte effects the handler scheduled.
//   - every listener of the key, input, selection, wheel and scroll events, every animation frame and timer callback of the page, with
//     the same two times, and the DOM changes inside and outside the composer, the localStorage, IndexedDB, fetch and socket writes.
// Chromium also takes a performance trace of one busy round on the old page and one quiet round on the fresh page (<label>/typing-scroll
// -<cell>.trace.json); ~/work/p495-typing-scroll-lag/split.py splits them by cause.
// It writes nothing on the server: every call but a GET is answered with {"ok":true}, by the route until the page loaded and by the page's
// own fetch after (the walk then switches the inspector's Network domain off, as page-memory.mjs does).
//
// Run it through Komodo, as every use of the rig:   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/typing-scroll
// The label picks the part: <label> runs everything (about 60 minutes); <label>-webkit or <label>-chromium one engine; -fresh one page.
// <label>-ab puts the two builds <sweep data>/p495/ab.json names side by side on the old page, one browser a build, each load started at
// the same moment in both, the busy recording in the form each build's socket asks for (busy-<arm>.jsonl).
// It writes runs/<label>/typing-scroll-<engine>-<page>-<load>.json (raw stamps) and typing-scroll.json (the numbers per cell).
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
// Playwright loads only when the walk runs, so the fixture spec, which imports the page script and the rounds from here, gets one copy.
const playwright = () => createRequire(join(here, "../../../package.json"))("@playwright/test");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const KEY_DELAY_MS = 125;
export const SCROLL_MS = 10_000;
const WORDS = "the quick brown fox jumps over a lazy dog while the agent writes its report and the owner reads it slowly ";
/** 200 characters with no trigger of the composer's pickers (@ # : /) and no Enter. */
export const TEXT = WORDS.repeat(3).slice(0, 200);

/** Runs in the page before its own code. */
export function meter({ tauri = true, own = false } = {}) {
  if (window.__ts) return;
  if (tauri) Object.assign(window, { __TAURI_INTERNALS__: {} });
  if (own) {
    const find = Document.prototype.querySelector;
    Document.prototype.querySelector = function (selector) { return selector === 'script[type="module"][src]' ? null : find.call(this, selector); };
  }
  const now = () => performance.now();
  const raf = window.requestAnimationFrame.bind(window);
  const add = EventTarget.prototype.addEventListener;
  const remove = EventTarget.prototype.removeEventListener;
  const T = (window.__ts = { on: false, apis: [], wheels: 0, drop: false, injecting: false, frames: [], gaps: [], ticks: 0, keys: [], msgs: [], calls: [], long: [], timing: [], muts: [], writes: [], dropped: 0, injected: 0, sockets: new Set(), slowCalls: new Map(), key: -1 });
  const after = (start, done) => queueMicrotask(() => queueMicrotask(() => done(now() - start)));

  const frame = () => { if (T.on) T.frames.push(now()); raf(frame); };
  raf(frame);
  let last = now();
  setInterval(() => { const t = now(); if (T.on) { T.ticks++; if (t - last > 20) T.gaps.push([last, t]); } last = t; }, 10);
  add.call(window, "wheel", () => { if (T.on) T.wheels++; }, { capture: true, passive: true });
  try { new PerformanceObserver(list => { if (T.on) for (const e of list.getEntries()) T.long.push([e.startTime, e.duration]); }).observe({ type: "longtask" }); } catch { /* WebKit has none */ }
  try { new PerformanceObserver(list => { if (T.on) for (const e of list.getEntries()) T.timing.push([e.name, e.startTime, e.processingStart, e.processingEnd, e.duration]); }).observe({ type: "event", durationThreshold: 16 }); } catch { /* no event timing */ }

  /** One timed call: kind, label, start, own time; its time with the microtasks it queued is filled in after. */
  const call = (kind, label, fn, self, args) => {
    if (!T.on) return fn.apply(self, args);
    const start = now();
    try { return fn.apply(self, args); } finally {
      const sync = now() - start;
      const row = [kind, label, start, sync, sync];
      T.calls.push(row);
      after(start, all => { row[4] = all; if (all > 8 && !T.slowCalls.has(label + fn.name)) T.slowCalls.set(label + fn.name, String(fn).slice(0, 200)); });
    }
  };

  const TIMED = new Set(["keydown", "keypress", "beforeinput", "input", "keyup", "selectionchange", "wheel", "scroll", "mousewheel", "pointermove", "mousemove", "focusin", "focusout", "storage", "resize"]);
  const wrapped = new WeakMap();
  const where = target => (target === window ? "window" : target === document ? "document" : target?.nodeName ?? target?.constructor?.name ?? "?");
  EventTarget.prototype.addEventListener = function (type, fn, options) {
    if (!fn || !TIMED.has(type)) return add.call(this, type, fn, options);
    let byType = wrapped.get(fn);
    if (!byType) wrapped.set(fn, (byType = new Map()));
    let w = byType.get(type);
    if (!w) {
      const label = `${type}@${where(this)}`;
      w = function (event) { return call("listener", label, typeof fn === "function" ? fn : fn.handleEvent, typeof fn === "function" ? this : fn, [event]); };
      byType.set(type, w);
    }
    return add.call(this, type, w, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) {
    return remove.call(this, type, (fn && wrapped.get(fn)?.get(type)) ?? fn, options);
  };
  window.requestAnimationFrame = fn => raf(t => call("raf", "raf", fn, window, [t]));
  const timeout = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) => (typeof fn === "function" ? timeout(() => call("timeout", `timeout ${ms ?? 0}`, fn, window, rest), ms) : timeout(fn, ms, ...rest));
  const every = window.setInterval;
  window.setInterval = (fn, ms, ...rest) => (typeof fn === "function" ? every(() => call("interval", `interval ${ms ?? 0}`, fn, window, rest), ms) : every(fn, ms, ...rest));

  // The page's socket: each message's handler timed by its event type, the page's own events dropped while `drop` is on, and a door
  // (`inject`) that hands a recorded frame to the handler in a task of its own.
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      T.sockets.add(this);
      add.call(this, "close", () => T.sockets.delete(this));
    }
    set onmessage(handler) {
      super.onmessage = !handler ? handler : (event) => {
        const text = typeof event.data === "string" ? event.data : "";
        const type = /^\{"type":"([^"]+)"/.exec(text)?.[1] ?? "?";
        if (T.drop && !T.injecting && !PASS_TYPES.includes(type)) { T.dropped++; return; }
        if (!T.on) return handler.call(this, event);
        const start = now();
        try { return handler.call(this, event); } finally {
          const sync = now() - start;
          const row = [type, text.length, start, sync, sync, T.injecting ? 1 : 0];
          T.msgs.push(row);
          after(start, all => { row[4] = all; });
        }
      };
    }
    get onmessage() { return super.onmessage; }
    send(data) {
      if (T.on) T.writes.push(["ws", /^\{"type":"([^"]+)"/.exec(String(data))?.[1] ?? "?", String(data).length, now()]);
      return super.send(data);
    }
  };
  /** Socket events that pass while the page's own events are dropped: what the page needs to stay open and answered. */
  const PASS_TYPES = ["hello", "list_part", "answer", "pong", "items"];
  const port = new MessageChannel();
  const queue = [];
  port.port1.onmessage = () => {
    const text = queue.shift();
    const socket = [...T.sockets].find(one => one.readyState === 1);
    if (text === undefined || !socket?.onmessage) return;
    T.injecting = true;
    T.injected++;
    try { socket.onmessage(new MessageEvent("message", { data: text })); } finally { T.injecting = false; }
  };
  /** Hands each text to the socket's handler, each in a task of its own, as frames off the wire come. */
  T.inject = (texts) => { for (const text of texts) { queue.push(text); port.port2.postMessage(0); } };
  /** Hands frames [t, text] at their times from now. */
  T.play = (frames) => { const from = now(); for (const [t, text] of frames) timeout(() => T.inject([text]), Math.max(0, from + t - now())); };

  // Calls that cost per key whatever handler makes them, timed by name: a whole-document query (Timeline's postKeys asks for an open
  // menu or dialog on every keydown), queryCommandState (activeFormats asks it per format at each selectionchange, which brings style and
  // layout up to date) and the localStorage write of the draft.
  const api = (proto, name, label) => {
    const fn = proto[name];
    proto[name] = function (...args) {
      if (!T.on) return fn.apply(this, args);
      const start = now();
      try { return fn.apply(this, args); } finally { T.apis.push([label(this, args), start, now() - start]); }
    };
  };
  api(Document.prototype, "querySelector", (_self, [selector]) => `document.querySelector ${String(selector).slice(0, 40)}`);
  api(Document.prototype, "querySelectorAll", (_self, [selector]) => `document.querySelectorAll ${String(selector).slice(0, 40)}`);
  api(Document.prototype, "queryCommandState", (_self, [command]) => `queryCommandState ${command}`);
  api(Storage.prototype, "setItem", (_self, [key]) => `localStorage.setItem ${String(key).replace(/\.(ch|dm|so)_.*/, ".<room>").slice(0, 40)}`);
  // Writes the page makes.
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) { if (T.on) T.writes.push(["localStorage", String(key).slice(0, 60), String(value).length, now()]); return setItem.call(this, key, value); };
  const removeItem = Storage.prototype.removeItem;
  Storage.prototype.removeItem = function (key) { if (T.on) T.writes.push(["localStorage-remove", String(key).slice(0, 60), 0, now()]); return removeItem.call(this, key); };
  for (const name of ["put", "add", "delete"]) {
    const fn = IDBObjectStore.prototype[name];
    IDBObjectStore.prototype[name] = function (...args) { if (T.on) T.writes.push([`idb-${name}`, this.name, 0, now()]); return fn.apply(this, args); };
  }
  const send = window.fetch;
  window.fetch = (input, init) => {
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = String(input instanceof Request ? input.url : input);
    if (T.on) T.writes.push([`fetch-${method}`, url.replace(location.origin, "").slice(0, 80), 0, now()]);
    if (method === "GET" || method === "HEAD") return send(input, init);
    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }));
  };
  navigator.sendBeacon = () => true;

  // Each key: its timeStamp, the first frame after it, and the task after that frame's paint.
  add.call(window, "keydown", (event) => {
    if (!T.on) return;
    const key = { key: event.key, ts: event.timeStamp, at: now() };
    T.key = T.keys.push(key) - 1;
    raf(() => {
      key.raf = now();
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { key.paint = now(); channel.port1.close(); };
      channel.port2.postMessage(0);
      raf(() => { key.raf2 = now(); });
    });
  }, true);
  add.call(window, "input", () => { if (T.on && T.keys[T.key] && T.keys[T.key].input === undefined) T.keys[T.key].input = now(); }, true);

  // DOM changes, inside and outside the composer, by the place they are in.
  const watch = () => new MutationObserver((records) => {
    if (!T.on) return;
    const t = now();
    for (const record of records) {
      const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      const inComposer = !!node?.closest?.("[data-composer]");
      const place = inComposer ? "composer" : (node?.closest?.("[data-testid]")?.getAttribute("data-testid") ?? node?.closest?.("nav,aside,section,header,main")?.nodeName?.toLowerCase() ?? node?.nodeName ?? "?");
      T.muts.push([t, place, record.type, T.key]);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
  if (document.documentElement) watch();
  else document.addEventListener("readystatechange", watch, { once: true });
}

/** Runs in the page: hands back everything stamped since the last take and empties it. */
function take() {
  const T = window.__ts;
  const out = { apis: T.apis, frames: T.frames, gaps: T.gaps, ticks: T.ticks, wheels: T.wheels, keys: T.keys, msgs: T.msgs, calls: T.calls, long: T.long, timing: T.timing, muts: T.muts, writes: T.writes, dropped: T.dropped, injected: T.injected, slowCalls: Object.fromEntries(T.slowCalls), at: performance.now(), elements: document.querySelectorAll("*").length, timeOrigin: performance.timeOrigin };
  Object.assign(T, { apis: [], frames: [], gaps: [], ticks: 0, wheels: 0, keys: [], msgs: [], calls: [], long: [], timing: [], muts: [], writes: [], dropped: 0, injected: 0, key: -1 });
  T.slowCalls.clear();
  return out;
}

const pct = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] * 10) / 10;
};
const stat = values => ({ n: values.length, p50: pct(values, 50), p90: pct(values, 90), max: values.length ? Math.round(Math.max(...values) * 10) / 10 : null });
const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/**
 * The time of each kind of work inside the windows [from, to], in ms, from the page's stamps: calls by kind and label, messages by type.
 * The rest is split by the 10 ms timer: a gap between its ticks is time the main thread was busy (`blocked`), so the rest inside a gap is
 * main-thread work no timed call holds (style, layout, paint, garbage collection, the engine's own tasks), and the rest outside one is time
 * the main thread was free and the page waited for the engine to give it a frame.
 */
export function attribute(raw, windows) {
  const by = new Map();
  const put = (key, ms) => by.set(key, (by.get(key) ?? 0) + ms);
  let total = 0, blocked = 0;
  for (const [from, to] of windows) {
    total += to - from;
    for (const [type, , start, , all] of raw.msgs) { const ms = overlap(from, to, start, start + all); if (ms) put(`socket ${type}`, ms); }
    for (const [kind, label, start, , all] of raw.calls) { const ms = overlap(from, to, start, start + all); if (ms) put(kind === "listener" ? `listener ${label}` : kind, ms); }
    for (const [a, b] of raw.gaps) blocked += overlap(from, to, a + 10, b);
  }
  const share = ms => (total ? Math.round((ms / total) * 1000) / 10 : 0);
  const listed = [...by].sort((a, b) => b[1] - a[1]).map(([key, ms]) => ({ cause: key, ms: Math.round(ms), share: share(ms) }));
  const known = [...by.values()].reduce((sum, ms) => sum + ms, 0);
  const untimed = Math.max(0, blocked - known);
  const free = Math.max(0, total - known - untimed);
  return {
    windows: windows.length, ms: Math.round(total), causes: listed,
    untimed: { cause: "main thread busy outside a timed call (style, layout, paint, GC, engine tasks)", ms: Math.round(untimed), share: share(untimed) },
    free: { cause: "main thread free, waiting for the engine's next frame", ms: Math.round(free), share: share(free) },
  };
}

/** The numbers of one round from its raw stamps: keys, frames of the scroll, gaps and long tasks, writes and DOM changes per key. */
export function score(typing, scrolling) {
  const keys = typing.keys.filter(key => key.paint !== undefined);
  const delays = keys.map(key => key.paint - key.ts);
  const rafDelays = keys.map(key => key.raf - key.ts);
  const slowKeys = keys.filter(key => key.paint - key.ts > 50);
  const s0 = scrolling.scrollFrom, s1 = scrolling.scrollTo;
  const frames = scrolling.frames.filter(at => at >= s0 && at <= s1);
  const intervals = frames.slice(1).map((at, i) => at - frames[i]);
  const slowFrames = frames.slice(1).map((at, i) => [frames[i], at]).filter(([a, b]) => b - a > 33);
  const minutes = (typing.span + scrolling.span) / 60_000;
  const gapsOf = raw => raw.gaps.filter(([a, b]) => b - a > 50).length;
  const frameGaps = raw => raw.frames.slice(1).filter((at, i) => at - raw.frames[i] > 50).length;
  const longs = [...typing.long, ...scrolling.long].filter(([, d]) => d > 50).length;
  const outside = typing.muts.filter(([, place]) => place !== "composer");
  const writesPerKey = {};
  for (const [kind, what] of typing.writes) writesPerKey[`${kind} ${what}`.slice(0, 90)] = (writesPerKey[`${kind} ${what}`.slice(0, 90)] ?? 0) + 1;
  const places = {};
  for (const [, place] of outside) places[place] = (places[place] ?? 0) + 1;
  const msgTypes = raw => { const out = {}; for (const [type, bytes, , sync, all] of raw.msgs) { const o = (out[type] ??= { n: 0, kb: 0, syncMs: 0, allMs: 0 }); o.n++; o.kb += bytes / 1024; o.syncMs += sync; o.allMs += all; } for (const o of Object.values(out)) { o.kb = Math.round(o.kb); o.syncMs = Math.round(o.syncMs); o.allMs = Math.round(o.allMs); } return out; };
  return {
    typing: { ...stat(delays), firstFrame: stat(rafDelays), slow: slowKeys.length, typed: typing.keys.length, lost: typing.keys.length - keys.length },
    scroll: { ...stat(intervals), over33: slowFrames.length, frames: frames.length, seconds: Math.round((s1 - s0) / 100) / 10, wheels: scrolling.wheels, moved: scrolling.moved },
    longTasksPerMin: { longtaskEntries: Math.round((longs / minutes) * 10) / 10, timerGapsOver50: Math.round(((gapsOf(typing) + gapsOf(scrolling)) / minutes) * 10) / 10, frameGapsOver50: Math.round(((frameGaps(typing) + frameGaps(scrolling)) / minutes) * 10) / 10, minutes: Math.round(minutes * 100) / 100 },
    perKey: { domChangesOutsideComposer: Math.round((outside.length / Math.max(1, typing.keys.length)) * 10) / 10, outsidePlaces: places, writes: Object.fromEntries(Object.entries(writesPerKey).map(([k, n]) => [k, Math.round((n / Math.max(1, typing.keys.length)) * 100) / 100])) },
    socket: { typing: msgTypes(typing), scrolling: msgTypes(scrolling), dropped: typing.dropped + scrolling.dropped, injected: typing.injected + scrolling.injected },
    slowKeySplit: attribute(typing, slowKeys.map(key => [key.ts, key.paint])),
    allKeySplit: attribute(typing, keys.map(key => [key.ts, key.paint])),
    slowFrameSplit: attribute(scrolling, slowFrames),
    elements: typing.elements,
  };
}

/** The composer of the open room. */
const composer = page => page.locator('[data-testid="composer-input"]').first();

/** One round: 200 keys, the draft cleared, 10 s of scroll. Gives the raw stamps of each half. */
export async function round(page, { trace } = {}) {
  const input = composer(page);
  await input.click();
  await sleep(300);
  await page.evaluate(() => { window.__ts.on = true; });
  await page.evaluate(take);
  const t0 = Date.now();
  if (trace) await trace.start();
  // A user timing mark puts the page's clock in the trace: its startTime is performance.now() at the trace's ts of the mark.
  const sync = trace ? await page.evaluate(() => performance.mark("p495-sync").startTime) : undefined;
  await page.keyboard.type(TEXT, { delay: KEY_DELAY_MS });
  await sleep(400);
  const typing = await page.evaluate(take);
  typing.span = Date.now() - t0;
  typing.sync = sync;
  await input.press("ControlOrMeta+a");
  await input.press("Backspace");
  const scrolling = await scroll(page);
  if (trace) await trace.stop();
  return { typing, scrolling };
}

/** 10 s of wheel steps of 60 px up the room's timeline, at about 60 a second; down again from the top. */
async function scroll(page) {
  const area = page.locator('[data-testid="timeline"]').first();
  const box = await area.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const scroller = () => page.evaluate(() => {
    let el = document.querySelector('[data-testid="timeline"]');
    while (el && !(el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement;
    return el ? { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight } : null;
  });
  const before = await scroller();
  await page.evaluate(take);
  const t0 = Date.now();
  const from = await page.evaluate(() => performance.now());
  let direction = -1, moved = 0, last = before?.top ?? 0, step = 0;
  // Each wheel step goes at its time without waiting for the one before: in WebKit a step's answer waits for a frame, so awaited steps
  // came 2 to 6 a second. `wheels` in the result counts the wheel events the page got.
  const sent = [];
  while (Date.now() - t0 < SCROLL_MS) {
    sent.push(page.mouse.wheel(0, 60 * direction).catch(() => {}));
    step++;
    if (step % 20 === 0) {
      const at = await scroller();
      if (at) {
        moved += Math.abs(at.top - last);
        if (direction < 0 && at.top <= 2) direction = 1;
        else if (direction > 0 && at.top + at.view >= at.height - 2) direction = -1;
        last = at.top;
      }
    }
    const due = t0 + step * (1000 / 60);
    if (due > Date.now()) await sleep(due - Date.now());
  }
  await Promise.all(sent);
  await sleep(300);
  const raw = await page.evaluate(take);
  raw.span = Date.now() - t0;
  raw.scrollFrom = from;
  raw.scrollTo = raw.at - 300;
  raw.moved = { px: Math.round(moved), steps: step, height: before?.height, view: before?.view };
  return raw;
}

/** The worst case's frames: every job row whole, 7 times, hostState flipping. Built in the page before the round, so no build is timed. */
export async function armWorst(page, rows, flips = 7) {
  await page.evaluate(({ list, flips }) => {
    const bursts = [];
    for (let n = 0; n < flips; n++) {
      const away = n % 2 === 0;
      const seen = Date.now() - 1000;
      bursts.push(list.map(row => JSON.stringify({ type: "job", job: away ? { ...row, hostState: "away", hostSeenAt: seen } : { ...row, hostState: "up" } })));
    }
    window.__tsWorst = bursts;
  }, { list: rows, flips });
}
/** Starts the worst case's bursts `delayMs` from now, 0.8 s apart. */
export const fireWorst = (page, delayMs) => page.evaluate((delay) => {
  window.__tsWorst.forEach((burst, n) => setTimeout(() => window.__ts.inject(burst), delay + n * 800));
}, delayMs);

/** Hands the recorded busy frames [t, text] to the page from now. */
export const playBusy = (page, frames) => page.evaluate(list => window.__ts.play(list), frames);

/** Sets the hash as a click on a link does, and waits until the page made no new request for 1 s (12 s at most). */
export async function go(page, route) {
  await page.evaluate(hash => { location.hash = hash; }, `/${route}`);
  await settle(page, 1000, 12_000);
  await sleep(250);
}
export async function settle(page, quietMs, maxMs) {
  await page.evaluate(() => { if (window.__tsCalls === undefined) { window.__tsCalls = 0; new PerformanceObserver(l => (window.__tsCalls += l.getEntries().length)).observe({ type: "resource" }); } });
  for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
    const n = await page.evaluate(() => window.__tsCalls);
    if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > quietMs) break;
    await sleep(150);
  }
}

/** Chromium only: a performance trace through CDP, written to `file`. */
export function tracer(cdp, file) {
  const categories = ["devtools.timeline", "v8.execute", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame", "blink.user_timing", "v8", "disabled-by-default-v8.gc", "disabled-by-default-v8.cpu_profiler", "blink", "cc", "gpu", "toplevel", "loading", "latencyInfo", "input", "benchmark", "disabled-by-default-devtools.timeline.stack"];
  return {
    async start() { await cdp.send("Tracing.start", { transferMode: "ReturnAsStream", traceConfig: { includedCategories: categories, recordMode: "recordContinuously" } }); },
    async stop() {
      const done = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
      await cdp.send("Tracing.end");
      const { stream } = await done;
      const out = createWriteStream(file);
      for (;;) {
        const { data, eof, base64Encoded } = await cdp.send("IO.read", { handle: stream, size: 1 << 20 });
        out.write(base64Encoded ? Buffer.from(data, "base64") : data);
        if (eof) break;
      }
      await cdp.send("IO.close", { handle: stream });
      await new Promise(resolve => out.end(resolve));
    },
  };
}

/** Opens the page on `route`: the route refuses every call but a GET until the load, then the page's own fetch does, Network off. */
async function openPage(isWebkit, browser, base, route, client) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  // The rig's proxy serves the document and /assets/* of <sweep data>/clients/<client> to a browser with this cookie (proxy.mjs).
  if (client) await context.addCookies([{ name: "sweep-client", value: client, url: base }]);
  await context.route("**/*", route_ => (route_.request().method() === "GET" ? route_.continue() : route_.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
  // `own`: a release in the middle of the walk must not make the page call itself stale and reload itself at a quiet moment.
  await context.addInitScript(meter, { tauri: true, own: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.length < 30 && errors.push(String(error).slice(0, 200)));
  await page.goto(`${base}/#/${route}`);
  await page.getByRole("navigation").first().waitFor();
  await settle(page, 5000, 120_000);
  let cdp;
  try {
    const impl = page._connection.toImpl(page);
    const delegate = impl.delegate ?? impl._delegate;
    if (isWebkit) await delegate._session.send("Network.disable");
    else await delegate._mainFrameSession._client.send("Network.disable");
  } catch (error) { errors.push(`Network.disable: ${String(error).slice(0, 160)}`); }
  if (!isWebkit) cdp = await context.newCDPSession(page);
  await composer(page).waitFor();
  return { context, page, errors, cdp };
}

/** The busy frames as [t, text] from the recording, the room's id put in place of `fromRoom`. */
export function busyFrames(file, { fromRoom, toRoom, minutes = 5 } = {}) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const kept = lines.filter(line => !["hello", "list_part", "answer", "pong"].includes(line.type));
  const t0 = kept[0]?.t ?? 0;
  return kept.filter(line => line.t - t0 <= minutes * 60_000).map(line => [line.t - t0, toRoom && fromRoom ? line.text.split(fromRoom).join(toRoom) : line.text]);
}

/** One load on an open page: quiet, busy or worst. Gives the scored rounds and keeps their raw stamps in `out`. */
export async function measureLoad(page, load, { busy, jobs, rounds, cdp, traceFile, onRound }) {
  await page.evaluate(() => { window.__ts.drop = true; });
  await sleep(2000);
  // worst7: a pi-host restart before the relay fix 94f8d002c, each job row sent 7 times; worst2: after it, each row once away, once up.
  if (load.startsWith("worst")) await armWorst(page, jobs, load === "worst2" ? 2 : 7);
  const results = [];
  const started = Date.now();
  if (load === "busy") await playBusy(page, busy);
  for (let n = 0; n < rounds; n++) {
    if (load.startsWith("worst")) await fireWorst(page, 3000);
    const trace = cdp && traceFile && n === 0 ? tracer(cdp, traceFile) : undefined;
    const raw = await round(page, { trace });
    const scored = score(raw.typing, raw.scrolling);
    scored.round = n;
    scored.startedS = Math.round((Date.now() - started) / 1000);
    results.push(scored);
    await onRound?.(raw, scored, n);
    if (load.startsWith("worst")) await sleep(8000);
  }
  if (load.startsWith("worst")) await page.evaluate(() => { delete window.__tsWorst; });
  await page.evaluate(() => { window.__ts.drop = false; window.__ts.on = false; });
  await sleep(3000);
  return results;
}

/** A meeting point for the arms of an -ab run: each waits at a key until every arm still running got there. */
class Together {
  members = new Set();
  points = new Map();
  join(name) { this.members.add(name); }
  leave(name) { this.members.delete(name); for (const key of [...this.points.keys()]) this.check(key); }
  at(name, key) {
    return new Promise((resolve) => {
      (this.points.get(key) ?? this.points.set(key, new Map()).get(key)).set(name, resolve);
      this.check(key);
    });
  }
  check(key) {
    const point = this.points.get(key);
    if (!point || [...this.members].some(name => !point.has(name))) return;
    this.points.delete(key);
    for (const resolve of point.values()) resolve();
  }
}

export default async function run(ctx) {
  const { chromium, webkit } = playwright();
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return ctx.mark("typing-scroll: nothing in the kept pass");
  const out = dirname(outFile);
  const label = basename(out);
  const data = dirname(dirname(out));
  const nav = JSON.parse(readFileSync(join(data, "p466", "nav.json"), "utf8"));
  const room = process.env.WALK_ROOM ?? "c/ch_14ad7a70";
  // An -ab run puts two builds side by side, each in a browser of its own at the same moments: <sweep data>/p495/ab.json names them,
  // { "<arm>": "<client folder>" }, and busy-<arm>.jsonl, when there, is the recording in the form that build asks the socket for.
  const ab = /-ab$/.test(label) ? JSON.parse(readFileSync(join(data, "p495", "ab.json"), "utf8")) : null;
  const arms = ab ? Object.entries(ab) : [["", null]];
  const busyOf = (arm) => {
    const own = join(data, "p495", `busy-${arm}.jsonl`);
    const file = arm && existsSync(own) ? own : join(data, "p495", "busy.jsonl");
    return existsSync(file) ? busyFrames(file) : [];
  };
  const jobs = await (await fetch(`${ctx.base}/api/jobs?archived=1`)).json();
  const engines = /-webkit/.test(label) ? [webkit] : /-chromium/.test(label) ? [chromium] : [webkit, chromium];
  const pages = /-fresh/.test(label) ? ["fresh"] : /-old/.test(label) || ab ? ["old"] : ["fresh", "old"];
  const loads = (process.env.WALK_LOADS ?? (ab ? "busy,worst7,worst2,quiet" : "quiet,busy,worst7,worst2")).split(",");
  const busyMinutes = Number(process.env.WALK_BUSY_MIN ?? 5);
  const results = [];
  const save = () => writeFileSync(join(out, "typing-scroll.json"), JSON.stringify({ label, room, ab, jobs: jobs.length, results }, null, 1));
  const loadAvg = () => Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
  const web = () => fetch(`${ctx.base}/api/me`).then(answer => answer.json()).then(me => me.web, () => null);

  async function arm(engine, pageAge, [name, client], together) {
    const busy = busyOf(name);
    const browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
    const version = `${engine.name()} ${browser.version()}`;
    try {
      const opened = await openPage(engine === webkit, browser, ctx.base, room, client);
      const { page, cdp } = opened;
      if (pageAge === "old") {
        for (const route of nav.compressed) await go(page, route).catch(error => opened.errors.push(`open ${route}: ${String(error).slice(0, 100)}`));
        await go(page, room);
        await composer(page).waitFor();
        await settle(page, 3000, 30_000);
      }
      for (const load of loads) {
        await together?.at(name, `${pageAge}-${load}`);
        const cell = `${engine.name()}-${pageAge}-${load}${name ? `-${name}` : ""}`;
        const rawFile = join(out, `typing-scroll-${cell}.jsonl`);
        const traceFile = cdp && (pageAge === "old" || load === "quiet") ? join(out, `typing-scroll-${cell}.trace.json`) : undefined;
        const result = { engine: version, page: pageAge, load, arm: name || undefined, client: client ?? undefined, busyFrames: busy.length, loadBefore: loadAvg(), started: new Date().toISOString() };
        results.push(result);
        try {
          // A busy load runs rounds back to back for the recording's minutes; quiet runs 2 rounds and worst 1, after its own bursts.
          const rounds = load === "busy" ? Math.max(1, Math.floor((busyMinutes * 60) / 38)) : load === "quiet" ? 2 : 1;
          result.serverWebAtStart = await web();
          result.rounds = await measureLoad(page, load, {
            busy, jobs, rounds, cdp, traceFile,
            onRound: raw => writeFileSync(rawFile, JSON.stringify(raw) + "\n", { flag: "a" }),
          });
        } catch (error) {
          result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
        }
        result.loadAfter = loadAvg();
        result.ended = new Date().toISOString();
        result.serverWebAtEnd = await web();
        // The build the page runs, to pick the source maps for its trace: the entry script names it.
        result.pageWeb = await page.evaluate(() => [...document.scripts].find(one => one.type === "module" && one.src)?.getAttribute("src")).catch(() => null);
        result.errors = opened.errors.slice(0, 10);
        save();
        ctx.mark(`typing-scroll:${cell}${result.error ? ` ${result.error}` : ` keys p50 ${result.rounds?.[0]?.typing?.p50} p90 ${result.rounds?.[0]?.typing?.p90}`}`);
      }
      await opened.context.close();
    } finally {
      together?.leave(name);
      await browser.close();
    }
  }

  for (const engine of engines) {
    for (const pageAge of pages) {
      const together = ab ? new Together() : undefined;
      for (const [name] of arms) together?.join(name);
      await Promise.all(arms.map(one => arm(engine, pageAge, one, together).catch(error => ctx.mark(`typing-scroll:${engine.name()}-${pageAge}-${one[0]} ${String(error).slice(0, 200)}`))));
    }
  }
  save();
}
