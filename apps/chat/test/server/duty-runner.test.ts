/**
 * A duty run on its primitives: the helper's lights are saved as the run, and the run starts one job with the duty's text and the lights,
 * whatever the lights read. A run while the duty's last job still works sends that job the lights as one message and starts no second job,
 * and a run while that job got no model turn since the run before starts a fresh job and ends the old one. A job's send_message reaches the
 * work thread from any turn, once each, and its final text never does.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-runner.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { TimelinePage } from "../../web/src/lib/api/types.ts";
import type { Duty, DutyRow, DutyRun, Light } from "../../web/src/lib/api/shared/duty.ts";
import { settledEntries, type DutyFile } from "../../server/boards.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

const HOUR = 3_600_000;
let s: Running;
let work: string;
const now = Date.now();
const host = (): FixtureHost => s.host as FixtureHost;
const runsOf = (duty: string): DutyRun[] => s.app.boards.dutyFile(agents.vent).runs[duty] ?? [];
const run = (duty: string) => s.send("POST", `/api/threads/${ids.vent}/duties`, { duty, action: "run" });
const ran = (duty: string, count = 1): Promise<DutyRun[]> => until(() => Promise.resolve(runsOf(duty)), runs => runs.length === count && runs[0]!.job !== undefined);
/** What a job was sent as agent messages, oldest first. */
const sent = (job: string): string[] => host().threadsById.get(job)!.entries.flatMap(entry =>
  entry.kind === "agent.message" ? (entry.model ?? []).flatMap(message => message.role !== "user" ? [] : typeof message.content === "string" ? [message.content]
    : message.content.flatMap(part => part.type === "text" ? [part.text] : [])) : []);
/** Conversations of job-stuck that were stopped. */
const stopped: number[] = [];
/** A model answer in a job's root conversation at `at`. */
const answer = (job: string, at: number): void => {
  host().append(host().threadsById.get(job)!, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: "working" }], timestamp: at }] });
};
/** A failed model call in a job's root conversation at `at`, as pi-pool's token errors leave while the job waits for an account slot. */
const failed = (job: string, at: number): void => {
  host().append(host().threadsById.get(job)!, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "pi-pool: the token hook gave no token (lock_wait_timeout)", timestamp: at }] });
};
const jobsOf = (duty: string): string[] => [...host().threadsById.values()].filter(thread => thread.row.name.startsWith(`Duty ${duty} duty `)).map(thread => thread.row.id);

const RED: Light = { label: "slowest api p90 ms", value: 1305, target: "at most 1000", color: "red" };
const GREEN: Light = { label: "search p90 ms", value: 228, target: "at most 260", color: "green" };
const writes = (output: unknown): string => `node -e 'require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify(${JSON.stringify(output)}))'`;
/** A duty whose schedule is far off, so only Run now runs it. */
const duty = (id: string, helper?: string): Duty => ({
  id, name: `Duty ${id}`, text: `"keep ${id} snappy" (owner)\nEvery call answers fast.`, schedule: { kind: "every", minutes: 10_000 }, ...(helper ? { helper } : {}),
  status: "active", createdAt: now - 10 * 24 * HOUR, updatedAt: now, lastRunAt: now, runCount: 1,
});

