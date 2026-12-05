import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { conversation, open, tag } from "./helpers";

/**
 * The page keeps a followed room's page again on each of the socket's events for it (stores.svelte.ts `keepArrived`), and each time the
 * page goes to IndexedDB (page-db.ts). Each write used to go out in a transaction of its own and hold its whole page until IndexedDB ended
 * it. After an hour of the owner's 11-29 opens replayed on 11-30 the page held the newest 673 writes that way, among them 147 pages of one
 * work thread with 147 copies of its 141 KB text, 15.9 MB (~/work/p466-mac-memory/pending-pages/pending-puts-hour.txt), under his "why so
 * fucking fat" (#sw-factory-build p267). Here one post of that size changes 147 times while IndexedDB takes no write of the page.
 */
const EVENTS = 147;
const TEXT_KB = 141;
/**
 * The first test takes 4.6 s at box load 50 (11-30, 14:56Z). At load 700 that morning (CI machines, CPU pressure 70%) a room's read ahead
 * alone took over 30 s and the test had not ended after 120 s, so each wait gets `LOADED_BOX_MS` and a test 240 s.
 */
const LOADED_BOX_MS = 100_000;
test.describe.configure({ timeout: 240_000 });

/** Counts the write transactions the page begins on its kept pages from its first script on; the spec's own are left out. */
const countWrites = (page: Page) =>
  page.addInitScript(() => {
    const state = ((window as unknown as { __pages: { writes: number; own: boolean; letGo: boolean } }).__pages = { writes: 0, own: false, letGo: false });
    const begin = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, stores: string | Iterable<string>, mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
      if (this.name === "chat.pages" && mode === "readwrite" && !state.own) state.writes++;
      return begin.call(this, stores, mode, options);
    };
  });
const writes = (page: Page) => page.evaluate(() => (window as unknown as { __pages: { writes: number } }).__pages.writes);

/**
 * Keeps one write transaction of the spec's own open on the kept pages until `letGo`, so IndexedDB starts none of the page's: a readwrite
 * transaction waits for every one begun before it on its store. The transaction stays open for as long as it has a request on its way.
 */
const holdWrites = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve, reject) => {
    const state = (window as unknown as { __pages: { own: boolean; letGo: boolean } }).__pages;
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => reject(opened.error);
    opened.onsuccess = () => {
      const db = opened.result;
      state.own = true;
      const store = db.transaction("pages", "readwrite").objectStore("pages");
      state.own = false;
      const again = () => {
        if (state.letGo) return db.close();
        store.get(["", ""]).onsuccess = again;
      };
      again();
      resolve();
    };
  }));
const letGo = (page: Page) => page.evaluate(() => void ((window as unknown as { __pages: { letGo: boolean } }).__pages.letGo = true));

/** Whether IndexedDB holds `text` in what it keeps of the room's page, the whole page or a record of one of its changes (page-store.ts). */
const keptHas = (page: Page, room: string, text: string) =>
  page.evaluate(([room, text]) => new Promise<boolean>((resolve) => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const all = opened.result.transaction("pages").objectStore("pages").getAll();
      all.onerror = () => resolve(false);
      all.onsuccess = () => {
        opened.result.close();
        const mine = (all.result as { cache: string; key: string; value: unknown }[]).filter((kept) => kept.cache.startsWith("timeline") && kept.key.startsWith(room));
        resolve(mine.some((kept) => JSON.stringify(kept.value).includes(text)));
      };
    };
  }), [room, text] as const);

/** Whether IndexedDB keeps an open of `room` (opened.ts `OPENED_CACHE`). */
const keptOpen = (page: Page, room: string) =>
  page.evaluate((room) => new Promise<boolean>((resolve) => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const got = opened.result.transaction("pages").objectStore("pages").get(["opened", room]);
      got.onsuccess = () => resolve(got.result !== undefined);
      got.onerror = () => resolve(false);
    };
  }), room);

/**
 * Opens `room` once, so every later page load reads it ahead first (opened.ts `pickAhead`). A row that comes on the screen reads ahead
 * too, but the spec's channel sorts by name among every channel the other spec files made on the shared fixture server: in the daily
 * full run of 12-05 its row sat below the sidebar's fold, its room was never read ahead, and both tests waited 100 s for the read.
 */
async function openFirst(page: Page, room: string): Promise<void> {
  await open(page, `#/c/${room}`);
  await expect.poll(() => keptOpen(page, room), { timeout: LOADED_BOX_MS }).toBe(true);
  await page.evaluate(() => (location.hash = "#/c/ch_general"));
  await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: LOADED_BOX_MS });
}

/**
 * Loads the page again on another room and waits until it holds `room`'s page from its read ahead, so the socket's events for the room
 * go into that page from here on (stores.svelte.ts `keepArrived`). A goto that changes only the hash would keep the page, so it reloads.
 */
