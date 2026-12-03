/**
 * A page that reconnects names the digests of the lists it holds and the number of the last row event it took (`?n=`). Each bucket whose
 * digest differs then carries only the rows changed after that event (server/row-marks.ts), and the page keeps its other rows of the
 * bucket (shared/hello-buckets.ts `mergeHello`). Until 12-02 such a bucket carried all its rows: a node page on live that dropped its
 * socket for 120 s got 31 jobs and 38 conversations buckets, 1.13 MB, for about 70 changed rows (~/work/d2-return-hello/gap120.jsonl).
 * The first test builds lists the size of live's, changes a few rows, and checks the hello's rows and that the page's lists after the
 * merge equal the server's. The second runs the fixture server and a socket that drops, as a page on a lossy link does.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-rows.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { helloLists, type HelloBase } from "../../server/hello-lists.ts";
import { ALWAYS, RowMarks } from "../../server/row-marks.ts";
import { seenRows } from "../../server/hello-lists.ts";
import { HELLO_PARTS, PART_PARAM, partDigest } from "../../web/src/lib/api/shared/hello-parts.ts";
import {
  bucketDigest, byBucket, digests, markParam, mergeHello, parseMark, threadTimes, timed, untimed, PARTIAL_LISTS,
} from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_IDS as ids, seedFixture } from "../../server/fixture/seed.ts";
import { start, until, type LiveClient } from "./helpers.ts";

type Row = { id: string } & Record<string, unknown>;
type Lists = { jobs: AgentSummary[]; conversations: ConversationSummary[] };

const job = (id: string, thread: string, updatedAt: number, status = "idle"): AgentSummary =>
  ({ id, kind: "job", name: `job ${id}`, status, thread, updatedAt, preview: "x".repeat(300), host: "us-metal02" } as unknown as AgentSummary);
const conversation = (id: string, lastActivityAt: number, status = "idle"): ConversationSummary =>
  ({ id, kind: "job", name: `conversation ${id}`, status, lastActivityAt, preview: "y".repeat(400) } as unknown as ConversationSummary);

/** The page's view of a hello it took: its timed lists under the hello's times. */
function pageHolds(lists: Lists) {
  const times = threadTimes(lists.jobs);
  return { times, jobs: timed("jobs", lists.jobs, times), conversations: timed("conversations", lists.conversations, times) };
}

