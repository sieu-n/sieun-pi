import { expect, test, type Page } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { entryDigests, partDigest, type PartDelta } from "../../web/src/lib/api/shared/hello-parts.ts";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { fakeLive, type LiveSocket } from "../fake-live.ts";
import { tag } from "./helpers.ts";

/**
 * A page whose socket drops names the last row event it took (`?n=`), and the next hello carries, in each bucket that differs, only
 * the rows changed since (server/row-marks.ts); the page keeps its other rows of the bucket and checks the bucket's digest
 * (stores.svelte.ts `takeLists`). Until 12-02 such a bucket carried every row of it: a page that dropped its socket for 120 s on live
 * got 1.13 MB for about 70 changed rows (~/work/d2-return-hello/gap120.jsonl).
 *
 * The rig (test/fake-live.ts) passes the page nothing but pongs while a room gets a post, so the page misses the room's row event, and then closes the
 * socket, as a lossy link ends it.
 */
type Hello = { type: "hello"; n?: number; rest?: true; same?: string[]; sidebar?: unknown; agents?: unknown; times?: unknown; delta?: PartDelta; partial?: { jobs?: number[]; conversations?: number[] }; rows?: { jobs?: Record<string, string>; conversations?: Record<string, string> }; conversations: { id: string }[] };
type Socket = LiveSocket;
type Rig = { sockets: Socket[]; mute: (socket: Socket) => Promise<void>; close: (socket: Socket) => Promise<void> };

const hellos = new WeakMap<Socket, Hello>();
/** The first hello the server sent the socket, as it sent it. */
function helloOf(socket: Socket): Hello | undefined {
  const kept = hellos.get(socket);
  if (kept) return kept;
  const text = socket.heard.find(one => one.startsWith('{"type":"hello"'));
  if (!text) return undefined;
  const hello = JSON.parse(text) as Hello;
  hellos.set(socket, hello);
  return hello;
}

/**
 * Runs the socket through test/fake-live.ts, in the page. With `tamper`, every socket after the page's first hands the page its first hello
 * with the first conversation bucket's digest set to 00000000.
 */
async function rig(page: Page, tamper = false): Promise<Rig> {
  const live = await fakeLive(page, {
    arg: { tamper },
    fromServer: (text, socket, arg) => {
      // A muted socket still answers the page's pings (they pass the rig untouched), so the page keeps it until the spec closes it. Only the
      // socket named is muted, so the next one passes all with no second call into the page, which took 4 s at box load 330 on 12-05.
      if (socket.vars.muted === socket.index) return null;
      if (socket.state.hello || !text.startsWith('{"type":"hello"')) return text;
      socket.state.hello = true;
      if (!arg.tamper || socket.index === 0) return text;
      const hello = JSON.parse(text) as { rows?: { conversations?: Record<string, string> } };
      const rows = hello.rows?.conversations ?? {};
      const bucket = Object.keys(rows)[0];
      return bucket ? JSON.stringify({ ...hello, rows: { ...hello.rows, conversations: { ...rows, [bucket]: "00000000" } } }) : text;
    },
  });
  return { sockets: live.sockets, mute: socket => live.set("muted", socket.index), close: socket => live.close(socket.index) };
}

/** Loads the page, posts to a new room while no socket passes the page the row event, then closes the socket; returns the socket after. */
/**
 * Waits until the page holds the whole lists: a page that loads with none gets a first cut (`rest`) and asks for the rest once his calls
 * are done, and a socket that drops before then names no mark. At box load 187 on 12-03 a case dropped its socket before the rest came.
 */
async function wholeLists(sockets: readonly Socket[]): Promise<void> {
  await expect.poll(() => sockets.some(socket => (helloOf(socket) && !helloOf(socket)!.rest) || socket.heard.some(text => text.startsWith('{"type":"lists"'))),
    { timeout: 60_000, message: "the page got the whole lists" }).toBe(true);
}

