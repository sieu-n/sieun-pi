import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Repl } from "./aside-repl.ts";
import { boxCommand, boxRepl } from "./box-repl.ts";
import { BASE_URL, REPO, WALK_FILE, WALK_SLEPT, WALK_SOURCE, type BoxLoad, type WalkReport } from "./demo-sandbox.ts";

/**
 * The walk's tabs open 5180 on a host of their own, and Node's fetches stay on BASE_URL. Chrome gives each host six connections, and every
 * localhost:5180 tab the owner keeps open holds one on its /__demo/events stream. On 2026-10-27 at 22:16Z his Aside had 21 such tabs, a
 * Page.navigate to localhost:5180 had not committed after 25 s, and the same navigate to d1walk.localhost:5180 committed in 324 ms.
 */
export const BROWSER_URL = BASE_URL.replace("//localhost:", "//d1walk.localhost:");

/**
 * The offline walk of the 5180 demo for d1 (demo-sandbox.ts). It runs on the Mac where 5180 runs and drives a box Chrome on us-metal02
 * (box-repl.ts), the aside-browser skill's browser for every page with no login, which loads the Mac's 5180 through an ssh tunnel. No
 * headless browser runs (c177). From 10-27 to 11-18 it drove the owner's Aside over `aside mcp`, so a Mac with no Aside window failed every
 * walk; before 10-27 it was apps/virev-demo/tests/e2e/offline.spec.ts under Playwright.
 *
 * The precheck starts it on the Mac, detached (WALK_COMMAND). It keeps one box runner for the whole walk, so the REPL keeps its state between
 * calls, opens one tab per test and closes it at the end. It walks the same pages as offline.spec.ts did: per scenario /configure,
 * the old campaigns URL, a full load of every /app page, a warmup switch to each, TRIES timed switch passes and TRIES - 1 more load passes; then
 * the marketing, legal and auth pages. It writes the same Playwright-shaped JSON report to WALK_FILE: one spec per test with a `page-timing`
 * annotation per page and scenario, a `box-load` annotation per timed pass, and the failed checks as error messages. Every page time includes
 * the tunnel to the Mac, so it is not what a browser on the Mac shows.
 *
 * The REPL code was written for the Aside REPL, which has no addInitScript and no request or console events, and keeps that shape: each
 * document gets its observers right after its navigation commits, and buffered entries cover what came before: outside requests and failed
 * assets from Resource Timing, CSP violations from a buffered ReportingObserver (violations from a browser extension are skipped), and long
 * tasks from a buffered PerformanceObserver. A full load's long tasks come from a Chrome trace its goto records instead (LONG_CPU), timed by
 * thread CPU time, so the box's load no longer counts as page time. A document the app replaces between two reads (the /configure bounce page) can lose its entries;
 * the dev server's own egress record still lists every outside call it refused. A load's first shown frame is watched from the commit, so a
 * page that showed before the watcher ran reads at the watcher's start.
 */

/** The whole walk stops here; the Playwright walk took 8.4 min for 3 tries of every page through us-metal02 (10-20). */
const WALK_TIMEOUT_MS = 45 * 60_000;
/** A page that shows nothing in this long reads as this long; demo-sandbox.ts reads a missing show as PAGE_TIMEOUT_MS, the same 30 s. */
const SHOW_TIMEOUT_MS = 30_000;
/** How long a /configure or a redirect gets to land on its world: a cold /configure took 41 s through the box's tunnel on 10-19. */
const LAND_TIMEOUT_MS = 100_000;
/**
 * A box call with no answer in this long stops its runner, the step fails that try and runs again in a new runner. Every call's own waits
 * end within land's LAND_TIMEOUT_MS plus one SHOW_TIMEOUT_MS for the evaluate and install calls around it; the longest call of the 11-18
 * 00:31Z box walk took 34 s. The walk at 23:46Z on 11-17 had no such limit, one call never answered, and the walk ran into WALK_TIMEOUT_MS.
 */
const CALL_TIMEOUT_MS = LAND_TIMEOUT_MS + SHOW_TIMEOUT_MS;
/** Each page's switch and load are timed this often, and d1 reads the fastest, so a busy moment spoils one try, not the page. */
export const TRIES = 3;
export const SCENARIOS = ["kbeauty-brand", "fresh-start"];
export const PAGES = ["/app", "/app/search", "/app/dashboards", "/app/campaigns", "/app/watchlist", "/app/outreach", "/app/inbox", "/app/connections"];
export const MARKETING_PAGES = ["/", "/pricing", "/privacy", "/sign-in"];
/**
 * An app's URL from before each app moved to /app/<app name> (owner, 10-22, ROUTE_MOVES in apps/virev-demo/overlay/src/lib/app-routes.js), which
 * hooks.server.ts sends on with its path and query. The pinned app shows a campaign's view in its path (/app/campaigns/[id]/home), so ?view=home
 * lands on /home: the 11-02 04:45Z walk landed on /app/campaigns/heartleaf-toner-us/home?world=... and waited 100 s for the bare campaign path.
 */
