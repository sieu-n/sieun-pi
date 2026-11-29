import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { EVENTS_HEADER, holdsEvents, olderMark, type EventsSent } from "../../web/src/lib/api/shared/event-marks.ts";
import { tag } from "./helpers.ts";

/**
 * The lists a load reads before its live socket joins, and what the page does with each at the socket's hello. On 11-29 a load of #/agents
 * on live :5184 read each of these five twice within 0.2 s, over HTTP and again over the socket at its open or hello, and a socket that
 * opened again within 3 min made a third read (~/work/p431-lists-twice/before-agents.json). Each answer now names the server's count of
 * sent events and the hello names the count at the last event of each type, so the page reads again only an answer that missed one
 * (web/src/lib/api/shared/event-marks.ts).
 */

/** Each list with the event types that change the page's copy of it (client.ts `Read.fed`, later.svelte.ts, owner-settings.svelte.ts). */
const LISTS: Record<string, string[]> = {
  "/api/later": ["later", "later_due"],
  "/api/owner-settings": ["owner_settings"],
  "/api/rooms": ["room"],
  "/api/models": [],
  "/api/agents?archived=1": [],
};

type Load = {
  /** The event count each list's HTTP answer named. */
  marks: Map<string, string | undefined>;
  http: string[];
  socket: string[];
  /** Lets the page's live socket reach the server, and resolves with its hello's event counts. */
  join: () => Promise<EventsSent | undefined>;
};

/**
 * Loads #/agents with its live socket held back until every list's HTTP answer landed, as on a link where the socket's connection takes
 * longer than a read on the page's open one, and notes each read of the lists over HTTP and over the socket.
 */
async function load(page: Page): Promise<Load> {
  const marks = new Map<string, string | undefined>();
  const http: string[] = [];
  const socket: string[] = [];
  page.on("response", (response) => {
    const url = new URL(response.url());
    const path = url.pathname + url.search;
    if (response.request().method() !== "GET" || !(path in LISTS)) return;
    http.push(path);
    marks.set(path, response.headers()[EVENTS_HEADER]);
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let greeted = (_events: EventsSent | undefined) => {};
  const hello = new Promise<EventsSent | undefined>((resolve) => (greeted = resolve));
  await page.routeWebSocket(/\/api\/live/, async (ws) => {
    await held;
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      try {
        const sent = JSON.parse(String(message)) as { type: string; path?: string };
        if (sent.type === "read" && sent.path !== undefined && sent.path in LISTS) socket.push(sent.path);
      } catch {}
      server.send(message);
    });
    server.onMessage((message) => {
      const text = String(message);
      if (text.startsWith('{"type":"hello"')) greeted((JSON.parse(text) as { events?: EventsSent }).events);
      ws.send(message);
    });
  });
  const landed = Promise.all(Object.keys(LISTS).map((path) => page.waitForResponse((r) => new URL(r.url()).pathname + new URL(r.url()).search === path)));
  await page.goto("/#/agents");
  await landed;
  return { marks, http, socket, join: () => (release(), hello) };
}

const count = (seen: string[], path: string): number => seen.filter((p) => p === path).length;

test("a page load reads each of its lists once, with no second read at its first socket's hello", async ({ page }) => {
  const seen = await load(page);
  const events = await seen.join();
  await page.waitForTimeout(1500);
  for (const [path, types] of Object.entries(LISTS)) {
    expect(seen.marks.get(path), `${path} names the server's event count`).toMatch(/^[0-9a-f]{8}:\d+$/);
    expect(count(seen.http, path), `${path} over HTTP`).toBe(1);
    // The fixture server is shared: another spec's write between this page's read and its socket's join is an event the answer missed.
    expect(count(seen.socket, path), `${path} over the socket`).toBe(holdsEvents(seen.marks.get(path), events, types) ? 0 : 1);
  }
});

