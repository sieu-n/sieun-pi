/**
 * A Prime chat's duties and runs imported into a thread come out in the duty model and merge with the runs this server recorded, and a run
 * shows as running and reaches the page as `duties` events.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-runs.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { DutyRow, LiveEvent } from "../../web/src/lib/api/types.ts";
import { isDuty, nextRun, type DutyRun } from "../../web/src/lib/api/shared/duty.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
const PRIME_ID = "01a14dd5-e9d3-705d-bd63-245c21b2eee2";
const metric = { key: "up", label: "Up", op: ">=" as const, target: 99, headline: true };
const result = (value: number) => ({ up: { value, target: 99, op: ">=" as const, met: value >= 99 } });
const now = Date.now();

/** A duty and a run as Prime's chat wrote them. */
const oldDuty = (work: string) => ({
  id: "d1", name: "Vent gateway", ownerWords: "keep it up", goal: "it stays up", metrics: [metric], schedule: { kind: "daily", at: "07:04" },
  precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: { up: 100 }, flagged: [] }))`], cwd: work, timeoutMs: 30_000 },
  onMiss: "fix it", firingCall: "node verdict.mjs '<key>'", status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 3,
});
const oldRun = (at: number, value: number) =>
  ({ duty: "d1", at, slot: at - (at % 60_000), trigger: "push", ms: 900, verdict: value >= 99 ? "met" : "missed", metrics: result(value), summary: `up ${value}` });
const up = (value: number) => ({ label: "up", value, target: "at least 99", color: value >= 99 ? "green" : "red" });

let s: Running;
let prime: string;
let work: string;
const duties = async (): Promise<DutyRow[]> => (await s.get<{ duties: DutyRow[] }>(`/api/threads/${ids.vent}/duties`)).duties;

before(async () => {
  s = await start();
  work = mkdtempSync(join(tmpdir(), "duty-runs-"));
  // The Prime export: two runs from 10 and 6 days ago, oldest first as Prime's file holds them.
  prime = mkdtempSync(join(tmpdir(), "prime-chat-"));
  mkdirSync(join(prime, "duties"));
  writeFileSync(join(prime, "duties", `${PRIME_ID}.json`), JSON.stringify({ version: 1, duties: [oldDuty(work)] }));
  writeFileSync(join(prime, "duties", `${PRIME_ID}.runs.jsonl`), [oldRun(now - 10 * 24 * HOUR, 100), oldRun(now - 6 * 24 * HOUR, 90)].map(run => JSON.stringify(run)).join("\n"));
  // A run this server recorded an hour ago, before the import.
  const recorded: DutyRun = { at: now - HOUR, trigger: "schedule", ms: 1200, lights: [{ label: "up", value: 95, target: "at least 99", color: "red" }], job: { id: "job-1", name: "Vent gateway duty recorded" } };
  await s.app.boards.saveDuties(agents.vent, { duties: [], runs: { d1: [recorded] } } satisfies DutyFile);
});
after(async () => {
  await s.close();
  rmSync(work, { recursive: true, force: true });
  rmSync(prime, { recursive: true, force: true });
});

test("an import brings a Prime chat's duties and runs in as the duty model, beside the runs this server recorded", async () => {
  s.app.config.sharedDir = prime;
  const imported = await s.send("POST", `/api/threads/${ids.vent}/import-prime`, { prime: PRIME_ID });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  assert.equal(imported.body.duties, 1);
  const [row] = await duties();
  assert.ok(isDuty(s.app.boards.duty(agents.vent, "d1")));
  assert.equal(row!.duty.text, "keep it up\n\nit stays up");
  assert.match(row!.duty.helper!, new RegExp(`^cd ${work} && node \\S+/scripts/duties/lights\\.mjs 'up>=99' -- node -e `));
  assert.deepEqual(row!.runs.map(run => [run.at, run.trigger, run.lights]), [
    [now - HOUR, "schedule", [up(95)]], [now - 6 * 24 * HOUR, "schedule", [up(90)]], [now - 10 * 24 * HOUR, "schedule", [up(100)]],
  ]);
  assert.equal(row!.running, false);
  assert.equal(row!.nextAt, nextRun({ kind: "daily", at: "07:04" }, now - HOUR));
  // The alert bridge names this command and folder in the alert message of an agent whose duty keeps fault calls.
  assert.deepEqual(row!.duty.faultCall, { command: `cd ${work} && node verdict.mjs '<key>'`, cwd: s.app.threads.thread(ids.vent)!.cwd });
});

test("a run shows as running, and its start and end reach the page as duties events", async () => {
  const live = await s.live();
  const ran = await s.send("POST", `/api/threads/${ids.vent}/duties`, { duty: "d1", action: "run" });
  assert.equal(ran.status, 200);
  const isDuties = (event: LiveEvent): event is Extract<LiveEvent, { type: "duties" }> => event.type === "duties" && event.chatId === agents.vent;
  const started = await live.waitFor(event => isDuties(event) && event.duties[0]!.running);
  assert.ok(isDuties(started));
  const ended = await live.waitFor(event => isDuties(event) && !event.duties[0]!.running && event.duties[0]!.runs.length === 4);
  assert.ok(isDuties(ended));
  live.close();
  // The event's rows are the page's, as its cards draw them (duties-card.test.ts); the run's trigger is in the whole rows a script reads.
  const [row] = ended.duties;
  assert.ok(row!.runs[0]!.at >= now);
  assert.match(row!.runs[0]!.job!.name, /^Vent gateway duty \d{6}-\d{6}$/);
  assert.deepEqual(row!.runs.slice(1).map(run => run.at), [now - HOUR, now - 6 * 24 * HOUR, now - 10 * 24 * HOUR]);
  assert.equal(row!.nextAt, nextRun({ kind: "daily", at: "07:04" }, row!.runs[0]!.at));
  const whole = (await duties())[0]!;
  assert.equal(whole.runs[0]!.trigger, "hand");
  assert.deepEqual(whole.runs.map(run => run.at), row!.runs.map(run => run.at));
});

test("an import run again keeps the runs this server recorded", async () => {
  const before = (await duties())[0]!.runs.map(run => run.at);
  const imported = await s.send("POST", `/api/threads/${ids.vent}/import-prime`, { prime: PRIME_ID });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  // The count holds the check-in runs this server recorded too, which the import keeps beside the duty's.
  assert.equal(imported.body.runs, 4 + (s.app.boards.dutyFile(agents.vent).runs.checkin?.length ?? 0));
  assert.deepEqual((await duties())[0]!.runs.map(run => run.at), before);
});