export const OLD_URL = { scenario: "kbeauty-brand", from: "/app/analytics/creators/heartleaf-toner-us?view=home", to: "/app/campaigns/heartleaf-toner-us/home" };
export const MARKETING_TITLE = "marketing, legal and auth pages load their fonts from the app";
export const scenarioTitle = (scenario: string) => `${scenario}: every browser and server request stays on localhost`;

/**
 * Page-side source, put into REPL_LIB, that finds the first text a switch brought onto the screen. Since 10-31 (auto-sns-agent 1fecbea26) the 5180
 * /app layout keeps Home, Campaigns, the Watchlist, the Inbox and more mounted inside <main> and hides each with content-visibility: hidden, so a
 * rail switch back shows a hidden node again instead of making new ones. When the walk marked every node in <main> as old, a kept view's own
 * text stayed old and the switch read as never shown. On 11-02 in the owner's Aside, kept Campaigns, Watchlist and Inbox showed 31 to 33 ms
 * after the click while the old test still saw no new text 10 s later. Only a node on screen when the click lands is old, and only text on
 * screen counts. A node checkVisibility() rejects (display: none or a content-visibility: hidden ancestor) is skipped with its subtree.
 */
export const MARK_OLD = String.raw`function markOld(element) {
  if (!element.checkVisibility()) return;
  element.setAttribute("data-walk-old", "");
  for (const child of element.children) markOld(child);
}`;
export const NEW_TEXT = String.raw`function newText(element) {
  if (!element.checkVisibility()) return false;
  for (const child of element.childNodes) {
    if (child.nodeType === 3 && child.textContent?.trim() && !element.hasAttribute("data-walk-old")) return true;
    if (child.nodeType === 1 && newText(child)) return true;
  }
  return false;
}`;

/**
 * Node-side source, put into REPL_LIB, that counts a load's long tasks from the Chrome trace its goto recorded: main-thread tasks of the
 * document's renderer that started between its time origin and `read.until` (the first shown frame, or the read when it never showed), and
 * that ran 50 ms or more of thread CPU time, summed by that CPU time. `read.at` is the page's clock at its `walk-load-read` mark, which places
 * the time origin on the trace's clock. The page's own longtask entries time each task by the wall clock, so every other process on the box
 * Chrome's host stretched them: at box load 146 on 11-18, one load of /app/dashboards read 13,307 ms of long tasks by the wall clock and
 * 1,239 ms by CPU time before it showed, and the 00:49Z walk at load 118 to 194 read 9,440 ms for a page the 02:20Z walk at load 43 read at 547.
 */
export const LONG_CPU = String.raw`function longCpu(events, read) {
  const mark = events.findLast((event) => event.name === "walk-load-read");
  if (!mark) return null;
  const origin = mark.ts - read.at * 1000, until = origin + read.until * 1000;
  let sum = 0;
  for (const event of events) if (event.name === TASK && event.pid === mark.pid && event.tid === mark.tid && event.ts >= origin && event.ts < until && event.tdur >= 50000) sum += event.tdur;
  return Math.round(sum / 1000);
}`;

/**
 * The REPL side of the walk, defined once as `globalThis.__walk`. Functions passed to `evaluate` run in the page. It keeps what every document
 * of the current test showed in `seen`, read before each navigation and at the end of each step.
 */
