// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a room say which agent waits for a
// model account, and for how long (#1128-api-portal-v2-dev p151, 11-30: 55 to 75 minutes with no sign on the page)?
//
// In Chromium and in WebKit, on the chat the rig's proxy fronts, live :5184, it opens a test channel and a test agent's DM whose turns
// wait in pi-pool, both made from the box before the run (~/work/p480-account-wait/page-line/walk-setup.mjs up). Per engine:
//   1. the channel's waiting line names the agent and the minutes, and matches the server's `waits` of the room;
//   2. the minutes count up on the page's own clock, with no reload;
//   3. the line fits a 700 px wide window;
//   4. the DM shows the same line.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, and the rig's proxy refuses every write but the
// sweep's own (allow.json). A turn that got its account before the walk shows no line, which the result says as `started`.
//
//   node ~/work/p480-account-wait/page-line/walk-setup.mjs up
//   sh ~/work/p155-sweep/run.sh <label> ../walks/account-wait
//   node ~/work/p480-account-wait/page-line/walk-setup.mjs down
// It writes runs/<label>/account-wait.json and account-wait-<engine>-<step>.png. The rig's second pass ("kept") does nothing.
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
  const askFile = join(dirname(dirname(out)), "rig", "account-wait.json");
  if (!existsSync(askFile)) throw new Error(`no ${askFile}: run walk-setup.mjs up first`);
  const ask = JSON.parse(readFileSync(askFile, "utf8"));
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "account-wait.json"), JSON.stringify({ version: me.version, web: me.web, ask, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), steps: {} };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      await one(browser, ctx, ask, result, join(out, `account-wait-${engine.name()}`));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`account-wait:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx, ask, result, shot) {
  const waitsOf = async room => (await (await fetch(`${ctx.base}/api/c/${room}`)).json()).waits ?? [];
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
  const typing = page.locator("section.conversation .typing");
  const line = typing.getByTestId("account-wait-line");
  const minutes = typing.getByTestId("account-wait-time");
  /** The line as drawn, with the server's waits of the room and the whole minutes they give at this moment. */
  const read = async room => {
    const waits = await waitsOf(room);
    const since = waits.length ? Math.min(...waits.map(wait => wait.since)) : null;
    const drawn = (await line.count()) > 0;
    const box = drawn ? await typing.boundingBox() : null;
    const time = drawn ? await minutes.boundingBox() : null;
    return {
      text: drawn ? await line.textContent() : null, time: drawn ? await minutes.textContent() : null,
      typing: (await typing.textContent())?.trim() ?? "", server: waits.map(wait => ({ name: wait.name, for: wait.for, since: wait.since })),
      serverMinutes: since === null ? null : Math.floor((Date.now() - since) / 60_000),
      fits: box && time ? time.x + time.width <= box.x + box.width + 0.5 && box.height <= 21 : null,
    };
  };
  /** Opens a room and waits for the line: up to 150 s, since a wait shows from its first full minute. */
  const open = async room => {
    await page.goto(`${ctx.base}/#/c/${room}`);
    await page.locator("section.conversation").waitFor();
    const from = Date.now();
    while (Date.now() - from < 150_000) {
      if ((await line.count()) > 0) return true;
      if (!(await waitsOf(room)).length && Date.now() - from > 5_000) return false;
      await page.waitForTimeout(500);
    }
    return (await line.count()) > 0;
  };
  const steps = result.steps;
  try {
    if (!(await open(ask.room))) {
      steps.channel = { started: true, ...(await read(ask.room)) };
      await page.screenshot({ path: `${shot}-channel-no-line.png` });
      return;
    }
    steps.channel = await read(ask.room);
    await page.screenshot({ path: `${shot}-channel.png` });
    await typing.screenshot({ path: `${shot}-channel-line.png` });

    const before = steps.channel.time;
    const from = Date.now();
    while ((await minutes.count()) > 0 && (await minutes.textContent()) === before && Date.now() - from < 75_000) await page.waitForTimeout(500);
    steps.countsUp = { before, afterMs: Date.now() - from, ...(await read(ask.room)) };
    await typing.screenshot({ path: `${shot}-channel-line-later.png` }).catch(() => {});

    await page.setViewportSize({ width: 700, height: 945 });
    await page.waitForTimeout(400);
    steps.narrow = await read(ask.room);
    await page.screenshot({ path: `${shot}-channel-narrow.png` });
    await page.setViewportSize({ width: 1512, height: 945 });

    const dm = await open(ask.dm);
    steps.dm = { ...(dm ? {} : { started: true }), ...(await read(ask.dm)) };
    await page.screenshot({ path: `${shot}-dm.png` });
    if (dm) await typing.screenshot({ path: `${shot}-dm-line.png` });
  } finally {
    result.refused = [...new Set(refused)];
    result.pageErrors = errors;
    await context.close();
  }
}
