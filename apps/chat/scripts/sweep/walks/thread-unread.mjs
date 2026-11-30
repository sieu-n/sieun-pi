// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does a new thread reply show on its root's
// reply line and on the room's sidebar row, and does opening the thread clear both (#sw-factory-build p282)?
//
// In Chromium and in WebKit, on the chat the rig's proxy fronts, live :5184, in the sweep's own test room, the one room whose writes the
// proxy passes. A throwaway test agent in that room answers each post that names it with a real turn, in the post's thread. Per engine:
//   1. the owner posts and the agent answers: the root's reply line reads "1 reply, 1 new" with the dot, and the room's row is unread;
//   2. the page's own read of the room leaves both, in light and in dark;
//   3. a click on the reply line opens the thread, and the line and the row clear with no change in the line's height;
//   4. a reply that comes while the thread is open reads with it;
//   5. a reply that comes after the thread closed lights the line again without a reload;
//   6. Mark as read on the row's menu clears it.
// "row" in each step is the server's row for the room (GET /api/c/:id `summary.hasNew`), which the sidebar draws for a real room. A test
// room's row reaches no page over the socket (server/app.ts `broadcast`): the page reads it once, with the room's header, so the walk
// reads the drawn row only after a load, as `drawnRow`.
//
// Start the agent first and take it out after, from the box:
//   node ~/work/p473-channel-view/unread-replies/walk-setup.mjs up
//   sh ~/work/p155-sweep/run.sh <label> ../walks/thread-unread
//   node ~/work/p473-channel-view/unread-replies/walk-setup.mjs down
// It writes runs/<label>/thread-unread.json and thread-unread-<engine>-<step>.png. The rig's second pass ("kept") does nothing.
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
/**
 * The longest the walk waits for one answer of the test agent, whose turn waits for a model account like any other: of 12 first answers
 * on 11-30, 9 took under 7 s, one 39 s, one 228 s and one over 8 min.
 */