export const REPL_LIB = String.raw`
globalThis.__walk = (() => {
  const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
  const ASSETS = ["img", "script", "link", "css", "video", "audio", "font"];
  const TASK = "ThreadControllerImpl::RunTask";
  let tab = null;
  let trace = null;
  let seen = { outside: [], violations: [], failed: [] };
  const longCpu = ${LONG_CPU};
  const destroyed = (error) => /Execution context was destroyed|Cannot find context with specified id|navigation|Target closed|detached/i.test(String(error));

  function pageInstall() {
    const w = window;
    if (w.__walkShows) return { status: performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0, url: location.href };
    try { performance.setResourceTimingBufferSize(100000); } catch {}
    w.__walkLong = [];
    new PerformanceObserver((list) => { for (const entry of list.getEntries()) w.__walkLong.push([entry.startTime, entry.duration]); }).observe({ type: "longtask", buffered: true });
    const newText = ${NEW_TEXT};
    const markOld = ${MARK_OLD};
    const BUSY = '.skeleton, [aria-busy="true"]';
    const busy = new Map();
    const onScreen = new IntersectionObserver((entries) => { for (const entry of entries) if (busy.has(entry.target)) busy.set(entry.target, entry.isIntersecting); });
    let dirty = true;
    new MutationObserver(() => { dirty = true; }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-busy"] });
    const sync = (main) => {
      const now = new Set(main.querySelectorAll(BUSY));
      for (const element of busy.keys()) if (!now.has(element)) { onScreen.unobserve(element); busy.delete(element); }
      for (const element of now) if (!busy.has(element)) { busy.set(element, null); onScreen.observe(element); }
    };
    w.__walkShows = () => {
      const main = document.querySelector("main");
      if (!main) return false;
      if (dirty) { dirty = false; sync(main); }
      for (const shown of busy.values()) if (shown !== false) return false;
      return newText(main);
    };
    w.__walkMarkOld = () => { for (const element of document.querySelectorAll("main [data-walk-old]")) element.removeAttribute("data-walk-old"); for (const child of document.querySelector("main")?.children ?? []) markOld(child); };
    w.__walkFirstShown = null;
    const watch = () => { if (w.__walkShows()) w.__walkFirstShown = performance.now(); else requestAnimationFrame(watch); };
    requestAnimationFrame(watch);
    return { status: performance.getEntriesByType("navigation")[0]?.responseStatus ?? 0, url: location.href };
  }

  async function pageCollect({ LOCAL, ASSETS }) {
    const w = window;
    const out = { outside: [], violations: [], failed: [] };
    if (!w.__walkReports) {
      w.__walkCsp = [];
      w.__walkReports = new ReportingObserver((reports) => w.__walkCsp.push(...reports), { types: ["csp-violation"], buffered: true });
      w.__walkReports.observe();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const report of [...w.__walkCsp.splice(0), ...w.__walkReports.takeRecords()]) {
      const body = report.body || {};
      if (String(body.sourceFile || "").startsWith("chrome-extension")) continue;
      out.violations.push(location.href + ": " + body.effectiveDirective + " blocked " + body.blockedURL);
    }
    const done = (w.__walkCollected ??= new Set());
    for (const entry of [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")]) {
      const key = entry.entryType + " " + entry.name + " " + entry.startTime;
      if (done.has(key)) continue;
      done.add(key);
      const url = new URL(entry.name);
      if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) continue;
      if (!LOCAL.includes(url.hostname) && !url.hostname.endsWith(".localhost")) { out.outside.push(location.href + " -> " + entry.name); continue; }
      const type = entry.entryType === "navigation" ? "document" : entry.initiatorType;
      const status = entry.responseStatus ?? 0;
      if (status >= 500 || (status === 404 && ASSETS.includes(type))) out.failed.push(status + " " + type + " " + url.pathname + url.search + " (on " + location.href + ")");
    }
    return out;
  }

  function pageTimeLoad() {
    const clock = window;
    performance.mark("walk-load-read");
    const at = performance.now();
    const until = clock.__walkFirstShown ?? at;
    const longMs = clock.__walkLong.filter(([start]) => start < until).reduce((sum, [, duration]) => sum + duration, 0);
    return { ms: clock.__walkFirstShown === null ? null : Math.round(clock.__walkFirstShown), longMs: Math.round(longMs), origin: performance.timeOrigin, at, until };
  }

  /**
   * Clicks a link to path and returns once the router took the click, or once it was left to the browser after retryMs. A rAF watcher then
   * marks the first frame on path that shows new text in __walkSwitch, which pageSwitchRead reads, so no evaluate outlives Aside's 30 s CDP limit.
   */
  async function pageSwitchStart({ path, timeout, clickKey, retryMs }) {
    const clock = window;
    clock.__walkMarkOld();
    const world = new URLSearchParams(location.search).get("world");
    const href = world ? path + "?world=" + encodeURIComponent(world) : path;
    const begin = performance.now();
    let start = begin;
    for (;;) {
      const link = document.createElement("a");
      link.href = href;
      link.setAttribute("data-sveltekit-preload-data", "off");
      document.body.append(link);
      const late = performance.now() - begin > retryMs;
      let taken = false;
      const cancelNative = (event) => { taken = event.defaultPrevented; if (!taken && !late) event.preventDefault(); };
      addEventListener("click", cancelNative, { once: true });
      sessionStorage.setItem(clickKey, String(performance.timeOrigin + performance.now()));
      start = performance.now();
      link.click();
      link.remove();
      removeEventListener("click", cancelNative);
      if (taken || late) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const state = { path, start, end: null, timeout };
    clock.__walkSwitch = state;
    const check = () => {
      if (clock.__walkSwitch !== state) return;
      const now = performance.now();
      if (location.pathname === path && clock.__walkShows()) state.end = now;
      else if (now - start <= timeout) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
    return true;
  }

  /** The switch pageSwitchStart began: null while it may still show, else its ms (null when it never showed) and long-task ms. */
  function pageSwitchRead() {
    const clock = window;
    const state = clock.__walkSwitch;
    if (!state) return { replaced: true };
    const now = performance.now();
    if (state.end === null && now - state.start <= state.timeout) return null;
    const until = state.end ?? now;
    const longMs = clock.__walkLong.filter(([at]) => at >= state.start && at < until).reduce((sum, [, duration]) => sum + duration, 0);
    return { ms: state.end === null ? null : Math.round(state.end - state.start), longMs: Math.round(longMs) };
  }

  async function install() {
    for (let attempt = 0; ; attempt++) {
      try { return await tab.evaluate(pageInstall); }
      catch (error) { if (attempt >= 40 || !destroyed(error)) throw error; await sleep(250); }
    }
  }

  async function collect() {
    if (!tab) return;
    const out = await tab.evaluate(pageCollect, { LOCAL, ASSETS }).catch(() => null);
    if (out) for (const key of Object.keys(seen)) seen[key].push(...out[key]);
  }

  /** Starts the Chrome trace of the next document, keeping only what longCpu reads, and ends the one an earlier goto left running. */
  async function traceStart() {
    await traceStop().catch(() => {});
    const cdp = await tab.context().newCDPSession(tab);
    const events = [];
    cdp.on("Tracing.dataCollected", ({ value }) => {
      for (const event of value) if (event.name === "walk-load-read" || (event.name === TASK && event.tdur >= 50000)) events.push(event);
    });
    await cdp.send("Tracing.start", { traceConfig: { includedCategories: ["toplevel", "blink.user_timing"] }, transferMode: "ReportEvents" });
    trace = { cdp, events };
  }

  /** Ends the running trace and returns its events, or null when no goto started one. */
  async function traceStop() {
    const running = trace;
    trace = null;
    if (!running) return null;
    const complete = new Promise((resolve) => running.cdp.once("Tracing.tracingComplete", resolve));
    await running.cdp.send("Tracing.end");
    await complete;
    await running.cdp.detach().catch(() => {});
    return running.events;
  }

  /** A load's reading with its long tasks counted by CPU time from its goto's trace; a document no goto traced, such as a switch the browser ran as a document load, keeps the page's own longtask entries. */
  async function withCpu(read) {
    const events = await traceStop();
    if (!events) return read;
    const longMs = longCpu(events, read);
    if (longMs === null) throw new Error("the load's trace holds no walk-load-read mark");
    return { ...read, longMs };
  }

  async function goto(url) {
    await collect();
    await traceStart();
    await tab.goto(url, { waitUntil: "commit" });
    return install();
  }

  async function land(test, timeout) {
    const begin = Date.now();
    for (;;) {
      const url = new URL(tab.url());
      if (test(url)) { await install(); return url.href; }
      if (Date.now() - begin > timeout) throw new Error("still on " + url.href + " after " + timeout + " ms");
      await sleep(200);
    }
  }

  async function timeLoad(timeout) {
    const begin = Date.now();
    for (;;) {
      let read = null;
      try {
        if (await tab.evaluate(() => window.__walkFirstShown !== null) || Date.now() - begin > timeout) read = await tab.evaluate(pageTimeLoad);
      } catch (error) { if (!destroyed(error)) throw error; await install(); }
      if (read) return withCpu(read);
      await sleep(200);
    }
  }

  /** A Playwright wait that gives up after ms instead of hanging the REPL call. */
  const bounded = (promise, ms) => Promise.race([promise.catch(() => {}), sleep(ms)]);

  async function documentSwitch(path, timeout, cause) {
    for (let reload = 0; ; reload++) {
      await bounded(tab.waitForLoadState("load"), timeout);
      if (new URL(tab.url()).pathname !== path) throw cause;
      try {
        await install();
        const loaded = await timeLoad(timeout);
        const clickAt = Number(await tab.evaluate(() => sessionStorage.getItem("__walkClickAt")));
        const ms = loaded.ms === null || !clickAt ? null : Math.round(loaded.origin + loaded.ms - clickAt);
        return { ms, longMs: loaded.longMs, document: true };
      } catch (again) { if (reload > 0 || !destroyed(again)) throw again; }
    }
  }

  /** The document on screen may be a new one since the last step, so it gets the walk's observers first: on 11-19 at 16:20Z a page that
   *  loaded itself again after its step read "clock.__walkMarkOld is not a function" at the next switch, 15 times in one walk. */
  async function timeSwitch(path, timeout) {
    await install();
    try { await tab.evaluate(pageSwitchStart, { path, timeout, clickKey: "__walkClickAt", retryMs: 15000 }); }
    catch (error) { if (!destroyed(error)) throw error; return documentSwitch(path, timeout, error); }
    for (;;) {
      let read;
      try { read = await tab.evaluate(pageSwitchRead); }
      catch (error) { if (!destroyed(error)) throw error; return documentSwitch(path, timeout, error); }
      if (read && read.replaced) return documentSwitch(path, timeout, new Error("the switch to " + path + " loaded another document"));
      if (read) return { ...read, document: false };
      await sleep(100);
    }
  }

  return {
    async open() { trace = null; tab = await openTab("about:blank"); seen = { outside: [], violations: [], failed: [] }; return tab.targetId; },
    async reopen() { const old = tab; tab = null; trace = null; if (old) await Promise.race([closeTab(old).catch(() => {}), sleep(5000)]); tab = await openTab("about:blank"); },
    async close() { if (tab) { await collect(); await traceStop().catch(() => {}); const old = tab; tab = null; await closeTab(old).catch(() => {}); } return seen; },
    async drain() { await collect(); const out = seen; seen = { outside: [], violations: [], failed: [] }; return out; },
    path: () => new URL(tab.url()).pathname,
    goto, land, collect, timeLoad, timeSwitch,
    async settle(waitMs, scroll) {
      await bounded(tab.waitForLoadState("load"), 30000);
      await sleep(waitMs);
      if (scroll) { await tab.evaluate(() => window.scrollBy(0, 4000)); await sleep(2000); }
      await collect();
    },
  };
})();
"ok";
`;

