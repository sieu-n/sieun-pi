// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: what do the search filters show and ask?
// On 11-30 the owner's shot (#sw-factory-build p285) showed Cmd K for "ddd" with six place pills on two rows, the In dropdown open on a
// "Jobs" group of job names, and 216 hits that were mostly agents' tool calls (p474).
//
// In Chromium and in WebKit it opens Cmd K on the chat the rig's proxy fronts, live :5184, in a 1512 x 945 window at 2 device pixels a px,
// types the query, and reads the place pills, what each GET /api/search carried as `place` and answered as `total`, where each hit row
// sits, the open In dropdown and its Show all popup, the menu of the row's last chip, and the results page for the same query.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, so no read mark moves, no timing line is posted
// and no recent search is saved, and the rig's proxy refuses every write but the sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   SWEEP_REPS=1 sh ~/work/p155-sweep/run.sh <label> ../walks/search-filters
// It writes runs/<label>/search-filters-<pass>.json and search-filters-<pass>-<engine>-<step>.png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const QUERY = process.env.WALK_QUERY ?? "ddd";

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `search-filters-${pass}.json`), JSON.stringify({ pass, query: QUERY, version: about.version, web: about.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx, join(out, `search-filters-${pass}-${engine.name()}`)));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`search-filters:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  const refused = [];
  await context.route("**/api/**", (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    refused.push(`${request.method()} ${new URL(request.url()).pathname}`);
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  // Every search the page asked: its params, and its answer's total and how long the browser waited for it.
  const asked = [];
  page.on("response", async (response) => {
    const url = new URL(response.url());
    if (url.pathname !== "/api/search" || response.request().method() !== "GET") return;
    const line = { q: url.searchParams.get("q"), place: url.searchParams.get("place"), in: url.searchParams.get("in") };
    asked.push(line);
    try {
      const body = await response.json();
      line.ms = Math.round(response.request().timing().responseEnd);
      line.total = body.total;
      line.where = body.hits.reduce((count, hit) => ({ ...count, [`${hit.conversation.kind}/${hit.where}`]: (count[`${hit.conversation.kind}/${hit.where}`] ?? 0) + 1 }), {});
    } catch { /* the page went away */ }
  });
  /** The answer of the last search that carried `place`, once it is in. */
  const answer = async (place) => {
    for (const from = Date.now(); Date.now() - from < 30_000;) {
      const line = asked.findLast(one => one.q === QUERY && (one.place ?? "") === place && one.total !== undefined);
      if (line) return line;
      await page.waitForTimeout(100);
    }
    return { place, missing: true };
  };
  const steps = {};
  try {
    await page.goto(`${ctx.base}/`);
    await page.locator("button.search-pill").waitFor();
    await page.waitForTimeout(3000);
    await page.locator("button.search-pill").click();
    const palette = page.locator("[data-search-palette]");
    const bar = palette.locator("[data-search-filters]");
    await palette.locator("input").first().fill(QUERY);
    await palette.getByTestId("search-count").waitFor();
    await page.waitForTimeout(1500);

    // The row: its pills and chips, whether they sit on one line, and what the search with nothing lit asked and showed.
    const buttons = () => bar.locator(".chips button").evaluateAll(list => list.map((b) => {
      const box = b.getBoundingClientRect();
      return { text: b.textContent.trim().replace(/\s+/g, " "), pressed: b.getAttribute("aria-pressed"), top: Math.round(box.top), left: Math.round(box.left) };
    }));
    const row = await buttons();
    const first = asked.findLast(one => one.q === QUERY && one.total !== undefined);
    steps.row = {
      pills: await bar.locator("[data-search-places] button").allTextContents().then(list => list.map(text => text.trim())),
      buttons: row.map(b => b.text),
      lines: new Set(row.map(b => b.top)).size,
      lit: row.filter(b => b.pressed === "true").map(b => b.text),
      asked: first,
      count: (await palette.getByTestId("search-count").textContent()).trim(),
      rows: await palette.locator("[role=group][aria-label='Messages'] [data-search-result] [data-hit-place]").evaluateAll(list => list.map(place => `${place.getAttribute("data-where")}: ${place.textContent.trim().replace(/\s+/g, " ")}`)),
    };
    await page.screenshot({ path: `${shot}-1-row.png` });

    // The In dropdown: its rows and headings, then the popup behind Show all. A frame counter starts first.
    await page.evaluate(() => {
      window.__walkFrames = 0;
      const tick = () => { window.__walkFrames += 1; requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
    });
    await page.waitForTimeout(500);
    steps.framesIdle = await page.evaluate(() => window.__walkFrames);
    await bar.getByRole("button", { name: "In", exact: true }).click();
    const dropdown = page.getByRole("dialog", { name: "In", exact: true });
    await dropdown.waitFor();
    // How the dropdown is drawn from its opening on, since a list that is in the page and not on screen reads as a dead chip.
    const drawn = () => dropdown.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      // The enter animation's own clock and the page's frame count say whether a list that stays at opacity 0 waits for a frame.
      const enter = node.getAnimations()[0];
      return {
        box: [Math.round(box.left), Math.round(box.top), Math.round(box.width), Math.round(box.height)], opacity: style.opacity, transform: style.transform, visibility: style.visibility, onTop: node.contains(top),
        frames: window.__walkFrames, hidden: document.hidden, enter: enter ? { state: enter.playState, at: enter.currentTime === null ? null : Math.round(Number(enter.currentTime)), pending: enter.pending } : null,
      };
    });
    const opening = [];
    for (const from = Date.now(); Date.now() - from < 600;) {
      opening.push([Date.now() - from, await drawn()]);
      await page.waitForTimeout(100);
    }
    steps.inOpening = opening.map(([ms, one]) => [ms, one.opacity, one.frames, one.enter]);
    steps.in = {
      opening: [opening[0], opening.at(-1)],
      placeholder: await dropdown.locator("input").first().getAttribute("placeholder").catch(() => null),
      headings: await dropdown.locator("[role=listbox] > [role=presentation]").allTextContents().then(list => list.map(text => text.trim())),
      options: await dropdown.getByRole("option").allTextContents().then(list => list.map(text => text.trim().replace(/\s+/g, " "))),
      showAll: await dropdown.getByRole("button", { name: /^Show all/ }).textContent().then(text => text.trim(), () => null),
    };
    await page.screenshot({ path: `${shot}-2-in.png` });
    await page.waitForTimeout(1500);
    steps.in.later = await drawn();
    await page.screenshot({ path: `${shot}-2-in-later.png` });
    if (steps.in.showAll) {
      await dropdown.getByRole("button", { name: /^Show all/ }).click();
      const popup = page.getByRole("dialog", { name: /^All / });
      await popup.waitFor();
      await page.waitForTimeout(600);
      steps.inAll = {
        title: await popup.getAttribute("aria-label").catch(() => null),
        options: await popup.getByRole("option").allTextContents().then(list => list.map(text => text.trim().replace(/\s+/g, " "))),
        dropdownOpacity: await dropdown.evaluate(node => getComputedStyle(node).opacity).catch(() => null),
      };
      await page.screenshot({ path: `${shot}-3-in-all.png` });
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "hidden" });
    }
    await page.keyboard.press("Escape");
    await dropdown.waitFor({ state: "hidden" });

    // Channels lit: the request carries it, and its hits include replies in channels' threads.
    const pill = name => bar.locator("[data-search-places]").getByRole("button", { name, exact: true });
    await pill("Channels").click();
    steps.channels = { asked: await answer("channels") };
    await page.waitForTimeout(800);
    steps.channels.rows = await palette.locator("[role=group][aria-label='Messages'] [data-search-result] [data-hit-place]").evaluateAll(list => list.map(place => `${place.getAttribute("data-where")}: ${place.textContent.trim().replace(/\s+/g, " ")}`));
    await page.screenshot({ path: `${shot}-4-channels.png` });
    await pill("Channels").click();
    await page.waitForTimeout(500);

    // The row's last chip: its menu's entries, none checked, then Tool calls checked.
    const last = bar.locator(".pickers button[aria-haspopup=menu]").last();
    steps.more = { chip: (await last.textContent()).trim() };
    await last.click();
    const menu = page.getByRole("menu").last();
    await menu.waitFor();
    steps.moreOpening = [];
    for (const from = Date.now(); Date.now() - from < 400;) {
      steps.moreOpening.push([Date.now() - from, await menu.evaluate(node => getComputedStyle(node).opacity), await page.evaluate(() => window.__walkFrames)]);
      await page.waitForTimeout(100);
    }
    steps.more.entries = await menu.locator("[data-menu-row]").evaluateAll(list => list.map(row => ({ text: row.textContent.trim().replace(/\s+/g, " "), role: row.getAttribute("role"), checked: row.getAttribute("aria-checked") })));
    await page.screenshot({ path: `${shot}-5-more.png` });
    await menu.getByRole("menuitemcheckbox", { name: /^Tool calls/ }).click();
    steps.tools = { asked: await answer("tools") };
    await page.waitForTimeout(800);
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(300);
    steps.tools.buttons = (await buttons()).map(b => b.text);
    steps.tools.lines = new Set((await buttons()).map(b => b.top)).size;
    await page.screenshot({ path: `${shot}-6-tools.png` });
    await page.keyboard.press("Escape").catch(() => {});

    // The results page for the same query: the same row, the same scope.
    const before = asked.length;
    await page.goto(`${ctx.base}/#/search?q=${encodeURIComponent(QUERY)}`);
    await page.getByTestId("results-count").waitFor();
    await page.waitForTimeout(1500);
    const pageBar = page.locator("[data-search-page] [data-search-filters]");
    steps.page = {
      pills: await pageBar.locator("[data-search-places] button").allTextContents().then(list => list.map(text => text.trim())),
      buttons: await pageBar.locator(".chips button").allTextContents().then(list => list.map(text => text.trim().replace(/\s+/g, " "))),
      asked: asked.slice(before).findLast(one => one.q === QUERY && one.total !== undefined),
      count: (await page.getByTestId("results-count").textContent()).trim(),
      address: new URL(page.url()).hash,
    };
    await page.screenshot({ path: `${shot}-7-page.png` });
    await pageBar.getByRole("button", { name: "In", exact: true }).click();
    await page.getByRole("dialog", { name: "In", exact: true }).waitFor();
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${shot}-8-page-in.png` });
    return { steps, asked, refused: [...new Set(refused)], errors };
  } catch (error) {
    await page.screenshot({ path: `${shot}-failed.png` }).catch(() => {});
    return { steps, asked, refused: [...new Set(refused)], errors, error: String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ") };
  } finally {
    await context.close();
  }
}