test("a reconnect that names its last row event gets only the rows changed since in each bucket that differs", () => {
  const threads = Array.from({ length: 300 }, (_, t) => `thread-${t}`);
  const jobs: AgentSummary[] = [];
  const conversations: ConversationSummary[] = [];
  for (let i = 0; i < 7_400; i++) jobs.push(job(`${threads[i % 300]}:${i}`, threads[i % 300]!, 1_000 + (i % 300)));
  for (let i = 0; i < 9_900; i++) conversations.push(conversation(`${threads[i % 300]}:c${i}`, 2_000 + i));
  const marks = new RowMarks("boot1");
  const kept: { base?: HelloBase } = {};
  helloLists(new URLSearchParams(), { jobs, conversations }, kept);
  const page = pageHolds({ jobs, conversations });
  const seen = marks.n;

  // While the page's socket was down: 30 jobs ran and ended, a thread's time moved, one job left, one came, and 40 conversations changed.
  const now = { jobs: [...jobs], conversations: [...conversations] };
  for (let i = 0; i < 30; i++) {
    const at = i * 211;
    now.jobs[at] = { ...now.jobs[at]!, status: "working", updatedAt: 9_000 } as AgentSummary;
    marks.mark(["jobs"], [now.jobs[at]!.id], marks.next());
  }
  const goneId = now.jobs[5]!.id;
  now.jobs.splice(5, 1);
  marks.remove("jobs", goneId, marks.next());
  const added = job("thread-7:new", "thread-7", 9_500, "working");
  now.jobs.unshift(added);
  marks.mark(["jobs"], [added.id], marks.next());
  for (let i = 0; i < 40; i++) {
    const at = i * 233;
    now.conversations[at] = { ...now.conversations[at]!, preview: "changed" } as ConversationSummary;
    marks.mark(["conversations"], [now.conversations[at]!.id], marks.next());
  }

  const held = new URLSearchParams({ jobs: digests(page.jobs), conversations: digests(page.conversations), n: markParam("boot1", seen) });
  const before = helloLists(held, now, { base: kept.base });
  const lists = helloLists(held, now, kept, { marks, since: seen });
  const chars = (out: { jobs: string[]; conversations: string[] }) => out.jobs.join(",").length + out.conversations.join(",").length;
  assert.ok(lists.rows?.jobs && Object.keys(lists.rows.jobs).length >= 25, "the jobs buckets that differ go as rows");
  assert.deepEqual(lists.partial, { jobs: [], conversations: [] }, "no bucket goes whole");
  assert.equal(lists.jobs.length, 31, "only the 31 changed and added jobs go");
  assert.equal(lists.conversations.length, 40, "only the 40 changed conversations go");
  assert.deepEqual(lists.gone, { jobs: [goneId], conversations: [] });
  assert.ok(chars(lists) * 10 < chars(before), `rows ${chars(lists)} chars against whole buckets ${chars(before)}`);

  // The page merges the rows into what it holds; every bucket then has the server's digest and the lists equal the server's.
  const hello = { jobs: lists.jobs.map(json => JSON.parse(json) as Row), conversations: lists.conversations.map(json => JSON.parse(json) as Row) };
  for (const name of PARTIAL_LISTS) {
    const merged = mergeHello(name, page[name] as unknown as Row[], page.times, hello[name], lists.times, [], Object.keys(lists.rows![name] ?? {}).map(Number), lists.gone?.[name] ?? []) as Row[];
    const groups = byBucket(merged);
    for (const [bucket, digest] of Object.entries(lists.rows![name] ?? {})) assert.equal(bucketDigest(groups[Number(bucket)]!), digest, `${name} bucket ${bucket}`);
    const server = new Map((now[name] as unknown as Row[]).map(row => [row.id, JSON.stringify(row)]));
    const mine = untimed(name, merged as never, lists.times) as Row[];
    assert.equal(mine.length, server.size);
    for (const row of mine) assert.equal(JSON.stringify(row), server.get(row.id), row.id);
  }
});

/** Big lists, a page holding them and the marks after their first hello, for the tests below. */
function liveSized() {
  const threads = Array.from({ length: 300 }, (_, t) => `thread-${t}`);
  const jobs: AgentSummary[] = [];
  const conversations: ConversationSummary[] = [];
  for (let i = 0; i < 7_400; i++) jobs.push(job(`${threads[i % 300]}:${i}`, threads[i % 300]!, 1_000 + (i % 300)));
  for (let i = 0; i < 9_900; i++) conversations.push(conversation(`${threads[i % 300]}:c${i}`, 2_000 + i));
  return { lists: { jobs, conversations }, page: pageHolds({ jobs, conversations }) };
}

/** Merges a hello into what the page holds and checks every bucket's digest and every row against the server's lists. */
function mergesToServer(page: ReturnType<typeof pageHolds>, lists: ReturnType<typeof helloLists>, server: Lists): void {
  const hello = { jobs: lists.jobs.map(json => JSON.parse(json) as Row), conversations: lists.conversations.map(json => JSON.parse(json) as Row) };
  for (const name of PARTIAL_LISTS) {
    const merged = mergeHello(name, page[name] as unknown as Row[], page.times, hello[name], lists.times, [], Object.keys(lists.rows?.[name] ?? {}).map(Number), lists.gone?.[name] ?? []) as Row[];
    const groups = byBucket(merged);
    for (const [bucket, digest] of Object.entries(lists.rows?.[name] ?? {})) assert.equal(bucketDigest(groups[Number(bucket)]!), digest, `${name} bucket ${bucket}`);
    const rows = new Map((server[name] as unknown as Row[]).map(row => [row.id, JSON.stringify(row)]));
    const mine = untimed(name, merged as never, lists.times) as Row[];
    assert.equal(mine.length, rows.size, `${name}: as many rows as the server's`);
    for (const row of mine) assert.equal(JSON.stringify(row), rows.get(row.id), `${name}: ${row.id}`);
  }
}