interface Shown { ms: number | null; longMs: number }
interface Seen { outside: string[]; violations: string[]; failed: string[] }
interface Annotation { type: string; description: string }
export interface WalkTest { title: string; annotations: Annotation[]; errors: string[] }
export interface StepFailure { path: string; step: string; error: string }

const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0]!;
const js = (value: unknown) => JSON.stringify(value);
/** A tab that closed or a REPL call that never answered gets a new tab before the step runs again. */
const tabGone = (error: unknown) => /Target closed|has been closed|detached|crash|timed? ?out/i.test(String(error));

/** The failure messages a test ends with, in the order offline.spec.ts checked them; the first failed check of expectClean ends the list. */
export function testErrors(failures: readonly StepFailure[], pages: number, seen: Seen, egress: string[] | Error): string[] {
  const errors: string[] = [];
  if (failures.length) errors.push(`${new Set(failures.map(failure => failure.path)).size} of ${pages} pages failed\n\nReceived: ${JSON.stringify(failures, null, 2)}`);
  const checks: [string, string[] | Error][] = [
    ["browser requests to another host", seen.outside],
    ["CSP violations", seen.violations],
    ["5xx answers and missing assets from the dev server", seen.failed],
    ["outside calls the dev server refused (GET /__demo/egress)", egress],
  ];
  for (const [what, found] of checks) {
    if (found instanceof Error) { errors.push(`${what}: ${found.message}`); break; }
    if (found.length) { errors.push(`${what}\n\nExpected: []\nReceived: ${JSON.stringify([...new Set(found)], null, 2)}`); break; }
  }
  return errors;
}

