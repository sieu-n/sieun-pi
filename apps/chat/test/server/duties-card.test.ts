/**
 * The duties a page reads (`GET .../duties?view=card`), the answer of a change it posts and the socket's `duties` event carry what a duty
 * card draws and nothing else, and the route without `view` still answers every run and field for the scripts and agents that read it.
 *
 * On 11-30 the 17 agents' whole answers were 581 KB of JSON and their card form 156 KB: no view read the runs past the 7th, a run's
 * `detail`, `trigger` and `ms`, or the targets and jobs of the 6 runs behind the newest, and every open page kept and got all of it
 * (~/work/p466-mac-memory/p466-fix-kept-answers/audit/duties.md, counted with ~/work/p466-mac-memory/p466-fix-duties-answer/bytes.mjs).
 *
 * CARD_PATHS lists every field path the card form may carry. A field a card starts to draw goes into `cardRow`
 * (web/src/lib/api/shared/duty-card.ts) and into this list in the same change.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duties-card.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { DutyCardRow, DutyRow, LiveEvent } from "../../web/src/lib/api/types.ts";
import { KEPT_RUNS, type Duty, type DutyRun, type Light } from "../../web/src/lib/api/shared/duty.ts";
import { RUNS_SHOWN, VIEW_CARD, cardRow } from "../../web/src/lib/api/shared/duty-card.ts";
import { cardTone, dutiesCount, headline, lightRows, newest } from "../../web/src/pages/board/duty-view.ts";
import { nextLabel, scheduleLabel } from "../../web/src/pages/board/schedule.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

/** Every leaf a page's duties answer and a `duties` event may carry: `runs[0]` is a duty's newest run and `runs[1+]` each run behind it. */
const CARD_PATHS = [
  "duties[].duty.id", "duties[].duty.name", "duties[].duty.text", "duties[].duty.schedule.kind", "duties[].duty.schedule.at", "duties[].duty.schedule.minutes",
  "duties[].duty.helper", "duties[].duty.firingCall", "duties[].duty.status",
  "duties[].nextAt", "duties[].running",
  "duties[].runs[0].at", "duties[].runs[0].lights[].label", "duties[].runs[0].lights[].value", "duties[].runs[0].lights[].target", "duties[].runs[0].lights[].color",
  "duties[].runs[0].error", "duties[].runs[0].job.id", "duties[].runs[0].job.name", "duties[].runs[0].sent",
  "duties[].runs[1+].at", "duties[].runs[1+].lights[].label", "duties[].runs[1+].lights[].value", "duties[].runs[1+].lights[].color",
].sort();
/** Fields of the whole answer no card draws, which the scripts and the alert bridge read; each must stay out of the card form. */
const WHOLE_ONLY = [
  "duties[].duty.createdAt", "duties[].duty.updatedAt", "duties[].duty.runCount", "duties[].duty.lastRunAt", "duties[].duty.faultCall.command", "duties[].duty.faultCall.cwd",
  "duties[].runs[0].trigger", "duties[].runs[0].ms", "duties[].runs[0].detail", "duties[].runs[0].job.submission", "duties[].runs[0].job.reported",
  "duties[].runs[1+].trigger", "duties[].runs[1+].ms", "duties[].runs[1+].detail", "duties[].runs[1+].lights[].target", "duties[].runs[1+].error",
  "duties[].runs[1+].job.id", "duties[].runs[1+].job.name", "duties[].runs[1+].job.submission", "duties[].runs[1+].sent",
];

/** The leaf paths of a value, with a run named by its place: `runs[0]` or `runs[1+]`. */
function leafPaths(value: unknown, at = "", found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item, index) => leafPaths(item, `${at}[${at.endsWith(".runs") || at === "runs" ? (index === 0 ? "0" : "1+") : ""}]`, found));
  else if (typeof value === "object" && value !== null) for (const [key, inner] of Object.entries(value)) leafPaths(inner, at ? `${at}.${key}` : key, found);
  else found.add(at);
  return found;
}

