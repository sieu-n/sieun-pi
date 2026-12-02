import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";
import { wholeHello } from "./whole-hello.ts";

/**
 * An agent, status or times event of an agent walks no job for the page's away threads. Under a shot of his Mac's memory panel the owner
 * asked "why so fucking fat" (#sw-factory-build p267, 11-30). Until 12-02 the page built its map of away threads from the agents and
 * every job each time either list changed (stores.svelte.ts `awayThreads`), and the agents change at each such event: a page of live
 * :5184 that nobody touched walked its 5,604 jobs 37 times a minute for it (~/work/p466-mac-memory/webkit/left.md, run p466wk-who). The
 * jobs' part of the map now keeps itself by the jobs that change (web/src/lib/api/away-threads.ts).
 *
 * The proxy gives the page a jobs list of 5,000 more rows, as list-index.spec.ts does, with a room open, whose view reads its thread's
 * away box. The page then takes 34 agent, 33 status and 33 times events of one agent on its live socket, 50 ms apart. A pass counts
 * when a `for ... of` starts over the jobs list, an array of 1,000 or more job rows. These events change no job, so no list build or
 * other index of the jobs runs either.
 *
 * The page's keep of its hello lists (stores.svelte.ts `keepHeld`, 30 s after list events, and the idle slices that put a hello's buckets
 * in IndexedDB) walks the jobs to split them into buckets (hello-keep.ts `HeldList.bucket`, `heldNow` under `heldCurrent`). At a box
 * load of 400 to 600 on 12-02 that walk fell inside the events' window and counted 7, 0 and 1 passes in three runs, so a pass under one
 * of those two methods is not counted. Neither is a pass made by `Burst.apply` itself, a build of the list for a job event the fixture
 * server sent into the window (1 of 5 runs at load 436). A walk in the away threads' own code (away-threads.ts, stores.svelte.ts
 * `awayAgents`) still counts, also when a list build calls it.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Agent = Row & { name: string; avatar: unknown; host: string; archived: boolean; thread: string };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[] } };
type Feed = { socket?: WebSocket; passes: number; kept: number; built: number; stacks: string[] };

const ROWS = 5000;

test("100 agent, status and times events of an agent walk no job for the away threads, on a list of 5,000 jobs", async ({ page, request }) => {
  test.setTimeout(90_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `away-threads-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post", requestId: crypto.randomUUID() } });

  const state: { agent?: Agent } = {};
  const id = (n: number) => `0f1e9996-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  const job = (n: number, agent: Agent): Row => ({
    id: id(n), kind: "job", name: `away job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
    thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
    agent: { id: agent.id, name: agent.name },
  });
  const rows = Array.from({ length: ROWS }, (_, n) => n);
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage(wholeHello(server, (text) => {
      const event = JSON.parse(text) as Json;
      if (event.type !== "hello") return ws.send(text);
      const hello = event as Hello;
      state.agent ??= hello.agents.find((agent) => !agent.archived);
      if (!state.agent) return ws.send(text);
      const sent = hello.partial?.jobs;
      const jobs = [...hello.jobs, ...rows.filter((n) => !sent || sent.includes(bucketOf(id(n)))).map((n) => job(n, state.agent!))];
      ws.send(JSON.stringify({ ...hello, jobs }));
    }));
  });

  await page.addInitScript(() => {
    const feed: Feed = { passes: 0, kept: 0, built: 0, stacks: [] };
    (window as unknown as { awayThreads: Feed }).awayThreads = feed;
    const iterate = Array.prototype[Symbol.iterator];
    // The build keeps method names, so the keep's walk shows as `<class>.bucket` or `<class>.heldCurrent` in the stack.
    Error.stackTraceLimit = 40;
    const counted = function (this: unknown[]) {
      const first = this.length >= 1000 ? (this[0] as Record<string, unknown> | undefined) : undefined;
      if (first && typeof first === "object" && first.kind === "job" && "host" in first && "agent" in first) {
        const stack = new Error().stack ?? "";
        const caller = stack.split("\n")[2] ?? "";
        if (/[. ](bucket|heldCurrent) \(/.test(stack)) feed.kept++;
        // A build of the list (list-burst.ts `Burst.apply`) for a job event the fixture server sent into the window.
        else if (/[. ]apply \(/.test(caller)) feed.built++;
        else {
          feed.passes++;
          feed.stacks.push(stack.split("\n").slice(2, 12).map((line) => line.trim().replace(/\(.*\/assets\//, "(")).join(" < "));
        }
      }
      return iterate.call(this);
    };
    Array.prototype[Symbol.iterator] = counted;
    Array.prototype.values = counted;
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
  for (let n = 0; n < 34; n++) frames.push({ type: "agent", agent: { ...agent, preview: `round ${n}` } });
  // A working or failed turn of its own sets the agent's status without a look at its jobs (agent-status.ts).
  for (let n = 0; n < 33; n++) frames.push({ type: "status", conversation: agent.thread, status: n % 2 ? "failed" : "working" });
  for (let n = 0; n < 33; n++) frames.push({ type: "times", at: 1_796_000_000_000 + n, ids: [agent.id] });
  const counts = await page.evaluate(async (list) => {
    const feed = (window as unknown as { awayThreads: Feed }).awayThreads;
    const before = { passes: feed.passes, kept: feed.kept, built: feed.built, stacks: feed.stacks.length };
    for (const frame of list) {
      feed.socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return { passes: feed.passes - before.passes, kept: feed.kept - before.kept, built: feed.built - before.built, stacks: feed.stacks.slice(before.stacks, before.stacks + 3) };
  }, frames.map((frame) => JSON.stringify(frame)));
  console.log(`away-threads: ${frames.length} agent, status and times events made ${counts.passes} passes over a jobs list of ${ROWS}+ rows; the keep made ${counts.kept} and list builds ${counts.built}`);
  const passes = counts.passes;
  expect(passes, `passes over the jobs list made by ${frames.length} agent, status and times events, the first from ${counts.stacks.join(" | ")}`).toBe(0);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