test("a row that changed or left with no event still reaches a page that names its last row event", () => {
  // On live on 12-03 a job left the list with no job_removed, and a node page kept it, so its bucket's digest stayed wrong
  // (~/work/d2-return-hello/after2.jsonl, return 4).
  const { lists: { jobs, conversations }, page } = liveSized();
  const marks = new RowMarks("boot1");
  const kept: { base?: HelloBase } = {};
  helloLists(new URLSearchParams(), { jobs, conversations }, kept, { marks });
  const seen = marks.n;
  const now = { jobs: [...jobs], conversations: [...conversations] };
  const leftId = now.jobs[40]!.id;
  now.jobs.splice(40, 1);
  now.conversations[77] = { ...now.conversations[77]!, preview: "changed with no event" } as ConversationSummary;
  // A job whose thread time moved with no event, so the conversations and jobs at that thread's time change form.
  now.jobs[300] = { ...now.jobs[300]!, updatedAt: 99_999 } as AgentSummary;
  const held = new URLSearchParams({ jobs: digests(page.jobs), conversations: digests(page.conversations) });
  const lists = helloLists(held, now, kept, { marks, since: seen });
  assert.deepEqual(lists.gone?.jobs, [leftId], "the job that left goes in gone");
  assert.ok(lists.conversations.some(json => json.includes("changed with no event")), "the changed conversation goes");
  assert.ok(marks.after("jobs", now.jobs[300]!.id, seen) && marks.after("conversations", now.conversations[77]!.id, seen));
  assert.ok(lists.jobs.length < 30 && lists.conversations.length < 30, `${lists.jobs.length} jobs and ${lists.conversations.length} conversations go`);
  mergesToServer(page, lists, now);
  // An event on the row later numbers it again, so a page that took that event no longer gets it.
  marks.mark(["conversations"], [now.conversations[77]!.id], marks.next());
  assert.ok(!marks.after("conversations", now.conversations[77]!.id, marks.n));
  assert.ok(marks.after("jobs", now.jobs[300]!.id, marks.n), "a row no event numbered goes to every page");
  assert.equal(ALWAYS, Number.MAX_SAFE_INTEGER);
});

test("a page's mark of the server before a hand-over holds at its successor, which sends only the rows changed since", () => {
  // Until 12-03 a return 2 s after a hand-over got whole buckets: 2,574,998 characters (~/work/d2-return-hello/after120.jsonl).
  const { lists: { jobs, conversations }, page } = liveSized();
  const old = new RowMarks("boot1");
  const oldKept: { base?: HelloBase } = {};
  helloLists(new URLSearchParams(), { jobs, conversations }, oldKept, { marks: old });
  for (let i = 0; i < 50; i++) old.mark(["jobs"], [jobs[i]!.id], old.next());
  const seen = old.n;
  // The page took every event; then the old server sent 5 more and stopped, and the state changed once more between its stop and the
  // successor's read, with no event.
  const now = { jobs: [...jobs], conversations: [...conversations] };
  for (let i = 0; i < 5; i++) {
    now.jobs[1000 + i] = { ...now.jobs[1000 + i]!, status: "working" } as AgentSummary;
    old.mark(["jobs"], [now.jobs[1000 + i]!.id], old.next());
  }
  helloLists(new URLSearchParams(), now, oldKept, { marks: old });
  const saved = JSON.parse(JSON.stringify(old.saved(seenRows(oldKept.base!))));
  now.conversations[500] = { ...now.conversations[500]!, preview: "changed during the hand-over" } as ConversationSummary;
  const leftId = now.jobs[2000]!.id;
  now.jobs.splice(2000, 1);

  const fresh = RowMarks.from(saved, "boot2");
  assert.ok(fresh.knows("boot1") && fresh.knows("boot2") && !fresh.knows("boot0"));
  assert.equal(fresh.n, old.n, "the successor numbers on from the old server's last row event");
  const mark = markParam("boot1", seen);
  assert.equal(parseMark(mark, "boot1", fresh.n), seen);
  const held = new URLSearchParams({ jobs: digests(page.jobs), conversations: digests(page.conversations) });
  const kept: { base?: HelloBase } = {};
  const lists = helloLists(held, now, kept, { marks: fresh, since: seen });
  assert.deepEqual(lists.partial, { jobs: [], conversations: [] }, "no bucket goes whole");
  assert.equal(lists.jobs.length, 5, "the 5 jobs the page missed go");
  assert.equal(lists.conversations.length, 1, "the conversation changed during the hand-over goes");
  assert.deepEqual(lists.gone?.jobs, [leftId]);
  mergesToServer(page, lists, now);
  // Saved marks of another shape are no marks.
  assert.ok(!RowMarks.from({ boots: "x" }, "boot3").knows("boot1"));
  assert.ok(!RowMarks.from(null, "boot3").knows("boot1"));
});