before(async () => {
  s = await start();
  work = mkdtempSync(join(tmpdir(), "duty-runner-"));
  // d5's last job still runs a turn, an hour old.
  const busy = host().addThread({ id: "job-busy", name: "Duty d5 job", status: "running", createdAt: now - HOUR });
  busy.running.set(1, { stop: () => {} });
  answer("job-busy", now - HOUR / 2);
  // d8's last job has sat since its run with no model turn, as agent factory's Fable duty jobs did from 11-29 to 12-01, with a sub-job that waits too.
  const stuck = host().addThread({ id: "job-stuck", name: "Duty d8 job", status: "running", createdAt: now - 3 * HOUR });
  answer("job-stuck", now - 2 * HOUR);
  // Its only entry after the run is a failed call, which is no turn (fable auditor's d1 job on 12-02).
  failed("job-stuck", now - HOUR / 2);
  stuck.running.set(1, { stop: () => stopped.push(1) });
  const child = host().addChild(stuck, 1, "a sub-job", now - 2 * HOUR, "running");
  stuck.running.set(child.id, { stop: () => stopped.push(child.id) });
  await s.app.boards.saveDuties(agents.vent, {
    duties: [
      duty("d1", writes({ lights: [RED, GREEN], slow: ["GET /api/threads"] })), duty("d2", writes({ lights: [GREEN] })),
      duty("d3", `echo "Error: the source did not answer" >&2; exit 3`), duty("d4"), duty("d5", writes({ lights: [RED] })),
      duty("d6", `cd ${work} && pwd > where && node -e 'require("fs").writeFileSync("node", process.execPath)' && ${writes({ lights: [] })}`),
      duty("d7", writes({ metrics: { up: 1 } })), duty("d8", writes({ lights: [RED] })),
      { ...duty("d9"), text: `"keep d9 quiet" (owner)\nWait for the sub-job.` },
    ],
    runs: {
      d5: [{ at: now - HOUR, trigger: "schedule", ms: 900, lights: [RED], job: { id: "job-busy", name: "Duty d5 job", submission: 1, reported: true } }],
      d8: [{ at: now - HOUR, trigger: "schedule", ms: 900, lights: [RED], job: { id: "job-stuck", name: "Duty d8 job", submission: 1 } }],
    },
  } satisfies DutyFile);
});
after(async () => {
  await s.close();
  rmSync(work, { recursive: true, force: true });
});

test("a run with a helper saves its lights and starts one job, in the agent's home, whose brief holds the text and the lights", async () => {
  await run("d1");
  const [record] = await ran("d1");
  assert.deepEqual(record!.lights, [RED, GREEN]);
  assert.equal(record!.trigger, "hand");
  assert.equal(record!.error, undefined);
  assert.equal(record!.sent, undefined);
  assert.deepEqual(JSON.parse(readFileSync(record!.detail!, "utf8")).slow, ["GET /api/threads"], "the run's detail is the helper's whole output");
  assert.deepEqual(jobsOf("d1"), [record!.job!.id]);
  assert.equal(host().threadsById.get(record!.job!.id)!.row.cwd, s.app.threads.thread(ids.vent)!.cwd);
  const [brief, ...more] = sent(record!.job!.id);
  assert.deepEqual(more, []);
  assert.ok(brief!.startsWith(`# The Duty d1 duty of ${s.app.boards.nameOf(agents.vent)}\n\n"keep d1 snappy" (owner)\nEvery call answers fast.\n\n## This run's lights (`), brief);
  assert.ok(brief!.includes("- red   slowest api p90 ms: 1305 (target at most 1000)\n- green search p90 ms: 228 (target at most 260)\n"), brief);
  assert.ok(brief!.includes(`The helper's full output: ${record!.detail}. The helper: node -e `), brief);
  assert.ok(brief!.includes("You decide what this needs"), brief);
  assert.ok(brief!.includes(`Your board is GET ${s.app.boards.selfUrl}/api/threads/${record!.job!.id}/board.`), "the job gets the board at its own thread");
});

test("the job's report reaches the agent's work thread as a [duty] message, and the run's job is marked reported", async () => {
  const [record] = runsOf("d1");
  await until(() => s.get<TimelinePage>(`/api/c/${ids.vent}/items?limit=200`), page => page.items.some(item => item.kind === "message" && item.text.startsWith("[duty d1]") && item.author.id === record!.job!.id));
  await until(() => Promise.resolve(runsOf("d1")[0]!.job), job => job?.reported === true);
});

