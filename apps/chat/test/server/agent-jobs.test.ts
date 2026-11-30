/**
 * An agent with 1,000 jobs: its config carries the first screen of its Jobs list, each filter's count and 10 rows, and stays the size it
 * was, and `GET /api/agents/:id/jobs` lists every row under the same tag. The page's view of the list (shared/agent-jobs.ts `jobsView`)
 * draws the same counts, search hits and rows from the first screen as from every row.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/agent-jobs.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentConfig, AgentJobList, AgentSummary } from "../../web/src/lib/api/types.ts";
import { jobFilterCounts, jobsFirst, jobsShown, jobsView, ROWS_SHOWN } from "../../web/src/lib/api/shared/agent-jobs.ts";
import { goalRows } from "../../web/src/lib/api/shared/board-goals.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, type Running } from "./helpers.ts";

const JOBS = 1_000;
let s: Running;
let sizeBefore = 0;
const config = () => s.get<AgentConfig>(`/api/agents/${encodeURIComponent(agents.harness)}/config`);
const list = () => s.get<AgentJobList>(`/api/agents/${encodeURIComponent(agents.harness)}/jobs`);

before(async () => {
  s = await start({ wordMs: 0 });
  sizeBefore = JSON.stringify(await config()).length;
  // 1,000 jobs inside the agent's work thread: every 100th runs, and each 10th of the rest runs under the job before it.
  const host = s.host as FixtureHost;
  const thread = host.threadsById.get(ids.harness)!;
  const now = Date.now();
  let last = 1;
  for (let i = 0; i < JOBS; i++) {
    const node = host.addChild(thread, i % 10 === 9 ? last : 1, `sweep job ${i}`, now - (JOBS - i) * 1_000, i % 100 === 0 ? "running" : "idle");
    last = node.id;
  }
  // pi-host bumps a thread's updatedAt when its tree changes, and the chat server reads the tree again only then.
  thread.row.updatedAt = now + 1;
  await s.app.threads.refresh();
});
after(async () => {
  await s.close();
});

test("the config of an agent with 1,000 jobs carries the list's first screen and no more", async () => {
  const c = await config();
  const { tag, jobs } = await list();
  assert.ok(jobs.length >= JOBS, `the list holds every job, ${jobs.length}`);
  assert.deepEqual(Object.keys(c.swarm.jobs).sort(), ["counts", "shown", "tag"]);
  assert.equal(c.swarm.jobs.tag, tag, "the config names the tag of the rows the list route answers");
  assert.deepEqual(c.swarm.jobs.counts, jobFilterCounts(jobs, ""), "the counts cover every job");
  assert.equal(c.swarm.jobs.counts.active + c.swarm.jobs.counts.finished + c.swarm.jobs.counts.archived, jobs.length);
  assert.equal(c.swarm.jobs.shown.length, ROWS_SHOWN);
  assert.deepEqual(c.swarm.jobs.shown, jobsShown(jobs, "active", "").slice(0, ROWS_SHOWN), "the first screen is the newest rows of the filter the list opens on");
  assert.deepEqual(c.swarm.jobs, jobsFirst({ tag, jobs }));
  const size = JSON.stringify(c).length;
  assert.ok(size - sizeBefore < 3_000, `1,000 more jobs add ${size - sizeBefore} bytes to the config's ${sizeBefore}`);
  assert.equal("goals" in (c.board ?? {}), false, "the board's goals come from the board");
  assert.equal("duties" in c.swarm, false, "the duties come from their own route");
});

test("the list route lists the jobs /api/jobs lists for the agent, newest first, each under the job it runs under", async () => {
  const { jobs } = await list();
  const all = (await s.get<AgentSummary[]>("/api/jobs?archived=1")).filter(job => job.agent?.id === agents.harness);
  assert.deepEqual(jobs.map(job => job.id).sort(), all.map(job => job.id).sort());
  assert.deepEqual(jobs.map(job => job.createdAt), [...jobs.map(job => job.createdAt)].sort((a, b) => (b ?? 0) - (a ?? 0)));
  const byName = new Map(jobs.map(job => [job.name, job]));
  assert.equal(byName.get("sweep job 9")?.under, "sweep job 8");
  assert.equal(byName.get("sweep job 8")?.under, undefined, "a job at the first level names no job above it");
  // The page keeps every list it read, and no view reads a field beside these. `parent` and `depth` were 368 KB of the 1.50 MB the 19
  // agents' lists came to on 11-30 (~/work/p466-mac-memory/p466-fix-kept-answers/audit/agent-jobs.md). If this fails, a row in
  // server/agent-jobs.ts `swarmOf` gained a field: add it here only with the view that reads it.
  const READ = new Set(["id", "name", "kind", "status", "createdAt", "archived", "under"]);
  assert.deepEqual([...new Set(jobs.flatMap(job => Object.keys(job)))].filter(key => !READ.has(key)), []);
  assert.equal(byName.get("sweep job 100")?.status, "working");
});

test("a change to a job changes the tag, and the same list answers the same tag", async () => {
  const first = await list();
  assert.equal((await list()).tag, first.tag);
  const job = first.jobs.find(j => j.name === "sweep job 7")!;
  assert.equal((await s.send("PATCH", `/api/c/${encodeURIComponent(job.id)}`, { archived: true })).status, 200);
  try {
    const next = await list();
    assert.notEqual(next.tag, first.tag);
    const c = await config();
    assert.equal(c.swarm.jobs.tag, next.tag);
    assert.equal(c.swarm.jobs.counts.archived, jobFilterCounts(first.jobs, "").archived + 1);
  } finally {
    await s.send("PATCH", `/api/c/${encodeURIComponent(job.id)}`, { archived: false });
  }
  assert.equal((await list()).tag, first.tag);
});

test("the Jobs list draws the same first screen from the config as from every row, and waits for the rows to search or filter", async () => {
  const { jobs } = await list();
  const first = (await config()).swarm.jobs;
  const fromRows = jobsView(first, jobs, undefined, "");
  const fromFirst = jobsView(first, null, undefined, "");
  assert.equal(fromFirst.filter, "active");
  assert.deepEqual(fromFirst.counts, fromRows.counts);
  assert.ok(fromFirst.rows && fromRows.rows);
  assert.equal(fromFirst.total, fromRows.total, "Show all names every row of the filter");
  assert.deepEqual(fromFirst.rows, fromRows.rows.slice(0, ROWS_SHOWN));

  assert.deepEqual(jobsView(first, null, "finished", ""), { filter: "finished", counts: first.counts, rows: null }, "another filter waits for the rows");
  assert.deepEqual(jobsView(first, null, undefined, "sweep job 12"), { filter: "active", counts: null, rows: null }, "a search waits for the rows");

  const search = jobsView(first, jobs, "finished", "SWEEP job 12");
  assert.ok(search.rows);
  // Job 12 and jobs 120 to 129, none of which runs.
  assert.deepEqual(search.rows.map(job => job.name).sort(), ["sweep job 12", ...Array.from({ length: 10 }, (_, i) => `sweep job 12${i}`)].sort());
  assert.deepEqual(search.counts, { active: 0, finished: 11, archived: 0 });
});

test("the Board tab's goal rows count the steps under each goal as the config counts the board's", async () => {
  const c = await config();
  const { board } = await s.get<{ board: { plan: Parameters<typeof goalRows>[0] } }>(`/api/agents/${encodeURIComponent(agents.harness)}/board`);
  const rows = goalRows(board.plan);
  assert.deepEqual(rows.map(row => row.id), ["p1", "p7"]);
  const tops = rows.filter(row => row.status !== "dropped");
  const open = rows.reduce((sum, row) => sum + row.open, 0) + tops.filter(row => row.status !== "done").length;
  const done = rows.reduce((sum, row) => sum + row.done, 0) + tops.filter(row => row.status === "done").length;
  assert.deepEqual(c.board?.steps, { open, done, total: open + done });
});
