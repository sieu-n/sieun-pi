import { expect, test, type Page } from "@playwright/test";
import { fakeLive } from "../fake-live.ts";
import { conversation, open, tag } from "./helpers";

/**
 * A work thread's running turn is one item that holds every step so far. Until 12-01 each step brought that item whole over the socket,
 * and the page wrote it whole to IndexedDB: in 10 minutes left on #sw-factory-build on 11-30 the turn items of four job threads were
 * 8.1 MB of the 10.2 MB of patch records the page wrote, 59 to 147 times each, and WebKit's IndexedDB file grew from 12.2 to 24.1 MB
 * (~/work/p466-mac-memory/p466-fix-kept-answers/report.md, run p466-idb-after2). Now a step comes as an `items_delta` with that step
 * (web/src/lib/api/shared/item-delta.ts), and page-store.ts writes what changed in the item.
 * If the test fails on its bytes, look at the frames first: a whole `items` frame per step means the socket did not ask for changes
 * (live.svelte.ts `tryOpen`) or the server sent none (server/app.ts `itemsChanged`); small frames with large puts mean page-store.ts
 * wrote the item whole (`pageWrite`).
 */
/** `TURN_STEPS` runs a longer turn for a measurement, such as 200 steps, 88 KB at its end. */
const STEPS = Number(process.env.TURN_STEPS ?? 50);

type Put = { cache: string; key: string; bytes: number };
type Counts = { puts: Put[]; frames: { type: string; conversation: string; bytes: number; ms: number; drawn: number }[] };

/**
 * Counts, from the page's first line on, every put of a kept page with its size as JSON, and every frame of the live socket with its
 * size and two times: `ms`, the page's handler for it, which is the parse, the stores' merge and the write it starts, and `drawn`, until
 * the microtasks the handler queued have run, which is when Svelte has changed the DOM for it. Layout and paint come later.
 */
const count = (page: Page) =>
  page.addInitScript(() => {
    const counts: Counts = ((window as unknown as { __turn: Counts }).__turn = { puts: [], frames: [] });
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: { cache?: unknown; key?: unknown; value?: unknown }, ...rest: []) {
      if (typeof value?.cache === "string") counts.puts.push({ cache: value.cache, key: String(value.key), bytes: (JSON.stringify(value.value) ?? "").length });
      return put.call(this, value, ...rest);
    };
    const handler = Object.getOwnPropertyDescriptor(WebSocket.prototype, "onmessage")!;
    Object.defineProperty(WebSocket.prototype, "onmessage", {
      configurable: true,
      get() {
        return handler.get!.call(this);
      },
      set(listener: ((event: MessageEvent) => void) | null) {
        handler.set!.call(this, listener && function (this: WebSocket, event: MessageEvent) {
          const text = String(event.data);
          const began = performance.now();
          listener.call(this, event);
          const head = text.slice(0, 200);
          const frame = { type: /^\{"type":"([^"]+)"/.exec(head)?.[1] ?? "?", conversation: /"conversation":"([^"]+)"/.exec(head)?.[1] ?? "", bytes: text.length, ms: performance.now() - began, drawn: 0 };
          counts.frames.push(frame);
          queueMicrotask(() => (frame.drawn = performance.now() - began));
        });
      },
    });
  });
const counts = (page: Page) => page.evaluate(() => (window as unknown as { __turn: Counts }).__turn);

