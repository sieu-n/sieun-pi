import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";
import { wholeHello } from "./whole-hello.ts";

/**
 * A burst of `job` and `conversation` events must not hold back the room the page has open. Until 11-29 the page built its whole jobs or
 * conversations list at each such event (stores.svelte.ts `Global`). After a release hand-over that day a new chat server sent each open
 * page 5,721 `job` and 5,889 `conversation` events in 40 s, into lists of 5,270 and 5,749 rows: a reply posted to the page's open room
 * was not on the screen 5 s after it came, and the kept pages a reload draws from lacked it (~/work/d2-reload-open/summary.md, live-1).
 * The page now holds a burst's rows and builds each list once a frame (web/src/lib/api/list-burst.ts).
 *
 * The proxy gives the page lists of the live size and holds the post's own event back. The page then takes 1,000 job and 1,000
 * conversation events on its live socket with that event in their middle, each in a task of its own and all queued at once, as a socket
 * delivers what one read brought. Playwright's routed socket passes a frame in about 1.3 ms, so a burst sent through it reaches the page
 * over 2.7 s and holds nothing back.
 *
 * The checks count work, not ms. Until 12-05 the post had to show within 200 ms of the burst's first event, and at box load 335 to 460 it
 * showed after 737, 66 and 211 ms in three runs alone on release 8f4d0e4, with no change to the page since 11-29: the burst's events
 * cost the starved page that long one by one. One build per event makes a list of 1,000 or more rows at each `job` and `conversation`
 * event, so the spec counts those lists, and it counts the events the page took before the post showed.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Burst = {
  socket?: WebSocket; began?: number; ended?: number; shownAt?: number; counting: boolean; lists: number; taken: number; takenAtShown?: number;
  run: (frames: string[], post: string) => void;
};
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean; jobCount?: number };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };

/** The rows of the lists of live :5184 on 11-29: 5,270 jobs and 5,749 conversations. */
const ROWS = 5000;
const EVENTS = 1000;
/**
 * The most lists of 1,000 or more rows the burst may make. With the burst held the page builds both lists once every `LIST_BUILD_GAP_MS`
 * (100 ms) while the events keep coming; one build per event makes at least one such list at each of the 2,005 events. On 12-05 at box
 * load 450 to 650 the page made 2 to 20 in 8 runs, and 2,004 in both runs with `settleSoon` changed to build at each event.
 */
const LISTS = 500;
/** The events the page may take after the post's own before the post shows: the post goes on the screen in the task of its event. */
const LATER_EVENTS = 20;

