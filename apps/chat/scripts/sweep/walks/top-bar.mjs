// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: what does a conversation's top bar show at
// the owner's window width? He sent a shot of a channel's bar filled with one account chip per agent while the channel's name read
// "dev-a..." and asked to show nothing he does not act on (#sw-factory-build p294, mx9cfihu, web/src/pages/channel/Conversation.svelte).
//
// In WebKit and in Chromium, with the Mac app's layout (window.__TAURI_INTERNALS__) at 2 device pixels a px, it opens each room the ask
// file <sweep data>/rig/top-bar.json names, `{"rooms": [{"label": "channel", "id": "ch_..."}, ...]}`, at a 1277 px wide window (his
// shot was 2554 px at 2x) and at an 800 px one. Per room and width it records the bar's account chips, whether the room's name is cut, the
// description text, the buttons' names, and a shot of the bar. It writes nothing: every call but a GET is answered here with {"ok":true}.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/top-bar
// It writes runs/<label>/top-bar.json and top-bar-<engine>-<width>-<room label>.png. The rig's second pass ("kept") does nothing.
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

const WIDTHS = [1277, 800];

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const askFile = join(dirname(dirname(out)), "rig", "top-bar.json");
  if (!existsSync(askFile)) throw new Error(`no ${askFile}`);
  const ask = JSON.parse(readFileSync(askFile, "utf8"));
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "top-bar.json"), JSON.stringify({ version: me.version, web: me.web, ask, results }, null, 1));
  for (const engine of [webkit, chromium]) {
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      for (const width of WIDTHS) {
        const context = await browser.newContext({ viewport: { width, height: 800 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
        context.setDefaultTimeout(30_000);
        await context.addInitScript(() => Object.assign(window, { __TAURI_INTERNALS__: {} }));
        await context.route("**/api/**", route => (route.request().method() === "GET" ? route.continue()
          : route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' })));
        const page = await context.newPage();
        for (const room of ask.rooms) {
          const result = { engine: `${engine.name()} ${browser.version()}`, width, room: room.label, id: room.id };
          results.push(result);
          try {
            await page.goto(`${ctx.base}/#/c/${encodeURIComponent(room.id)}`);
            const bar = page.locator(`section.conversation[data-conversation="${room.id}"] > .panel-header`);
            await bar.getByTestId("conversation-title").waitFor();
            await page.waitForTimeout(4000);
            Object.assign(result, await bar.evaluate((el) => {
              const name = el.querySelector(".title-name") ?? el.querySelector("[data-testid=conversation-title]");
              const purpose = el.querySelector("[data-testid=channel-purpose]");
              return {
                barWidth: Math.round(el.getBoundingClientRect().width),
                chips: el.querySelectorAll("[data-testid=account-chip]").length,
                name: name?.textContent?.trim() ?? null,
                nameCut: name ? name.scrollWidth > name.clientWidth + 1 : null,
                purpose: purpose?.textContent?.trim() ?? null,
                controls: [...el.querySelectorAll(".actions button, .actions a")].map(b => (b.getAttribute("aria-label") || b.textContent || "").replace(/\s+/g, " ").trim()).filter(Boolean),
                overflow: el.scrollWidth > el.clientWidth + 1,
              };
            }));
            await page.screenshot({ path: join(out, `top-bar-${engine.name()}-${width}-${room.label}.png`), clip: { x: 0, y: 0, width, height: 180 } });
          } catch (error) {
            result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
          }
          save();
        }
        await context.close();
      }
    } catch (error) {
      results.push({ engine: engine.name(), error: String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ") });
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`top-bar:${engine.name()}`);
  }
}
