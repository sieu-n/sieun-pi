import { expect, test, type Page, type APIRequestContext } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { tag } from "./helpers.ts";
import { fakeLive, type Change, type Live } from "../fake-live.ts";

/**
 * A `status` event that moves a job or conversation row goes onto the lists at their next build, with the rows the events around it
 * changed (web/src/lib/api/stores.svelte.ts, `case "status"`). Until 12-02 each such status built the lists at once and then copied each
 * of them once more to put the status in (`IndexedList.swap`): a page of live :5184 that nobody touched made 31.6 such copies a minute,
 * of 5,566 jobs and 7,880 conversations (~/work/p466-mac-memory/webkit, run p466wk-push). Under a shot of his Mac's memory panel the
 * owner asked "why so fucking fat" (#sw-factory-build p267, 11-30).
 *
 * The proxy gives the page lists of the live size, as list-index.spec.ts does. A whole-list array counts when `map` or `filter` returns
 * one of 1,000 or more rows, when `new Array(n)` is called for 1,000 or more, or when an array is pushed past 1,000.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Agent = { id: string; name: string; avatar: unknown; host: string; archived: boolean; jobCount?: number };
type Hello = Json & { agents: Agent[]; jobs: Row[]; conversations: Row[]; partial?: { jobs?: number[]; conversations?: number[] } };
/**
 * What the init script keeps on the page. `send` hands the page's socket one event as if the server sent it. `working` holds the rows a
 * status event set working, which each later hello keeps working. `via` names the kind of task that runs now, and `frame` counts the
 * animation frames that ran a callback.
 */
type Feed = { socket?: WebSocket; lists: number; working: Set<string>; send: (data: string) => void; via: "frame" | "timer" | "other"; frame: number };

const ROWS = 5000;
const id = (n: number) => `0f1e9997-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
const job = (n: number, agent: Agent): Row => ({
  id: id(n), kind: "job", name: `status job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
  thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
  agent: { id: agent.id, name: agent.name },
});
const conversation = (n: number, agent: Agent): Row => ({
  id: id(n), kind: "job", name: `status job ${n}`, status: "idle", archived: false, lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
});

/**
 * The page's change to what the server sends, run in the page (test/fake-live.ts), so it repeats `job` and `conversation` above. The card's
 * total is the agent's own `jobCount` (server/threads.ts `withJobCount`), which counts the server's jobs, so the padded agent's carries the
 * padded rows too, in the hello and in each `agent` event, as a live agent's does. The padded agent is kept in `socket.vars.agent`.
 */
const pad: Change<{ rows: number; buckets: number[] }> = (text, socket, { rows, buckets }) => {
  const vars = socket.vars as { agent?: Agent };
  const counted = (agent: Agent): Agent => (agent.id === vars.agent?.id && agent.jobCount !== undefined ? { ...agent, jobCount: agent.jobCount + rows } : agent);
  const event = JSON.parse(text) as Json;
  if (event.type === "agent") return JSON.stringify({ ...event, agent: counted(event.agent as Agent) });
  if (event.type !== "hello") return text;
  const hello = event as Hello;
  vars.agent ??= hello.agents.find((agent) => !agent.archived);
  const agent = vars.agent;
  if (!agent) return text;
  const id = (n: number) => `0f1e9997-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
  const job = (n: number): Row => ({
    id: id(n), kind: "job", name: `status job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
    thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [], host: agent.host,
    agent: { id: agent.id, name: agent.name },
  });
  const conversation = (n: number): Row => ({
    id: id(n), kind: "job", name: `status job ${n}`, status: "idle", archived: false, lastActivityAt: 1_795_000_000_000 + n, preview: "", unread: 0, hasNew: false, working: [], agent: agent.id,
  });
  const padded = (list: Row[], sent: number[] | undefined, row: (n: number) => Row): Row[] => {
    const out = [...list];
    for (let n = 0; n < rows; n++) if (!sent || sent.includes(buckets[n]!)) out.push(row(n));
    return out;
  };
  return JSON.stringify({
    ...hello, ...(Array.isArray(hello.agents) ? { agents: hello.agents.map(counted) } : {}),
    jobs: padded(hello.jobs, hello.partial?.jobs, job), conversations: padded(hello.conversations, hello.partial?.conversations, conversation),
  });
};

