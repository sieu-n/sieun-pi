// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a DM's account chip name the account
// from its first draw, or say the placeholder "Account" while it waits for its pool read? On 12-01 a WebKit walk of a Mac agent's DM read
// the room's header at 3.2 s and the pool only at 6.7 s, and its shot showed "Account" (~/work/p491-mac-account-line/walk-webkit.png).
//
// In Chromium and in WebKit, on the chat the rig's proxy fronts, live :5184, it opens the DM named by DM_CHIP_ROOM (a test agent's DM,
// default dm_p491-wait-walk) and per engine records: when the room's header and each GET /api/accounts went out and answered, the chip's
// text at 1, 2, 4 and 8 s, and a shot at 8 s. It writes nothing: the page's every call but a GET is answered here with {"ok":true}.
//
//   sh ~/work/p155-sweep/run.sh <label> ../walks/dm-chip-first
// It writes runs/<label>/dm-chip-first.json and dm-chip-first-<engine>.png. The rig's second pass ("kept") does nothing.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const ROOM = process.env.DM_CHIP_ROOM || "dm_p491-wait-walk";

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), reads: [], chip: {} };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ignoreHTTPSErrors: true });
      await context.route("**/api/**", route => (route.request().method() === "GET" ? route.continue()
        : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
      const page = await context.newPage();
      const t0 = Date.now();
      const watched = url => url.pathname === `/api/c/${ROOM}` || url.pathname === "/api/accounts";
      page.on("request", request => { const url = new URL(request.url()); if (watched(url)) result.reads.push({ at: Date.now() - t0, went: url.pathname + url.search }); });
      page.on("response", response => { const url = new URL(response.url()); if (watched(url)) result.reads.push({ at: Date.now() - t0, answered: url.pathname + url.search, status: response.status() }); });
      await page.goto(`${ctx.base}/#/c/${ROOM}`);
      const chip = page.locator("section.conversation").first().getByTestId("account-chip");
      for (const ms of [1000, 2000, 4000, 8000]) {
        const left = ms - (Date.now() - t0);
        if (left > 0) await page.waitForTimeout(left);
        result.chip[ms] = (await chip.count()) ? (await chip.innerText()).replace(/\s+/g, " ").trim() : null;
      }
      await page.screenshot({ path: join(out, `dm-chip-first-${engine.name()}.png`) });
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
    } finally {
      await browser?.close();
    }
    writeFileSync(join(out, "dm-chip-first.json"), JSON.stringify({ version: me.version, web: me.web, room: ROOM, results }, null, 1));
    ctx.mark(`dm-chip-first:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}
