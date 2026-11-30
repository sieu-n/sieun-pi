import { writeFileSync } from "node:fs";
import { expect, test, type CDPSession, type Page } from "@playwright/test";
import sharp from "sharp";
import { conversation, open, row, tag } from "./helpers";

/**
 * A view he opened and left takes its DOM with it. Under a shot of his Mac's memory panel the owner asked "why so fucking fat"
 * (#sw-factory-build p267, 11-30): a replay of his day in Chromium left 264,933 DOM nodes and 7,307 listeners behind a page that drew
 * 2,488 elements, 630 to 870 nodes more with every open. Chromium kept each `<img>` that was built with no `src` (a post's screenshot and
 * its attached image, which waited for held-images.ts) or with a `srcset` (a forward's image): Svelte builds a row inside a tree it cloned
 * from a template, such an image came to it from the page's document, and Chromium's list of images to tell about a new window size kept
 * it from then on, with the timeline or thread pane it sat in after its close (~/work/p466-mac-memory/fix-detached-dom/report.md).
 *
 * Each case opens one kind of view 3 times, counts Chromium's DOM nodes and listeners after a forced collection, opens it 12 more times
 * and counts again. Before the fix each open of the reply thread here kept its pane, 1,196 nodes and 24 listeners: 7,736 nodes after 3
 * opens and 22,082 after 15. The side panel is where it showed, because SidePanelHost's `<aside>` is one element cloned from a template
 * that takes a pane built in the page's document; a room's rows alone did not leak, and the other cases keep it that way.
 */
const WARM = 3;
const ROUNDS = 12;
/** The most the counts may grow over the 12 opens: on the fixed build they move by under 3% either way, which is the collector's timing. */
const GROWTH = 1.25;

async function counts(cdp: CDPSession, page: Page): Promise<{ nodes: number; listeners: number }> {
  let last = { nodes: 0, listeners: 0 };
  // A collection frees the wrappers, and the nodes they held go with the next one, so it runs until the count stands still.
  for (let round = 0; round < 8; round++) {
    await cdp.send("HeapProfiler.collectGarbage");
    await page.waitForTimeout(150);
    const dom = await cdp.send("Memory.getDOMCounters");
    const now = { nodes: dom.nodes, listeners: dom.jsEventListeners };
    if (round > 1 && now.nodes === last.nodes && now.listeners === last.listeners) break;
    last = now;
  }
  return last;
}

const go = (page: Page, hash: string) => page.evaluate((to) => void (location.hash = to), hash);

/** Opens the views of `visit` WARM times, then `rounds` times more, and fails when the nodes or listeners grew by more than GROWTH. */
async function leaves(page: Page, kind: string, visit: () => Promise<void>, rounds = ROUNDS): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  for (let i = 0; i < WARM; i++) await visit();
  const first = await counts(cdp, page);
  for (let i = 0; i < rounds; i++) await visit();
  const after = await counts(cdp, page);
  const per = (key: "nodes" | "listeners") => Math.round(((after[key] - first[key]) / rounds) * 10) / 10;
  const line = `${kind}: ${first.nodes} DOM nodes and ${first.listeners} listeners after ${WARM} opens, ${after.nodes} and ${after.listeners} after ${WARM + rounds} (${per("nodes")} nodes and ${per("listeners")} listeners an open)`;
  console.log(line);
  expect(after.nodes, line).toBeLessThanOrEqual(first.nodes * GROWTH);
  expect(after.listeners, line).toBeLessThanOrEqual(first.listeners * GROWTH);
  await cdp.detach();
}

