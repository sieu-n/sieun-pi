import { fakeLive } from "../fake-live";
import { HARNESS_AGENT, expect, resetFixture, test } from "./helpers";

/**
 * A duties event carries the chat's whole duty rows, newer than a read of them that left before it. The page used to set the event's rows and
 * then let that read's older answer replace them, so the card showed the old rows until the next open, whose refresh changed it and counted
 * as a wait: 1,214 ms for agent factory's duties in the p155 sweep on 11-23 (~/work/p155-sweep/fix-duties/notes.md).
 * Run: cd apps/chat && CHAT_SERVER_URL=http://127.0.0.1:5944 CHAT_WEB_PORT=5945 npx playwright test test/board/duties-event-in-flight.spec.ts
 */
test.beforeEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });
test.afterEach(async ({ request, chatServer }) => { await resetFixture(request, chatServer); });

const DUTIES = `/api/agents/${HARNESS_AGENT}/duties`;

test("a duties event that comes while a read of the duties is on its way stays on the card after that read answers", async ({ page, request, chatServer }) => {
  const toggle = page.getByRole("region", { name: "Duties" }).getByRole("switch", { name: "Relay uptime on" });
  // The socket goes to the worker's server, as helpers.ts sends it, and the rig hears each server message after the page got it.
  const live = await fakeLive(page, { server: chatServer });
  const paused = (text: string) => text.startsWith('{"type":"duties"') &&
    (JSON.parse(text) as { duties: { duty: { id: string; status: string } }[] }).duties.some(row => row.duty.id === "d1" && row.duty.status === "paused");

  // The page's first read of the duties gets the rows as they are now, and its answer is held until the pause's event reached the page.
  // A fresh page keeps no duties, so its open reads them over HTTP. Until 12-04 the spec read them on a reload, whose open reads the duties
  // the last load kept over the socket when the socket opened first (kept.svelte.ts `open`), and then no HTTP read came: 4 of 20 runs on
  // release 1ecc097 timed out waiting for it on 12-03.
  let release!: () => void;
  const held = new Promise<void>(resolve => (release = resolve));
  let answered!: () => void;
  const done = new Promise<void>(resolve => (answered = resolve));
  let asked = false;
  await page.route(url => url.pathname === DUTIES, async route => {
    if (route.request().method() !== "GET" || asked) return route.fallback();
    asked = true;
    const before = await route.fetch({ url: chatServer + DUTIES });
    const body = await before.text();
    await held;
    await route.fulfill({ status: before.status(), headers: before.headers(), body });
    answered();
  });
  await page.goto(`/#/board/${HARNESS_AGENT}`);
  await expect.poll(() => asked, { timeout: 30_000 }).toBe(true);

  // The server sends the pause's event only to a socket it holds, so the pause waits for the page's first hello.
  await expect.poll(() => live.hellos().length, { timeout: 30_000 }).toBeGreaterThan(0);
  await request.post(`${chatServer}${DUTIES}`, { data: { duty: "d1", action: "pause" } });
  await expect.poll(() => live.sockets.some(socket => socket.heard.some(paused)), { timeout: 30_000 }).toBe(true);
  release();
  await done;
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  await expect(toggle).not.toBeChecked();
});
