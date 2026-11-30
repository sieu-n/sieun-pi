// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: after a click on a search filter chip, how
// long until the page gets its next frame and the dropdown is drawn? On 11-30 the In dropdown stayed at opacity 0 for 0.3 to 0.6 s
// after the click in 5 of 8 WebKit passes of walks/search-filters.mjs, with the page's frame count standing still (p474).
//
// It opens Cmd K on the chat the rig's proxy fronts, live :5184, types a query and opens the In dropdown OPENS times in each case. A page
// script stamps every animation frame, a 10 ms timer, the press, the dropdown's insertion and the first frame at which its computed
// opacity is 1. Per open it reports, in ms from the press: `insert`, `frame` (the first frame after the insertion), `drawn` (opacity 1),
// and the longest wait between two frames (`frameGap`) and between two timer ticks (`taskGap`) in the first second. A long frameGap with
// a short taskGap is a page that waits for a frame with its main thread free.
// The cases change one thing each: `base` as the owner's window (2 device pixels a px), `no-animation` with the popover's enter animation
// off, `no-blur` with every backdrop-filter off, and `1x` at 1 device pixel a px. Chromium runs `base` for comparison.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}.
//
// Run it through Komodo, as every use of the rig:   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/popover-frames
// It writes runs/<label>/popover-frames-<pass>.json.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const QUERY = process.env.WALK_QUERY ?? "ddd";
const OPENS = 6;
const CASES = [
  { name: "base", scale: 2 },
  { name: "no-animation", scale: 2, css: ".popover.measured { animation: none !important; }" },
  { name: "no-blur", scale: 2, css: "* { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }" },
  { name: "1x", scale: 1 },
];

export default async function run(ctx) {
  const outFile = process.argv[4];
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(dirname(outFile), `popover-frames-${pass}.json`), JSON.stringify({ pass, version: about.version, web: about.web, results }, null, 1));
  for (const engine of [webkit, chromium]) {
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      for (const one of engine === chromium ? CASES.slice(0, 1) : CASES) {
        const result = { engine: `${engine.name()} ${browser.version()}`, case: one.name };
        results.push(result);
        try {
          Object.assign(result, await opens(browser, ctx, one));
        } catch (error) {
          result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
        }
        save();
        console.error(JSON.stringify(result).slice(0, 1500));
      }
    } finally {
      await browser?.close();
    }
    ctx.mark(`popover-frames:${pass}:${engine.name()}`);
  }
}

/** The page script: stamps frames, timer ticks, presses, popover insertions and the first frame a popover reads opacity 1. */
function recorder() {
  const log = (window.__frames = { frames: [], ticks: [], down: null, insert: null, drawn: null });
  const frame = () => {
    const now = performance.now();
    log.frames.push(now);
    if (log.insert !== null && log.drawn === null) {
      const popover = document.querySelector(".popover");
      if (popover && getComputedStyle(popover).opacity === "1") log.drawn = now;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  setInterval(() => log.ticks.push(performance.now()), 10);
  document.addEventListener("pointerdown", () => { if (log.down === null) log.down = performance.now(); }, true);
  const watch = () => new MutationObserver((changes) => {
    for (const change of changes) for (const node of change.addedNodes) if (node.nodeType === 1 && node.classList.contains("popover") && log.insert === null) log.insert = performance.now();
  }).observe(document.documentElement, { childList: true, subtree: true });
  if (document.documentElement) watch();
  else document.addEventListener("readystatechange", watch, { once: true });
}

async function opens(browser, ctx, one) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: one.scale, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  await context.route("**/api/**", (route) => (route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
  await context.addInitScript(recorder);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  try {
    await page.goto(`${ctx.base}/`);
    await page.locator("button.search-pill").waitFor();
    if (one.css) await page.addStyleTag({ content: one.css });
    await page.waitForTimeout(3000);
    await page.locator("button.search-pill").click();
    const palette = page.locator("[data-search-palette]");
    await palette.locator("input").first().fill(QUERY);
    await palette.getByTestId("search-count").waitFor();
    await page.waitForTimeout(1500);
    const chip = palette.locator("[data-search-filters]").getByRole("button", { name: "In", exact: true });
    const dropdown = page.getByRole("dialog", { name: "In", exact: true });
    const tries = [];
    for (let n = 0; n < OPENS; n += 1) {
      await page.evaluate(() => Object.assign(window.__frames, { frames: [], ticks: [], down: null, insert: null, drawn: null }));
      await page.waitForTimeout(300);
      await chip.click();
      await dropdown.waitFor();
      await page.waitForTimeout(1500);
      tries.push(await page.evaluate(() => {
        const log = window.__frames;
        const from = log.down ?? log.insert;
        const gap = (stamps) => {
          const within = [from, ...stamps.filter(at => at > from && at < from + 1000)];
          return Math.round(Math.max(0, ...within.slice(1).map((at, i) => at - within[i])));
        };
        const after = log.insert === null ? undefined : log.frames.find(at => at > log.insert);
        const ms = at => (at === null || at === undefined ? null : Math.round(at - from));
        return { insert: ms(log.insert), frame: ms(after), drawn: ms(log.drawn), frameGap: gap(log.frames), taskGap: gap(log.ticks), frames: log.frames.filter(at => at > from && at < from + 1000).length };
      }));
      await page.keyboard.press("Escape");
      await dropdown.waitFor({ state: "hidden" });
    }
    const sorted = key => tries.map(one => one[key]).filter(value => value !== null).sort((a, b) => a - b);
    return { tries, drawn: sorted("drawn"), frameGap: sorted("frameGap"), taskGap: sorted("taskGap"), errors };
  } finally {
    await context.close();
  }
}
