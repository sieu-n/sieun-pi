import { expect, test, type Page } from "@playwright/test";
import { conversation, open, tag } from "./helpers";

/**
 * A channel's top bar at the owner's window width: 2554 px at 2x in his Mac app, with the sidebar open (#sw-factory-build p294, mx9cfihu).
 * It shows the channel's name whole and nothing he does not act on there: no account chip of a member, and no "Add a description" when
 * the channel has none, since channel details holds that edit (web/src/pages/channel/Conversation.svelte).
 */
test.use({ viewport: { width: 1277, height: 800 }, deviceScaleFactor: 2 });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __TAURI_INTERNALS__: {} }));
});

const MEMBERS = ["ag_ai-harness-developer-environment-vp", "ag_crawler-vp", "ag_frontend-bro"];

async function channel(page: Page, purpose: string): Promise<{ id: string; name: string }> {
  const res = await page.request.post("/api/rooms", { data: { kind: "channel", name: `dev-app-search-prospect-${tag()}`, agenda: purpose, members: MEMBERS, test: true } });
  expect(res.ok()).toBe(true);
  return (await res.json()) as { id: string; name: string };
}

async function nameIsWhole(page: Page): Promise<void> {
  const name = conversation(page).locator(".panel-header .title-name");
  await expect.poll(() => name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
}

test("a channel's top bar with three agents and no description shows its whole name and no account chip", async ({ page }) => {
  const room = await channel(page, "");
  await open(page, `#/c/${room.id}`);
  const bar = conversation(page).locator(".panel-header").first();
  await expect(bar.getByTestId("channel-title-button")).toContainText(room.name, { timeout: 15_000 });
  await expect(bar.getByTestId("channel-members")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(bar.getByTestId("account-chip")).toHaveCount(0);
  await expect(bar.getByTestId("channel-purpose")).toHaveCount(0);
  await nameIsWhole(page);
  await bar.getByTestId("channel-title-button").click();
  await expect(page.getByRole("dialog", { name: `#${room.name}` }).getByRole("button", { name: "Add a description" })).toBeVisible();
});

test("a long description gives way before the channel's name does", async ({ page }) => {
  const room = await channel(page, "Finds prospects for the search app, ranks them by fit, and keeps the list fresh for every workspace that asks for one.".repeat(2));
  await open(page, `#/c/${room.id}`);
  await expect(conversation(page).getByTestId("channel-purpose")).toBeVisible();
  await nameIsWhole(page);
});

test("a DM's top bar shows the agent's whole name once, with its one account chip", async ({ page }) => {
  await open(page, "#/c/dm_vent");
  const bar = conversation(page).locator(".panel-header").first();
  await expect(bar.getByTestId("account-chip")).toHaveCount(1);
  await expect(bar.locator(".avatar")).toHaveCount(1);
  await nameIsWhole(page);
});
