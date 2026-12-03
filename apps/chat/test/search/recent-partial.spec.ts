import { expect, test, type Page } from "@playwright/test";
import { VENT_JOB } from "../channel/helpers";

/**
 * A feed page the server answered from memory while Meilisearch did not answer holds every room post and none of the owner's own inputs to
 * a thread, and comes `partial` (server/search.ts `recent`). The page reads every page again at its next refresh, so his inputs come back
 * into Cmd K's own feed (pages/search/recent.ts `gap`). On 12-02 one whole read like that gave 1,601 posts and none of his 193 inputs.
 */
const mod = process.platform === "darwin" ? "Meta" : "Control";
type Hit = { id: string; kind: string; role?: string; snippet: string };
type Feed = { hits: Hit[]; nextCursor?: string; partial?: boolean };

const palette = (page: Page) => page.locator("[data-search-palette]");
const field = (page: Page) => palette(page).getByRole("combobox");

test("after a partial feed page, the next Cmd K opening reads every page again, and the page's feed holds his own input", async ({ page }) => {
  // A send, its indexing, a page load and two walks; on 12-03 at a busy box the page load alone took 12.6 s.
  test.setTimeout(120_000);
  // One of his inputs to a thread, with a word no other message holds, so only that input can match it in the page.
  const word = `zq${Array.from({ length: 10 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join("")}`;
  const sent = await page.request.post(`/api/c/${encodeURIComponent(VENT_JOB)}/send`, { data: { text: `${word} is his own input`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  await expect.poll(async () => {
    const feed = (await (await page.request.get("/api/search/recent")).json()) as Feed;
    return feed.hits.some(h => h.kind === "message" && h.role === "owner" && h.snippet.includes(word));
  }, { timeout: 30_000 }).toBe(true);

  // The first walk comes as the server's memory answers it: posts only, marked partial.
  let memory = true;
  const asked: URL[] = [];
  const answered: URL[] = [];
  await page.route(/\/api\/search\/recent/, async route => {
    asked.push(new URL(route.request().url()));
    const answer = await route.fetch();
    const feed = (await answer.json()) as Feed;
    if (!memory) await route.fulfill({ response: answer, json: feed });
    else await route.fulfill({ response: answer, json: { ...feed, hits: feed.hits.filter(h => h.kind === "post"), partial: true } });
    if (!memory) answered.push(new URL(route.request().url()));
  });
  await page.goto("/#/c/ch_general");
  await expect(page.getByTestId("nav-capsule")).toBeVisible();
  await expect.poll(() => asked.length, { timeout: 30_000 }).toBeGreaterThan(0);
  memory = false;
  const walked = asked.length;

  await page.keyboard.press(`${mod}+k`);
  await expect(field(page)).toBeFocused();
  await expect.poll(() => asked.slice(walked).some(url => !url.searchParams.has("after")), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => answered.some(url => !url.searchParams.has("after")), { timeout: 30_000 }).toBe(true);
  // The page keeps the feed in IndexedDB once the walk ended (recent.ts `keep`); the input must be in it.
  await expect.poll(() => page.evaluate(word => new Promise<boolean>(resolve => {
    const opened = indexedDB.open("chat.pages");
    opened.onerror = () => resolve(false);
    opened.onsuccess = () => {
      const read = opened.result.transaction("pages").objectStore("pages").get(["search-feed", "recent"]);
      read.onsuccess = () => resolve(JSON.stringify(read.result?.value ?? null).includes(word));
      read.onerror = () => resolve(false);
    };
  }), word), { timeout: 30_000 }).toBe(true);
});
