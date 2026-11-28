/**
 * A missed metric whose open fix step waits on the owner starts no job, on a scheduled run and as a push run, and its chat is told nothing
 * for it; the run says what it waits on. The hold is the board's own (`boardHold`): an open For you todo that links the step or that the
 * step's wait names. A miss with no such step still starts its job, and so does the same miss once the todo is answered.
 * The case is Crawler guy's d6 "Meta Ads crawl" on 11-29: its step p17 (d6/meta_walk_age_min, blocked) waited for "t4", the owner's open
 * todo on the proxy plan, which carried no step field. The duty runner read a hold only from a todo's step field, so the 14 d6 runs from
 * 03:00 KST on 11-27 to 03:14 KST on 11-29 each started a job that could move nothing.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-owner-hold.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Duty, DutyRunRecord } from "../../web/src/lib/api/shared/chat-duties.ts";
import type { ChatBoard, PlanItem } from "../../web/src/lib/api/types.ts";
import type { DutyFile } from "../../server/boards.ts";
import { fixesOn, heldForOwner, measure, ownerWait, unheldMisses } from "../../server/duty-run.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
const SUMMARY = "meta_walk_age_min 10080 min (target at most 30 min); not measured: the precheck wrote the placeholder 999999 for meta_walk_cycle_days";
/** d6's precheck output of 03:14 KST on 11-29, from ~/.pi/agent/chat/agents/ag_crawler-guy/duties/d6-261129-031448.json. */
const OUTPUT = {
  n: { meta_walk_age_min: 0, meta_walk_cycle_days: 0 }, metrics: { meta_walk_age_min: 10080, meta_walk_cycle_days: 999999 },
  flagged: [
    { kind: "unmeasured", excerpt: "Not measured this run, so the value is 999999 or -999999 and counts as a miss: meta_walk_cycle_days. Fix the source error or stale monitor item first." },
    { kind: "walk_age", excerpt: "No prod Meta Ads walk finished in the last 10,080 min, so the walkers stopped reading. 1,227 walks are in state running." },
  ],
};
const d6 = (work: string, now: number, lastRunAt: number, output: object = OUTPUT): Duty => ({
  id: "d6", name: "Meta Ads crawl", ownerWords: "FULL database indexed constantly every week", goal: "the prod Meta Ads walkers keep reading", status: "active",
  metrics: [{ key: "meta_walk_age_min", label: "Minutes since the last prod Meta Ads walk finished", op: "<=", target: 30, unit: " min", headline: true },
    { key: "meta_walk_cycle_days", label: "Days to read every walk once", op: "<=", target: 7, unit: " days" }],
  schedule: { kind: "every", minutes: 7 * 24 * 60 }, onMiss: "fix it", createdAt: now - 30 * 24 * HOUR, updatedAt: now, lastRunAt, runCount: 1,
  precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, ${JSON.stringify(JSON.stringify(output))})`], cwd: work, timeoutMs: 30_000 },
} as Duty);
const red = (at: number): DutyRunRecord => ({
  duty: "d6", at, trigger: "schedule", ms: 1, verdict: "missed", metrics: { meta_walk_age_min: { value: 10080, target: 30, op: "<=", met: false } }, summary: SUMMARY,
});

const step = (extra: Partial<PlanItem> = {}): PlanItem => ({ id: "p17", text: "Meta Ads walks back within 30 minutes of age once a paid proxy carries them", status: "blocked",
  waitFor: "t4", duty: "d6/meta_walk_age_min", children: [], ...extra } as PlanItem);
const T4 = { id: "t4", text: "House crawling no longer fits the 250 GB proxy plan. Keep it off, or move to the 500 GB plan and restart it?", done: false, from: "agent", at: "2026-11-24T00:05:31.380Z" };
const board = (plan: PlanItem[], todos: object[]): ChatBoard => ({ plan, todos } as ChatBoard);

test("fixesOn reads a hold as the board does: a todo the step's wait names holds it like one that links it, and an answered todo holds nothing", () => {
  const keys = ["meta_walk_age_min"];
  const open = fixesOn(board([step()], [T4]), "d6", keys, () => false);
  assert.deepEqual(open.fixes, { meta_walk_age_min: { step: "p17", live: false, hold: "t4" } });
  assert.deepEqual(unheldMisses(board([step()], [T4]), "d6", keys, open, () => false), []);
  assert.equal(ownerWait(open.fixes, keys), "fix step p17 waits on the owner's open For you todo t4");
  const linked = fixesOn(board([step({ waitFor: "the proxy plan" })], [{ ...T4, id: "t9", step: "p17" }]), "d6", keys, () => false);
  assert.equal(linked.fixes.meta_walk_age_min!.hold, "t9");
  const answered = fixesOn(board([step()], [{ ...T4, done: true }]), "d6", keys, () => false);
  assert.deepEqual(answered.fixes, { meta_walk_age_min: { step: "p17", live: false } });
  assert.deepEqual(unheldMisses(board([step()], [{ ...T4, done: true }]), "d6", keys, answered, () => false), keys);
  assert.equal(ownerWait(answered.fixes, keys), undefined);
  // Every missed metric has to wait on him: one with no fix step, or with a job at work on its step, still gets its job.
  assert.equal(ownerWait(open.fixes, [...keys, "errors"]), undefined);
  assert.equal(ownerWait({ meta_walk_age_min: { step: "p17", job: "walkers", live: true, hold: "t4" } }, keys), undefined);
  assert.equal(ownerWait(open.fixes, []), undefined);
});

test("a run whose every miss waits on the owner has no brief and says so; a second miss he does not hold, or a flagged item with a name, still starts a job", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-owner-hold-"));
  try {
    const run = (duty: Duty, todos: object[], at: number) => measure({ duty, chat: { id: "ag_crawler-guy", name: "Crawler guy" }, dir, trigger: "schedule", previous: [],
      board: board([step()], todos), liveJob: () => false, boardApi: "http://x", now: at });
    const now = Date.parse("2026-11-28T22:24:00Z");
    const held = await run(d6(dir, now, now), [T4], now);
    assert.equal(held.brief, null);
    assert.equal(held.record.verdict, "missed");
    assert.equal(held.record.summary, `${SUMMARY}; fix step p17 waits on the owner's open For you todo t4, so this run started no job`);
    assert.deepEqual(held.record.fixes, { meta_walk_age_min: { step: "p17", live: false, hold: "t4" } });
    const answered = await run(d6(dir, now, now), [{ ...T4, done: true }], now + 1000);
    assert.match(answered.brief!, /- meta_walk_age_min: missed 1 run in a row, fix step p17\./);
    assert.equal(answered.record.summary, SUMMARY);
    const both = { ...d6(dir, now, now, { ...OUTPUT, metrics: { ...OUTPUT.metrics, errors: 3 } }) };
    both.metrics = [...both.metrics, { key: "errors", label: "Errors", op: "<=", target: 0 }];
    const second = await run(both, [T4], now + 2000);
    assert.match(second.brief!, /- meta_walk_age_min: missed 1 run in a row, fix step p17, which waits on the owner's open For you todo t4: start no job for it and leave p17 as it is until he answers\./);
    assert.match(second.brief!, /- errors: missed 1 run in a row, no fix step yet\./);
    assert.doesNotMatch(second.record.summary, /started no job/);
    const named = await run(d6(dir, now, now, { ...OUTPUT, flagged: [...OUTPUT.flagged, { kind: "lane_stopped", item: "refresh", excerpt: "The refresh lane claims no walk." }] }), [T4], now + 3000);
    assert.ok(named.brief, "a flagged item with a name is work for a job");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function withServer(body: (s: Running, work: string) => Promise<void>): Promise<void> {
  const s = await start({ wordMs: 0 });
  const work = mkdtempSync(join(tmpdir(), "duty-owner-hold-"));
  try {
    await body(s, work);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
}
const fileOf = (s: Running, chat: string = agents.vent): DutyFile => s.app.boards.dutyFile(chat);
/** No run of the chat's duties goes on and none started, 500 ms after a tick. */
const quiet = async (s: Running, chat: string, runs: number): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(s.app.boards.duties(chat).some(row => row.running), false);
  assert.equal(fileOf(s, chat).runs.d6!.length, runs);
};
/** Crawler guy's board for d6: an open todo with no step field, and a blocked fix step whose wait names it. */
async function seedBoard(s: Running, chat: string): Promise<{ step: string; todo: string }> {
  await s.app.boards.apply(chat, [{ op: "todo_add", text: T4.text }], "agent");
  const todo = (await s.app.boards.board(chat))!.todos.at(-1)!.id;
  await s.app.boards.apply(chat, [{ op: "plan_add", text: step().text, status: "blocked", waitFor: todo, duty: "d6/meta_walk_age_min" }], "agent");
  const found = (await s.app.boards.board(chat))!.plan.find(item => item.duty === "d6/meta_walk_age_min")!;
  assert.equal((await s.app.boards.board(chat))!.todos.find(each => each.id === todo)!.step, undefined);
  return { step: found.id, todo };
}

test("Crawler guy's d6: a scheduled run starts no job while the step waits on the open todo, and starts one once the todo is answered", () => withServer(async (s, work) => {
  const now = Date.now();
  const due = now - 8 * 24 * HOUR;
  await s.app.boards.saveDuties(agents.vent, { duties: [d6(work, now, due)], runs: { d6: [red(due)] } } as DutyFile);
  const ids = await seedBoard(s, agents.vent);
  await s.app.boards.tick();
  const file = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d6?.length ?? 0) === 2);
  const [run] = file.runs.d6!;
  assert.equal(run!.trigger, "schedule");
  assert.equal(run!.verdict, "missed");
  assert.equal(run!.job, undefined);
  assert.equal(run!.summary, `${SUMMARY}; fix step ${ids.step} waits on the owner's open For you todo ${ids.todo}, so this run started no job`);
  assert.equal(run!.fixes!.meta_walk_age_min!.hold, ids.todo);
  // He answers: the duty is due again a week later, and that run starts its job.
  await s.app.boards.apply(agents.vent, [{ op: "todo_update", id: ids.todo, done: true, reply: "Move to the 500 GB plan" }], "owner");
  await s.app.boards.saveDuties(agents.vent, { ...fileOf(s), duties: [d6(work, now, due)] } as DutyFile);
  await s.app.boards.tick();
  const next = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d6?.length ?? 0) === 3 && !!f.runs.d6![0]!.job);
  assert.equal(next.runs.d6![0]!.trigger, "schedule");
  assert.equal(next.runs.d6![0]!.summary, SUMMARY);
}));