/** A page on `hash` whose hello carries `ROWS` more jobs and conversations of one agent, and the page's live sockets. */
async function open(page: Page, request: APIRequestContext, hash: (room: string) => string): Promise<{ room: string; agent: Agent; live: Live }> {
  const room = ((await (await request.post("/api/rooms", { data: { name: `status-burst-${tag()}`, kind: "channel", test: true } })).json()) as { id: string }).id;
  await request.post(`/api/c/${room}/send`, { data: { text: "a post", requestId: crypto.randomUUID() } });
  const live = await fakeLive(page, { whole: true, fromServer: pad, arg: { rows: ROWS, buckets: Array.from({ length: ROWS }, (_, n) => bucketOf(id(n))) } });
  await page.addInitScript(() => {
    const feed: Feed = { lists: 0, working: new Set(), via: "other", frame: 0, send: () => {} };
    feed.send = (data) => {
      const event = JSON.parse(data) as { type: string; conversation?: string; status?: string };
      if (event.type === "status" && event.status === "working") feed.working.add(event.conversation!);
      feed.socket!.dispatchEvent(new MessageEvent("message", { data }));
    };
    // The page builds its lists in an animation frame or in a timer (stores.svelte.ts `settleSoon`), and a build's DOM change is seen in
    // the task that made it, so `via` tells which one built.
    const raf = window.requestAnimationFrame.bind(window);
    let frameAt = -1;
    window.requestAnimationFrame = (callback) => raf((at) => {
      // Every callback of one frame gets the same time.
      if (at !== frameAt) feed.frame++;
      frameAt = at;
      feed.via = "frame";
      callback(at);
    });
    for (const name of ["setTimeout", "setInterval"] as const) {
      const native = window[name].bind(window) as (handler: unknown, ms?: number, ...args: unknown[]) => number;
      (window as unknown as Record<string, unknown>)[name] = (handler: unknown, ms?: number, ...args: unknown[]) =>
        native(typeof handler === "function" ? (...given: unknown[]) => {
          feed.via = "timer";
          (handler as (...given: unknown[]) => void)(...given);
        } : handler, ms, ...args);
    }
    (window as unknown as { statusBurst: Feed }).statusBurst = feed;
    for (const name of ["map", "filter"] as const) {
      const native = Array.prototype[name] as (...args: unknown[]) => unknown[];
      (Array.prototype as unknown as Record<string, unknown>)[name] = function (this: unknown[], ...args: unknown[]) {
        const out = native.apply(this, args);
        if (out.length >= 1000) feed.lists++;
        return out;
      };
    }
    const push = Array.prototype.push;
    Array.prototype.push = function (this: unknown[], ...added: unknown[]) {
      const before = this.length;
      const length = push.apply(this, added);
      if (before < 1000 && length >= 1000) feed.lists++;
      return length;
    };
    // `new Array(n)` in the client's code reads the global, so the count sees an array made at a list's length (list-burst.ts `apply`).
    // The build's minifier writes it as a plain call, `Array(n)`.
    const sized = (args: unknown[]) => { if (args.length === 1 && typeof args[0] === "number" && args[0] >= 1000) feed.lists++; };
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
    // A socket the page opens again gets a padded hello, whose padded rows are idle, so the rows a status set working stay working in it.
    const keepWorking = (data: string): string => {
      const hello = JSON.parse(data) as { jobs?: { id: string; status: string }[]; conversations?: { id: string; status: string }[] };
      for (const list of [hello.jobs ?? [], hello.conversations ?? []]) for (let n = 0; n < list.length; n++) if (feed.working.has(list[n]!.id)) list[n] = { ...list[n]!, status: "working" };
      return JSON.stringify(hello);
    };
    const Real = WebSocket;
    const Live = class extends Real {
      constructor(url: string | URL) {
        super(url);
        if (new URL(url, location.href).pathname === "/api/live") feed.socket = this;
      }
    };
    let owner: object | null = Real.prototype;
    while (owner && !Object.getOwnPropertyDescriptor(owner, "onmessage")) owner = Object.getPrototypeOf(owner) as object | null;
    const native = Object.getOwnPropertyDescriptor(owner!, "onmessage")!;
    Object.defineProperty(Live.prototype, "onmessage", {
      get(this: WebSocket) {
        return native.get!.call(this) as unknown;
      },
      set(this: WebSocket, take: ((event: MessageEvent) => void) | null) {
        native.set!.call(this, take && ((event: MessageEvent) => {
          const rewrite = feed.working.size > 0 && typeof event.data === "string" && event.data.startsWith('{"type":"hello"');
          take.call(this, rewrite ? new MessageEvent("message", { data: keepWorking(event.data as string) }) : event);
        }));
      },
    });
    (window as unknown as { WebSocket: unknown }).WebSocket = Live;
  });
  await page.goto(hash(room));
  // A loaded box takes over 5 s to send the whole hello: at load 280 to 340 on 12-05 two of three runs waited longer.
  const padded = async () => {
    try {
      return await live.run((socket) => (socket.vars.agent as Agent | undefined) ?? null, null);
    } catch {
      return null;
    }
  };
  await expect.poll(padded, { message: "the hello lists an agent", timeout: 30_000 }).toBeTruthy();
  // No view says the padded lists landed, so the hello's own tasks get this long.
  await page.waitForTimeout(1500);
  return { room, agent: (await padded())!, live };
}

