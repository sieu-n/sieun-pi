import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { conversation, open, tag } from "./helpers";

/**
 * What the page still holds of the rooms it kept, after a collection. On the owner's Mac a page he worked in held 350 to 430 MB of WebKit's
 * allocator at its lows, and a hook on live :5184 counted 222 item Maps made by page-store.ts `pageWrite` after 30 minutes that read ahead
 * 255 rooms (~/work/p155-sweep/runs/p466wk-ahead1). Here the page opens more rooms than the timeline cache keeps (stores.svelte.ts
 * `timelinePages`, 103), and a work thread's turn changes its live items step by step (shared/item-delta.ts `LiveItems`).
 *
 * A kept page's written Map (page-store.ts `Written`) goes when the page leaves the cache (`PageCache.remember` calls `store.forget`), and
 * its items are the objects the page cache shows, so it holds no second copy of them. `LiveItems` holds one list per watched thread and
 * drops it at unwatch. On 12-02 (p466) the 130 rooms left 103 pages shown, 103 written, 0 written but not shown, 427 written items all the
 * shown objects (0 copies, 0 gone), and 5 live lists for 45 watches (~/work/p466-mac-memory/p466-kept-writes/report.md). The bounds:
 * written at most shown and none outside it (a page that leaves the cache and keeps its Map fails), 0 copies and 0 gone (an item the
 * written Map keeps after the page took a new one fails), and live lists at most the watches (40 lists of headroom today).
 */
const ROOMS = Number(process.env.KEPT_HELD_ROOMS ?? 130);
const POSTS = 4;
const STEPS = 40;
/** The 130-room run took 39 s at box load on 12-02; a loaded box gets room up to 300 s. */
test.describe.configure({ timeout: 300_000 });

type CacheHeld = {
  name: string; shown: number; written: number; writtenNotShown: number; entries: number;
  same: number; copies: number; copyChars: number; gone: number; goneChars: number; shownChars: number;
};
type Held = {
  caches: CacheHeld[]; live: { held: number; entries: number; chars: number; notShown: number; notShownChars: number; watches: number }[];
  itemMaps: { maps: number; entries: number }; heapMB: number;
};

/**
 * After a collection: each page cache (an object with `shown`, `views` and a `store` with `written`), how many pages it shows and how many
 * IndexedDB's record keeps, and of the items those records hold, how many are the shown page's own object (`same`), another object of the
 * same id (`copies`) or an item the shown page no longer has (`gone`); each `LiveItems` (`held` and `ask`), its threads and items; and
 * every live Map whose values are items. Characters are JSON lengths.
 */
