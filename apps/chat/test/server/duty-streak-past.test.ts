/**
 * A duty keeps its newest 20 runs, and its streaks go on through the runs that left (`keepRuns`, `PastStreaks`). Until 11-29 each streak
 * read only the kept runs: agent factory's d2 read "off target 20 runs in a row" from its 20th miss on, and each brief said "missed 20 runs
 * in a row" (owner, #sw-factory-build p234, c249; the Area review's live walk of 11-29, finding 8).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-streak-past.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DutyRow } from "../../web/src/lib/api/types.ts";
import type { Duty, DutyMetric, DutyRunRecord } from "../../web/src/lib/api/shared/chat-duties.ts";
import { KEPT_RUNS, keepRuns, missStreak } from "../../web/src/lib/api/shared/duty-card.ts";
import { metricStreaks } from "../../web/src/lib/api/shared/duty-streak.ts";
import type { DutyFile } from "../../server/boards.ts";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until } from "./helpers.ts";

const HOUR = 3_600_000;
const now = Date.now();
const metrics: DutyMetric[] = [{ key: "up", label: "Up", op: ">=", target: 99, headline: true }];
const run = (hoursAgo: number, value: number, over: Partial<DutyRunRecord> = {}): DutyRunRecord => ({
  duty: "d1", at: now - hoursAgo * HOUR, slot: now - hoursAgo * HOUR, trigger: "schedule", ms: 900, verdict: value >= 99 ? "met" : "missed",
  metrics: { up: { value, target: 99, op: ">=", met: value >= 99 } }, summary: `up ${value}`, ...over,
});
/** `count` runs an hour apart, the newest `first` hours ago, each reading `value(index)` with index 0 the newest. */
const runs = (count: number, first: number, value: (index: number) => number): DutyRunRecord[] => Array.from({ length: count }, (_, index) => run(first + index, value(index)));

test("a streak counts the misses of the runs that left the kept runs", () => {
  const kept = keepRuns(runs(25, 1, index => 90 - index), metrics);
  assert.equal(kept.runs.length, KEPT_RUNS);
  assert.deepEqual(kept.past, { missed: 5, metrics: { up: { misses: 5, since: now - 25 * HOUR, value: 66, target: 99 } } });
  assert.equal(missStreak(kept.runs, metrics, kept.past), 25);
  const [streak] = metricStreaks(kept.runs, kept.past);
  assert.deepEqual([streak!.misses, streak!.since, streak!.moved], [25, now - 25 * HOUR, true], "the streak starts at its first run, and its move is read from that run's value");

  // One more miss a run: the next run that leaves adds to the streaks before it.
  const next = keepRuns([run(0, 91), ...kept.runs], metrics, kept.past);
  assert.equal(next.past!.missed, 6);
  assert.equal(missStreak(next.runs, metrics, next.past), 26);
  assert.equal(metricStreaks(next.runs, next.past)[0]!.misses, 26);
});

test("a met run that leaves ends the streaks before it, and a skipped, failed or cut run changes none", () => {
  // Newest first: 20 misses, a miss, a met run, three misses. Only the miss after the met run counts beyond the kept runs.
  const broken = keepRuns(runs(25, 1, index => (index === 21 ? 100 : 90)), metrics);
  assert.deepEqual(broken.past, { missed: 1, metrics: { up: { misses: 1, since: now - 21 * HOUR, value: 90, target: 99 } } });
  assert.equal(missStreak(broken.runs, metrics, broken.past), 21);

  const leaving = [run(21, 90, { verdict: "skipped" }), run(22, 90, { verdict: "error", metrics: {} }), run(23, 90, { cut: { error: "slot wait", at: now } }), run(24, 100, { after: { at: now, verdict: "missed", metrics: { up: { value: 90, target: 99, op: ">=", met: false } }, summary: "up 90" } })];
  const quiet = keepRuns([...runs(20, 1, () => 90), ...leaving], metrics, { missed: 3, metrics: { up: { misses: 3, since: 5, value: 80, target: 99 } } });
  assert.deepEqual(quiet.past, { missed: 4, metrics: { up: { misses: 4, since: 5, value: 80, target: 99 } } }, "the run met before its job and missed after it counts as the miss it ended on");
});

test("a streak that ends inside the kept runs reads nothing from before them", () => {
  const kept = runs(KEPT_RUNS, 1, index => (index === 3 ? 100 : 90));
  const past = { missed: 7, metrics: { up: { misses: 7, since: 5, value: 80, target: 99 } } };
  assert.equal(missStreak(kept, metrics, past), 3);
  assert.equal(metricStreaks(kept, past)[0]!.misses, 3);
});

test("a run of a duty off target past its kept runs reads the whole streak on its card and in its job's brief", async () => {
  const s = await start();
  const work = mkdtempSync(join(tmpdir(), "duty-streak-past-"));
  try {
    const duty = {
      id: "d1", name: "Duty d1", ownerWords: "keep it up", goal: "it stays up", metrics, schedule: { kind: "every", minutes: 24 * 60 },
      precheck: { command: ["node", "-e", `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ n: 1, metrics: { up: 90 } }))`], cwd: work, timeoutMs: 30_000 },
      onMiss: "fix it", status: "active", createdAt: now - 60 * 24 * HOUR, updatedAt: now, lastRunAt: now - HOUR, runCount: 25,
    } as unknown as Duty;
    await s.app.threads.refresh();
    await s.app.boards.saveDuties(ids.vent, { duties: [duty], runs: { d1: runs(KEPT_RUNS, 1, () => 90) }, past: { d1: { missed: 5, metrics: { up: { misses: 5, since: now - 25 * HOUR, value: 80, target: 99 } } } } } as DutyFile);
    const row = async (): Promise<DutyRow> => (await s.get<{ duties: DutyRow[] }>(`/api/threads/${ids.vent}/duties`)).duties[0]!;
    assert.deepEqual([(await row()).last!.streak, (await row()).card.streak, (await row()).card.headlineMiss!.misses], [25, 25, 25]);

    await s.send("POST", `/api/threads/${ids.vent}/duties`, { duty: "d1", action: "run" });
    const file = (): DutyFile => s.app.boards.dutyFile(ids.vent) as DutyFile;
    const [newest] = await until(() => Promise.resolve(file().runs.d1 ?? []), list => list[0]!.at > now - HOUR / 2 && !!list[0]!.job);
    assert.equal(file().runs.d1!.length, KEPT_RUNS);
    assert.deepEqual(file().past!.d1, { missed: 6, metrics: { up: { misses: 6, since: now - 25 * HOUR, value: 80, target: 99 } } });
    assert.deepEqual([(await row()).last!.streak, (await row()).card.streak, (await row()).card.headlineMiss!.misses], [26, 26, 26]);
    const brief = (s.host as FixtureHost).threadsById.get(newest!.job!.id)!.entries.flatMap(entry => entry.model ?? []).map(message => typeof message.content === "string" ? message.content
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("")).find(text => text.includes("# The Duty d1 duty"));
    assert.match(brief!, /- up: missed 26 runs in a row/);
  } finally {
    await s.close();
    rmSync(work, { recursive: true, force: true });
  }
});