test("100 status events, each between a conversation and a times event of its row, build each list once a round", async ({ page, request }) => {
  test.setTimeout(180_000);
  const { room, agent } = await open(page, request, (room) => `/#/c/${room}`);
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible();
  // A round is what the server sends when a job starts a turn: its conversation row, its status, and its thread's new time.
  const rounds = Array.from({ length: 100 }, (_, n) => [
    { type: "conversation", conversation: { ...conversation(n, agent), preview: `round ${n}` } },
    { type: "status", conversation: id(n), status: "working" },
    { type: "times", at: 1_796_000_000_000 + n, ids: [id(n)] },
  ].map((frame) => JSON.stringify(frame)));
  const made = await page.evaluate(async (list) => {
    const feed = (window as unknown as { statusBurst: Feed }).statusBurst;
    const before = feed.lists;
    for (const round of list) {
      for (const frame of round) feed.send(frame);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    return feed.lists - before;
  }, rounds);
  console.log(`status-burst: 100 status events between a conversation and a times event made ${made} whole-list arrays`);
  // One build of the jobs list and one of the conversations list a round. The code before made 4.6: a forced build and two copies more.
  expect(made, "whole-list arrays made by 100 rounds").toBeLessThanOrEqual(300);

  // The statuses are in the lists: the agent's card counts the 100 jobs that work.
  await page.goto("/#/agents");
  const card = page.locator(`[role="gridcell"][data-agent-id="${agent.id}"]`);
  await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/);
  const text = (await card.locator("[data-jobs]").innerText()).replace(/,/g, "");
  const own = await page.evaluate(async (agentId) => {
    const list = ((await (await fetch("/api/jobs")).json()) as { archived: boolean; status: string; agent?: { id: string } }[]).filter((row) => !row.archived && row.agent?.id === agentId);
    return { working: list.filter((row) => row.status === "working").length };
  }, agent.id);
  expect(Number(text.match(/(\d+) working/)?.[1] ?? 0) - own.working, `the jobs that work on the card "${text}"`).toBe(100);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});

