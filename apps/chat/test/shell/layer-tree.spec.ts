import { expect, test, type Page } from "@playwright/test";
import { open } from "../channel/helpers";

/**
 * Under a shot of his Mac's memory panel the owner asked "why so fucking fat" (#sw-factory-build p267, 11-30). One cause was pixels: each
 * compositing layer holds 4 bytes a device pixel, so one layer of his whole window, 1512 x 945 at 2 device pixels a px, is 21.8 MB. The
 * working dots of a sidebar row hop with a transform, so each has a layer, and a browser gives what it paints after a moving layer a
 * layer too. Until 11-30 that was the row's hover button and the parts after it: one more layer of 1278 x 935 (18.2 MB) on a sidebar that
 * does not scroll, as the fixture's, and ten layers of 2.6 MB together on his. The spec reads the layer tree of an idle room at his
 * window's size, and the animations with no end, which keep a layer each and make the browser draw frames for as long as they show.
 *
 * To see every layer of his real rooms in Chromium and in WebKit, the Mac app's engine, run the sweep walk
 * apps/chat/scripts/sweep/walks/layer-tree.mjs.
 */
const WIDTH = 1512;
const HEIGHT = 945;
const SCALE = 2;
test.use({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: SCALE });

const MB = 1024 * 1024;
/**
 * What the idle room holds since the fix: the window's own layer (21.8 MB) and one of 165 x 20 over a sidebar label, 21.9 MB. Before it
 * held four layers and 40.7 MB. The room has three posts, so its timeline does not scroll and has no layer; a room that scrolls adds one
 * of the timeline's size. A dot of a working agent and the text caret are under 32 x 32 and count as no layer here.
 */
const MOST_LAYERS = 3;
const MOST_BYTES = 23 * MB;
const SMALL = 32 * 32;

type Layer = { element: string; size: string; width: number; area: number; bytes: number; reasons: string };

/** Runs in the page with `this` the layer's node: its name and the part it is in. */
function describeNode(this: Node): string {
  const el = this instanceof Element ? this : (this.parentElement ?? document.documentElement);
  const names = (typeof el.className === "string" ? el.className : "").split(/\s+/).filter((name) => name && !/^(svelte|s)-/.test(name)).slice(0, 3);
  const under = el.closest("[data-testid]")?.getAttribute("data-testid");
  return `${el.tagName.toLowerCase()}${names.length ? `.${names.join(".")}` : ""}${under ? ` in ${under}` : ""}`;
}

/**
 * The layers that draw, each with the bytes of pixels it holds inside one window. A layer longer than the window, such as a scroller's, is
 * drawn in tiles around the view, so the window is the most it counts for.
 */
async function drawnLayers(page: Page): Promise<Layer[]> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("DOM.enable");
    let tree: { layerId: string; backendNodeId?: number; width: number; height: number; drawsContent: boolean }[] = [];
    cdp.on("LayerTree.layerTreeDidChange", (event) => {
      if (event.layers) tree = event.layers;
    });
    await cdp.send("LayerTree.enable");
    // The tree comes with the next frame, and a page that draws no frame sends none, so a change of one attribute of the root makes one.
    await expect
      .poll(async () => {
        if (!tree.length) await page.evaluate(() => document.documentElement.toggleAttribute("data-layer-read"));
        return tree.length;
      })
      .toBeGreaterThan(0);
    const layers: Layer[] = [];
    for (const layer of tree) {
      if (!layer.drawsContent || !layer.width || !layer.height) continue;
      const reasons = await cdp.send("LayerTree.compositingReasons", { layerId: layer.layerId }).then((answer) => answer.compositingReasonIds.join(" "), () => "");
      let element = "(no element)";
      if (layer.backendNodeId) {
        try {
          const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: layer.backendNodeId });
          const answer = await cdp.send("Runtime.callFunctionOn", { objectId: object.objectId!, functionDeclaration: describeNode.toString(), returnByValue: true });
          element = answer.result.value as string;
        } catch {
          // The node left between the tree and this read.
        }
      }
      layers.push({ element, size: `${Math.round(layer.width)}x${Math.round(layer.height)}`, width: layer.width, area: layer.width * layer.height, bytes: Math.min(layer.width, WIDTH) * Math.min(layer.height, HEIGHT) * 4 * SCALE ** 2, reasons });
    }
    return layers;
  } finally {
    await cdp.detach();
  }
}

/** The animations that run with no end, each with the part that says what works there, or "" when no part does. */
const endless = (page: Page) =>
  page.evaluate(() =>
    document.getAnimations().flatMap((animation) => {
      const effect = animation.effect as KeyframeEffect | null;
      if (animation.playState !== "running" || effect?.getComputedTiming().iterations !== Infinity) return [];
      const target = effect.target;
      const mark = target?.closest("[data-working], [data-status='working'], [data-status='sleeping'], [data-testid='work-pill'], [role='status']");
      return [{ name: (animation as CSSAnimation).animationName ?? "script", on: target ? `${target.tagName.toLowerCase()}.${String(target.className)}` : "", inMain: !!target?.closest("[data-testid='main-panel']"), working: !!mark }];
    }),
  );

