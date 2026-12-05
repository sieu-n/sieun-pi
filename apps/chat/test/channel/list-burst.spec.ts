import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { fakeLive } from "../fake-live.ts";
import { tag } from "./helpers.ts";

/**
 * A burst of `job` and `conversation` events must not hold back the room the page has open. Until 11-29 the page built its whole jobs or
 * conversations list at each such event (stores.svelte.ts `Global`). After a release hand-over that day a new chat server sent each open
 * page 5,721 `job` and 5,889 `conversation` events in 40 s, into lists of 5,270 and 5,749 rows: a reply posted to the page's open room
 * was not on the screen 5 s after it came, and the kept pages a reload draws from lacked it (~/work/d2-reload-open/summary.md, live-1).
 * The page now holds a burst's rows and builds each list once a frame (web/src/lib/api/list-burst.ts).
 *
 * The page-side rig (test/fake-live.ts) gives the page lists of the live size and holds the post's own event back. The page then takes
 * 1,000 job and 1,000 conversation events on its live socket with that event in their middle, each in a task of its own and all queued at
 * once, as a socket delivers what one read brought. A burst sent from the test process reaches the page one frame at a time over seconds
 * and holds nothing back, so the page sends it to itself.
 *
 * The checks count work, not ms. Until 12-05 the post had to show within 200 ms of the burst's first event, and at box load 335 to 460 it
 * showed after 737, 66 and 211 ms in three runs alone on release 8f4d0e4, with no change to the page since 11-29: the burst's events
 * cost the starved page that long one by one. One build per event makes a list of 1,000 or more rows at each `job` and `conversation`
 * event, so the spec counts those lists, and it counts the events the page took before the post showed.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Burst = {
  toPage?: (text: string) => void; held: string[]; began?: number; ended?: number; shownAt?: number; counting: boolean; lists: number; taken: number; takenAtShown?: number;
  run: (frames: string[], post: string) => void;
};
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean; jobCount?: number };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };
type Rows = { job: (n: number, agent: Agent) => Row; conversation: (n: number, agent: Agent) => Row };
type Win = { listBurst: Burst; listBurstRows: Rows };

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

const id = (n: number) => `0f1e9999-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
// A job that ended, of the first agent the hello lists, as the list's row and as its conversation's (web/src/lib/api/types.ts). Each reads
// only its arguments, because the page builds the hello's padding rows with them too (`listBurstRows`).
const job = (n: number, agent: Agent): Row => {
  const id = `0f1e9999-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  return {
    id, kind: "job", name: `burst job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
    thread: id.split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
    agent: { id: agent.id, name: agent.name },
  };
};
const conversation = (n: number, agent: Agent): Row => ({
  id: `0f1e9999-0000-4000-8000-${String(n).padStart(12, "0")}:2`, kind: "job", name: `burst job ${n}`, status: "idle", archived: false,
  lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
});

test("a post to the open room that comes inside a burst of 1,000 job and 1,000 conversation events shows before the rest of the burst, with a few list builds", async ({ page, request }) => {
  test.setTimeout(180_000);
  const room = ((await (await request.post("/api/rooms", { data: { name: `list-burst-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post before the burst", requestId: crypto.randomUUID() } });

  const rows = Array.from({ length: ROWS }, (_, n) => n);
  const live = await fakeLive(page, {
    whole: true,
    arg: { room, buckets: rows.map((n) => bucketOf(id(n))) },
    fromServer: (text, socket, { room, buckets }) => {
      const event = JSON.parse(text) as Json;
      // Since ab6ed0e5c (12-04) an agent's card counts its jobs from the agent's `jobCount`, which the server counts without the padding
      // rows. The rig drops it, so the card counts the page's own list again.
      if (event.type === "agent") return JSON.stringify({ ...event, agent: { ...(event.agent as Agent), jobCount: undefined } });
      if (event.type === "hello") {
        const hello = { ...(event as Hello), agents: (event as Hello).agents.map((agent) => ({ ...agent, jobCount: undefined })) };
        const kept = sessionStorage.getItem("listBurst:agent");
        const agent = kept ? (JSON.parse(kept) as Agent) : hello.agents.find((one) => !one.archived);
        if (!agent) return JSON.stringify(hello);
        sessionStorage.setItem("listBurst:agent", JSON.stringify(agent));
        const { listBurst, listBurstRows } = window as unknown as Win;
        /** The hello's list with the padding rows: all of them, or those of the buckets a hello to a page that holds lists sends again. */
        const padded = (list: Row[], sent: number[] | undefined, row: (n: number, agent: Agent) => Row): Row[] =>
          [...list, ...buckets.flatMap((bucket, n) => (!sent || sent.includes(bucket) ? [row(n, agent)] : []))];
        const jobs = padded(hello.jobs, hello.partial?.jobs, listBurstRows.job);
        const conversations = padded(hello.conversations, hello.partial?.conversations, listBurstRows.conversation);
        // The burst goes to the socket that brought the page the padded hello.
        listBurst.toPage = socket.toPage;
        return JSON.stringify({ ...hello, jobs, conversations });
      }
      if (socket.vars.holding === true && (event.type === "items" || event.type === "items_delta") && event.conversation === room) {
        (window as unknown as Win).listBurst.held.push(text);
        return null;
      }
      return text;
    },
  });
  await page.addInitScript({ content: `window.listBurstRows = { job: ${String(job)}, conversation: ${String(conversation)} };` });

  await page.addInitScript(() => {
    const burst: Burst = {
      held: [],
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
          burst.toPage!(frames[burst.taken++]!);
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
  });
  await page.goto(`/#/c/${room}`);
  // At box load 640 on 12-05 the room's first post took more than 5 s to draw, so each wait for the page's own work here gets 30 s.
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible({ timeout: 30_000 });
  // The room draws from its own reads, before the hello or after it.
  const kept = () => page.evaluate(() => sessionStorage.getItem("listBurst:agent"));
  await expect.poll(kept, { message: "the hello lists an agent", timeout: 30_000 }).toBeTruthy();
  const burstAgent = JSON.parse((await kept())!) as Agent;
  await expect.poll(() => page.evaluate(() => !!(window as unknown as Win).listBurst.toPage), { message: "the page took the padded hello", timeout: 30_000 }).toBe(true);
  // The room's own view reads none of the padded lists, so nothing on it says they landed: the hello's own tasks get this long.
  await page.waitForTimeout(1500);

  // The post reaches the page's rig and waits there for the burst.
  await live.set("holding", true);
  const sent = (await (await request.post(`/api/c/${room}/send`, { data: { text: "a post inside the burst", requestId: crypto.randomUUID() } })).json()) as { item: { id: string } };
  const heldNow = () => page.evaluate(() => (window as unknown as Win).listBurst.held);
  await expect.poll(async () => (await heldNow()).length, { message: "the post's event reached the rig", timeout: 30_000 }).toBeGreaterThan(0);
  const held = await heldNow();

  const frames: string[] = [];
  for (let n = 0; n < EVENTS; n++) {
    if (n === EVENTS / 2) frames.push(...held);
    frames.push(JSON.stringify({ type: "job", job: { ...job(n, burstAgent), preview: `burst ${n}` } }));
    frames.push(JSON.stringify({ type: "conversation", conversation: { ...conversation(n, burstAgent), preview: `burst ${n}` } }));
  }
  // Three rows the lists do not hold yet, and one that leaves: the lists end as one build per event left them.
  for (const n of [ROWS, ROWS + 1, ROWS + 2]) frames.push(JSON.stringify({ type: "job", job: job(n, burstAgent) }));
  frames.push(JSON.stringify({ type: "job_removed", id: job(0, burstAgent).id }));
  await page.evaluate(([list, post]) => (window as unknown as { listBurst: Burst }).listBurst.run(list as string[], post as string), [frames, sent.item.id] as const);
  await live.set("holding", false);

  const took = () => page.evaluate(() => (({ began, ended, shownAt, lists, takenAtShown }) => ({
    shown: shownAt === undefined ? undefined : shownAt - began!, burst: ended === undefined ? undefined : ended - began!, lists, takenAtShown,
  }))((window as unknown as { listBurst: Burst }).listBurst));
  await expect.poll(async () => { const now = await took(); return now.shown !== undefined && now.burst !== undefined; }, { timeout: 60_000 }).toBe(true);
  const { shown, burst, lists, takenAtShown } = await took();
  const postAt = frames.indexOf(held.at(-1)!) + 1;
  console.log(`list-burst: the post showed ${shown} ms after the burst began, at event ${takenAtShown} of ${frames.length} (its own is ${postAt}); the page took the events in ${burst} ms and made ${lists} lists of 1,000 or more rows`);
  expect(takenAtShown! - postAt, "events the page took after the post's own before the post showed").toBeLessThanOrEqual(LATER_EVENTS);
  expect(lists, `lists of 1,000 or more rows made during a burst of ${frames.length} events`).toBeLessThanOrEqual(LISTS);

  // The burst's rows are in the lists: the agent's card counts its jobs with the three new ones and without the one that left.
  const agent = burstAgent.id;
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