test("a list that changed before the first socket joined is read again at its hello, and no other", async ({ page, request }) => {
  const seen = await load(page);
  // A test room and a save of its post: both count as a `room` and a `later` event, and the socket has not joined to get them.
  const made = (await (await request.post("/api/rooms", { data: { name: `first-socket-${tag()}`, kind: "channel", test: true } })).json()) as { id: string };
  const sent = (await (await request.post(`/api/c/${made.id}/send`, { data: { text: "a post saved before the socket joined", requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
  expect((await request.post("/api/later", { data: { room: made.id, post: sent.item.id } })).ok()).toBe(true);
  await seen.join();
  await expect.poll(() => count(seen.socket, "/api/rooms")).toBe(1);
  await expect.poll(() => count(seen.socket, "/api/later")).toBe(1);
  await page.waitForTimeout(1000);
  expect(count(seen.socket, "/api/rooms")).toBe(1);
  expect(count(seen.socket, "/api/later")).toBe(1);
  expect(count(seen.socket, "/api/models")).toBe(0);
  expect(count(seen.socket, "/api/agents?archived=1")).toBe(0);
  await request.delete(`/api/later/${encodeURIComponent(`${made.id}:${sent.item.id}`)}`);
  await request.patch(`/api/c/${made.id}`, { data: { archived: true } });
});

type RoomLoad = {
  /** The event count that holds for both of the room's HTTP answers, its items and its header, whose reads share one wait. */
  mark: () => string | undefined;
  /** How many times the page read the room's header over HTTP and over the socket. */
  http: () => number;
  socket: () => Promise<number>;
  /** Lets the page's live socket connect, and resolves with its hello's event counts. */
  join: () => Promise<EventsSent | undefined>;
};
type HeldLive = { reads: string[]; hello?: { events?: EventsSent }; join: () => void };
declare global {
  interface Window {
    heldLive: HeldLive;
  }
}

/** Whether IndexedDB holds the room's page for the next load (page-db.ts). */
const keepsRoom = (page: Page, room: string) =>
  page.evaluate(
    (key) =>
      new Promise<boolean>((resolve, reject) => {
        const request = indexedDB.open("chat.pages");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const kept = request.result.transaction("pages").objectStore("pages").get(["timeline", key]);
          kept.onerror = () => reject(kept.error);
          kept.onsuccess = () => (request.result.close(), resolve(kept.result !== undefined));
        };
      }),
    room,
  );

/**
 * Reloads a page that keeps the room, as a release does, with the new page's live socket connecting only after the room's items and
 * header answers landed over HTTP, as on the owner's link, where the socket's new connection takes two round trips more than a read on
 * the page's open one. The reloaded page draws the room from its kept page and reads both behind it. A routed socket opens on the page
 * at once, before the room's view mounts, so the page's WebSocket itself waits here.
 */
async function loadRoom(page: Page, room: string): Promise<RoomLoad> {
  await page.goto(`/#/c/${room}`);
  await page.locator("section.conversation [data-message-id]").first().waitFor();
  await expect.poll(() => keepsRoom(page, room)).toBe(true);
  await page.addInitScript(() => {
    const Real = WebSocket;
    let join = () => {};
    const joined = new Promise<void>((resolve) => (join = resolve));
    const held: HeldLive = { reads: [], join };
    window.heldLive = held;
    class Held {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      private real: WebSocket | undefined;
      constructor(url: string | URL) {
        void joined.then(() => {
          if (this.readyState === 3) return;
          const real = (this.real = new Real(url));
          real.onopen = (event) => ((this.readyState = 1), this.onopen?.(event));
          real.onmessage = (event) => {
            if (String(event.data).startsWith('{"type":"hello"')) held.hello = JSON.parse(String(event.data)) as { events?: EventsSent };
            this.onmessage?.(event);
          };
          real.onclose = (event) => ((this.readyState = 3), this.onclose?.(event));
        });
      }
      send(data: string): void {
        const sent = JSON.parse(data) as { type: string; path?: string };
        if (sent.type === "read" && sent.path !== undefined) held.reads.push(sent.path);
        this.real?.send(data);
      }
      close(): void {
        this.readyState = 3;
        this.real?.close();
      }
    }
    (window as unknown as { WebSocket: unknown }).WebSocket = Held;
  });
  const header = `/api/c/${room}`;
  const marks: (string | undefined)[] = [];
  let http = 0;
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (response.request().method() !== "GET" || (path !== header && path !== `${header}/items`)) return;
    marks.push(response.headers()[EVENTS_HEADER]);
    if (path === header) http += 1;
  });
  const landed = Promise.all([header, `${header}/items`].map((path) => page.waitForResponse((r) => new URL(r.url()).pathname === path)));
  await page.reload();
  await landed;
  await page.locator("section.conversation [data-message-id]").first().waitFor();
  return {
    mark: () => marks.reduce((older, mark) => olderMark(older, mark)),
    http: () => http,
    socket: () => page.evaluate((path) => window.heldLive.reads.filter((read) => read === path).length, header),
    join: async () => {
      await page.evaluate(() => window.heldLive.join());
      await expect.poll(() => page.evaluate(() => window.heldLive.hello !== undefined)).toBe(true);
      return page.evaluate(() => window.heldLive.hello?.events);
    },
  };
}

/** A walk's test room with one post, which no other spec changes. */
async function testRoom(request: APIRequestContext): Promise<string> {
  const made = (await (await request.post("/api/rooms", { data: { name: `first-socket-room-${tag()}`, kind: "channel", members: [], test: true } })).json()) as { id: string };
  expect((await request.post(`/api/c/${made.id}/send`, { data: { text: "a post before the page loads", requestId: crypto.randomUUID() } })).ok()).toBe(true);
  return made.id;
}

// Until 11-29 each load read the open room's header over HTTP and again over the socket about 240 ms later (stores.svelte.ts `Timeline.settle`).
test("a reload reads the open room's header once, with no second read at its first socket's hello", async ({ page, request }) => {
  const room = await testRoom(request);
  const seen = await loadRoom(page, room);
  const events = await seen.join();
  await page.waitForTimeout(1500);
  expect(seen.http()).toBe(1);
  // The fixture server is shared: another spec's room change between this page's read and its socket's join is an event the answer missed.
  expect(await seen.socket()).toBe(holdsEvents(seen.mark(), events, ["room"]) ? 0 : 1);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});

test("a room renamed before the first socket joined shows its new name once the socket's hello came, from one read of its header", async ({ page, request }) => {
  const room = await testRoom(request);
  const seen = await loadRoom(page, room);
  const name = `renamed-${tag()}`;
  expect((await request.patch(`/api/c/${room}`, { data: { name } })).ok()).toBe(true);
  await seen.join();
  await expect(page.locator("section.conversation")).toContainText(name);
  await page.waitForTimeout(1000);
  expect(await seen.socket()).toBe(1);
  expect(seen.http()).toBe(1);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