test(`a turn of ${STEPS} steps in an open work thread brings and writes each step once, and its fold shows every step`, async ({ page, request }) => {
  test.setTimeout(90_000);
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name: `turn steps ${tag()}`, test: true } })).json()) as { id: string; room: string };
  const thread = ((await (await request.get(`/api/c/${agent.room}`)).json()) as { workThread: string }).workThread;
  expect(thread).toBeTruthy();
  await count(page);
  // Holds the thread's items from the turn's first send on, so the fold is open when that send moves the turn to MessageRow's other
  // branch, which drew a new fold, closed, until the fold's open state moved up into MessageRow.
  const live = await fakeLive(page, {
    arg: thread,
    fromServer: (text, socket, thread) => {
      const state = socket.state as { held?: string[]; letGo?: boolean };
      if (state.letGo || !/^\{"type":"items(_delta)?"/.test(text) || !text.includes(`"conversation":"${thread}"`)) return text;
      if (!state.held && !text.includes('"sent":')) return text;
      (state.held ??= []).push(text);
      return null;
    },
  });
  await open(page, `#/c/${thread}`);
  const sent = await request.post(`/api/c/${thread}/send`, { data: { text: `run ${STEPS} tool steps on the relay`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  const fold = conversation(page).locator("[data-steps] > button").last();
  await expect(fold).toContainText(/· \d+ steps/, { timeout: 20_000 });
  // The fold is open while the steps land, so each one draws as it comes.
  await fold.click();
  const rows = conversation(page).locator("[data-steps] ol.list > li.tool");
  await expect(rows).toHaveCount(STEPS, { timeout: 60_000 });
  await expect(conversation(page).locator("[data-steps] ol.list > li.tool[data-status=running]")).toHaveCount(0);
  await expect.poll(() => live.run((socket) => ((socket.state as { held?: string[] }).held ?? []).length, null), { timeout: 30_000 }).toBeGreaterThan(0);
  await live.run((socket) => {
    const state = socket.state as { held?: string[]; letGo?: boolean };
    state.letGo = true;
    for (const text of state.held ?? []) socket.toPage(text);
  }, null);
  await expect(conversation(page).getByText("I checked the canary and the relay, and both answer.")).toBeVisible({ timeout: 20_000 });
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(rows).toHaveCount(STEPS);
  // The turn as the server holds it at its end, and the page's kept copy once its last write is in.
  const turn = ((await (await request.get(`/api/c/${thread}/items`)).json()) as { items: { kind: string; live?: boolean; steps?: unknown[] }[] }).items.findLast((item) => item.kind === "turn")!;
  await expect.poll(async () => ((await (await request.get(`/api/c/${thread}/items`)).json()) as { items: { kind: string; live?: boolean }[] }).items.findLast((item) => item.kind === "turn")?.live).toBe(false);
  await page.waitForTimeout(1_000);
  const size = JSON.stringify(turn).length;
  const got = await counts(page);
  const frames = got.frames.filter((frame) => frame.conversation === thread && (frame.type === "items" || frame.type === "items_delta"));
  const frameBytes = frames.reduce((sum, frame) => sum + frame.bytes, 0);
  const frameMs = frames.reduce((sum, frame) => sum + frame.ms, 0);
  const drawnMs = frames.reduce((sum, frame) => sum + frame.drawn, 0);
  const wrote = got.puts.filter((put) => (put.cache === "timeline" && put.key === thread) || (put.cache === "timeline.patch" && put.key.startsWith(`${thread}\u0000`)));
  const wroteBytes = wrote.reduce((sum, put) => sum + put.bytes, 0);
  const slowest = Math.max(...frames.map((frame) => frame.ms));
  const summary = `a turn of ${STEPS} steps, ${size} bytes at its end: the socket brought ${frameBytes} bytes in ${frames.length} frames (${frames.filter((frame) => frame.type === "items").length} whole), handled in ${frameMs.toFixed(0)} ms and drawn in ${drawnMs.toFixed(0)} ms, the slowest handler ${slowest.toFixed(1)} ms; IndexedDB got ${wroteBytes} bytes in ${wrote.length} puts`;
  console.log(`turn steps: ${summary}`);
  // A change names its list's numbers and the turn's usage beside the step, and a tool step comes again with its end. On 12-01 the frames
  // came to 2.5 times the turn at its end, and before the change, as whole items, to 59 times it at 50 steps and 208 times at 200.
  expect(frameBytes, summary).toBeLessThanOrEqual(size * 4);
  // The page writes each change, and the item whole each time its changes hold as much text as it did, which doubles it each time: 3.3
  // to 4.4 times the turn at its end, against 14 times before at 50 steps and 83 to 100 times at 200.
  expect(wroteBytes, summary).toBeLessThanOrEqual(size * 6);

  // A reload whose read of the thread hangs and whose socket never opens draws the turn from what was written, every step of it.
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  await page.route(new RegExp(`/api/c/${thread}(/items)?(\\?.*)?$`), async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await gate;
    await route.fallback();
  });
  await fakeLive(page, { shut: true });
  await page.reload();
  const kept = conversation(page).locator("[data-steps] > button").last();
  await expect(kept).toContainText(`· ${(turn.steps ?? []).length} steps`);
  await kept.click();
  await expect(conversation(page).locator("[data-steps] ol.list > li.tool")).toHaveCount(STEPS);
  release();
});
