// A walk for the sweep's rig container: how long does the owner wait, at his 200 ms round trip, from a key in Cmd K to the first message
// rows, and from it to the server's exact count (p488)? It types each query at 150 ms a key in Chromium and WebKit on the chat the rig's
// proxy fronts, live :5184, and logs every frame: the field's text, the Messages rows, the count and whether the answer is pending.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, so no read mark moves, no timing line is posted
// and no recent search is saved, and the rig's proxy refuses every write but the sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/instant-results
// It writes runs/<label>/instant-results-<pass>.json and instant-results-<pass>-<engine>-<query>-<step>.png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const QUERIES = (process.env.WALK_QUERIES ?? "ddd,sw-factory-build").split(",");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `instant-results-${pass}.json`), JSON.stringify({ pass, version: about.version, web: about.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx, join(out, `instant-results-${pass}-${engine.name()}`)));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`instant-results:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

/** Per key: the ms from its keydown to the first frame that shows message rows for the field's text, and to the frame with the count. */
function perKey(log) {
  return log.keys.map((key, n) => {
    const next = log.keys[n + 1]?.at ?? Infinity;
    const frames = log.frames.filter(f => f.at >= key.at && f.at < next && f.text === key.text);
    const rows = frames.find(f => f.rows > 0 || f.count);
    const counted = frames.find(f => f.count);
    return { text: key.text, rowsMs: rows ? Math.round(rows.at - key.at) : null, heldRows: rows && !rows.count ? rows.rows : 0, countMs: counted ? Math.round(counted.at - key.at) : null };
  });
}

async function one(browser, ctx, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  await context.route("**/api/**", (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  const out = { queries: {} };
  await page.goto(`${ctx.base}/`);
  await page.locator("button.search-pill").waitFor();
  // The page reads the recent-message feed once it is idle, as on his Mac after a load.
  await page.waitForTimeout(4000);
  // One search: type `query` key by key in a fresh Cmd K and log every frame; `label` names it in the output and the shots.
  const search = async (query, label) => {
    await page.locator("button.search-pill").click();
    const palette = page.locator("[data-search-palette]");
    const field = palette.getByRole("combobox");
    await field.waitFor();
    await field.fill("");
    await page.evaluate(() => {
      const log = { keys: [], frames: [] };
      window.__p488 = log;
      const input = document.querySelector("[data-search-palette] [role=combobox]");
      input.addEventListener("keydown", event => log.keys.push({ at: event.timeStamp, text: "" }), true);
      input.addEventListener("input", () => { const key = log.keys.at(-1); if (key) key.text = input.value; }, true);
      const tick = () => {
        const group = document.querySelector("[data-search-palette] [role=group][aria-label='Messages'], [data-search-palette] [role=group][aria-label='Most relevant']");
        const count = document.querySelector("[data-search-palette] [data-testid=search-count]")?.textContent?.trim() ?? "";
        log.frames.push({
          at: performance.now(), text: input.value, rows: group ? group.querySelectorAll("[data-search-result]").length : 0, count,
          pending: !!document.querySelector("[data-search-palette] [data-testid=search-pending]"),
          first: group?.querySelector("[data-search-result]")?.getAttribute("data-key") ?? "",
          y: Math.round(group?.querySelector("[data-search-result]")?.getBoundingClientRect().top ?? -1),
          tops: count && group ? [...group.querySelectorAll("[data-search-result]")].slice(0, 30).map(row => `${row.getAttribute("data-key")}@${Math.round(row.getBoundingClientRect().top)}`) : [],
          pages: !!document.querySelector("[data-search-palette] [role=group][aria-label='Pages']"),
        });
        if (log.frames.length < 20000) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await field.pressSequentially(query, { delay: 150 });
    // The frame right after the last key: the rows the page drew before the server's answer.
    await page.screenshot({ path: `${shot}-${label}-1-key.png` });
    await palette.getByTestId("search-count").waitFor({ timeout: 15_000 }).catch(() => undefined);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${shot}-${label}-2-answer.png` });
    const log = await page.evaluate(() => window.__p488);
    const last = log.frames.at(-1);
    // Whether the first message row of the final words changed, or moved on the screen, after it first showed: a jump under the pointer.
    const shown = log.frames.filter(f => f.text === query && f.rows > 0);
    // After the answer's count shows, each message row's top must hold, also when the Pages group comes in.
    const answered = log.frames.filter(f => f.text === query && f.count);
    const firstTop = new Map();
    const moved = new Set();
    for (const frame of answered) for (const one of frame.tops) {
      const [key, top] = one.split("@");
      if (!firstTop.has(key)) firstTop.set(key, top);
      else if (firstTop.get(key) !== top) moved.add(`${key} ${firstTop.get(key)}->${top}`);
    }
    out.queries[label] = {
      keys: perKey(log), count: last.count, rows: last.rows, firstRowChanged: new Set(shown.map(f => f.first)).size > 1, firstRowYs: [...new Set(shown.map(f => f.y))],
      pagesShown: last.pages, pagesAfterCount: !!answered[0] && !answered[0].pages && last.pages, movedAfterCount: [...moved],
    };
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
  };
  for (const query of QUERIES) await search(query, query);
  // A reload with the same profile, as every release does to his page: the feed comes back from IndexedDB, so the first search after
  // it should show rows before the server answers, with no wait for the feed's read.
  await page.reload();
  await page.locator("button.search-pill").waitFor();
  await page.waitForTimeout(1000);
  await search(QUERIES[0], `${QUERIES[0]}-after-reload`);
  out.errors = errors;
  await context.close();
  return out;
}
