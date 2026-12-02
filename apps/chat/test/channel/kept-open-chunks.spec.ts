import { expect, type Page, test } from "@playwright/test";
import { open, tag } from "./helpers";

/**
 * A room the page keeps opens at its newest rows, and the history above them draws a few rows a frame after that (Timeline.svelte
 * CHUNK_ROWS), so no task right after the open builds every older row at once. On 12-02 a kept #sw-factory-build open drew the whole
 * history in one timer task of 51 to 353 ms right after its rows painted, and Chromium ran that task before the open measure's own task, so
 * the page posted the open about 90 ms after its rows showed (~/work/d2-kept-open/summary.md). The spec opens a channel of 40 posts from the
 * kept copy and counts its rows in every frame: no frame may add more than CHUNK_ROWS rows after the first, every post is drawn at the end,
 * and the open the page posts (input-delay.ts) ends before the last row drew. A page loaded at an address with no room posts its load
 * as room "other".
 */
const MINUTE_MS = 2000;
const POSTS = 40;
const FIRST_ROWS = 6;
const CHUNK_ROWS = 8;
const FRAMES = 30;

type Open = { ms: number; room: string; drew: string; load?: true; after?: number };

async function channel(page: Page, name: string, posts: number): Promise<string> {
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `${name}-${tag()}`, members: [] } })).json()) as { id: string }).id;
  for (let n = 1; n <= posts; n++) {
    const sent = await page.request.post(`/api/c/${room}/send`, { data: { text: `post ${n} of ${name}`, requestId: crypto.randomUUID() } });
    expect(sent.ok()).toBe(true);
  }
  return room;
}

function openLines(page: Page): Open[] {
  const opens: Open[] = [];
  const seen = new Set<string>();
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/timings")) return;
    for (const minute of (request.postDataJSON() as { input?: { id: string; opens?: Open[] }[] } | null)?.input ?? []) {
      if (seen.has(minute.id)) continue;
      seen.add(minute.id);
      opens.push(...(minute.opens ?? []));
    }
  });
  return opens;
}

test("a kept room's history above draws a few rows a frame, and the open ends before it", async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript((minute) => Object.assign(window, { __inputDelayMinuteMs: minute }), MINUTE_MS);
  const opens = openLines(page);
  const big = await channel(page, "chunks", POSTS);
  const other = await channel(page, "chunks-b", 1);
  await open(page, `#/c/${big}`);
  await expect(page.locator(`[data-conversation="${big}"] [data-message-id]`)).toHaveCount(POSTS);
  await page.locator(`a[data-sidebar-row][href="#/c/${other}"]`).first().click();
  await expect(page.locator(`[data-conversation="${other}"] [data-message-id]`)).toHaveCount(1);
  // The open of the small room reaches the page's next minute first, so the open counted below is the big room's.
  await expect.poll(() => opens.filter((one) => !one.load).length, { timeout: MINUTE_MS + 15_000 }).toBe(1);

  // Count the big room's rows in every frame from the click until all are drawn, with the time of each frame from the click.
  await page.evaluate((room) => {
    const counts: { t: number; rows: number; fills: boolean }[] = [];
    Object.assign(window, { __counts: counts });
    let start = 0;
    addEventListener("click", (event) => (start = event.timeStamp), { capture: true, once: true });
    // Each frame is read in the task after it, once every animation frame callback of the page ran.
    const after = new MessageChannel();
    after.port1.onmessage = () => {
      const feed = document.querySelector(`[data-conversation="${room}"] [data-testid=timeline]`);
      if (start) counts.push({ t: performance.now() - start, rows: document.querySelectorAll(`[data-conversation="${room}"] [data-message-id]`).length, fills: !!feed && feed.scrollHeight > feed.clientHeight });
    };
    const frame = () => {
      after.port2.postMessage(0);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    // A frame's rows as the browser paints them: a ResizeObserver reports each new row after that frame's animation frame callbacks and
    // layout, before its paint. The task after a frame can also see rows a task queued before it drew, which no frame painted yet.
    const painted: { rows: number; fills: boolean }[] = [];
    Object.assign(window, { __painted: painted });
    const rows = new ResizeObserver(() => {
      const feed = document.querySelector(`[data-conversation="${room}"] [data-testid=timeline]`);
      if (start) painted.push({ rows: document.querySelectorAll(`[data-conversation="${room}"] [data-message-id]`).length, fills: !!feed && feed.scrollHeight > feed.clientHeight });
    });
    new MutationObserver(() => {
      for (const row of document.querySelectorAll(`[data-conversation="${room}"] [data-message-id]`)) rows.observe(row);
    }).observe(document.body, { childList: true, subtree: true });
  }, big);
  const before = opens.length;
  await page.locator(`a[data-sidebar-row][href="#/c/${big}"]`).first().click();
  await expect(page.locator(`[data-conversation="${big}"] [data-message-id]`)).toHaveCount(POSTS);
  await expect.poll(() => opens.slice(before).filter((one) => !one.load).length, { timeout: MINUTE_MS + 15_000 }).toBe(1);
  const counts = (await page.evaluate(() => (window as unknown as { __counts: { t: number; rows: number; fills: boolean }[] }).__counts)).filter((one) => one.rows > 0);
  const painted = (await page.evaluate(() => (window as unknown as { __painted: { rows: number; fills: boolean }[] }).__painted)).filter((one) => one.rows > 0);
  console.log(`frames: ${JSON.stringify(counts.slice(0, 12))} painted: ${JSON.stringify(painted.slice(0, 6))} open: ${JSON.stringify(opens.slice(before))}`);
  const first = painted[0]!;
  expect(first.rows >= FIRST_ROWS && first.rows < POSTS, `the open's first frame draws its newest rows and not the history: ${first.rows}`).toBe(true);
  expect(first.fills, "the first frame's rows fill the feed, so it shows no gap").toBe(true);
  const steps = counts.slice(1).map((one, index) => one.rows - counts[index]!.rows);
  expect(Math.max(...steps), `rows added a frame: ${steps.join(",")}`).toBeLessThanOrEqual(CHUNK_ROWS);
  const done = counts.find((one) => one.rows === POSTS)!;
  const kept = opens.slice(before).find((one) => !one.load)!;
  expect(kept).toMatchObject({ room: "channel", drew: "kept" });
  expect(kept.ms, `the open read ${kept.ms} ms and the last rows drew at ${Math.round(done.t)} ms`).toBeLessThan(done.t);
});

