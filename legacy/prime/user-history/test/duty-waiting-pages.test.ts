// From 11-21 to 11-28 the Wiki dream started 106 jobs. A followed page with more than 40 min of its window left waited with no handOff, so a
// run beside a dream job at work never handed it that page, and the page started a job of its own once it was due. A replay of that week
// (~/work/d4-job-starts-261129/replay.py) gave 95 jobs instead of 102 when a job at work takes the waiting pages, with fewer minutes past a
// window end. A waiting page now carries handOff and `waits`: a job at work gets it, and a run with no job at work starts none for it.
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
const waiting = (path: string): FlaggedSlice => ({ kind: "stale_vs_code", item: path, excerpt: `${path} behind since 11:30Z, counted from 12:40Z`, sig: "2026-11-27T22:13:59.999Z", handOff: true, waits: true });

async function scene(live: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "duty-waiting-pages-"));
  const pages = ["apps/a.html", "apps/b.html", "apps/c.html"];
  const output = join(dir, "output.json");
  await writeFile(output, JSON.stringify({ metrics: { wiki_problems: 0, wiki_problems_following: 0 }, flagged: pages.map(waiting) }));
  const precheck = join(dir, "precheck.mjs");
  await writeFile(precheck, `import { copyFileSync } from "node:fs"; copyFileSync(${JSON.stringify(output)}, process.env.OUTPUT_FILE);`);
  const lastDetail = join(dir, "d4-261128-2005.json");
  await writeFile(lastDetail, JSON.stringify({ metrics: { wiki_problems: 0, wiki_problems_following: 0 }, flagged: pages.map(waiting) }));
  let now = Date.parse("2026-11-28T11:40:00Z");
  const store = new DutyStore(dir);
  const duty: Duty = {
    id: "d4", name: "Wiki dream", ownerWords: "the main wiki all articles ... should always be up to date", goal: "the wiki matches the code",
    metrics: [{ key: "wiki_problems", label: "Wiki problems", op: "<=", target: 0, headline: true }], schedule: { kind: "daily", at: "01:30" },
    precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "fix it", status: "active", boardGoal: "p200",
    createdAt: now - 40 * 24 * 60 * MIN, updatedAt: now - 40 * 24 * 60 * MIN, runCount: 2720, lastSlotAt: dailySlot("01:30", now), lastRunAt: now - 10 * 60 * MIN,
  };
  await store.update(CHAT, duties => { duties.push(duty); });
  const jobAt = now - 20 * MIN;
  const summary = "wiki_problems 0 (on target); all 4 on target";
  const jobRun: DutyRunRecord = { duty: "d4", at: jobAt, slot: jobAt, trigger: "push", ms: 168_473, verdict: "met", metrics, summary,
    parts: { wiki_problems_following: result(4) }, job: JOB, ...live ? {} : { after: { at: now - 17 * MIN, verdict: "met", metrics, summary, parts: { wiki_problems_following: result(0) } } } };
  const read: DutyRunRecord = { duty: "d4", at: now - 16 * MIN, slot: now - 16 * MIN, trigger: "push", ms: 150_000, verdict: "met", metrics, summary, detail: lastDetail,
    parts: { wiki_problems_following: result(0) } };
  await store.appendRun(CHAT, jobRun);
  await store.appendRun(CHAT, read);
  const steers: { job: string; text: string }[] = [];
  const started: string[] = [];
  const duties = new Duties(store, {
    isChat: async () => true, now: () => now, tickMs: 0, node: process.execPath,
    jobs: {
      chat: async id => ({ id, name: "AI harness developer environment", cwd: dir, board: id }),
      working: async job => live && job.id === JOB.id, retire: async () => {},
      start: async (_chat, name) => { started.push(name); return { id: `job-${started.length}`, name }; },
      kept: async () => null, reported: async () => false, steer: async (job, text) => { steers.push({ job: job.id, text }); },
    },
    checkIn: { view: async () => ({ everyMs: 60 * MIN }) as CheckInView, set: async () => null, run: async () => {} },
    board: async () => ({ v: 2, rev: 1, updatedAt: "", todos: [], plan: [] }),
    fixLive: async () => false,
  });
  return { dir, store, duties, steers, started };
}

test("a push run with only waiting pages and no dream job at work starts no job", async () => {
  const { dir, store, duties, started, steers } = await scene(false);
  try {
    await duties.tick();
    await duties.settled();
    const newest = (await store.runs(CHAT))[0]!;
    assert.equal(newest.trigger, "push", "the 15-min read of a duty with parts ran");
    assert.deepEqual(started, [], "3 pages with more than 40 min left wait for a due page or a job at work");
    assert.equal(steers.length, 0);
    duties.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a push run beside a dream job at work hands it the waiting pages and starts no job", async () => {
  const { dir, store, duties, started, steers } = await scene(true);
  try {
    await duties.tick();
    await duties.settled();
    assert.deepEqual(started, []);
    assert.equal(steers.length, 1);
    assert.equal(steers[0]!.job, JOB.id);
    assert.match(steers[0]!.text, /3 flagged items/);
    const newest = (await store.runs(CHAT))[0]!;
    assert.match(newest.summary, /handed it 3 new flagged items$/);
    duties.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