test("a mark from another server, or past the server's last row event, is no mark, so the hello sends whole buckets", () => {
  assert.equal(parseMark(markParam("boot1", 7), "boot1", 9), 7);
  assert.equal(parseMark(markParam("boot0", 7), "boot1", 9), undefined, "a mark of the server before a hand-over");
  assert.equal(parseMark(markParam("boot1", 12), "boot1", 9), undefined, "a mark the server never sent");
  assert.equal(parseMark("boot1.x", "boot1", 9), undefined);
  assert.equal(parseMark(null, "boot1", 9), undefined);
});

const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-hello-rows-"));
after(() => rmSync(dataDir, { recursive: true, force: true }));

type Hello = Extract<LiveEvent, { type: "hello" }>;
/** A socket's hello with its parts joined. */
async function helloOn(live: LiveClient): Promise<Hello> {
  const hello = (await live.waitFor(e => e.type === "hello")) as Hello;
  const jobs = [...hello.jobs];
  const conversations = [...hello.conversations];
  for (let part = 0; part < (hello.parts ?? 0); part++) {
    await live.waitFor(e => e.type === "list_part" && live.events.filter(x => x.type === "list_part").length > part);
    const one = live.events.filter(e => e.type === "list_part")[part] as Extract<LiveEvent, { type: "list_part" }>;
    jobs.push(...one.jobs);
    conversations.push(...one.conversations);
  }
  return { ...hello, jobs, conversations };
}