const ANSWER_MS = 15 * 60_000;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const askFile = join(dirname(dirname(out)), "rig", "thread-unread.json");
  if (!existsSync(askFile)) throw new Error(`no ${askFile}: run walk-setup.mjs up first`);
  const { agent, name, room } = JSON.parse(readFileSync(askFile, "utf8"));
  const me = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "thread-unread.json"), JSON.stringify({ version: me.version, web: me.web, room, agent, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), steps: {} };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      await one(browser, ctx, { agent, name, room }, result, join(out, `thread-unread-${engine.name()}`));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 5).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`thread-unread:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx, { agent, name, room }, result, shot) {
  const api = async (method, path, body) => {
    const r = await fetch(ctx.base + path, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : undefined;
  };
  const tag = `${result.engine.split(" ")[0]} ${Date.now().toString(36)}`;
  const send = async (text, threadRoot) =>
    (await api("POST", `/api/c/${room}/send`, { text: `@${name} ${text}`, mentions: [agent], requestId: crypto.randomUUID(), ...(threadRoot ? { threadRoot } : {}) })).item.id;
  const answers = async root => (await api("GET", `/api/c/${room}/replies/${root}`)).items.filter(item => item.author.id === agent).length;
  /** Waits until the agent has `count` replies in the thread, and says how long it took. */
  const answered = async (root, count) => {
    const from = Date.now();
    while (Date.now() - from < ANSWER_MS) {
      if ((await answers(root)) >= count) return Date.now() - from;
      await sleep(3000);
    }
    throw new Error(`${name} did not answer in the thread of ${root} within ${ANSWER_MS / 60_000} min`);
  };

  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  const steps = result.steps;
  try {
    // The room starts read, whatever an earlier walk left in it.
    await api("POST", "/api/read", { rooms: [room] });
    const root = await send(`walk ${tag}: are you here? Answer in this thread.`);
    result.root = root;
    result.firstAnswerMs = await answered(root, 1);

    await page.goto(`${ctx.base}/#/c/${room}`);
    const line = page.locator(`section.conversation [data-message-id="${root}"] [data-thread-pill]`);
    const row = page.locator(`[data-sidebar-row][href$="${room}"]`);
    await line.waitFor();
    await line.scrollIntoViewIfNeeded();
    const read = async () => ({
      label: await line.getAttribute("aria-label"),
      lit: (await line.getAttribute("data-unread")) === "true",
      newText: (await line.locator("[data-thread-new]").count()) ? await line.locator("[data-thread-new]").textContent() : null,
      dot: await line.locator("[data-thread-new] .dot").count(),
      height: (await line.boundingBox())?.height ?? null,
      row: (await api("GET", `/api/c/${room}`)).summary.hasNew,
    });
    const drawnRow = async () => {
      await row.waitFor();
      return (await row.getAttribute("data-unread")) === "true";
    };
    const until = async (want, ms = 20_000) => {
      const from = Date.now();
      let last = await read();
      while (!want(last) && Date.now() - from < ms) {
        await page.waitForTimeout(250);
        last = await read();
      }
      return { ...last, ok: want(last), ms: Date.now() - from };
    };

    steps.opened = await until(s => s.lit && s.row === true);
    // The page's own read of the room goes 400 ms after the feed reaches its bottom.
    await page.waitForTimeout(2500);
    steps.afterRoomRead = await until(s => s.lit && s.row === true, 1000);
    steps.afterRoomRead.drawnRow = await drawnRow();
    steps.afterRoomRead.ok &&= steps.afterRoomRead.drawnRow;
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shot}-lit-light.png` });
    // The open room's row fill as the engine computes it at the switch to dark, 600 ms later, when the shot is taken, and 2 s later.
    const fill = () => row.evaluate(el => { const style = getComputedStyle(el); return { background: style.backgroundColor, color: style.color, token: style.getPropertyValue("--surface-sidebar-selected").trim() }; });
    const dark = { light: await fill() };
    await page.evaluate(() => document.documentElement.setAttribute("data-color-mode", "dark"));
    dark.at0 = await fill();
    await page.waitForTimeout(600);
    dark.at600 = await fill();
    await page.screenshot({ path: `${shot}-lit-dark.png` });
    await page.waitForTimeout(1400);
    dark.at2000 = await fill();
    await page.screenshot({ path: `${shot}-lit-dark-2s.png` });
    steps.afterRoomRead.darkRow = dark;
    await page.evaluate(() => document.documentElement.setAttribute("data-color-mode", "light"));
    await line.hover();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shot}-lit-hover.png` });

    await line.click();
    await page.getByTestId("thread-pane").waitFor();
    steps.threadOpen = await until(s => !s.lit && s.row === false);
    steps.threadOpen.sameHeight = steps.threadOpen.height === steps.opened.height;
    await page.reload();
    await line.waitFor();
    steps.threadOpen.drawnRow = await drawnRow();
    steps.threadOpen.ok &&= !steps.threadOpen.drawnRow && steps.threadOpen.sameHeight;
    await row.scrollIntoViewIfNeeded();
    await page.getByTestId("thread-pane").waitFor();
    await page.mouse.move(700, 120);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${shot}-thread-open.png` });

    await send("one more line, please.", root);
    result.secondAnswerMs = await answered(root, 2);
    // His reply and the agent's answer make three replies, and the open thread reads the answer.
    steps.replyWhileOpen = await until(s => /^[3-9] replies$/.test(s.label ?? "") && !s.lit && s.row === false);

    await page.evaluate(() => { location.hash = location.hash.split("?")[0]; });
    await page.getByTestId("thread-pane").waitFor({ state: "detached" });
    await send("and one last line.", root);
    result.thirdAnswerMs = await answered(root, 3);
    // His own reply reads the thread to it, so only the agent's answer is new.
    steps.replyAfterClose = await until(s => /^[5-9] replies, \d new$/.test(s.label ?? "") && s.lit && s.row === true);

    await page.reload();
    await line.waitFor();
    steps.replyAfterClose.drawnRow = await drawnRow();
    steps.replyAfterClose.ok &&= steps.replyAfterClose.drawnRow;
    await row.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shot}-lit-again.png` });
    await row.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Mark as read" }).click();
    steps.markAsRead = await until(s => !s.lit && s.row === false);
    await page.screenshot({ path: `${shot}-marked-read.png` });
    result.ok = Object.values(steps).every(step => step.ok);
  } finally {
    result.errors = errors;
    await context.close();
  }
}
