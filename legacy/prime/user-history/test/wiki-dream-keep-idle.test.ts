// A Wiki dream job's report ends its turn, and until 11-29 the next scan archived it, so a page that fell behind a few minutes later started a
// job of its own. Of the 95 job starts a replay of 11-21 to 11-28 gave after 1f4669c14, 81 came less than 60 min after the last job ended. An
// ended dream job now stays up until it is idle DREAM_KEEP_IDLE_MS and takes a later run's pages; the replay gave 24 starts in place of 95
// (~/work/d4-job-starts-261129/keep-idle.py).
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Duties } from "../src/chat-duty-run.ts";
import { DutyStore } from "../src/chat-duty-store.ts";
import { dailySlot, type Duty, type DutyRunRecord, type FlaggedSlice, type MetricResult } from "../src/shared/chat-duties.ts";
import type { CheckInView } from "../src/shared/types.ts";

const CHAT = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const MIN = 60_000;
const JOB = { id: "01a221e4-fcc7-70be-9293-772dfc31e05a", name: "wiki dream AI harness developer environment 11-28 20:20" };

const result = (value: number): MetricResult => ({ value, target: 0, op: "<=", met: value <= 0 });
const metrics = { wiki_problems: result(0) };
const due = (path: string): FlaggedSlice => ({ kind: "stale_vs_code", item: path, excerpt: `${path} behind since 11:10Z, counted from 12:20Z`, sig: "2026-11-28T11:10:00.000Z", handOff: true });

async function scene(idleMin: number, readAgoMin = 16) {
  const dir = await mkdtemp(join(tmpdir(), "wiki-dream-keep-idle-"));
  const pages = ["apps/a.html", "apps/b.html", "apps/c.html"];
  const output = join(dir, "output.json");
  await writeFile(output, JSON.stringify({ metrics: { wiki_problems: 0, wiki_problems_following: 3 }, flagged: pages.map(due) }));
  const precheck = join(dir, "precheck.mjs");
  await writeFile(precheck, `import { copyFileSync } from "node:fs"; copyFileSync(${JSON.stringify(output)}, process.env.OUTPUT_FILE);`);
  const lastDetail = join(dir, "d4-261128-2005.json");
  await writeFile(lastDetail, JSON.stringify({ metrics: { wiki_problems: 0, wiki_problems_following: 0 }, flagged: [] }));
  const now = Date.parse("2026-11-28T11:40:00Z");
  const store = new DutyStore(dir);
  const duty: Duty = {
    id: "d4", name: "Wiki dream", ownerWords: "the main wiki all articles ... should always be up to date", goal: "the wiki matches the code",
    metrics: [{ key: "wiki_problems", label: "Wiki problems", op: "<=", target: 0, headline: true }], schedule: { kind: "daily", at: "01:30" },
    precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "fix it", status: "active", boardGoal: "p200",
    createdAt: now - 40 * 24 * 60 * MIN, updatedAt: now - 40 * 24 * 60 * MIN, runCount: 2720, lastSlotAt: dailySlot("01:30", now), lastRunAt: now - 10 * 60 * MIN,
  };
  await store.update(CHAT, duties => { duties.push(duty); });
  const jobAt = now - idleMin * MIN - 10 * MIN;
  const summary = "wiki_problems 0 (on target); all 4 on target";
  const jobRun: DutyRunRecord = { duty: "d4", at: jobAt, slot: jobAt, trigger: "push", ms: 168_473, verdict: "met", metrics, summary,
    parts: { wiki_problems_following: result(4) }, job: JOB, after: { at: now - idleMin * MIN, verdict: "met", metrics, summary, parts: { wiki_problems_following: result(0) } } };
  const read: DutyRunRecord = { duty: "d4", at: now - readAgoMin * MIN, slot: now - readAgoMin * MIN, trigger: "push", ms: 150_000, verdict: "met", metrics, summary, detail: lastDetail,
    parts: { wiki_problems_following: result(0) } };
  await store.appendRun(CHAT, jobRun);
  if (idleMin > readAgoMin) await store.appendRun(CHAT, read);
  const lastReply = now - idleMin * MIN;
  const steers: { job: string; text: string }[] = [];
  const started: string[] = [];
  const stopped: string[] = [];
  const retired: string[] = [];
  const duties = new Duties(store, {
    isChat: async () => true, now: () => now, tickMs: 0, node: process.execPath,
    jobs: {
      chat: async id => ({ id, name: "AI harness developer environment", cwd: dir, board: id }),
      working: async () => false, retire: async job => { retired.push(job.id); },
      start: async (_chat, name) => { started.push(name); return { id: `job-${started.length}`, name }; },
      kept: async () => null, reported: async () => true, steer: async (job, text) => { steers.push({ job: job.id, text }); },
      ended: async (last, older = []) => [...last, ...older], stop: async job => { stopped.push(job.id); },
      repliedSince: async (_job, since) => lastReply >= since,
    },
    checkIn: { view: async () => ({ everyMs: 60 * MIN }) as CheckInView, set: async () => null, run: async () => {} },
    board: async () => ({ v: 2, rev: 1, updatedAt: "", todos: [], plan: [] }),
    fixLive: async () => false,
  });
  return { dir, store, duties, steers, started, stopped, retired };
}

test("an ended dream job idle 20 min stays up and takes a push run's due pages, and no job starts", async () => {
  const { dir, store, duties, started, steers, stopped, retired } = await scene(20);
  try {
    await duties.tick();
    await duties.settled();
    assert.deepEqual(started, [], "the ended job takes the 3 pages");
    assert.deepEqual(stopped, [], "the scan does not archive a dream job idle under 60 min");
    assert.deepEqual(retired, []);
    assert.equal(steers.length, 1);
    assert.equal(steers[0]!.job, JOB.id);
    assert.match(steers[0]!.text, /3 flagged items/);
    assert.match(steers[0]!.text, /keeps you up to take its new items until you are idle 60 min/);
    const newest = (await store.runs(CHAT))[0]!;
    assert.equal(newest.trigger, "push");
    assert.equal(newest.job, undefined);
    assert.deepEqual(newest.handed, JOB, "the run names the job it handed its pages to, which d9 reads as the duty's owner");
    assert.ok(newest.summary.includes(`the last job is idle under 60 min and takes the run's items (job ${JOB.name}); handed it 3 new flagged items`), newest.summary);
    duties.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an ended dream job idle 70 min is archived, and a push run with due pages starts a new job", async () => {
  const { dir, duties, started, steers, retired } = await scene(70);
  try {
    await duties.tick();
    await duties.settled();
    assert.equal(started.length, 1);
    assert.deepEqual(steers, []);
    assert.deepEqual(retired, [JOB.id]);
    duties.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a scan with no run going archives an ended dream job only once it is idle 60 min", async () => {
  for (const [idleMin, archived] of [[20, false], [70, true]] as const) {
    const { dir, duties, started, steers, stopped } = await scene(idleMin, 5);
    try {
      await duties.tick();
      await duties.settled();
      assert.deepEqual(started, [], "a read 5 min ago owes no push run");
      assert.deepEqual(steers, []);
      assert.deepEqual(stopped, archived ? [JOB.id] : [], `idle ${idleMin} min`);
      duties.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
