import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { archiveAgent } from "../agents/helpers.ts";
import { tag } from "../channel/helpers.ts";

/**
 * A `job` or `status` event that moves only a job's status or time gives a DM's posts no new Markdown context. The owner asked "why is
 * typing/scrolling often laggy" (#sw-factory-build p292, 12-01). Until 12-01 a DM mapped its agent's jobs to names twice at each such event
 * (Conversation.svelte `jobNames`), 1,130 names for a busy agent, and every post ran its Markdown again against the new list, which built
 * a Set of the names (markdown.ts `nameSet`). Live build b02ca11 ran `jobNames` 128 times a minute on a DM nobody touched.
 *
 * The proxy gives the hello 1,100 jobs of a test agent. Its DM holds 41 posts and the fixture agent's answers to them, about 120 rows,
 * most with a job name in a code span. The page then takes 100 `job` and 100 `status` events that change one job's status and time,
 * 30 ms apart, and then a new job whose name one post holds in a code span.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Hello = Json & { jobs: Row[]; partial?: { jobs?: number[] } };
type Feed = { socket?: WebSocket; lists: number; sets: number };

const JOBS = 1100;
const POSTS = 40;
const EVENTS = 100;

test("job and status events that move no job name build no list of the names and run no post's Markdown again", async ({ page, request }) => {
  test.setTimeout(240_000);
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name: `job names ${tag()}`, test: true } })).json()) as { id: string; name: string; room: string; avatar: unknown; host: string };
  try {
    for (let n = 0; n < POSTS; n += 10) {
      await Promise.all(Array.from({ length: 10 }, (_, i) => request.post(`/api/c/${agent.room}/send`, { data: { text: `post ${n + i} names \`names job ${n + i}\` and **bold** text`, requestId: crypto.randomUUID() } })));
    }
    await request.post(`/api/c/${agent.room}/send`, { data: { text: "the last post names `names job new`", requestId: crypto.randomUUID() } });
    // The fixture agent answers the posts, and the answers' own events would land among the measured ones.
    let seen = { last: -1, still: 0 };
    await expect.poll(async () => {
      const last = ((await (await request.get(`/api/c/${agent.room}/items?limit=1`)).json()) as { items: { seq: number }[] }).items.at(-1)?.seq ?? 0;
      seen = { last, still: last === seen.last ? seen.still + 1 : 0 };
      return seen.still;
    }, { message: "the agent answered every post", timeout: 150_000, intervals: [1000] }).toBeGreaterThanOrEqual(3);

    const id = (n: number) => `0f1e9997-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
    const held = { hello: false };
    const job = (n: number, name = `names job ${n}`): Row => ({
      id: id(n), kind: "job", name, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
      thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + n, preview: "", rooms: [],
      host: agent.host, agent: { id: agent.id, name: agent.name },
    });
    await page.routeWebSocket(/\/api\/live/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => server.send(message));
      server.onMessage((message) => {
        const text = String(message);
        const event = JSON.parse(text) as Json;
        if (event.type !== "hello") return ws.send(text);
        const hello = event as Hello;
        held.hello = true;
        const sent = hello.partial?.jobs;
        const jobs = [...hello.jobs, ...Array.from({ length: JOBS }, (_, n) => n).filter((n) => !sent || sent.includes(bucketOf(id(n)))).map((n) => job(n))];
        ws.send(JSON.stringify({ ...hello, jobs }));
      });
    });
    await page.addInitScript(() => {
      const feed: Feed = { lists: 0, sets: 0 };
      (window as unknown as { jobNames: Feed }).jobNames = feed;
      for (const name of ["map", "flatMap", "flat"] as const) {
        const real = Array.prototype[name] as (...args: unknown[]) => unknown[];
        Object.defineProperty(Array.prototype, name, {
          configurable: true, writable: true,
          value(this: unknown[], ...args: unknown[]) {
            const out = real.apply(this, args);
            if (out.length >= 1000 && typeof out[0] === "string") feed.lists++;
            return out;
          },
        });
      }
      const sizeOf = Object.getOwnPropertyDescriptor(Set.prototype, "size")!.get!;
      const add = Set.prototype.add;
      Set.prototype.add = function (this: Set<unknown>, value: unknown) {
        const before = sizeOf.call(this) as number;
        add.call(this, value);
        if (before === 999 && sizeOf.call(this) === 1000) feed.sets++;
        return this;
      };
      const Real = WebSocket;
      (window as unknown as { WebSocket: unknown }).WebSocket = class extends Real {
        constructor(url: string | URL) {
          super(url);
          if (new URL(url, location.href).pathname === "/api/live") feed.socket = this;
        }
      };
    });

    await page.goto(`/#/c/${agent.room}`);
    const bodies = page.locator("section.conversation [data-message-id] .msg-text");
    await expect(bodies.filter({ hasText: "names job new" })).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => held.hello, "the hello came").toBe(true);
    await expect.poll(() => page.locator('section.conversation .msg-text [data-target^="job:names job "]').count(), "the posts link the hello's job names").toBeGreaterThan(5);
    await page.waitForTimeout(1000);

    const frames: Json[] = [];
    for (let n = 0; n < EVENTS; n++) {
      frames.push({ type: "job", job: { ...job(n), status: n % 2 ? "idle" : "working", updatedAt: 1_796_000_000_000 + n } });
      frames.push({ type: "status", conversation: id(500 + n), status: "working" });
    }
    const built = await page.evaluate(async (list) => {
      const feed = (window as unknown as { jobNames: Feed }).jobNames;
      const before = { lists: feed.lists, sets: feed.sets };
      for (const frame of list) {
        feed.socket!.dispatchEvent(new MessageEvent("message", { data: frame }));
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { lists: feed.lists - before.lists, sets: feed.sets - before.sets };
    }, frames.map((frame) => JSON.stringify(frame)));
    console.log(`job-names-context: ${frames.length} events built ${built.lists} lists and ${built.sets} Sets of 1,000 or more job names`);
    expect(built, `lists and Sets of 1,000 or more job names built by ${frames.length} events`).toEqual({ lists: 0, sets: 0 });

    await expect(bodies.filter({ hasText: "names job new" }).locator('[data-target="job:names job new"]')).toHaveCount(0);
    await page.evaluate((frame) => (window as unknown as { jobNames: Feed }).jobNames.socket!.dispatchEvent(new MessageEvent("message", { data: frame })), JSON.stringify({ type: "job", job: job(JOBS, "names job new") }));
    await expect(bodies.filter({ hasText: "names job new" }).locator('[data-target="job:names job new"]')).toBeVisible();
  } finally {
    await archiveAgent(request, agent.id);
  }
});
