import { expect, test } from "@playwright/test";

const mod = process.platform === "darwin" ? "Meta" : "Control";

/**
 * A room's first screen fetches none of the pages it does not draw (web/src/lib/shell/lazy-pages.svelte.ts); they load in chunks of their
 * own once its rows painted, so a later click opens them with no fetch. On 12-02 those pages were 383 KB of the 880 KB raw index script,
 * and his cold load of 22:01 KST waited 3.7 s for 423 KB of files (~/work/d2-lazy-pages/summary.md).
 */
const LAZY = /\/assets\/(AgentsPage|BoardPage|SettingsPage|SearchPage|SearchDialog|ForYouPage|LaterPage|WikiPage|DraftsPage|UnreadsPage|SkillPane)-[^/]+\.js$/;

/** Stamps the time the room's first row showed, as a performance mark. */
const markRows = () => {
  new MutationObserver((_, observer) => {
    if (!document.querySelector("[data-message-id]")) return;
    performance.mark("rows");
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
};

type Chunk = { name: string; start: number };

test("a room's load fetches the pages it does not draw only after its rows, and a click opens one with no fetch", async ({ page }) => {
  await page.addInitScript(markRows);
  await page.goto("/#/c/ch_general");
  await expect(page.locator("[data-message-id]").first()).toBeVisible();

  const chunks = () => page.evaluate((pattern) => performance.getEntriesByType("resource")
    .filter(entry => new RegExp(pattern).test(new URL(entry.name).pathname))
    .map(entry => ({ name: new RegExp(pattern).exec(new URL(entry.name).pathname)![1]!, start: entry.startTime })), LAZY.source);
  await expect.poll(async () => (await chunks()).map(chunk => chunk.name).sort()).toEqual(
    ["AgentsPage", "BoardPage", "DraftsPage", "ForYouPage", "LaterPage", "SearchDialog", "SearchPage", "SettingsPage", "SkillPane", "UnreadsPage", "WikiPage"],
  );
  const rowsAt = await page.evaluate(() => performance.getEntriesByName("rows", "mark")[0]!.startTime);
  const early = (await chunks()).filter((chunk: Chunk) => chunk.start < rowsAt);
  expect(early).toEqual([]);

  const fetched: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/assets/")) fetched.push(new URL(request.url()).pathname);
  });
  const nav = page.getByRole("navigation", { name: "Pages" });
  await nav.getByRole("tab", { name: "Agents" }).click();
  await expect(page.locator('[role="gridcell"][data-agent-id="ag_vent"]')).toBeVisible();
  await nav.getByRole("tab", { name: "Board" }).click();
  await expect(page).toHaveURL(/#\/board/);
  await page.locator("header.topbar").getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await expect(page.locator("[data-search-palette]")).toBeVisible();
  expect(fetched).toEqual([]);
});

test("a load at a lazy page's address draws it, and the search palette opens before the pages loaded", async ({ page }) => {
  await page.goto("/#/settings/usage");
  await expect(page.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
  await page.goto("/#/c/for-you");
  await page.reload();
  await expect(page.getByRole("heading", { name: "For you", level: 1 })).toBeVisible();

  await page.route(LAZY, route => (/SearchDialog-/.test(route.request().url()) ? route.continue() : undefined));
  await page.goto("/#/c/ch_general");
  await page.reload();
  await expect(page.locator("[data-message-id]").first()).toBeVisible();
  await page.keyboard.press(`${mod}+k`);
  await expect(page.locator("[data-search-palette]")).toBeVisible();
});
