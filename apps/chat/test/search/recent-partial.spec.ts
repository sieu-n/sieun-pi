import { expect, test, type Page } from "@playwright/test";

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
const messageRows = (page: Page) => palette(page).locator("[role=group][aria-label='Messages'] [data-search-result]");
const plain = (text: string) => text.replace(/<\/?mark>/g, "").replace(/&[a-z]+;/g, " ");

test("after a partial feed page, the next Cmd K opening reads every page again and his own input shows from the feed", async ({ page }) => {
  // A word of one of his inputs that no post of the feed holds, so only that input can match it in the page.
  const whole = (await (await page.request.get("/api/search/recent")).json()) as Feed;
  const postWords = new Set(whole.hits.filter(h => h.kind === "post").flatMap(h => plain(h.snippet).toLowerCase().match(/[a-z]{7,}/g) ?? []));
  const input = whole.hits.find(h => h.kind === "message" && h.role === "owner" && (plain(h.snippet).toLowerCase().match(/[a-z]{7,}/g) ?? []).some(w => !postWords.has(w)));
  expect(input, "the fixture feed holds an owner input with a word of its own").toBeTruthy();
  const word = (plain(input!.snippet).toLowerCase().match(/[a-z]{7,}/g) ?? []).find(w => !postWords.has(w))!;

  // The first walk comes as the server's memory answers it: posts only, marked partial.
  let memory = true;
  const asked: URL[] = [];
  await page.route(/\/api\/search\/recent/, async route => {
    asked.push(new URL(route.request().url()));
    const answer = await route.fetch();
    const feed = (await answer.json()) as Feed;
    if (!memory) return route.fulfill({ response: answer, json: feed });
    await route.fulfill({ response: answer, json: { ...feed, hits: feed.hits.filter(h => h.kind === "post"), partial: true } });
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
  await expect.poll(() => asked.length, { timeout: 30_000 }).toBeGreaterThan(0);
  memory = false;
  const walked = asked.length;

  await page.keyboard.press(`${mod}+k`);
  await expect(field(page)).toBeFocused();
  await expect.poll(() => asked.slice(walked).some(url => !url.searchParams.has("after")), { timeout: 30_000 }).toBe(true);
  await field(page).fill(word);
  await expect(messageRows(page).filter({ hasText: new RegExp(word, "i") }).first()).toBeVisible({ timeout: 30_000 });
  release();
});
