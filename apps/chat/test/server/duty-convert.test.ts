/**
 * duty-convert.ts turns a stored duty, run and duties file of the Prime chat's form (metrics, precheck argv) into the model of
 * shared/duty.ts: a text, a helper command line and runs with lights.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { fromOldCheckInRun, fromOldDuty, fromOldFile, fromOldRun, shellQuote, type OldDuty, type OldRun } from "../../server/duty-convert.ts";
import { isDuty, isDutyRun, parseDutyInput, parseDutyRecords, type Duty } from "../../web/src/lib/api/shared/duty.ts";

const OPTS = { lightsPath: "/home/o/.local/share/sieun-pi-apps-chat/current/apps/chat/scripts/duties/lights.mjs", home: "/home/o/Documents/Github/auto-sns-agent" };
const APP = "/home/o/.local/share/sieun-pi-apps-chat/current/apps/chat";

const uptime = {
  id: "d1", name: "Portal stays up",
  ownerWords: '"keep the portal up" (owner, 11-03)\n', goal: "  Every portal page answers.\nThe precheck reads each page.  ",
  metrics: [
    { key: "pages_down", op: "<=", target: 0, unit: " pages" },
    { key: "uptime_pct", op: ">=", target: 99.5, unit: "%", headline: true },
    { key: "slowest_page_ms", op: "<=", target: 1000 },
  ],
  readings: [{ key: "pages_read", label: "pages read" }],
  schedule: { kind: "daily", at: "06:30" },
  precheck: { command: ["node", "--import", "tsx", "scripts/duties/portal-uptime.ts", "--note", "it's up"], cwd: "/home/o/.local/share/sieun-pi-chat/current/legacy/prime/user-history", timeoutMs: 240000 },
  onMiss: "Find the page that is down.", boardGoal: "p12",
  status: "active", createdAt: 100, updatedAt: 200, runCount: 7, lastRunAt: 300, lastSlotAt: 290, lastSkippedAt: 250,
} as OldDuty;

test("a duty keeps its words, schedule and run state, and its precheck becomes one helper line through lights.mjs", () => {
  const duty = fromOldDuty(uptime, OPTS);
  assert.deepEqual(duty, {
    id: "d1", name: "Portal stays up",
    text: '"keep the portal up" (owner, 11-03)\n\nEvery portal page answers.\nThe precheck reads each page.',
    schedule: { kind: "daily", at: "06:30" },
    helper: `cd /home/o/.local/share/sieun-pi-chat/current/legacy/prime/user-history && node ${OPTS.lightsPath} 'uptime_pct>=99.5' 'pages_down<=0' 'slowest_page_ms<=1000' -- node --import tsx scripts/duties/portal-uptime.ts --note 'it'\\''s up'`,
    status: "active", createdAt: 100, updatedAt: 200, runCount: 7, lastRunAt: 300,
  });
  assert.ok(isDuty(duty));
  assert.doesNotThrow(() => parseDutyInput(duty));
});

test("a script of scripts/duties that writes its own lights runs as it is, by a relative or an absolute path", () => {
  const relative = fromOldDuty({ ...uptime, precheck: { command: ["node", "--import", "tsx", "scripts/duties/api-speed.ts"], cwd: APP } }, OPTS);
  assert.equal(relative.helper, `cd ${APP} && node --import tsx scripts/duties/api-speed.ts`);
  const absolute = fromOldDuty({ ...uptime, precheck: { command: ["node", `${APP}/scripts/duties/area-review.ts`, "--agent", "ag_seo"], cwd: OPTS.home } }, OPTS);
  assert.equal(absolute.helper, `node ${APP}/scripts/duties/area-review.ts --agent ag_seo`);
  const joined = fromOldDuty({ ...uptime, precheck: { command: ["sh", "-c", `node ${APP}/scripts/duties/area-review.ts --agent ag_seo && node scripts/more.mjs`], cwd: OPTS.home } }, OPTS);
  assert.equal(joined.helper, `node ${OPTS.lightsPath} 'uptime_pct>=99.5' 'pages_down<=0' 'slowest_page_ms<=1000' -- sh -c 'node ${APP}/scripts/duties/area-review.ts --agent ag_seo && node scripts/more.mjs'`);
  const relay = fromOldDuty({ ...uptime, precheck: { command: ["node", "--import", "tsx", "scripts/duties/relay-posts.ts"], cwd: APP } }, OPTS);
  assert.equal(relay.helper, `cd ${APP} && node --import tsx scripts/duties/relay-posts.ts`);
  const sameName = fromOldDuty({ ...uptime, precheck: { command: ["node", "scripts/duties/api-speed.ts"], cwd: "/home/o/other-repo" } }, OPTS);
  assert.match(sameName.helper!, /lights\.mjs/);
});

test("a duty with one of its two texts, no precheck or a fault call converts too", () => {
  assert.equal(fromOldDuty({ ...uptime, ownerWords: " " }, OPTS).text, "Every portal page answers.\nThe precheck reads each page.");
  assert.equal(fromOldDuty({ ...uptime, goal: "" }, OPTS).text, '"keep the portal up" (owner, 11-03)');
  assert.equal(fromOldDuty({ ...uptime, ownerWords: "", goal: "" }, OPTS).text, "Portal stays up");
  const bare = fromOldDuty({ ...uptime, precheck: { command: [], cwd: "" }, lastRunAt: undefined }, OPTS);
  assert.equal("helper" in bare, false);
  assert.equal("lastRunAt" in bare, false);
  const paged = fromOldDuty({ ...uptime, firingCall: "node scripts/duties/ci/ci-monitoring.mjs verdict '{\"firing\":\"<key>\"}'" }, OPTS);
  assert.equal(paged.firingCall, `cd /home/o/.local/share/sieun-pi-chat/current/legacy/prime/user-history && node scripts/duties/ci/ci-monitoring.mjs verdict '{"firing":"<key>"}'`);
  assert.doesNotThrow(() => parseDutyInput(paged));
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("--agent=ag_seo"), "--agent=ag_seo");
});

const job = { id: "t9", name: "Portal stays up duty 261129-063000", submission: 4, reported: true };
const measured = {
  duty: "d1", at: 1000, slot: 990, trigger: "verify", ms: 7606, verdict: "missed", summary: "uptime_pct 98 (target >= 99.5)",
  metrics: {
    slowest_page_ms: { value: 1305, target: 1000, op: "<=", met: false },
    pages_down: { value: 0, target: 0, op: "<=", met: true },
    uptime_pct: { value: 98, target: 99.5, op: ">=", met: false },
  },
  detail: "/data/duties/d1-261130-003423.json", fixes: { uptime_pct: { step: "p3", live: true } }, given: ["m:uptime_pct"], job,
} as OldRun;

test("a run's lights are its metrics in the duty's order, headline first, each with the target it was read against", () => {
  assert.deepEqual(fromOldRun(measured, uptime.metrics), {
    at: 1000, trigger: "schedule", ms: 7606, detail: "/data/duties/d1-261130-003423.json", job,
    lights: [
      { label: "uptime pct", value: 98, target: "at least 99.5%", color: "red" },
      { label: "pages down", value: 0, target: "at most 0 pages", color: "green" },
      { label: "slowest page ms", value: 1305, target: "at most 1,000", color: "red" },
    ],
  });
  assert.equal(fromOldRun({ ...measured, trigger: "owner" }, uptime.metrics)!.trigger, "hand");
  assert.deepEqual(fromOldRun(measured)!.lights.map(light => light.label), ["slowest page ms", "pages down", "uptime pct"]);
  assert.ok(isDutyRun(fromOldRun(measured, uptime.metrics)));
});

test("a run with an after-job measure shows that measure, an error run its error, and a skipped run is dropped", () => {
  const after = { at: 2000, verdict: "met", summary: "all on target", metrics: { uptime_pct: { value: 100, target: 99.5, op: ">=" as const, met: true } } };
  assert.deepEqual(fromOldRun({ ...measured, after }, uptime.metrics)!.lights, [{ label: "uptime pct", value: 100, target: "at least 99.5%", color: "green" }]);
  const failed = fromOldRun({ at: 5, trigger: "schedule", ms: 3, verdict: "error", metrics: {}, summary: "precheck failed", error: "exit 1: boom", job: { id: "t1", name: "x" } });
  assert.deepEqual(failed, { at: 5, trigger: "schedule", ms: 3, job: { id: "t1", name: "x" }, lights: [], error: "exit 1: boom" });
  assert.equal(fromOldRun({ ...measured, after: { verdict: "error", metrics: {}, summary: "after its job: exit 1" } })!.error, "after its job: exit 1");
  assert.equal(fromOldRun({ at: 6, trigger: "schedule", ms: 0, verdict: "skipped", metrics: {}, summary: "skipped: previous run still working" }), null);
});

test("a check-in run keeps a light per count it has, and a skipped check-in stays with none", () => {
  const run = { duty: "checkin", at: 9, trigger: "owner", ms: 1921, verdict: "missed", summary: "goal_gaps 2", classes: { stuck: 1 }, job,
    metrics: { stuck_steps: { value: 0, target: 0, op: "<=" as const, met: true }, goal_gaps: { value: 2, target: 0, op: "<=" as const, met: false } } };
  assert.deepEqual(fromOldCheckInRun(run), {
    at: 9, trigger: "hand", ms: 1921, job,
    lights: [
      { label: "open goals no live job works on", value: 2, target: "at most 0", color: "red" },
      { label: "open steps nobody is moving", value: 0, target: "at most 0", color: "green" },
    ],
  });
  assert.deepEqual(fromOldCheckInRun({ at: 10, trigger: "schedule", ms: 0, verdict: "skipped", metrics: {}, summary: "skipped" }), { at: 10, trigger: "schedule", ms: 0, lights: [] });
  assert.deepEqual(fromOldCheckInRun({ at: 11, trigger: "schedule", ms: 4, verdict: "error", metrics: {}, error: "no board" }), { at: 11, trigger: "schedule", ms: 4, lights: [], error: "no board" });
});

test("a duties file converts whole: duties, the newest 20 runs of each and the check-in's runs, and it keeps the check-in state", () => {
  // Oldest first, as a Prime chat's runs.jsonl holds them.
  const many = Array.from({ length: 25 }, (_, index): OldRun => ({ ...measured, at: 5000 + index, verdict: index === 23 ? "skipped" : "missed" }));
  const checkIn = { everyMs: 10_800_000, pausedUntil: 0, lastAt: 77, job: { id: "c1", name: "check-in 06:00" } };
  const file = {
    duties: [uptime], runs: { d1: many, d7: [measured], checkin: [{ at: 10, trigger: "schedule", ms: 0, verdict: "skipped", metrics: {}, summary: "skipped" }] },
    pending: { d1: { at: 1, mode: "run" } }, starts: { d1: { run: 1, name: "x", brief: "y" } }, past: { d1: { missed: 30, metrics: {} } },
    checkIn, hidden: 5, lastId: 9,
  };
  const converted = fromOldFile(file, OPTS);
  assert.deepEqual(Object.keys(converted).sort(), ["checkIn", "duties", "hidden", "lastId", "runs"]);
  const typed: Duty[] = converted.duties;
  assert.equal(typed.length, 1);
  assert.deepEqual({ checkIn: converted.checkIn, hidden: converted.hidden, lastId: converted.lastId }, { checkIn, hidden: 5, lastId: 9 });
  const { duties, runs } = parseDutyRecords(converted);
  assert.deepEqual(duties, [fromOldDuty(uptime, OPTS)]);
  assert.equal(runs.d1!.length, 20);
  assert.deepEqual(runs.d1!.map(run => run.at), many.filter(run => run.verdict !== "skipped").map(run => run.at).reverse().slice(0, 20));
  assert.equal(runs.d1![0]!.at, 5024);
  assert.equal(runs.d1![0]!.lights[0]!.label, "uptime pct");
  assert.deepEqual(runs.d7![0]!.lights.map(light => light.label), ["slowest page ms", "pages down", "uptime pct"]);
  assert.deepEqual(runs.checkin, [{ at: 10, trigger: "schedule", ms: 0, lights: [] }]);
});

test("a file already in the model comes back as it is, so converting twice changes nothing", () => {
  const once = fromOldFile({ duties: [uptime], runs: { d1: [measured] }, checkIn: { everyMs: 1, pausedUntil: 0, lastAt: 0 } }, OPTS);
  const live = { ...once, pending: { d1: { at: 3 } }, starts: { d1: { run: 3 } } };
  assert.equal(fromOldFile(live, OPTS), live);
  const empty = { duties: [], runs: {} };
  assert.equal(fromOldFile(empty, OPTS), empty);
  const half = parseDutyRecords(fromOldFile({ duties: [...once.duties, { ...uptime, id: "d2", name: "Second" }], runs: { ...once.runs, d2: [measured] } }, OPTS));
  assert.deepEqual(half.duties[0], once.duties[0]);
  assert.deepEqual(half.runs.d1, once.runs.d1);
  assert.equal(half.duties[1]!.id, "d2");
});
