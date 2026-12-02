import { expect, test, type CDPSession, type Page } from "@playwright/test";
import { open, tag } from "./helpers.ts";

/**
 * A scroll under a still pointer restyles only what scrolls (p495). Before 12-02 each row that slid under the pointer mounted its hover bar
 * and dropped its content-visibility for the hover, so a Chromium scroll of a long feed restyled about 170 elements a wheel step against 100 to 121 after.
 * A hovered row keeps its containment where the engine has overflow-clip-margin, which moves the clip out so the bar above the row shows whole.
 */

async function longChannel(page: Page, posts: number): Promise<string> {
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `row-style-${tag()}`, members: [] } })).json()) as { id: string }).id;
  for (let n = 0; n < posts; n++) {
    const text = n % 3 === 0 ? `post ${n}: the census for lane ${n} finished\n\n- the export matches\n- nothing is left to fix` : `post ${n}: the deploy for lane ${n} is green and the owner checked it this morning`;
    const sent = await page.request.post(`/api/c/${room}/send`, { data: { text, requestId: crypto.randomUUID() } });
    if (n % 4 === 0) {
      const id = ((await sent.json()) as { item: { id: string } }).item.id;
      await page.request.post(`/api/c/${room}/posts/${id}/reactions`, { data: { emoji: "👍" } });
    }
  }
  return room;
}

const field = (from: unknown, key: string): unknown => (typeof from === "object" && from !== null ? (from as Record<string, unknown>)[key] : undefined);

/** The elements each style recalculation touched while `run` ran, from a Chromium trace. */
async function restyled(cdp: CDPSession, run: () => Promise<void>): Promise<number[]> {
  const counts: number[] = [];
  const onData = ({ value }: { value: object[] }) => {
    for (const event of value) if (field(event, "name") === "UpdateLayoutTree" && field(event, "ph") === "X") counts.push(Number(field(field(event, "args"), "elementCount") ?? 0));
  };
  cdp.on("Tracing.dataCollected", onData);
  await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] } });
  await run();
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  return counts;
}

const STEPS = 30;
const feed = (page: Page) => page.locator('section.conversation [data-testid="timeline"]');
const bars = (page: Page) => feed(page).locator("[data-action-bar]").count();

test("a scroll under a still pointer mounts no hover bar and restyles few elements a wheel step", async ({ page }) => {
  test.setTimeout(120_000);
  await open(page, `#/c/${await longChannel(page, 90)}`);
  await expect.poll(() => feed(page).locator(".day-rows > li").count()).toBeGreaterThan(40);
  const box = (await feed(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(300);
  const before = await bars(page);
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number };
    w.__frames = 0;
    const tick = () => {
      w.__frames++;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const cdp = await page.context().newCDPSession(page);
  const counts = await restyled(cdp, async () => {
    for (let n = 0; n < STEPS; n++) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(30);
    }
    await page.waitForTimeout(200);
  });
  const frames = await page.evaluate(() => (window as unknown as { __frames: number }).__frames);
  const scrolled = await feed(page).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const perStep = counts.reduce((sum, count) => sum + count, 0) / STEPS;
  const mounted = (await bars(page)) - before;
  console.log(`restyled ${perStep.toFixed(0)} elements a wheel step over ${frames} frames, ${mounted} bars mounted`);
  expect(scrolled).toBeGreaterThan(1500);
  expect(mounted).toBe(0);
  expect(perStep).toBeLessThan(145);
});

test("a hovered row keeps its containment, shows its whole bar above it and moves no row", async ({ page }) => {
  await open(page, `#/c/${await longChannel(page, 40)}`);
  const rows = feed(page).locator(".day-rows > li");
  await expect.poll(() => rows.count()).toBeGreaterThan(30);
  const box = (await feed(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  for (let n = 0; n < 12; n++) await page.mouse.wheel(0, -300);
  await page.waitForTimeout(500);
  // A row above the newest 16, which always draw, in the middle of the view, so its bar goes above it.
  const index = await feed(page).evaluate((el) => {
    const middle = el.getBoundingClientRect().top + el.clientHeight / 2;
    return [...el.querySelectorAll(".day-rows > li")].findIndex((row) => !row.classList.contains("eager") && row.getBoundingClientRect().top > middle - 120);
  });
  expect(index).toBeGreaterThan(-1);
  const post = rows.nth(index);
  const tops = () => rows.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top * 10) / 10));
  const still = await tops();
  await post.hover();
  const bar = post.locator("[data-action-bar]");
  await expect(bar).toHaveCSS("opacity", "1");
  expect(await post.evaluate((el) => getComputedStyle(el).contentVisibility)).toBe("auto");
  const [barBox, rowBox] = [(await bar.boundingBox())!, (await post.boundingBox())!];
  expect(barBox.y).toBeLessThan(rowBox.y - 10);
  const hit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest("[data-action-bar]"), { x: barBox.x + barBox.width / 2, y: barBox.y + 3 });
  expect(hit).toBe(true);
  expect(await tops()).toEqual(still);
  await page.mouse.move(5, 5);
  await expect(bar).toHaveCSS("opacity", "0");
  expect(await tops()).toEqual(still);
});