test("a page loaded at an address with no room posts its load as room other", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript((minute) => Object.assign(window, { __inputDelayMinuteMs: minute }), MINUTE_MS);
  const opens = openLines(page);
  await page.goto("/#/c/unreads");
  await expect.poll(() => opens.filter((one) => one.load).length, { timeout: MINUTE_MS + 15_000 }).toBe(1);
  expect(opens.find((one) => one.load)).toMatchObject({ room: "other", load: true });
});

test("the history above draws while the newest post changes in every frame", async ({ page }) => {
  test.setTimeout(90_000);
  await starveCheck(page);
});

/**
 * Opens a kept room of 40 posts while the page's socket brings a change of its newest post in every frame, as a working agent's room
 * changes a row many times a second, and counts the frames from the click until the room's oldest post draws. Before Timeline's `drawing`
 * gate (12-02), each change of the room restarted the history's draw through the `loading` prop's getter, and the oldest post had not
 * drawn 30 frames after the open in 3 of 3 runs. The history needs 5 chunks here, one a frame, so 30 frames leave room for a loaded box.
 */
export async function starveCheck(page: Page): Promise<number> {
  await page.addInitScript(() => {
    const Socket = window.WebSocket;
    window.WebSocket = class extends Socket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        Object.assign(window, { __socket: this });
      }
    };
  });
  const big = await channel(page, "starve", POSTS);
  const other = await channel(page, "starve-b", 1);
  await open(page, `#/c/${big}`);
  await expect(page.locator(`[data-conversation="${big}"] [data-message-id]`)).toHaveCount(POSTS);
  const oldest = await page.locator(`[data-conversation="${big}"] [data-message-id]`).first().getAttribute("data-message-id");
  const newest = ((await (await page.request.get(`/api/c/${big}/items`)).json()) as { items: { id: string; text: string }[] }).items.at(-1)!;
  await page.locator(`a[data-sidebar-row][href="#/c/${other}"]`).first().click();
  await expect(page.locator(`[data-conversation="${other}"] [data-message-id]`)).toHaveCount(1);
  // In each frame, the socket hands the page the newest post with new text, and the frame count runs from the click.
  await page.evaluate(({ room, oldest, newest }) => {
    const socket = (window as unknown as { __socket: WebSocket }).__socket;
    const seen = { frames: 0, at: -1, started: false };
    Object.assign(window, { __starve: seen });
    addEventListener("click", () => (seen.started = true), { capture: true, once: true });
    let n = 0;
    const frame = () => {
      if (seen.started) seen.frames++;
      const items = [{ ...newest, text: `${newest.text} (${n++})` }];
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "items", conversation: room, items }) }));
      if (seen.at < 0 && seen.frames <= 60) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    new MutationObserver((_, observer) => {
      if (!seen.started || !document.querySelector(`[data-conversation="${room}"] [data-message-id="${oldest}"]`)) return;
      seen.at = seen.frames;
      observer.disconnect();
    }).observe(document.body, { childList: true, subtree: true });
  }, { room: big, oldest, newest });
  await page.waitForTimeout(300);
  await page.locator(`a[data-sidebar-row][href="#/c/${big}"]`).first().click();
  let seen = { frames: 0, at: -1 };
  await expect.poll(async () => {
    seen = await page.evaluate(() => (window as unknown as { __starve: { frames: number; at: number } }).__starve);
    return seen.at >= 0 || seen.frames > FRAMES;
  }, { timeout: 30_000 }).toBe(true);
  console.log(`starve: the oldest post drew in frame ${seen.at} after the click (frames counted: ${seen.frames})`);
  expect(seen.at >= 0 && seen.at <= FRAMES, `the oldest post draws within ${FRAMES} frames while the rows keep changing: frame ${seen.at}`).toBe(true);
  return seen.at;
}