/** The Playwright-shaped JSON report demo-sandbox.ts reads (readWalk). */
export function walkReport(startedAt: number, tests: readonly WalkTest[]): WalkReport {
  return {
    stats: { startTime: new Date(startedAt).toISOString() },
    suites: [{ file: WALK_SOURCE, specs: tests.map(test => ({ title: test.title, file: WALK_SOURCE, tests: [{ results: [{
      status: test.errors.length ? "failed" : "passed", errors: test.errors.map(message => ({ message })), annotations: test.annotations,
    }] }] })) }],
  };
}

interface EgressEntry { at: string; kind: string; target: string; reason: string; world: string | null; stack: string[] }

/** One line per refused outside call at or after `since`. */
export const egressLines = (entries: readonly EgressEntry[], since: number): string[] => entries.filter(e => Date.parse(e.at) >= since)
  .map(e => `${e.at} ${e.kind} ${e.target}: ${e.reason} (world ${e.world ?? "none"}; ${e.stack[0] ?? "no app frame"})`);

/**
 * Every outside call the dev server refused since `since`, the walk's start, one line each, or the error that read gave. The record holds
 * the whole process's life, so until 10-28 a refusal one other tab hit hours before failed every walk until the next 5180 restart.
 */
async function serverEgress(since: number): Promise<string[] | Error> {
  try {
    const response = await fetch(`${BASE_URL}/__demo/egress`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) return new Error(`GET /__demo/egress gave HTTP ${response.status}`);
    return egressLines((await response.json() as { entries: EgressEntry[] }).entries, since);
  } catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

/** The REPL body that reads the 1-minute load, core count and name of the box that runs the walk's browser, from its /proc. */
export const BOX_LOAD = String.raw`const load1 = Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
const cores = fs.readFileSync("/proc/cpuinfo", "utf8").split("\n").filter(line => line.startsWith("processor")).length;
return { host: fs.readFileSync("/proc/sys/kernel/hostname", "utf8").trim(), load1: Math.round(load1 * 100) / 100, cores };`;

/** The browser box's load for one timed pass, or the error its read gave. */
const boxLoad = (repl: Repl, scenario: string, pass: string): Promise<BoxLoad> => repl.call<Omit<Extract<BoxLoad, { load1: number }>, "scenario" | "pass">>("read the box load", BOX_LOAD)
  .then(read => ({ scenario, pass, ...read }), (error: unknown) => ({ scenario, pass, host: "box", error: firstLine(error) }));

/** One stderr line per step, so a slow or stuck walk shows where it is in WALK_ERR_FILE. */
const progress = (line: string) => process.stderr.write(`step ${new Date().toISOString().slice(11, 19)}Z ${line}\n`);

/**
 * One test's tab and steps: a step that fails runs once more, on a new tab when the old one closed or stopped answering, and fails after that.
 * What each step's documents showed moves into `seen` here after the step, so a box runner that a timed-out call stopped loses none of it.
 */
function testWalk(repl: Repl) {
  const failures: StepFailure[] = [];
  const seen: Seen = { outside: [], violations: [], failed: [] };
  const keep = (found: Seen | null) => { if (found) for (const key of ["outside", "violations", "failed"] as const) seen[key].push(...found[key]); };
  async function step<T>(path: string, name: string, run: (attempt: number) => Promise<T>): Promise<T | null> {
    for (let attempt = 1; ; attempt++) {
      const began = Date.now();
      try {
        const value = await run(attempt);
        keep(await repl.call<Seen>("collect", "return await __walk.drain();").catch(() => null));
        progress(`${name} ${path}: ok in ${Date.now() - began} ms${value && typeof value === "object" && "ms" in value ? ` (page ${String(value.ms)} ms)` : ""}`);
        return value;
      } catch (error) {
        progress(`${name} ${path}: try ${attempt} failed in ${Date.now() - began} ms: ${firstLine(error)}`);
        if (tabGone(error)) await repl.call("new tab", "await __walk.reopen();").catch(() => {});
        if (attempt === 2) { failures.push({ path, step: name, error: firstLine(error) }); return null; }
      }
    }
  }
  /** Closes the test's tab and returns everything its documents showed. */
  const close = async () => { keep(await repl.call<Seen>("close the tab", "return await __walk.close();")); return seen; };
  return { step, failures, close };
}

async function scenarioTest(repl: Repl, scenario: string, since: number): Promise<WalkTest> {
  const annotations: Annotation[] = [];
  const note = (type: string, value: unknown) => annotations.push({ type, description: JSON.stringify(value) });
  await repl.call(`open a tab for ${scenario}`, "return await __walk.open();");
  const walk = testWalk(repl);
  let world = "";
  const inWorld = (path: string) => world ? `${path}?world=${encodeURIComponent(world)}` : path;
  const goto = (url: string) => repl.call<{ status: number; url: string }>(`open ${url}`, `return await __walk.goto(${js(BROWSER_URL + url)});`);

  await walk.step("/configure", "configure", async attempt => {
    if (attempt === 1) {
      const csp = (await fetch(`${BASE_URL}/configure?scenario=${scenario}`, { redirect: "manual", signal: AbortSignal.timeout(LAND_TIMEOUT_MS) })).headers.get("content-security-policy") ?? "";
      if (!csp.includes("img-src 'self'")) throw new Error(`/configure has no img-src 'self' in its CSP header: ${JSON.stringify(csp)}`);
    }
    await goto(`/configure?scenario=${scenario}`);
    const landed = await repl.call<string>("land on the world", `return await __walk.land(u => /^\\/app(\\/|$)/.test(u.pathname) && u.searchParams.has("world"), ${LAND_TIMEOUT_MS});`);
    world = new URL(landed).searchParams.get("world")!;
  });
  if (world && scenario === OLD_URL.scenario) {
    await walk.step(OLD_URL.to, "old url", async () => {
      const { status } = await goto(`${OLD_URL.from}&world=${encodeURIComponent(world)}`);
      if (status >= 400) throw new Error(`${OLD_URL.from} gave HTTP ${status}`);
      const landed = new URL(await repl.call<string>("land on the moved url", `return await __walk.land(u => u.pathname === ${js(OLD_URL.to)}, ${LAND_TIMEOUT_MS});`));
      if (landed.searchParams.get("world") !== world) throw new Error(`the old URL lost its world: ${landed.href}`);
    });
  }

  const loads = new Map<string, { landed: string; tries: Shown[] }>();
  const timeLoad = () => repl.call<Shown>("time the load", `return await __walk.timeLoad(${SHOW_TIMEOUT_MS});`);
  const landWorld = () => repl.call<string>("land on the world", `return await __walk.land(u => u.searchParams.has("world"), ${LAND_TIMEOUT_MS});`);
  for (const path of PAGES) {
    if (!world) break;
    const loaded = await walk.step(path, "load", async () => {
      const { status } = await goto(inWorld(path));
      if (status >= 400) throw new Error(`${path} gave HTTP ${status}`);
      await landWorld();
      const shown = await timeLoad();
      const landed = await repl.call<string>("read the path", "return __walk.path();");
      await repl.call("let late requests land", "await __walk.settle(3000, true);");
      return { ...shown, landed };
    });
    if (loaded) loads.set(path, { landed: loaded.landed, tries: [{ ms: loaded.ms, longMs: loaded.longMs }] });
  }
  const from = (index: number) => {
    for (let back = 1; back <= PAGES.length; back++) {
      const before = loads.get(PAGES.at(index - back)!);
      if (before) return before.landed;
    }
    return null;
  };
  const switchTo = (index: number, name: string) => {
    const target = loads.get(PAGES[index]!)!.landed;
    const start = from(index)!;
    return walk.step(target, name, async attempt => {
      if (attempt > 1 || await repl.call<string>("read the path", "return __walk.path();") !== start) {
        await goto(inWorld(start));
        await landWorld();
        await timeLoad();
      }
      return repl.call<Shown & { document: boolean }>(`switch to ${target}`, `return await __walk.timeSwitch(${js(target)}, ${SHOW_TIMEOUT_MS});`);
    });
  };
  const beforeWarmup = walk.failures.length;
  for (const index of PAGES.keys()) if (loads.has(PAGES[index]!)) await switchTo(index, "first switch");
  for (const failure of walk.failures.splice(beforeWarmup)) note("warmup-failed", { scenario, ...failure });
  const switches = new Map<string, (Shown & { document: boolean })[]>();
  for (let round = 1; round <= TRIES; round++) {
    note("box-load", { ...await boxLoad(repl, scenario, `switch ${round}`), at: new Date().toISOString() });
    for (const [index, path] of PAGES.entries()) {
      if (!loads.has(path)) continue;
      const switched = await switchTo(index, `timed switch ${round}`);
      if (switched) switches.set(path, [...(switches.get(path) ?? []), switched]);
    }
  }
  for (let round = 2; round <= TRIES; round++) {
    note("box-load", { ...await boxLoad(repl, scenario, `load ${round}`), at: new Date().toISOString() });
    for (const [path, loaded] of loads) {
      const again = await walk.step(path, `load ${round}`, async () => {
        await goto(inWorld(path));
        await landWorld();
        return timeLoad();
      });
      if (again) loaded.tries.push(again);
    }
  }
  for (const path of PAGES) {
    const loaded = loads.get(path);
    note("page-timing", {
      scenario, path: loaded?.landed ?? path,
      switches: (switches.get(path) ?? []).map(({ ms, longMs, document }) => ({ ms, long_ms: longMs, document })),
      loads: (loaded?.tries ?? []).map(({ ms, longMs }) => ({ ms, long_ms: longMs })),
    });
  }
  for (const failure of walk.failures) note("page-failed", { scenario, ...failure });
  const seen = await walk.close();
  return { title: scenarioTitle(scenario), annotations, errors: testErrors(walk.failures, PAGES.length, seen, await serverEgress(since)) };
}

async function marketingTest(repl: Repl, since: number): Promise<WalkTest> {
  const annotations: Annotation[] = [];
  await repl.call("open a tab for the marketing pages", "return await __walk.open();");
  const walk = testWalk(repl);
  for (const path of MARKETING_PAGES) {
    await walk.step(path, "load", async () => {
      const { status } = await repl.call<{ status: number }>(`open ${path}`, `return await __walk.goto(${js(BROWSER_URL + path)});`);
      if (status >= 400) throw new Error(`${path} gave HTTP ${status}`);
      await repl.call("let late requests land", "await __walk.settle(2000, false);");
    });
  }
  for (const failure of walk.failures) annotations.push({ type: "page-failed", description: JSON.stringify({ scenario: "marketing", ...failure }) });
  const seen = await walk.close();
  return { title: MARKETING_TITLE, annotations, errors: testErrors(walk.failures, MARKETING_PAGES.length, seen, await serverEgress(since)) };
}

/**
 * A REPL call that ran after Aside's REPL lost its scope. On 11-02 at 04:42Z, 3 min after the Mac booted at load 237, one call ended
 * "fetch failed: other side closed" and every later call of that walk read "'__walk' is not defined", so all 3 tests failed unrun.
 */
const walkLost = (error: unknown) => /__walk'? is not defined/.test(String(error));

/** The REPL with the walk defined in it: a call that finds the walk gone defines it again, opens a new tab and runs once more. */
export function walkRepl(repl: Repl): Repl {
  const define = () => repl.call("define the walk", REPL_LIB.replace(/"ok";\s*$/, "") + "return 'ok';");
  return {
    async call<T>(title: string, body: string): Promise<T> {
      try { return await repl.call<T>(title, body); }
      catch (error) {
        if (!walkLost(error)) throw error;
        progress(`${title}: the REPL lost the walk, so it is defined again on a new tab`);
        await define();
        if (!body.includes("__walk.open()")) await repl.call("new tab", "return await __walk.open();");
        return repl.call<T>(title, body);
      }
    },
    stop: () => repl.stop(),
  };
}

/** A test that could not run at all, such as one whose tab never opened, as one failed spec. */
const brokenTest = (title: string, error: unknown): WalkTest => ({ title, annotations: [], errors: [`the test did not run: ${firstLine(error)}`] });

export async function runWalk(box: Repl, now: () => number = Date.now): Promise<WalkReport> {
  const startedAt = now();
  const repl = walkRepl(box);
  await box.call("define the walk", REPL_LIB.replace(/"ok";\s*$/, "") + "return 'ok';");
  const tests: WalkTest[] = [];
  for (const scenario of SCENARIOS) tests.push(await scenarioTest(repl, scenario, startedAt).catch(error => brokenTest(scenarioTitle(scenario), error)));
  tests.push(await marketingTest(repl, startedAt).catch(error => brokenTest(MARKETING_TITLE, error)));
  return walkReport(startedAt, tests);
}

/** The Mac's last sleep and wake as `sysctl -n kern.sleeptime kern.waketime` prints them, `{ sec = 1796264400, usec = 5 } Thu Dec  3 ...`, in ms. */
export function sleepWake(text: string): { sleptAt: number; wokeAt: number } | null {
  const [slept, woke] = text.split("\n").map(line => /sec = (\d+), usec = (\d+)/.exec(line)).map(match => match ? Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000) : NaN);
  return Number.isFinite(slept) && Number.isFinite(woke) ? { sleptAt: slept!, wokeAt: woke! } : null;
}

