import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";

/**
 * A page that opens its socket again names the digests of the lists it holds, so the hello sends only what the events did not bring. Until
 * 12-01 it named the digests of its last hello, and the hello sent again every bucket that changed since: a page that kept its socket 1.5
 * to 4 h got 2.8 to 4.5 MB of hello at the next release hand-over (~/work/d2-reload-open/handover/after-2.json and after-3.json).
 *
 * The page hears a room's row change over its socket, then the socket closes and opens again. The new hello must not carry the bucket of
 * that room's row, since the page holds the row as the server does.
 */
type Hello = { type: "hello"; partial?: { jobs?: number[]; conversations?: number[] }; parts?: number };

test("a socket that opens again after an event names the row the event brought, and its hello leaves that row's bucket out", async ({ page, request }) => {
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-current-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post before the page loads", requestId: crypto.randomUUID() } });

  const sockets: { close: () => void; hello?: Hello; rowEvents: number; seen: string[] }[] = [];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    const socket: (typeof sockets)[number] = { close: () => ws.close(), rowEvents: 0, seen: [] };
    sockets.push(socket);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = String(message);
      if (!socket.hello && text.startsWith('{"type":"hello"')) socket.hello = JSON.parse(text) as Hello;
      if (text.includes(room)) socket.seen.push(text.slice(0, 40));
      if (text.startsWith('{"type":"conversation"') && text.includes(`"id":"${room}"`)) socket.rowEvents += 1;
      ws.send(text);
    });
  });
  await page.goto("/");
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 15_000 }).toBe(true);
  // The first hello and its parts reach the lists before the post, so the post's row is the one change the page has to hold.
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible();
  await page.waitForTimeout(1_000);

  await request.post(`/api/c/${room}/send`, { data: { text: "a post the page hears over its socket", requestId: crypto.randomUUID() } });
  await expect.poll(() => sockets[0]!.rowEvents, { timeout: 10_000, message: `frames naming the room: ${JSON.stringify(sockets[0]!.seen)}` }).toBeGreaterThan(0);
  // The page builds its lists at its next quiet frame, at most 100 ms after an event (stores.svelte.ts LIST_BUILD_GAP_MS).
  await page.waitForTimeout(500);

  sockets[0]!.close();
  await expect.poll(() => sockets[1]?.hello !== undefined, { timeout: 15_000 }).toBe(true);
  const sent = sockets[1]!.hello!.partial?.conversations;
  expect(sent, "the hello after the reopen is a partial one").toBeDefined();
  expect(sent).not.toContain(bucketOf(room));
});
