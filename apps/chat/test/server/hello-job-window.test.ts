/**
 * A hello lists every run that is not idle and each idle job changed in the last 72 h (server/hello-lists.ts `helloJobs`). On 12-04 the
 * live list held 10,225 jobs in 6.4 MB of JSON, and 5,158 of them had not changed in 3 days. Nothing the owner sees may change with it:
 * each agent carries its job count (`jobCount`), which an `agent` event keeps current as a job comes or goes; a page reads an older job by
 * id, by name or an agent's job names; and a job that changes comes back to the page's list as a `job` event.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-job-window.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { helloJobs, JOB_HELLO_WINDOW_MS } from "../../server/hello-lists.ts";
import { untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start({ wordMs: 0 });
});
after(async () => {
  await s.close();
});

/** The jobs of a socket's first hello, once its `list_part` messages came. */
async function helloJobsOf(socket: LiveClient): Promise<AgentSummary[]> {
  const hello = await socket.waitFor((event): event is Extract<LiveEvent, { type: "hello" }> => event.type === "hello");
  const parts = socket.events.filter(event => event.type === "list_part");
  if (hello.parts) await until(async () => socket.events.filter(event => event.type === "list_part").length, n => n >= hello.parts!);
  return untimed("jobs", [...hello.jobs, ...parts.flatMap(part => (part as Extract<LiveEvent, { type: "list_part" }>).jobs)], hello.times);
}

const jobsOfAgent = (agent: string) => s.get<AgentSummary[]>(`/api/jobs?agent=${encodeURIComponent(agent)}`);

test("the window keeps every run and each idle job changed in the last 72 h", () => {
  const now = 1_800_000_000_000;
  const row = (id: string, status: AgentSummary["status"], age: number) => ({ id, status, updatedAt: now - age } as AgentSummary);
  const kept = helloJobs([row("new", "idle", 1000), row("old", "idle", JOB_HELLO_WINDOW_MS + 1), row("old run", "working", 9 * JOB_HELLO_WINDOW_MS), row("old wait", "sleeping", 9 * JOB_HELLO_WINDOW_MS)], JOB_HELLO_WINDOW_MS, now);
  assert.deepEqual(kept.map(job => job.id), ["new", "old run", "old wait"]);
  assert.equal(JOB_HELLO_WINDOW_MS, 72 * 3_600_000);
});

test("a hello leaves idle jobs past the window out, and the page reads them by id, by name and by agent; each agent counts all its jobs", async () => {
  s.app.helloJobWindowMs = 1;
  try {
    const all = await s.get<AgentSummary[]>("/api/jobs");
    const idle = all.find(job => job.status === "idle");
    assert.ok(idle, "the fixture has an idle job");
    assert.ok(all.some(job => job.status !== "idle"), "the fixture has a job that runs");
    const socket = await s.live();
    const listed = await helloJobsOf(socket);
    socket.close();
    assert.deepEqual(listed.map(job => job.id).sort(), all.filter(job => job.status !== "idle").map(job => job.id).sort(), "the hello lists the runs alone");

    assert.deepEqual(await s.get(`/api/jobs?id=${encodeURIComponent(idle.id)}`), [idle]);
    assert.deepEqual(await s.get("/api/jobs?id=no-such-job"), []);
    assert.ok((await s.get<AgentSummary[]>(`/api/jobs?name=${encodeURIComponent(idle.name)}`)).some(job => job.id === idle.id));
    const names = await s.get<{ names: string[] }>(`/api/agents/${encodeURIComponent(idle.agent!.id)}/job-names`);
    assert.ok(names.names.includes(idle.name), "the agent's job names hold the idle job's");
    assert.equal((await s.send("GET", "/api/agents/ag_no-such-agent/job-names")).status, 404);

    for (const agent of await s.get<AgentSummary[]>("/api/agents")) {
      assert.equal(agent.jobCount, (await jobsOfAgent(agent.id)).filter(job => !job.archived).length, `${agent.name}'s jobCount`);
    }
  } finally {
    s.app.helloJobWindowMs = JOB_HELLO_WINDOW_MS;
  }
});

test("an older job that changes comes back as a job event and stays in the next hello; a job added or archived moves its agent's jobCount", async () => {
  const vent = (await s.get<AgentSummary[]>("/api/agents")).find(agent => agent.name === "Vent")!;
  // A root job filed under Vent, idle: with a window of 1 ms it is older than the window, as a job untouched for 3 days is on live.
  const made = await s.send<AgentSummary>("POST", "/api/agents", { kind: "job", parent: vent.id, name: "older job" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const job = made.body;
  s.app.helloJobWindowMs = 1;
  try {
    const counted = (await s.get<AgentSummary[]>("/api/agents")).find(agent => agent.id === vent.id)!.jobCount!;
    const socket = await s.live("?times=ids");
    assert.ok(!(await helloJobsOf(socket)).some(row => row.id === job.id), "the hello leaves the older job out");

    // The job runs and asks for a job of its own: the job comes back whole with its new time, and a new job comes under it.
    const sent = await s.send("POST", `/api/c/${encodeURIComponent(job.id)}/send`, { text: "spawn a check of the relay", requestId: crypto.randomUUID() });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const back = await socket.waitFor((event): event is Extract<LiveEvent, { type: "job" }> => event.type === "job" && event.job.id === job.id);
    assert.ok(back.job.updatedAt > job.updatedAt, "the job's row comes with its new time");
    await socket.waitFor(event => event.type === "agent" && event.agent.id === vent.id && event.agent.jobCount === counted + 1);
    await until(async () => (await s.get<AgentSummary[]>(`/api/jobs?id=${encodeURIComponent(job.id)}`))[0]?.status, status => status === "idle");
    s.app.helloJobWindowMs = 600_000;
    const again = await s.live();
    const listed = await helloJobsOf(again);
    again.close();
    assert.ok(listed.some(row => row.id === job.id), "the next hello lists the job that changed");

    const child = (await jobsOfAgent(vent.id)).find(row => row.parent?.id === job.id);
    assert.ok(child, "the spawned job is listed");
    const count = (from: number, jobCount: number) =>
      until(async () => socket.events.slice(from).some(event => event.type === "agent" && event.agent.id === vent.id && event.agent.jobCount === jobCount), seen => seen);
    let from = socket.events.length;
    const off = await s.send("PATCH", `/api/c/${encodeURIComponent(child.id)}`, { archived: true });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    await count(from, counted);
    from = socket.events.length;
    const on = await s.send("PATCH", `/api/c/${encodeURIComponent(child.id)}`, { archived: false });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    await count(from, counted + 1);
    socket.close();
  } finally {
    s.app.helloJobWindowMs = JOB_HELLO_WINDOW_MS;
  }
});
