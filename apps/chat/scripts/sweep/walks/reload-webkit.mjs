// A walk for the sweep's rig container, which has WebKit, the engine of the owner's Safari: does a room he has open draw from its kept
// page after a reload that comes a few seconds after a member answered his post? On 11-29 at 14:35 UTC such a reload waited 234 ms on
// #1128-api-portal-v2-dev, 35 s after he sent p26 with a screenshot and 12 s after API portal answered it, on a page that ran
// 1d743183e, and walks in Chrome did not reproduce it (~/work/d2-reload-open/summary.md).
//
// It runs against a fixture chat server, never live: each try makes an agent and a channel the sidebar shows. One try: the page loads on
// another room, the sidebar's read ahead keeps the room, he opens it and sends a post with an image, the member reacts and then answers
// (a fixture agent starts 30 s after a post that says "queue long"), and 12 s after the answer the page reloads. Just before the reload
// the walk reads which items the kept page in IndexedDB holds differently from the server's answer. The reloaded page's timing lines
// land in the fixture server's request log, where a refresh that changed the screen has no bg and names the change in `why`.
//
// The rig runs every group twice. In the first pass ("fresh") the page stays visible; in the second ("kept") it is hidden from the send
// until just before the reload, by another page of the context brought to front, or by an emulated visibilitychange when WebKit
// still reads the page as visible.
//
// Run it through Komodo, as every use of the rig:
//   1. on the box, a fixture server and a bridge socket to it in the rig's data folder:
//        node --import tsx server/main.ts --fixture --port 5693 --web-dir web/dist     (in a release's apps/chat)
//        node apps/chat/scripts/sweep/unixbridge.mjs ~/work/p155-sweep/rig/reload-webkit.sock 5693
//   2. sh ~/work/p155-sweep/run.sh <label> ../walks/reload-webkit        ({"tries": n} in rig/reload-webkit.json, 3 by default)
// It writes runs/<label>/reload-webkit-<pass>.json.
import net from "node:net";
import { createRequire } from "node:module";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, "../../../package.json"));
const { chromium, webkit } = require("@playwright/test");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export default async function run(ctx) {
  const outFile = process.argv[4];
  const folder = dirname(outFile);
  const pass = outFile.endsWith("kept-walk.json") ? "kept" : "fresh";
  const hidden = pass === "kept";
  const rig = join(dirname(dirname(folder)), "rig");
  const sock = join(rig, "reload-webkit.sock");
  if (!existsSync(sock)) throw new Error(`no bridge socket ${sock}: start the fixture server and its bridge first`);
  const config = existsSync(join(rig, "reload-webkit.json")) ? JSON.parse(readFileSync(join(rig, "reload-webkit.json"), "utf8")) : {};
  const tries = Number(config.tries ?? 3);

  // The browser reaches the fixture through this port on the container's loopback, which has the rig's 200 ms round trip.
  const front = net.createServer(client => {
    const server = net.connect(sock);
    client.setNoDelay(true);
    client.pipe(server);
    server.pipe(client);
    client.on("error", () => server.destroy());
    server.on("error", () => client.destroy());
  });
  await new Promise(resolve => front.listen(5700, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:5700";
  const api = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  const about = await api("GET", "/api/me");
  // "engine": "chromium" in rig/reload-webkit.json walks the same steps in the box's Chrome, for a check of the walk itself.
  const engine = config.engine === "chromium" ? chromium : webkit;
  const browser = await engine.launch(config.engine === "chromium" ? { channel: "chrome", headless: true } : { headless: true });
  const results = [];
  const save = () => writeFileSync(join(folder, `reload-webkit-${pass}.json`), JSON.stringify({ pass, hidden, web: about?.web, engine: `${engine.name()} ${browser.version()}`, results }, null, 1));
  try {
    for (let n = 1; n <= tries; n++) {
      const result = { try: n };
      results.push(result);
      try {
        Object.assign(result, await one(browser, base, api, hidden, mark => ctx.mark(`reload-webkit:${pass}:${n}:${mark}`)));
      } catch (error) {
        result.error = String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ");
      }
      save();
      console.error(JSON.stringify(result).slice(0, 2000));
    }
  } finally {
    await browser.close();
    front.close();
  }
}

async function one(browser, base, api, hidden, mark) {
  const tag = Math.random().toString(36).slice(2, 8);
  const agent = (await api("POST", "/api/agents", { name: `webkit reload ${tag}` })).id;
  const room = (await api("POST", "/api/rooms", { kind: "channel", name: `webkit-reload-${tag}`, members: [agent] })).id;
  const other = (await api("POST", "/api/rooms", { kind: "channel", name: `webkit-reload-o-${tag}`, members: [] })).id;
  await api("POST", `/api/c/${room}/send`, { text: `quiet first ${tag}`, requestId: crypto.randomUUID() });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(30000);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(String(error).slice(0, 200)));
  const kept = () => page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("chat.pages");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const all = request.result.transaction("pages").objectStore("pages").getAll();
      all.onsuccess = () => { request.result.close(); resolve(all.result.map(k => ({ cache: k.cache, key: k.key, json: JSON.stringify(k.value) }))); };
      all.onerror = () => reject(all.error);
    };
  }));
  // The room's page as a load restores it (web/src/lib/api/page-store.ts): the whole record with the patches of its `gen` folded in.
  const keptRoom = async () => {
    const records = (await kept()).map(k => ({ ...k, value: JSON.parse(k.json) }));
    const whole = records.find(k => k.cache === "timeline" && k.key === room)?.value;
    if (!whole) return null;
    const patches = records.filter(k => k.cache === "timeline.patch" && k.value.page === room && k.value.gen === whole.gen).map(k => k.value).sort((a, b) => a.seq - b.seq);
    let page = whole;
    // An item after a record of what changed in it (web/src/lib/api/shared/item-delta.ts `itemAfter`).
    const after = (item, delta) => {
      const next = { ...item, ...delta.set };
      for (const key of delta.unset ?? []) delete next[key];
      for (const [key, [, added]] of Object.entries(delta.text ?? {})) next[key] += added;
      for (const [key, change] of Object.entries(delta.list ?? {})) {
        next[key] = next[key].slice(0, change.length);
        for (const [place, value] of change.at) next[key][place] = value;
      }
      return next;
    };
    for (const patch of patches) {
      if (patch.rest) page = { ...patch.rest, items: page.items };
      else if (patch.delta) page = { ...page, items: page.items.map(item => (item.id === patch.delta.id ? after(item, patch.delta) : item)) };
      else page = { ...page, items: page.items.some(item => item.id === patch.item.id) ? page.items.map(item => (item.id === patch.item.id ? patch.item : item)) : [...page.items, patch.item] };
    }
    return page;
  };
  const flush = () => page.evaluate(() => dispatchEvent(new Event("pagehide")));
  const conversation = page.locator("section.conversation");
  try {
    await page.goto(`${base}/#/c/${other}`);
    await page.getByTestId("timeline").first().waitFor();
    for (const from = Date.now(); !(await keptRoom()); await sleep(250)) if (Date.now() - from > 30000) throw new Error("the sidebar never read the room ahead");
    await sleep(1000);
    await page.evaluate(id => (location.hash = `#/c/${id}`), room);
    await conversation.locator('[data-message-id="p1"]').waitFor();
    await sleep(1000);
    mark("opened");

    const text = `queue long ask ${tag}`;
    await conversation.getByTestId("composer-input").click();
    await conversation.locator('input[type="file"]').first().setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: PNG });
    await conversation.locator(".thumb img").waitFor();
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
    await conversation.locator("[data-message-id]:not([data-message-id^='r:'])").filter({ hasText: text }).waitFor();
    const sentAt = Date.now();
    mark("sent");

    let away = "visible";
    let cover;
    if (hidden) {
      cover = await context.newPage();
      await cover.goto("about:blank");
      await cover.bringToFront();
      await sleep(300);
      away = (await page.evaluate(() => document.visibilityState)) === "hidden" ? "hidden behind another page" : "emulated";
      if (away === "emulated") await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        Object.defineProperty(document, "hidden", { value: true, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("blur"));
      });
    }

    const post = (await api("GET", `/api/c/${room}/items`)).items.findLast(item => item.text === text).id;
    let thread;
    for (const from = Date.now(); !thread; await sleep(250)) {
      thread = (await api("GET", "/api/agents")).find(a => a.id === agent)?.comm?.find(c => c.room === room)?.thread;
      if (Date.now() - from > 15000) throw new Error("the member got no comm thread for the room");
    }
    await sleep(Math.max(0, sentAt + 3000 - Date.now()));
    await api("POST", `/api/threads/${thread}/reactions`, { message: post, emoji: "👀", on: true });
    const reactedAt = Date.now();
    let answeredAt;
    for (const from = Date.now(); !answeredAt; await sleep(250)) {
      const root = (await api("GET", `/api/c/${room}/items`)).items.find(item => item.id === post);
      if (root?.thread && root.deliveries.every(d => d.state === "answered")) answeredAt = Date.now();
      else if (Date.now() - from > 90000) throw new Error("the member never answered");
    }
    mark("answered");
    await sleep(12000);

    // What the kept page holds differently from the server's answer, item by item and field by field, just before the reload.
    const served = (await api("GET", `/api/c/${room}/items`)).items;
    const mine = (await keptRoom())?.items ?? [];
    const lacks = served.flatMap(item => {
      const old = mine.find(i => i.id === item.id);
      if (!old) return [`+${item.id}`];
      const fields = Object.keys({ ...old, ...item }).filter(key => JSON.stringify(old[key]) !== JSON.stringify(item[key]));
      return JSON.stringify(old) === JSON.stringify(item) ? [] : [`${item.id}:${fields.join("+")}`];
    });
    const onScreen = await conversation.locator(`[data-message-id="${post}"] [data-thread-pill]`).count();
    await flush();
    await sleep(1000);
    if (hidden) {
      // He comes back to the tab, and the reload follows at once.
      if (away === "emulated") await page.evaluate(() => {
        delete document.visibilityState;
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      await page.bringToFront();
    }
    const reloadAt = Date.now();
    await page.evaluate(() => location.reload());
    await page.waitForLoadState("load");
    await conversation.locator("[data-message-id]").first().waitFor();
    // The pill of his post in the first frame that shows the room, before any refresh could land at a 200 ms round trip.
    const pillAtOnce = await conversation.locator(`[data-message-id="${post}"] [data-thread-pill]`).count();
    mark("reloaded");
    for (let i = 0; i < 6; i++) {
      await sleep(700);
      await flush();
    }
    await sleep(1500);
    return { room, post, away, sentToReaction: reactedAt - sentAt, sentToAnswer: answeredAt - sentAt, reloadAt, keptLacks: lacks, pillBeforeReload: onScreen, pillAtOnce, errors };
  } finally {
    await context.close();
  }
}
