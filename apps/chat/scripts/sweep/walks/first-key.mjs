// A walk for the sweep's rig container: where does the first key of a Cmd K opening spend its time before the page's own rows paint (p488)?
// On 12-02 the owner's first key of an opening logged firstRows 266 ms against the search call's 257 ms, so its rows came with the answer,
// while his last key showed rows 9 ms after it. For several first keys it reads the Event Timing entries of the key (the handler's own
// time, then the render to the next paint), the long tasks around it, and when a Messages row first showed and whether the answer was
// still pending then. It writes nothing: every call but a GET is answered here with {"ok":true}.
//
// Run it through Komodo:   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/first-key
// It writes runs/<label>/first-key-<pass>.json.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const KEYS = (process.env.WALK_KEYS ?? "p,d,s,k,a,c").split(",");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `first-key-${pass}.json`), JSON.stringify({ pass, version: about.version, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`first-key:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  await context.route("**/api/**", route => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
  const page = await context.newPage();
  await page.addInitScript(() => {
    const log = { events: [], long: [] };
    window.__fk = log;
    try {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) log.events.push({ name: e.name, start: e.startTime, ps: e.processingStart, pe: e.processingEnd, dur: e.duration });
      }).observe({ type: "event", buffered: true, durationThreshold: 16 });
    } catch { /* WebKit without Event Timing */ }
    try {
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) log.long.push({ start: e.startTime, dur: e.duration });
      }).observe({ type: "longtask", buffered: true });
    } catch { /* no long tasks */ }
  });
  await page.goto(`${ctx.base}/`);
  await page.locator("button.search-pill").waitFor();
  await page.waitForTimeout(5000);
  const keys = [];
  for (const key of KEYS) {
    await page.locator("button.search-pill").click();
    const palette = page.locator("[data-search-palette]");
    const field = palette.getByRole("combobox");
    await field.waitFor();
    await field.fill("");
    await page.waitForTimeout(800);
    const from = await page.evaluate(() => {
      const box = window.__fk;
      box.first = undefined;
      const input = document.querySelector("[data-search-palette] [role=combobox]");
      const palette = document.querySelector("[data-search-palette]");
      input.addEventListener("keydown", event => {
        box.keyAt = event.timeStamp;
        const tick = () => {
          const rows = palette.querySelectorAll("[role=group][aria-label='Messages'] [data-search-result]").length;
          if (rows && !box.first) box.first = { at: performance.now() - box.keyAt, rows, pending: !!palette.querySelector("[data-testid=search-pending]") };
          if (!box.first) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }, { once: true, capture: true });
      return performance.now();
    });
    await field.press(key);
    await page.waitForTimeout(1500);
    const got = await page.evaluate(since => {
      const box = window.__fk;
      return {
        first: box.first,
        events: box.events.filter(e => e.start >= since).map(e => ({ name: e.name, handler: Math.round(e.pe - e.ps), wait: Math.round(e.ps - e.start), render: Math.round(e.start + e.dur - e.pe), dur: Math.round(e.dur) })),
        long: box.long.filter(e => e.start >= since).map(e => ({ at: Math.round(e.start - box.keyAt), dur: Math.round(e.dur) })),
        count: document.querySelector("[data-search-palette] [data-testid=search-count]")?.textContent ?? "",
      };
    }, from);
    keys.push({ key, ...got });
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
  }
  await context.close();
  return { keys };
}
