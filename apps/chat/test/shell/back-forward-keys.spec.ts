import { expect, test, type Page } from "@playwright/test";
import { composerInput, conversation, open, row } from "../channel/helpers";

test.describe.configure({ timeout: 90_000 });

/**
 * Cmd+Left and Cmd+Right go back and forward through the places he opened, a room, a thread, search and settings, as Cmd+[ and Cmd+] do.
 * In a text box that holds text they leave the key to the caret. The page reads the platform once at load, so each test picks it first.
 */

const hash = (page: Page) => page.evaluate(() => location.hash);
const asMac = (page: Page) => page.addInitScript(() => Object.defineProperty(Navigator.prototype, "platform", { get: () => "MacIntel" }));

/** Whether the app took the last keydown, read by a window listener that runs after App.svelte's. */
async function watchKeys(page: Page): Promise<void> {
  await page.evaluate(() => window.addEventListener("keydown", (e) => Object.assign(window, { lastKeyTaken: e.defaultPrevented })));
}
const lastKeyTaken = (page: Page) => page.evaluate(() => (window as unknown as { lastKeyTaken?: boolean }).lastKeyTaken);

test("on a Mac, Cmd+Left and Cmd+Right walk back and forward through a room, its thread, search and settings, and Cmd+[ and Cmd+] still do", async ({ page }) => {
  await asMac(page);
  await open(page, "#/c/ch_cutover");
  const post = row(page, "p4");
  await post.hover();
  await post.getByRole("button", { name: "Reply in thread" }).click();
  await expect(page).toHaveURL(/thread=p4/);
  const room = "#/c/ch_cutover";
  const thread = await hash(page);
  await page.evaluate(() => (location.hash = "#/search?q=canary"));
  await expect(page).toHaveURL(/#\/search\?q=canary$/);
  const search = await hash(page);
  await page.keyboard.press("Meta+,");
  await expect(page).toHaveURL(/#\/settings\//);
  const settings = await hash(page);

  for (const want of [search, thread, room]) {
    await page.keyboard.press("Meta+ArrowLeft");
    await expect.poll(() => hash(page)).toBe(want);
  }
  for (const want of [thread, search, settings]) {
    await page.keyboard.press("Meta+ArrowRight");
    await expect.poll(() => hash(page)).toBe(want);
  }
  await page.keyboard.press("Meta+[");
  await expect.poll(() => hash(page)).toBe(search);
  await page.keyboard.press("Meta+]");
  await expect.poll(() => hash(page)).toBe(settings);

  await page.keyboard.press("Meta+/");
  const sheet = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(sheet.locator('[data-shortcut="back"] kbd')).toHaveText(["⌘", "←"]);
  await expect(sheet.locator('[data-shortcut="forward"] kbd')).toHaveText(["⌘", "→"]);
});

test("on a Mac, Cmd+Left in a message box with text moves the caret, and in an empty one it goes back", async ({ page }) => {
  await asMac(page);
  await open(page, "#/c/ch_general");
  await page.evaluate(() => (location.hash = "#/c/ch_cutover"));
  const box = composerInput(conversation(page));
  await expect(box).toBeVisible();
  await watchKeys(page);
  await box.click();
  await page.keyboard.type("draft words");
  await page.keyboard.press("Meta+ArrowLeft");
  expect(await lastKeyTaken(page)).toBe(false);
  expect(await hash(page)).toBe("#/c/ch_cutover");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await expect(box).toHaveText("");
  await page.keyboard.press("Meta+ArrowLeft");
  await expect.poll(() => hash(page)).toBe("#/c/ch_general");
});

test("a Cmd+Left that an IME still composes goes nowhere", async ({ page }) => {
  await asMac(page);
  await open(page, "#/c/ch_general");
  await page.evaluate(() => (location.hash = "#/c/ch_cutover"));
  await expect(composerInput(conversation(page))).toBeVisible();
  await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", metaKey: true, isComposing: true, bubbles: true, cancelable: true })));
  expect(await hash(page)).toBe("#/c/ch_cutover");
});

test("off a Mac, Ctrl+Left and Ctrl+Right go back and forward, also while the top bar tab he clicked holds the focus", async ({ page }) => {
  await open(page, "#/c/ch_general");
  await page.locator("header.topbar").getByRole("tab", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(/#\/agents$/);
  await expect(page.locator("header.topbar").getByRole("tab", { name: "Agents", exact: true })).toBeFocused();
  await page.keyboard.press("Control+ArrowLeft");
  await expect.poll(() => hash(page)).toBe("#/c/ch_general");
  await page.keyboard.press("Control+ArrowRight");
  await expect.poll(() => hash(page)).toBe("#/agents");
});
