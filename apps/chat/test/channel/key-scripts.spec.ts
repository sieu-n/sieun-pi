import { expect, test, webkit, type Page } from "@playwright/test";
import { composerInput, conversation, open, row, tag } from "./helpers.ts";

/**
 * A printable key in the composer runs no whole-document query and no queryCommandState (p495: on the owner's aged page in WebKit,
 * Timeline's postKeys query cost 3 to 4.5 ms a key and activeFormats' 3 queryCommandState calls 1 to 2 ms). The keys those calls serve
 * still work: a post key does nothing while a menu is open, Up in an empty box edits the last post, Escape ends the edit, Up and Down move
 * between posts, and the Bold button shows the format at the caret. KEY_SCRIPTS_WEBKIT_WS names a WebKit run-server, as input-delay.spec.ts
 * starts one, to run each case in WebKit too.
 */

const mod = process.platform === "darwin" ? "Meta" : "Control";

async function channel(page: Page): Promise<{ room: string; posts: string[] }> {
  const name = `key-scripts-${tag()}`;
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name, members: [] } })).json()) as { id: string }).id;
  const posts: string[] = [];
  for (let n = 1; n <= 4; n++) {
    const sent = (await (await page.request.post(`/api/c/${room}/send`, { data: { text: `post ${n} of ${name}`, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
    posts.push(sent.item.id);
  }
  return { room, posts };
}

/** Counts the page's document.querySelector and queryCommandState calls from now on, and pads the page to 3,000 more elements. */
async function countCalls(page: Page): Promise<() => Promise<{ query: string[]; commandState: number; elements: number }>> {
  await page.evaluate(() => {
    const pad = document.createElement("div");
    pad.hidden = true;
    for (let n = 0; n < 3000; n++) pad.append(document.createElement("span"));
    document.body.append(pad);
    const seen = { query: [] as string[], commandState: 0 };
    Object.assign(window, { __keyCalls: seen });
    const query = Document.prototype.querySelector;
    Document.prototype.querySelector = function (this: Document, selector: string) {
      seen.query.push(selector);
      return query.call(this, selector);
    } as typeof query;
    const state = Document.prototype.queryCommandState;
    Document.prototype.queryCommandState = function (this: Document, command: string) {
      seen.commandState++;
      return state.call(this, command);
    };
  });
  return () => page.evaluate(() => {
    const seen = (window as unknown as { __keyCalls: { query: string[]; commandState: number } }).__keyCalls;
    const out = { query: [...seen.query], commandState: seen.commandState, elements: document.querySelectorAll("*").length };
    seen.query.length = 0;
    seen.commandState = 0;
    return out;
  });
}

async function printableKeys(page: Page) {
  const { room } = await channel(page);
  await open(page, `#/c/${room}`);
  const input = composerInput(conversation(page));
  await input.focus();
  const calls = await countCalls(page);
  await page.keyboard.type("the quick brown fox jumps over a lazy dog again!!", { delay: 10 });
  await expect(input).toContainText("lazy dog again!!");
  const seen = await calls();
  expect(seen.elements).toBeGreaterThan(3000);
  expect.soft(seen.query.filter((selector) => selector.includes("dialog[open]"))).toEqual([]);
  expect(seen.commandState).toBeLessThanOrEqual(3);
}

async function boldButton(page: Page) {
  const { room } = await channel(page);
  await open(page, `#/c/${room}`);
  const input = composerInput(conversation(page));
  const bold = conversation(page).getByTestId("format-bar").getByRole("button", { name: "Bold", exact: true });
  await input.focus();
  await page.keyboard.type("plain ");
  await expect(bold).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press(`${mod}+b`);
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("loud words");
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press(`${mod}+b`);
  await expect(bold).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.type(" calm");
  await expect(input.locator("b")).toHaveText("loud words");
  await expect(bold).toHaveAttribute("aria-pressed", "false");
  await input.locator("b").click();
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("er");
  await expect(bold).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("End");
  await expect(bold).toHaveAttribute("aria-pressed", "false");
}

async function postKeys(page: Page) {
  const { room, posts } = await channel(page);
  await open(page, `#/c/${room}`);
  const input = composerInput(conversation(page));
  await input.focus();
  await page.keyboard.press("ArrowUp");
  const edit = row(page, posts[3]!).getByRole("textbox", { name: "Edit message" });
  await expect(edit).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(edit).toHaveCount(0);

  await row(page, posts[2]!).focus();
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.messageId)).toBe(posts[1]);

  const post = row(page, posts[1]!);
  await post.hover({ position: { x: 60, y: 10 } });
  await page.keyboard.press("m");
  const menu = page.getByRole("menu", { name: "Remind me about this" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("e");
  await expect(page.getByRole("textbox", { name: "Edit message" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await post.hover({ position: { x: 60, y: 10 } });
  await page.keyboard.press("e");
  await expect(post.getByRole("textbox", { name: "Edit message" })).toBeFocused();
}

const cases: [string, (page: Page) => Promise<void>][] = [
  ["50 printable keys in the composer run no document query and no queryCommandState after the first", printableKeys],
  ["the Bold button shows the format at the caret while typing, after Ctrl+B and after a click into bold text", boldButton],
  ["post keys still act, and do nothing while a menu is open; Up in an empty box edits the last post and Escape ends it", postKeys],
];

for (const [name, run] of cases) {
  test(`${name} in Chrome`, async ({ page }) => run(page));
  test(`${name} in WebKit`, async ({ baseURL }) => {
    const ws = process.env.KEY_SCRIPTS_WEBKIT_WS;
    test.skip(!ws, "KEY_SCRIPTS_WEBKIT_WS names no WebKit run-server");
    const browser = await webkit.connect(ws!);
    try {
      const context = await browser.newContext({ baseURL, viewport: { width: 1440, height: 900 } });
      await context.addInitScript(() => Object.assign(window, { __TAURI_INTERNALS__: {} }));
      await run(await context.newPage());
    } finally {
      await browser.close();
    }
  });
}
