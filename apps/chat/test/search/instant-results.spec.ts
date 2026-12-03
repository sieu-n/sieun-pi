import { expect, test, type Page } from "@playwright/test";

/**
 * Cmd K shows the page's own matches before the server answers, as Slack's search does (owner, #sw-factory-build p1, mw02d0du: "실제
 * slack처럼 동작하도록 해"). His round trip to the box is 228 to 246 ms (12-01), so every row that waits for the server waits that long.
 * The page matches the feed of recent messages and the rooms and threads it keeps (kept-index.ts); the server's rows and exact count
 * follow, and the rows down to the one he selected hold still when they land (search-model.ts `settled`, p488). The wiki Pages group sits
 * under the messages, so its later answer moves no message row.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";

const palette = (page: Page) => page.locator("[data-search-palette]");
const field = (page: Page) => palette(page).getByRole("combobox");
const count = (page: Page) => palette(page).getByTestId("search-count");
const messageRows = (page: Page) => palette(page).locator("[role=group][aria-label='Messages'] [data-search-result]");

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const uniqueWord = () => `zq${Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;

/** A new channel with no members, so no agent answers there and no other spec writes in it. */
async function channel(page: Page): Promise<string> {
  const room = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `held-${uniqueWord().slice(2, 9)}`, members: [] } })).json()) as { id: string };
  return room.id;
}

/** Posts `texts` one after another, so each has its own time, and waits until the server's search counts `total` for `word`. */
async function post(page: Page, room: string, word: string, texts: string[], total: number): Promise<void> {
  for (const text of texts) {
    await page.request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID() } });
    await sleep(20);
  }
  await expect.poll(async () => ((await (await page.request.get(`/api/search?${new URLSearchParams({ q: word, place: "channels,dms", limit: "1" })}`)).json()) as { total: number }).total).toBe(total);
}

/** Opens the room and waits for its page and the feed of recent messages that loads once the page is idle. */
async function openRoom(page: Page, room: string): Promise<void> {
  const feed = page.waitForResponse(response => response.url().includes("/api/search/recent") && response.ok());
  await page.goto(`/#/c/${room}`);
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  await feed;
}

/**
 * Records in the page the ms from the field's next input until a Messages row that holds `word` is in the DOM, and whether the server's
 * answer was still pending then. It times the page's own work: a frame on a box at load 300 can take longer than the 250 ms answer.
 */
async function watchFirstRow(page: Page, word: string): Promise<void> {
  await page.evaluate(needle => {
    const box = window as unknown as { firstRowMs?: number; firstRowHeld?: boolean };
    const palette = document.querySelector("[data-search-palette]")!;
    const input = palette.querySelector<HTMLInputElement>("[role=combobox]")!;
    input.addEventListener("input", () => {
      const from = performance.now();
      const found = () => [...palette.querySelectorAll("[role=group][aria-label='Messages'] [data-search-result]")].some(row => row.textContent?.includes(needle));
      const watch = new MutationObserver(() => {
        if (!found()) return;
        box.firstRowMs = performance.now() - from;
        box.firstRowHeld = !!palette.querySelector("[data-testid=search-pending]");
        watch.disconnect();
      });
      watch.observe(palette, { childList: true, subtree: true, characterData: true });
    }, { once: true, capture: true });
  }, word);
}

