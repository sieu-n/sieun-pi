import { expect, test, type Page } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";

/**
 * A page whose socket drops names the last row event it took (`?n=`), and the next hello carries, in each bucket that differs, only
 * the rows changed since (server/row-marks.ts); the page keeps its other rows of the bucket and checks the bucket's digest
 * (stores.svelte.ts `takeLists`). Until 12-02 such a bucket carried every row of it: a page that dropped its socket for 120 s on live
 * got 1.13 MB for about 70 changed rows (~/work/d2-return-hello/gap120.jsonl).
 *
 * The route passes the page nothing but pongs while a room gets a post, so the page misses the room's row event, and then closes the
 * socket, as a lossy link ends it.
 */
type Hello = { type: "hello"; n?: number; partial?: { jobs?: number[]; conversations?: number[] }; rows?: { jobs?: Record<string, string>; conversations?: Record<string, string> }; conversations: { id: string }[] };
type Socket = { url: string; hello?: Hello; sent: string[]; got: string[]; missed: string[]; close: () => void };

async function rig(page: Page, tamper?: (hello: Hello) => Hello): Promise<{ sockets: Socket[]; mute: (on: boolean) => void }> {
  const sockets: Socket[] = [];
  let muted = false;
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    const socket: Socket = { url: ws.url(), sent: [], got: [], missed: [], close: () => ws.close() };
    sockets.push(socket);
    ws.onMessage((message) => {
      socket.sent.push(String(message));
      server.send(message);
    });
    server.onMessage((message) => {
      let text = String(message);
      // A muted socket still answers the page's pings, so the page keeps it until the spec closes it.
      if (muted && !text.startsWith('{"type":"pong"')) {
        socket.missed.push(text);
        return;
      }
      if (!socket.hello && text.startsWith('{"type":"hello"')) {
        socket.hello = JSON.parse(text) as Hello;
        if (tamper && sockets.length > 1) {
          socket.hello = tamper(socket.hello);
          text = JSON.stringify(socket.hello);
        }
      }
      socket.got.push(text.slice(0, 60));
      ws.send(text);
    });
  });
  return { sockets, mute: (on) => (muted = on) };
}

/** Loads the page, posts to a new room while no socket passes the page the row event, then closes the socket; returns the socket after. */
async function missOnePost(page: Page, request: Parameters<Parameters<typeof test>[2]>[0]["request"], tamper?: (hello: Hello) => Hello) {
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-rows-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  const { sockets, mute } = await rig(page, tamper);
  await page.goto("/");
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  const first = sockets.at(-1)!;
  mute(true);
  await request.post(`/api/c/${room}/send`, { data: { text: "a post the page misses", requestId: crypto.randomUUID() } });
  await expect.poll(() => sockets.some(socket => socket.missed.some(text => text.startsWith('{"type":"conversation"') && text.includes(`"id":"${room}"`))),
    { timeout: 30_000, message: "the page missed the room's row" }).toBe(true);
  const opened = sockets.length;
  mute(false);
  sockets.at(-1)!.close();
  await expect.poll(() => sockets.slice(opened).find(socket => socket.hello) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => socket.hello)!;
  expect(new URL(next.url).searchParams.get("n"), `the reopen names its last row event; hello keys ${Object.keys(next.hello!).join(",")}`).toMatch(/\.\d+$/);
  return { room, first, next };
}

test("a socket that opens again after a drop names its last row event, and its hello carries only the rows changed since", async ({ page, request }) => {
  const { room, first, next } = await missOnePost(page, request);
  const hello = next.hello!;
  expect(typeof first.hello?.n, "the hello names the last row event").toBe("number");
  expect(Object.keys(hello.rows?.conversations ?? {}), "the room's bucket goes as rows").toContain(String(bucketOf(room)));
  expect(hello.partial?.conversations ?? [], "no bucket goes whole").toEqual([]);
  expect(hello.conversations.map(row => row.id), "the room's row comes").toContain(room);
  // The page's rows of each bucket match the server's digest, so it asks for no bucket whole.
  await page.waitForTimeout(1_000);
  expect(next.sent.filter(text => text.includes('"type":"buckets"'))).toEqual([]);
});

test("a bucket whose digest still differs after the rows goes in is asked for whole and comes back", async ({ page, request }) => {
  let bucket: string | undefined;
  const { next } = await missOnePost(page, request, hello => {
    const rows = hello.rows?.conversations ?? {};
    bucket = Object.keys(rows)[0];
    return bucket ? { ...hello, rows: { ...hello.rows, conversations: { ...rows, [bucket]: "00000000" } } } : hello;
  });
  expect(bucket, "the hello carried a bucket as rows").toBeDefined();
  await expect.poll(() => next.sent.find(text => text.includes('"type":"buckets"')), { timeout: 10_000 }).toBeDefined();
  const ask = JSON.parse(next.sent.find(text => text.includes('"type":"buckets"'))!) as { buckets: { conversations?: number[] } };
  expect(ask.buckets.conversations).toEqual([Number(bucket)]);
  await expect.poll(() => next.got.some(text => text.startsWith('{"type":"buckets"')), { timeout: 10_000 }).toBe(true);
});
