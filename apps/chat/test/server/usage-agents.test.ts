/**
 * POST /api/usage/agents names the agent of each thread it is given: the work thread, a comm thread and a root job thread filed under the
 * agent, and no key for a thread no agent holds. sieun-pi's usage collector writes that name on every model call row on every box, so the
 * Mac, which runs no chat server, names its rows through its agent relay's chat proxy (components/usage-collector clients/pi_host.py).
 * A test agent's threads name the agent whose thread made it, from the tag of the process that sent its create (server/caller-thread.ts),
 * and the test agent itself under `tests`: from 12-01 to 12-04 the calls of 193 test agents, $720 at list price, read as agents of their own.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/usage-agents.test.ts
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;

before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

const call = async <T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
  const response = await fetch(s.base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as T };
};

test("each thread of an agent reads as the agent's name, and a thread no agent holds has no key", async () => {
  const agent = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage name probe" })).body;
  const job = (await call<AgentSummary>("POST", "/api/agents", { name: "usage probe job", kind: "job", parent: agent.id })).body;
  const record = s.app.agents.record(agent.id)!;
  const comm = await s.app.agents.ensureComm(record);
  assert.notEqual(comm, agent.thread);
  const loose = "00000000-0000-4000-8000-000000000000";
  const answer = await call<{ agents: Record<string, string> }>("POST", "/api/usage/agents", { threads: [agent.thread, job.thread, comm, loose] });
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.agents, { [agent.thread]: "Usage name probe", [job.thread]: "Usage name probe", [comm]: "Usage name probe" });

  await call("PATCH", `/api/c/${agent.room}`, { name: "Usage name probe renamed" });
  assert.equal((await call<{ agents: Record<string, string> }>("POST", "/api/usage/agents", { threads: [job.thread] })).body.agents[job.thread], "Usage name probe renamed",
    "a rename shows on the next read");

  for (const bad of [undefined, { threads: "x" }, { threads: [1] }]) assert.equal((await call("POST", "/api/usage/agents", bad)).status, 400, JSON.stringify(bad));
});

/** POST /api/agents from a child process whose environment holds only `tags`, as a blind run's driver started by a job's kernel sends it. */
const createFrom = async (tags: Record<string, string>, body: unknown): Promise<AgentSummary> => {
  const script = `const r = await fetch(process.argv[1] + "/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: process.argv[2] });
if (!r.ok) throw new Error(String(r.status) + " " + await r.text());
process.stdout.write(await r.text());`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, s.base, JSON.stringify(body)], { env: { PATH: process.env.PATH ?? "", ...tags } });
  return JSON.parse(stdout) as AgentSummary;
};

test("a test agent's threads name the agent whose job made it, and the test agent under tests", { skip: process.platform !== "linux" && "the caller's tag is read from /proc" }, async () => {
  const maker = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage maker probe" })).body;
  const job = (await call<AgentSummary>("POST", "/api/agents", { name: "usage maker job", kind: "job", parent: maker.id })).body;
  const made = await createFrom({ LC_PRIME_JOB: `${job.thread}:3/7`, LC_PRIME_SESSION: `${job.thread}@box` }, { name: "Birch Probe 101", test: true });
  assert.deepEqual(s.app.agents.record(made.id)?.madeBy, { thread: job.thread, agent: maker.id }, "the create keeps the job's thread and its agent");
  // A test agent that a test agent's kernel made counts as the first real agent up the line.
  const nested = await createFrom({ PI_HOST_THREAD: made.thread }, { name: "Birch Probe 102", test: true });
  const answer = (await call<{ agents: Record<string, string>; tests: Record<string, string> }>("POST", "/api/usage/agents", { threads: [made.thread, nested.thread, maker.thread] })).body;
  assert.deepEqual(answer.agents, { [made.thread]: "Usage maker probe", [nested.thread]: "Usage maker probe", [maker.thread]: "Usage maker probe" });
  assert.deepEqual(answer.tests, { [made.thread]: "Birch Probe 101", [nested.thread]: "Birch Probe 102" });
});

test("a driver whose own environment holds no tag, started by a tagged shell as a job's bash starts it, names the shell's thread", { skip: process.platform !== "linux" && "the caller's tag is read from /proc" }, async () => {
  const maker = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage shell maker probe" })).body;
  const script = `const r = await fetch(process.argv[1] + "/api/agents", { method: "POST", headers: { "content-type": "application/json" }, body: process.argv[2] });
process.stdout.write(await r.text());`;
  // env -i gives the driver an empty environment, and the `; true` keeps the tagged shell alive as its parent while it sends.
  const { stdout } = await promisify(execFile)("sh", ["-c", 'env -i "$0" --input-type=module -e "$1" "$2" "$3"; true', process.execPath, script, s.base, JSON.stringify({ name: "Birch Probe 104", test: true })],
    { env: { PATH: process.env.PATH ?? "", LC_PRIME_JOB: `${maker.thread}:5` } });
  const made = JSON.parse(stdout) as AgentSummary;
  assert.deepEqual(s.app.agents.record(made.id)?.madeBy, { thread: maker.thread, agent: maker.id }, "the read walks up to the parent that holds the tag");
});

test("a test agent a duty helper made names the agent whose duty it is, and a thread tag wins over DUTY_AGENT", { skip: process.platform !== "linux" && "the caller's tag is read from /proc" }, async () => {
  // d11's helper (fence-places.ts) runs in its own unit with DUTY_AGENT and no thread tag: on 12-05 its probe agent read as one of no maker.
  const maker = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage duty maker probe" })).body;
  const other = (await call<AgentSummary>("POST", "/api/agents", { name: "Usage duty other probe" })).body;
  const made = await createFrom({ DUTY_AGENT: maker.id }, { name: "Birch Probe 105", test: true });
  assert.deepEqual(s.app.agents.record(made.id)?.madeBy, { thread: maker.thread, agent: maker.id }, "the duty's agent and its work thread");
  const tagged = await createFrom({ DUTY_AGENT: maker.id, PI_HOST_THREAD: other.thread }, { name: "Birch Probe 106", test: true });
  assert.deepEqual(s.app.agents.record(tagged.id)?.madeBy, { thread: other.thread, agent: other.id }, "the thread tag is read first");
});

test("a test agent made by a process with no pi-host tag has no maker, never a guess", async () => {
  const made = await createFrom({}, { name: "Birch Probe 103", test: true });
  // The read walks up to this test's own process, which holds a tag only when a job's kernel runs the suite, and then names a thread no agent
  // of this server holds: either way the record names no maker agent.
  assert.equal(s.app.agents.record(made.id)?.madeBy?.agent, undefined);
  const answer = (await call<{ agents: Record<string, string>; tests: Record<string, string> }>("POST", "/api/usage/agents", { threads: [made.thread] })).body;
  assert.deepEqual(answer, { agents: {}, tests: { [made.thread]: "Birch Probe 103" } });
});
