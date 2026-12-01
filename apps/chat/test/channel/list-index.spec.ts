import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";
import { wholeHello } from "./whole-hello.ts";

/**
 * An event that changes one row of the jobs or conversations list builds no Map of the whole list. Under a shot of his Mac's memory
 * panel the owner asked "why so fucking fat" (#sw-factory-build p267, 11-30). Until 12-01 the page kept each list's rows by id as a Map
 * it built from the whole list after every change (stores.svelte.ts `indexBy`). A page of live :5184 that nobody touched built 105 to
 * 110 Maps of 6,770 rows a minute, about 1 MB each in WebKit, at 68 `job`, 72 `conversation`, 70 `times` and 35 `status` events a minute
 * (~/work/p466-mac-memory/webkit, run p466wk-e2). The Map is now one object that takes each change by its ids
 * (web/src/lib/api/indexed-list.svelte.ts).
 *
 * The proxy gives the page lists of the live size, as list-burst.spec.ts does. The page then takes 25 rounds of a `job`, a
 * `conversation`, a `times` and a `status` event on its live socket, 50 ms apart so each gets a build of the lists of its own, then two
 * new jobs and one that leaves. A Map counts as built when it is made from 1,000 or more entries or grows to 1,000.
 *
 * A build of a list also grew its array by push until 12-02, a block at each step of the growth: a page of live :5184 that nobody
 * touched did that 37 times a minute (run p466wk-push). The same events must grow no array by push past 1,000 entries.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };
type Feed = { socket?: WebSocket; maps: number; pushed: number };

const ROWS = 5000;
const ROUNDS = 25;

test("100 job, conversation, times and status events into lists of 5,000 rows build no Map of the list", async ({ page, request }) => {
  test.setTimeout(90_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `list-index-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post", requestId: crypto.randomUUID() } });

  const state: { agent?: Agent } = {};
  const id = (n: number) => `0f1e9998-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  const job = (n: number, agent: Agent): Row => ({
    id: id(n), kind: "job", name: `index job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
    thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
    agent: { id: agent.id, name: agent.name },
  });
  const conversation = (n: number, agent: Agent): Row => ({
    id: id(n), kind: "job", name: `index job ${n}`, status: "idle", archived: false, lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
  });
  const rows = Array.from({ length: ROWS }, (_, n) => n);
  const padded = (list: Row[], sent: number[] | undefined, row: (n: number) => Row): Row[] => [...list, ...rows.filter((n) => !sent || sent.includes(bucketOf(id(n)))).map(row)];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage(wholeHello(server, (text) => {
      const event = JSON.parse(text) as Json;
      if (event.type !== "hello") return ws.send(text);
      const hello = event as Hello;
      state.agent ??= hello.agents.find((agent) => !agent.archived);
      if (!state.agent) return ws.send(text);
      const jobs = padded(hello.jobs, hello.partial?.jobs, (n) => job(n, state.agent!));
      const conversations = padded(hello.conversations, hello.partial?.conversations, (n) => conversation(n, state.agent!));
      ws.send(JSON.stringify({ ...hello, jobs, conversations }));
    }));
  });

  await page.addInitScript(() => {
    const feed: Feed = { maps: 0, pushed: 0 };
    (window as unknown as { listIndex: Feed }).listIndex = feed;
    // `new Map(entries)` fills the Map through `set` too, and a subclass such as Svelte's map has a `size` of its own.
    const sizeOf = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
    const put = Map.prototype.set;
    Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      const before = sizeOf.call(this) as number;
      put.call(this, key, value);
      if (before === 999 && sizeOf.call(this) === 1000) feed.maps++;
      return this;
    };
    // An array pushed past 1,000 entries: the engine gave it a block at each step of its growth (list-burst.ts `apply` until 12-02).
    const push = Array.prototype.push;
    Array.prototype.push = function (this: unknown[], ...rows: unknown[]) {
      const before = this.length;
      const length = push.apply(this, rows);
      if (before < 1000 && length >= 1000) feed.pushed++;
      return length;
    };
    const Real = WebSocket;
    (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === "/api/live") feed.socket = this;
      }
    };
  });
  await page.goto(`/#/c/${room}`);
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible();
  await expect.poll(() => state.agent, "the hello lists an agent").toBeTruthy();
  // The room's own view reads none of the padded lists, so nothing on it says they landed: the hello's own tasks get this long.
  await page.waitForTimeout(1500);
  const agent = state.agent!;

  const frames: Json[] = [];
  for (let n = 0; n < ROUNDS; n++) {
    frames.push({ type: "job", job: { ...job(n, agent), preview: `round ${n}` } });
    frames.push({ type: "conversation", conversation: { ...conversation(n, agent), preview: `round ${n}` } });
    frames.push({ type: "times", at: 1_796_000_000_000 + n, ids: [id(n + 1000)] });
    frames.push({ type: "status", conversation: id(n + 2000), status: "working" });
  }
  for (const n of [ROWS, ROWS + 1]) frames.push({ type: "job", job: job(n, agent) });
  frames.push({ type: "job_removed", id: id(0) });

  const built = await page.evaluate(async (list) => {
    const feed = (window as unknown as { listIndex: Feed }).listIndex;
    const before = { maps: feed.maps, pushed: feed.pushed };
    for (const frame of list) {
      feed.socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { maps: feed.maps - before.maps, pushed: feed.pushed - before.pushed };
  }, frames.map((frame) => JSON.stringify(frame)));
  console.log(`list-index: ${frames.length} events into lists of ${ROWS} rows built ${built.maps} Maps of 1,000 or more entries and grew ${built.pushed} arrays by push past 1,000 entries`);
  expect(built.maps, `Maps of 1,000 or more entries built by ${frames.length} events`).toBe(0);
  // Each event here gets a build of the lists of its own, and no build grows its list by push.
  expect(built.pushed, `arrays grown by push past 1,000 entries by ${frames.length} events`).toBe(0);

  // The events are in the lists: the agent's card counts its jobs with the two new ones and without the one that left, and the 25 that work.
  await page.goto("/#/agents");
  const card = page.locator(`[role="gridcell"][data-agent-id="${agent.id}"]`);
  await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/);
  const text = (await card.locator("[data-jobs]").innerText()).replace(/,/g, "");
  const own = await page.evaluate(async (agentId) => {
    const list = ((await (await fetch("/api/jobs")).json()) as { archived: boolean; status: string; agent?: { id: string } }[]).filter((row) => !row.archived && row.agent?.id === agentId);
    return { jobs: list.length, working: list.filter((row) => row.status === "working").length };
  }, agent.id);
  expect(Number(text.match(/^\d+/)![0]) - own.jobs, `the events' jobs on the card "${text}"`).toBe(ROWS + 2 - 1);
  expect(Number(text.match(/(\d+) working/)?.[1] ?? 0) - own.working, `the jobs that work on the card "${text}"`).toBe(ROUNDS);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
