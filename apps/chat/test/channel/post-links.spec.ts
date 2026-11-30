import { expect, test } from "@playwright/test";
import { open, row, tag } from "./helpers.ts";

/** A post's link cards (lib/ui/LinkCards.svelte): one per wiki page and one per web link, as Slack unfurls it, in the order the text links them. */
test("a web link gets a Slack-style card beside the wiki page card, and a page with no preview gets none", async ({ page, request }) => {
  const asked: string[] = [];
  await page.route("**/api/unfurl?*", async (route) => {
    const url = new URL(route.request().url()).searchParams.get("url")!;
    asked.push(url);
    const preview = url.includes("svelte.dev")
      ? { url, site: "Svelte", title: "Overview • Svelte Docs", description: "Svelte is a UI framework." }
      : null;
    await route.fulfill({ json: { preview } });
  });
  const text = `links ${tag()}: https://svelte.dev/docs/svelte/overview then wiki:domains/devops/sw-factory-threads/storage.html and https://no-preview.example/x`;
  const id = ((await (await request.post("/api/c/dm_vent/send", { data: { text, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } }).item.id;
  await open(page, "#/c/dm_vent");
  const cards = row(page, id).locator("[data-link-cards] > a");
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  await expect(cards.nth(0)).toHaveAttribute("data-web-card", "https://svelte.dev/docs/svelte/overview");
  await expect(cards.nth(0)).toContainText("Overview • Svelte Docs");
  await expect(cards.nth(0)).toContainText("Svelte is a UI framework.");
  await expect(cards.nth(0)).toHaveAttribute("target", "_blank");
  await expect(cards.nth(1)).toHaveAttribute("data-wiki-card", "domains/devops/sw-factory-threads/storage.html");
  expect(asked.sort()).toEqual(["https://no-preview.example/x", "https://svelte.dev/docs/svelte/overview"]);
});

/**
 * The card's image is the server's 144 px thumbnail (server/unfurl.ts `LINK_THUMB_PX`), never the site's own file: on 11-30 two cards drew
 * 2400 x 1260 images whole into 72 px squares, 11.5 MB decoded each (work/p466-mac-memory). The links are pages of the fixture's own web
 * site (server/fixture/link-site.ts), which the real preview and thumbnail code reads.
 */
test("a link card's image comes from this server at no more than twice the square it draws in, and an image that is gone draws nothing", async ({ page, request, baseURL }) => {
  // Its own room, so the test above, which counts the previews its page asks for in vent's DM, never sees these links.
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `link-cards-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
  const text = `cards ${tag()}: https://link-site.example/wide and https://link-site.example/lost-image`;
  const id = ((await (await request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } }).item.id;
  await open(page, `#/c/${room}`);
  const cards = row(page, id).locator("[data-link-cards] > a");
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  const thumb = cards.nth(0).locator("img.thumb");
  await expect.poll(() => thumb.evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 15_000 }).toBeGreaterThan(0);
  const drawn = await thumb.evaluate((img: HTMLImageElement) => ({
    src: img.currentSrc, natural: [img.naturalWidth, img.naturalHeight], box: [img.clientWidth, img.clientHeight],
  }));
  expect(new URL(drawn.src).origin, `the image comes from this server, not ${drawn.src}`).toBe(new URL(baseURL!).origin);
  expect(new URL(drawn.src).pathname).toBe("/api/unfurl/image");
  expect(drawn.box).toEqual([72, 72]);
  expect(drawn.natural[0], `${drawn.natural.join(" x ")} decoded for a ${drawn.box.join(" x ")} box`).toBeLessThanOrEqual(drawn.box[0]! * 2);
  expect(drawn.natural[1], `${drawn.natural.join(" x ")} decoded for a ${drawn.box.join(" x ")} box`).toBeLessThanOrEqual(drawn.box[1]! * 2);
  await expect(cards.nth(1)).toContainText("An image that is gone");
  await expect(cards.nth(1).locator("img.thumb")).toHaveCount(0);
});