async function held(page: Page): Promise<Held> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("HeapProfiler.enable");
    await cdp.send("HeapProfiler.collectGarbage");
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize } = await cdp.send("Runtime.getHeapUsage");
    const { result: proto } = await cdp.send("Runtime.evaluate", { expression: "Object.prototype" });
    const { objects } = await cdp.send("Runtime.queryObjects", { prototypeObjectId: proto.objectId! });
    const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
      objectId: objects.objectId!,
      functionDeclaration: `function () {
        const json = (value) => { try { return JSON.stringify(value)?.length ?? 0; } catch { return 0; } };
        const own = (one, key) => { try { return Object.getOwnPropertyDescriptor(one, key)?.value; } catch { return undefined; } };
        // A Map's entries through Map's own method, or undefined for what is no Map, such as SvelteMap's prototype.
        const entries = (map) => { try { return [...Map.prototype.entries.call(map)]; } catch { return undefined; } };
        const isItem = (value) => value !== null && typeof value === "object" && typeof own(value, "id") === "string" && typeof own(value, "kind") === "string";
        const caches = [], lives = [], shownItems = new Set();
        let maps = 0, mapEntries = 0;
        for (const one of this) {
          const listed = entries(one);
          if (listed) {
            if (listed.length && isItem(listed[0][1])) { maps++; mapEntries += listed.length; }
            continue;
          }
          const shown = entries(own(one, "shown")), store = own(one, "store"), views = entries(own(one, "views"));
          if (shown && views && store && entries(own(store, "written"))) caches.push(one);
          if (entries(own(one, "held")) && typeof own(one, "ask") === "function") lives.push(one);
        }
        const outCaches = caches.map((cache) => {
          const shown = new Map(entries(own(cache, "shown"))), written = entries(own(own(cache, "store"), "written"));
          const row = { name: own(own(cache, "store"), "name"), shown: shown.size, written: written.length, writtenNotShown: 0, entries: 0, same: 0, copies: 0, copyChars: 0, gone: 0, goneChars: 0, shownChars: 0 };
          for (const page of shown.values()) { row.shownChars += json(page.items); for (const item of page.items ?? []) shownItems.add(item); }
          for (const [key, kept] of written) {
            const page = shown.get(key);
            if (!page) row.writtenNotShown++;
            const byId = new Map((page?.items ?? []).map((item) => [item.id, item]));
            for (const [id, item] of entries(kept.items) ?? []) {
              row.entries++;
              const now = byId.get(id);
              if (now === item) row.same++;
              else if (now) { row.copies++; row.copyChars += json(item); }
              else { row.gone++; row.goneChars += json(item); }
            }
          }
          return row;
        });
        const outLive = lives.map((live) => {
          const lists = entries(own(live, "held"));
          const row = { held: lists.length, entries: 0, chars: 0, notShown: 0, notShownChars: 0, watches: 0 };
          for (const [, list] of lists) for (const [, item] of entries(list.items) ?? []) {
            row.entries++;
            const size = json(item);
            row.chars += size;
            if (!shownItems.has(item)) { row.notShown++; row.notShownChars += size; }
          }
          return row;
        });
        for (const one of this) {
          const watches = entries(own(one, "watches")), items = own(one, "liveItems");
          if (watches && items && lives.includes(items)) outLive[lives.indexOf(items)].watches = watches.length;
        }
        return { caches: outCaches, live: outLive, itemMaps: { maps, entries: mapEntries } };
      }`,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`the heap probe threw: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return { ...(result.value as Omit<Held, "heapMB">), heapMB: Math.round(usedSize / 104857.6) / 10 };
  } finally {
    await cdp.detach();
  }
}

async function roomWithPosts(request: APIRequestContext, name: string, marker: string): Promise<string> {
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string };
  for (let n = 0; n < POSTS; n++) {
    const sent = await request.post(`/api/c/${room.id}/send`, { data: { text: `${marker} post ${n} ${"y".repeat(800)}`, requestId: crypto.randomUUID() } });
    expect(sent.ok()).toBe(true);
  }
  return room.id;
}

test(`${ROOMS} rooms opened past the cache and a turn of ${STEPS} steps leave only the kept pages and watched threads held, each once`, async ({ page, request }) => {
  const word = tag();
  const rooms: { id: string; marker: string }[] = [];
  for (let n = 0; n < ROOMS; n++) {
    const marker = `held-${word}-${n}`;
    rooms.push({ id: await roomWithPosts(request, `held-${word}-${n}`, marker), marker });
  }
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name: `kept held ${word}`, test: true } })).json()) as { id: string; room: string };
  const thread = ((await (await request.get(`/api/c/${agent.room}`)).json()) as { workThread: string }).workThread;

  await open(page, "#/c/ch_general");
  await open(page, `#/c/${thread}`);
  expect((await request.post(`/api/c/${thread}/send`, { data: { text: `run ${STEPS} tool steps on the relay`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
  const turnLive = async () => ((await (await request.get(`/api/c/${thread}/items`)).json()) as { items: { kind: string; live?: boolean; steps?: unknown[] }[] }).items.findLast((item) => item.kind === "turn");
  await expect.poll(async () => (await turnLive())?.live, { timeout: 90_000 }).toBe(false);
  await expect(conversation(page).locator("[data-steps] > button").last()).toContainText(/· \d+ steps/);
  await page.waitForTimeout(1_000);
  const afterTurn = await held(page);

  for (const { id, marker } of rooms) {
    await page.evaluate((id) => (location.hash = `#/c/${id}`), id);
    await expect(conversation(page).getByText(`${marker} post ${POSTS - 1}`)).toBeVisible({ timeout: 30_000 });
  }
  await page.waitForTimeout(1_000);
  const after = await held(page);
  console.log(`kept-held: after turn ${JSON.stringify(afterTurn)}`);
  console.log(`kept-held: after ${ROOMS} rooms ${JSON.stringify(after)}`);
  test.info().annotations.push({ type: "kept-held", description: JSON.stringify({ afterTurn, after }) });

  const timeline = after.caches.find((cache) => cache.name === "timeline")!;
  // The opens filled the cache, so a page left it and its written Map had to go.
  expect(timeline.shown).toBeGreaterThanOrEqual(103);
  expect(timeline.written).toBeLessThanOrEqual(timeline.shown);
  expect(timeline.writtenNotShown).toBe(0);
  expect(timeline.copies).toBe(0);
  expect(timeline.gone).toBe(0);
  for (const live of after.live) expect(live.held).toBeLessThanOrEqual(live.watches);
});
