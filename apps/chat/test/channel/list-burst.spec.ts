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
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Burst = { socket?: WebSocket; began?: number; ended?: number; shownAt?: number; run: (frames: string[], post: string) => void };
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };

/** The rows of the lists of live :5184 on 11-29: 5,270 jobs and 5,749 conversations. */
const ROWS = 5000;
const EVENTS = 1000;
/**
 * The line for a post that comes inside the burst (agent factory's ask for p434's follow-up). On 11-29 at box load 220 to 300 the post
 * showed 3,770 and 4,397 ms after the burst began with one build per event, and 58 to 78 ms in 5 of 6 runs with the burst held (355 ms
 * in the sixth).
 */
const SHOWN_MS = 200;

test("a post to the open room that comes inside a burst of 1,000 job and 1,000 conversation events shows within 200 ms", async ({ page, request }) => {
  test.setTimeout(90_000);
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
    ws.onMessage((message) => server.send(message));
    server.onMessage(wholeHello(server, (text) => {
      const event = JSON.parse(text) as Json;
      if (event.type === "hello") {
        const hello = event as Hello;
        state.agent ??= hello.agents.find((agent) => !agent.archived);
        if (!state.agent) return ws.send(text);
        const jobs = padded(hello.jobs, hello.partial?.jobs, (n) => job(n, state.agent!));
        const conversations = padded(hello.conversations, hello.partial?.conversations, (n) => conversation(n, state.agent!));
        return ws.send(JSON.stringify({ ...hello, jobs, conversations }));
      }
      if (state.holding && event.type === "items" && event.conversation === room) return void state.held.push(text);
      ws.send(text);
    }));
  });

  await page.addInitScript(() => {
    const Real = WebSocket;
    const burst: Burst = {
      run(frames, post) {
        const look = () => {
          if (burst.shownAt === undefined && document.querySelector(`section.conversation [data-message-id="${post}"]`)) burst.shownAt = Date.now();
        };
        new MutationObserver(look).observe(document.body, { childList: true, subtree: true });
        const next = new MessageChannel();
        let at = 0;
        next.port1.onmessage = () => {
          burst.socket!.dispatchEvent(new MessageEvent("message", { data: frames[at++] }));
          if (at < frames.length) next.port2.postMessage(0);
          else burst.ended = Date.now();
        };
        burst.began = Date.now();
        next.port2.postMessage(0);
      },
    };
    (window as unknown as { listBurst: Burst }).listBurst = burst;
    (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === "/api/live") burst.socket = this;
      }
    };
  });
  await page.goto(`/#/c/${room}`);
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible();
  // The room draws from its own reads, before the hello or after it.
  await expect.poll(() => state.agent, "the hello lists an agent").toBeTruthy();
  // The room's own view reads none of the padded lists, so nothing on it says they landed: the hello's own tasks get this long.
  await page.waitForTimeout(1500);

  // The post reaches the proxy and waits there for the burst.
  state.holding = true;
  const sent = (await (await request.post(`/api/c/${room}/send`, { data: { text: "a post inside the burst", requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
  await expect.poll(() => state.held.length).toBeGreaterThan(0);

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

  const took = () => page.evaluate(() => (({ began, ended, shownAt }) => ({ shown: shownAt === undefined ? undefined : shownAt - began!, burst: ended === undefined ? undefined : ended - began! }))((window as unknown as { listBurst: Burst }).listBurst));
  await expect.poll(async () => { const now = await took(); return now.shown !== undefined && now.burst !== undefined; }, { timeout: 60_000 }).toBe(true);
  const { shown, burst } = await took();
  console.log(`list-burst: the post showed ${shown} ms after the burst began; the page took its ${frames.length} events in ${burst} ms`);
  expect(shown, "ms from the burst's first event to the post on the screen").toBeLessThan(SHOWN_MS);

  // The burst's rows are in the lists: the agent's card counts its jobs with the three new ones and without the one that left.
  const agent = state.agent!.id;
  {
    await page.goto("/#/agents");
    const card = page.locator(`[role="gridcell"][data-agent-id="${agent}"]`);
    await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/);
    const shown = Number((await card.locator("[data-jobs]").innerText()).replace(/,/g, "").match(/^\d+/)![0]);
    const own = await page.evaluate(async (id) => ((await (await fetch("/api/jobs")).json()) as { archived: boolean; agent?: { id: string } }[]).filter((row) => !row.archived && row.agent?.id === id).length, agent);
    expect(shown - own, "the burst's jobs on the card").toBe(ROWS + 3 - 1);
  }
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
