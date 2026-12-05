/**
 * The old server's stop in a hand-over holds the calls that come in its window, since it passes late calls on its kept connections. On live
 * on 12-05 its stop held them 500 to 1,325 ms in one turn (07:12:19Z, ~/.pi/agent/chat/requests/2026-12-05.jsonl `late`): the thread
 * list's save, then the hello lists built again to digest every row for the row marks' save. The stop now saves the marks with the
 * digests of the last hello, and runs the two saves in two turns.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/stop-window.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RowMarks } from "../../server/row-marks.ts";
import { byBucket, bucketDigest, digests, markParam, mergeHello, PARTIAL_LISTS, threadTimes, timed, untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_IDS as ids, seedFixture } from "../../server/fixture/seed.ts";
import { start, until, type LiveClient } from "./helpers.ts";

type Row = { id: string } & Record<string, unknown>;
type Hello = Extract<LiveEvent, { type: "hello" }>;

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

/**
 * The rows and the last event number after a page takes `events`, as a page applies them. A running job's time moves on its own, so two
 * hellos taken apart differ in it unless the page takes the events between them.
 */
function takeEvents(lists: { jobs: Row[]; conversations: Row[] }, events: readonly LiveEvent[], heard: number, upTo = Infinity): { jobs: Row[]; conversations: Row[]; heard: number } {
  let { jobs, conversations } = lists;
  for (const event of events) {
    const n = (event as { n?: number }).n;
    if (n !== undefined && n > upTo) break;
    if (event.type === "job") jobs = [...jobs.filter(row => row.id !== event.job.id), event.job as unknown as Row];
    else if (event.type === "job_removed") jobs = jobs.filter(row => row.id !== event.id);
    else if (event.type === "conversation") conversations = [...conversations.filter(row => row.id !== event.conversation.id), event.conversation as unknown as Row];
    else if (event.type === "status") {
      const set = (rows: Row[]) => rows.map(row => (row.id === event.conversation && row.status !== event.status ? { ...row, status: event.status } : row));
      jobs = set(jobs);
      conversations = set(conversations);
    } else if (event.type === "times") {
      const at = new Set(event.ids);
      jobs = jobs.map(row => (at.has(row.id) && row.updatedAt !== event.at ? { ...row, updatedAt: event.at } : row));
      conversations = conversations.map(row => (at.has(row.id) && row.lastActivityAt !== event.at ? { ...row, lastActivityAt: event.at } : row));
    } else continue;
    if (n !== undefined) heard = n;
  }
  return { jobs, conversations, heard };
}

