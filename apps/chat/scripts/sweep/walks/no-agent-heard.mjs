// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does his post that reached no agent say so,
// and does the line go once an agent he adds got the post (#ops-playground p13 and p14, 11-30: 14 hours with nothing on the page)?
//
// In Chromium and in WebKit, on the chat the rig's proxy fronts, live :5184, it opens a test channel with no agent member that holds a
// root post and a reply of the owner's, made from the box before the run (~/work/p480-account-wait/nah/walk-setup.mjs up). Per engine,
// while the state file reads phase "before":
//   1. the root post shows "No agent heard this · Add an agent" in the channel, and the line fits its row at 700 px too;
//   2. Add an agent opens the member picker, which lists the walk's test agent;
//   3. the thread shows the line under the root and under the reply;
//   4. with `LOOK` set to a room id in the state file, that room's channel view is shot with its count of lines, with no click.
// After `walk-setup.mjs add`, which adds the agent with the call the picker's Add makes, the state file reads phase "after":
//   5. neither the channel nor the thread shows the line, the channel says who was added, and each post has its delivery.
// It writes nothing: the page's every call but a GET is answered here with {"ok":true}, and the rig's proxy refuses every write but the
// sweep's own (allow.json).
//
//   node ~/work/p480-account-wait/nah/walk-setup.mjs up
//   sh ~/work/p155-sweep/run.sh <label>-before ../walks/no-agent-heard
//   node ~/work/p480-account-wait/nah/walk-setup.mjs add
//   sh ~/work/p155-sweep/run.sh <label>-after ../walks/no-agent-heard
//   node ~/work/p480-account-wait/nah/walk-setup.mjs down
// It writes runs/<label>/no-agent-heard.json and no-agent-heard-<engine>-<step>.png. The rig's second pass ("kept") does nothing.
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
  const askFile = join(dirname(dirname(out)), "rig", "no-agent-heard.json");
  if (!existsSync(askFile)) throw new Error(`no ${askFile}: run walk-setup.mjs up first`);
  const ask = JSON.parse(readFileSync(askFile, "utf8"));
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "no-agent-heard.json"), JSON.stringify({ version: me.version, web: me.web, ask, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), steps: {} };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      await one(browser, ctx, ask, result, join(out, `no-agent-heard-${engine.name()}`));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`no-agent-heard:${engine.name()}`);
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
  const channel = page.locator("section.conversation [data-testid=timeline]").first();
  const pane = page.getByTestId("thread-pane");
  const lines = scope => scope.locator("[data-unheard]");
  const texts = async scope => (await lines(scope).allTextContents()).map(text => text.replace(/\s+/g, " ").trim());
  const stored = async () => {
    const thread = await (await fetch(`${ctx.base}/api/c/${ask.room}/replies/${ask.root}`)).json();
    return [thread.root, ...thread.items].map(item => ({ id: item.id, unheard: item.unheard === true, deliveries: item.deliveries.map(d => `${d.name} ${d.state}`) }));
  };
  const open = async room => {
    await page.goto(`${ctx.base}/#/c/${room}`);
    // The room's own section: after a move from another room, the old room's rows stay for a moment.
    await page.locator(`section.conversation[data-conversation="${room}"] [data-message-id]`).first().waitFor();
    await page.waitForTimeout(800);
  };
  /** Whether each line sits inside its row and on one text line. */
  const fits = async scope => {
    const boxes = await lines(scope).evaluateAll(nodes => nodes.map(node => {
      const line = node.getBoundingClientRect();
      const row = node.closest("li").getBoundingClientRect();
      return { inside: line.left >= row.left - 0.5 && line.right <= row.right + 0.5, height: Math.round(line.height) };
    }));
    return boxes.length > 0 && boxes.every(box => box.inside && box.height <= 21);
  };
  const steps = result.steps;
  try {
    await open(ask.room);
    if (ask.phase === "before") {
      steps.channel = { lines: await texts(channel), fits: await fits(channel), stored: await stored() };
      await page.screenshot({ path: `${shot}-channel.png` });
      if (steps.channel.lines.length) await lines(channel).first().screenshot({ path: `${shot}-line.png` });

      await page.setViewportSize({ width: 700, height: 945 });
      await page.waitForTimeout(400);
      steps.narrow = { lines: await texts(channel), fits: await fits(channel) };
      await page.screenshot({ path: `${shot}-narrow.png` });
      await page.setViewportSize({ width: 1512, height: 945 });

      const add = lines(channel).first().getByRole("button", { name: "Add an agent" });
      const from = Date.now();
      await add.click();
      const picker = page.getByRole("dialog", { name: `Add people to #${ask.roomName}` });
      await picker.waitFor({ timeout: 15_000 });
      await picker.getByRole("option").first().waitFor({ timeout: 15_000 }).catch(() => {});
      steps.picker = { openedMs: Date.now() - from, options: await picker.getByRole("option").allTextContents(), listsAgent: (await picker.getByRole("option", { name: new RegExp(ask.name) }).count()) === 1 };
      await page.screenshot({ path: `${shot}-picker.png` });
      await page.keyboard.press("Escape");
      await picker.waitFor({ state: "hidden" });

      await channel.locator(`[data-message-id="${ask.root}"] [data-thread-pill]`).click();
      await pane.waitFor();
      await pane.locator(`[data-message-id="${ask.reply}"]`).waitFor();
      steps.thread = { lines: await texts(pane), fits: await fits(pane) };
      await page.screenshot({ path: `${shot}-thread.png` });

      if (ask.look) {
        await open(ask.look);
        steps.look = { room: ask.look, lines: await texts(channel), posts: await lines(channel).evaluateAll(nodes => nodes.map(node => node.closest("li").getAttribute("data-message-id"))) };
        await page.screenshot({ path: `${shot}-look.png` });
      }
    } else {
      steps.channel = { lines: await texts(channel), added: (await channel.getByText(`You added ${ask.name}`).count()) === 1, stored: await stored() };
      await page.screenshot({ path: `${shot}-after-channel.png` });
      await channel.locator(`[data-message-id="${ask.root}"] [data-thread-pill]`).click();
      await pane.waitFor();
      await pane.locator(`[data-message-id="${ask.reply}"]`).waitFor();
      steps.thread = { lines: await texts(pane), rows: await pane.locator("[data-message-id]").count() };
      await page.screenshot({ path: `${shot}-after-thread.png` });
    }
  } finally {
    result.refused = [...new Set(refused)];
    result.pageErrors = errors;
    await context.close();
  }
}