async function missOnePost(page: Page, request: Parameters<Parameters<typeof test>[2]>[0]["request"], tamper = false) {
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-rows-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  const { sockets, mute, close } = await rig(page, tamper);
  await page.goto("/");
  await expect.poll(() => sockets.some(socket => helloOf(socket) !== undefined), { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible({ timeout: 30_000 });
  await wholeLists(sockets);
  await page.waitForTimeout(1_000);
  const first = sockets.at(-1)!;
  await mute(first);
  await request.post(`/api/c/${room}/send`, { data: { text: "a post the page misses", requestId: crypto.randomUUID() } });
  await expect.poll(() => first.heard.some(text => text.startsWith('{"type":"conversation"') && text.includes(`"id":"${room}"`)),
    { timeout: 30_000, message: "the page missed the room's row" }).toBe(true);
  const opened = sockets.length;
  await close(sockets.at(-1)!);
  await expect.poll(() => sockets.slice(opened).find(socket => helloOf(socket)) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => helloOf(socket))!;
  expect(new URL(next.url).searchParams.get("n"), `the reopen names its last row event; hello keys ${Object.keys(helloOf(next)!).join(",")}`).toMatch(/\.\d+$/);
  return { room, first, next };
}


/**
 * Checks a hello against the digests the page named on its socket's address: each part in `same` is left out, and each part, agent or
 * time that comes differs from the page's (shared/hello-parts.ts). Other specs on the same server add rooms and the page's agents can sit
 * in another order than the server's, so a case reads the hello's own fields; until 12-03 a case counted the sidebar's links and failed
 * when another case added a room.
 */
function onlyDiffering(hello: Hello, url: URLSearchParams): void {
  const same = hello.same ?? [];
  for (const part of same) expect(part in hello, `${part} is not sent`).toBe(false);
  for (const part of ["agents", "times"]) expect(part in hello, `${part} go as a delta, never whole`).toBe(false);
  if (!same.includes("sidebar")) expect(partDigest("sidebar", hello.sidebar), "the sidebar comes only when it differs").not.toBe(url.get("sd"));
  const held = (param: string) => new Set(url.get(param)!.match(/.{8}/g));
  const agents = (hello.delta?.agents ?? []).filter(entry => typeof entry !== "string") as AgentSummary[];
  const heldAgents = held("ae");
  for (const [at, digest] of entryDigests("agents", agents).entries()) expect(heldAgents.has(digest), `${agents[at]!.id} comes only when it differs`).toBe(false);
  const heldTimes = held("te");
  for (const digest of entryDigests("times", hello.delta?.times?.set ?? {})) expect(heldTimes.has(digest), "a time comes only when it differs").toBe(false);
}

test("a socket that opens again after a drop names its last row event, and its hello carries only the rows changed since", async ({ page, request }) => {
  const { room, first, next } = await missOnePost(page, request);
  const hello = helloOf(next)!;
  expect(typeof helloOf(first)?.n, "the hello names the last row event").toBe("number");
  expect(Object.keys(hello.rows?.conversations ?? {}), "the room's bucket goes as rows").toContain(String(bucketOf(room)));
  expect(hello.partial?.conversations ?? [], "no bucket goes whole").toEqual([]);
  expect(hello.conversations.map(row => row.id), "the room's row comes").toContain(room);
  // The page's rows of each bucket match the server's digest, so it asks for no bucket whole.
  await page.waitForTimeout(1_000);
  expect(next.sent.filter(text => text.includes('"type":"buckets"'))).toEqual([]);
});

test("a bucket whose digest still differs after the rows goes in is asked for whole and comes back", async ({ page, request }) => {
  const { next } = await missOnePost(page, request, true);
  const bucket = Object.keys(helloOf(next)?.rows?.conversations ?? {})[0];
  expect(bucket, "the hello carried a bucket as rows").toBeDefined();
  await expect.poll(() => next.sent.find(text => text.includes('"type":"buckets"')), { timeout: 10_000 }).toBeDefined();
  const ask = JSON.parse(next.sent.find(text => text.includes('"type":"buckets"'))!) as { buckets: { conversations?: number[] } };
  expect(ask.buckets.conversations).toEqual([Number(bucket)]);
  await expect.poll(() => next.heard.some(text => text.startsWith('{"type":"buckets"')), { timeout: 10_000 }).toBe(true);
});

test("a socket that opens again gets back only the parts that differ from the page's, and the page keeps its own", async ({ page }) => {
  // Until 12-03 every hello carried the sidebar, the agents and the thread times: 52,375 characters on live with no changed row
  // (shared/hello-parts.ts).
  // Two loads and a reopen; at box load 500 on 12-03 one load's first hello alone took over 30 s, the config's limit.
  test.setTimeout(90_000);
  const { sockets, close } = await rig(page);
  await page.goto("/");
  await expect.poll(() => sockets.some(socket => helloOf(socket) !== undefined), { timeout: 30_000 }).toBe(true);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await expect(nav).toBeVisible({ timeout: 30_000 });
  await wholeLists(sockets);
  await page.waitForTimeout(1_000);
  const hrefs = () => nav.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href")));
  const names = await hrefs();
  const opened = sockets.length;
  await close(sockets.at(-1)!);
  await expect.poll(() => sockets.slice(opened).find(socket => helloOf(socket)) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => helloOf(socket))!;
  const url = new URL(next.url).searchParams;
  for (const param of ["sd", "ae", "te"]) expect(url.get(param), `the reopen names ${param}`).toMatch(/^[0-9a-f]+$/);
  onlyDiffering(helloOf(next)!, url);
  await page.waitForTimeout(1_000);
  await expect(nav).toBeVisible();
  const after = await hrefs();
  expect(after, "the sidebar keeps its rooms").toEqual(expect.arrayContaining(names));
});

test("a page load names the mark its kept lists hold, and its hello carries only the rows changed since", async ({ page, request }) => {
  // Until 12-03 a load named no mark and got each bucket that differed whole: 183 to 602 KB on 3 reloads of a box page (hello-keep.ts `keepMark`).
  test.setTimeout(90_000);
  const { sockets } = await rig(page);
  await page.goto("/");
  await expect.poll(() => sockets.some(socket => helloOf(socket) !== undefined), { timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Conversations" })).toBeVisible({ timeout: 30_000 });
  await wholeLists(sockets);
  // The kept buckets and their mark land in idle time after the whole lists.
  await page.waitForTimeout(3_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `hello-load-${tag()}`, kind: "channel" } })).json()) as { id: string }).id;
  const opened = sockets.length;
  await page.reload();
  await expect.poll(() => sockets.slice(opened).find(socket => helloOf(socket)) !== undefined, { timeout: 30_000 }).toBe(true);
  const next = sockets.slice(opened).find(socket => helloOf(socket))!;
  expect(next.url, "the load names the kept mark").toMatch(/[?&]n=[^&]+\.\d+/);
  const hello = helloOf(next)!;
  expect(hello.partial?.conversations ?? [], "no bucket goes whole").toEqual([]);
  expect(Object.keys(hello.rows?.conversations ?? {}), "the new room's bucket goes as rows").toContain(String(bucketOf(room)));
  expect(hello.conversations.map(row => row.id), "the room's row comes").toContain(room);
  // The load names the sidebar, agents and times it kept with the mark (hello-keep.ts `KeptMark`), and gets back only what differs.
  const url = new URL(next.url).searchParams;
  for (const param of ["sd", "ae", "te"]) expect(url.get(param), `the load names ${param}`).toMatch(/^[0-9a-f]+$/);
  onlyDiffering(hello, url);
  await page.waitForTimeout(1_000);
  expect(next.sent.filter(text => text.includes('"type":"buckets"')), "every bucket's digest matched").toEqual([]);
  const nav = page.getByRole("navigation", { name: "Conversations" });
  await expect(nav).toBeVisible();
  await expect(nav.getByRole("link", { name: new RegExp(`hello-load-`) }).first(), "the sidebar shows the new room").toBeVisible();
});
