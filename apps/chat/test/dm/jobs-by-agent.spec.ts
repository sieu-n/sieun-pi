import { expect, test } from "@playwright/test";
import { bucketOf } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { archiveAgent } from "../agents/helpers.ts";
import { tag } from "../channel/helpers.ts";
import { fakeLive } from "../fake-live.ts";

/**
 * A `job`, `times` or `status` event makes no pass over the whole jobs list to group the jobs by agent. Under a shot of his Mac's memory
 * panel the owner asked "why so fucking fat" (#sw-factory-build p267, 11-30). Until 12-02 the page grouped every job again at each build
 * of the jobs list, when a DM read its agent's jobs (stores.svelte.ts `jobsByAgent`): one array per agent grown by push, 7.7 times a
 * minute over 5,604 jobs on a page of live :5184 that nobody touched (~/work/p466-mac-memory/webkit, run p466wk-who). Each agent's jobs
 * are now a group the list's changes keep (web/src/lib/api/row-groups.ts).
 *
 * The proxy gives the hello 5,000 jobs of a test agent, whose DM reads them for its posts' job names (Conversation.svelte `jobNames`).
 * The page then takes 34 `job`, 33 `times` and 33 `status` events of those jobs, 50 ms apart so each gets a build of its own. A pass
 * counts when an array is pushed past 1,000 entries or `filter` returns 1,000 or more rows. Then a new job whose name a post holds comes,
 * and the post links it.
 */
type Json = Record<string, unknown> & { type: string };
type Row = Record<string, unknown> & { id: string };
type Hello = Json & { jobs: Row[]; partial?: { jobs?: number[] } };
type Feed = { passes: number };
type Agent = { id: string; name: string; room: string; avatar: unknown; host: string };

const JOBS = 5000;

test("100 job, times and status events into 5,000 jobs of a DM's agent make no pass over the jobs list for its groups", async ({ page, request }) => {
  test.setTimeout(150_000);
  const agent = (await (await request.post("/api/agents", { data: { kind: "chat", name: `jobs by agent ${tag()}`, test: true } })).json()) as Agent;
  try {
    await request.post(`/api/c/${agent.room}/send`, { data: { text: "this post names `grouped job new` and `grouped job 7`", requestId: crypto.randomUUID() } });
    // The fixture agent answers the post, and the answer's own events would land among the measured ones.
    let seen = { last: -1, still: 0 };
    await expect.poll(async () => {
      const last = ((await (await request.get(`/api/c/${agent.room}/items?limit=1`)).json()) as { items: { seq: number }[] }).items.at(-1)?.seq ?? 0;
      seen = { last, still: last === seen.last ? seen.still + 1 : 0 };
      return seen.still;
    }, { message: "the agent answered the post", timeout: 60_000, intervals: [1000] }).toBeGreaterThanOrEqual(3);

    // The rows are built in the page, where fakeLive's `fromServer` runs, so `id` and `job` there repeat these two.
    const id = (n: number) => `0f1e9996-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
    const job = (n: number, name = `grouped job ${n}`): Row => ({
      id: id(n), kind: "job", name, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
      thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + JOBS - n, preview: "", rooms: [],
      host: agent.host, agent: { id: agent.id, name: agent.name },
    });
    const live = await fakeLive(page, {
      whole: true,
      arg: { agent, count: JOBS, buckets: Array.from({ length: JOBS }, (_, n) => bucketOf(id(n))) },
      fromServer: (text, _socket, { agent, count, buckets }) => {
        if (!text.startsWith('{"type":"hello"')) return text;
        const id = (n: number) => `0f1e9996-0000-4000-8000-${String(n).padStart(12, "0")}:2`;
        const job = (n: number) => ({
          id: id(n), kind: "job", name: `grouped job ${n}`, avatar: agent.avatar, model: null, thinkingLevel: null, status: "idle", parent: { id: agent.id, name: agent.name },
          thread: id(n).split(":")[0], conversation: 2, archived: false, createdAt: 1_795_000_000_000 + n, updatedAt: 1_795_000_000_000 + count - n, preview: "", rooms: [],
          host: agent.host, agent: { id: agent.id, name: agent.name },
        });
        const hello = JSON.parse(text) as Hello;
        const sent = hello.partial?.jobs;
        const jobs = [...hello.jobs, ...Array.from({ length: count }, (_, n) => n).filter((n) => !sent || sent.includes(buckets[n]!)).map(job)];
        return JSON.stringify({ ...hello, jobs });
      },
    });
    await page.addInitScript(() => {
      const feed: Feed = { passes: 0 };
      (window as unknown as { jobsByAgent: Feed }).jobsByAgent = feed;
      const push = Array.prototype.push;
      Array.prototype.push = function (this: unknown[], ...rows: unknown[]) {
        const before = this.length;
        const length = push.apply(this, rows);
        if (before < 1000 && length >= 1000) feed.passes++;
        return length;
      };
      const filter = Array.prototype.filter as (...args: unknown[]) => unknown[];
      (Array.prototype as unknown as Record<string, unknown>).filter = function (this: unknown[], ...args: unknown[]) {
        const out = filter.apply(this, args);
        if (out.length >= 1000) feed.passes++;
        return out;
      };
    });

    await page.goto(`/#/c/${agent.room}`);
    const post = page.locator("section.conversation [data-message-id] .msg-text").filter({ hasText: "this post names" }).first();
    await expect(post).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => live.hellos().length, "the hello came").toBeGreaterThan(0);
    // The DM reads its agent's jobs: the post links a name only the hello's 5,000 jobs hold.
    await expect(post.locator('[data-target="job:grouped job 7"]')).toBeVisible();
    await page.waitForTimeout(1500);

    const frames: Json[] = [];
    for (let n = 0; n < 100; n++) {
      if (n % 3 === 0) frames.push({ type: "job", job: { ...job(n * 40), preview: `round ${n}` } });
      else if (n % 3 === 1) frames.push({ type: "times", at: 1_796_000_000_000 + n, ids: [id(n * 40)] });
      else frames.push({ type: "status", conversation: id(n * 40), status: "working" });
    }
    const passes = await live.run(async (socket, list) => {
      const feed = (window as unknown as { jobsByAgent: Feed }).jobsByAgent;
      const before = feed.passes;
      for (const frame of list) {
        socket.toPage(frame);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      return feed.passes - before;
    }, frames.map((frame) => JSON.stringify(frame)));
    console.log(`jobs-by-agent: ${frames.length} job, times and status events into ${JOBS} jobs made ${passes} passes over the jobs list for its groups`);
    expect(passes, `passes over the jobs list by ${frames.length} events`).toBe(0);

    // The groups take a new job: the post links its name once it comes.
    await expect(post.locator('[data-target="job:grouped job new"]')).toHaveCount(0);
    await live.send(JSON.stringify({ type: "job", job: job(JOBS, "grouped job new") }));
    await expect(post.locator('[data-target="job:grouped job new"]')).toBeVisible();
  } finally {
    await archiveAgent(request, agent.id);
  }
});
