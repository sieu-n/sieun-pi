/**
 * The Area review of an agent whose work thread runs another model than the job default counts its jobs that started on Fable in the last 24 h (scripts/duties/job-models.ts, p483). Until 12-01 a job
 * that named no model took its thread's model, and 221 of agent factory's 225 sessions on 11-30 were Fable jobs. These tests read a stub
 * store, so they send no query to ClickHouse.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/job-models.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runAreaReview } from "../../scripts/duties/area-review.ts";
import { agentThreadModel, FABLE_JOBS_LABEL, fableJobsReview, jobDefaultModel, jobStartsSql, parseJobStarts, readJobStarts, type JobStart } from "../../scripts/duties/job-models.ts";

const NOW = Date.parse("2026-12-02T04:00:00Z");
const job = (session: string, model: string): JobStart => ({ thread: "72ba1ed2", name: "agent factory", session, model, at: NOW - 3_600_000 });

test("a Fable job turns the light red and names the job; Opus jobs alone read green", () => {
  const red = fableJobsReview("ag_af", { jobs: [job("433763", "claude-fable-5-2"), job("450300", "claude-opus-5-5")] });
  assert.deepEqual(red.metrics, { jobs_on_fable_24h: 1, jobs_started_24h: 2 });
  assert.deepEqual(red.lights, [{ label: FABLE_JOBS_LABEL, value: 1, target: "at most 0", color: "red" }]);
  assert.equal(red.flagged.length, 1);
  assert.match(red.flagged[0]!.excerpt, /^1 of 2 jobs .*72ba1ed2:433763 \(claude-fable-5-2, /);

  const green = fableJobsReview("ag_af", { jobs: [job("450300", "claude-opus-5-5")] });
  assert.deepEqual(green.lights, [{ label: FABLE_JOBS_LABEL, value: 0, target: "at most 0", color: "green" }]);
  assert.deepEqual(green.flagged, []);
});

test("a store that does not answer reads not measured, never 0, and so does a day with no jobs", async () => {
  const down = await readJobStarts("agent factory", NOW, { query: async () => { throw new Error("grafana 502: bad gateway"); } });
  const review = fableJobsReview("ag_af", down);
  assert.deepEqual(review.metrics, {});
  assert.deepEqual(review.lights, [{ label: FABLE_JOBS_LABEL, value: "not measured", target: "at most 0", color: "amber" }]);
  assert.match(review.flagged[0]!.excerpt, /not measured: the model call store did not answer: grafana 502/);
  assert.deepEqual(fableJobsReview("ag_af", await readJobStarts("agent factory", NOW, "no config")).metrics, {});
  assert.equal(fableJobsReview("ag_af", { jobs: [] }).lights[0]!.color, "amber");
  assert.ok("notMeasured" in parseJobStarts({ thread: [] }));
});

test("the query counts a job on its first call in the window and leaves out the work and comm threads' own conversations", async () => {
  const sql = jobStartsSql("o'brien", NOW);
  assert.match(sql, /agent = 'o\\'brien'/);
  assert.match(sql, /argMin\(model, call_at\) AS model/);
  // A test agent's own work and comm threads are no job of its maker's (p570): the match reads the test agent's own name.
  assert.match(sql, /NOT \(session = '1' AND \(thread_name = if\(test_agent != '', test_agent, agent\) OR startsWith\(thread_name, concat\(if\(test_agent != '', test_agent, agent\), ' · '\)\)\)\)/);
  assert.match(sql, new RegExp(`HAVING min\\(call_at\\) >= fromUnixTimestamp64Milli\\(toInt64\\(${NOW - 86_400_000}\\)`));
  assert.match(sql, new RegExp(`call_at >= fromUnixTimestamp64Milli\\(toInt64\\(${NOW - 7 * 86_400_000}\\)`));
  const asked: string[] = [];
  const starts = await readJobStarts("agent factory", NOW, { query: async sql => {
    asked.push(sql);
    return { thread: ["t1"], name: ["Area review duty"], session: ["1"], model: ["claude-fable-5-2"], at: [NOW - 60_000] };
  } });
  assert.deepEqual(starts, { jobs: [{ thread: "t1", name: "Area review duty", session: "1", model: "claude-fable-5-2", at: NOW - 60_000 }] });
  assert.equal(asked.length, 1);
});

test("the Area review shows the Fable jobs light after its headline for an agent on Fable, and none for an agent on the job default", async () => {
  const dir = mkdtempSync(join(tmpdir(), "job-models-"));
  const db = new DatabaseSync(join(dir, "chat.sqlite"));
  db.exec("CREATE TABLE agents_agents (id TEXT PRIMARY KEY, body TEXT); CREATE TABLE posts (room TEXT, ord INTEGER, body TEXT)");
  db.prepare("INSERT INTO agents_agents VALUES (?, ?)").run("ag_probe", JSON.stringify({ id: "ag_probe", slug: "probe", name: "probe", room: "dm_probe" }));
  db.close();
  const names: string[] = [];
  const read = (model: string | undefined) => runAreaReview({
    agent: "ag_probe", db: join(dir, "chat.sqlite"), agentsDir: join(dir, "agents"), ledger: join(dir, "none.json"), now: NOW, ownChecks: {},
    agentModel: async () => model,
    jobStarts: async name => { names.push(name); return { jobs: [job("1", "claude-fable-5-2"), job("2", "claude-opus-5-5")] }; },
  });
  const fable = await read("claude-fable-5-2");
  assert.deepEqual(names, ["probe"]);
  assert.equal(fable.lights.length, 2);
  assert.deepEqual(fable.lights[1], { label: FABLE_JOBS_LABEL, value: 1, target: "at most 0", color: "red" });
  assert.equal(fable.metrics.jobs_on_fable_24h, 1);
  assert.ok(fable.flagged.some(flag => flag.kind === "jobs_on_fable"));

  const opus = await read(jobDefaultModel());
  assert.deepEqual(names, ["probe"], "an agent on the job default sends no query");
  assert.equal(opus.lights.length, 1);
  assert.ok(!("jobs_on_fable_24h" in opus.metrics));
  assert.equal((await read(undefined)).lights.length, 2, "an agent whose model the server does not give keeps the light");
});

test("the job default is Prime's settings.json defaultModel, else Opus 5.5, and the thread model comes from GET /api/agents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "job-default-"));
  assert.equal(jobDefaultModel(dir), "claude-opus-5-5");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultModel: "claude-opus-6" }));
  assert.equal(jobDefaultModel(dir), "claude-opus-6");
  const agents = [{ id: "ag_af", model: { provider: "anthropic", id: "claude-fable-5-2", label: "Fable 5.2" } }, { id: "ag_vent", model: { id: "claude-opus-5-5" } }];
  const get = (async () => new Response(JSON.stringify(agents))) as unknown as typeof fetch;
  assert.equal(await agentThreadModel("http://chat", "ag_af", get), "claude-fable-5-2");
  assert.equal(await agentThreadModel("http://chat", "ag_none", get), undefined);
  assert.equal(await agentThreadModel("http://chat", "ag_af", (async () => { throw new Error("down"); }) as unknown as typeof fetch), undefined);
});