const MINUTE = 60_000;
const now = Date.now();
const light = (label: string, value: Light["value"], color: Light["color"]): Light => ({ label, value, target: `${label} stays under 5`, color });
/** A run as the runner records it, with every field a run can have. */
const run = (index: number, lights: Light[], extra: Partial<DutyRun> = {}): DutyRun => ({
  at: now - index * 30 * MINUTE, trigger: index % 2 ? "schedule" : "hand", ms: 900 + index, lights,
  detail: `/home/sieun/.pi/agent/chat/agents/ag_vent/duties/d1-${index}.output.json`,
  job: { id: `job-${index}`, name: `Speed duty ${index}`, submission: index + 1, reported: true }, ...extra,
});
const duty = (id: string, name: string, extra: Partial<Duty> = {}): Duty => ({
  id, name, text: `${name}: his words, then how he would check it.`, schedule: { kind: "every", minutes: 600 }, status: "active",
  createdAt: now - 90 * MINUTE, updatedAt: now - 60 * MINUTE, runCount: 12, lastRunAt: now, ...extra,
});
/** 12 runs of four lights. The run 2 back sent its lights to a working job, the run 3 back failed, and the runs from 5 back name a light the newest run dropped. */
const speedRuns = Array.from({ length: 12 }, (_, index) => {
  if (index === 3) return run(index, [], { error: "exit 1: Error: the probe timed out" });
  const lights = [light("slow reads", index, index > 8 ? "red" : "green"), light("p95", `${300 + index} ms`, "amber"), light("failed sends", 0, "green"),
    light(index >= 5 ? "old label" : "idle KB a minute", index * 2, "green")];
  return run(index, lights, index === 2 ? { sent: true } : {});
});
const FILE: DutyFile = {
  duties: [
    duty("d1", "sw factory stays snappy", { helper: "node --import tsx scripts/duties/api-speed.ts", firingCall: "node verdict.mjs '<key>'" }),
    duty("d2", "Area review", { schedule: { kind: "daily", at: "06:44" } }),
    duty("d3", "Relay posts get answers", { helper: "node relay.ts" }),
    duty("d4", "Docs match the code", { status: "paused", runCount: 0, lastRunAt: undefined }),
  ],
  runs: {
    d1: speedRuns,
    // A duty with no helper: each run has a job and no lights, and its card draws the newest run alone.
    d2: Array.from({ length: 9 }, (_, index) => run(index, [])),
    // The newest run failed and was sent to the working job of the run before.
    d3: [run(0, [], { error: "exit 1: Error: Cannot find module relay.ts", sent: true }), run(1, [light("unanswered", 2, "red")]), run(2, [light("unanswered", 0, "green")])],
  },
};

let s: Running;
const path = `/api/agents/${agents.vent}/duties`;
const whole = async (): Promise<DutyRow[]> => (await s.get<{ duties: DutyRow[] }>(path)).duties;
const card = async (): Promise<DutyCardRow[]> => (await s.get<{ duties: DutyCardRow[] }>(`${path}?view=${VIEW_CARD}`)).duties;

/** Fails with the paths outside CARD_PATHS, and checks each row's runs are the newest RUNS_SHOWN at most. */
function assertCardForm(duties: DutyCardRow[], what: string): void {
  const extra = [...leafPaths({ duties })].filter(found => !CARD_PATHS.includes(found));
  assert.deepEqual(extra, [], `${what} carries fields no duty card draws; a field a card now draws goes into cardRow (shared/duty-card.ts) and CARD_PATHS`);
  for (const row of duties) assert.ok(row.runs.length <= RUNS_SHOWN, `${what}: ${row.duty.id} carries ${row.runs.length} runs, and its card draws ${RUNS_SHOWN}`);
}

before(async () => {
  s = await start();
  await s.app.boards.saveDuties(agents.vent, FILE);
});
after(() => s.close());