test("an idle room holds one layer of the window's size and no second one, and only a working agent's dots move", async ({ page, request }) => {
  const word = Math.random().toString(36).slice(2, 8);
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `layers-${word}`, members: [], test: true } })).json()) as { id: string };
  for (const n of [1, 2, 3]) expect((await request.post(`/api/c/${room.id}/send`, { data: { text: `post ${n} of ${word}`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
  await open(page, `#/c/${room.id}`);
  await expect(page.locator("section.conversation [data-message-id]")).toHaveCount(3);
  // The fixture's AI harness VP works, so its rows show the hopping dots that the hover button lay over.
  await expect(page.locator("[data-sidebar-row][data-working]").first()).toBeVisible();

  await expect(async () => {
    const held = (await drawnLayers(page)).filter((layer) => layer.area > SMALL).sort((a, b) => b.bytes - a.bytes);
    const list = held.map((layer) => `${layer.element} ${layer.size} ${(layer.bytes / MB).toFixed(1)} MB (${layer.reasons})`).join("\n");
    expect(held.length, `layers over 32 x 32:\n${list}`).toBeLessThanOrEqual(MOST_LAYERS);
    expect(held.reduce((sum, layer) => sum + layer.bytes, 0), `bytes of pixels in the window's layers:\n${list}`).toBeLessThanOrEqual(MOST_BYTES);
  }).toPass({ timeout: 15_000 });

  // Nothing works in this room, so nothing in its panel moves without end, and in the sidebar only the dots of a row that says an agent works.
  const moving = await endless(page);
  expect(moving.filter((one) => one.inMain)).toEqual([]);
  expect(moving.filter((one) => !one.working)).toEqual([]);
});

/**
 * Each post's hover bar mounts on the row's first hover and stays, faded out, after the pointer leaves. On his aged #sw-factory-build page
 * in Chromium each of them was a layer of 299 x 53 while unseen, because the bar's glass fill blurred what lay under it (backdrop-filter),
 * and WebKit showed them too (p495, ~/work/p495-typing-scroll-lag/before.md). The bar is now an opaque card with a border, as Slack's.
 */
test("a post's hover bar, once shown and faded out again, holds no layer and no blur, and shows on the next hover", async ({ page, request }) => {
  const word = Math.random().toString(36).slice(2, 8);
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `bars-${word}`, members: [], test: true } })).json()) as { id: string };
  for (const n of [1, 2, 3, 4, 5, 6]) expect((await request.post(`/api/c/${room.id}/send`, { data: { text: `post ${n} of ${word}`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
  await open(page, `#/c/${room.id}`);
  const rows = page.locator("section.conversation [data-message-id]");
  await expect(rows).toHaveCount(6);
  for (const n of [0, 1, 2, 3, 4, 5]) {
    await rows.nth(n).hover();
    await expect(rows.nth(n).locator("[data-action-bar]")).toHaveCSS("opacity", "1");
  }
  await page.getByTestId("composer-input").first().hover();
  await expect(rows.locator("[data-action-bar]")).toHaveCount(6);

  const blurred = await rows.evaluateAll((list) => list.flatMap((row) => [row, ...row.querySelectorAll("*")]).filter((el) => !["", "none"].includes(getComputedStyle(el).backdropFilter)).length);
  expect(blurred, "parts of a post with backdrop-filter").toBe(0);
  await expect(async () => {
    const bars = (await drawnLayers(page)).filter((layer) => layer.element.startsWith("div.bar"));
    expect(bars.map((layer) => `${layer.element} ${layer.size} (${layer.reasons})`), "layers of hover bars nobody sees").toEqual([]);
  }).toPass({ timeout: 15_000 });

  await rows.nth(3).hover();
  const bar = rows.nth(3).locator("[data-action-bar]");
  await expect(bar).toHaveCSS("opacity", "1");
  await expect(bar.getByRole("button", { name: "Reply in thread" })).toBeVisible();
});

test("a toast that stays holds a layer of its own size, not one across the window", async ({ page }) => {
  // Another web build's name in the hello reads as a new release, whose toast stays until the page reloads (test/shell/toaster.spec.ts).
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const event = typeof message === "string" ? (JSON.parse(message) as { type?: string; me?: { web?: string } }) : null;
      if (event?.type === "hello" && event.me) ws.send(JSON.stringify({ ...event, me: { ...event.me, web: "/assets/index-next.js" } }));
      else ws.send(message);
    });
  });
  await page.goto("/#/settings/keyboard");
  const toast = page.getByRole("region", { name: "Notifications" }).locator(".toast").filter({ hasText: "A new version of the chat is out" });
  await expect(toast).toBeVisible();
  const width = (await toast.boundingBox())!.width;
  await expect(async () => {
    const toaster = (await drawnLayers(page)).filter((layer) => layer.element.startsWith("div.toaster"));
    expect(toaster.map((layer) => layer.size)).toHaveLength(1);
    // The toast's shadow reaches past its box.
    expect(toaster[0]!.width).toBeLessThanOrEqual(width + 96);
  }).toPass({ timeout: 15_000 });
});
