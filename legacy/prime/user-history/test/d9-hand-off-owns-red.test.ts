// Replays d9's precheck of 08:29:37Z on 11-29. It read stuck_duties 1 for the AI harness chat's d4 (wiki_problems 4): d4's 08:20:07Z run had
// handed its 15 pages to the idle dream job of its 06:31Z run (IDLE_TAKES), and that job fixed all 15 by 08:24Z. The 08:20Z record named no
// job, so d9 judged the duty from the 06:31Z run, whose after-job measure was in, and counted nobody at work.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { redOwners, type RedDuty, withoutWorkingRuns } from "../scripts/duties/chat-system.ts";
import { dutyFleet } from "../scripts/duties/duty-fleet.ts";
import { type PlanInputs, planCounts } from "../scripts/duties/whole-system.ts";
import { DutyStore } from "../src/chat-duty-store.ts";
import type { DutyRunRecord, MetricResult } from "../src/shared/chat-duties.ts";

const at = (clock: string) => Date.parse(`2026-11-29T${clock}Z`);
const HARNESS = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const JOB = { id: "01a22601-0bc0-73cb-91b8-fa4e13cdbe70", name: "wiki dream AI harness developer environment 15:31" };
const NOW = at("08:29:37");
const result = (value: number): MetricResult => ({ value, target: 0, op: "<=", met: value <= 0 });
const clean = { wiki_problems: result(0), open_mistakes: result(0), mistakes_back: result(0), dup_unjudged: result(0) };
const met = "wiki_problems 0 (on target); all 4 on target";
const jobRun: DutyRunRecord = { duty: "d4", at: at("06:31:37"), trigger: "push", ms: 34_564, verdict: "met", metrics: clean, summary: met, job: JOB,
  after: { at: at("06:37:37"), verdict: "met", metrics: clean, summary: met } };
const quiet: DutyRunRecord = { duty: "d4", at: at("08:04:37"), trigger: "push", ms: 40_000, verdict: "met", metrics: clean, summary: met };
const handOff: DutyRunRecord = { duty: "d4", at: at("08:20:07"), trigger: "push", ms: 41_101, verdict: "missed", metrics: { ...clean, wiki_problems: result(4) },
  summary: "wiki_problems 4 (target at most 0); skipped: the last job is idle under 60 min and takes the run's items " +
    `(job ${JOB.name}); handed it 15 new flagged items`, fixes: { wiki_problems: { step: "p1692", job: "wiki move keeps links 11-26", live: false } }, handed: JOB };
const runs = [handOff, quiet, jobRun];
const rows = [{ sessionId: JOB.id, sessionName: JOB.name, activity: "idle", lastActivityAt: "2026-11-29T08:24:10.000Z" }];
const inputs = { now: NOW, chats: [{ id: HARNESS, name: "AI harness developer environment", runs, duties: [{ id: "d4", name: "Wiki dream" }], paused: false }],
  boards: new Map([[HARNESS, { v: 2, rev: 1, updatedAt: "2026-11-29T08:00:00Z", todos: [], plan: [] }]]), ownerActivity: new Map(), waking: new Set<string>(),
  poolWaiting: new Set<string>(), named: new Map() } as unknown as PlanInputs;

test("d9 counts the job a run handed its items to as the red duty's live owner (AI harness d4, 08:29:37Z on 11-29)", () => {
  const red = planCounts(inputs).redDuties;
  assert.deepEqual(red.map(entry => entry.duty), ["d4"], "the 08:20Z miss reads red with no live fix step");
  const stuck = withoutWorkingRuns(red, new Map([[HARNESS, runs]]), rows, NOW);
  assert.equal(stuck.length, 0, "stuck_duties reads 0 while the handed job works on the pages");
  const fleet = { pct: 97.5, primePct: 97.5, red: [{ chat: HARNESS, duty: "d4", name: "Wiki dream", green: false, misses: 1, stuck: false } satisfies RedDuty] };
  const owners = redOwners({ fleet, stuckDuties: stuck });
  assert.equal(owners.none, 0);
  assert.equal(withoutWorkingRuns(red, new Map([[HARNESS, runs]]), rows, at("08:24:10") + 31 * 60_000).length, 1,
    "once the handed job is quiet past LIVE_GAP_MS with the duty still red, it counts as stuck again");
});

test("the fleet names the job a red run handed its items to as the duty's job at work, also when a newer job ended", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "d9-hand-off-"));
  try {
    await writeFile(join(dataDir, "chats.json"), JSON.stringify({ ids: [HARNESS] }));
    await mkdir(join(dataDir, "duties"), { recursive: true });
    const duty = { id: "d4", name: "Wiki dream", ownerWords: "keep the wiki current", goal: "The wiki matches the code.",
      metrics: [{ key: "wiki_problems", label: "Wiki problems", op: "<=", target: 0, headline: true }], schedule: { kind: "every", minutes: 15 },
      precheck: { command: ["true"] }, onMiss: "Fix it.", status: "active", runCount: 1 };
    await writeFile(join(dataDir, "duties", `${HARNESS}.json`), JSON.stringify({ version: 1, duties: [duty] }));
    // A run beside a job still at work hands its items to that job (`previous.working`), which may be older than the newest run's job.
    const ended = { id: "01a22602-0000-7000-8000-000000000000", name: "wiki dream AI harness developer environment 16:50" };
    const newer: DutyRunRecord = { ...jobRun, at: at("07:50:00"), job: ended, after: { ...jobRun.after!, at: at("07:58:00") } };
    const store = new DutyStore(dataDir);
    for (const run of [jobRun, newer, handOff]) await store.appendRun(HARNESS, run);
    const sessions = () => [{ sessionId: JOB.id, sessionName: JOB.name, activity: "working", lifecycle: "active", lastActivityAt: "2026-11-29T08:22:00.000Z" },
      { sessionId: ended.id, sessionName: ended.name, activity: "idle", lifecycle: "active", lastActivityAt: "2026-11-29T07:58:00.000Z" }];
    const fleet = await dutyFleet({ dataDir, now: at("08:22:30"), sessions, chats: [] });
    const d4 = fleet.duties.find(entry => entry.duty === "d4")!;
    assert.equal(d4.green, false);
    assert.equal(d4.working, JOB.name, "the handed job at work owns the miss in the owner split");
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});
