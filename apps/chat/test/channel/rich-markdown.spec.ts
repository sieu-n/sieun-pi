import { expect, test, type Locator, type Page } from "@playwright/test";
import { composerInput, conversation, CRAWLER, FRONTEND, open, tag, VENT_JOB } from "./helpers";

/** Crawler VP's seeded rich answer (server/host/fixture.ts `richReply`): the row whose bubble holds the Important callout. */
const rich = (page: Page) => conversation(page).locator("li[data-message-id]").filter({ has: page.locator(".callout-important") });

/**
 * Opens Crawler VP's DM and waits for the rich post's board chip. The board's read lands about 0.5 s after the post first draws, and the
 * post then draws again with p1 as a chip, since the board is part of its render, which replaces every element in it. On 12-02 a scroll
 * aimed at the first drawing's code block failed 1 run in 10 with "Element is not attached to the DOM".
 */
async function openRich(page: Page): Promise<void> {
  await open(page, `#/c/${CRAWLER}`);
  await expect(rich(page).locator('.id-chip[data-board-id="p1"]')).toHaveCount(1);
}

/**
 * Scrolls the room's feed with the wheel, as he does, until `target` shows in it. A row off screen skips its layout (content-visibility in
 * Timeline.svelte), so a scroll straight to an element inside it lands where the row's guessed height puts it: in a full run on 11-23 the
 * rich post's row then grew 752 px, the feed held the rows under it in place, and the diagram never came near the view.
 */
async function wheelTo(page: Page, target: Locator): Promise<void> {
  await conversation(page).getByTestId("timeline").hover();
  await expect.poll(async () => {
    const side = await target.evaluate((el) => {
      const feed = el.closest("[data-testid=timeline]")!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      return box.bottom < feed.top ? -1 : box.top > feed.bottom ? 1 : 0;
    });
    if (side) await page.mouse.wheel(0, side * 300);
    return side;
  }, { timeout: 15_000, intervals: [100, 250] }).toBe(0);
}

test.use({ permissions: ["clipboard-read", "clipboard-write"] });
// The first mermaid load on a cold dev server takes up to 20 s while four workers start at once.
test.describe.configure({ timeout: 60_000 });

test("the rich answer draws its mermaid flow as an SVG in the current theme, and redraws it in dark mode", async ({ page }) => {
  await openRich(page);
  const block = rich(page).locator(".diagram-block");
  await wheelTo(page, block);
  const svg = block.locator(".diagram-slot svg");
  await expect(svg).toBeVisible({ timeout: 15_000 });
  await expect(svg.getByText("Browser specs")).toBeVisible();
  expect(await svg.locator("style").first().textContent()).toContain("#f3f3f4");
  await page.evaluate(() => (document.documentElement.dataset.colorMode = "dark"));
  await expect.poll(async () => block.locator(".diagram-slot svg style").first().textContent(), { timeout: 15_000 }).toContain("#292929");
});