test("the first key of an opening paints at most 10 of the page's own rows before the answer, and its timing line says how many", async ({ page }) => {
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  const fed = page.waitForResponse(response => response.url().includes("/api/search/recent") && response.ok());
  await page.keyboard.press(`${mod}+k`);
  await fed;
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route(/\/api\/search\?/, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });
  const posted: { p: string; held?: number; firstRows?: number; ms: number }[] = [];
  await page.route(/\/api\/timings/, async route => {
    posted.push(...((route.request().postDataJSON() as { samples: typeof posted }).samples));
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await field(page).press("r");
  await expect(palette(page).getByTestId("search-pending")).toBeVisible();
  const shown = await messageRows(page).count();
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThanOrEqual(10);
  release();
  await expect(count(page)).toBeVisible();
  // The page posts its timing lines 10 s after the first of a batch (client.ts `sendTimings`).
  await expect.poll(() => posted.find(line => line.p === "/api/search"), { timeout: 15_000 }).toBeTruthy();
  const line = posted.find(one => one.p === "/api/search")!;
  expect(line.held).toBe(shown);
  expect(line.firstRows!).toBeLessThan(line.ms);
});

test("a post that landed after the feed's last read shows before the search answers, and its count follows", async ({ page }) => {
  const word = uniqueWord();
  const room = await channel(page);
  await openRoom(page, room);
  // The search and the feed's read at the opening wait until the test releases them, so the row can only come from the room's kept page.
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  let released = false;
  await page.route(/\/api\/search(\?|\/recent)/, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await post(page, room, word, [`${word} landed while the search was closed`], 1);
  await expect(page.locator("[data-message-id]").filter({ hasText: word })).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await expect(field(page)).toBeFocused();
  await watchFirstRow(page, word);
  await field(page).fill(word);
  const ms = await (await page.waitForFunction(() => (window as unknown as { firstRowMs?: number }).firstRowMs)).jsonValue();
  const pending = await page.evaluate(() => (window as unknown as { firstRowHeld?: boolean }).firstRowHeld);
  // The order is the check; the ms from the key to the row is printed, since a box at load 300 holds page frames past any fixed bound.
  console.log(`p488: the held row showed ${Math.round(ms ?? -1)} ms after the key, with the search held`);
  expect({ pending, released }).toEqual({ pending: true, released: false });
  released = true;
  release();
  await expect(count(page)).toHaveText("1 message");
  await expect(messageRows(page)).toHaveCount(1);
});

test("after a reload, the feed kept in IndexedDB shows a row at the key before the feed's read or the search answers", async ({ page }) => {
  // Two page loads and a feed read at box load 300 took 25 to 34 s on 12-01.
  test.setTimeout(60_000);
  const word = uniqueWord();
  // A room whose page reads all fail, so no kept room page holds the post (the sidebar reads rooms ahead and keeps them) and only the feed can.
  const room = await channel(page);
  await page.route(new RegExp(`/api/c/${room}[/?]`), route => route.abort());
  await post(page, room, word, [`${word} in a room nobody opened`], 1);
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  const fed = page.waitForResponse(response => response.url().includes("/api/search/recent") && response.ok());
  await page.keyboard.press(`${mod}+k`);
  await fed;
  await page.keyboard.press("Escape");
  // The kept copy is written after the read; give IndexedDB its write before the reload.
  await page.waitForTimeout(500);
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route(/\/api\/search(\?|\/recent)/, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.reload();
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await field(page).fill(word);
  await expect(messageRows(page).filter({ hasText: word })).toBeVisible();
  await expect(palette(page).getByTestId("search-pending")).toBeVisible();
  release();
  await expect(count(page)).toHaveText("1 message");
});

test("keys typed right as Cmd K opens on the last search replace its text, and none is lost", async ({ page }) => {
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await field(page).fill("relay");
  await page.keyboard.press("Escape");
  await expect(palette(page)).toBeHidden();
  // Each frame comes 150 ms late, as on a busy Mac or WebKit at box load 300, so the keys land before the dialog's next frame.
  await page.evaluate(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = callback => raf(time => void setTimeout(() => callback(time), 150));
  });
  await page.keyboard.press(`${mod}+k`);
  await page.keyboard.type("canary");
  await expect(field(page)).toHaveValue("canary");
});

test("once the answer lands, no message row moves when the Pages group comes in", async ({ page }) => {
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  // The fixture's migration-signer-recipe wiki page matches; its answer comes 600 ms late, so it lands after the messages' answer.
  await page.route(/\/api\/pages\?/, async route => {
    await sleep(600);
    await route.continue().catch(() => undefined);
  });
  await page.keyboard.press(`${mod}+k`);
  await field(page).fill("migration");
  await expect(count(page)).toBeVisible();
  const tops = () => messageRows(page).evaluateAll(rows => rows.map(row => [row.getAttribute("data-key"), Math.round(row.getBoundingClientRect().top)]));
  const before = await tops();
  expect(before.length).toBeGreaterThan(0);
  await expect(palette(page).locator("[role=group][aria-label='Pages'] [data-search-result]").first()).toBeVisible();
  expect(await tops()).toEqual(before);
});

test("Enter on the page's own row opens the post before the server answers", async ({ page }) => {
  const word = uniqueWord();
  const room = await channel(page);
  await openRoom(page, room);
  await post(page, room, word, [`${word} opens from the page`], 1);
  const row = page.locator("[data-message-id]").filter({ hasText: word });
  await expect(row).toBeVisible();
  const id = await row.getAttribute("data-message-id");
  await page.goto("/#/c/ch_general");
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  // The feed's read at the opening waits too, so the row can only come from the room's kept page.
  await page.route(/\/api\/search(\?|\/recent)/, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.keyboard.press(`${mod}+k`);
  await field(page).fill(word);
  const hit = messageRows(page).filter({ hasText: word });
  await expect(hit).toBeVisible();
  await expect(palette(page).getByTestId("search-pending")).toBeVisible();
  await expect(count(page)).toHaveCount(0);
  const key = await hit.getAttribute("data-key");
  for (let n = 0; n < 5 && (await field(page).getAttribute("aria-activedescendant")) !== (await hit.getAttribute("id")); n++) await field(page).press("ArrowDown");
  await expect(field(page)).toHaveAttribute("aria-activedescendant", (await hit.getAttribute("id"))!);
  expect(key).toBe(`hit:${room}/${id}`);
  await field(page).press("Enter");
  await expect(palette(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/c/${room}\\?(.*&)?m=${id}(&|$)`));
  await expect(page.locator(`[data-message-id="${id}"]`)).toBeVisible();
  release();
});

test("the server's answer keeps the selected row of the page's own in its place, and the rows under it take the server's order", async ({ page }) => {
  const word = uniqueWord();
  const room = await channel(page);
  await openRoom(page, room);
  await post(page, room, word, ["oldest", "middle", "newest"].map(name => `${word} ${name}`), 3);
  await expect(page.locator("[data-message-id]").filter({ hasText: `${word} newest` })).toBeVisible();
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  // The server answers oldest first, the other way round from the page's own rows, which go newest first.
  await page.route(/\/api\/search\?/, async route => {
    await held;
    const response = await route.fetch();
    const body = (await response.json()) as { hits: { at: number }[] };
    body.hits.sort((a, b) => a.at - b.at);
    await route.fulfill({ response, json: body });
  });
  await page.keyboard.press(`${mod}+k`);
  await field(page).fill(word);
  await expect(messageRows(page)).toHaveText([/newest/, /middle/, /oldest/]);
  const first = messageRows(page).first();
  for (let n = 0; n < 5 && (await field(page).getAttribute("aria-activedescendant")) !== (await first.getAttribute("id")); n++) await field(page).press("ArrowDown");
  await expect(field(page)).toHaveAttribute("aria-activedescendant", (await first.getAttribute("id"))!);
  release();
  await expect(count(page)).toHaveText("3 messages");
  await expect(messageRows(page)).toHaveText([/newest/, /oldest/, /middle/]);
  await expect(field(page)).toHaveAttribute("aria-activedescendant", (await messageRows(page).first().getAttribute("id"))!);
});
