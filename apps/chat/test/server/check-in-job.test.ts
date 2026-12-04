/**
 * A due check-in starts its own check-in job, as Prime's chat does (server/check-in-job.ts):
 * 1. The job's name is Prime's `dutyJobName`, and its brief opens with Prime's lines and the owner's CHECK_IN_WORDS.
 * 2. The precheck lists goals and stuck steps, and nothing due starts no job.
 * 3. A due tick files one job under the agent, submits nothing to the work thread, and posts the job's report there as `[check-in]`.
 * 4. A paused check-in, a board with no open step and a last check-in job still at work start no job.
 * 5. Every run, started, skipped behind its last job or idle, is recorded with its goal_gaps and stuck_steps, and the check-in view lists it.
 * 6. GET /steps counts the open steps by the same rule.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/check-in-job.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary, ChatBoard, CheckInView, PlanItem } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { AREA_REVIEW_NAME } from "../../server/common-duties.ts";
import {
  CHECK_IN_REPORT, CHECK_IN_WORDS, checkInIdle, checkInJobBrief, checkInJobName, checkInLights, checkInPrecheck, checkInPrompt, datedName, IDLE_CHECK_IN_MS,
} from "../../server/check-in-job.ts";
import { start, until, type Running } from "./helpers.ts";

const AT = Date.parse("2026-11-21T22:00:00Z");
const item = (id: string, text: string, extra: Partial<PlanItem> = {}): PlanItem => ({ id, text, status: "todo", children: [], ...extra });
const boardOf = (plan: PlanItem[]): ChatBoard => ({ v: 2, rev: 1, plan, todos: [], updatedAt: new Date(AT).toISOString() });

test("the job name is Prime's dutyJobName in KST, cut to 32 characters, with the date on a clash", () => {
  assert.equal(checkInJobName("Prospect feature bro", AT), "check-in Prospect feature bro 07:00");
  assert.equal(checkInJobName("**A very long agent name that runs past the cut**", AT), "check-in A very long agent name that runs 07:00");
  assert.equal(datedName("check-in Prospect feature bro 07:00", AT), "check-in Prospect feature bro 11-22 07:00");
});

test("the brief opens with Prime's lines and the owner's words, and names the board, the steer call and the report", () => {
  const brief = checkInJobBrief({
    agent: "vent", workThread: "W1", job: "check-in vent 07:00", at: AT, prompt: "## Goals\nThe agent has no open goal.", detail: "/d/checkin.md",
    boardApi: "http://h/api/threads/W1/board", steerApi: "http://h/api/threads/W1/job-steer", itemsApi: "http://h/api/c/W1/items",
  });
  assert.ok(brief.startsWith('# check-in vent 07:00: the check-in of the agent "vent"\n\nYou are the check-in job "check-in vent 07:00" of the agent "vent", started 2026-11-22 07:00 KST.'));
  assert.ok(brief.includes(`The owner's words for the check-in (verbatim):\n\n> ${CHECK_IN_WORDS}`));
  assert.ok(brief.includes("The plan holds only tasks that finish, and this run pushes each open step toward done"));
  assert.ok(brief.includes("The full precheck, with every step and finding, is in /d/checkin.md."));
  assert.ok(brief.includes('httpx.post("http://h/api/threads/W1/board", json={"actor": "agent", "ops": ops}'));
  assert.ok(brief.includes('httpx.post("http://h/api/threads/W1/job-steer", json={"job": job_name, "text": text, "from": "check-in vent 07:00"}'));
  assert.ok(brief.includes(CHECK_IN_REPORT));
  assert.ok(brief.includes("`[check-in]` note"));
  assert.ok(brief.includes("When nothing needs the agent, send nothing."));
  // pi-host's rootJobGuideline says this once for every duty and check-in job (d10 12-04).
  assert.ok(!brief.includes("final answer stays in this job"));
});

test("the precheck asks for a target, a push step and each stuck step, and an owned goal or a held step is not due", () => {
  const plan = [
    item("p1", "Crawl at 10k a minute", { target: { metric: "profiles a minute", target: 10_000, unit: "", current: 4_000 }, children: [item("p2", "Find the blocker")] }),
    item("p3", "Cut the bill", { target: { metric: "cost", target: 100, unit: "USD", current: 300, direction: "down" }, children: [item("p4", "Trim reads", { job: "trimmer" })] }),
    item("p5", "Write the docs"),
    item("p6", "Merge PR #12", { status: "doing" }),
    item("p7", "Census reads under 5 s", { target: { metric: "seconds", target: 5, unit: "s", current: 9, direction: "down" }, children: [item("p8", "Rerun once the proxy is back", { status: "blocked" })] }),
  ];
  const board = { ...boardOf(plan), todos: [{ id: "t1", text: "ok to merge?", done: false, from: "agent" as const, at: new Date(AT).toISOString(), step: "p6" }] };
  // d9's rule (`appsStuckSteps`) finds p2 and p5 unmoved; p8 sleeps on a wake of the work thread, which no job field names.
  const precheck = checkInPrecheck(board, [], new Set(["trimmer"]), new Set(["p2", "p5"]));
  assert.deepEqual(precheck.goals.map(view => [view.goal.id, view.met, view.owner ?? null, view.gap]),
    [["p1", false, null, true], ["p3", false, "trimmer", false], ["p5", null, null, false], ["p6", null, null, false], ["p7", false, null, false]]);
  assert.deepEqual(precheck.stuck.map(step => step.id), ["p2", "p5"]);
  const prompt = checkInPrompt(precheck);
  assert.ok(prompt.includes('- "Crawl at 10k a minute" (p1): profiles a minute 4,000 of 10,000, 6,000 short; no live job owns it.'));
  assert.ok(prompt.includes('- "Cut the bill" (p3): cost 300 USD, target at most 100 USD, 200 USD over; trimmer owns it.'));
  assert.ok(prompt.includes('Add a push step under p1 with duty "checkin/goal_gaps"'));
  assert.ok(!prompt.includes("push step under p3"));
  assert.ok(prompt.includes('- "Census reads under 5 s" (p7): seconds 9 s, target at most 5 s, 4 s over; its open steps have owners or wait on the owner.'));
  assert.ok(!prompt.includes("push step under p7"));
  assert.ok(prompt.includes('Give "Write the docs" a target from the owner\'s words, with plan_update target.'));
  assert.ok(prompt.includes("2 open steps have no live owner."));
  assert.ok(prompt.includes("A step that waits on a time or on another agent's work still needs a job of its own that sleeps on a board.wake"));
  assert.equal(checkInIdle(precheck), false);
  assert.deepEqual(checkInLights(precheck), [
    { label: "open goals no live job works on", value: 1, target: "at most 0", color: "red" },
    { label: "open steps nobody is moving", value: 2, target: "at most 0", color: "red" },
  ], "p1 is short with no owner; p3's owner works, and p5 has no target");
});

test("an empty board is idle for a root chat and due for an agent with a brief, which the prompt names", () => {
  const empty = checkInPrecheck(boardOf([item("p1", "Old work", { status: "done" })]), [], new Set(), new Set());
  assert.equal(empty.planOpen, false);
  assert.equal(checkInIdle(empty), true);
  assert.ok(checkInPrompt(empty).includes("Nothing is due"));
  assert.equal(checkInIdle(empty, { brief: "/a/vent/brief.md" }), false);
  assert.ok(checkInPrompt(empty, { brief: "/a/vent/brief.md" }).includes("Read the agent's brief at /a/vent/brief.md and add the steps it calls for"));
});

let s: Running;
let host: FixtureHost;
let busy: AgentSummary;
let idle: AgentSummary;
const workInputs: { thread: string; requestId?: string; text: string }[] = [];
const logs: string[] = [];

before(async () => {
  s = await start({ wordMs: 0, log: line => logs.push(line) });
  assert.ok(s.host instanceof FixtureHost);
  host = s.host;
  busy = (await s.send("POST", "/api/agents", { name: "check-in busy agent" })).body;
  idle = (await s.send("POST", "/api/agents", { name: "check-in idle agent" })).body;
  host.beforeSubmit = (thread, input) => {
    if (thread === busy.thread || thread === idle.thread) workInputs.push({ thread, text: input.text ?? "", ...(input.requestId ? { requestId: input.requestId } : {}) });
  };
  for (const agent of [busy, idle]) await until(async () => s.app.threads.thread(agent.thread)?.status, status => status !== "running");
  await s.app.boards.apply(busy.id, [{ op: "plan_add", text: "Ship the relay" }], "agent");
  // Each new agent's common daily Area review (common-duties.ts) would start its own duty job on the far ticks here; these tests are about the check-in.
  for (const agent of [busy, idle]) {
    const review = s.app.boards.dutyFile(agent.id).duties.find(d => d.name === AREA_REVIEW_NAME)!;
    assert.equal((await s.send("POST", `/api/agents/${agent.id}/duties`, { action: "pause", duty: review.id })).status, 200);
  }
});
after(async () => {
  await s.close();
});

const dutyFile = (agent: AgentSummary) => s.app.boards.dutyFile(agent.id) as { checkIn?: { lastAt: number; job?: { id: string; name: string; reported?: true; archived?: true } } };
const jobsOf = (agent: AgentSummary) => s.app.boards.chatAgents(agent.id).map(job => job.name).filter(name => name.startsWith("check-in "));
const nextAt = async (agent: AgentSummary) => (await s.get<CheckInView>(`/api/agents/${agent.id}/check-in`)).nextAt!;

test("a due check-in files one job under the agent, sends nothing into the work thread, and posts the job's report there", async () => {
  const at = await nextAt(busy);
  await s.app.boards.tick(at);
  const job = (await until(async () => dutyFile(busy).checkIn?.job, value => value !== undefined))!;
  assert.equal(job.name, checkInJobName("check-in busy agent", at));
  assert.deepEqual((await s.get<CheckInView>(`/api/agents/${busy.id}/check-in`)).job, { id: job.id, name: job.name }, "the view names the job, as the Duties tab links it");
  assert.deepEqual(s.app.store.state.threads[job.id], { kind: "job", parent: busy.id });
  assert.equal(s.app.agents.record(job.id)?.id, busy.id);
  assert.deepEqual(jobsOf(busy), [job.name]);
  assert.equal(workInputs.some(input => input.requestId?.startsWith("checkin:")), false);
  await until(async () => dutyFile(busy).checkIn?.job?.reported, reported => reported === true);
  const reports = workInputs.filter(input => input.thread === busy.thread && input.requestId?.startsWith(`checkin-report:${job.id}:`));
  assert.equal(reports.length, 2, "one input per send_message call of the job");
  assert.ok(reports.every(report => report.text.startsWith("[check-in] ")));
  const details = readdirSync(join(s.app.boards.dir(busy.id), "check-ins"));
  assert.equal(details.length, 1);
  const [run] = (await s.get<CheckInView>(`/api/agents/${busy.id}/check-in`)).runs!;
  assert.deepEqual([run!.at, run!.trigger, run!.job?.id, run!.lights.map(light => [light.value, light.color])], [at, "schedule", job.id, [[0, "green"], [1, "red"]]]);
  assert.equal(run!.detail, join(s.app.boards.dir(busy.id), "check-ins", details[0]!));
  assert.ok(readFileSync(join(s.app.boards.dir(busy.id), "check-ins", details[0]!), "utf8").includes("Ship the relay"));
});

test("the check-in starts no job while its last check-in job still works, and the ended job is archived", async () => {
  const job = dutyFile(busy).checkIn!.job!;
  const thread = host.threadsById.get(job.id)!;
  // pi-pool holds the job for an account slot: pi-host reads it as sleeping, not running.
  thread.row.status = "sleeping";
  thread.row.updatedAt = Date.now() + 1;
  await s.app.threads.refresh();
  const at = await nextAt(busy);
  await s.app.boards.tick(at);
  await until(async () => dutyFile(busy).checkIn!.lastAt, lastAt => lastAt === at);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(dutyFile(busy).checkIn!.job!.id, job.id);
  const [behind] = (await s.get<CheckInView>(`/api/agents/${busy.id}/check-in`)).runs!;
  assert.deepEqual(behind, { at, trigger: "schedule", ms: 0, lights: [], job: { id: job.id, name: job.name } });
  thread.nodes[0]!.status = "idle";
  thread.row.status = "idle";
  thread.row.updatedAt = Date.now() + 2;
  await s.app.threads.refresh();
  await s.app.boards.tick(at + 1);
  await until(async () => dutyFile(busy).checkIn!.job!.archived, archived => archived === true);
  assert.equal(host.threadsById.get(job.id)!.row.archived, true);
});

test("a board with no open step checks in daily, and with no brief starts no job", async () => {
  await s.app.boards.board(idle.id);
  const view = await s.get<CheckInView>(`/api/agents/${idle.id}/check-in`);
  assert.equal(view.everyMs, IDLE_CHECK_IN_MS);
  assert.equal(view.planEveryMs, 180 * 60_000);
  assert.equal(view.nextAt, s.app.agents.record(idle.id)!.createdAt + IDLE_CHECK_IN_MS);
  // The tick a day on is due for the busy agent too, and the job it would start there landed during the next test under load (11-23).
  assert.equal((await s.send("POST", `/api/agents/${busy.id}/check-in`, { pause: "forever" })).status, 200);
  try {
    const mark = logs.length;
    await s.app.boards.tick(view.nextAt!);
    // Each check-in run ends on one log line: skipped, nothing due, started, or the error the tick caught.
    const ended = await until(async () => logs.slice(mark).find(line => line.startsWith(`check-in ${idle.id.slice(0, 8)}`)), line => line !== undefined);
    assert.equal(ended, `check-in ${idle.id.slice(0, 8)}: nothing due, no job`);
    assert.equal(dutyFile(idle).checkIn?.lastAt, view.nextAt);
    assert.equal(dutyFile(idle).checkIn?.job, undefined);
    const [quiet] = (await s.get<CheckInView>(`/api/agents/${idle.id}/check-in`)).runs!;
    assert.deepEqual([quiet!.at, quiet!.job, quiet!.lights.map(light => light.color)], [view.nextAt, undefined, ["green", "green"]]);
    assert.deepEqual(jobsOf(idle), []);
    assert.deepEqual(workInputs.filter(input => input.thread === idle.thread), []);
  } finally {
    await s.send("POST", `/api/agents/${busy.id}/check-in`, { pause: null });
  }
});

test("GET /steps lists the open steps nobody moves or holds by d9's rule, and a working job or a wake naming the step moves it", async () => {
  const before = await s.get<{ open: number; stuck: { id: string; text: string }[]; gaps: unknown[] }>(`/api/agents/${busy.id}/steps`);
  assert.deepEqual([before.open, before.stuck.map(step => step.text), before.gaps], [1, ["Ship the relay"], []]);
  const job = (await s.send("POST", "/api/agents", { name: "relay shipper", kind: "job", parent: busy.id })).body as AgentSummary;
  const thread = host.threadsById.get(job.thread)!;
  thread.nodes[0]!.status = "running";
  thread.row.status = "running";
  thread.row.updatedAt = Date.now() + 5;
  await s.app.threads.refresh();
  await s.app.boards.apply(busy.id, [{ op: "plan_update", id: before.stuck[0]!.id, job: "relay shipper" }], "agent");
  const after = await s.get<{ open: number; stuck: unknown[] }>(`/api/agents/${busy.id}/steps`);
  assert.deepEqual([after.open, after.stuck.length], [1, 0]);
  await s.app.boards.apply(busy.id, [{ op: "plan_update", id: before.stuck[0]!.id, job: null }], "agent");
  // With no job, a wake of the agent's work thread whose note names the step moves it (`chatWakeNames` in legacy/prime/user-history/src/apps-step-owners.ts).
  const step = before.stuck[0]!.id;
  const armed = await s.send("POST", `/api/threads/${busy.thread}/wakes`, { id: `${busy.thread}-1-steps`, conversation: 1, on: { kind: "time", at: Date.now() + 3_600_000 }, note: `${step} reads prod lanes again`, since: Date.now() });
  assert.equal(armed.status, 200, JSON.stringify(armed.body));
  assert.equal((await s.get<{ stuck: unknown[] }>(`/api/agents/${busy.id}/steps`)).stuck.length, 0);
});

test("a paused check-in starts no job", async () => {
  const before = dutyFile(busy).checkIn!;
  assert.equal((await s.send("POST", `/api/agents/${busy.id}/check-in`, { pause: "forever" })).status, 200);
  try {
    // A due tick writes lastAt before its check-in run starts the job, so an unchanged lastAt shows the tick started none.
    await s.app.boards.tick(Date.now() + 30 * IDLE_CHECK_IN_MS);
    assert.equal(dutyFile(busy).checkIn!.lastAt, before.lastAt);
    assert.equal(dutyFile(busy).checkIn!.job!.id, before.job!.id);
  } finally {
    await s.send("POST", `/api/agents/${busy.id}/check-in`, { pause: null });
  }
});

test("job-steer delivers a message to a job inside the work thread as an input from the check-in job, and refuses a job the agent lacks", async () => {
  const work = host.threadsById.get(busy.thread)!;
  const child = host.addChild(work, 1, "relay page job", Date.now(), "idle");
  work.row.updatedAt = Date.now() + 3;
  await s.app.threads.refresh();
  const steered: { conversation?: number; via?: string; from?: string }[] = [];
  const previous = host.beforeSubmit;
  host.beforeSubmit = (thread, input) => {
    if (thread === busy.thread && input.entry?.data.via === "job-steer") steered.push({ ...(input.conversation ? { conversation: input.conversation } : {}), via: input.entry.data.via, from: input.entry.data.from });
    return previous?.(thread, input);
  };
  const ok = await s.send("POST", `/api/threads/${busy.thread}/job-steer`, { job: "relay page job", text: "Push the relay fix.", from: "check-in busy agent 07:00" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.job, "relay page job");
  assert.deepEqual(steered, [{ conversation: child.id, via: "job-steer", from: "check-in busy agent 07:00" }]);
  const missing = await s.send("POST", `/api/threads/${busy.thread}/job-steer`, { job: "no such job", text: "hi" });
  assert.equal(missing.status, 400);
  host.beforeSubmit = previous;
});

test("job-steer reaches a subagent of the agent's duty job", async () => {
  const duty = (await s.send("POST", "/api/agents", { name: "relay duty 261122-0700", kind: "job", parent: busy.id })).body as AgentSummary;
  const root = host.threadsById.get(duty.thread)!;
  const child = host.addChild(root, 1, "relay probe", Date.now(), "idle");
  root.row.updatedAt = Date.now() + 4;
  await s.app.threads.refresh();
  const steered: { thread: string; conversation?: number }[] = [];
  const previous = host.beforeSubmit;
  host.beforeSubmit = (thread, input) => {
    if (input.entry?.data.via === "job-steer") steered.push({ thread, ...(input.conversation ? { conversation: input.conversation } : {}) });
    return previous?.(thread, input);
  };
  const ok = await s.send("POST", `/api/agents/${busy.id}/job-steer`, { job: "relay probe", text: "Report the probe." });
  host.beforeSubmit = previous;
  assert.equal(ok.status, 200);
  assert.deepEqual(steered, [{ thread: duty.thread, conversation: child.id }]);
});


test("a check-in job that ends on a plain answer posts nothing to the work thread", async () => {
  host.sendMessage = false;
  try {
    const before = dutyFile(busy).checkIn?.job?.id;
    const at = await nextAt(busy);
    await s.app.boards.tick(at);
    const job = (await until(async () => dutyFile(busy).checkIn?.job, value => value !== undefined && value.id !== before))!;
    await until(async () => dutyFile(busy).checkIn?.job?.reported, reported => reported === true);
    assert.equal(workInputs.some(input => input.requestId?.startsWith(`checkin-report:${job.id}`)), false);
  } finally {
    host.sendMessage = true;
  }
});
