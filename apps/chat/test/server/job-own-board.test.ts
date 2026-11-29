/**
 * A check-in job and a duty job get the board at their own thread in their brief, so a step the job adds there is its own from that write
 * and its agent is not told "Nobody owns these" while the job starts a session for the step. On 11-30 agent factory's 01:05 KST check-in
 * added p439 and p440 at 01:08:05 through the work thread's address, which files a step under nobody, and named a session on each at
 * 01:08:48; the work thread was told at 01:08:13 and started a second job on each. At 01:09:41 a plan_update with job null and a sessionId
 * dropped the sessionId, which the last test holds.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/job-own-board.test.ts
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { after, before, test } from "node:test";
import type { AgentSummary, BoardView, CheckInView } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { AREA_REVIEW_NAME } from "../../server/common-duties.ts";
import type { DutyFile } from "../../server/boards.ts";
import { start, until, type Running } from "./helpers.ts";

let s: Running;
let host: FixtureHost;
let agent: AgentSummary;
/** The first input of each thread, which for a job is its brief. */
const briefs = new Map<string, string>();

before(async () => {
  s = await start({ wordMs: 0 });
  assert.ok(s.host instanceof FixtureHost);
  host = s.host;
  host.beforeSubmit = (thread, input) => { if (!briefs.has(thread)) briefs.set(thread, input.text ?? ""); };
  agent = (await s.send("POST", "/api/agents", { name: "own board agent" })).body;
  await idle();
  const review = s.app.boards.dutyFile(agent.id).duties.find(duty => duty.name === AREA_REVIEW_NAME)!;
  assert.equal((await s.send("POST", `/api/agents/${agent.id}/duties`, { action: "pause", duty: review.id })).status, 200);
  await s.app.boards.apply(agent.id, [{ op: "plan_add", text: "Ship the relay" }], "agent");
});
after(() => s.close());

const idle = () => until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
const notices = (): string[] => host.threadsById.get(agent.thread)!.entries.filter(entry => (entry.data as { via?: string } | undefined)?.via === "owners")
  .map(entry => (entry.model?.[0]?.content as { text?: string }[])[0]?.text ?? "");
const stuck = async () => (await s.get<{ stuck: { id: string }[] }>(`/api/agents/${agent.id}/steps`)).stuck.map(step => step.id);
const post = (path: string, ops: Record<string, unknown>[]) => s.send<BoardView>("POST", path, { actor: "agent", ops });
/** A job thread at work, as pi-host lists one whose turn runs. */
async function working(thread: string): Promise<void> {
  const fake = host.threadsById.get(thread)!;
  fake.nodes[0]!.status = "running";
  fake.row.status = "running";
  fake.row.updatedAt = Date.now() + 5;
  await s.app.threads.refresh();
}

test("a step a check-in job adds through the board address in its brief is the job's, and its agent is told nothing while the job works", async () => {
  const at = (await s.get<CheckInView>(`/api/agents/${agent.id}/check-in`)).nextAt!;
  await s.app.boards.tick(at);
  const file = () => s.app.boards.dutyFile(agent.id) as { checkIn?: { job?: { id: string; name: string; reported?: true } } };
  const job = (await until(async () => file().checkIn?.job, value => value !== undefined))!;
  await until(async () => file().checkIn?.job?.reported, reported => reported === true);
  await idle();
  const brief = briefs.get(job.id)!;
  const address = /httpx\.post\("([^"]+\/board)", json=\{"actor": "agent"/.exec(brief)?.[1];
  assert.ok(address, brief);
  const own = new URL(address).pathname;
  assert.equal(own, `/api/threads/${job.id}/board`, "the brief names the board at the job's own thread");
  assert.ok(brief.includes(`A job you start gets ${new URL(address).origin}/api/threads/${agent.thread}/board in its brief instead.`));
  await working(job.id);
  const first = (await post(own, [{ op: "plan_update", id: "p1", status: "done" }])).body.board!;
  assert.equal(first.plan.find(item => item.id === "p1")!.status, "done", "the job's address reads and writes its agent's board");
  const added = await post(own, [{ op: "plan_add", text: "Find why a release made his calls wait", status: "doing", duty: "d2/slowest_api_p90_ms" }]);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const step = added.body.board!.plan.at(-1)!;
  assert.deepEqual([step.job, step.sessionId], [job.name, job.id]);
  // The job now writes a brief and starts a session for the step, 43 s on 11-30; the clock's pass in between finds an owner at work.
  const before = notices().length;
  await s.app.boards.owners.tick(Date.now());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(notices().slice(before), []);
  assert.deepEqual(await stuck(), []);
  const session = host.addThread({ name: "release hand-over wait", createdAt: Date.now() }).row;
  const linked = (await post(own, [{ op: "plan_update", id: step.id, job: session.name, sessionId: session.id }])).body.board!.plan.at(-1)!;
  assert.deepEqual([linked.job, linked.sessionId], [session.name, session.id]);
  // The same add through the work thread's address is nobody's, and that pass of the clock tells the agent.
  const loose = (await post(`/api/threads/${agent.thread}/board`, [{ op: "plan_add", text: "A step nobody took", status: "doing" }])).body.board!.plan.at(-1)!;
  assert.deepEqual([loose.job, loose.sessionId], [undefined, undefined]);
  await s.app.boards.owners.tick(Date.now());
  await until(async () => notices().length, count => count === before + 1);
  assert.match(notices().at(-1)!, new RegExp(`Nobody owns these.*${loose.id} "A step nobody took" is doing \\(no owner\\)`));
  await idle();
  await post(own, [{ op: "plan_update", id: loose.id, status: "done" }]);
});

