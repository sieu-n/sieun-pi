/**
 * A run's text that did not reach its job, because pi-host refused the job's thread create or the submit while it restarted for an install,
 * goes out on a later tick: on the thread a failed try made, with one brief, on the run it belongs to, and after a restart of the chat
 * server too. The lights a run sends to a job that still works are tried again the same way.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-start-retry.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Duty, DutyRun } from "../../web/src/lib/api/shared/duty.ts";
import type { DutyFile, DutyStart } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
const NAME = "Retry duty";
type File = { runs: Record<string, DutyRun[]>; starts?: Record<string, DutyStart> };
const fileOf = (s: Running): File => s.app.boards.dutyFile(agents.vent);

const duty = (now: number): Duty => ({
  id: "d1", name: NAME, text: "Keep it up.", schedule: { kind: "daily", at: "07:04" }, status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 1,
  helper: `node -e 'require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [{ label: "up pct", value: 90, target: "at least 99", color: "red" }] }))'`,
});
/** Writes a duty whose run starts a job. */
async function seedDuty(s: Running): Promise<void> {
  await s.app.boards.saveDuties(agents.vent, { duties: [duty(Date.now())], runs: {} } satisfies DutyFile);
}

/** pi-host refuses the next `n` calls of `method`, as it does while it shuts down. */
function refuse(host: FixtureHost, method: "create" | "submit", n: number): void {
  const real = host[method].bind(host) as (...args: unknown[]) => Promise<unknown>;
  let left = n;
  (host as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => {
    const [, input] = args as [string, { requestId?: string } | undefined];
    if (left > 0 && (method === "create" || input?.requestId?.startsWith("duty:"))) {
      left -= 1;
      throw new Error("pi-host is shutting down");
    }
    return real(...args);
  };
}

/** Runs d1 and waits for its record, which names no job since its text reached none. */
async function failedRun(s: Running): Promise<DutyStart> {
  await s.send("POST", `/api/threads/${agents.vent}/duties`, { duty: "d1", action: "run" });
  const file = await until(() => Promise.resolve(fileOf(s)), f => (f.runs.d1?.length ?? 0) === 1);
  assert.equal(file.runs.d1![0]!.job, undefined);
  const kept = file.starts?.d1;
  assert.ok(kept, "the run keeps its text that no job took");
  assert.equal(kept.run, file.runs.d1![0]!.at);
  return kept;
}

/** Ticks at each kept start's retry time until the run names its job, and checks one job thread with one brief. */
async function startsOnRetry(s: Running): Promise<void> {
  for (let tries = 0; tries < 10 && !fileOf(s).runs.d1![0]!.job; tries += 1) {
    const kept = fileOf(s).starts?.d1;
    if (kept) await s.app.boards.tick(kept.retryAt);
    await until(() => Promise.resolve(fileOf(s)), f => !!f.runs.d1![0]!.job || f.starts?.d1?.failures !== kept?.failures).catch(() => undefined);
  }
  const file = fileOf(s);
  const [run] = file.runs.d1!;
  assert.ok(run!.job, "the run names its job once a retry started it");
  assert.equal(file.starts, undefined);
  const host = s.host as FixtureHost;
  const jobs = [...host.threadsById.values()].filter(thread => thread.row.name?.startsWith(`${NAME} duty `));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.row.id, run!.job!.id);
  const briefs = (await host.entries(run!.job!.id, { conversation: 1, limit: 50 })).entries.filter(entry => entry.kind === "agent.message");
  assert.equal(briefs.length, 1);
  assert.equal(fileOf(s).runs.d1!.length, 1);
}

async function withServer(body: (s: Running) => Promise<void>): Promise<void> {
  const s = await start();
  try {
    await seedDuty(s);
    await body(s);
  } finally {
    await s.close();
  }
}

test("a duty job whose brief pi-host refused starts on retry on the thread it made", () => withServer(async s => {
  refuse(s.host as FixtureHost, "submit", 1);
  const kept = await failedRun(s);
  assert.ok(kept.job, "the start keeps the thread its failed try made");
  await startsOnRetry(s);
}));

test("a duty job whose thread pi-host did not make starts on retry with one thread", () => withServer(async s => {
  refuse(s.host as FixtureHost, "create", 1);
  const kept = await failedRun(s);
  assert.equal(kept.job, undefined);
  await startsOnRetry(s);
}));

test("a duty job that did not start while pi-host restarted starts after the chat server restarts too", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "duty-start-retry-data-"));
  let s = await start({ dataDir });
  try {
    await seedDuty(s);
    const host = s.host as FixtureHost;
    // pi-host is down for a whole install: the create and the next tries fail, then one made thread's submit fails once more.
    refuse(host, "create", 3);
    refuse(host, "submit", 1);
    await failedRun(s);
    const kept = fileOf(s).starts!.d1!;
    await s.app.boards.tick(kept.retryAt);
    await until(() => Promise.resolve(fileOf(s)), f => (f.starts?.d1?.failures ?? 0) > kept.failures);
    await s.close();
    s = await start({ dataDir, host });
    await startsOnRetry(s);
  } finally {
    await s.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("the lights a run sends its working job go out on retry, as one message to that job and no new job", async () => {
  const s = await start();
  try {
    const now = Date.now();
    const host = s.host as FixtureHost;
    const busy = host.addThread({ id: "job-busy", name: "Retry duty job", status: "running", createdAt: now - HOUR });
    busy.running.set(1, { stop: () => {} });
    // It got a model turn after its run, so it reads as working, not stuck (boards.ts `calledSince`).
    host.append(busy, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "working" }], timestamp: now - HOUR / 2 }] });
    // The run reads whether the job works from the server's thread list, which holds a thread the host made once it is read again.
    await s.app.threads.refresh();
    await s.app.boards.saveDuties(agents.vent, { duties: [duty(now)], runs: { d1: [{ at: now - HOUR, trigger: "schedule", ms: 5, lights: [], job: { id: "job-busy", name: "Retry duty job", submission: 1, reported: true } }] } } satisfies DutyFile);
    refuse(host, "submit", 1);
    await s.send("POST", `/api/threads/${agents.vent}/duties`, { duty: "d1", action: "run" });
    const file = await until(() => Promise.resolve(fileOf(s)), f => f.runs.d1!.length === 2);
    assert.equal(file.runs.d1![0]!.job, undefined);
    assert.deepEqual([file.starts!.d1!.steer, file.starts!.d1!.job], [true, { id: "job-busy", name: "Retry duty job" }]);
    await s.app.boards.tick(file.starts!.d1!.retryAt);
    const sent = await until(() => Promise.resolve(fileOf(s)), f => !!f.runs.d1![0]!.job);
    assert.deepEqual([sent.runs.d1![0]!.job, sent.runs.d1![0]!.sent, sent.starts], [{ id: "job-busy", name: "Retry duty job" }, true, undefined]);
    assert.equal((await host.entries("job-busy", { conversation: 1, limit: 50 })).entries.filter(entry => entry.kind === "agent.message").length, 1);
    assert.equal([...host.threadsById.values()].filter(thread => thread.row.name?.startsWith(`${NAME} duty `)).length, 0);
  } finally {
    await s.close();
  }
});