test.describe("a view he left leaves no DOM behind", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(180_000);
  let room = "";
  let other = "";
  let root = "";

  test.beforeAll(async ({ request }, info) => {
    const bytes = await sharp({ create: { width: 800, height: 500, channels: 3, background: "#6a7f95" } }).png().toBuffer();
    const shot = info.outputPath("shot.png");
    writeFileSync(shot, bytes);
    const upload = async () => (await (await request.post("/api/uploads?name=upload.png", { data: bytes, headers: { "content-type": "image/png" } })).json()) as unknown;
    const make = async (name: string) => ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `${name}-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
    const send = async (data: Record<string, unknown>) => ((await (await request.post(`/api/c/${room}/send`, { data: { requestId: `leak-${tag()}`, ...data } })).json()) as { item: { id: string } }).item.id;
    room = await make("leak");
    other = await make("leak-other");
    // A post with a screenshot in its text and an attached upload, a reply thread with both, and a forward of the post: every image a row builds.
    root = await send({ text: `post ![panel](${shot})`, images: [await upload()] });
    for (let i = 0; i < 3; i++) await send({ text: `reply ${i} ![panel](${shot})`, images: [await upload()], threadRoot: root });
    await send({ text: "", forward: { room, post: root }, threadRoot: root });
    await send({ text: "", forward: { room, post: root } });
  });

  test.afterAll(async ({ request }) => {
    for (const id of [room, other]) if (id) await request.patch(`/api/rooms/${id}`, { data: { archived: true } });
  });

  /** The room with its images drawn, so every later open builds them from the kept page as his opens do. */
  async function start(page: Page): Promise<void> {
    await open(page, `#/c/${room}`);
    const post = row(page, root);
    await expect.poll(() => post.locator("img.md-image").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(1);
    await expect.poll(() => post.locator(".image img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(1);
    await expect.poll(() => conversation(page).locator("[data-forward] .images img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(1);
  }

  test("a room with a screenshot, an attached image and a forward, opened and left", async ({ page }) => {
    await start(page);
    await leaves(page, "room", async () => {
      await go(page, `#/c/${other}`);
      await expect(conversation(page).locator("[data-forward]")).toHaveCount(0);
      await go(page, `#/c/${room}`);
      await expect(conversation(page).locator("[data-forward] .images img")).toHaveAttribute("src", /^\/api\/uploads\//);
    });
  });

  test("a reply thread with images, opened and closed", async ({ page }) => {
    await start(page);
    const pane = page.getByTestId("thread-pane");
    await leaves(page, "thread pane", async () => {
      await go(page, `#/c/${room}?thread=${root}`);
      await expect(pane.locator("img.md-image").last()).toHaveAttribute("src", /^\/api\/local-image\?/);
      await expect(pane.locator("[data-forward] .images img")).toHaveAttribute("src", /^\/api\/uploads\//);
      await go(page, `#/c/${room}`);
      await expect(pane).toHaveCount(0);
    });
  });

  test("Agents, an agent's page, Board, a board and Settings, opened in turn", async ({ page }) => {
    await start(page);
    const nav = page.getByRole("navigation", { name: "Pages" });
    await leaves(page, "Agents, agent, Board, board, Settings", async () => {
      for (const [hash, tab] of [["#/agents", "Agents"], ["#/agents/ag_vent", "Agents"], ["#/board", "Board"], ["#/board/ag_vent", "Board"]] as const) {
        await go(page, hash);
        await expect(nav.getByRole("tab", { name: tab })).toHaveAttribute("aria-selected", "true");
      }
      await go(page, "#/settings/usage");
      await expect(page.getByRole("navigation", { name: "Settings" })).toBeVisible();
      await go(page, `#/c/${room}`);
      await expect(conversation(page).locator("[data-forward]")).toHaveCount(1);
    }, 6);
  });
});

test("an image a post draws is built with a src and no srcset, which it gets in the document", async ({ page, request }, info) => {
  const bytes = await sharp({ create: { width: 800, height: 500, channels: 3, background: "#6a7f95" } }).png().toBuffer();
  const shot = info.outputPath("shot.png");
  writeFileSync(shot, bytes);
  const ref = await (await request.post("/api/uploads?name=upload.png", { data: bytes, headers: { "content-type": "image/png" } })).json();
  const room = ((await (await request.post("/api/rooms", { data: { kind: "channel", name: `leak-built-${tag()}`, members: [], test: true } })).json()) as { id: string }).id;
  const sent = await request.post(`/api/c/${room}/send`, { data: { text: `built ![panel](${shot})`, images: [ref], requestId: `leak-${tag()}` } });
  await request.post(`/api/c/${room}/send`, { data: { text: "", forward: { room, post: ((await sent.json()) as { item: { id: string } }).item.id }, requestId: `leak-${tag()}` } });
  // Every image that enters the document is read at that moment, before held-images.ts gives it its sources.
  await page.addInitScript(() => {
    const built: string[] = ((window as unknown as { __built: string[] }).__built = []);
    const read = (node: Node) => {
      const images = node instanceof HTMLImageElement ? [node] : node instanceof Element ? [...node.querySelectorAll("img")] : [];
      for (const img of images) built.push(`${img.className.split(" ")[0] || img.parentElement?.className.split(" ")[0]} src=${(img.getAttribute("src") ?? "none").slice(0, 14)} srcset=${img.hasAttribute("srcset")}`);
    };
    const watch = () => new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach(read))).observe(document.documentElement, { subtree: true, childList: true });
    if (document.documentElement) watch();
    else document.addEventListener("readystatechange", watch, { once: true });
  });
  await open(page, `#/c/${room}`);
  await expect(conversation(page).locator("[data-forward] .images img")).toHaveAttribute("src", /^\/api\/uploads\//);
  await expect(conversation(page).locator("img.md-image").first()).toHaveAttribute("srcset", /&w=480 1x, .*&w=960 2x$/);
  const built = await page.evaluate(() => (window as unknown as { __built: string[] }).__built);
  // The post's screenshot and attached image, and the forward's screenshot and image.
  expect(built.filter((line) => line.startsWith("md-image")).length, built.join("\n")).toBe(2);
  expect(built.length, built.join("\n")).toBeGreaterThanOrEqual(4);
  for (const line of built) {
    expect(line, "an image built with no src stays in Chromium's memory with its pane").not.toContain("src=none");
    expect(line, "an image built with a srcset stays in Chromium's memory with its pane").toContain("srcset=false");
  }
  await request.patch(`/api/rooms/${room}`, { data: { archived: true } });
});
