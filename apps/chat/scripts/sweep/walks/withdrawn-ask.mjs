// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does an ask the agent withdrew show its why under
// it, and does his Dismiss clear it (web/src/pages/board/AskCard.svelte, chat-board.ts `withdraws`, p499)? The box has no WebKit libraries,
// so test/board/withdrawn-ask.spec.ts covers Chrome on the fixture and this walk covers both engines on live :5184.
//
// The plan is <sweep data>/p499-withdrawn.json, { "agent": "<test agent id>", "todo": "t1" }: a throwaway test agent whose ask was withdrawn,
// which For you leaves out. In Chromium and in WebKit it opens #/board/<agent>, reads the ask's withdrawn line and saves a shot.
// It writes nothing: every call but a GET is answered here with {"ok":true}.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/withdrawn-ask
// It writes runs/<label>/withdrawn-ask-<pass>.json and withdrawn-ask-<pass>-<engine>.png.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  const out = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const plan = JSON.parse(readFileSync(join(dirname(dirname(out)), "p499-withdrawn.json"), "utf8"));
  const results = [];
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name() };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
      context.setDefaultTimeout(60_000);
      await context.route("**/api/**", route => route.request().method() === "GET" ? route.continue() : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
      const page = await context.newPage();
      await page.goto(`${ctx.base}/#/board/${plan.agent}`);
      // The board page lists only open asks, so after his Dismiss the ask is gone and the page's Check-in section says it has drawn.
      const ask = page.locator(`.ask[data-board-id="${plan.todo}"]`);
      await Promise.race([ask.waitFor(), page.getByRole("region", { name: "Check-in" }).waitFor()]);
      await page.waitForTimeout(1500);
      result.shown = await ask.count() > 0;
      result.withdrawn = result.shown ? await ask.locator("[data-withdrawn]").textContent({ timeout: 2000 }).catch(() => null) : null;
      result.shot = join(out, `withdrawn-ask-${pass}-${engine.name()}.png`);
      await page.screenshot({ path: result.shot });
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    writeFileSync(join(out, `withdrawn-ask-${pass}.json`), JSON.stringify({ pass, plan, results }, null, 1));
    ctx.mark(`withdrawn-ask:${pass}:${engine.name()}`);
    console.error(JSON.stringify(result));
  }
}
