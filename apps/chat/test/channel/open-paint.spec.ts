import { expect, type Page, type Route, test } from "@playwright/test";
import { open, tag } from "./helpers";

/**
 * His opens of a room or a thread panel (web input-delay.ts `watchOpens`): each open counts from the click on a link to the room until the
 * frame after its list stops showing Loading, and the page posts it in that minute's `opens` to POST /api/timings, which the speed duty's
 * "thread open p90" light reads (p505). The spec clicks links to 3 channels and to one thread, and holds the third channel's reads 400 ms, so
 * that open shows Loading first and reads `server`, then opens the first channel again, which draws from the page's kept copy. The minute is 4 s here (`__inputDelayMinuteMs`).
 * The page load of the first address is an open of its own, marked `load` with the bytes of the page's files it fetched (p486).
 */
const MINUTE_MS = 4000;
const HOLD_MS = 400;

type Open = { ms: number; room: string; drew: string; hid?: number; load?: true; files?: number };
type Minute = { id: string; opens?: Open[] };

async function channel(page: Page, name: string): Promise<{ room: string; post: string }> {
  const room = ((await (await page.request.post("/api/rooms", { data: { kind: "channel", name: `${name}-${tag()}`, members: [] } })).json()) as { id: string }).id;
  const sent = await page.request.post(`/api/c/${room}/send`, { data: { text: `post in ${name}`, requestId: crypto.randomUUID() } });
  expect(sent.ok()).toBe(true);
  return { room, post: ((await sent.json()) as { item: { id: string } }).item.id };
}

/** Clicks a link to `hash`, as a sidebar row or a thread pill is one. */
async function clickTo(page: Page, hash: string): Promise<void> {
  await page.evaluate((hash) => {
    const link = document.createElement("a");
    link.href = hash;
    link.textContent = "open";
    link.dataset.specLink = "";
    link.style.cssText = "position:fixed;left:4px;bottom:4px;z-index:99999;background:white";
    document.querySelector("[data-spec-link]")?.remove();
    document.body.append(link);
  }, hash);
  await page.locator("[data-spec-link]").click();
}

test("three room opens and a thread open reach the request log with their click-to-paint ms, and a held read shows as server", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript((minute) => Object.assign(window, { __inputDelayMinuteMs: minute }), MINUTE_MS);
  const minutes: Minute[] = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/api/timings")) return;
    const body = request.postDataJSON() as { input?: Minute[] } | null;
    minutes.push(...(body?.input ?? []));
  });
  const [first, second, third] = [await channel(page, "open-a"), await channel(page, "open-b"), await channel(page, "open-c")];
  const held: Route[] = [];
  await page.route(new RegExp(`/api/c/${third!.room}(/items)?(\\?.*)?$`), (route) => (route.request().method() === "GET" ? void held.push(route) : route.fallback()));

  await open(page, "#/c/ch_general");
  await clickTo(page, `#/c/${first!.room}`);
  await expect(page.locator(`[data-conversation="${first!.room}"] [data-message-id="${first!.post}"]`)).toBeVisible();
  await clickTo(page, `#/c/${second!.room}`);
  await expect(page.locator(`[data-conversation="${second!.room}"] [data-message-id="${second!.post}"]`)).toBeVisible();
  await clickTo(page, `#/c/${second!.room}?thread=${second!.post}`);
  await expect(page.locator(`[data-testid=thread-pane][data-thread="${second!.post}"] [data-message-id="${second!.post}"]`)).toBeVisible();
  await clickTo(page, `#/c/${third!.room}`);
  await expect.poll(() => held.length).toBeGreaterThan(0);
  await page.waitForTimeout(HOLD_MS);
  await page.unroute(new RegExp(`/api/c/${third!.room}(/items)?(\\?.*)?$`));
  for (const route of held.splice(0)) await route.fallback();
  await expect(page.locator(`[data-conversation="${third!.room}"] [data-message-id="${third!.post}"]`)).toBeVisible();
  await clickTo(page, `#/c/${first!.room}`);
  await expect(page.locator(`[data-conversation="${first!.room}"] [data-message-id="${first!.post}"]`)).toBeVisible();

  await expect.poll(() => minutes.flatMap((minute) => minute.opens ?? []).filter((one) => !one.load).length, { timeout: MINUTE_MS + 15_000 }).toBe(5);
  const all = minutes.flatMap((minute) => minute.opens ?? []);
  console.log(`opens: ${JSON.stringify(all)}`);
  const loads = all.filter((one) => one.load);
  expect(loads, "the page load of #/c/ch_general is one open").toHaveLength(1);
  expect(loads[0]).toMatchObject({ room: "channel", load: true });
  expect(loads[0]!.files! >= 0 && loads[0]!.ms > 0 && loads[0]!.ms < 30_000, `a load of ${loads[0]!.ms} ms that fetched ${loads[0]!.files} bytes`).toBe(true);
  const opens = all.filter((one) => !one.load);
  expect(opens.map((one) => one.room)).toEqual(["channel", "channel", "thread", "channel", "channel"]);
  for (const one of opens) expect(one.ms >= 0 && one.ms < 10_000, `an open of ${one.ms} ms`).toBe(true);
  expect(opens[3]).toMatchObject({ room: "channel", drew: "server" });
  expect(opens[3]!.ms).toBeGreaterThanOrEqual(HOLD_MS);
  expect(opens[4], "a room the page opened before draws from its kept copy").toMatchObject({ room: "channel", drew: "kept" });
  const line = minutes.find((minute) => minute.opens?.length)!;
  expect(await (await page.request.post("/api/timings", { data: { input: [line] } })).json(), "the server took the minute into the request log").toEqual({ taken: 0, again: 1 });
});
