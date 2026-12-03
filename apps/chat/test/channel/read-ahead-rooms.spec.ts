import { expect, type Page, test } from "@playwright/test";
import { conversation, open, tag } from "./helpers";

/**
 * Until 12-03 a page read ahead its 40 newest sidebar rooms, 20 work threads and 20 live jobs after every load, and on 12-02 the owner
 * opened 8 of the 1,488 rooms his page read ahead (requests/2026-12-02.jsonl). A page now reads ahead the rooms he opened in the last week,
 * unread and starred ones and the sidebar rows that came on the screen (web/src/lib/api/opened.ts), and the rest at their first open.
 */
const items = /\/api\/c\/([^/?]+)\/items(\?.*)?$/;
const ROOMS = 14;

const keptOpen = (page: Page, key: string) =>
  page.evaluate((key) => new Promise<boolean>((resolve) => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const got = opened.result.transaction("pages").objectStore("pages").get(["opened", key]);
      got.onsuccess = () => resolve(got.result !== undefined);
      got.onerror = () => resolve(false);
    };
  }), key);

/** The rooms of `ids` whose sidebar row shows inside the sidebar's scroller now. */
const rowsOnScreen = (page: Page, ids: string[]) =>
  page.evaluate((ids) => ids.filter((id) => {
    const link = document.querySelector<HTMLElement>(`[data-sidebar-row][href="#/c/${id}"]`);
    if (!link) return false;
    let box: HTMLElement | null = link.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && getComputedStyle(box).overflowY !== "visible")) box = box.parentElement;
    const row = link.getBoundingClientRect();
    const view = box?.getBoundingClientRect() ?? { top: 0, bottom: innerHeight };
    return row.bottom > view.top && row.top < Math.min(view.bottom, innerHeight);
  }), ids);

test("a page reads ahead the rooms opened this week and the rows on its screen, not every sidebar room, and a room left out opens with one read", async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 480 });
  const word = tag();
  const rooms: string[] = [];
  for (let i = 0; i < ROOMS; i++) {
    const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `zz-ahead-${word}-${String(i).padStart(2, "0")}`, members: [] } })).json()) as { id: string }).id;
    expect((await request.post(`/api/c/${room}/send`, { data: { text: `quiet ahead post ${word} ${i}`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
    rooms.push(room);
  }
  const [first, second] = [rooms[3]!, rooms[9]!];
  await open(page, `#/c/${first}`);
  await expect(conversation(page)).toContainText(`ahead post ${word} 3`);
  await page.evaluate((id) => (location.hash = `#/c/${id}`), second);
  await expect(conversation(page)).toContainText(`ahead post ${word} 9`);
  await expect.poll(() => keptOpen(page, first)).toBe(true);
  await expect.poll(() => keptOpen(page, second)).toBe(true);

  // A new page load at a room he did not open: what it reads of the test rooms is read ahead. A goto that changes only the hash would
  // keep the page, so the page goes to the room and then reloads.
  await page.evaluate(() => (location.hash = "#/c/ch_cutover"));
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible();
  const read = new Set<string>();
  page.on("request", (r) => {
    const hit = r.method() === "GET" ? new URL(r.url()).pathname.match(items) : null;
    if (hit) read.add(decodeURIComponent(hit[1]!));
  });
  await page.reload();
  await expect(conversation(page).locator("[data-message-id]").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => rooms.filter((room) => read.has(room)).sort(), { timeout: 30_000 }).toEqual(expect.arrayContaining([first, second].sort()));
  // The reads ahead settle: no new read of a test room for 5 s.
  for (let before = -1; before !== read.size;) {
    before = read.size;
    await page.waitForTimeout(5_000);
  }

  const shown = await rowsOnScreen(page, rooms);
  const left = rooms.filter((room) => room !== first && room !== second && !shown.includes(room));
  expect(left.length, `rows on screen: ${shown.join(", ")}`).toBeGreaterThan(0);
  expect(rooms.filter((room) => read.has(room) && room !== first && room !== second && !shown.includes(room))).toEqual([]);

  // A room nobody read ahead opens with one read of its posts.
  const target = left[0]!;
  const asked: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "GET" && new URL(r.url()).pathname.startsWith(`/api/c/${target}`)) asked.push(new URL(r.url()).pathname);
  });
  await page.evaluate((id) => (location.hash = `#/c/${id}`), target);
  await expect(conversation(page)).toContainText(`ahead post ${word} ${rooms.indexOf(target)}`);
  expect(asked.filter((path) => path === `/api/c/${target}/items`)).toHaveLength(1);
});
