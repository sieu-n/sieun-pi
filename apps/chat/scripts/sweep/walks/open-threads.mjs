// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Mac app: does the Open threads button of a channel's
// header show only the threads he has not marked done (#sw-factory-build p282, web/src/pages/channel/Conversation.svelte)?
//
// In Chromium and in WebKit it opens the sweep's own test room (fixture.json `room`) on the chat the rig's proxy fronts, live :5184. The
// proxy lets a walk write to that room alone, so the walk does there what he would: it sends two posts, turns the filter on, marks one
// thread done from its hover bar, takes the toast's Undo, reloads, and turns the filter off. At its end it deletes its two posts and puts
// the room's filter back off, also when a step fails. Each page call outside that room but a GET is answered here with {"ok":true}.
//
// Run it through Komodo, as every use of the rig:   sh ~/work/p155-sweep/run.sh <label> ../walks/open-threads
// It writes runs/<label>/open-threads.json and open-threads-<engine>-<step>.png. The second pass of the rig ("kept") does nothing.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");

export default async function run(ctx) {
  const outFile = process.argv[4];
  if (outFile.endsWith("kept-walk.json")) return;
  const out = dirname(outFile);
  const room = ctx.fixture.room;
  const about = await (await fetch(`${ctx.base}/api/me`)).json();
  const results = [];
  const save = () => writeFileSync(join(out, "open-threads.json"), JSON.stringify({ version: about.version, web: about.web, room, results }, null, 1));
  for (const engine of [chromium, webkit]) {
    const result = { engine: engine.name(), steps: [] };
    results.push(result);
    let browser;
    try {
      browser = await engine.launch(engine === chromium ? { headless: true, args: ["--ignore-certificate-errors"] } : { headless: true });
      result.engine = `${engine.name()} ${browser.version()}`;
      await one(browser, ctx, room, result, join(out, `open-threads-${engine.name()}`));
    } catch (error) {
      result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
    } finally {
      await browser?.close();
    }
    save();
    ctx.mark(`open-threads:${engine.name()}`);
    console.error(JSON.stringify(result).slice(0, 3000));
  }
}

async function one(browser, ctx, room, result, shot) {
  const context = await browser.newContext({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2, ignoreHTTPSErrors: true });
  context.setDefaultTimeout(60_000);
  const own = new RegExp(`^/api/c/${room}(/|$)`);
  await context.route("**/api/**", (route) => {
    const request = route.request();
    if (request.method() === "GET" || own.test(new URL(request.url()).pathname)) return route.continue();
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  const page = await context.newPage();
  result.errors = [];
  page.on("pageerror", (error) => result.errors.push(String(error).slice(0, 200)));
  const step = (name, ok, detail = "") => result.steps.push({ name, ok, detail: String(detail).slice(0, 300) });
  // The page's own fetch, so each call goes through the rig's proxy as the page's calls do.
  const api = (method, path, body) => page.evaluate(async ([m, p, b]) => {
    const r = await fetch(p, { method: m, headers: { "content-type": "application/json" }, ...(b ? { body: JSON.stringify(b) } : {}) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [method, path, body ?? null]);
  const button = page.getByTestId("open-threads").getByRole("button");
  const rowOf = (id) => page.locator(`section.conversation [data-message-id="${id}"]`);
  const text = async () => (await button.textContent()).trim();
  const pressed = () => button.getAttribute("aria-pressed");
  const until = async (read, want, ms = 20_000) => {
    const from = Date.now();
    let got;
    while (Date.now() - from < ms) {
      got = await read();
      if (JSON.stringify(got) === JSON.stringify(want)) return got;
      await page.waitForTimeout(200);
    }
    return got;
  };
  const made = [];
  try {
    await page.goto(`${ctx.base}/#/c/${room}`);
    await button.waitFor();
    await api("PUT", `/api/c/${room}/prefs`, { openOnly: false });
    const tag = Date.now().toString(36);
    for (const words of ["Is the staging deploy through?", "Who owns the proxy renewal this month?"]) {
      const sent = await api("POST", `/api/c/${room}/send`, { text: `${words} (open threads walk ${tag})`, requestId: crypto.randomUUID() });
      made.push(sent.body.item.id);
    }
    const [first, second] = made;
    await rowOf(second).waitFor();
    const count = async () => (await api("GET", `/api/c/${room}`)).body.openThreads;
    const before = await count();
    step("off: the button reads the room's count", (await until(text, `${before} open threads`)) === `${before} open threads` && (await pressed()) === "false", await text());
    const box = await button.evaluate((el) => (({ width, height }) => ({ width: Math.round(width), height: Math.round(height) }))(el.getBoundingClientRect()));
    result.button = box;
    await page.screenshot({ path: `${shot}-1-off.png` });

    await button.click();
    await until(pressed, "true");
    await rowOf(second).waitFor();
    const done = await page.locator("section.conversation [data-testid=timeline] li[data-message-id].done").count();
    step("on: the list holds his new posts and no done thread", (await pressed()) === "true" && done === 0 && (await rowOf(first).count()) === 1);
    await page.mouse.move(800, 300);
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${shot}-2-on.png` });

    const target = rowOf(first);
    await target.scrollIntoViewIfNeeded();
    await target.hover();
    await target.getByRole("toolbar", { name: "Message actions" }).locator("[data-thread-done-toggle]").click();
    const left = (await until(() => rowOf(first).count(), 0)) === 0;
    await page.getByText("Thread marked done").waitFor();
    step("a thread he marks done leaves the list, with an Undo toast and one less in the count", left && (await until(text, `${before - 1} open threads`)) === `${before - 1} open threads`, await text());
    await page.screenshot({ path: `${shot}-3-done-toast.png` });
    await page.getByRole("button", { name: "Undo" }).click();
    step("Undo brings it back", (await until(() => rowOf(first).count(), 1)) === 1 && (await until(text, `${before} open threads`)) === `${before} open threads`, await text());

    await page.reload();
    await button.waitFor();
    await rowOf(second).waitFor();
    step("the filter holds across a reload", (await pressed()) === "true");

    await api("POST", `/api/c/${room}/posts/${first}/done`, { done: true });
    await until(() => rowOf(first).count(), 0);
    await button.click();
    await until(pressed, "false");
    step("off: the whole feed is back with the done thread", (await until(() => rowOf(first).count(), 1)) === 1 && (await pressed()) === "false");
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${shot}-4-off-again.png` });
  } finally {
    for (const id of made) await api("DELETE", `/api/c/${room}/posts/${id}`).catch(() => undefined);
    await api("PUT", `/api/c/${room}/prefs`, { openOnly: false }).catch(() => undefined);
    await context.close();
  }
}