test("Crawler guy's d6: a red duty gets no push run while the step waits on the open todo, and gets one with a job once the todo is answered", () => withServer(async (s, work) => {
  const now = Date.now();
  await s.app.boards.saveDuties(agents.vent, { duties: [d6(work, now, now - 25 * HOUR)], runs: { d6: [red(now - 25 * HOUR)] } } as DutyFile);
  const ids = await seedBoard(s, agents.vent);
  await s.app.boards.tick();
  await quiet(s, agents.vent, 1);
  await s.app.boards.apply(agents.vent, [{ op: "todo_update", id: ids.todo, done: true, reply: "Keep house crawling off" }], "owner");
  await s.app.boards.tick();
  const file = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d6?.length ?? 0) === 2 && !!f.runs.d6![0]!.job);
  assert.equal(file.runs.d6![0]!.trigger, "push");
}));

test("a chat is told nothing for a red duty whose every miss waits on the owner, and is told once the todo is answered", async () => {
  const s = await start({ wordMs: 0 });
  const work = mkdtempSync(join(tmpdir(), "duty-owner-hold-"));
  try {
    const vent = (await s.send<{ id: string; thread: string }>("POST", "/api/agents", { name: "hold vent" })).body;
    assert.ok(s.host instanceof FixtureHost);
    const host = s.host;
    const idle = () => until(async () => s.app.threads.thread(vent.thread)?.status, status => status !== "running");
    await idle();
    const told = (): string[] => host.threadsById.get(vent.thread)!.entries.filter(entry => (entry.data as { via?: string } | undefined)?.via === "owners")
      .map(entry => (entry.model?.[0]?.content as { text?: string }[])[0]?.text ?? "");
    const now = Date.now();
    // Red and read a minute ago, so no push run is due and only the notice can reach the chat.
    await s.app.boards.saveDuties(vent.id, { duties: [d6(work, now, now - 60_000)], runs: { d6: [red(now - 60_000)] } } as DutyFile);
    const ids = await seedBoard(s, vent.id);
    const file = fileOf(s, vent.id);
    assert.equal(heldForOwner(await s.app.boards.board(vent.id), file.duties[0]!, file.runs.d6!), `fix step ${ids.step} waits on the owner's open For you todo ${ids.todo}`);
    await s.app.boards.owners.tick(now);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(told(), []);
    await s.app.boards.apply(vent.id, [{ op: "todo_update", id: ids.todo, done: true, reply: "Keep house crawling off" }], "owner");
    await until(async () => { await s.app.boards.owners.tick(now + 1000); return told().length; }, count => count === 1);
    assert.match(told()[0]!, /d6 "Meta Ads crawl" is red, meta_walk_age_min 10080 against <= 30/);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
});
