/**
 * Two ways the duty runner lost a red duty behind its job (owner, #1124-cost-management p60, msg mx0bgshc, 11-28: "duties not being kept due
 * to poor Duty system implementation?"):
 * 1. A duty job whose thread failed has ended. Until 11-29 `jobEnded` wanted an idle thread, so a failed job got no after-job measure, the
 *    push run waited for that measure, and the duty stayed red with no job until its next scheduled run: each of the 30 duty jobs that failed
 *    from 11-10 to 11-16 was followed by a new job only then, 24 h later for 26 of them. The job that starts next reads that the last one
 *    failed, with its error.
 * 2. A pool read that fails is never "no wait". Until 11-29 `besideBusyJob` read the failure as a job that waits for no model account, so a
 *    due run past the job's limit replaced it, also when pi-pool held it in its line.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-failed-job.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Duty, DutyRunRecord } from "../../web/src/lib/api/shared/chat-duties.ts";
import type { DutyFile } from "../../server/boards.ts";
import { failedSection } from "../../server/duty-items.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
const now = Date.now();
const runsOf = (s: Running): DutyRunRecord[] => (s.app.boards.dutyFile(ids.vent) as DutyFile).runs.d1 ?? [];

/** A daily-like duty that is not due and reads `up` 90 against a target of 99, with one run 13 h ago that names `job`. */
async function seed(s: Running, work: string, job: string): Promise<void> {
  const duty = {
    id: "d1", name: "Duty d1", ownerWords: "keep it up", goal: "it stays up", metrics: [{ key: "up", label: "Up", op: ">=", target: 99, headline: true }], schedule: { kind: "every", minutes: 24 * 60 },
    precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ n: 1, metrics: { up: 90 } }))`], cwd: work, timeoutMs: 30_000 },
    onMiss: "fix it", status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - 13 * HOUR, runCount: 1,
  } as unknown as Duty;
  const missed: DutyRunRecord = {
    duty: "d1", at: now - 13 * HOUR, slot: now - 13 * HOUR, trigger: "schedule", ms: 900, verdict: "missed", metrics: { up: { value: 90, target: 99, op: ">=", met: false } }, summary: "up 90",
    job: { id: job, name: "Duty d1 job" },
  };
  // The duty runner files each job it makes under its agent (`startDutyJob`).
  s.app.store.state.threads[job] = { kind: "job", parent: agents.vent };
  await s.app.threads.refresh();
  await s.app.boards.saveDuties(ids.vent, { duties: [duty], runs: { d1: [missed] } } as DutyFile);
}

async function withServer(body: (s: Running, work: string) => Promise<void>): Promise<void> {
  const s = await start();
  const work = mkdtempSync(join(tmpdir(), "duty-failed-job-"));
  try {
    await body(s, work);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
}

test("a red duty whose job failed gets its after-job measure and then its push run, and the new job reads the failure", () => withServer(async (s, work) => {
  const host = s.host as FixtureHost;
  const failed = host.addThread({ id: "job-failed", name: "Duty d1 job", status: "failed", createdAt: now - 13 * HOUR });
  host.append(failed, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "The model call failed: overloaded (fixture).\nat stream", timestamp: now - 12 * HOUR }] });
  await seed(s, work, "job-failed");

  await s.app.boards.tick();
  const [measured] = await until(() => Promise.resolve(runsOf(s)), runs => runs[0]?.after !== undefined);
  assert.equal(measured!.after!.verdict, "missed", "the failed job's run is measured again, as an ended job's is");
  assert.equal(runsOf(s).length, 1);

  await s.app.boards.tick();
  const [pushed] = await until(() => Promise.resolve(runsOf(s)), runs => runs.length === 2 && !!runs[0]!.job);
  assert.equal(pushed!.trigger, "push", "the duty is still not met and no step holds its miss, so it gets a job at the next push, not at its next scheduled run");
  assert.notEqual(pushed!.job!.id, "job-failed");
  const brief = host.threadsById.get(pushed!.job!.id)!.entries.flatMap(entry => entry.model ?? []).map(message => typeof message.content === "string" ? message.content
    : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("")).find(text => text.includes("# The Duty d1 duty"));
  assert.match(brief!, /## The job before you\n\nThe duty's last job, "Duty d1 job", failed: The model call failed: overloaded \(fixture\)\. It may have stopped in the middle of a fix/);
  assert.equal(host.threadsById.get("job-failed")!.row.archived, false, "the failed job stays listed while no later job has ended");
}));

test("a failed duty job leaves the lists once a later job of its duty has ended", () => withServer(async (s, work) => {
  const host = s.host as FixtureHost;
  const day = 24 * HOUR;
  const failed = (id: string, name: string, createdAt: number, parent: string = agents.vent) => {
    host.addThread({ id, name, status: "failed", createdAt });
    s.app.store.state.threads[id] = { kind: "job", parent };
  };
  failed("job-failed", "Duty d1 job", now - 13 * HOUR);
  // A job whose run left the kept runs is the duty's by its name, and one from before the agent's record names the work thread as its parent.
  failed("job-failed-before", "Duty d1 duty 261110-090000", now - 19 * day, ids.vent);
  failed("job-failed-other", "Duty d10 duty 261110-090000", now - 19 * day);
  failed("job-failed-since", "Duty d1 duty 261129-090000", now - HOUR / 2);
  host.addThread({ id: "job-ended", name: "Duty d1 duty 261129-080000", createdAt: now - HOUR });
  await seed(s, work, "job-failed");
  const file = s.app.boards.dutyFile(ids.vent) as DutyFile;
  const met = { up: { value: 100, target: 99, op: ">=" as const, met: true } };
  file.runs.d1 = [{ ...file.runs.d1![0]!, at: now - HOUR, slot: now - HOUR, job: { id: "job-ended", name: "Duty d1 duty 261129-080000" }, after: { at: now - HOUR / 2, verdict: "met", metrics: met, summary: "up 100" } }, ...file.runs.d1!];
  await s.app.boards.saveDuties(ids.vent, file);
  const listed = () => ["job-failed", "job-failed-before", "job-failed-other", "job-failed-since", "job-ended"].filter(id => !host.threadsById.get(id)!.row.archived);

  await s.app.boards.tick();
  await until(() => Promise.resolve(listed()), ids => ids.length === 3);
  assert.deepEqual(listed(), ["job-failed-other", "job-failed-since", "job-ended"], "a failed job of another duty, one made after the job that ended, and the ended job stay");
}));

test("a due run whose pool read fails leaves a job past its limit in place", () => withServer(async (s, work) => {
  const host = s.host as FixtureHost;
  const stops: string[] = [];
  // The job answered 13 h ago and still runs its turn, past a daily duty's 12 h limit, and its tree wrote nothing since.
  const held = host.addThread({ id: "job-held", name: "Duty d1 job", status: "running", createdAt: now - 13 * HOUR });
  host.append(held, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "stop", timestamp: now - 13 * HOUR }] });
  held.running.set(1, { stop: () => stops.push("job-held") });
  await seed(s, work, "job-held");

  const pool = process.env.PI_POOL_BIN;
  process.env.PI_POOL_BIN = join(work, "no-pi-pool-here");
  try {
    await s.send("POST", `/api/threads/${ids.vent}/duties`, { duty: "d1", action: "run" });
    const [beside] = await until(() => Promise.resolve(runsOf(s)), runs => runs.length === 2);
    assert.match(beside!.summary, /its job Duty d1 job still works, so this run started none$/);
    assert.equal(beside!.replaced, undefined, "nothing says the job waits for no account, so it is not replaced");
    assert.equal(beside!.jobWaits, undefined, "and nothing says it waits either");
    assert.deepEqual(beside!.job, { id: "job-held", name: "Duty d1 job" });
    assert.deepEqual([held.row.archived, stops], [false, []]);
  } finally {
    process.env.PI_POOL_BIN = pool;
  }
}));

test("the failed job's section carries the first line of its error, or says none is on record", () => {
  assert.equal(failedSection({ job: "Vent gateway duty 261116-070414", error: "401 authentication_error: token expired\n  at fetch" }),
    '## The job before you\n\nThe duty\'s last job, "Vent gateway duty 261116-070414", failed: 401 authentication_error: token expired. ' +
    "It may have stopped in the middle of a fix and sent no report, so read what it left on the board and in the repo before you repeat a step of it.");
  assert.match(failedSection({ job: "j", error: "" }), /"j", failed with no error message on record\. It may/);
});
