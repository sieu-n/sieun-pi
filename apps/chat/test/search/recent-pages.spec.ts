import { expect, test, type Page, type Response } from "@playwright/test";

/**
 * The feed of recent messages that Cmd K matches in the page (pages/search/recent.ts) comes in pages of 100, newest first. On 12-02 it was
 * one read of 1,727 messages, 272 KB brotli, which held the owner's 1 Mbit phone link for about 2.2 s after a cold load while Cmd K waited.
 * A message older than the first page still shows at a key before the server's search answers, once the later pages came.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";
const PAGE = 100;

const palette = (page: Page) => page.locator("[data-search-palette]");
const field = (page: Page) => palette(page).getByRole("combobox");
const messageRows = (page: Page) => palette(page).locator("[role=group][aria-label='Messages'] [data-search-result]");
const uniqueWord = () => `zq${Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;

async function searchTotal(page: Page, word: string): Promise<number> {
  const answer = await page.request.get(`/api/search?${new URLSearchParams({ q: word, place: "channels,dms", limit: "1" })}`);
  return ((await answer.json()) as { total: number }).total;
}

test("the feed's first read is one page, and a message below it still shows at the key before the search answers", async ({ page }) => {
  // About 100 sends and a page load at box load 300.
  test.setTimeout(90_000);
  const word = uniqueWord();
  const filler = uniqueWord();
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `pages-${word.slice(2, 9)}`, members: [] } })).json()) as { id: string }).id;
  // No kept room page may hold the old post (the sidebar reads rooms ahead), so only the feed can show it.
  await page.route(new RegExp(`/api/c/${room}[/?]`), route => route.abort());
  await page.request.post(`/api/c/${room}/send`, { data: { text: `${word} sits below the feed's first page`, requestId: crypto.randomUUID() } });
  for (let i = 0; i < PAGE; i++) await page.request.post(`/api/c/${room}/send`, { data: { text: `${filler} newer post ${i}`, requestId: crypto.randomUUID() } });
  await expect.poll(() => searchTotal(page, filler), { timeout: 30_000 }).toBe(PAGE);
  await expect.poll(() => searchTotal(page, word)).toBe(1);

  const reads: Response[] = [];
  page.on("response", response => {
    if (response.url().includes("/api/search/recent")) reads.push(response);
  });
  // The search waits until the test releases it, so a row can only come from the page's own feed.
  let release = () => {};
  const held = new Promise<void>(resolve => (release = resolve));
  await page.route(/\/api\/search\?/, async route => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  // The walk ends with a page that names no next one; the keys below match what the feed holds then.
  await expect.poll(async () => reads.length > 0 && ((await reads.at(-1)!.json()) as { nextCursor?: string }).nextCursor === undefined, { timeout: 30_000 }).toBe(true);
  const first = (await reads[0]!.json()) as { hits: unknown[] };
  expect(first.hits.length).toBeLessThanOrEqual(PAGE);

  await page.keyboard.press(`${mod}+k`);
  await expect(field(page)).toBeFocused();
  await field(page).fill(word);
  await expect(messageRows(page).filter({ hasText: word })).toHaveCount(1, { timeout: 30_000 });
  expect(reads.length).toBeGreaterThan(1);
  release();
});