test("a job whose first turn waits on a sub-job posts nothing, and its later turn's send reaches the work thread once (d10, 12-02)", async () => {
  const boards = s.app.boards as unknown as { reportDutyJob(chat: string, duty: { id: string }, job: string, submission: number): Promise<void>; relaying: Set<string>; relayedTo: Map<string, number> };
  const reports = (): string[] => host().threadsById.get(ids.vent)!.entries.flatMap(entry => entry.kind !== "agent.message" ? [] : (entry.model ?? []).flatMap(message =>
    message.role === "user" && typeof message.content !== "string" ? message.content.flatMap(part => part.type === "text" && part.text.startsWith("[duty d9] ") ? [part.text] : []) : []));
  const previous = host().beforeSubmit;
  // The brief's first turn starts a sub-job that still works when the turn ends, as fable auditor's d6 job did on 12-02.
  host().beforeSubmit = (thread, input) => {
    if (input.text?.startsWith("# The Duty d9 duty")) host().addChild(host().threadsById.get(thread)!, 1, "a sub-job", Date.now(), "running");
    return previous?.(thread, input);
  };
  try {
    await run("d9");
    const [record] = await ran("d9");
    const job = record!.job!.id;
    const thread = host().threadsById.get(job)!;
    await until(async () => thread.submissions.get(record!.job!.submission!)?.status, status => status === "done");
    await until(async () => boards.relaying.has(job), going => !going);
    assert.deepEqual(reports(), [], "the quiet first turn's final text stays in the job");
    assert.equal(runsOf("d9")[0]!.job!.reported, undefined, "a job whose sub-job works has not ended");

    const later = await host().submit(job, { text: "The sub-job fixed the relay; report it." });
    await host().wait(job, later.submission);
    thread.nodes.find(node => node.name === "a sub-job")!.status = "idle";
    await boards.reportDutyJob(agents.vent, { id: "d9" }, job, record!.job!.submission!);
    const posted = reports();
    assert.deepEqual(posted, ['[duty d9] Got it. You said: "The sub-job fixed the relay; report it.".', "[duty d9] I checked the canary and the relay, and both answer."], "one input per send of the later turn");
    assert.equal(runsOf("d9")[0]!.job!.reported, true);
    // A restart reads the job from its start again, and the request ids keep each send to one input.
    boards.relayedTo.delete(job);
    await boards.reportDutyJob(agents.vent, { id: "d9" }, job, record!.job!.submission!);
    assert.deepEqual(reports(), posted);
  } finally {
    host().beforeSubmit = previous;
  }
});

