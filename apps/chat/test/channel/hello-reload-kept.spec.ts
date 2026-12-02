import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";

/**
 * A page load names the digests of the lists IndexedDB kept, and the page keeps there what the events changed, so a load after a quiet
 * socket gets only what changed since that keep. Until 12-02 only a hello wrote IndexedDB, and a box page that sat 25 min on live :5184
 * got a 3.24 MB hello at its reload (~/work/d2-box-hellos/summary.md).
 *
 * The page hears a room's row change over its socket and reloads after the keep's wait (stores.svelte.ts LIST_KEEP_GAP_MS, 30 s). The
 * first hello of the new load must not carry the bucket of that room's row.
 */
type Hello = { type: "hello"; partial?: { jobs?: number[]; conversations?: number[] } };

test("a load after an event and the keep's wait leaves the bucket of the row the event brought out of its hello", async ({ page, request }) => {
  test.setTimeout(90_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-reload-kept-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post before the page loads", requestId: crypto.randomUUID() } });

  const sockets: { hello?: Hello; rowEvents: number }[] = [];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    const socket: (typeof sockets)[number] = { rowEvents: 0 };
    sockets.push(socket);
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const text = String(message);
      if (!socket.hello && text.startsWith('{"type":"hello"')) socket.hello = JSON.parse(text) as Hello;
      if (/^\{"type":"(conversation|times)"/.test(text) && text.includes(room)) socket.rowEvents += 1;
      ws.send(text);
    });
  });
  await page.goto("/");
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 15_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible();
  // The hello's lists go to IndexedDB in idle slices after it (hello-keep.ts), and the post's row has to come after them.
  await page.waitForTimeout(2_000);

  await request.post(`/api/c/${room}/send`, { data: { text: "a post the page hears over its socket", requestId: crypto.randomUUID() } });
  await expect.poll(() => sockets.reduce((sum, socket) => sum + socket.rowEvents, 0), { timeout: 10_000 }).toBeGreaterThan(0);
  // The keep runs 30 s after the event, and its writes land in idle slices after that.
  await page.waitForTimeout(33_000);

  const opened = sockets.length;
  await page.reload();
  await expect.poll(() => sockets[opened]?.hello !== undefined, { timeout: 15_000 }).toBe(true);
  const sent = sockets[opened]!.hello!.partial?.conversations;
  expect(sent, "the load's hello is a partial one, from the lists IndexedDB kept").toBeDefined();
  expect(sent).not.toContain(bucketOf(room));
});
