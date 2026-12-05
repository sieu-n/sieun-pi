import { expect, test } from "@playwright/test";
import { fakeLive } from "./fake-live.ts";

/**
 * test/fake-live.ts runs a spec's stand-in for /api/live inside the page, so the page's socket opens and hears its pongs with no wait on the
 * test process. These cases check what the specs use: the hello, a change to it, sends both ways, a close, a shut socket, the whole lists,
 * and a socket that opens while the test process is busy, which a Playwright route never opened at box load 480 (46be29968).
 */
const sidebar = (page: import("@playwright/test").Page) => page.getByRole("navigation", { name: "Conversations" });

/** Keeps the test process's event loop busy, as box load does to its answers to the page. */
const busy = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

test("the page gets the server's hello through the rig, and the rig hears what each side sent", async ({ page }) => {
  const live = await fakeLive(page);
  await page.goto("/");
  await expect.poll(() => live.sockets[0]?.opened, { timeout: 20_000 }).toBe(true);
  await expect.poll(() => live.hellos().length, { timeout: 20_000 }).toBe(1);
  await expect.poll(() => live.sockets[0]!.sent.some(text => text.includes('"type":"greet"'))).toBe(true);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  expect(new URL(live.sockets[0]!.url).pathname).toBe("/api/live");
});

test("a change to the hello reaches the page, a close opens the next socket, and a reload keeps counting", async ({ page }) => {
  // The server names its web build in the hello; another name than this page's reads as a new release (reload.ts).
  const live = await fakeLive(page, {
    fromServer: (text, socket) => {
      if (socket.index !== 0 || !text.startsWith('{"type":"hello"')) return text;
      const hello = JSON.parse(text) as { me?: { web?: string } };
      return hello.me ? JSON.stringify({ ...hello, me: { ...hello.me, web: "/assets/index-next.js" } }) : text;
    },
  });
  await page.goto("/");
  await expect(page.getByText("A new version of the chat is out")).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => live.sockets[0]?.opened, { timeout: 20_000 }).toBe(true);

  await live.close(0, 1006);
  await expect.poll(() => live.sockets[0]!.closed).toBe(1006);
  await expect.poll(() => live.sockets.at(-1)!.opened && live.sockets.length > 1, { timeout: 20_000 }).toBe(true);
  const before = live.sockets.length;
  await page.reload();
  await expect.poll(() => live.sockets.length > before && live.sockets.at(-1)!.opened, { timeout: 20_000 }).toBe(true);
  expect(live.sockets.map(socket => socket.index)).toEqual(live.sockets.map((_, at) => at));
});

test("a message the test sends reaches the page, and one sent to the server is answered", async ({ page }) => {
  const live = await fakeLive(page);
  await page.goto("/");
  await expect.poll(() => live.hellos().length, { timeout: 20_000 }).toBe(1);
  const hello = live.hellos()[0] as { me?: { web?: string } };
  await live.send(JSON.stringify({ ...hello, me: { ...hello.me, web: "/assets/index-next.js" } }));
  await expect(page.getByText("A new version of the chat is out")).toBeVisible({ timeout: 20_000 });
  await live.toServer(JSON.stringify({ type: "read", id: 987_654_321, path: "/api/sidebar" }));
  await expect.poll(() => live.sockets[0]!.heard.some(text => text.includes('"id":987654321')), { timeout: 20_000 }).toBe(true);
  expect(await live.run(socket => socket.index, null)).toBe(0);
});

test("a shut socket never opens until the spec lets it, and then the page gets its hello", async ({ page }) => {
  const live = await fakeLive(page, { shut: true });
  await page.goto("/");
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => live.sockets.length, { timeout: 20_000 }).toBeGreaterThan(1);
  expect(live.sockets.some(socket => socket.opened)).toBe(false);
  await live.shut(false);
  await expect.poll(() => live.sockets.some(socket => socket.opened), { timeout: 20_000 }).toBe(true);
  await expect.poll(() => live.hellos().length, { timeout: 20_000 }).toBe(1);
});

test("a fresh page with whole lists gets one hello with them, and never asks for the lists itself", async ({ page }) => {
  const live = await fakeLive(page, { whole: true });
  await page.goto("/");
  await expect.poll(() => live.sockets[0]?.heard.some(text => text.startsWith('{"type":"lists"')), { timeout: 30_000 }).toBe(true);
  const first = live.hellos()[0] as { rest?: boolean };
  expect(first.rest, "the server sent the fresh page a first cut").toBe(true);
  await expect(sidebar(page)).toBeVisible({ timeout: 20_000 });
  expect(live.sockets[0]!.sent.some(text => text.includes('"type":"lists"')), "the page never asked for the lists").toBe(false);
});

test("the page keeps its socket while the test process is busy for 4 s, longer than a ping waits for its pong", async ({ page }) => {
  const live = await fakeLive(page);
  await page.goto("/");
  await expect.poll(() => live.hellos().length, { timeout: 20_000 }).toBe(1);
  // The page pings a socket quiet for 2 s and drops it when no pong comes in 1.5 s (live.svelte.ts); the pong must not wait on this process.
  busy(4_000);
  await expect.poll(() => page.evaluate(() => performance.now()), { timeout: 20_000 }).toBeGreaterThan(0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  expect(live.sockets.length, "the page opened no second socket").toBe(1);
  expect(live.sockets[0]!.closed, "the first socket is still open").toBeUndefined();
});
