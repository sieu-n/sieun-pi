// One pass of the p155 sweep: opens the live chat through the HTTP/2 front with one browser profile and runs each screen group's walk
// (groups/<name>.mjs) in order. Each group drives the screens the way the owner clicks them; the page's own timing lines land in the
// front's timings file and score.mjs reads them as the d2 duty does.
// Beside <out.json> (<pass>-walk.json) it writes what score.mjs needs to say where a slow call's time went (~/work/p155-sweep/rig-split.md):
//   <pass>-chrome.jsonl  one line per /api request the browser finished: { m, p, start, t, rid, s }, with start in epoch ms, t the
//     browser's own Resource Timing of it in ms from start (connectStart, secureConnectionStart, connectEnd, requestStart, responseStart,
//     responseEnd; -1 where it had none) and rid the proxy's line id from the answer's x-sweep-rid header.
//   <pass>-lag.jsonl  { at, src, max } for each second in which a 100 ms timer came over 20 ms late, src "walk" for this process (which
//     does almost nothing, so its lag is a wait for a core) and "page" for the page's main thread.
// Usage: node sweep.mjs <base url> <profile dir> <out.json> <fixture.json> [group ...]   (no group runs every file in groups/, sorted)
import { createRequire } from "node:module";
import { appendFile, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../package.json"));
const { chromium } = require("@playwright/test");
const [base, profile, outFile, fixtureFile, ...picked] = process.argv.slice(2);
const fixture = JSON.parse(readFileSync(fixtureFile, "utf8"));
const groups = picked.length ? picked : readdirSync(join(here, "groups")).filter(f => f.endsWith(".mjs")).sort().map(f => f.slice(0, -4));
const context = await chromium.launchPersistentContext(profile, { headless: true, args: ["--ignore-certificate-errors"], viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
// A locator that never finds its target fails its group after 30 s instead of holding the walk for good, and a late rejection of a wait
// nobody awaits any more is logged instead of ending the process: on 11-29 both passes died in 40-later that way, so 50-writes never ran.
context.setDefaultTimeout(30000);
process.on("unhandledRejection", error => console.error(`unhandled: ${String(error?.message ?? error).split("\n")[0]}`));
const sideFile = kind => outFile.replace(/-walk\.json$/, "") + `-${kind}.jsonl`;
const side = (kind, line) => appendFile(sideFile(kind), JSON.stringify(line) + "\n", () => {});
context.on("requestfinished", async request => {
  try {
    const url = new URL(request.url());
    if (!url.pathname.startsWith("/api/") || url.pathname === "/api/timings") return;
    const response = await request.response();
    const { startTime, ...t } = request.timing();
    side("chrome", { m: request.method(), p: url.pathname + url.search, start: startTime, t, rid: Number(response?.headers()["x-sweep-rid"]) || undefined, s: response?.status() });
  } catch { /* the page went away */ }
});
context.on("requestfailed", request => {
  const url = new URL(request.url());
  if (url.pathname.startsWith("/api/") && url.pathname !== "/api/timings") side("chrome", { m: request.method(), p: url.pathname + url.search, start: request.timing().startTime, failed: request.failure()?.errorText ?? "failed" });
});
const lagTimer = (report, every = 100) => {
  let due = performance.now() + every, max = 0, ticks = 0;
  return setInterval(() => {
    const t = performance.now();
    max = Math.max(max, Math.round(t - due));
    due = t + every;
    if (++ticks < 10) return;
    if (max > 20) report(max);
    max = 0; ticks = 0;
  }, every);
};
lagTimer(max => side("lag", { at: Date.now(), src: "walk", max })).unref();
await context.exposeBinding("__sweepLag", (_source, max) => side("lag", { at: Date.now(), src: "page", max }));
await context.addInitScript(`(${lagTimer.toString()})(max => window.__sweepLag?.(max))`);
const page = context.pages()[0] ?? await context.newPage();
const marks = [];
const load = () => Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);

/** Waits until the page has made no new request for `quietMs`, or `maxMs` passed. */
async function settle(quietMs = 1500, maxMs = 30000) {
  await page.evaluate(() => {
    if (window.__sweepCalls === undefined) {
      window.__sweepCalls = 0;
      new PerformanceObserver(l => (window.__sweepCalls += l.getEntries().length)).observe({ type: "resource" });
    }
  });
  for (let last = -1, still = Date.now(), from = Date.now(); Date.now() - from < maxMs;) {
    const n = await page.evaluate(() => window.__sweepCalls);
    if (n !== last) { last = n; still = Date.now(); } else if (Date.now() - still > quietMs) break;
    await page.waitForTimeout(200);
  }
}
/** Sets the hash as a click on a link does, then settles. */
async function go(hash, quietMs = 1500) {
  await page.evaluate(h => { location.hash = h; }, hash.replace(/^#/, ""));
  await settle(quietMs);
}
/** Makes the page post its timing lines now. */
const flush = async () => { await page.evaluate(() => dispatchEvent(new Event("pagehide"))); await page.waitForTimeout(1500); };
const mark = (name, extra = {}) => { marks.push({ name, at: Date.now(), load: load(), ...extra }); console.error(`${new Date().toISOString()} ${name}`); };

const ctx = { page, base, fixture, settle, go, flush, mark, reps: Number(process.env.SWEEP_REPS ?? 10) };
mark("open");
await page.goto(`${base}/`);
await page.locator("body").waitFor();
await settle(3000, 60000);
mark("opened");
const errors = [];
for (const name of groups) {
  mark(`group:${name}`);
  try {
    const { default: run } = await import(join(here, "groups", `${name}.mjs`));
    await run(ctx);
  } catch (error) {
    errors.push({ group: name, error: String(error?.stack ?? error) });
    console.error(`group ${name} failed: ${error}`);
    await page.screenshot({ path: outFile.replace(/-walk\.json$/, "") + `-${name}-failed.png` }).catch(() => {});
    await page.goto(`${base}/`).catch(() => {});
    await settle(2000);
  }
  await flush();
  mark(`end:${name}`);
  writeFileSync(outFile, JSON.stringify({ base, profile, groups, marks, errors, partial: true }, null, 1));
}
await flush();
mark("end");
writeFileSync(outFile, JSON.stringify({ base, profile, groups, marks, errors }, null, 1));
await context.close();
