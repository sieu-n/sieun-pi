/**
 * Each agent's `jobCount` comes from a count kept per thread, which a thread list read counts again only for the threads whose summaries it
 * dropped (server/threads.ts `jobCounts`). Until 12-05 each read that changed any thread counted every job of every listed thread again,
 * about 15,000 summaries on live :5184. The count stays what `jobList({ agent })` holds without archived jobs after every kind of change.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/job-count-tally.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
  await s.app.threads.refresh();
});
after(async () => {
  await s.close();
});

/** Every agent's `jobCount`, test agents and archived ones too, beside the unarchived jobs `jobList({ agent })` holds for it. */
function counts(): { agent: string; count: number | undefined; listed: number }[] {
  const threads = s.app.threads;
  return threads.agentRecords!.list().map(record => ({
    agent: record.id,
    count: threads.agent(record.id)?.jobCount,
    listed: threads.jobList({ agent: record.id }).filter(job => !job.archived).length,
  }));
}

function agree(step: string): void {
  for (const row of counts()) assert.equal(row.count, row.listed, `${step}: ${row.agent}'s jobCount is the jobs jobList lists for it`);
}

const countOf = (agent: string) => s.app.threads.agent(agent)!.jobCount!;

/** Bumps the thread's updatedAt, as pi-host does when its tree changes, and reads the list. */
async function touched(thread: string): Promise<void> {
  const row = (s.host as FixtureHost).threadsById.get(thread)!.row;
  row.updatedAt = Math.max(Date.now(), row.updatedAt + 1);
  await s.app.threads.refresh();
}

test("a list read that changes one thread counts only the summaries of the threads it dropped", async () => {
  const threads = s.app.threads as unknown as Record<string, (...args: unknown[]) => unknown>;
  const counted = new Set<string>();
  const dropped = new Set<string>();
  let inCount = false;
  const realCount = threads.jobCounts!;
  const realAgents = threads.agentsOf!;
  const realDrop = threads.drop!;
  threads.jobCounts = function (this: unknown, ...args: unknown[]) {
    inCount = true;
    try { return realCount.apply(this, args); } finally { inCount = false; }
  };
  threads.agentsOf = function (this: unknown, ...args: unknown[]) {
    if (inCount) counted.add((args[0] as { id: string }).id);
    return realAgents.apply(this, args);
  };
  threads.drop = function (this: unknown, ...args: unknown[]) {
    dropped.add(args[0] as string);
    return realDrop.apply(this, args);
  };
  try {
    const was = countOf(agents.harness);
    const host = s.host as FixtureHost;
    host.addChild(host.threadsById.get(ids.cutover)!, 1, "tally probe", Date.now());
    counted.clear();
    dropped.clear();
    await touched(ids.cutover);
    const listed = s.app.threads.threadsList().length;
    assert.ok(listed > 10, `the fixture lists ${listed} threads`);
    assert.ok(counted.has(ids.cutover), "the changed thread is counted again");
    const extra = [...counted].filter(id => !dropped.has(id));
    assert.deepEqual(extra, [], `the read counted ${counted.size} of ${listed} threads, ${extra.length} of them with no change`);
    assert.equal(countOf(agents.harness), was + 1, "the new job moves its agent's count");
  } finally {
    threads.jobCounts = realCount;
    threads.agentsOf = realAgents;
    threads.drop = realDrop;
  }
  agree("after the read");
});

test("each agent's jobCount equals its jobList after a job is made, gone, archived, restored or moved, a thread archived or turned comm, and a test agent's job", async () => {
  const host = s.host as FixtureHost;
  agree("at the start");
  const harness = countOf(agents.harness);

  const cutover = host.threadsById.get(ids.cutover)!;
  const made = host.addChild(cutover, 1, "made job", Date.now());
  await touched(ids.cutover);
  assert.equal(countOf(agents.harness), harness + 1);
  agree("a job made");

  const jobId = `${ids.cutover}:${made.id}`;
  assert.equal((await s.send("PATCH", `/api/c/${encodeURIComponent(jobId)}`, { archived: true })).status, 200);
  assert.equal(countOf(agents.harness), harness);
  agree("a job archived");
  assert.equal((await s.send("PATCH", `/api/c/${encodeURIComponent(jobId)}`, { archived: false })).status, 200);
  assert.equal(countOf(agents.harness), harness + 1);
  agree("a job restored");

  cutover.nodes = cutover.nodes.filter(node => node.id !== made.id);
  cutover.row.children = cutover.nodes.length - 1;
  await touched(ids.cutover);
  assert.equal(countOf(agents.harness), harness);
  agree("a job gone");

  const inCutover = s.app.threads.jobList({ agent: agents.harness }).filter(job => job.thread === ids.cutover && !job.archived).length;
  assert.ok(inCutover > 0, "the root job thread holds jobs of the agent");
  assert.equal((await s.send("PATCH", `/api/c/${encodeURIComponent(ids.cutover)}`, { archived: true })).status, 200);
  await s.app.threads.refresh();
  assert.equal(countOf(agents.harness), harness - inCutover);
  agree("a thread archived");
  assert.equal((await s.send("PATCH", `/api/c/${encodeURIComponent(ids.cutover)}`, { archived: false })).status, 200);
  await s.app.threads.refresh();
  assert.equal(countOf(agents.harness), harness);
  agree("a thread restored");

  const records = s.app.threads.agentRecords!;
  const crawler = countOf(agents.crawler);
  records.fileJob(ids.cutover, records.record(agents.crawler)!);
  await s.app.threads.refresh();
  assert.equal(countOf(agents.crawler), crawler + inCutover, "the moved jobs count for their new agent");
  assert.equal(countOf(agents.harness), harness - inCutover, "and leave the old one");
  agree("a root job moved to another agent");
  records.fileJob(ids.cutover, records.record(agents.harness)!);
  await s.app.threads.refresh();
  agree("the root job moved back");
  assert.equal(countOf(agents.harness), harness);

  // A save that names only the agent turns the root job thread into one of its comm threads, which no job list counts.
  const vent = records.record(agents.vent)!;
  const comm = vent.comm;
  vent.comm = { ...comm, [ids.generalChannel]: ids.cutover };
  records.store.saveAgents([agents.vent]);
  assert.equal(countOf(agents.harness), harness - inCutover);
  agree("a thread turned comm");
  vent.comm = comm;
  records.store.saveAgents([agents.vent]);
  assert.equal(countOf(agents.harness), harness);
  agree("the thread back from comm");

  const probe = (await s.send<AgentSummary>("POST", "/api/agents", { name: "tally probe agent", test: true })).body;
  const job = await s.send<AgentSummary>("POST", "/api/agents", { kind: "job", parent: probe.id, name: "test agent job" });
  assert.equal(job.status, 200, JSON.stringify(job.body));
  await s.app.threads.refresh();
  assert.equal(countOf(probe.id), 1, "a test agent counts its own job");
  agree("a test agent's job");
});
