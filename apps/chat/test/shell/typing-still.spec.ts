import { expect, test, type Page } from "@playwright/test";

/**
 * His Chrome spent 30/44 ms p50/p90 of each composer key after our render on 12-03 (input-delay.ts `frameSplit`). In the box's Chrome at
 * 1512 x 945 and 2 device px a px, the sidebar's working dots, which hop without end, made Chromium draw a frame on every vsync, and 232 of
 * 240 thread composer keys then took 16 ms or more by Event Timing against 19 of 240 with the dots still (p566). So every endless animation holds
 * still while he types (web/src/lib/typing-still.ts) and moves again after.
 */
test.use({ viewport: { width: 1512, height: 945 }, deviceScaleFactor: 2 });

type TraceEvent = { name: string; ph: string };

async function traceWhile(page: Page, work: () => Promise<void>): Promise<TraceEvent[]> {
  const cdp = await page.context().newCDPSession(page);
  const events: TraceEvent[] = [];
  cdp.on("Tracing.dataCollected", ({ value }) => events.push(...(value as unknown as TraceEvent[])));
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.start", { categories: "disabled-by-default-devtools.timeline.frame,cc", transferMode: "ReportEvents" });
  await work();
  await cdp.send("Tracing.end");
  await done;
  await cdp.detach();
  return events;
}

const endless = (page: Page) =>
  page.evaluate(() => document.getAnimations().filter((one) => one.effect?.getTiming().iterations === Infinity && one.playState === "running").length);

test("the endless animations hold still while he types and move again after his last key", async ({ page, request }) => {
  const word = Math.random().toString(36).slice(2, 8);
  // The spec's own room, where a fixture agent works. The seeded working rows, #pi-cutover and the AI harness VP's DM, are shared: in the
  // daily run of 12-05 sidebar-sections.spec.ts had folded Channels, Direct messages and a section holding #pi-cutover on the fixture's one
  // sidebar layout, and a folded section hides a read row. The open room's row shows in a folded section too. A test room's row gets no
  // live working state, so this is a real channel, archived at the end as sidebar.spec.ts does with its own.
  const room = (await (await request.post("/api/rooms", { data: { kind: "channel", name: `still-${word}`, members: ["ag_crawler-vp"] } })).json()) as { id: string };
  try {
    // The fixture's member answers "slow" one word a second for about a minute, which keeps the row's dots hopping through the spec.
    for (const text of [`post 1 of ${word}`, `post 2 of ${word}`, `slow post 3 of ${word}`]) {
      expect((await request.post(`/api/c/${room.id}/send`, { data: { text, requestId: crypto.randomUUID() } })).ok()).toBe(true);
    }
    await page.goto(`/#/c/${room.id}`);
    await expect(page.getByTestId("timeline").first()).toBeVisible({ timeout: 15_000 });
    // Channels other spec files make sort above the row and can push it below the sidebar's fold, where its dots hold still.
    const row = page.locator(`[data-sidebar-row][href="#/c/${room.id}"]`);
    await expect(row).toHaveAttribute("data-working", "true");
    await row.evaluate((one) => one.scrollIntoView({ block: "center" }));
    await expect(row).toBeInViewport();
    await expect.poll(() => endless(page), { message: "endless animations running before a key" }).toBeGreaterThan(0);

    await page.getByTestId("composer-input").first().click();
    const keys = 20;
    let still = -1;
    const events = await traceWhile(page, async () => {
      await page.keyboard.type("x".repeat(keys), { delay: 100 });
      still = await endless(page);
    });
    expect(still, "endless animations running while he types").toBe(0);
    // 2 s of hopping dots draw about 120 frames. Still, each key draws one and the text caret a few more.
    const frames = events.filter((e) => e.name === "DrawFrame" && e.ph !== "e").length;
    expect(frames, `frames drawn over ${keys} keys in 2 s`).toBeLessThan(keys * 2);

    await expect.poll(() => endless(page), { message: "endless animations running again after his last key", timeout: 5_000 }).toBeGreaterThan(0);
  } finally {
    await request.patch(`/api/rooms/${room.id}`, { data: { archived: true } });
  }
});
