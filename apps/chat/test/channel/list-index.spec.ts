import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { fakeLive } from "../fake-live.ts";
import { tag } from "./helpers.ts";

/**
 * An event that changes one row of the jobs or conversations list builds no Map of the whole list. Under a shot of his Mac's memory
 * panel the owner asked "why so fucking fat" (#sw-factory-build p267, 11-30). Until 12-01 the page kept each list's rows by id as a Map
 * it built from the whole list after every change (stores.svelte.ts `indexBy`). A page of live :5184 that nobody touched built 105 to
 * 110 Maps of 6,770 rows a minute, about 1 MB each in WebKit, at 68 `job`, 72 `conversation`, 70 `times` and 35 `status` events a minute
 * (~/work/p466-mac-memory/webkit, run p466wk-e2). The Map is now one object that takes each change by its ids
 * (web/src/lib/api/indexed-list.svelte.ts).
 *
 * The socket stand-in (test/fake-live.ts) gives the page lists of the live size, as list-burst.spec.ts does. The page then takes 25
 * rounds of a `job`, a `conversation`, a `times` and a `status` event on its live socket, 50 ms apart so each gets a build of the lists
 * of its own, then two new jobs and one that leaves. A Map counts as built when it is made from 1,000 or more entries or grows to 1,000 while the page takes no hello.
 *
 * A build of a list also grew its array by push until 12-02, a block at each step of the growth: a page of live :5184 that nobody
 * touched did that 37 times a minute (run p466wk-push). The same events must grow no array by push past 1,000 entries.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };
type Rows = { id: (n: number) => string; job: (n: number, agent: Agent) => Row; conversation: (n: number, agent: Agent) => Row };
type Feed = { socket?: WebSocket; maps: number; pushed: number; hellos: number; inHello: boolean; agent?: Agent; own?: { jobs: number; working: number }; rows: Rows };

const ROWS = 5000;
const ROUNDS = 25;

test("100 job, conversation, times and status events into lists of 5,000 rows build no Map of the list", async ({ page, request }) => {
  test.setTimeout(180_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `list-index-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post", requestId: crypto.randomUUID() } });

  // The rows and the hello's change run in the page (test/fake-live.ts), so the rows are built there and the buckets come from here.
  const id = (n: number) => `0f1e9998-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  const buckets = Array.from({ length: ROWS }, (_, n) => bucketOf(id(n)));
  await fakeLive(page, {
    whole: true,
    arg: { buckets },
    fromServer: (text, _socket, { buckets }) => {
      const feed = (window as unknown as { listIndex: Feed }).listIndex;
      // An agent's card counts its jobs from the agent's `jobCount` when the server sends one (agents-model.ts `jobCounts`), so the change
      // takes it off this agent and the card counts the jobs in the page's list.
      const listCounted = ({ jobCount: _count, ...agent }: Agent & { jobCount?: number }): Agent => agent;
      const event = JSON.parse(text) as Json;
      if (event.type === "agent" && (event.agent as Agent).id === feed.agent?.id) return JSON.stringify({ ...event, agent: listCounted(event.agent as Agent) });
      if (event.type !== "hello") return text;
      const hello = event as Hello;
      // An agent with no job in the hello, so no job of the server's own changes its card while the spec runs.
      feed.agent ??= hello.agents.find((agent) => !agent.archived && !(agent as { test?: true }).test && !hello.jobs.some((row) => (row.agent as { id?: string } | undefined)?.id === agent.id));
      if (!feed.agent) return text;
      const agent = feed.agent;
      const own = hello.jobs.filter((row) => !row.archived && (row.agent as { id?: string } | undefined)?.id === agent.id);
      feed.own = { jobs: own.length, working: own.filter((row) => row.status === "working").length };
      const padded = (list: Row[], sent: number[] | undefined, row: (n: number, agent: Agent) => Row): Row[] =>
        [...list, ...buckets.flatMap((bucket, n) => (!sent || sent.includes(bucket) ? [row(n, agent)] : []))];
      const jobs = padded(hello.jobs, hello.partial?.jobs, feed.rows.job);
      const conversations = padded(hello.conversations, hello.partial?.conversations, feed.rows.conversation);
      const agents = hello.agents.map((one) => (one.id === agent.id ? listCounted(one) : one));
      return JSON.stringify({ ...hello, agents, jobs, conversations });
    },
  });

  await page.addInitScript(() => {
    const id = (n: number) => `0f1e9998-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
    const job = (n: number, agent: Agent): Row => ({
      id: id(n), kind: "job", name: `index job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
      thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
      agent: { id: agent.id, name: agent.name },
    });
    const conversation = (n: number, agent: Agent): Row => ({
      id: id(n), kind: "job", name: `index job ${n}`, status: "idle", archived: false, lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
    });
    const feed: Feed = { maps: 0, pushed: 0, hellos: 0, inHello: false, rows: { id, job, conversation } };
    (window as unknown as { listIndex: Feed }).listIndex = feed;
    // `new Map(entries)` fills the Map through `set` too, and a subclass such as Svelte's map has a `size` of its own.
    const sizeOf = Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!;
    const put = Map.prototype.set;
    Map.prototype.set = function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      const before = sizeOf.call(this) as number;
      put.call(this, key, value);
      if (before === 999 && sizeOf.call(this) === 1000 && !feed.inHello) feed.maps++;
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
      // A hello replaces the whole lists, so the Maps it builds while the page takes it are no event's. The hello of 5,000 rows may
      // reach the page late on a busy box, so the count leaves them out instead of waiting a fixed time for it.
      set onmessage(listener: ((event: MessageEvent) => void) | null) {
        super.onmessage = !listener ? null : (event: MessageEvent) => {
          const hello = typeof event.data === "string" && event.data.startsWith('{"type":"hello"');
          feed.inHello = hello;
          try {
            listener.call(this, event);
          } finally {
            feed.inHello = false;
            if (hello) feed.hellos++;
          }
        };
      }
      get onmessage() {
        return super.onmessage;
      }
    };
  });
  await page.goto(`/#/c/${room}`);
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => page.evaluate(() => (window as unknown as { listIndex: Feed }).listIndex.agent), { message: "the hello lists an agent", timeout: 30_000 }).toBeTruthy();
  // The room's own view reads none of the padded lists, so the page's hello count says they landed. Playwright took over 5 s to hand
  // the page this hello through a route at box load 300 (12-05), and the hello's own idle tasks run before the events.
  await expect.poll(() => page.evaluate(() => (window as unknown as { listIndex: Feed }).listIndex.hellos), { message: "the page took the hello", timeout: 30_000 }).toBeGreaterThan(0);
  await page.evaluate(() => new Promise((resolve) => requestIdleCallback(() => requestIdleCallback(resolve))));
  const agent = (await page.evaluate(() => (window as unknown as { listIndex: Feed }).listIndex.agent))!;

  const built = await page.evaluate(async ({ rounds, rows }) => {
    const feed = (window as unknown as { listIndex: Feed }).listIndex;
    const { id, job, conversation } = feed.rows;
    const agent = feed.agent!;
    const frames: Json[] = [];
    for (let n = 0; n < rounds; n++) {
      frames.push({ type: "job", job: { ...job(n, agent), preview: `round ${n}` } });
      frames.push({ type: "conversation", conversation: { ...conversation(n, agent), preview: `round ${n}` } });
      frames.push({ type: "times", at: 1_796_000_000_000 + n, ids: [id(n + 1000)] });
      frames.push({ type: "status", conversation: id(n + 2000), status: "working" });
    }
    for (const n of [rows, rows + 1]) frames.push({ type: "job", job: job(n, agent) });
    frames.push({ type: "job_removed", id: id(0) });
    const before = { maps: feed.maps, pushed: feed.pushed };
    for (const frame of frames) {
      feed.socket!.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { frames: frames.length, maps: feed.maps - before.maps, pushed: feed.pushed - before.pushed };
  }, { rounds: ROUNDS, rows: ROWS });
  console.log(`list-index: ${built.frames} events into lists of ${ROWS} rows built ${built.maps} Maps of 1,000 or more entries and grew ${built.pushed} arrays by push past 1,000 entries`);
  expect(built.maps, `Maps of 1,000 or more entries built by ${built.frames} events`).toBe(0);
  // Each event here gets a build of the lists of its own, and no build grows its list by push.
  expect(built.pushed, `arrays grown by push past 1,000 entries by ${built.frames} events`).toBe(0);

  // The events are in the lists: the agent's card counts its jobs with the two new ones and without the one that left, and the 25 that work.
  await page.goto("/#/agents");
  const card = page.locator(`[role="gridcell"][data-agent-id="${agent.id}"]`);
  await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/, { timeout: 15_000 });
  const text = (await card.locator("[data-jobs]").innerText()).replace(/,/g, "");
  const own = (await page.evaluate(() => (window as unknown as { listIndex: Feed }).listIndex.own))!;
  expect(Number(text.match(/^\d+/)![0]) - own.jobs, `the events' jobs on the card "${text}"`).toBe(ROWS + 2 - 1);
  expect(Number(text.match(/(\d+) working/)?.[1] ?? 0) - own.working, `the jobs that work on the card "${text}"`).toBe(ROUNDS);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
