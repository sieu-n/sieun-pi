// Replays cut duty runs from 10-19. Every check-in of "Twitch gaps" (01a151ca) from 02:33Z to 05:34Z got pi-pool's "this session waits for its
// slot" as its job's first reply: check-in 01a1521d got its task at 03:04:04Z, failed 80 ms later with its slot at 03:42Z, the idle unload
// stopped it at 03:06:30Z, and the runner logged "after its job, missed" at 03:07:00Z. The wiki dream duty d4 of chat 01a1164b had the same
// cut at 11:19:50Z (job 01a153e3-7133, slot 11:49:30Z), and again on 11-09 at 10:07:33Z (job 01a1bfc6, slot 10:14:30Z).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dutyJobHost } from "../src/chat-duty-job.ts";
import { Duties } from "../src/chat-duty-run.ts";
import { DutyStore } from "../src/chat-duty-store.ts";
import { dailySlot, type Duty, type DutyRunRecord } from "../src/shared/chat-duties.ts";
import type { CheckInView, SessionRow } from "../src/shared/types.ts";

const TWITCH = "01a151ca-2bab-71ee-a334-bfae1773e0a0";
const HARNESS = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const MIN = 60_000;
const slotError = (slot: string, minutes: number) => `Failed to resolve API key for provider "anthropic" from shell command: /home/sieun/.config/pi-pool/bin/pi-pool-token ` +
  `pi-pool: this session waits for its slot at ${slot}. Try again in ${minutes} minutes.`;
/** Each prompt's first line: a continue opens with "continue" and then says how old the brief's findings are. */
const firstLines = (prompts: readonly [string, string][]) => prompts.map(([id, text]) => [id, text.split("\n")[0]]);
const REFUSAL = "Model refused to respond (refusal): cyber: This request triggered restrictions on violative cyber content.";
const CHECK_IN_MISS = { goal_gaps: { value: 1, target: 0, op: "<=" as const, met: false }, stuck_steps: { value: 0, target: 0, op: "<=" as const, met: true },
  no_done_line: { value: 0, target: 0, op: "<=" as const, met: true }, plan_risks: { value: 0, target: 0, op: "<=" as const, met: true } };

function transcript(id: string, briefAt: string, failedAt: string, error: string, unloadedAt: string): string {
  return [
    { type: "session", version: 3, id, timestamp: briefAt, cwd: "/home/sieun/Documents/Github/auto-sns-agent" },
    { type: "custom_message", customType: "harness_digest", timestamp: briefAt, content: "[harness-digest]" },
    { type: "message", timestamp: briefAt, message: { role: "user", content: [{ type: "text", text: "# the duty brief" }] } },
    { type: "custom", customType: "chat_correction_checkpoint", timestamp: briefAt },
    { type: "message", timestamp: failedAt, message: { role: "assistant", content: [{ type: "text", text: "" }], api: "anthropic-messages", provider: "anthropic",
      model: "claude-opus-5-5", stopReason: "error", errorMessage: error } },
    { type: "session_state", timestamp: unloadedAt, state: { status: "archived" } },
    { type: "session_state", timestamp: unloadedAt, state: { status: "active" } },
  ].map(line => JSON.stringify(line)).join("\n") + "\n";
}

function jobHostOverRows(dir: string) {
  const rows = new Map<string, SessionRow>();
  const row = (id: string, name: string): SessionRow => ({ id, name, cwd: dir, kind: "root", status: "idle", archived: false, messageCount: 2, working: false,
    subagentsRunning: 0, unread: false, tags: [], priority: 0 } as unknown as SessionRow);
  const created: string[] = [];
  const prompts: [string, string][] = [];
  for (const [id, name] of [[TWITCH, "Twitch gaps"], [HARNESS, "AI harness developer environment"]] as const) rows.set(id, row(id, name));
  const jobs = dutyJobHost({
    threads: { create: async ({ name }) => { const id = `rerun-job-${created.length + 1}`; created.push(name); rows.set(id, { ...row(id, name), working: true }); return { id }; },
      prompt: async (id, { message }) => { prompts.push([id, message]); } },
    archives: { add: async job => { const found = rows.get(job.id); if (found) found.archived = true; } },
    rows: async () => [...rows.values()],
    registry: { add: async () => {}, chatOf: async () => undefined, chatIdOf: async () => undefined, rootsOf: async () => [], remove: async () => {} },
    board: id => join(dir, "boards", `${id}.json`),
    sessionFile: async id => { const file = join(dir, "sessions", `${id}.jsonl`); return existsSync(file) ? file : null; },
  });
  const addJob = async (id: string, name: string, lines: string) => {
    rows.set(id, row(id, name));
    await mkdir(join(dir, "sessions"), { recursive: true });
    await writeFile(join(dir, "sessions", `${id}.jsonl`), lines);
  };
  return { jobs, rows, created, prompts, addJob };
}

