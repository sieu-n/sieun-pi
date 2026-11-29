import { expect, test, type Page } from "@playwright/test";
import { EVENTS_HEADER, holdsEvents, type EventsSent } from "../../web/src/lib/api/shared/event-marks.ts";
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