test("a post to the open room that comes inside a burst of 1,000 job and 1,000 conversation events shows before the rest of the burst, with a few list builds", async ({ page, request }) => {
  test.setTimeout(180_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `list-burst-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post before the burst", requestId: crypto.randomUUID() } });

  const state: { agent?: Agent; holding: boolean; held: string[] } = { holding: false, held: [] };
  const id = (n: number) => `0f1e9999-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  // A job that ended, of the first agent the hello lists, as the list's row and as its conversation's (web/src/lib/api/types.ts).
  const job = (n: number, agent: Agent): Row => ({
    id: id(n), kind: "job", name: `burst job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
    thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
    agent: { id: agent.id, name: agent.name },
  });
  const conversation = (n: number, agent: Agent): Row => ({
    id: id(n), kind: "job", name: `burst job ${n}`, status: "idle", archived: false, lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
  });
  const rows = Array.from({ length: ROWS }, (_, n) => n);
  /** The hello's list with the padding rows: all of them, or those of the buckets a hello to a page that holds lists sends again. */
  const padded = (list: Row[], sent: number[] | undefined, row: (n: number) => Row): Row[] => [...list, ...rows.filter((n) => !sent || sent.includes(bucketOf(id(n)))).map(row)];
  await page.routeWebSocket(/\/api\/live/, (ws) => {
    const server = ws.connectToServer();
    // The proxy answers the page's ping itself, and the server's pong follows. The page drops a socket whose pong takes 1.5 s
    // (web/src/lib/api/live.svelte.ts `tick`), and at box load 450 to 600 on 12-05 the fixture server took that long: a socket the page
    // dropped after the burst got a new hello whose padding put back the job the burst removed, and one dropped before the burst took none.
    ws.onMessage((message) => {
      if (String(message) === '{"type":"ping"}') ws.send('{"type":"pong"}');
      server.send(message);
    });
    server.onMessage(wholeHello(server, (text) => {
      const event = JSON.parse(text) as Json;
      // Since ab6ed0e5c (12-04) an agent's card counts its jobs from the agent's `jobCount`, which the server counts without the padding
      // rows. The proxy drops it, so the card counts the page's own list again.
      if (event.type === "agent") return ws.send(JSON.stringify({ ...event, agent: { ...(event.agent as Agent), jobCount: undefined } }));
      if (event.type === "hello") {
        const hello = { ...(event as Hello), agents: (event as Hello).agents.map((agent) => ({ ...agent, jobCount: undefined })) };
        state.agent ??= hello.agents.find((agent) => !agent.archived);
        if (!state.agent) return ws.send(JSON.stringify(hello));
        const jobs = padded(hello.jobs, hello.partial?.jobs, (n) => job(n, state.agent!));
        const conversations = padded(hello.conversations, hello.partial?.conversations, (n) => conversation(n, state.agent!));
        return ws.send(JSON.stringify({ ...hello, jobs, conversations }));
      }
      if (state.holding && (event.type === "items" || event.type === "items_delta") && event.conversation === room) return void state.held.push(text);
      ws.send(text);
    }));
  });

  await page.addInitScript((PADDED) => {
    const Real = WebSocket;
    const burst: Burst = {
      counting: false,
      lists: 0,
      taken: 0,
      run(frames, post) {
        const look = () => {
          if (burst.shownAt !== undefined || !document.querySelector(`section.conversation [data-message-id="${post}"]`)) return;
          burst.shownAt = Date.now();
          burst.takenAtShown = burst.taken;
        };
        new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
        const next = new MessageChannel();
        next.port1.onmessage = () => {
          burst.socket!.dispatchEvent(new MessageEvent("message", { data: frames[burst.taken++] }));
          if (burst.taken < frames.length) next.port2.postMessage(0);
          else {
            burst.ended = Date.now();
            burst.counting = false;
          }
        };
        burst.began = Date.now();
        burst.counting = true;
        next.port2.postMessage(0);
      },
    };
    // A list of 1,000 or more rows made while the burst comes in, the way test/channel/status-burst.spec.ts counts them: by `map`,
    // `filter`, a `push` past 1,000, or `Array(n)` at a list's length (list-burst.ts `apply`).
    const made = (length: number) => { if (burst.counting && length >= 1000) burst.lists++; };
    for (const name of ["map", "filter"] as const) {
      const native = Array.prototype[name] as (...args: unknown[]) => unknown[];
      (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
        const out = native.apply(this, args);
        made(out.length);
        return out;
      };
    }
    const push = Array.prototype.push;
    Array.prototype.push = function (this: unknown[], ...added: unknown[]) {
      const before = this.length;
      const length = push.apply(this, added);
      if (before < 1000) made(length);
      return length;
    };
    const sized = (args: unknown[]) => { if (args.length === 1 && typeof args[0] === "number") made(args[0]); };
    (window as unknown as { Array: unknown }).Array = new Proxy(Array, {
      construct(target, args: unknown[], newTarget) {
        sized(args);
        return Reflect.construct(target, args, newTarget) as object;
      },
      apply(target, self, args: unknown[]) {
        sized(args);
        return Reflect.apply(target, self, args) as unknown;
      },
    });
    (window as unknown as { listBurst: Burst }).listBurst = burst;
    // The burst goes to the socket that brought the page the padded hello. Under load the page drops a socket that takes too long to open
    // and opens another, so the socket made last may never greet it, and a hello the proxy saw may have gone to a socket the page dropped.
    (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname !== "/api/live") return;
        this.addEventListener("message", (message) => {
          const text = String(message.data);
          if (text.startsWith('{"type":"hello"') && text.includes(PADDED)) burst.socket = this;
        });
      }
    };
  }, id(0).slice(0, 24));
  await page.goto(`/#/c/${room}`);
  // At box load 640 on 12-05 the room's first post took more than 5 s to draw, so each wait for the page's own work here gets 30 s.
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible({ timeout: 30_000 });
  // The room draws from its own reads, before the hello or after it.
  await expect.poll(() => state.agent, { message: "the hello lists an agent", timeout: 30_000 }).toBeTruthy();
  await expect.poll(() => page.evaluate(() => !!(window as unknown as { listBurst: Burst }).listBurst.socket), { message: "the page took the padded hello", timeout: 30_000 }).toBe(true);
  // The room's own view reads none of the padded lists, so nothing on it says they landed: the hello's own tasks get this long.
  await page.waitForTimeout(1500);

  // The post reaches the proxy and waits there for the burst.
  state.holding = true;
  const sent = (await (await request.post(`/api/c/${room}/send`, { data: { text: "a post inside the burst", requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
  await expect.poll(() => state.held.length, { message: "the post's event reached the proxy", timeout: 30_000 }).toBeGreaterThan(0);

  const frames: string[] = [];
  for (let n = 0; n < EVENTS; n++) {
    if (n === EVENTS / 2) frames.push(...state.held);
    frames.push(JSON.stringify({ type: "job", job: { ...job(n, state.agent!), preview: `burst ${n}` } }));
    frames.push(JSON.stringify({ type: "conversation", conversation: { ...conversation(n, state.agent!), preview: `burst ${n}` } }));
  }
  // Three rows the lists do not hold yet, and one that leaves: the lists end as one build per event left them.
  for (const n of [ROWS, ROWS + 1, ROWS + 2]) frames.push(JSON.stringify({ type: "job", job: job(n, state.agent!) }));
  frames.push(JSON.stringify({ type: "job_removed", id: job(0, state.agent!).id }));
  await page.evaluate(([list, post]) => (window as unknown as { listBurst: Burst }).listBurst.run(list as string[], post as string), [frames, sent.item.id] as const);
  state.holding = false;

  const took = () => page.evaluate(() => (({ began, ended, shownAt, lists, takenAtShown }) => ({
    shown: shownAt === undefined ? undefined : shownAt - began!, burst: ended === undefined ? undefined : ended - began!, lists, takenAtShown,
  }))((window as unknown as { listBurst: Burst }).listBurst));
  await expect.poll(async () => { const now = await took(); return now.shown !== undefined && now.burst !== undefined; }, { timeout: 60_000 }).toBe(true);
  const { shown, burst, lists, takenAtShown } = await took();
  const postAt = frames.indexOf(state.held.at(-1)!) + 1;
  console.log(`list-burst: the post showed ${shown} ms after the burst began, at event ${takenAtShown} of ${frames.length} (its own is ${postAt}); the page took the events in ${burst} ms and made ${lists} lists of 1,000 or more rows`);
  expect(takenAtShown! - postAt, "events the page took after the post's own before the post showed").toBeLessThanOrEqual(LATER_EVENTS);
  expect(lists, `lists of 1,000 or more rows made during a burst of ${frames.length} events`).toBeLessThanOrEqual(LISTS);

  // The burst's rows are in the lists: the agent's card counts its jobs with the three new ones and without the one that left.
  const agent = state.agent!.id;
  {
    await page.goto("/#/agents");
    const card = page.locator(`[role="gridcell"][data-agent-id="${agent}"]`);
    await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/, { timeout: 30_000 });
    const shown = Number((await card.locator("[data-jobs]").innerText()).replace(/,/g, "").match(/^\d+/)![0]);
    const own = await page.evaluate(async (id) => ((await (await fetch("/api/jobs")).json()) as { archived: boolean; agent?: { id: string } }[]).filter((row) => !row.archived && row.agent?.id === id).length, agent);
    expect(shown - own, "the burst's jobs on the card").toBe(ROWS + 3 - 1);
  }
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