async function openBeside(page: Page, room: string): Promise<void> {
  const ahead = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/c/${room}/items`, { timeout: LOADED_BOX_MS });
  await page.reload();
  await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: LOADED_BOX_MS });
  await (await ahead).finished();
  await taken(page);
}

/** One round trip through the page's tasks, which puts the caller's next step after what the page had queued, such as a socket frame. */
const taken = (page: Page) => page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

/**
 * How many posts of the page's heap, after a collection, have a `text` of their own that starts with `marker`, and the heap's size.
 * Each of the socket's events is parsed into a post of its own with a text of its own, so the count is the copies of the text.
 */
async function copies(page: Page, marker: string): Promise<{ copies: number; heapMB: number }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize } = await cdp.send("Runtime.getHeapUsage");
    const { result: proto } = await cdp.send("Runtime.evaluate", { expression: "Object.prototype" });
    const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: proto.objectId! });
    const { result } = await cdp.send("Runtime.callFunctionOn", {
      objectId: objects.objectId!,
      functionDeclaration: `function (marker) {
        let n = 0;
        for (const one of this) {
          const text = Object.getOwnPropertyDescriptor(one, "text")?.value;
          if (typeof text === "string" && text.startsWith(marker) && Object.getOwnPropertyDescriptor(one, "kind")?.value === "message") n++;
        }
        return n;
      }`,
      arguments: [{ value: marker }],
      returnByValue: true,
    });
    return { copies: result.value as number, heapMB: Math.round(usedSize / 104857.6) / 10 };
  } finally {
    await cdp.detach();
  }
}

/** A channel with one post of `text`. */
async function roomWithPost(request: APIRequestContext, name: string, text: string): Promise<{ room: string; post: string }> {
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string };
  const sent = await request.post(`/api/c/${room.id}/send`, { data: { text, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  const post = ((await (await request.get(`/api/c/${room.id}/items`)).json()) as { items: { id: string }[] }).items[0]!.id;
  return { room: room.id, post };
}

test("a followed room's post that changes 147 times while IndexedDB takes no write is held twice, not 147 times", async ({ page, request }) => {
  const word = tag();
  const marker = `held-${word} `;
  const { room, post } = await roomWithPost(request, `held-${word}`, marker + "x".repeat(TEXT_KB * 1024));
  const react = async (emoji: string, on: boolean) => {
    const response = await request.post(`/api/c/${room}/posts/${post}/reactions`, { data: { emoji, on } });
    expect(response.ok()).toBe(true);
  };
  let events = 0;
  page.on("websocket", (ws) => ws.on("framereceived", ({ payload }) => {
    const text = String(payload);
    if (text.startsWith('{"type":"items"') && text.includes(`"conversation":"${room}"`)) events++;
  }));
  await countWrites(page);
  await openFirst(page, room);
  await openBeside(page, room);

  const fresh = await copies(page, marker);
  await holdWrites(page);
  const begunBefore = await writes(page);
  const before = events;
  for (let n = 1; n < EVENTS; n++) await react("eyes", n % 2 === 1);
  await react("tada", true);
  await expect.poll(() => events - before, { timeout: LOADED_BOX_MS }).toBe(EVENTS);
  await taken(page);

  const held = await copies(page, marker);
  const begun = (await writes(page)) - begunBefore;
  test.info().annotations.push({ type: "page-writes-held", description: JSON.stringify({ events: EVENTS, textKB: TEXT_KB, fresh, held, begun }) });
  console.log(`page-writes-held: ${EVENTS} events of a ${TEXT_KB} KB post; copies ${fresh.copies} -> ${held.copies}, heap ${fresh.heapMB} -> ${held.heapMB} MB, write transactions begun ${begun}`);
  // The page shows the post nowhere: the kept page holds it once, and the one write IndexedDB has not ended holds the page it was given.
  expect(held.copies).toBeLessThanOrEqual(2);
  expect(begun).toBeLessThanOrEqual(1);

  // IndexedDB takes writes again, and the page it ends up with is the newest one.
  await letGo(page);
  await expect.poll(() => keptHas(page, room, "🎉"), { timeout: LOADED_BOX_MS }).toBe(true);
  expect((await copies(page, marker)).copies).toBeLessThanOrEqual(1);
});

test("a release reload that comes while a followed room's post waits for IndexedDB goes once the post landed, and the room opens with it", async ({ page, request }) => {
  const word = tag();
  const { room } = await roomWithPost(request, `held-reload-${word}`, `first ${word}`);
  await openFirst(page, room);
  // The server names its web build in the socket's hello; another name than this page's reads as a new release (reload.ts), once.
  // The mark sits in sessionStorage, so the page after the reload gets the server's own hello.
  const live = await fakeLive(page, {
    fromServer: (text) => {
      if (!text.startsWith('{"type":"hello"') || sessionStorage.getItem("page-writes-held:renamed")) return text;
      const event = JSON.parse(text) as { me?: { web?: string } };
      if (!event.me) return text;
      sessionStorage.setItem("page-writes-held:renamed", "1");
      return JSON.stringify({ ...event, me: { ...event.me, web: "/assets/index-next.js" } });
    },
  });
  const arrived = () => live.sockets.some((socket) => socket.heard.some((text) => text.includes(`landed ${word}`)));
  await countWrites(page);
  await openBeside(page, room);
  await expect(page.getByText("A new version of the chat is out")).toBeVisible({ timeout: LOADED_BOX_MS });

  await holdWrites(page);
  const sent = await request.post(`/api/c/${room}/send`, { data: { text: `landed ${word}`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  await expect.poll(arrived, { timeout: LOADED_BOX_MS }).toBe(true);
  await taken(page);
  // He switches away: the page would reload now, but the post's page has not landed. Every read of the room hangs from here on, so
  // the page after the reload can show the post only from what this one kept.
  await page.route(new RegExp(`/api/c/${room}(/items)?(\\?.*)?$`), (route) => (route.request().method() === "GET" ? undefined : route.fallback()));
  const loaded = page.waitForEvent("load", { timeout: LOADED_BOX_MS });
  await page.evaluate(() => {
    (window as unknown as { __stayed: boolean }).__stayed = true;
    document.hasFocus = () => false;
    dispatchEvent(new Event("blur"));
  });
  await taken(page);
  expect(await page.evaluate(() => (window as unknown as { __stayed?: boolean }).__stayed)).toBe(true);

  await letGo(page);
  await loaded;
  await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: LOADED_BOX_MS });
  await page.evaluate((id) => (location.hash = `#/c/${id}`), room);
  await expect(conversation(page).getByText(`landed ${word}`)).toBeVisible({ timeout: LOADED_BOX_MS });
});