test("a job's status is on its agent's card at the next frame: alone, with its row's other events, and inside a burst of list events", async ({ page, request }) => {
  test.setTimeout(360_000);
  const { room, agent } = await open(page, request, () => "/#/agents");
  const card = page.locator(`[role="gridcell"][data-agent-id="${agent.id}"]`);
  await expect(card.locator("[data-jobs]")).toHaveText(/^5,?0\d\d jobs/);
  const frames = (from: number) => Array.from({ length: 100 }, (_, n) => JSON.stringify({ type: "status", conversation: id(from + n), status: "working" }));
  // What the server sends when a job starts a turn: its conversation row, its status and its thread's new time, one after the other.
  const rounds = Array.from({ length: 100 }, (_, n) => [
    { type: "conversation", conversation: { ...conversation(400 + n, agent), preview: `round ${n}` } },
    { type: "status", conversation: id(400 + n), status: "working" },
    { type: "times", at: 1_796_000_000_000 + n, ids: [id(400 + n)] },
  ].map((frame) => JSON.stringify(frame)));
  const filler = Array.from({ length: 80 }, (_, n) => JSON.stringify({ type: "job", job: { ...job(3000 + n, agent), preview: `filler ${n}` } }));
  const timed = await page.evaluate(async ({ selector, alone, rounds, inBurst, filler }) => {
    const feed = (window as unknown as { statusBurst: Feed }).statusBurst;
    const node = document.querySelector(selector)!;
    // A frame is in progress from its first animation callback until the task after it, which is when the browser has painted it.
    let inFrame = false;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => (inFrame = false);
    const tick = () => {
      inFrame = true;
      channel.port2.postMessage(0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const working = () => Number(/(\d+) working/.exec(node.textContent ?? "")?.[1] ?? 0);
    type Seen = { dom: number; shown: number; late: boolean };
    /**
     * Sends `events` in one task and waits for the card's count to move: ms until the page's nodes have it, until the frame that paints it,
     * and whether the build came later than the first animation frame after the events. A build that waited for a quiet frame ran in a
     * later frame, and one that waited for the burst's timer ran in a timer after that first frame. How long a frame takes does not move it.
     */
    const one = (...events: string[]) => new Promise<Seen>((resolve, reject) => {
      const before = working();
      const sent = performance.now();
      const start = feed.frame;
      const stuck = setTimeout(() => {
        seen.disconnect();
        reject(new Error(`the card's working count stayed at ${before} 20 s after a status event`));
      }, 20_000);
      const seen = new MutationObserver(() => {
        if (working() === before) return;
        seen.disconnect();
        clearTimeout(stuck);
        const dom = performance.now() - sent;
        const late = feed.via === "frame" ? feed.frame - start > 1 : feed.frame > start;
        if (inFrame) resolve({ dom, shown: dom, late });
        else requestAnimationFrame(() => resolve({ dom, shown: performance.now() - sent, late }));
      });
      seen.observe(node, { childList: true, characterData: true, subtree: true });
      for (const event of events) feed.send(event);
    });
    const quantile = (list: number[], q: number) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))]!;
    const sum = (list: Seen[]) => ({
      dom50: Math.round(quantile(list.map((x) => x.dom), 0.5)), dom90: Math.round(quantile(list.map((x) => x.dom), 0.9)),
      shown50: Math.round(quantile(list.map((x) => x.shown), 0.5)), shown90: Math.round(quantile(list.map((x) => x.shown), 0.9)),
      late: list.filter((x) => x.late).length,
    });
    const a: Seen[] = [];
    for (const frame of alone) {
      a.push(await one(frame));
      await new Promise((resolve) => setTimeout(resolve, 60 + Math.random() * 40));
    }
    const r: Seen[] = [];
    for (const round of rounds) {
      r.push(await one(...round));
      await new Promise((resolve) => setTimeout(resolve, 60 + Math.random() * 40));
    }
    // Inside a burst: a `job` event every 4 ms for 320 ms, which leaves the lists no quiet frame, and the status 40 ms into it.
    const b: Seen[] = [];
    for (const frame of inBurst.slice(0, 20)) {
      let sent = 0;
      const burst = setInterval(() => (sent < filler.length ? feed.send(filler[sent++]!) : clearInterval(burst)), 4);
      await new Promise((resolve) => setTimeout(resolve, 40));
      b.push(await one(frame));
      await new Promise((resolve) => setTimeout(resolve, 500));
      clearInterval(burst);
    }
    return { alone: sum(a), round: sum(r), burst: sum(b) };
  }, { selector: `[role="gridcell"][data-agent-id="${agent.id}"] [data-jobs]`, alone: frames(0), rounds, inBurst: frames(200), filler });
  const said = (name: string, t: typeof timed.alone, events: number) =>
    `${name} the nodes in ${t.dom50} ms (p90 ${t.dom90}) and the screen in ${t.shown50} ms (p90 ${t.shown90}), ${t.late} of ${events} built after the first frame`;
  console.log(`status-burst: a status reached, ${said("alone,", timed.alone, 100)}; ${said("between its row's conversation and times events,", timed.round, 100)}; ${said("inside a burst of job events,", timed.burst, 20)}`);
  // The row's status is built by the first frame after the event in all three. The check names the frame, not the ms: a status that waited
  // for the burst's quiet frame showed 79 to 84 ms after its event, under the 150 ms median a box at load 600 needs to pass a correct build.
  expect(timed.alone.late, "status events alone built after the first frame").toBe(0);
  expect(timed.round.late, "status events between their row's other events built after the first frame").toBe(0);
  expect(timed.burst.late, "status events inside a burst built after the first frame").toBe(0);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});