/**
 * The stderr line of the 45 min stop. A Mac that slept or woke after the walk started gets a WALK_SLEPT line, which the precheck reads as a
 * gap; the box Chrome loads 5180 through a tunnel to the Mac, so the walk's calls fail while it sleeps. Any other stop is a hung walk.
 */
export function stopLine(startedAt: number, stoppedAt: number, mac: { sleptAt: number; wokeAt: number } | null): string {
  if (!mac || Math.max(mac.sleptAt, mac.wokeAt) < startedAt) return `demo-sandbox-walk: the walk ran past ${WALK_TIMEOUT_MS / 60_000} min and stopped`;
  const at = (ms: number) => new Date(ms).toISOString().slice(11, 19) + "Z";
  return `${WALK_SLEPT}the walk started ${at(startedAt)} and stopped ${at(stoppedAt)}, and the Mac last slept at ${at(mac.sleptAt)} and woke at ${at(mac.wokeAt)}, so the walk stopped with no report`;
}

/** The Mac's last sleep and wake, or null where sysctl has no kern.waketime, such as on Linux. */
function readSleepWake(): { sleptAt: number; wokeAt: number } | null {
  try { return sleepWake(execFileSync("sysctl", ["-n", "kern.sleeptime", "kern.waketime"], { encoding: "utf8", timeout: 5_000 })); } catch { return null; }
}

async function main(): Promise<void> {
  const repl = boxRepl(...boxCommand(), CALL_TIMEOUT_MS);
  const startedAt = Date.now();
  const hardStop = setTimeout(() => { process.stderr.write(stopLine(startedAt, Date.now(), readSleepWake()) + "\n"); repl.stop(); process.exit(1); }, WALK_TIMEOUT_MS);
  try {
    await repl.call("check the box browser", "return 'ok';").catch(error => { throw new Error(`the box browser did not answer: ${firstLine(error)}`); });
    const report = await runWalk(repl);
    const file = join(REPO, WALK_FILE);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify(report, null, 2) + "\n");
    await rename(`${file}.tmp`, file);
  } catch (error) {
    process.stderr.write(`demo-sandbox-walk: ${firstLine(error)}\n`);
    process.exitCode = 1;
  } finally {
    clearTimeout(hardStop);
    repl.stop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
