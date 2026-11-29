// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does Settings > About list every part of
// both boxes, one line each, inside the page? The owner asked under the About post "is this the whole estate? hb relay, obs shit,
// tokscale(?) token usage thing" (#sw-factory-build p257, 11-30), when About showed 5 values per box.
//
// In Chromium and in WebKit it opens #/settings/about on the chat the rig's proxy fronts, live :5184, in a 1512 x 945 window at 2 device
// pixels a px. It reads each box's part count, headings and faults from the page, how long GET /api/about took, whether any row is taller
// than one line or wider than the page, and saves three shots a pass: the window as it opens, the whole page in a window as tall as its
// content, and Settings > Hosts to compare the frame with.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, so it posts no timing line, and the rig's proxy
// refuses every write but the sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/about-estate
// It writes runs/<label>/about-estate-<pass>.json and about-estate-<pass>-<engine>[-all|-hosts].png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `about-estate-${pass}.json`), JSON.stringify({ pass, version: me.version, web: me.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx, join(out, `about-estate-${pass}-${engine.name()}`)));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`about-estate:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 2000));
  }
}

async function one(browser, ctx, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(90_000);
  const refused = [];
  const aboutCalls = [];
  await context.route("**/api/**", (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    refused.push(`${request.method()} ${new URL(request.url()).pathname}`);
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  page.on("requestfinished", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/about") aboutCalls.push({ query: url.search, ms: Math.round(request.timing().responseEnd) });
  });
  try {
    // A load of the room list first, so the count of About reads before the page opens is a real one.
    await page.goto(`${ctx.base}/`);
    await page.getByRole("navigation").first().waitFor();
    await page.waitForTimeout(3000);
    const readsBeforeOpen = aboutCalls.length;
    await page.goto(`${ctx.base}/#/settings/about`);
    await page.getByTestId("about-hosts").waitFor();
    // The first answer is the server's last listing; the page then waits once for the fresh one.
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="part-count"]').length >= 2, null, { timeout: 90_000 }).catch(() => {});
    await page.waitForTimeout(aboutCalls.some(call => call.query === "?wait=1") ? 500 : 20_000);
    const read = () => page.evaluate(() => {
      const edge = document.documentElement.clientWidth;
      return [...document.querySelectorAll('[data-testid^="about-host-"]')].map((box) => {
        const rows = [...box.querySelectorAll("[data-part]")];
        return {
          box: box.querySelector("h2")?.textContent,
          state: box.querySelector(".state")?.textContent?.replace(/\s+/g, " ").trim(),
          count: box.querySelector('[data-testid="part-count"]')?.textContent ?? null,
          faults: [...box.querySelectorAll("[data-wrong]")].map(row => row.textContent.replace(/\s+/g, " ").trim()),
          behind: rows.filter(row => / (behind|out)\b/.test(row.textContent)).map(row => row.textContent.replace(/\s+/g, " ").trim()),
          groups: [...box.querySelectorAll("h3")].map(h => `${h.textContent} ${h.closest("section").querySelectorAll("[data-part]").length}`),
          showAll: [...box.querySelectorAll(".show-all")].map(button => button.textContent.trim()),
          rows: rows.length,
          tallest: Math.max(0, ...rows.map(row => Math.round(row.getBoundingClientRect().height))),
          pastEdge: rows.filter(row => row.getBoundingClientRect().right > edge + 1).length,
          cutPurposes: rows.filter((row) => { const p = row.querySelector(".purpose"); return p && p.scrollWidth > p.clientWidth; }).map(row => row.dataset.part),
        };
      });
    });
    const opened = await read();
    await page.screenshot({ path: `${shot}.png` });
    const folders = page.getByTestId("about-folders");
    if (await folders.count()) await folders.getByRole("button").first().click();
    await page.waitForTimeout(1000);
    const chevron = await folders.locator(".toggle .icon").first().evaluate(icon => getComputedStyle(icon).transform).catch(() => null);
    const folderRows = await folders.locator("[data-part]").evaluateAll(rows => rows.map(row => row.textContent.replace(/\s+/g, " ").trim())).catch(() => []);
    const height = await page.evaluate(() => document.querySelector('[data-testid="about-hosts"]').closest(".scroll").scrollHeight);
    await page.setViewportSize({ width: 1512, height: Math.min(height + 160, 8000) });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${shot}-all.png` });
    await page.setViewportSize({ width: 1512, height: 945 });
    await page.goto(`${ctx.base}/#/settings/hosts`);
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${shot}-hosts.png` });
    return { readsBeforeOpen, aboutCalls, opened, folderRows, chevron, pageHeight: height, refused: [...new Set(refused)], errors };
  } finally {
    await context.close();
  }
}