test("a watched room shows its status in the event's own task, and the lists a socket try names carry it", async ({ page, request }) => {
  test.setTimeout(180_000);
  const { room, live } = await open(page, request, (room) => `/#/c/${room}`);
  await expect(page.locator("section.conversation [data-message-id]").first()).toBeVisible();

  // The room's own view takes the status from the event (stores.svelte.ts `Timeline`), so its Stop button is there before any frame.
  const stop = await page.evaluate(async (frame) => {
    const feed = (window as unknown as { statusBurst: Feed }).statusBurst;
    feed.socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    return document.querySelector('[data-testid="header-stop"]') !== null;
  }, JSON.stringify({ type: "status", conversation: room, status: "working" }));
  expect(stop, "the Stop button in the same task as the room's status event").toBe(true);

  // The digests a socket try names are of the lists with the status in them: the row's bucket differs from the try before it, in both lists.
  const digestsOf = (url: string, list: "jobs" | "conversations", bucket: number) => new URL(url).searchParams.get(list)?.slice(bucket * 8, bucket * 8 + 8);
  const reopen = async (frame?: string) => {
    const tries = live.sockets.length;
    await page.evaluate((data) => {
      const feed = (window as unknown as { statusBurst: Feed }).statusBurst;
      if (data) feed.socket!.dispatchEvent(new MessageEvent("message", { data }));
      feed.socket!.close();
    }, frame);
    await expect.poll(() => live.sockets.length, { message: "the page opens a socket again", timeout: 30_000 }).toBeGreaterThan(tries);
    await page.waitForTimeout(1500);
    return live.sockets.at(-1)!.url;
  };
  const moved = id(4321);
  // A page names its lists by digests once it holds the whole hello's lists (stores.svelte.ts `open`), which a loaded box may not by the first try.
  let before = "";
  await expect.poll(async () => digestsOf((before = await reopen()), "jobs", bucketOf(moved)) ?? "", { message: "the page names its jobs by digests", timeout: 60_000 }).toMatch(/^[0-9a-f]{8}$/);
  // The status and the socket's close are in one task, so no frame built the lists between them.
  const after = await reopen(JSON.stringify({ type: "status", conversation: moved, status: "working" }));
  for (const list of ["jobs", "conversations"] as const) {
    expect(digestsOf(after, list, bucketOf(moved)), `the ${list} bucket of the row whose status moved`).not.toBe(digestsOf(before, list, bucketOf(moved)));
  }
  // The other buckets keep their digests; another spec's job on the shared server may move a few of the 256.
  const same = Array.from({ length: 256 }, (_, bucket) => bucket).filter((bucket) => digestsOf(after, "jobs", bucket) === digestsOf(before, "jobs", bucket)).length;
  expect(same, "jobs buckets with the digest of the try before").toBeGreaterThanOrEqual(240);
  await request.patch(`/api/c/${room}`, { data: { archived: true } });
});