function checkInDuties(dir: string, store: DutyStore, clock: { now: number }, slots: Record<string, number>) {
  const { jobs, rows, created, prompts, addJob } = jobHostOverRows(dir);
  const logs: string[] = [];
  const reruns: [string, string | undefined, number | undefined][] = [];
  const asked: string[] = [];
  let measures = 0;
  const host = {
    isChat: async () => true, now: () => clock.now, tickMs: 0, log: (line: string) => { logs.push(line); }, jobs,
    checkIn: { view: async () => ({ everyMs: 30 * MIN, paused: false }) as CheckInView, set: async () => null,
      run: async (chat: string, trigger?: DutyRunRecord["trigger"], rerunOf?: number) => { reruns.push([chat, trigger, rerunOf]); },
      measure: async () => { measures++; return { metrics: { goal_gaps: 1, stuck_steps: 0, no_done_line: 0, plan_risks: 0 }, flagged: [] }; } },
    poolAdmits: async (tree: string, provider: string) => { asked.push(`${tree} ${provider}`); return clock.now >= (slots[tree] ?? 0); },
  };
  return { duties: new Duties(store, host), rows, created, prompts, addJob, logs, reruns, asked, measures: () => measures };
}

test("check-in 01a1521d, cut by a pool wait at its first reply, records the cut instead of a measure, is kept, and continues once pi-pool admits its tree (Twitch gaps 10-19 03:04Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-checkin-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(TWITCH, file => { file.checkIn = { createdAt: Date.parse("2026-10-19T01:00:00Z"), runCount: 3 }; });
    const job = { id: "01a1521d-aa86-71cd-a00a-642777f60259", name: "check-in Twitch gaps 12:03" };
    const at = 1792379036725;
    await store.appendRun(TWITCH, { duty: "checkin", at, slot: at, trigger: "schedule", ms: 8000, verdict: "missed", metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)", job });
    const error = slotError("2026-10-19T03:42:00.000Z", 38);
    const clock = { now: Date.parse("2026-10-19T03:07:00.809Z") };
    const run = checkInDuties(dir, store, clock, { [job.id]: Date.parse("2026-10-19T03:42:00.000Z") });
    await run.addJob(job.id, job.name, transcript(job.id, "2026-10-19T03:04:04.015Z", "2026-10-19T03:04:04.082Z", error, "2026-10-19T03:06:30.178Z"));

    await run.duties.tick();
    const [cut] = await store.runs(TWITCH);
    assert.deepEqual(cut!.cut, { error, at: Date.parse("2026-10-19T03:04:04.082Z"), provider: "anthropic", slotAt: Date.parse("2026-10-19T03:42:00.000Z") },
      "the run whose job got only a pool wait is recorded as cut");
    assert.equal(cut!.after, undefined, "a cut run gets no after-job measure");
    assert.equal(run.measures(), 0);
    assert.deepEqual(run.logs.filter(line => line.includes("after its job")), []);
    assert.ok(run.logs.some(line => line.startsWith("duty 01a151ca/checkin: cut, its job check-in Twitch gaps 12:03 ended on a failed model call at 2026-10-19T03:04:04.082Z, pi-pool slot 2026-10-19T03:42:00.000Z")),
      run.logs.join("\n"));
    assert.equal(run.rows.get(job.id)!.archived, false, "the job cut on a slot wait is kept for its slot");
    await run.duties.tick();
    assert.deepEqual([run.reruns, run.prompts], [[], []], "nothing before pi-pool admits the tree");

    clock.now = Date.parse("2026-10-19T03:42:10.000Z");
    await run.duties.tick();
    assert.deepEqual(firstLines(run.prompts), [[job.id, "continue"]], "the kept job continues at the first tick pi-pool admits its tree");
    assert.deepEqual(run.reruns, [], "no rerun replaces it");
    assert.equal((await store.runs(TWITCH))[0]!.cut, undefined, "the continued job's run reads as working again");
    run.rows.get(job.id)!.working = true;
    await run.duties.tick();
    assert.deepEqual([run.reruns, run.prompts.length], [[], 1], "one continue per cut");
    run.duties.close();

    const restarted = checkInDuties(dir, store, clock, {});
    await restarted.duties.tick();
    assert.deepEqual([restarted.reruns, restarted.prompts], [[], []], "after a restart the cleared cut keeps the run from a rerun");
    restarted.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a cut check-in whose next check-in started first gets no rerun, and that next one reruns at its own slot (Twitch gaps 10-19 03:34Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-newer-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(TWITCH, file => { file.checkIn = { createdAt: Date.parse("2026-10-19T01:00:00Z"), runCount: 3 }; });
    const first = { id: "01a1521d-aa86-71cd-a00a-642777f60259", name: "check-in Twitch gaps 12:03" };
    const next = { id: "01a15239-82a8-77f1-abee-efda6a6d9be3", name: "check-in Twitch gaps 12:34" };
    const firstAt = 1792379036725;
    const nextAt = 1792380861735;
    const after = { verdict: "missed" as const, metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)" };
    await store.appendRun(TWITCH, { duty: "checkin", at: firstAt, slot: firstAt, trigger: "schedule", ms: 8000, ...after, job: first, after: { at: 1792379220809, ...after } });
    await store.appendRun(TWITCH, { duty: "checkin", at: nextAt, slot: nextAt, trigger: "schedule", ms: 8000, ...after, job: next, after: { at: 1792381130807, ...after } });
    const clock = { now: Date.parse("2026-10-19T03:42:10.000Z") };
    const run = checkInDuties(dir, store, clock, { [first.id]: Date.parse("2026-10-19T03:42:00.000Z"), [next.id]: Date.parse("2026-10-19T05:31:57.000Z") });
    await run.addJob(first.id, first.name, transcript(first.id, "2026-10-19T03:04:04.015Z", "2026-10-19T03:04:04.082Z", slotError("2026-10-19T03:42:00.000Z", 38), "2026-10-19T03:06:30.178Z"));
    await run.addJob(next.id, next.name, transcript(next.id, "2026-10-19T03:34:29.950Z", "2026-10-19T03:34:30.014Z", slotError("2026-10-19T05:31:57.000Z", 117), "2026-10-19T03:38:51.000Z"));
    for (const id of [first.id, next.id]) run.rows.get(id)!.archived = true;

    await run.duties.tick();
    assert.deepEqual(run.reruns, [], "03:04's run has a newer run with a job, and 03:34's slot is still ahead");
    const runs = await store.runs(TWITCH);
    assert.equal(runs.find(entry => entry.at === nextAt)!.cut?.slotAt, Date.parse("2026-10-19T05:31:57.000Z"), "a run the old code measured after its cut job is recorded as cut");
    assert.equal(runs.find(entry => entry.at === firstAt)!.cut, undefined, "only each duty's newest started run is read");

    clock.now = Date.parse("2026-10-19T05:32:00.000Z");
    await run.duties.tick();
    assert.deepEqual(run.reruns, [[TWITCH, "rerun", nextAt]]);
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a wiki dream job cut by a pool wait at its first reply is kept and continues at its slot, and its run is measured after it ends (d4 of 01a1164b, 11-09 10:07Z)", async () => {
  // At 10:06:48Z on 11-09 d4's verify run started "wiki dream AI harness developer environment 19:06" for 11 pages that counted from 10:12Z.
  // Its first reply at 10:07:33Z was pi-pool's slot wait for 10:14:30Z, the idle unload stopped it at 10:11:14Z, and until this change the
  // runner archived it at 10:11:20Z and, once pi-pool admitted the tree at 10:17:17Z, measured again and started a new job at 10:18:39Z.
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-d4-"));
  try {
    const count = join(dir, "prechecks");
    const precheck = join(dir, "precheck.mjs");
    await writeFile(precheck, `import { appendFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(count)}, "x");
writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: { wiki_problems: 0 } }));`);
    const store = new DutyStore(dir);
    const now = Date.parse("2026-11-09T10:11:17.355Z");
    const lastSlotAt = dailySlot("01:30", now);
    const duty: Duty = { id: "d4", name: "Wiki dream", ownerWords: "keep the wiki healthy", goal: "no wiki problems",
      metrics: [{ key: "wiki_problems", label: "Wiki problems", op: "<=", target: 0, headline: true }], schedule: { kind: "daily", at: "01:30" },
      precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "fix the wiki", status: "active", createdAt: now - 7 * 24 * 60 * MIN,
      updatedAt: now - 7 * 24 * 60 * MIN, runCount: 65, lastSlotAt, lastRunAt: lastSlotAt };
    await store.update(HARNESS, duties => { duties.push(duty); });
    const job = { id: "01a1bfc6-f8d5-706b-b63d-5d3347360ce9", name: "wiki dream AI harness developer environment 19:06" };
    const at = 1794218808971;
    await store.appendRun(HARNESS, { duty: "d4", at, slot: at, trigger: "verify", ms: 41_085, verdict: "met",
      metrics: { wiki_problems: { value: 0, target: 0, op: "<=", met: true } }, summary: "wiki_problems 0 (on target)", job });
    const clock = { now };
    const { jobs, rows, created, prompts, addJob } = jobHostOverRows(dir);
    const lines = transcript(job.id, "2026-11-09T10:07:32.146Z", "2026-11-09T10:07:33.226Z", slotError("2026-11-09T10:14:30.000Z", 7), "2026-11-09T10:11:14.829Z");
    await addJob(job.id, job.name, lines);
    const logs: string[] = [];
    // The job's newest model reply: this host lists no tree files, so its own repliedSince reads every job as replying.
    let lastReply = Date.parse("2026-11-09T10:07:33.226Z");
    const duties = new Duties(store, { isChat: async () => true, now: () => clock.now, tickMs: 0, node: process.execPath, log: line => { logs.push(line); },
      jobs: { ...jobs, repliedSince: async (_job, since) => lastReply >= since },
      checkIn: { view: async () => ({ everyMs: 120 * MIN, paused: false }) as CheckInView, set: async () => null, run: async () => {} },
      poolAdmits: async () => clock.now >= Date.parse("2026-11-09T10:17:17.013Z") });

    await duties.tick();
    await duties.settled();
    const [cut] = await store.runs(HARNESS);
    assert.equal(cut!.cut?.slotAt, Date.parse("2026-11-09T10:14:30.000Z"), "the d4 run is recorded as cut");
    assert.equal(cut!.after, undefined);
    assert.equal(existsSync(count), false, "a cut run is not measured after its job");
    assert.equal(rows.get(job.id)!.archived, false, "the job waits for its slot instead of being archived");
    assert.ok(logs.includes(`duty job ${job.name}: kept for its pi-pool slot at 2026-11-09T10:14:30.000Z; it continues once pi-pool admits its tree`), logs.join("\n"));

    clock.now = Date.parse("2026-11-09T10:12:31.000Z");
    await duties.tick();
    await duties.settled();
    assert.deepEqual([prompts, created], [[], []], "nothing while pi-pool does not admit the tree, though its slot is within the lead");

    clock.now = Date.parse("2026-11-09T10:17:17.013Z");
    await duties.tick();
    await duties.settled();
    assert.deepEqual(firstLines(prompts), [[job.id, "continue"]], "the same job continues once pi-pool admits its tree");
    assert.deepEqual(created, [], "no new job replaces it");
    assert.equal((await readFile(count, "utf8")).length, 1, "the precheck runs again for the continue");
    const runs = await store.runs(HARNESS);
    assert.equal(runs.length, 1, "no rerun run");
    assert.equal(runs[0]!.cut, undefined, "the run reads as working again");
    assert.ok(logs.includes(`duty 01a1164b/d4: pi-pool admits the tree of ${job.name}, so the job continues at its slot`), logs.join("\n"));

    rows.get(job.id)!.working = true;
    clock.now = Date.parse("2026-11-09T10:30:00.000Z");
    await duties.tick();
    await duties.settled();
    assert.equal(rows.get(job.id)!.archived, false, "a working job stays up");

    await writeFile(join(dir, "sessions", `${job.id}.jsonl`), lines + JSON.stringify({ type: "message", timestamp: "2026-11-09T10:40:00.000Z",
      message: { role: "assistant", content: [{ type: "text", text: "fixed the 11 pages" }], provider: "anthropic", stopReason: "stop" } }) + "\n");
    lastReply = Date.parse("2026-11-09T10:40:00.000Z");
    rows.get(job.id)!.working = false;
    clock.now = Date.parse("2026-11-09T10:41:00.000Z");
    await duties.tick();
    await duties.settled();
    const [ended] = await store.runs(HARNESS);
    assert.equal(ended!.after?.verdict, "met", "the continued job's run gets its after-job measure");
    assert.equal((await readFile(count, "utf8")).length, 2, "measured again after the job");
    assert.equal(rows.get(job.id)!.archived, false, "an ended dream job stays up to take pages until it is idle DREAM_KEEP_IDLE_MS");

    clock.now = Date.parse("2026-11-09T11:41:00.000Z");
    await duties.tick();
    await duties.settled();
    assert.equal(rows.get(job.id)!.archived, true, "and the job is archived once it is idle 60 min");
    assert.equal((await store.list(HARNESS))[0]!.lastRunAt, lastSlotAt, "the schedule stays where it was");
    duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a fixes-reach-prod job kept 11 h for its slot continues on a precheck run again at the continue, so main's promote in between leaves no stale sha (d4 of Prospect feature bro, 11-15 09:26Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-reach-"));
  try {
    const precheck = join(dir, "precheck.mjs");
    await writeFile(precheck, `import { writeFileSync } from "node:fs";
writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: { failed_promotes_24h: 0 }, flagged: [
  { at: 0, kind: "oldest_fix", item: "6df678ce83c3045bfdd48a749b235e07ed0304f3", excerpt: "6df678ce83 landed on staging 2026-11-15T04:39Z, 4.9 h ago, and main lacks it" },
  { at: 0, kind: "promotable", item: "1b224198cbb970cb9a64fbb56107381aab9543cb", excerpt: "promotable: 1b224198cb is the newest promotable staging sha" }] }));`);
    const store = new DutyStore(dir);
    const at = Date.parse("2026-11-14T22:25:26.555Z");
    const duty: Duty = { id: "d4", name: "Fixes reach prod", ownerWords: "push like this", goal: "fixes reach prod",
      metrics: [{ key: "failed_promotes_24h", label: "Failed promotes", op: "<=", target: 0, headline: true }], schedule: { kind: "daily", at: "07:25" },
      precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "tell the release owner", status: "active", createdAt: at - 30 * 24 * 60 * MIN,
      updatedAt: at - 30 * 24 * 60 * MIN, runCount: 40, lastSlotAt: dailySlot("07:25", Date.parse("2026-11-15T09:26:12.020Z")), lastRunAt: at };
    await store.update(PROSPECT, duties => { duties.push(duty); });
    const job = { id: "01a1dc2a-b4c1-700d-b4ee-2a711b3efd89", name: "fixes reach prod Prospect feature bro 11-15 07:25" };
    await store.appendRun(PROSPECT, { duty: "d4", at, slot: at, trigger: "schedule", ms: 19_000, verdict: "met",
      metrics: { failed_promotes_24h: { value: 0, target: 0, op: "<=", met: true } }, summary: "failed_promotes_24h 0 (on target)", job });
    const clock = { now: Date.parse("2026-11-14T23:28:28.457Z") };
    const { jobs, created, prompts, addJob } = jobHostOverRows(dir);
    await addJob(job.id, job.name, transcript(job.id, "2026-11-14T22:25:48.542Z", "2026-11-14T23:24:08.920Z", slotError("2026-11-14T23:33:00.000Z", 9), "2026-11-14T23:28:09.797Z"));
    const duties = new Duties(store, { isChat: async () => true, now: () => clock.now, tickMs: 0, node: process.execPath, log: () => {}, jobs,
      checkIn: { view: async () => ({ everyMs: 120 * MIN, paused: false }) as CheckInView, set: async () => null, run: async () => {} },
      poolAdmits: async () => clock.now >= Date.parse("2026-11-15T09:26:12.020Z") });
    await duties.tick();
    await duties.settled();

    clock.now = Date.parse("2026-11-15T09:26:12.020Z");
    await duties.tick();
    await duties.settled();
    assert.deepEqual(created, [], "the kept job continues");
    assert.equal(prompts.length, 1);
    const [id, words] = prompts[0]!;
    assert.equal(id, job.id);
    assert.ok(words.startsWith("continue\n\nYour brief's findings are from 2026-11-14T22:25Z, 11.0 h ago"), words);
    const file = /Its findings are in (\S+\.flagged\.md)\./.exec(words)?.[1];
    assert.ok(file, words);
    const findings = await readFile(file, "utf8");
    assert.ok(findings.includes("6df678ce83") && findings.includes("1b224198cb"), findings);
    assert.ok(!findings.includes("7a1377ef7b") && !findings.includes("15059c1de2"), "the shas main took at 05:13Z are not in the findings");
    duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a rerun whose own job is cut on an error that is no transient model call failure is recorded as cut and not rerun again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-rerun-cut-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(TWITCH, file => { file.checkIn = { createdAt: Date.parse("2026-10-19T01:00:00Z"), runCount: 4 }; });
    const first = { id: "01a1521d-aa86-71cd-a00a-642777f60259", name: "check-in Twitch gaps 12:03" };
    const second = { id: "01a15250-0000-7000-8000-000000000001", name: "check-in Twitch gaps 12:42" };
    const firstAt = 1792379036725;
    const secondAt = Date.parse("2026-10-19T03:42:10.000Z");
    const miss = { verdict: "missed" as const, metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)" };
    await store.appendRun(TWITCH, { duty: "checkin", at: firstAt, slot: firstAt, trigger: "schedule", ms: 8000, ...miss, job: first,
      cut: { error: slotError("2026-10-19T03:42:00.000Z", 38), at: Date.parse("2026-10-19T03:04:04.082Z"), provider: "anthropic", slotAt: Date.parse("2026-10-19T03:42:00.000Z") } });
    await store.appendRun(TWITCH, { duty: "checkin", at: secondAt, slot: secondAt, trigger: "rerun", rerunOf: firstAt, ms: 8000, ...miss, job: second });
    const clock = { now: Date.parse("2026-10-19T04:20:00.000Z") };
    const run = checkInDuties(dir, store, clock, {});
    await run.addJob(first.id, first.name, transcript(first.id, "2026-10-19T03:04:04.015Z", "2026-10-19T03:04:04.082Z", slotError("2026-10-19T03:42:00.000Z", 38), "2026-10-19T03:06:30.178Z"));
    run.rows.get(first.id)!.archived = true;
    await run.addJob(second.id, second.name, transcript(second.id, "2026-10-19T03:42:12.000Z", "2026-10-19T03:42:12.100Z", REFUSAL, "2026-10-19T03:45:00.000Z"));

    await run.duties.tick();
    const [rerun] = await store.runs(TWITCH);
    assert.equal(rerun!.cut?.error, REFUSAL, "the rerun's own cut is recorded");
    assert.ok(run.logs.some(line => line.includes("cut, its job check-in Twitch gaps 12:42") && line.endsWith("a rerun cut by no transient failure is not run again")), run.logs.join("\n"));
    await run.duties.tick();
    assert.deepEqual(run.reruns, [], "neither the cut rerun nor the cut run it reran runs again");
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// 10-25 on us-metal02 the box lost outside DNS and TCP from about 21:43Z to 21:58Z. Check-in Prospect feature bro 06:53 was cut at 21:54:49Z
// on "the token hook gave no token", its rerun started check-in 06:55 at 21:55:21Z, that job was cut the same way at 21:56:19Z, and the log
// said "a rerun is not run again", so nothing ran the check-in until its 22:55Z slot.
const PROSPECT = "01a11bd7-072f-7591-ad1d-f123c276cde5";
const hookError = 'Failed to resolve API key for provider "anthropic" from shell command: /home/sieun/.config/pi-pool/bin/pi-pool-token ' +
  "pi-pool: the token hook gave no token; the retry uses a new hook run.";

test("a rerun cut on a transient model call failure reruns again once pi-pool admits its tree (Prospect feature bro check-in, 10-25 21:56Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-rerun-again-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(PROSPECT, file => { file.checkIn = { createdAt: Date.parse("2026-10-20T01:00:00Z"), runCount: 90 }; });
    const first = { id: "01a1750e-0000-7000-8000-000000000653", name: "check-in Prospect feature bro 06:53" };
    const second = { id: "01a17510-0000-7000-8000-000000000655", name: "check-in Prospect feature bro 06:55" };
    const firstAt = Date.parse("2026-10-25T21:53:50.224Z");
    const secondAt = Date.parse("2026-10-25T21:55:21.097Z");
    const miss = { verdict: "missed" as const, metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)" };
    await store.appendRun(PROSPECT, { duty: "checkin", at: firstAt, slot: firstAt, trigger: "schedule", ms: 5000, ...miss, job: first,
      cut: { error: hookError, at: Date.parse("2026-10-25T21:54:49.618Z"), provider: "anthropic" } });
    await store.appendRun(PROSPECT, { duty: "checkin", at: secondAt, slot: secondAt, trigger: "rerun", rerunOf: firstAt, ms: 4500, ...miss, job: second });
    const clock = { now: Date.parse("2026-10-25T21:56:20.700Z") };
    const egressBack = Date.parse("2026-10-25T21:58:20.000Z");
    const run = checkInDuties(dir, store, clock, { [second.id]: egressBack });
    await run.addJob(first.id, first.name, transcript(first.id, "2026-10-25T21:53:55.291Z", "2026-10-25T21:54:49.618Z", hookError, "2026-10-25T21:54:50.956Z"));
    run.rows.get(first.id)!.archived = true;
    await run.addJob(second.id, second.name, transcript(second.id, "2026-10-25T21:55:25.597Z", "2026-10-25T21:56:19.245Z", hookError, "2026-10-25T21:56:20.752Z"));

    await run.duties.tick();
    const [rerun] = await store.runs(PROSPECT);
    assert.equal(rerun!.cut?.error, hookError, "the rerun's own cut is recorded");
    assert.ok(run.logs.some(line => line.includes("cut, its job check-in Prospect feature bro 06:55") && line.endsWith("it reruns once pi-pool admits its tree")),
      run.logs.join("\n"));
    assert.deepEqual(run.reruns, [], "pi-pool does not admit the tree while the box has no egress");

    clock.now = Date.parse("2026-10-25T21:58:20.904Z");
    await run.duties.tick();
    assert.deepEqual(run.reruns, [[PROSPECT, "rerun", secondAt]], "the cut rerun reruns at the first tick pi-pool admits its tree");
    await run.duties.tick();
    assert.deepEqual(run.reruns, [[PROSPECT, "rerun", secondAt]], "one rerun per cut run, and the first cut run stays rerun by the second");
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a cut run waits for the slot pi-pool gave its job, though pi-pool reads as admitting its tree the moment one account frees (AI harness check-in 10-19 14:40Z)", async () => {
  // check-in AI harness developer environment 23:27 failed at 14:27:15Z with its slot at 15:07:50Z. At 14:40:07Z claude-virev4 came back,
  // `who` answered every idle tree with it, and the runner reran 40 cut runs in that tick; each rerun's job met a new slot wait by 14:48Z.
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-herd-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(HARNESS, file => { file.checkIn = { createdAt: Date.parse("2026-10-18T01:00:00Z"), runCount: 40 }; });
    const job = { id: "01a15489-0000-7000-8000-000000002327", name: "check-in AI harness developer environment 23:27" };
    const at = Date.parse("2026-10-19T14:27:05.197Z");
    await store.appendRun(HARNESS, { duty: "checkin", at, slot: at, trigger: "schedule", ms: 8000, verdict: "missed", metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)", job });
    const clock = { now: Date.parse("2026-10-19T14:32:04.801Z") };
    const run = checkInDuties(dir, store, clock, {});
    await run.addJob(job.id, job.name, transcript(job.id, "2026-10-19T14:27:15.900Z", "2026-10-19T14:27:15.976Z", slotError("2026-10-19T15:07:50.000Z", 41), "2026-10-19T14:31:30.000Z"));
    await run.duties.tick();
    assert.equal((await store.runs(HARNESS))[0]!.cut?.slotAt, Date.parse("2026-10-19T15:07:50.000Z"));

    clock.now = Date.parse("2026-10-19T14:40:07.075Z");
    await run.duties.tick();
    assert.deepEqual([run.reruns, run.prompts], [[], []], "pi-pool admitting every tree at 14:40:07Z is no slot for this one");
    clock.now = Date.parse("2026-10-19T15:08:04.000Z");
    await run.duties.tick();
    assert.deepEqual([run.reruns, firstLines(run.prompts)], [[], [[job.id, "continue"]]], "the kept job continues at the first tick after its slot");
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// 10-20 on us-metal02 with dhx.3 Prime and the p692 hook: a cut duty job's last turn is Prime's credential wait marker, whose text names no
// pi-pool slot. Check-in mac-management 01:53 (01a15a3b) got it at 17:02:00Z with retryAt 17:13:00Z, the runner archived the job, and check-in
// mac-management 02:24 started at 17:24:23Z. Check-in mac-management 02:39 (01a15a65) got it at 17:50:00Z with retryAt 18:00:00Z.
const MAC = "01a15427-145f-751d-ba15-d27b6c30f65f";
const markerLine = (id: string, at: string, retryAt: string) => ({ type: "message", timestamp: at, message: { role: "assistant", content: [], api: "anthropic-messages",
  provider: "anthropic", model: "claude-opus-5-5", stopReason: "error", timestamp: Date.parse(at),
  errorMessage: `API key for provider "anthropic" is temporarily unavailable until ${retryAt}: waiting for an account slot`,
  diagnostics: [{ type: "provider_stream_failure", timestamp: Date.parse(at), details: { kind: "credential_unavailable", retryAtMs: Date.parse(retryAt), retryAfterMs: Date.parse(retryAt) - Date.parse(at) } }] } });
function markerTranscript(id: string, briefAt: string, failedAt: string, retryAt: string, unloadedAt: string, archivedAt: string): string {
  return [
    { type: "session", version: 3, id, timestamp: briefAt, cwd: "/home/sieun" },
    { type: "message", timestamp: briefAt, message: { role: "user", content: [{ type: "text", text: "# the duty brief" }] } },
    markerLine(id, failedAt, retryAt),
    { type: "session_state", timestamp: unloadedAt, state: { status: "archived", reason: "idle_unload" } },
    { type: "session_state", timestamp: unloadedAt, state: { status: "active" } },
    { type: "session_state", timestamp: archivedAt, state: { status: "archived", reason: "owner_archive" } },
  ].map(line => JSON.stringify(line)).join("\n") + "\n";
}

test("a cut check-in whose credential wait comes due after a newer check-in started gets no rerun (mac-management 01:53, 10-20 17:02Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-marker-newer-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(MAC, file => { file.checkIn = { createdAt: Date.parse("2026-10-19T01:00:00Z"), runCount: 30 }; });
    const old = { id: "01a15a3b-c9ce-7088-9f0f-a4543a9cc566", name: "check-in mac-management 01:53" };
    const newer = { id: "01a15a55-0000-7000-8000-000000000224", name: "check-in mac-management 02:24" };
    const oldAt = Date.parse("2026-10-20T16:53:53.700Z");
    const newerAt = Date.parse("2026-10-20T17:24:23.498Z");
    const met = { verdict: "met" as const, metrics: { ...CHECK_IN_MISS, goal_gaps: { value: 0, target: 0, op: "<=" as const, met: true } }, summary: "goal_gaps 0 (on target)" };
    await store.appendRun(MAC, { duty: "checkin", at: oldAt, slot: oldAt, trigger: "schedule", ms: 8000, ...met, job: old,
      cut: { error: "API key for provider \"anthropic\" is temporarily unavailable until 2026-10-20T17:13:00.000Z: waiting for an account slot", at: Date.parse("2026-10-20T17:02:00.113Z"), provider: "anthropic" } });
    await store.appendRun(MAC, { duty: "checkin", at: newerAt, slot: newerAt, trigger: "schedule", ms: 8000, ...met, job: newer, after: { at: Date.parse("2026-10-20T17:30:00Z"), ...met } });
    const clock = { now: Date.parse("2026-10-20T17:40:00.000Z") };
    const run = checkInDuties(dir, store, clock, {});
    await run.addJob(old.id, old.name, markerTranscript(old.id, "2026-10-20T16:53:53.795Z", "2026-10-20T17:02:00.113Z", "2026-10-20T17:13:00.000Z",
      "2026-10-20T17:09:28.674Z", "2026-10-20T17:10:02.392Z"));
    run.rows.get(old.id)!.archived = true;
    await run.duties.tick();
    await run.duties.tick();
    assert.deepEqual(run.reruns, [], "the old run's retryAt passed and pi-pool admits, but the newer run of the duty is the one to look at");
    assert.ok(!run.logs.some(line => line.includes("reruns")), run.logs.join("\n"));
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a cut check-in whose job ended on a credential wait reruns only once its retryAt has come (mac-management 02:39, 10-20 17:50Z)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "duty-cut-marker-slot-"));
  try {
    const store = new DutyStore(dir);
    await store.updateFile(MAC, file => { file.checkIn = { createdAt: Date.parse("2026-10-19T01:00:00Z"), runCount: 30 }; });
    const job = { id: "01a15a65-7936-743f-a563-582a3ab5740b", name: "check-in mac-management 02:39" };
    const at = Date.parse("2026-10-20T17:39:20.183Z");
    await store.appendRun(MAC, { duty: "checkin", at, slot: at, trigger: "schedule", ms: 8000, verdict: "missed", metrics: CHECK_IN_MISS, summary: "goal_gaps 1 (target at most 0)", job });
    const clock = { now: Date.parse("2026-10-20T17:55:20.392Z") };
    const run = checkInDuties(dir, store, clock, {});
    await run.addJob(job.id, job.name, markerTranscript(job.id, "2026-10-20T17:39:25.400Z", "2026-10-20T17:50:00.092Z", "2026-10-20T18:00:00.000Z",
      "2026-10-20T17:54:49.986Z", "2026-10-20T17:55:21.224Z"));
    await run.duties.tick();
    const [cut] = await store.runs(MAC);
    assert.equal(cut!.cut?.slotAt, Date.parse("2026-10-20T18:00:00.000Z"), "the cut carries the marker's retryAtMs as its pi-pool slot");
    run.rows.get(job.id)!.archived = true;
    assert.deepEqual(run.reruns, [], "pi-pool admits the tree, but the slot the hook gave is still ahead");
    clock.now = Date.parse("2026-10-20T18:00:19.854Z");
    await run.duties.tick();
    assert.deepEqual(run.reruns, [[MAC, "rerun", at]], "a job archived before its slot reruns with a new job");
    assert.deepEqual(run.prompts, []);
    run.duties.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
