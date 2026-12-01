// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a channel's account chip of a member
// name the provider that member runs on, as the member's DM does? On 12-01 the chip of a test member on gpt-6.1-sol read "No Claude
// account" in its channel and "No Codex account" in its DM (~/work/p480-account-wait/page-line/shots/walk3-account-wait-chromium-channel.png).
//
// In Chromium and in WebKit, on the chat the rig's proxy fronts, live :5184, it opens a test channel with one test member on Codex and one
// on Claude, both made from the box before the run (~/work/p480-account-wait/page-line/chip-setup.mjs up). Per engine:
//   1. the channel's header has one chip per member, and each chip's text, with the provider the server's own read of that member names;
//   2. the Codex member's chip opens the picker of its own provider, by the picker's name;
//   3. the Codex member's DM shows the chip with the same text as the channel's.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}.
//
//   node ~/work/p480-account-wait/page-line/chip-setup.mjs up
//   sh ~/work/p155-sweep/run.sh <label> ../walks/account-chip
//   node ~/work/p480-account-wait/page-line/chip-setup.mjs down
// It writes runs/<label>/account-chip.json and account-chip-<engine>-<step>.png. The rig's second pass ("kept") does nothing.
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const askFile = join(dirname(dirname(out)), "rig", "account-chip.json");
  if (!existsSync(askFile)) throw new Error(`no ${askFile}: run chip-setup.mjs up first`);
  const ask = JSON.parse(readFileSync(askFile, "utf8"));
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "account-chip.json"), JSON.stringify({ version: me.version, web: me.web, ask, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), steps: {} };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      await one(browser, ctx, ask, result, join(out, `account-chip-${engine.name()}`));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`account-chip:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx, ask, result, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  const refused = [];
  await context.route("**/api/**", route => {
    const request = route.request();
    if (request.method() === "GET") return route.continue();
    refused.push(`${request.method()} ${new URL(request.url()).pathname}`);
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  const header = page.locator("section.conversation").first();
  const chips = header.getByTestId("account-chip");
  const chipOf = agent => chips.and(page.locator(`[data-agent="${agent}"]`));
  /** A chip's words as drawn, "Auto No Codex account": its mode and its account name, without the name its avatar holds for a screen reader. */
  const text = async chip => (await chip.locator(".mode, .name").allTextContents()).map(part => part.trim()).join(" ");
  /** The server's own read of a member with no model named, as the channel's page asks it: the model it says and that provider's account. */
  const server = async agent => {
    const view = await (await fetch(`${ctx.base}/api/accounts?thread=${agent}`)).json();
    const provider = view.providers?.find(entry => entry.provider === view.model?.provider);
    return { model: view.model ?? null, account: provider?.resolution?.email ?? null, error: provider?.resolution?.error ?? provider?.error ?? null };
  };
  const steps = result.steps;
  try {
    await page.goto(`${ctx.base}/#/c/${ask.room}`);
    await chips.first().waitFor();
    await page.waitForTimeout(1500);
    steps.channel = {
      chips: await chips.count(),
      codex: { text: await text(chipOf(ask.codex.id)), server: await server(ask.codex.id) },
      claude: { text: await text(chipOf(ask.claude.id)), server: await server(ask.claude.id) },
    };
    await page.screenshot({ path: `${shot}-channel.png` });
    await page.locator("header, .header, section.conversation > :first-child").first().screenshot({ path: `${shot}-channel-header.png` }).catch(() => {});

    await chipOf(ask.codex.id).click();
    const picker = page.getByRole("dialog").filter({ hasText: "Auto" }).first();
    await picker.waitFor();
    steps.picker = { name: await picker.getAttribute("aria-label"), options: await picker.getByRole("option").count() };
    await page.screenshot({ path: `${shot}-channel-picker.png` });
    await page.keyboard.press("Escape");

    await page.goto(`${ctx.base}/#/c/${ask.codex.dm}`);
    await page.locator(`section.conversation [data-testid="dm-title-button"]`).waitFor();
    await chips.first().waitFor();
    await page.waitForTimeout(1500);
    steps.dm = { chips: await chips.count(), text: await text(chips.first()) };
    steps.same = steps.dm.text === steps.channel.codex.text;
    await page.screenshot({ path: `${shot}-dm.png` });
  } finally {
    result.refused = [...new Set(refused)];
    result.pageErrors = errors;
    await context.close();
  }
}