test("on the fixture server a page that dropped its socket gets back only the rows the events since its last one changed", async () => {
  const host = new FixtureHost();
  seedFixture(host, dataDir);
  const s = await start({ dataDir, host });
  try {
    const query = "times=ids&hosts=boxes";
    const first = await s.live(`?${query}`);
    const hello = await helloOn(first);
    assert.equal(typeof hello.n, "number", "the hello names the last row event");
    // The page holds the hello's lists and the events after it, as stores.svelte.ts does for these types.
    let jobs = untimed("jobs", hello.jobs, hello.times) as unknown as Row[];
    let conversations = untimed("conversations", hello.conversations, hello.times) as unknown as Row[];
    let heard = hello.n!;
    const take = (event: LiveEvent) => {
      if (event.type === "job") jobs = [...jobs.filter(row => row.id !== event.job.id), event.job as unknown as Row];
      else if (event.type === "job_removed") jobs = jobs.filter(row => row.id !== event.id);
      else if (event.type === "conversation") conversations = [...conversations.filter(row => row.id !== event.conversation.id), event.conversation as unknown as Row];
      else if (event.type === "status") {
        const set = (rows: Row[]) => rows.map(row => (row.id === event.conversation && row.status !== event.status ? { ...row, status: event.status } : row));
        jobs = set(jobs);
        conversations = set(conversations);
      } else if (event.type === "times") {
        const ids = new Set(event.ids);
        jobs = jobs.map(row => (ids.has(row.id) && row.updatedAt !== event.at ? { ...row, updatedAt: event.at } : row));
        conversations = conversations.map(row => (ids.has(row.id) && row.lastActivityAt !== event.at ? { ...row, lastActivityAt: event.at } : row));
      } else return;
      if (event.n !== undefined) heard = event.n;
    };
    // A change the page takes while its socket is open.
    await s.app.boards.addWake(ids.cutover, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "waits on CI" });
    await s.app.threads.refresh();
    const before = heard;
    await until(async () => first.events.length, () => first.events.some(e => (e as { n?: number }).n !== undefined && (e as { n: number }).n > before));
    for (const event of first.events.slice(first.events.indexOf(first.events.find(e => e.type === "hello")!) + 1)) take(event);
    assert.ok(heard > hello.n!, "the page took a numbered row event");
    first.close();

    // A change while the socket is down, which no event brings to this page: a new job of the cutover thread.
    const cutover = host.threadsById.get(ids.cutover)!;
    host.addChild(cutover, 1, "a job while the page is away", Date.now());
    cutover.row.updatedAt = Date.now();
    await s.app.threads.refresh();

    const held = pageHolds({ jobs: jobs as never, conversations: conversations as never });
    const second = await s.live(`?${query}&jobs=${digests(held.jobs)}&conversations=${digests(held.conversations)}&n=${markParam(hello.events.boot, heard)}`);
    const next = await helloOn(second);
    second.close();
    const fresh = await s.live(`?${query}`);
    const whole = await helloOn(fresh);
    fresh.close();
    for (const name of PARTIAL_LISTS) {
      const rows = next.rows?.[name] ?? {};
      assert.deepEqual(next.partial?.[name] ?? [], [], `${name}: no bucket goes whole`);
      const sent = next[name] as Row[];
      const mine = new Map((held[name] as Row[]).map(row => [row.id, JSON.stringify(row)]));
      for (const row of sent) assert.notEqual(mine.get(row.id), JSON.stringify(row), `${name}: ${row.id} went though the page held it`);
      const merged = mergeHello(name, held[name] as Row[], held.times, sent, next.times, [], Object.keys(rows).map(Number), next.gone?.[name] ?? []) as Row[];
      const groups = byBucket(merged);
      for (const [bucket, digest] of Object.entries(rows)) assert.equal(bucketDigest(groups[Number(bucket)]!), digest, `${name} bucket ${bucket}`);
      const server = new Map((untimed(name, whole[name] as never, whole.times) as Row[]).map(row => [row.id, JSON.stringify(row)]));
      const after = untimed(name, merged as never, next.times) as Row[];
      assert.equal(after.length, server.size, `${name}: as many rows as the server's`);
      for (const row of after) assert.equal(JSON.stringify(row), server.get(row.id), `${name}: ${row.id}`);
    }
    assert.ok(Object.keys(next.rows?.jobs ?? {}).length > 0 && next.jobs.length > 0, "the job made while the page was away comes");
  } finally {
    await s.close();
  }
});

