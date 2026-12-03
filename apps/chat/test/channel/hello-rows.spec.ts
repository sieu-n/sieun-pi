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
type Hello = { type: "hello"; n?: number; same?: string[]; sidebar?: unknown; agents?: unknown; times?: unknown; partial?: { jobs?: number[]; conversations?: number[] }; rows?: { jobs?: Record<string, string>; conversations?: Record<string, string> }; conversations: { id: string }[] };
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

test("a socket that opens again with nothing changed gets no sidebar or agents back, and the page keeps its own", async ({ page }) => {
  // Until 12-03 every hello carried the sidebar, the agents and the thread times: 52,375 characters on live with no changed row
  // (shared/hello-parts.ts).
  // Two loads and a reopen; at box load 500 on 12-03 one load's first hello alone took over 30 s, the config's limit.
  test.setTimeout(90_000);
  const { sockets } = await rig(page);
  await page.goto("/");
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 30_000 }).toBe(true);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await expect(nav).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1_000);
  const links = await nav.getByRole("link").count();
  const opened = sockets.length;
  sockets.at(-1)!.close();
  await expect.poll(() => sockets.slice(opened).find(socket => socket.hello) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => socket.hello)!;
  const url = new URL(next.url).searchParams;
  for (const param of ["sd", "ae", "te"]) expect(url.get(param), `the reopen names ${param}`).toMatch(/^[0-9a-f]+$/);
  expect(next.hello!.same ?? [], "the parts the page holds stay out").toEqual(expect.arrayContaining(["sidebar", "agents"]));
  for (const part of next.hello!.same ?? []) expect(part in next.hello!, `${part} is not sent`).toBe(false);
  await page.waitForTimeout(1_000);
  await expect(nav).toBeVisible();
  expect(await nav.getByRole("link").count(), "the sidebar keeps its rooms").toBe(links);
});

test("a page load names the mark its kept lists hold, and its hello carries only the rows changed since", async ({ page, request }) => {
  // Until 12-03 a load named no mark and got each bucket that differed whole: 183 to 602 KB on 3 reloads of a box page (hello-keep.ts `keepMark`).
  test.setTimeout(90_000);
  const { sockets } = await rig(page);
  await page.goto("/");
  await expect.poll(() => sockets[0]?.hello !== undefined, { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible({ timeout: 30_000 });
  // The kept buckets and their mark land in idle time after the hello.
  await page.waitForTimeout(3_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-load-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  const opened = sockets.length;
  await page.reload();
  await expect.poll(() => sockets.slice(opened).find(socket => socket.hello) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => socket.hello)!;
  expect(next.url, "the load names the kept mark").toMatch(/[?&]n=[^&]+\.\d+/);
  const hello = next.hello!;
  expect(hello.partial?.conversations ?? [], "no bucket goes whole").toEqual([]);
  expect(Object.keys(hello.rows?.conversations ?? {}), "the new room's bucket goes as rows").toContain(String(bucketOf(room)));
  expect(hello.conversations.map(row => row.id), "the room's row comes").toContain(room);
  // The load names the sidebar, agents and times it kept with the mark (hello-keep.ts `KeptMark`); the new room changed only the sidebar.
  const url = new URL(next.url).searchParams;
  for (const param of ["sd", "ae", "te"]) expect(url.get(param), `the load names ${param}`).toMatch(/^[0-9a-f]+$/);
  expect(hello.same ?? [], "the agents the load kept stay out").toContain("agents");
  expect("agents" in hello, "no agent goes").toBe(false);
  await page.waitForTimeout(1_000);
  expect(next.sent.filter(text => text.includes('"type":"buckets"')), "every bucket's digest matched").toEqual([]);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("link", { name: new RegExp(`hello-load-`) }).first(), "the sidebar shows the new room").toBeVisible();
});