test("a stop builds no hello lists, and a page that took the events after the last hello gets back only the row changed with none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-stop-window-"));
  try {
    const host = new FixtureHost();
    seedFixture(host, dir);
    const query = "times=ids&hosts=boxes";
    const s1 = await start({ dataDir: dir, host });
    let jobs: Row[] = [], conversations: Row[] = [], heard = 0, boot = "";
    let built = 0;
    try {
      const page = await s1.live(`?${query}`);
      const hello = await helloOn(page);
      boot = hello.events.boot;
      jobs = untimed("jobs", hello.jobs, hello.times) as unknown as Row[];
      conversations = untimed("conversations", hello.conversations, hello.times) as unknown as Row[];
      heard = hello.n!;
      // Row events after the last hello, which the page takes while its socket is open.
      await s1.app.boards.addWake(ids.cutover, { on: { kind: "time", at: Date.now() + 3_600_000 }, note: "waits on CI" });
      await s1.app.threads.refresh();
      const before = heard;
      await until(async () => page.events.length, () => page.events.some(e => (e as { n?: number }).n !== undefined && (e as { n: number }).n > before));
      ({ jobs, conversations, heard } = takeEvents({ jobs, conversations }, page.events.slice(page.events.findIndex(e => e.type === "hello") + 1), heard));
      assert.ok(heard > hello.n!, "the page took row events numbered after its hello");
      page.close();
      const app = s1.app as unknown as { helloSource(): unknown };
      const source = app.helloSource.bind(app);
      app.helloSource = () => {
        built += 1;
        return source();
      };
    } finally {
      await s1.close();
    }
    assert.equal(built, 0, "the stop built the hello lists");

    // A change while no server runs, which no event brings to the page.
    const cutover = host.threadsById.get(ids.cutover)!;
    host.addChild(cutover, 1, "a job during the restart", Date.now());
    cutover.row.updatedAt = Date.now();
    const s2 = await start({ dataDir: dir, host });
    try {
      const times = threadTimes(jobs as never);
      const held = { times, jobs: timed("jobs", jobs as never, times) as Row[], conversations: timed("conversations", conversations as never, times) as Row[] };
      const back = await s2.live(`?${query}&jobs=${digests(held.jobs)}&conversations=${digests(held.conversations)}&n=${markParam(boot, heard)}`);
      const next = await helloOn(back);
      const fresh = await s2.live(`?${query}`);
      const whole = await helloOn(fresh);
      fresh.close();
      // The rows the page holds when the second hello is built: its return's rows and the row events numbered up to that hello. On 12-05
      // at box load 302 a list read between the two hellos moved the running job's time 2.8 s, and the compare read it as a lost row.
      if (whole.n! > next.n!) await until(async () => back.events.length, () => back.events.some(e => ((e as { n?: number }).n ?? 0) >= whole.n!));
      back.close();
      const later = back.events.slice(back.events.findIndex(e => e.type === "hello") + 1);
      for (const name of PARTIAL_LISTS) {
        assert.deepEqual(next.partial?.[name] ?? [], [], `${name}: no bucket goes whole`);
        const sent = next[name] as Row[];
        const mine = new Map(held[name].map(row => [row.id, JSON.stringify(row)]));
        for (const row of sent) assert.notEqual(mine.get(row.id), JSON.stringify(row), `${name}: ${row.id} went though the page held it`);
        const rows = next.rows?.[name] ?? {};
        const merged = mergeHello(name, held[name], held.times, sent, next.times, [], Object.keys(rows).map(Number), next.gone?.[name] ?? []) as Row[];
        const groups = byBucket(merged);
        for (const [bucket, digest] of Object.entries(rows)) assert.equal(bucketDigest(groups[Number(bucket)]!), digest, `${name} bucket ${bucket}`);
        const server = new Map((untimed(name, whole[name] as never, whole.times) as Row[]).map(row => [row.id, JSON.stringify(row)]));
        const taken = untimed(name, merged as never, next.times) as Row[];
        const after = takeEvents({ jobs: name === "jobs" ? taken : [], conversations: name === "conversations" ? taken : [] }, later, next.n!, whole.n!)[name];
        assert.equal(after.length, server.size, `${name}: as many rows as the server's`);
        for (const row of after) assert.equal(JSON.stringify(row), server.get(row.id), `${name}: ${row.id}`);
      }
      assert.ok(next.jobs.some(row => JSON.stringify(row).includes("during the restart")), "the job made during the restart comes");
    } finally {
      await s2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stop lets a call that came during the thread list's save run before the marks' save", async () => {
  const s = await start();
  const order: string[] = [];
  const app = s.app as unknown as { keepMarks(): void; threads: { stop(): number } };
  const stopThreads = app.threads.stop.bind(app.threads);
  app.threads.stop = () => {
    const watched = stopThreads();
    setImmediate(() => order.push("call"));
    return watched;
  };
  const keepMarks = app.keepMarks.bind(app);
  app.keepMarks = () => {
    order.push("marks");
    keepMarks();
  };
  await s.close();
  assert.deepEqual(order, ["call", "marks"]);
});

test("the marks a server keeps without a hello of its own are the ones it carried, with their row event number", () => {
  const old = new RowMarks("boot1");
  for (const id of ["j0", "j2", "j3"]) old.mark(["jobs"], [id], old.next());
  const saved = JSON.parse(JSON.stringify(old.saved({ jobs: [{ id: "j0", digest: "d0" }, { id: "j1", digest: "d1" }], conversations: [] })));
  assert.equal(saved.seenN, 0, "the digests are as of the last hello, before the 3 events");
  const middle = RowMarks.from(saved, "boot2");
  middle.mark(["jobs"], ["j4"], middle.next());
  assert.ok(middle.carried);
  const kept = JSON.parse(JSON.stringify(middle.saved(undefined)));
  assert.deepEqual(kept.seen.jobs, [["j0", "d0"], ["j1", "d1"]]);
  assert.equal(kept.seenN, 0);
  assert.equal(kept.n, 4);
  // The third server's first hello: j1 changed with no event, and j0 by the events, so only j1 goes to every page.
  const last = RowMarks.from(kept, "boot3");
  last.saw("jobs", { rows: [{ id: "j0", digest: "d0-new" }, { id: "j1", digest: "d1-new" }] });
  assert.ok(!last.after("jobs", "j0", 4), "a row an event numbered keeps its number");
  assert.ok(last.after("jobs", "j1", 4), "a row that changed with no event goes to every page");
  // A save from before 12-05 has no seenN: its digests are as of its last event.
  const older = RowMarks.from({ ...kept, seenN: undefined }, "boot3");
  older.saw("jobs", { rows: [{ id: "j0", digest: "d0-new" }] });
  assert.ok(older.after("jobs", "j0", 4));
});
