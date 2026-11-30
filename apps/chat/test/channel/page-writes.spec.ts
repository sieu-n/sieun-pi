import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { open, row, tag } from "./helpers";

/**
 * The page keeps each room's page in IndexedDB and keeps it again each time it changes (web/src/lib/api/stores.svelte.ts `PageCache`).
 * Until 11-30 each time wrote the whole page: in 10 minutes left on #sw-factory-build the owner's page wrote 1.90 MB a minute to
 * IndexedDB, 288 KB of it pages with the same content as before and the rest whole pages of 14 to 40 items for one changed item, and
 * WebKit's storage on disk grew 18 MB in those minutes (~/work/p466-mac-memory/p466-fix-kept-answers/report.md). page-store.ts now
 * writes a page only when it changed, and then one record per changed item and one for the header when that changed.
 * If a test here fails, a kept page is written whole per event again, or written again unchanged; look at `PageCache.remember` and at
 * what changes outside the items on each event (page-store.ts `pageWrite`).
 */
type Put = { cache: string; key: string; bytes: number; same: boolean };

/** Counts every put of a kept page from the page's first line on: its cache, key, size as JSON, and whether it equals the last under its key. */
const countPuts = (page: Page) =>
  page.addInitScript(() => {
    const puts: Put[] = ((window as unknown as { __puts: Put[] }).__puts = []);
    const last = new Map<string, string>();
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: { cache?: unknown; key?: unknown; value?: unknown }, ...rest: []) {
      if (typeof value?.cache === "string") {
        // `gen` marks each whole write of a page (page-store.ts), so it is no part of what the page holds.
        const text = JSON.stringify(value.value, (key, part: unknown) => (key === "gen" ? undefined : part)) ?? "";
        const id = `${value.cache}\u0001${String(value.key)}`;
        puts.push({ cache: value.cache, key: String(value.key), bytes: text.length, same: last.get(id) === text });
        last.set(id, text);
      }
      return put.call(this, value, ...rest);
    };
  });
const puts = (page: Page) => page.evaluate(() => (window as unknown as { __puts: Put[] }).__puts);
/** The puts of the timeline page of `room` and of its patches. */
const ofRoom = (all: Put[], room: string) => all.filter((put) => (put.cache === "timeline" && put.key === room) || (put.cache === "timeline.patch" && put.key.startsWith(`${room}\u0000`)));

async function roomWithPosts(request: APIRequestContext, posts: number): Promise<string> {
  const room = ((await (await request.post("/api/rooms", { data: { name: `page-writes-${tag()}`, kind: "channel", members: [], test: true } })).json()) as { id: string }).id;
  for (let n = 1; n <= posts; n++) await send(request, room, `seed post ${n}`);
  return room;
}
const send = async (request: APIRequestContext, room: string, text: string): Promise<string> => {
  const sent = await request.post(`/api/c/${room}/send`, { data: { text: `${text}: ${"the canary relay answers and the send key works. ".repeat(4)}`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  return ((await sent.json()) as { item: { id: string } }).item.id;
};

/**
 * What a post may write: twice the bytes of the items its event brought, since a patch is its item plus about 60 bytes and a page is
 * written whole once per half of its items, and the room's header one and a half times, since the header changes as a post arrives in
 * the open room and is written with it.
 */
const allowed = (itemBytes: number, posts: number, headerBytes: number): number => itemBytes * 2 + posts * headerBytes * 1.5;

test("posts that arrive in a room write their own bytes to IndexedDB, not the page, and a reload shows them from what was written", async ({ page, request }) => {
  test.setTimeout(60_000);
  const room = await roomWithPosts(request, 20);
  await countPuts(page);
  // The bytes of the items each `items` event of the room brings.
  let arrived = 0;
  page.on("websocket", (ws) => {
    ws.on("framereceived", (frame) => {
      const text = String(frame.payload);
      if (!text.startsWith('{"type":"items"')) return;
      const event = JSON.parse(text) as { conversation: string; items: unknown[] };
      if (event.conversation === room) arrived += JSON.stringify(event.items).length;
    });
  });
  await open(page, `#/c/${room}`);
  await expect.poll(async () => ofRoom(await puts(page), room).length).toBeGreaterThan(0);
  // The first read's refresh and the header settle before the count starts.
  await page.waitForTimeout(1_000);
  const from = (await puts(page)).length;
  arrived = 0;

  const posts: string[] = [];
  for (let n = 1; n <= 8; n++) {
    posts.push(await send(request, room, `arriving post ${n}`));
    await expect(row(page, posts.at(-1)!)).toBeVisible();
  }
  await expect.poll(async () => ofRoom((await puts(page)).slice(from), room).length).toBeGreaterThanOrEqual(8);
  const wrote = ofRoom((await puts(page)).slice(from), room);
  const bytes = wrote.reduce((sum, put) => sum + put.bytes, 0);
  const header = (await (await request.get(`/api/c/${room}`)).text()).length;
  expect(arrived).toBeGreaterThan(0);
  expect(wrote.filter((put) => put.same), "a put with the content of the last one under its key").toEqual([]);
  expect(bytes, `${wrote.length} puts wrote ${bytes} bytes for ${arrived} bytes of items the socket brought and a header of ${header}: ${wrote.map((put) => `${put.cache} ${put.bytes}`).join(", ")}`).toBeLessThanOrEqual(allowed(arrived, posts.length, header));
  expect(wrote.some((put) => put.cache === "timeline.patch")).toBe(true);

  // A reload whose read of the room hangs draws the room from the page and its patches.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(new RegExp(`/api/c/${room}(/items)?(\\?.*)?$`), async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    await route.fallback();
  });
  await page.reload();
  await expect(row(page, posts.at(-1)!)).toBeVisible();
  for (const id of posts) await expect(row(page, id)).toHaveCount(1);
  release();
});

test("leaving a room and opening it again writes nothing when its page did not change", async ({ page, request }) => {
  const room = await roomWithPosts(request, 6);
  const other = await roomWithPosts(request, 2);
  await countPuts(page);
  await open(page, `#/c/${room}`);
  await expect.poll(async () => ofRoom(await puts(page), room).length).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  const from = (await puts(page)).length;
  for (let turn = 0; turn < 3; turn++) {
    await page.evaluate((hash) => { location.hash = hash; }, `#/c/${other}`);
    await expect(page.locator(`[data-message-id]`).filter({ hasText: "seed post 2" })).toBeVisible();
    await page.evaluate((hash) => { location.hash = hash; }, `#/c/${room}`);
    await expect(page.locator(`[data-message-id]`).filter({ hasText: "seed post 6" })).toBeVisible();
  }
  await page.waitForTimeout(1_000);
  const wrote = ofRoom((await puts(page)).slice(from), room);
  expect(wrote, "puts of a page that did not change").toEqual([]);
});