test("the diagram's Source shows the mermaid text, Copy copies it, and Expand opens it in the lightbox", async ({ page }) => {
  await openRich(page);
  const block = rich(page).locator(".diagram-block");
  await wheelTo(page, block);
  await expect(block.locator(".diagram-slot svg")).toBeVisible({ timeout: 15_000 });
  await block.getByRole("button", { name: "Source" }).click();
  await expect(block.locator("pre")).toContainText("flowchart TD");
  await expect(block.locator(".diagram-slot")).toBeHidden();
  await block.getByRole("button", { name: "Diagram" }).click();
  await expect(block.locator(".diagram-slot svg")).toBeVisible();
  await block.getByRole("button", { name: "Copy" }).click();
  await expect(block.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("specs -- pass --> ok");
  const inline = (await block.locator(".diagram-slot svg").boundingBox())!.height;
  await block.getByRole("button", { name: "Expand" }).click();
  const lightbox = page.getByRole("dialog", { name: "Diagram" });
  await expect(lightbox.locator(".svg-frame svg")).toBeVisible();
  expect((await lightbox.locator(".svg-frame svg").boundingBox())!.height).toBeGreaterThan(inline);
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
});

test("a diagram that does not parse falls back to its source with the parse error", async ({ page }) => {
  await open(page, `#/c/${FRONTEND}`);
  await composerInput(conversation(page)).click();
  await page.keyboard.type(`broken diagram ${tag()}`);
  await page.keyboard.press("Enter");
  const block = conversation(page).locator(".diagram-block.diagram-failed").last();
  await expect(block).toBeVisible({ timeout: 20_000 });
  await expect(block.locator(".diagram-error")).toContainText("did not parse");
  await expect(block.locator("pre")).toContainText("a --> [unclosed");
  await expect(block.getByRole("button", { name: "Source" })).toHaveCount(0);
  await expect(block.getByRole("button", { name: "Copy" })).toBeVisible();
});

test("callouts get their class and title, and a plain quote stays a quote", async ({ page }) => {
  await openRich(page);
  const important = rich(page).locator(".callout.callout-important");
  await expect(important.locator(".callout-title")).toHaveText("Important");
  await expect(important).toContainText("Say yes on the For you ask");
  await expect(important).not.toContainText("[!IMPORTANT]");
  await expect(rich(page).locator(".callout.callout-warning .callout-title")).toHaveText("Warning");
});

test("code blocks have a language label and a copy button, and a long one folds behind Show all", async ({ page }) => {
  await openRich(page);
  const ts = rich(page).locator(".code-block").filter({ has: page.locator(".code-lang", { hasText: /^ts$/ }) });
  await ts.scrollIntoViewIfNeeded();
  await ts.getByRole("button", { name: "Copy" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("export function foldSteps");
  const fold = rich(page).locator("details");
  await fold.locator("summary").click();
  const log = fold.locator(".code-block");
  await expect(log).toHaveClass(/folded/);
  const pre = log.locator("pre");
  const folded = (await pre.boundingBox())!.height;
  expect(folded).toBeLessThan(360);
  await log.getByRole("button", { name: "Show all 24 lines" }).click();
  await expect(log).not.toHaveClass(/folded/);
  expect((await pre.boundingBox())!.height).toBeGreaterThan(folded);
  await expect(log.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
});

test("tables pin their first column in a sideways scroll box with every row shown, and the task list is read-only checkboxes", async ({ page }) => {
  await openRich(page);
  const table = rich(page).locator(".table-wrap");
  await expect(table.locator("th").first()).toHaveText("Surface");
  expect(await table.locator("th").first().evaluate((th) => getComputedStyle(th).position)).toBe("sticky");
  expect(await table.evaluate((el) => [getComputedStyle(el).overflowX, getComputedStyle(el).overflowY, el.scrollHeight - el.clientHeight])).toEqual(["auto", "hidden", 0]);
  const boxes = rich(page).locator("li.task-item input[type=checkbox]");
  await expect(boxes).toHaveCount(3);
  await expect(boxes.nth(0)).toBeChecked();
  await expect(boxes.nth(2)).not.toBeChecked();
  await expect(boxes.nth(2)).toBeDisabled();
});

test("internal links render as pills and GitHub links as cards, and the pills navigate or copy", async ({ page }) => {
  await openRich(page);
  const row = rich(page);
  const file = row.locator(".artifact-link.path-pill");
  await expect(file).toHaveText("apps/chat/web/src/pages/board/BoardPanel.svelte:48");
  await expect(row.locator(".artifact-link.wiki-link")).toHaveText("the board panel page");
  await expect(row.locator(".artifact-link.wiki-link")).toHaveAttribute("href", /\/wiki\/sessions\/2026\/10\/28\/board-panel\.md$/);
  await expect(row.locator('[data-board-id="p1"]')).toBeVisible();
  const cards = row.locator(".gh-card");
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText("sieu-n/sieun-pi");
  await expect(cards.nth(0).locator(".gh-ref")).toHaveText("#42");
  await expect(cards.nth(0).locator(".gh-title")).toHaveText("Board panel redesign");
  await expect(cards.nth(1).locator(".gh-ref")).toHaveText("51e8862");
  await file.click();
  await expect(page.getByText("Path copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("apps/chat/web/src/pages/board/BoardPanel.svelte:48");
  await row.locator(".artifact-link.thread-link").click();
  const viewer = page.getByTestId("artifact-viewer");
  await expect(viewer).toHaveAttribute("data-view", "thread");
  await expect(viewer.getByTestId("thread-pane")).toHaveAttribute("data-thread", VENT_JOB);
  await page.getByRole("button", { name: "Go to conversation" }).click();
  await expect(page).toHaveURL(new RegExp(`#/c/${VENT_JOB.replace(":", "(:|%3A)")}$`));
  await expect(viewer).toHaveCount(0);
});

test("a wiki link opens the page in the side panel beside the chat, and its close button or Back returns to the chat", async ({ page }) => {
  await openRich(page);
  const before = page.url();
  const link = rich(page).locator(".artifact-link.wiki-link");
  await link.click();
  const panel = page.getByTestId("side-panel").filter({ has: page.getByTestId("artifact-viewer") });
  const frame = panel.locator("iframe.wiki-frame");
  await expect(frame).toHaveAttribute("src", "/wiki/sessions/2026/10/28/board-panel.md");
  await expect(page).toHaveURL(/[?&]view=wiki%3Asessions%2F2026%2F10%2F28%2Fboard-panel\.md/);
  await expect(panel.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("href", /\/sessions\/2026\/10\/28\/board-panel\.md$/);
  await expect(panel.getByRole("link", { name: "Open in new tab" })).toHaveAttribute("target", "_blank");
  await expect(composerInput(conversation(page))).toBeVisible();
  await panel.getByRole("button", { name: "Close page" }).click();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(before);
  await link.click();
  await expect(frame).toBeVisible();
  await page.goBack();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(before);
  await expect(composerInput(conversation(page))).toBeVisible();
});

/** A wiki page shaped like apps/wiki's, titled by its path, with a link to apps/index.html. */
const wikiPage = (path: string): string =>
  `<!doctype html><html><head><title>${path} · llm-wiki</title></head><body><article class="page"><div class="prose"><p><a id="walk-link" href="/wiki/apps/index.html">apps</a></p></div></article></body></html>`;

test("a wiki link inside the page is a new entry: the back arrow, Back, Forward and a reload follow it, and one close returns to the chat", async ({ page }) => {
  await page.route((url) => url.pathname.startsWith("/wiki/") && !url.pathname.startsWith("/wiki/api/") && !url.search, (route) =>
    route.fulfill({ contentType: "text/html", body: wikiPage(new URL(route.request().url()).pathname.slice(6)) }),
  );
  await openRich(page);
  const before = page.url();
  await rich(page).locator(".artifact-link.wiki-link").click();
  const panel = page.getByTestId("side-panel").filter({ has: page.getByTestId("artifact-viewer") });
  const frame = panel.locator("iframe.wiki-frame");
  await expect(frame).toBeVisible();
  const framePath = () => frame.contentFrame().locator("body").evaluate(() => location.pathname);
  await expect.poll(framePath).toBe("/wiki/sessions/2026/10/28/board-panel.md");
  await expect(panel.getByRole("button", { name: "Back" })).toHaveCount(0);
  await expect(panel.getByRole("heading", { name: "sessions/2026/10/28/board-panel.md" })).toBeVisible();
  const length = await page.evaluate(() => history.length);
  await frame.contentFrame().locator("#walk-link").click();
  await expect(panel.getByRole("heading", { name: "apps/index.html" })).toBeVisible();
  await expect(page).toHaveURL(/[?&]view=wiki%3Aapps%2Findex\.html/);
  await expect.poll(framePath).toBe("/wiki/apps/index.html");
  expect(await page.evaluate(() => history.length)).toBe(length + 1);
  await panel.getByRole("button", { name: "Back" }).click();
  await expect(page).toHaveURL(/[?&]view=wiki%3Asessions%2F2026%2F10%2F28%2Fboard-panel\.md/);
  await expect.poll(framePath).toBe("/wiki/sessions/2026/10/28/board-panel.md");
  await expect(panel.getByRole("button", { name: "Back" })).toHaveCount(0);
  await page.goForward();
  await expect.poll(framePath).toBe("/wiki/apps/index.html");
  await page.reload();
  await expect.poll(framePath).toBe("/wiki/apps/index.html");
  await expect(panel.getByRole("button", { name: "Back" })).toBeVisible();
  await panel.getByRole("button", { name: "Close page" }).click();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(before);
  // An entry the page in the frame pushes does not turn Esc into a step back inside the frame.
  await rich(page).locator(".artifact-link.wiki-link").click();
  await expect(frame).toBeVisible();
  await expect.poll(() => page.frames().length).toBeGreaterThan(1);
  await frame.contentFrame().locator("body").evaluate(() => history.pushState({}, "", `${location.pathname}?step`));
  await frame.contentFrame().locator("body").press("Escape");
  await expect(panel).toBeHidden();
  await expect(page).not.toHaveURL(/view=/);
});

test("opening a thread over the wiki page takes the side panel, and Back brings the page again", async ({ page }) => {
  await openRich(page);
  await rich(page).locator(".artifact-link.wiki-link").click();
  const panel = page.getByTestId("side-panel");
  await expect(panel.getByTestId("artifact-viewer")).toBeVisible();
  const url = page.url();
  await page.evaluate(() => (location.hash = `${location.hash}&thread=p1`));
  await expect(panel.getByTestId("artifact-viewer")).toHaveCount(0);
  await expect(page).not.toHaveURL(/view=/);
  await page.goBack();
  await expect(page).toHaveURL(url);
  await expect(panel.getByTestId("artifact-viewer")).toBeVisible();
});

test("the screenshot loads from the box through /api/local-image and opens in the lightbox", async ({ page }) => {
  await openRich(page);
  const img = rich(page).locator("img.md-image");
  await wheelTo(page, img);
  await expect(img).toHaveAttribute("src", /^\/api\/local-image\?path=/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth)).toBeGreaterThan(0);
  await img.click();
  await expect(page.getByRole("dialog", { name: "Board panel on staging" })).toBeVisible();
});

test("the screenshot waits for the room's read mark to answer, so its bytes never share his link with the open's own calls", async ({ page }) => {
  let answerRead!: () => void;
  const read = new Promise<void>((resolve) => (answerRead = resolve));
  await page.route("**/api/c/*/read", async (route) => {
    await read;
    await route.continue();
  });
  const sent = page.waitForRequest("**/api/c/*/read");
  await openRich(page);
  const img = rich(page).locator("img.md-image");
  await expect(img).toHaveAttribute("data-src", /^\/api\/local-image\?path=/);
  await sent;
  await page.waitForTimeout(500);
  expect(await img.getAttribute("src"), "until then it draws the 1 x 1 blank it is built with (markdown.ts BLANK_IMAGE)").toMatch(/^data:image\/gif;base64,/);
  answerRead();
  await expect(img).toHaveAttribute("src", /^\/api\/local-image\?path=/);
});

test.describe("on a short screen", () => {
  test.use({ viewport: { width: 1440, height: 600 } });

  test("a diagram far above the view stays undrawn until it scrolls near", async ({ page }) => {
    await openRich(page);
    const block = rich(page).locator(".diagram-block");
    await expect(block).toHaveCount(1);
    const far = await block.evaluate((el) => {
      let box: Element | null = el.parentElement;
      while (box && !/(auto|scroll)/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
      return !!box && el.getBoundingClientRect().bottom < box.getBoundingClientRect().top - 450;
    });
    test.skip(!far, "the diagram already sits near the view at this size");
    await expect(block.locator(".mermaid-view")).toHaveCount(0);
    await wheelTo(page, block);
    await expect(block.locator(".diagram-slot svg")).toBeVisible({ timeout: 15_000 });
  });
});
