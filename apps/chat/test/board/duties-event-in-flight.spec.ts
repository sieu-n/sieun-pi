import WebSocket from "ws";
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
  // The socket goes to the worker's server, as helpers.ts sends it, and tells when the pause's duties event reached the page.
  let came!: () => void;
  const event = new Promise<void>(resolve => (came = resolve));
  await page.routeWebSocket(/\/api\/live/, route => {
    const url = new URL(route.url());
    url.protocol = "ws:";
    url.host = new URL(chatServer).host;
    const upstream = new WebSocket(url.toString());
    const early: string[] = [];
    upstream.on("open", () => { for (const message of early.splice(0)) upstream.send(message); });
    upstream.on("message", data => {
      const text = String(data);
      route.send(text);
      if (text.startsWith('{"type":"duties"')) came();
    });
    upstream.on("close", () => void route.close().catch(() => undefined));
    route.onMessage(message => (upstream.readyState === WebSocket.OPEN ? upstream.send(String(message)) : early.push(String(message))));
    route.onClose(() => upstream.close());
  });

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

  await request.post(`${chatServer}${DUTIES}`, { data: { duty: "d1", action: "pause" } });
  await event;
  release();
  await done;
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  await expect(toggle).not.toBeChecked();
});