test("settledEntries holds back a send_message call that has no result yet, and keeps one that never ran", () => {
  const call = (id: number, callId: string) => ({ id, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant" as const, content: [{ type: "toolCall" as const, id: callId, name: "send_message", arguments: { text: "done" } }], timestamp: 0 }] });
  const result = (id: number, callId: string) => ({ id, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult" as const, toolCallId: callId, toolName: "send_message", content: [{ type: "text" as const, text: "Sent." }], timestamp: 0 }] });
  const text = (id: number) => ({ id, conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant" as const, content: [{ type: "text" as const, text: "ok" }], timestamp: 0 }] });
  assert.deepEqual(settledEntries([text(1), call(2, "a")]).map(entry => entry.id), [1]);
  assert.deepEqual(settledEntries([text(1), call(2, "a"), result(3, "a")]).map(entry => entry.id), [1, 2, 3]);
  assert.deepEqual(settledEntries([call(2, "a"), text(3)]).map(entry => entry.id), [2, 3]);
});

test("a run whose lights are all green still starts a job", async () => {
  await run("d2");
  const [record] = await ran("d2");
  assert.deepEqual(record!.lights, [GREEN]);
  assert.equal(jobsOf("d2").length, 1);
  assert.ok(sent(record!.job!.id)[0]!.includes("- green search p90 ms: 228 (target at most 260)"));
});

test("a helper that fails gives a run with its error and no lights, and a job that reads the error", async () => {
  await run("d3");
  const [record] = await ran("d3");
  assert.deepEqual(record!.lights, []);
  assert.match(record!.error!, /^exit 3: Error: the source did not answer \(all of stderr: .*d3-\d{6}-\d{6}\.stderr\.log\)$/);
  assert.equal(record!.detail, undefined);
  const [brief] = sent(record!.job!.id);
  assert.ok(brief!.includes(`The helper failed: ${record!.error}. The helper: echo "Error: the source did not answer" >&2; exit 3.`), brief);
});

test("a helper whose output has no lights list gives a run with that error, and the output stays as its detail", async () => {
  await run("d7");
  const [record] = await ran("d7");
  assert.deepEqual(record!.lights, []);
  assert.match(record!.error!, /^OUTPUT_FILE: the output has no lights list/);
  assert.deepEqual(JSON.parse(readFileSync(record!.detail!, "utf8")), { metrics: { up: 1 } });
});

test("a duty with no helper starts its job with the text alone", async () => {
  await run("d4");
  const [record] = await ran("d4");
  assert.deepEqual({ lights: record!.lights, ms: record!.ms, detail: record!.detail, error: record!.error }, { lights: [], ms: 0, detail: undefined, error: undefined });
  const [brief] = sent(record!.job!.id);
  assert.ok(brief!.startsWith(`# The Duty d4 duty of ${s.app.boards.nameOf(agents.vent)}\n\n"keep d4 snappy" (owner)\nEvery call answers fast.\n\nYou decide what this needs`), brief);
  assert.ok(!brief!.includes("lights ("), brief);
});

test("a run while the duty's last job still works sends that job the lights as one message and starts no second job", async () => {
  await run("d5");
  const [record, first] = await ran("d5", 2);
  assert.deepEqual(record!.job, { id: "job-busy", name: "Duty d5 job" });
  assert.equal(record!.sent, true);
  assert.deepEqual(record!.lights, [RED]);
  assert.equal(first!.job!.reported, true);
  assert.deepEqual(jobsOf("d5"), [], "no job thread was made for this run");
  const messages = sent("job-busy");
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, new RegExp(`^The Duty d5 run of \\d\\d:\\d\\d KST read:\\n- red   slowest api p90 ms: 1305 \\(target at most 1000\\)\\nFull output: ${record!.detail!.replace(/[.]/g, "\\.")}\\.$`));
  // A second run sends the job its own lights too, and still starts none, while the job keeps getting model turns.
  answer("job-busy", Date.now());
  await run("d5");
  await ran("d5", 3);
  assert.equal(sent("job-busy").length, 2);
  assert.deepEqual(jobsOf("d5"), []);
});

test("a run while the duty's last job got no model turn since the run before starts a fresh job, ends the old one and says so in the brief (p483)", async () => {
  await run("d8");
  const [record] = await ran("d8", 2);
  assert.equal(record!.sent, undefined);
  assert.deepEqual(jobsOf("d8"), [record!.job!.id], "the run made its own job");
  const [brief] = sent(record!.job!.id);
  assert.match(brief!, /The run of \d{4}-\d\d-\d\d \d\d:\d\d KST went to the job Duty d8 job, which got no model turn after it, so that job was ended and this job takes the duty\./);
  assert.deepEqual(sent("job-stuck"), [], "the stuck job got no lights");
  await until(() => Promise.resolve([...stopped].sort((a, b) => a - b)), ids => ids.length === 2);
});

test("a helper runs with /bin/sh in the agent's home, with the server's node first in PATH, and keeps its state when its lights were read", async () => {
  await run("d6");
  const [record] = await ran("d6");
  assert.equal(record!.error, undefined);
  assert.equal(readFileSync(join(work, "where"), "utf8").trim(), work, "the line's own cd moved it");
  assert.equal(readFileSync(join(work, "node"), "utf8"), process.execPath);
  const dir = join(s.app.boards.dir(agents.vent), "duties");
  assert.ok(existsSync(join(dir, "d6.state.json")));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "d6.last-runs.json"), "utf8")), [], "LAST_RUNS_FILE holds the runs before this one");
  assert.ok(sent(record!.job!.id)[0]!.includes("The helper printed no lights."));
});

test("GET /duties lists each duty with its next run, its runs newest first, and no run going", async () => {
  const rows = (await s.get<{ duties: DutyRow[] }>(`/api/threads/${ids.vent}/duties`)).duties;
  assert.deepEqual(rows.map(row => row.duty.id), ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9"]);
  const d5 = rows.find(row => row.duty.id === "d5")!;
  assert.deepEqual(Object.keys(d5).sort(), ["duty", "nextAt", "running", "runs"]);
  assert.equal(d5.runs.length, 3);
  assert.ok(d5.runs[0]!.at > d5.runs[1]!.at && d5.runs[1]!.at > d5.runs[2]!.at);
  assert.equal(d5.nextAt, d5.runs[0]!.at + 10_000 * 60_000);
  assert.equal(d5.running, false);
  assert.equal(d5.duty.text, `"keep d5 snappy" (owner)\nEvery call answers fast.`);
});
