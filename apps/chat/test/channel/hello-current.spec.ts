import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { fakeLive, type LiveSocket } from "../fake-live.ts";
import { tag } from "./helpers.ts";

/**
 * A page that opens its socket again names the digests of the lists it holds, so the hello sends only what the events did not bring. Until
 * 12-01 it named the digests of its last hello, and the hello sent again every bucket that changed since: a page that kept its socket 1.5
 * to 4 h got 2.8 to 4.5 MB of hello at the next release hand-over (~/work/d2-reload-open/handover/after-2.json and after-3.json).
 *
 * The page hears a room's row change over its socket, then the socket closes and opens again. The new hello must not carry the bucket of
 * that room's row, since the page holds the row as the server does.
 */
type Hello = { type: "hello"; partial?: { jobs?: number[]; conversations?: number[] }; rows?: { jobs?: Record<string, string>; conversations?: Record<string, string> }; parts?: number };

test("a socket that opens again after an event names the row the event brought, and its hello leaves that row's bucket out", async ({ page, request }) => {
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-current-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post before the page loads", requestId: crypto.randomUUID() } });

  const live = await fakeLive(page);
  const helloOf = (socket?: LiveSocket) => {
    const text = socket?.heard.find(one => one.startsWith('{"type":"hello"'));
    return text ? (JSON.parse(text) as Hello) : undefined;
  };
  const rowEvents = (socket: LiveSocket) => socket.heard.filter(text => text.startsWith('{"type":"conversation"') && text.includes(`"id":"${room}"`)).length;
  await page.goto("/");
  // Each try the page made, so a timeout tells a dropped try from a slow server.
  const tries = () => JSON.stringify(live.sockets.map(({ index, opened, closed, heard }) => ({ index, opened, closed, heard: heard.length })));
  await expect.poll(() => live.sockets.some(socket => helloOf(socket)), { timeout: 15_000 }).toBe(true).catch((error: Error) => {
    throw new Error(`no socket heard a hello; tries: ${tries()}`, { cause: error });
  });
  const first = live.sockets.find(socket => helloOf(socket))!;
  // The first hello and its parts reach the lists before the post, so the post's row is the one change the page has to hold.
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible();
  await page.waitForTimeout(1_000);

  await request.post(`/api/c/${room}/send`, { data: { text: "a post the page hears over its socket", requestId: crypto.randomUUID() } });
  const seen = () => first.heard.filter(text => text.includes(room)).map(text => text.slice(0, 40));
  await expect.poll(() => rowEvents(first), { timeout: 10_000, message: `frames naming the room: ${JSON.stringify(seen())}` }).toBeGreaterThan(0);
  // The page builds its lists at its next quiet frame, at most 100 ms after an event (stores.svelte.ts LIST_BUILD_GAP_MS).
  await page.waitForTimeout(500);

  await live.close(first.index);
  const next = () => live.sockets.find(socket => socket.index > first.index && helloOf(socket));
  await expect.poll(() => next() !== undefined, { timeout: 15_000 }).toBe(true).catch((error: Error) => {
    throw new Error(`no socket after the close heard a hello; tries: ${tries()}`, { cause: error });
  });
  const hello = helloOf(next())!;
  const sent = hello.partial?.conversations;
  expect(sent, "the hello after the reopen is a partial one").toBeDefined();
  expect(sent).not.toContain(bucketOf(room));
  // Since 07838404b a socket that comes back with its row mark gets a changed bucket's rows in `rows`, keyed by bucket.
  expect(Object.keys(hello.rows?.conversations ?? {}), "the hello's changed rows").not.toContain(String(bucketOf(room)));
});