test("a duty job's brief names the board at its own thread", async () => {
  const script = `require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: { up: 50 }, flagged: [] }))`;
  const at = Date.now();
  const kept = s.app.boards.dutyFile(agent.id);
  await s.app.boards.saveDuties(agent.id, { ...kept, duties: [...kept.duties, { id: "d77", name: "Relay stays up", ownerWords: "keep it up", goal: "it stays up",
    metrics: [{ key: "up", label: "Up", op: ">=", target: 99, headline: true }], schedule: { kind: "daily", at: "07:04" },
    precheck: { command: ["node", "-e", script], cwd: tmpdir(), timeoutMs: 30_000 }, onMiss: "fix it", status: "active", createdAt: at, updatedAt: at, lastRunAt: at, runCount: 0 }] } as unknown as DutyFile);
  assert.equal((await s.send("POST", `/api/agents/${agent.id}/duties`, { duty: "d77", action: "run" })).status, 200);
  const job = (await until(async () => s.app.boards.duties(agent.id).find(row => row.duty.id === "d77")?.runs.find(run => run.job)?.job, value => value !== undefined))!;
  const brief = (await until(async () => briefs.get(job.id), text => text !== undefined))!;
  const [, read, write] = /The chat's board is GET (\S+) \(JSON with the plan and the owner's todos\)\. Change it with POST (\S+) and the body/.exec(brief) ?? [];
  assert.ok(read && write, brief);
  assert.deepEqual([new URL(read).pathname, new URL(write).pathname], [`/api/threads/${job.id}/board`, `/api/threads/${job.id}/board`]);
  await working(job.id);
  const step = (await post(new URL(write).pathname, [{ op: "plan_add", text: "Bring the relay back up", status: "doing", duty: "d77/up" }])).body.board!.plan.at(-1)!;
  assert.deepEqual([step.job, step.sessionId], [job.name, job.id]);
  assert.deepEqual(await stuck(), []);
});

test("a plan_update with job null and a sessionId clears the job's name and keeps the thread", async () => {
  const path = `/api/agents/${agent.id}/board`;
  const step = (await post(path, [{ op: "plan_add", text: "Tell a duty's job when a number turns red again", status: "doing", job: "job told when a number turns red again" }])).body.board!.plan.at(-1)!;
  const session = host.addThread({ name: "duty job hears a number turn red again", createdAt: Date.now() }).row;
  const answer = await post(path, [{ op: "plan_update", id: step.id, job: null, sessionId: session.id }]);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const linked = answer.body.board!.plan.at(-1)!;
  assert.deepEqual([linked.job, linked.sessionId], [undefined, session.id]);
  assert.match((answer.body as unknown as { summaries: string[] }).summaries[0]!, new RegExp(`linked thread \\(thread:${session.id}\\)`));
  const cleared = (await post(path, [{ op: "plan_update", id: step.id, job: null }])).body.board!.plan.at(-1)!;
  assert.deepEqual([cleared.job, cleared.sessionId], [undefined, undefined], "job null alone still clears both");
});
