import { expect, test, type Page } from "@playwright/test";
import { fakeLive, type RigSocket } from "../fake-live.ts";
import { liveHello, open } from "./helpers";

/**
 * Reads around the live socket's open and hello. In a walk of live :5184 at a 200 ms round trip on 11-28 (work/p324-dup-reads/live/r4):
 * after a release's hand-over, 4 Chromium room opens waited 1.3 to 6.6 s on a header read over the new socket before they read over HTTP;
 * each load read owner-settings, Saved and the open room's header again over HTTP about 2 s later, when the socket opened; and a test
 * room's open read its header twice in the same millisecond.
 */

type Held = { drop: () => Promise<void>; release: () => Promise<void> };

/**
 * Holds the page's live socket in the page. `drop` closes the open socket and waits for the next one to open; on the sockets the page
 * opens next everything the server sends, the hello first, is held until `release`. Pongs pass straight through (fake-live.ts), so the
 * page keeps the socket while the rest waits.
 */
async function holdSecondHello(page: Page): Promise<Held> {
  const live = await fakeLive(page, {
    fromServer: (text, socket) => {
      const from = socket.vars.holdFrom as number | undefined;
      if (from === undefined || socket.index < from || socket.state.released) return text;
      ((socket.state.waiting ??= []) as string[]).push(text);
      return null;
    },
  });
  return {
    drop: async () => {
      await expect.poll(() => live.sockets.at(-1)?.opened).toBe(true);
      const from = await live.run((socket) => {
        socket.vars.holdFrom = socket.index + 1;
        socket.close(1000);
        return socket.index + 1;
      }, null);
      await expect.poll(() => live.sockets.some((socket) => socket.index >= from && socket.opened)).toBe(true);
    },
    release: () => live.run(releaseHeld, null),
  };
}

/** Hands the page what a socket held, in its order, and lets the rest through. */
const releaseHeld = (socket: RigSocket) => {
  socket.state.released = true;
  for (const text of (socket.state.waiting as string[] | undefined) ?? []) socket.toPage(text);
  socket.state.waiting = [];
};

const gets = (page: Page, paths: string[]): string[] => {
  const seen: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (r.method() === "GET" && paths.includes(path)) seen.push(path);
  });
  return seen;
};

const go = async (page: Page, room: string, title: string) => {
  await page.evaluate((id) => { location.hash = `#/c/${id}`; }, room);
  await expect(page.getByTestId("conversation-title")).toContainText(title);
};

test("a room opened before the socket's hello reads over HTTP at once, not behind the socket", async ({ page }) => {
  const held = await holdSecondHello(page);
  const room = "ch_general";
  await open(page, "#/c/ch_cutover");
  await page.waitForLoadState("networkidle");
  // The socket drops and opens again, and the new socket's hello and every answer after it are held. A read of the room now marks it
  // current, since it left after the open.
  await held.drop();
  const read = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/c/${room}/items`);
  await go(page, room, "general");
  await read;
  await page.waitForTimeout(300);
  await go(page, "ch_cutover", "pi-cutover");
  const headers = gets(page, [`/api/c/${room}`]);
  await go(page, room, "general");
  await expect.poll(() => headers.length, { timeout: 5000 }).toBe(1);
  await held.release();
});

test("a page load reads Saved, the owner's settings and the open room's header once over HTTP, though the socket opens after", async ({ page }) => {
  const room = "ch_general";
  const seen = gets(page, ["/api/later", "/api/owner-settings", `/api/c/${room}`]);
  const hello = liveHello(page);
  await open(page, `#/c/${room}`);
  await hello;
  await page.waitForTimeout(1500);
  expect(seen.filter((p) => p === "/api/later")).toHaveLength(1);
  expect(seen.filter((p) => p === "/api/owner-settings")).toHaveLength(1);
  expect(seen.filter((p) => p === `/api/c/${room}`)).toHaveLength(1);
});

test("a test room's open reads its header once", async ({ page, request }) => {
  const made = (await (await request.post("/api/rooms", { data: { name: `hello-reads-${Math.random().toString(36).slice(2, 8)}`, kind: "channel", test: true } })).json()) as { id: string };
  await open(page, "#/c/ch_general");
  await page.waitForTimeout(1000);
  const headers = gets(page, [`/api/c/${made.id}`]);
  await page.evaluate((id) => { location.hash = `#/c/${id}`; }, made.id);
  await expect(page.getByTestId("conversation-title")).toBeVisible();
  await page.waitForTimeout(1000);
  expect(headers).toHaveLength(1);
  await request.patch(`/api/c/${made.id}`, { data: { archived: true } });
});

test("a test room loaded first reads its header once, also after the sidebar comes with the socket's hello", async ({ page, request }) => {
  const made = (await (await request.post("/api/rooms", { data: { name: `hello-reads-${Math.random().toString(36).slice(2, 8)}`, kind: "channel", test: true } })).json()) as { id: string };
  const headers = gets(page, [`/api/c/${made.id}`]);
  // The hello, which brings the sidebar, comes after the timeline read the header, as at a 200 ms round trip on 11-28 (live/r5).
  const live = await fakeLive(page, {
    fromServer: (text, socket) => {
      if (socket.state.released) return text;
      ((socket.state.waiting ??= []) as string[]).push(text);
      return null;
    },
  });
  const read = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/c/${made.id}`);
  await page.goto(`/#/c/${made.id}`);
  await read;
  await page.waitForTimeout(300);
  await expect.poll(() => live.sockets.at(-1)?.opened).toBe(true);
  await live.run(releaseHeld, null);
  await expect(page.getByTestId("conversation-title")).toBeVisible();
  await page.waitForTimeout(1500);
  expect(headers).toHaveLength(1);
  await request.patch(`/api/c/${made.id}`, { data: { archived: true } });
});