test("the route without a view answers every run and every field, as the duty scripts and the alert bridge read it", async () => {
  const rows = await whole();
  assert.deepEqual(rows.map(row => row.runs.length), [12, 9, 3, 0]);
  assert.ok(rows[0]!.runs.length > RUNS_SHOWN && rows[0]!.runs.length <= KEPT_RUNS);
  assert.deepEqual(rows[0]!.runs, speedRuns);
  assert.deepEqual(rows[0]!.duty.faultCall, { command: "node verdict.mjs '<key>'", cwd: rows[0]!.duty.faultCall!.cwd });
  const paths = leafPaths({ duties: rows });
  for (const path of [...CARD_PATHS, ...WHOLE_ONLY]) assert.ok(paths.has(path), `the whole answer has ${path}`);
});

test("a page's read carries only the fields and runs a duty card draws", async () => {
  const rows = await card();
  assertCardForm(rows, "GET .../duties?view=card");
  // The fixture fills every allowed path, so a field cardRow stops sending fails here too.
  assert.deepEqual([...leafPaths({ duties: rows })].sort(), CARD_PATHS);
  assert.deepEqual(rows.map(row => row.runs.length), [RUNS_SHOWN, 1, 1, 0]);
  // A run behind the newest carries the lights of the newest run's table alone: the failed run none, the runs from 5 back no "old label".
  assert.deepEqual(rows[0]!.runs[3], { at: speedRuns[3]!.at, lights: [] });
  assert.deepEqual(rows[0]!.runs[6], { at: speedRuns[6]!.at, lights: [{ label: "slow reads", value: 6, color: "green" }, { label: "p95", value: "306 ms", color: "amber" }, { label: "failed sends", value: 0, color: "green" }] });
  assert.deepEqual(rows[0]!.runs[0], { at: now, lights: speedRuns[0]!.lights, job: { id: "job-0", name: "Speed duty 0" } });
  assert.deepEqual(rows[2]!.runs[0], { at: now, lights: [], error: "exit 1: Error: Cannot find module relay.ts", job: { id: "job-0", name: "Speed duty 0" }, sent: true });
});

test("a card draws the same from the page's rows as from the whole rows", async () => {
  const [rows, cut] = [await whole(), await card()];
  assert.deepEqual(cut, rows.map(cardRow));
  const drawn = (row: DutyCardRow) => {
    const first = newest(row);
    return {
      id: row.duty.id, name: row.duty.name, text: row.duty.text, status: row.duty.status, helper: row.duty.helper, firingCall: row.duty.firingCall,
      schedule: scheduleLabel(row.duty.schedule), tone: cardTone(row), headline: headline(row), lights: lightRows(row), running: row.running,
      failed: first?.error, ran: first && [first.at, first.job?.id, first.job?.name, first.sent], next: nextLabel(row, now),
    };
  };
  assert.deepEqual(cut.map(drawn), rows.map(drawn));
  assert.equal(dutiesCount(cut), dutiesCount(rows));
  assert.equal(dutiesCount(cut), "4 duties, 1 amber");
  assert.equal(drawn(cut[0]!).lights[0]!.bars.length, RUNS_SHOWN);
});

test("the duties event and the answer of a page's change carry the card form, and a change without a view the whole rows", async () => {
  const live = await s.live();
  const isDuties = (event: LiveEvent): event is Extract<LiveEvent, { type: "duties" }> => event.type === "duties" && event.chatId === agents.vent;
  const paused = await s.send<{ duties: DutyCardRow[] }>("POST", `${path}?view=${VIEW_CARD}`, { action: "pause", duty: "d2" });
  assert.equal(paused.status, 200, JSON.stringify(paused.body));
  assertCardForm(paused.body.duties, "POST .../duties?view=card");
  assert.equal(paused.body.duties[1]!.duty.status, "paused");
  const event = await live.waitFor(event => isDuties(event) && event.duties[1]!.duty.status === "paused");
  assert.ok(isDuties(event));
  assert.deepEqual(Object.keys(event).sort(), ["chatId", "duties", "type"]);
  assertCardForm(event.duties, "the duties event");
  assert.deepEqual(event.duties, await card());
  assert.deepEqual(event.duties, paused.body.duties);

  const resumed = await s.send<{ duties: DutyRow[] }>("POST", path, { action: "resume", duty: "d2" });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.deepEqual(resumed.body.duties, await whole());
  assert.equal(resumed.body.duties[0]!.runs.length, 12);
  live.close();
});
