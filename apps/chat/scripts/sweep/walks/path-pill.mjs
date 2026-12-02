// A walk for the sweep's rig container, which has WebKit: does a file path in a sentence stay in the sentence on a phone? On 12-02 the
// owner's phone shot (#1128-api-portal-v2-dev p298 on API portal's p291) showed each path pill as a block of its own line, with the comma
// or period after it alone on the next line (web/src/lib/ui/prose.css `.artifact-link`, markdown.ts `pillText`, p535).
//
// In Chromium at 360, 393 and 430 px and in WebKit as an iPhone at 393 px, it opens the walk's test channel #p535-path-pill-walk on the
// chat the rig's proxy fronts, live :5184, where p1 holds p291's text, in the channel and as the root of its thread pane. It reads each
// path pill's line boxes and saves a shot of each view.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, and the rig's proxy refuses every write but the
// sweep's own (allow.json).
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/path-pill
// It writes runs/<label>/path-pill-<pass>.json and path-pill-<pass>-<engine>-<width>-<view>.png.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, devices, webkit } = require("@playwright/test");
const ROOM = "ch_6e6c4733";
const POST = "p1";

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, `path-pill-${pass}.json`), JSON.stringify({ pass, version: about.version, web: about.web, results }, null, 1));
  for (const [engine, widths] of [[chromium, [360, 393, 430]], [webkit, [393]]]) {
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      for (const width of widths) {
        const result = { engine: `${engine.name()} ${browser.version()}`, width };
        results.push(result);
        try {
          Object.assign(result, await one(browser, engine, ctx, width, join(out, `path-pill-${pass}-${engine.name()}-${width}`)));
        } catch (error) {
          result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
        }
        save();
        console.error(JSON.stringify(result).slice(0, 2000));
      }
    } catch (error) {
      results.push({ engine: engine.name(), error: String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ") });
      save();
    } finally {
      await browser?.close();
    }
    ctx.mark(`path-pill:${pass}:${engine.name()}`);
  }
}

async function one(browser, engine, ctx, width, shot) {
  const phone = engine === webkit ? devices["iPhone 13"] : { deviceScaleFactor: 2, isMobile: true, hasTouch: true };
  const context = await browser.newContext({ ...phone, viewport: { width, height: 860 }, ignoreHTTPSErrors: true });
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
  page.on("pageerror", (error) => errors.push(String(error).slice(0, 200)));
  const views = {};
  const frames = {};
  try {
    for (const [view, hash, scope] of [
      ["timeline", `#/c/${ROOM}`, "section.conversation"],
      ["thread", `#/c/${ROOM}?thread=${POST}`, '[data-testid="thread-pane"]'],
    ]) {
      await page.goto(`${ctx.base}/${hash}`);
      const post = page.locator(`${scope} [data-message-id="${POST}"]`);
      await post.locator("a.path-pill").nth(2).waitFor();
      await post.evaluate((el) => el.scrollIntoView({ block: "center" }));
      frames[view] = await page.evaluate(settled);
      views[view] = await post.evaluate(read);
      await page.screenshot({ path: `${shot}-${view}.png` });
    }
  } finally {
    await context.close();
  }
  return { views, frames, refused, errors };
}

/**
 * Waits until the page has drawn two frames and its animations, such as the thread pane's slide-in, have ended, and says how long that took.
 * A cold headless WebKit in a new container drew no frame for 3.4 s after the pane opened (p535, 12-02: requestAnimationFrame did not fire),
 * so the fresh pass shot the channel under a pane still at its first keyframe, opacity 0. A phone's display draws every frame.
 */
async function settled() {
  const start = performance.now();
  const frame = () => new Promise((done) => requestAnimationFrame(done));
  await Promise.race([frame().then(frame), new Promise((done) => setTimeout(done, 15_000))]);
  await Promise.race([Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)), new Promise((done) => setTimeout(done, 5_000))]);
  return Math.round(performance.now() - start);
}

/** Each path pill's line boxes, and whether the words before it and the mark after it share its first and last line (the spec's check). */
function read(li) {
  const mid = (r) => (r.top + r.bottom) / 2;
  const on = (r, line) => !!r && !!line && mid(r) >= line.top && mid(r) <= line.bottom;
  const range = (start, end) => {
    const r = document.createRange();
    if (Array.isArray(start)) r.setStart(...start);
    else r.setStartBefore(start);
    r.setEnd(...end);
    return r;
  };
  const rects = (r) => [...r.getClientRects()].filter((rect) => rect.width > 0);
  return [...li.querySelectorAll(".msg-text a.path-pill")].map((pill) => {
    const lines = [...pill.getClientRects()];
    const block = pill.parentElement;
    const right = block.getBoundingClientRect().right - parseFloat(getComputedStyle(block).paddingRight);
    const before = pill.previousSibling;
    const after = pill.nextSibling;
    const words = before?.nodeType === Node.TEXT_NODE ? rects(range([before, 0], [before, before.textContent.trimEnd().length])).at(-1) : undefined;
    const mark = after?.nodeType === Node.TEXT_NODE ? rects(range([after, 0], [after, 1]))[0] : undefined;
    const first = document.createTreeWalker(pill.querySelector(".link-text"), NodeFilter.SHOW_TEXT).nextNode();
    const head = range(pill, [first, first.textContent.indexOf("/") + 1]).getBoundingClientRect().width;
    const icon = pill.querySelector("svg").getBoundingClientRect();
    return {
      path: pill.dataset.target.slice("file:".length),
      lines: lines.length,
      heights: lines.map((r) => Math.round(r.height)),
      inSentence: on(words, lines[0]) || (!!words && right - words.right < head),
      markAfter: on(mark, lines.at(-1)),
      iconWithText: on(icon, rects(range([first, 0], [first, 1]))[0]),
    };
  });
}
