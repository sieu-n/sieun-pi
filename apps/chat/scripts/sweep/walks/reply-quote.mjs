// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: is the quote over a reply one line inside the
// thread pane? On 11-30 the owner's shot (#sw-factory-build p253) showed #vent-dev's thread of p40 scrolled sideways: the quote of p40
// over fable auditor's p42 was 2,204 px wide in a 690 px pane (web/src/pages/channel/MessageRow.svelte `.reply-to`).
//
// In Chromium and in WebKit it opens that thread on the chat the rig's proxy fronts, live :5184, in a 1512 x 945 window at 2 device pixels
// a px with the pane 700 px wide, as in his shot. It reads the boxes of the quote and of the pane's feed and saves two shots a pass, the
// pane as it opens and after a sideways scroll of 300 px, which moves nothing when the feed is no wider than the pane.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, so opening the room moves no read mark and
// posts no timing line, and the rig's proxy refuses every write but the sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/reply-quote
// It writes runs/<label>/reply-quote-<pass>.json and reply-quote-<pass>-<engine>[-scrolled].png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const ROOM = "ch_181e61a3";
const ROOT = "p40";
const REPLY = "p42";
const LOADS = 3;

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `reply-quote-${pass}.json`), JSON.stringify({ pass, version: about.version, web: about.web, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      Object.assign(result, await one(browser, ctx, join(out, `reply-quote-${pass}-${engine.name()}`)));
      // The diagram draws after the post does, so its fade shows a moment later. Each further load says how long after the drawing.
      result.fadeTries = [];
      for (let n = 2; n <= LOADS; n++) result.fadeTries.push((await one(browser, ctx, null)).fade);
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`reply-quote:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 2000));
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
  // The route above is set before the first load, and about:blank, which a new page opens on, has no localStorage.
  await context.addInitScript(() => {
    try {
      localStorage.setItem("chat.sidePanelWidth", "700");
    } catch {}
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  try {
    await page.goto(`${ctx.base}/#/c/${ROOM}?thread=${ROOT}`);
    const pane = page.getByTestId("thread-pane");
    const reply = pane.locator(`[data-message-id="${REPLY}"]`);
    await reply.waitFor();
    const drawn = await reply.locator(".diagram-block svg").first().waitFor().then(() => Date.now(), () => null);
    await reply.locator("[data-reply-to]").evaluate(el => el.scrollIntoView({ block: "center", inline: "nearest" }));
    await page.waitForTimeout(1500);
    const read = () => reply.evaluate((row) => {
      const box = el => (el ? (({ x, y, width, height }) => ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }))(el.getBoundingClientRect()) : null);
      const feed = row.closest(".feed");
      const line = row.querySelector("[data-reply-to]");
      const text = line?.querySelector(".reply-text");
      const edge = feed.getBoundingClientRect().right;
      // The post's diagram scrolls inside its block, and its cut edge fades while more lies to the right (lib/ui/prose.css, p458).
      const view = row.querySelector(".diagram-slot .mermaid-view");
      const viewStyle = view ? getComputedStyle(view) : null;
      return {
        diagram: view ? { sideways: view.scrollWidth - view.clientWidth, fade: viewStyle.getPropertyValue("--scroll-end-fade").trim(), mask: (viewStyle.maskImage || viewStyle.webkitMaskImage || "").slice(0, 120), box: box(view) } : null,
        feed: { scrollWidth: feed.scrollWidth, clientWidth: feed.clientWidth, scrollLeft: feed.scrollLeft },
        quote: box(line),
        quoteText: text?.textContent ?? null,
        cut: text ? text.scrollWidth - text.clientWidth : null,
        body: box(row.querySelector(".body")),
        firstText: box(row.querySelector(".msg-text > :first-child")),
        wider: [...feed.querySelectorAll("*")].filter(el => el.getBoundingClientRect().right > edge + 1).slice(0, 8).map(el => `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]} ${Math.round(el.getBoundingClientRect().right - edge)}`),
      };
    });
    const opened = await read();
    // The fade's size at each read from the drawing on, until it shows or 6 s pass, and whether a 1 px scroll of the block changes it.
    const fade = { reads: [], shownMs: null, afterNudge: null };
    const fadeNow = () => reply.locator(".diagram-slot .mermaid-view").evaluate(el => getComputedStyle(el).getPropertyValue("--scroll-end-fade").trim()).catch(() => null);
    for (const from = Date.now(); Date.now() - from < 6000;) {
      const value = await fadeNow();
      fade.reads.push([drawn ? Date.now() - drawn : null, value]);
      if (parseFloat(value) > 0) { fade.shownMs = drawn ? Date.now() - drawn : null; break; }
      await page.waitForTimeout(250);
    }
    if (fade.shownMs === null) {
      await reply.locator(".diagram-slot .mermaid-view").evaluate(el => { el.scrollLeft = 1; });
      await page.waitForTimeout(300);
      fade.afterNudge = await fadeNow();
    }
    fade.reads = fade.reads.slice(0, 3).concat(fade.reads.length > 3 ? [fade.reads.at(-1)] : []);
    if (!shot) return { fade };
    await page.screenshot({ path: `${shot}.png` });
    await reply.evaluate((row) => { row.closest(".feed").scrollLeft = 300; });
    await page.waitForTimeout(500);
    const scrolled = await read();
    await page.screenshot({ path: `${shot}-scrolled.png` });
    return { opened, fade, scrolledLeft: scrolled.feed.scrollLeft, refused: [...new Set(refused)], errors };
  } finally {
    await context.close();
  }
}
