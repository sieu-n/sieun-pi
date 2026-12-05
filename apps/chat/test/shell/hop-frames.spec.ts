import { expect, test, type Page } from "@playwright/test";
import { open } from "../channel/helpers";

/**
 * The working dots of a sidebar row hop without end (SidebarRow.svelte `hop`, a transform and an opacity), and a working row shows nearly
 * all day. The owner asked "why is typing/scrolling often laggy" (#sw-factory-build p292, 12-01). In the rig's WebKit the window was drawn
 * 72 to 79 times a second while a row worked, and none with the animation off. Each of those frames must stay a composite of layers that
 * are already drawn: a frame that repaints or re-rasters the page costs his Mac's CPU, and a composite costs its GPU little.
 * The spec reads a 2 s Chromium trace of an idle room with a working row in view, and again with it scrolled out of view.
 * ~/work/p495-typing-scroll-lag/p495-fix-hop has the WebKit numbers, which only the sweep rig can take (walks/typing-scroll.mjs -frameshop).
 */
test.use({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2 });

type TraceEvent = { name: string; ph: string };

async function traceIdle(page: Page, ms: number): Promise<TraceEvent[]> {
  const cdp = await page.context().newCDPSession(page);
  const events: TraceEvent[] = [];
  cdp.on("Tracing.dataCollected", ({ value }) => events.push(...(value as unknown as TraceEvent[])));
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.start", { categories: "devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,cc", transferMode: "ReportEvents" });
  await page.waitForTimeout(ms);
  await cdp.send("Tracing.end");
  await done;
  await cdp.detach();
  return events;
}

const count = (events: TraceEvent[], name: string) => events.filter((e) => e.name === name && e.ph !== "e").length;

test("a working row's hopping dots move by compositing alone, and hold still while out of view", async ({ page, request }) => {
  const word = Math.random().toString(36).slice(2, 8);
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `hop-${word}`, members: [], test: true } })).json()) as { id: string };
  for (const n of [1, 2, 3]) expect((await request.post(`/api/c/${room.id}/send`, { data: { text: `post ${n} of ${word}`, requestId: crypto.randomUUID() } })).ok()).toBe(true);
  await open(page, `#/c/${room.id}`);
  await expect(page.locator("section.conversation [data-message-id]")).toHaveCount(3);
  // The fixture's AI harness VP works, so its rows show the hopping dots. Other spec files on the one fixture server make channels that sort
  // above #pi-cutover, the first working row, and in the full run of 12-05 they had pushed it below the sidebar's fold. So the test scrolls
  // the sidebar to put the row in its middle, where a few more such channels during the test leave it in view and a shorter window clips it.
  const row = page.locator("[data-sidebar-row][data-working]").first();
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(row).toBeInViewport();
  const hops = () => page.evaluate(() => document.getAnimations().filter((one) => /(^|-)hop$/.test((one as CSSAnimation).animationName ?? "") && one.playState === "running").length);
  expect(await hops(), "running hop animations").toBeGreaterThan(0);
  // Nothing else moves: no caret blinks and no hover shows.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(1200, 120);
  // On a loaded box the page's first tiles may still raster a second after it drew; a hop that rasters never settles, so this still fails.
  for (const end = Date.now() + 10_000; Date.now() < end && count(await traceIdle(page, 500), "RasterTask") > 0;);

  const inView = await traceIdle(page, 2000);
  // Chromium syncs the animation's style on the main thread a few times a second and runs a paint that reuses what it recorded, so a Paint
  // event alone is no repaint. A tile rastered again is.
  const frames = count(inView, "DrawFrame");
  expect(frames, "frames the hop drew in 2 s").toBeGreaterThan(10);
  // Other workers' rooms and statuses reach this page's sidebar on the shared fixture and raster a few tiles (9 in a full test/shell run
  // on 12-02). A hop that rasters does so on every frame.
  expect(count(inView, "RasterTask"), "tiles rastered again in 2 s of hopping").toBeLessThan(frames / 4);

  // A window too short for the row: the sidebar clips it, and the browser draws nothing for dots nobody sees.
  await page.setViewportSize({ width: 1512, height: Math.max(200, Math.floor((await row.boundingBox())!.y) - 40) });
  await expect(row).not.toBeInViewport();
  // Chromium draws no frame for a clipped animation, and WebKit, the Mac app's engine, draws the whole window for it: 72 frames a second
  // in the rig with his working rows below the sidebar's fold. So the dots out of view hold still.
  await expect.poll(hops, { message: "hop animations running out of view" }).toBe(0);
  await page.waitForTimeout(500);
  const outOfView = await traceIdle(page, 2000);
  expect(count(outOfView, "DrawFrame"), "frames drawn in 2 s with the working row out of view").toBeLessThanOrEqual(2);

  await page.setViewportSize({ width: 1512, height: 945 });
  // Channels other workers made meanwhile may have moved the row down again.
  await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(row).toBeInViewport();
  await expect.poll(hops, { message: "hop animations running back in view" }).toBeGreaterThan(0);
});
