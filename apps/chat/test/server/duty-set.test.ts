/**
 * A duty through the chat server's API: a set adds a duty to a fresh agent, a second set updates it by name or by id and keeps its runs,
 * the tick runs it on its schedule, pause and resume switch it off and on, and a remove deletes it with its runs and its helper's state.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-set.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { after, before, test } from "node:test";
import type { DutyRow } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
let agent: string;
const definition = {
  name: "Probe system", text: `"keep the probe up" (owner)\nThe probe answers.`,
  helper: `node -e 'require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [{ label: "up pct", value: 100, target: "at least 99", color: "green" }] }))'`,
};
const duties = async (): Promise<DutyRow[]> => (await s.get<{ duties: DutyRow[] }>(`/api/agents/${agent}/duties`)).duties;
const act = (body: unknown) => s.send<{ duties: DutyRow[]; result: string; error?: string }>("POST", `/api/agents/${agent}/duties`, body);
const set = (duty: unknown) => act({ action: "set", duty });

before(async () => {
  s = await start();
  agent = (await s.send<{ id: string }>("POST", "/api/agents", { name: "duty set probe" })).body.id;
  // A new agent comes with the common Area review duty (server/common-duties.ts, c249, common-duties.test.ts); these tests start from none.
  for (const row of await duties()) assert.equal((await act({ action: "remove", duty: row.duty.id })).status, 200);
});
after(async () => {
  await s.close();
});

test("a set adds the duty to a fresh agent, daily at a free morning minute from 06:00 to 07:39", async () => {
  assert.deepEqual(await duties(), []);
  const added = await set(definition);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal(added.body.result, "added d2");
  const [row] = await duties();
  assert.deepEqual([row!.duty.name, row!.duty.text, row!.duty.helper, row!.duty.status], [definition.name, definition.text, definition.helper, "active"]);
  assert.equal(row!.duty.schedule.kind, "daily");
  const [h, m] = (row!.duty.schedule as { at: string }).at.split(":").map(Number);
  assert.ok(h! * 60 + m! >= 360 && h! * 60 + m! <= 459, `${h}:${m} is outside the morning window`);
  assert.ok(row!.nextAt! > Date.now());
});

test("GET duties/<id> answers the duty as stored, the object a set takes back", async () => {
  const stored = (await s.get<{ duty: Record<string, unknown> }>(`/api/agents/${agent}/duties/d2`)).duty;
  assert.deepEqual([stored.id, stored.name, stored.text, stored.helper], ["d2", definition.name, definition.text, definition.helper]);
  assert.equal(typeof stored.updatedAt, "number");
  assert.equal((await set(stored)).body.result, "unchanged d2");
  assert.equal((await s.send("GET", `/api/agents/${agent}/duties/d9`)).status, 404);
});

test("a second set with the same name updates the duty and keeps its id, runs and run count", async () => {
  assert.equal((await act({ action: "run", duty: "d2" })).status, 200);
  const [ran] = await until(() => duties(), rows => !rows[0]!.running && rows[0]!.runs.length === 1);
  assert.equal(ran!.runs[0]!.lights[0]!.color, "green");
  const updated = await set({ ...definition, text: "The probe answers fast.", schedule: { kind: "every", minutes: 60 } });
  assert.equal(updated.body.result, "updated d2");
  const rows = await duties();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.duty.text, "The probe answers fast.");
  assert.deepEqual(rows[0]!.duty.schedule, { kind: "every", minutes: 60 });
  assert.deepEqual(rows[0]!.runs.map(run => run.at), ran!.runs.map(run => run.at));
  assert.equal(s.app.boards.dutiesKept(agent)?.duties[0]?.runCount, 1);
  assert.equal((await set({ ...definition, text: "The probe answers fast." })).body.result, "unchanged d2", "a set with no schedule keeps the duty's schedule");
});

test("a set with the duty's id renames it and keeps its runs", async () => {
  const renamed = await set({ id: "d2", name: "Probe stays up", text: "The probe answers fast.", helper: definition.helper });
  assert.equal(renamed.body.result, "updated d2");
  assert.deepEqual(renamed.body.duties.map(row => [row.duty.id, row.duty.name, row.runs.length]), [["d2", "Probe stays up", 1]]);
  assert.equal((await set({ id: "d9", name: "Other", text: "x" })).status, 400);
});

test("the tick runs the duty when its schedule comes due, and not before", async () => {
  const [row] = await duties();
  const lastAt = row!.runs[0]!.at;
  await s.app.boards.tick(lastAt + 59 * 60_000);
  assert.equal((await duties())[0]!.running, false);
  assert.equal((await duties())[0]!.runs.length, 1);
  await s.app.boards.tick(lastAt + 61 * 60_000);
  const [ran] = await until(() => duties(), rows => !rows[0]!.running && rows[0]!.runs.length === 2);
  assert.equal(ran!.runs[0]!.trigger, "schedule");
  assert.equal(ran!.runs[1]!.trigger, "hand");
});

test("a paused duty has no next run and the tick leaves it, and a resumed one runs again", async () => {
  const paused = await act({ action: "pause", duty: "d2" });
  assert.deepEqual([paused.body.duties[0]!.duty.status, paused.body.duties[0]!.nextAt], ["paused", null]);
  const lastAt = paused.body.duties[0]!.runs[0]!.at;
  await s.app.boards.tick(lastAt + 3 * 3_600_000);
  assert.equal((await duties())[0]!.running, false);
  assert.equal((await duties())[0]!.runs.length, 2);
  const resumed = await act({ action: "resume", duty: "d2" });
  assert.deepEqual([resumed.body.duties[0]!.duty.status, resumed.body.duties[0]!.nextAt], ["active", lastAt + 60 * 60_000]);
});

test("a schedule action changes when the duty runs and keeps its runs, and a bad schedule or an unknown duty is refused", async () => {
  const before = (await duties())[0]!;
  const schedule = await act({ action: "schedule", duty: "d2", schedule: { kind: "daily", at: "06:30" } });
  assert.deepEqual(schedule.body.duties[0]!.duty.schedule, { kind: "daily", at: "06:30" });
  assert.deepEqual(schedule.body.duties[0]!.runs.map(run => run.at), before.runs.map(run => run.at));
  assert.equal((await act({ action: "schedule", duty: "d2", schedule: { kind: "daily", at: "6:30" } })).status, 400);
  assert.equal((await act({ action: "schedule", duty: "d9", schedule: { kind: "daily", at: "06:30" } })).status, 400);
  assert.equal((await act({ action: "judge", duty: "d2" })).status, 400);
});

test("a remove deletes the duty with its runs and its helper's state, and a second remove changes nothing", async () => {
  const stateDir = `${s.app.boards.dir(agent)}/duties`;
  assert.ok(readdirSync(stateDir).some(name => name.startsWith("d2")));
  const removed = await act({ action: "remove", duty: "d2" });
  assert.equal(removed.body.result, "removed d2");
  assert.deepEqual(removed.body.duties, []);
  assert.ok(!readdirSync(stateDir).some(name => name.startsWith("d2")));
  assert.equal((await act({ action: "remove", duty: "d2" })).body.result, "no duty d2");
});

test("a set after a remove of the highest duty takes a new id, never the removed one's", async () => {
  assert.deepEqual(await duties(), []);
  assert.equal((await set(definition)).body.result, "added d3");
  assert.equal((await act({ action: "remove", duty: "d3" })).body.result, "removed d3");
  assert.equal(s.app.boards.dutyFile(agent).lastId, 3);
});

test("a duty with a field the model does not have, a blank text and an unknown agent are refused", async () => {
  const old = await set({ name: "Probe system", ownerWords: "keep the probe up", goal: "the probe answers", onMiss: "fix it", metrics: [], precheck: { command: ["true"], cwd: "/" } });
  assert.equal(old.status, 400);
  assert.match(old.body.error!, /it has no ownerWords, goal, onMiss, metrics, precheck/);
  const blank = await set({ ...definition, text: " " });
  assert.equal(blank.status, 400);
  assert.match(blank.body.error!, /^text:/);
  assert.equal((await s.send("POST", "/api/agents/ag_nobody/duties", { action: "set", duty: definition })).status, 404);
  assert.deepEqual(await duties(), []);
});