test("on the fixture server a page's mark holds across a restart on the same data dir, so its return gets rows, not whole buckets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-hello-rows-restart-"));
  try {
    const host = new FixtureHost();
    seedFixture(host, dir);
    const query = "times=ids&hosts=boxes";
    const s1 = await start({ dataDir: dir, host });
    let mark: string;
    let held: ReturnType<typeof pageHolds>;
    try {
      const first = await s1.live(`?${query}`);
      const hello = await helloOn(first);
      held = pageHolds({ jobs: untimed("jobs", hello.jobs, hello.times) as never, conversations: untimed("conversations", hello.conversations, hello.times) as never });
      mark = markParam(hello.events.boot, hello.n!);
      first.close();
    } finally {
      await s1.close();
    }
    // A change while no server runs, which no event brings to the page.
    const cutover = host.threadsById.get(ids.cutover)!;
    host.addChild(cutover, 1, "a job during the restart", Date.now());
    cutover.row.updatedAt = Date.now();
    const s2 = await start({ dataDir: dir, host });
    try {
      const page = await s2.live(`?${query}&jobs=${digests(held.jobs)}&conversations=${digests(held.conversations)}&n=${mark}`);
      const next = await helloOn(page);
      page.close();
      assert.notEqual(next.events.boot, mark.slice(0, mark.lastIndexOf(".")), "a new server");
      for (const name of PARTIAL_LISTS) assert.deepEqual(next.partial?.[name] ?? [], [], `${name}: no bucket goes whole`);
      assert.ok(Object.keys(next.rows?.jobs ?? {}).length > 0, "the jobs bucket that differs goes as rows");
      assert.ok(next.jobs.some(row => (row as Row).name === "a job during the restart" || JSON.stringify(row).includes("during the restart")), "the job made during the restart comes");
      const fresh = await s2.live(`?${query}`);
      const whole = await helloOn(fresh);
      fresh.close();
      for (const name of PARTIAL_LISTS) {
        const merged = mergeHello(name, held[name] as Row[], held.times, next[name] as Row[], next.times, [], Object.keys(next.rows?.[name] ?? {}).map(Number), next.gone?.[name] ?? []) as Row[];
        const server = new Map((untimed(name, whole[name] as never, whole.times) as Row[]).map(row => [row.id, JSON.stringify(row)]));
        const after = untimed(name, merged as never, next.times) as Row[];
        assert.equal(after.length, server.size, `${name}: as many rows as the server's`);
        for (const row of after) assert.equal(JSON.stringify(row), server.get(row.id), `${name}: ${row.id}`);
      }
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on the fixture server a return that names the sidebar, agents and times it holds gets none of them back when they are the same", async () => {
  // Until 12-03 every hello carried all three: 52,375 characters on live with no changed row (~/work/d2-return-hello/fields.jsonl).
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-hello-parts-"));
  const host = new FixtureHost();
  seedFixture(host, dir);
  const s = await start({ dataDir: dir, host });
  try {
    const query = "times=ids&hosts=boxes&sidebar=rows";
    const first = await s.live(`?${query}`);
    const hello = await helloOn(first);
    first.close();
    const held = pageHolds({ jobs: untimed("jobs", hello.jobs, hello.times) as never, conversations: untimed("conversations", hello.conversations, hello.times) as never });
    const lists = `jobs=${digests(held.jobs)}&conversations=${digests(held.conversations)}&n=${markParam(hello.events.boot, hello.n!)}`;
    const named = (sidebar: unknown, agents: unknown, times: unknown) =>
      `${PART_PARAM.sidebar}=${partDigest("sidebar", sidebar)}&${PART_PARAM.agents}=${partDigest("agents", agents)}&${PART_PARAM.times}=${partDigest("times", times)}`;
    const raw = async (url: string): Promise<{ text: string; hello: Hello }> => {
      const live = await s.live(url);
      const next = await helloOn(live);
      live.close();
      return { text: JSON.stringify(next), hello: next };
    };

    // The page builds its times from its own job list, newest first, so they come in another order than the server's.
    const reordered = Object.fromEntries(Object.entries(held.times).reverse());
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(hello.times));
    const same = await raw(`?${query}&${lists}&${named(hello.sidebar, hello.agents, reordered)}`);
    assert.deepEqual(same.hello.same, ["sidebar", "agents", "times"]);
    for (const part of HELLO_PARTS) assert.equal(part in same.hello, false, `${part} stays out`);
    const whole = await raw(`?${query}&${lists}`);
    assert.equal(whole.hello.same, undefined, "a page that names no part gets each");
    assert.ok(same.text.length * 2 < whole.text.length, `${same.text.length} chars against ${whole.text.length}`);

    // A part the page holds otherwise comes whole, and only that one.
    const agents = hello.agents.map((agent, at) => (at === 0 ? { ...agent, name: `${agent.name} old` } : agent));
    const one = await raw(`?${query}&${lists}&${named(hello.sidebar, agents, held.times)}`);
    assert.deepEqual(one.hello.same, ["sidebar", "times"]);
    assert.deepEqual(one.hello.agents, hello.agents);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
