import { devices, expect, test, webkit, type Browser, type Locator, type Page } from "@playwright/test";
import { tag } from "./helpers";

/**
 * A file path in a sentence stays in the sentence on a phone (owner, 12-02, #1128-api-portal-v2-dev p298 on API portal's p291). His
 * phone drew each path pill as a block of its own line: the words before it ended early, the path took the whole width on two lines,
 * and the comma or period after it sat alone on the next line. The post below is p291's text. The checks read line boxes
 * (getClientRects), so they hold for any font the browser picks.
 */
const P291 = [
  'Yes, each app hard-codes its own list in code, and each works out "done" its own way.',
  "- The portal's 4 steps are a list in `apps/api-portal/src/lib/get-started/steps.ts`, and the words for each empty page are in `apps/api-portal/src/lib/onboarding/pages.ts`.",
  "- The portal saves no progress. Each step checks your keys, balance or call history whenever the page loads.",
  "- virev.ai's 28 steps and 7 groups are a list in `apps/search/src/lib/parts/model.ts`.",
  "- virev.ai saves progress in one `searchProductParts` row per member.",
].join("\n");

const PHONE = { hasTouch: true, isMobile: true };

type Pill = {
  path: string;
  lines: number;
  heights: number[];
  /** The words before the pill end on its first line, or that line had less room left than the folder icon and the path's first folder. */
  inSentence: boolean;
  /** The comma or period after the pill sits on its last line. */
  markAfter: boolean;
  /** The folder icon sits on the line of the path's first letter. */
  iconWithText: boolean;
};

/** Each path pill in the post, read from its line boxes. */
function pills(post: Locator): Promise<Pill[]> {
  return post.evaluate((li) => {
    const mid = (r: DOMRect) => (r.top + r.bottom) / 2;
    const on = (r: DOMRect | undefined, line: DOMRect | undefined) => !!r && !!line && mid(r) >= line.top && mid(r) <= line.bottom;
    const range = (start: [Node, number] | Node, end: [Node, number]) => {
      const r = document.createRange();
      if (Array.isArray(start)) r.setStart(...start);
      else r.setStartBefore(start);
      r.setEnd(...end);
      return r;
    };
    const rects = (r: Range) => [...r.getClientRects()].filter((rect) => rect.width > 0);
    return [...li.querySelectorAll<HTMLElement>(".msg-text a.path-pill")].map((pill) => {
      const lines = [...pill.getClientRects()];
      const block = pill.parentElement!;
      const right = block.getBoundingClientRect().right - parseFloat(getComputedStyle(block).paddingRight);
      const before = pill.previousSibling;
      const after = pill.nextSibling;
      const words = before?.nodeType === Node.TEXT_NODE ? rects(range([before, 0], [before, before.textContent!.trimEnd().length])).at(-1) : undefined;
      const mark = after?.nodeType === Node.TEXT_NODE ? rects(range([after, 0], [after, 1]))[0] : undefined;
      const first = document.createTreeWalker(pill.querySelector(".link-text")!, NodeFilter.SHOW_TEXT).nextNode()!;
      const head = range(pill, [first, first.textContent!.indexOf("/") + 1]).getBoundingClientRect().width;
      const icon = pill.querySelector("svg")!.getBoundingClientRect();
      return {
        path: pill.dataset.target!.slice("file:".length),
        lines: lines.length,
        heights: lines.map((r) => Math.round(r.height)),
        inSentence: on(words, lines[0]) || (!!words && right - words.right < head),
        markAfter: on(mark, lines.at(-1)),
        iconWithText: on(icon, rects(range([first, 0], [first, 1]))[0]),
      };
    });
  });
}

async function postP291(page: Page): Promise<{ room: string; post: string }> {
  const member = (await (await page.request.post("/api/agents", { data: { name: `pill member ${tag()}`, test: true } })).json()) as { id: string };
  const room = (await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `pill-${tag()}`, members: [member.id], test: true } })).json()) as { id: string };
  const sent = (await (await page.request.post(`/api/c/${room.id}/send`, { data: { text: P291, requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
  return { room: room.id, post: sent.item.id };
}

/** The post's path pills in the channel timeline, then in the thread pane that opens on the post. */
async function measure(page: Page, at: { room: string; post: string }): Promise<[string, Pill[]][]> {
  const read = async (hash: string, scope: Locator): Promise<Pill[]> => {
    await page.goto(hash);
    const post = scope.locator(`[data-message-id="${at.post}"]`);
    await expect(post.locator("a.path-pill")).toHaveCount(3, { timeout: 20_000 });
    return pills(post);
  };
  return [
    ["timeline", await read(`/#/c/${at.room}`, page.locator("section.conversation"))],
    ["thread pane", await read(`/#/c/${at.room}?thread=${at.post}`, page.getByTestId("thread-pane"))],
  ];
}

async function expectFlowing(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 860 });
  for (const [where, found] of await measure(page, await postP291(page))) {
    for (const pill of found) {
      expect.soft(pill.inSentence, `${width} px, ${where}: ${pill.path} starts on the line of the words before it`).toBe(true);
      expect.soft(pill.markAfter, `${width} px, ${where}: the mark after ${pill.path} sits on the path's last line`).toBe(true);
      expect.soft(pill.iconWithText, `${width} px, ${where}: the icon of ${pill.path} sits beside its first letter`).toBe(true);
    }
  }
}

test.describe("on a phone", () => {
  test.use(PHONE);
  for (const width of [360, 393, 430]) {
    test(`at ${width} px a path pill wraps inside its sentence, and the comma or period after it stays on its last line`, async ({ page }) => {
      await expectFlowing(page, width);
    });
  }
});

test("at 1280 px each path pill keeps its 20 px line and sits in its sentence, in the timeline and in the thread pane", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  for (const [where, found] of await measure(page, await postP291(page))) {
    for (const pill of found) {
      expect.soft(pill.inSentence && pill.markAfter && pill.iconWithText, `${where}: ${pill.path} sits in its sentence`).toBe(true);
      for (const height of pill.heights) expect.soft(height, `${where}: each line of ${pill.path} is 20 px tall`).toBe(20);
    }
  }
});

/**
 * The box lacks WebKit's system libraries, so this test needs a Playwright server from the image of the same version, on the host network:
 * docker run --rm --network host mcr.microsoft.com/playwright:v1.64.1-noble npx -y playwright@1.64.1 run-server --port 39493 --host 127.0.0.1
 * with PW_WEBKIT_WS=ws://127.0.0.1:39493/ set for the run.
 */
test("in WebKit on an iPhone at 393 px the path pills flow in their sentences too", async ({}, info) => {
  test.skip(!process.env.PW_WEBKIT_WS, "set PW_WEBKIT_WS to a WebKit Playwright server");
  const browser: Browser = await webkit.connect(process.env.PW_WEBKIT_WS!);
  try {
    const context = await browser.newContext({ ...devices["iPhone 13"], ...PHONE, baseURL: info.project.use.baseURL });
    await expectFlowing(await context.newPage(), 393);
  } finally {
    await browser.close();
  }
});
