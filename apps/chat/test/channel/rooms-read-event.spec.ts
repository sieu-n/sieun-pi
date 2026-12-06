import { expect, test } from "@playwright/test";
import { composerInput, conversation, liveHello, tag } from "./helpers";

/**
 * A room event that comes while GET /api/rooms is on its way goes on top of that read's answer (pages/channel/directory.svelte.ts,
 * kept.svelte.ts `Kept.change`). Until 12-06 the event replaced the kept list and the older answer then replaced it back, so the # typeahead
 * offered a channel renamed during a page load by its old name until the next rooms read.
 */
test("a channel renamed while the rooms read is on its way shows its new name in the # typeahead", async ({ page, request }) => {
  const word = tag();
  const before = `evold-${word}`;
  const after = `evnew-${word}`;
  const created = await request.post("/api/rooms", { data: { kind: "channel", name: before } });
  expect(created.ok()).toBe(true);
  const { id } = (await created.json()) as { id: string };

  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  await page.route(/\/api\/rooms$/, async (route) => {
    if (held || route.request().method() !== "GET") return route.fallback();
    held = true;
    const response = await route.fetch();
    await released;
    await route.fulfill({ response });
  });

  const hello = liveHello(page);
  await page.goto(`/#/c/${id}`);
  await hello;
  // A page reads the room directory when something first lists a channel, here the # typeahead of a channel with no posts.
  const input = composerInput(conversation(page));
  await input.click();
  await page.keyboard.type("see #");
  await expect.poll(() => held).toBe(true);

  const renamed = await request.patch(`/api/rooms/${id}`, { data: { name: after } });
  expect(renamed.ok()).toBe(true);
  // The sidebar takes the same room event, so its new name says the page has handled the event before the older answer lands.
  await expect(page.getByRole("navigation", { name: "Conversations" }).locator(`a[href="#/c/${id}"]`)).toContainText(after);

  const answered = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/rooms" && response.request().method() === "GET");
  release();
  await answered;

  await page.keyboard.type(after);
  await expect(page.getByRole("option", { name: new RegExp(after) })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await input.fill("");
  await page.keyboard.type(`see #${before}`);
  await expect(page.getByRole("option", { name: new RegExp(before) })).toHaveCount(0);
});
