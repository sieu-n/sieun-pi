import { expect, test, type Page } from "@playwright/test";
import { open, row, tag } from "./helpers.ts";

/**
 * Mermaid measures a diagram's labels in a box it adds to the page (lib/ui/mermaid.ts). Under the app that box made the page taller than the
 * window while the diagram drew, so a scrollIntoView then, such as a jump to a linked post, scrolled the whole app up by the diagram's height.
 */
test("a diagram that draws never makes the page taller than the window", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { tallest: number };
    w.tallest = 0;
    new MutationObserver(() => {
      w.tallest = Math.max(w.tallest, document.scrollingElement!.scrollHeight - innerHeight);
    }).observe(document, { childList: true, subtree: true });
  });
  const name = `diagram-${tag()}`;
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string }).id;
  const text = `The flow of ${name}:\n\n\`\`\`mermaid\nflowchart TD\n  push --> ci{CI}\n  ci -- pass --> staging\n  ci -- fail --> fix --> push\n\`\`\``;
  const sent = await page.request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID() } });
  const id = ((await sent.json()) as { item: { id: string } }).item.id;
  await open(page, `#/c/${room}`);
  await expect(row(page, id).locator(".diagram-slot svg").first()).toBeVisible({ timeout: 15_000 });
  expect(await page.evaluate(() => (window as unknown as { tallest: number }).tallest)).toBe(0);
});

/**
 * Mermaid's code comes in chunks the page fetches at the first diagram (lib/ui/mermaid.ts). On 11-30 that fetch failed in two spec runs at
 * a box load near 300, and the block said "This diagram did not parse" over a source that was fine. The one retry is tested in
 * markdown.test.ts (`withFetchRetry`), because the box's Chrome 155 keeps a failed import for the page's life and fetches nothing again.
 */
const MERMAID_CHUNK = /\/mermaid[^/]*\.js(\?|$)/;
const FLOW = "```mermaid\nflowchart TD\n  push --> ci{CI}\n  ci -- pass --> staging\n```";

async function diagramPost(page: Page): Promise<ReturnType<typeof row>> {
  const name = `diagram-${tag()}`;
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string }).id;
  const sent = await page.request.post(`/api/c/${room}/send`, { data: { text: `The flow of ${name}:\n\n${FLOW}`, requestId: crypto.randomUUID() } });
  const id = ((await sent.json()) as { item: { id: string } }).item.id;
  await open(page, `#/c/${room}`);
  return row(page, id);
}

test("a diagram whose drawing code never downloads says it did not load, over its source, and not that it did not parse", async ({ page }) => {
  await page.route(MERMAID_CHUNK, (route) => route.abort("failed"));
  const post = await diagramPost(page);
  await expect(post.locator(".diagram-error")).toHaveText("This diagram did not load, so here is its source. Its drawing code did not download. Reload the page to try again.", { timeout: 15_000 });
  await expect(post.locator(".diagram-block pre")).toContainText("ci -- pass --> staging");
});
