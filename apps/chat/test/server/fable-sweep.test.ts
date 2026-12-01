/**
 * `scripts/duties/fable-sweep.ts`, the fable auditor's 3-hourly sweep:
 * 1. An owner post counts as answered once an agent posts after it in its scope, a later answered post of his covers it, or a reaction
 *    other than 👀 says it all; a post that reached no agent in a channel is a delivery error.
 * 2. A step is stalled only when no live job, running wait, board.wake the app owes, open todo or recent job entry moves it.
 * 3. A working job with no entry for 45 min is stuck, and a job that failed in the last 24 h is listed.
 * 4. An item is worth a look when it is new or was last raised 24 h ago.
 * 5. A sweep's findings count as passed on once the agent posts in its DM after it, or the job that got its lights ended and sent no
 *    report; the next sweep reads that, and lists the items of a sweep that was not passed on as fresh again (c67).
 * 6. Each item carries what a reviewer needs to judge it, so the Fable job reads one file: a duty's last three runs and what its job reported.
 * 7. A duty is an item when its newest run shows a red light or its helper failed; it is passed on while the job that run started or
 *    messaged still works, and fresh once that job has ended.
 * 8. A Fable work thread is an item unless it is the advisor's own or the owner set that model himself from his page (11-28, 19:19 KST).
 * 9. One rule says who waits for a model account, and a step that waits is no finding: its job's subagents wait while the job reads idle,
 *    or none of its jobs moves it and the agent's work thread waits in its own turn (11-28, 22:31 KST).
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { after, test } from "node:test";
import {
  dutyContext, dutyFinding, jobFindings, lastEntries, lastMoved, parkedTrees, postFindings, reportState, sentBy, stalledSteps, turnOf, unraised,
  waitsForAccount, worthALook, type AgentWait, type Item, type Job, type PlanItem, type Post,
} from "../../scripts/duties/fable-sweep.ts";
import { parseLights, type DutyRow, type DutyRun, type Light } from "../../web/src/lib/api/shared/duty.ts";

const MIN = 60_000;
const now = Date.parse("2026-11-22T12:00:00Z");
const owner = { id: "owner", kind: "owner" };
const agent = { id: "ag_x", kind: "chat", name: "x" };
const delivered = [{ target: "ag_x", name: "x", state: "delivered", at: 0 }];
const post = (id: string, minutesAgo: number, extra: Partial<Post> = {}): Post => ({ id, at: now - minutesAgo * MIN, author: owner, text: id, deliveries: delivered, ...extra });
const reply = (id: string, minutesAgo: number, extra: Partial<Post> = {}): Post => ({ id, at: now - minutesAgo * MIN, author: agent, text: id, ...extra });
const dm = (scope: Post[]) => postFindings({ room: "dm_x", roomName: "DM x", kind: "dm", scope, link: p => `#/c/dm_x?m=${p.id}`, now });

test("a DM post with no agent post after it is unanswered once 10 min pass", () => {
  assert.deepEqual(dm([post("p1", 30), reply("p2", 25, { answers: "p1" }), post("p3", 20)]).map(i => [i.kind, i.sig]), [["owner_unanswered", "post:dm_x/p3"]]);
  assert.deepEqual(dm([post("p1", 5)]), []);
  assert.deepEqual(dm([post("p1", 200)]), [], "older than the 3 h window");
});

test("a follow-up merged into a later answer counts as answered", () => {
  assert.deepEqual(dm([post("p1", 40), post("p2", 39), reply("p3", 30, { answers: "p1" })]), []);
});

test("only a reaction other than 👀 answers a post", () => {
  assert.equal(dm([post("p1", 30, { reactions: [{ emoji: "👀", by: [agent] }] })]).length, 1);
  assert.equal(dm([post("p1", 30, { reactions: [{ emoji: "✅", by: [agent] }] })]).length, 0);
  assert.equal(dm([post("p1", 30, { reactions: [{ emoji: "✅", by: [owner] }] })]).length, 1);
});

test("a delivery read as answered or a done flag answers a post", () => {
  assert.equal(dm([post("p1", 30, { deliveries: [{ target: "ag_x", name: "x", state: "answered", at: 0 }] })]).length, 0);
  assert.equal(dm([post("p1", 30, { done: { at: now } })]).length, 0);
});

test("a channel root post is answered in its own thread, and one that reached no agent is a delivery error", () => {
  const threads: Record<string, Post[]> = { p1: [reply("r1", 20)] };
  const run = (scope: Post[]) => postFindings({ room: "ch_1", roomName: "#c", kind: "channel", scope, ownThread: root => threads[root] ?? [], link: p => p.id, now });
  assert.deepEqual(run([post("p1", 30)]), []);
  assert.deepEqual(run([post("p2", 30, { deliveries: [] })]).map(i => i.kind), ["delivery_error"]);
  assert.deepEqual(run([post("p3", 30, { deliveries: [{ target: "ag_x", name: "x", state: "failed", at: 0 }] })]).map(i => i.kind), ["delivery_error", "owner_unanswered"]);
  assert.deepEqual(run([post("p4", 12, { deliveries: [{ target: "ag_x", name: "x", state: "queued", at: 0 }] })]).map(i => i.kind), ["delivery_error", "owner_unanswered"]);
});

test("a thread reply is owed by the agents its root names or that replied, and an edit of their earlier reply after it answers it (#komodo p3, p4, 11-24)", () => {
  const factory = { id: "ag_agent-factory", kind: "chat", name: "agent factory" };
  const misc = [{ target: "ag_search-product-misc", name: "Search product, misc.", state: "delivered", at: 0 }];
  const run = (scope: Post[]) => postFindings({ room: "ch_k", roomName: "#komodo", kind: "channel", scope, link: p => p.id, now,
    involved: [{ id: "ag_agent-factory", name: "agent factory" }] });
  const p2 = (editedMinutesAgo?: number) => reply("p2", 40, { author: factory, answers: "p1", ...editedMinutesAgo === undefined ? {} : { editedAt: now - editedMinutesAgo * MIN } });
  assert.deepEqual(run([p2(5), post("p3", 39, { deliveries: misc }), post("p4", 38, { deliveries: misc })]), [], "p2's edit after p3 and p4 answers both");
  const open = run([p2(), post("p3", 39, { deliveries: misc })]);
  assert.deepEqual(open.map(i => [i.kind, i.agent]), [["owner_unanswered", "agent factory"]], "the thread's agent owes it, not the room member it reached");
  assert.equal(run([p2(45), post("p3", 39, { deliveries: misc })]).length, 1, "an edit before his post answers nothing");
  const other = postFindings({ room: "ch_k", roomName: "#komodo", kind: "channel", scope: [reply("p2", 40, { editedAt: now - 5 * MIN }), post("p3", 39)], link: p => p.id, now,
    involved: [{ id: "ag_agent-factory", name: "agent factory" }] });
  assert.equal(other.length, 1, "an edit by an agent outside the thread answers nothing");
});

const job = (name: string, status: string, extra: Partial<Job> = {}): Job => ({ id: `t:${name}`, name, status, thread: "t", conversation: 2, createdAt: now - 300 * MIN, agent: { id: "ag_x", name: "x" }, ...extra });
const theAgent = { id: "ag_x", name: "x", status: "idle", thread: "t" };

test("a step is stalled only when nothing moves it", () => {
  const plan = [
    { id: "p1", text: "live job", status: "doing", job: "a" },
    { id: "p2", text: "idle job, old entry", status: "doing", job: "b" },
    { id: "p3", text: "idle job, fresh entry", status: "doing", job: "c" },
    { id: "p4", text: "held by a todo", status: "blocked" },
    { id: "p5", text: "waits", status: "open", waitUntil: new Date(now + 60 * MIN).toISOString() },
    { id: "p6", text: "parent", status: "doing", children: [{ id: "p7", text: "no job", status: "open" }] },
    { id: "p8", text: "done", status: "done" },
  ];
  const jobs = [job("a", "working"), job("b", "idle"), job("c", "idle")];
  const last = (j: Job) => (j.name === "c" ? now - 5 * MIN : now - 120 * MIN);
  const items = stalledSteps({ agent: theAgent, plan, todos: [{ id: "t1", text: "go?", done: false, from: "agent", step: "p4" }], jobs, now, seen: { "ag_x/p7": now - 600 * MIN }, last }).stalled;
  assert.deepEqual(items.map(i => [i.sig, (now - i.at!) / MIN]), [["step:ag_x/p2", 300], ["step:ag_x/p7", 600]], "a step with a job is as old as its job");
});

test("a step whose idle job sleeps on a board.wake the app owes moves, and one whose idle job has no wake is stalled", () => {
  const plan = [
    { id: "p1", text: "job asleep on a wake", status: "doing", job: "a" },
    { id: "p2", text: "job with no wake", status: "doing", job: "b" },
    { id: "p3", text: "a work thread wake names it", status: "todo" },
  ];
  const jobs = [job("a", "idle", { id: "t:2", conversation: 2 }), job("b", "idle", { id: "t:3", conversation: 3 })];
  const last = () => now - 120 * MIN;
  const check = { kind: "check" as const, command: "true", every: 10 * MIN, at: now + 60 * MIN };
  const wakes = [
    { session: "t--2", note: "a: waits on staging", since: now - 150 * MIN, on: check },
    { session: "t--1", note: "p3: release lands", since: now - 150 * MIN, on: check },
  ];
  assert.deepEqual(stalledSteps({ agent: theAgent, plan, todos: [], jobs, now, seen: {}, last, wakes }).stalled.map(i => i.sig), ["step:ag_x/p2"]);
  assert.deepEqual(stalledSteps({ agent: theAgent, plan, todos: [], jobs, now, seen: {}, last }).stalled.map(i => i.sig), ["step:ag_x/p1", "step:ag_x/p2", "step:ag_x/p3"]);
});

test("a working job with no entry for 45 min is stuck, and a failure is listed for 24 h", () => {
  const jobs = [job("quiet", "working"), job("busy", "working"), job("broke", "failed"), job("old", "failed")];
  const last = (j: Job) => ({ quiet: now - 50 * MIN, busy: now - 2 * MIN, broke: now - 60 * MIN, old: now - 30 * 60 * MIN })[j.name];
  assert.deepEqual(jobFindings(jobs, last, now).map(i => [i.kind, i.sig]), [["job_stuck", "stuck:t:quiet"], ["job_failed", "failed:t:broke"]]);
});

test("a working job whose subagent wrote inside 45 min is not stuck (agent factory's d2 duty job, 11-29 04:32 KST)", () => {
  const duty = job("sw factory stays snappy duty 261128-220423", "working", { id: "d", thread: "d", conversation: 1 });
  const sub = job("small agent config answer", "working", { id: "d:102", thread: "d", conversation: 102, parent: { id: "d" } });
  // The duty job's own turn ended with its answer 71 min before the sweep, and its subagent wrote 18 min before.
  const at = (subAgo: number) => (j: Job) => now - (j.id === "d" ? 71 : subAgo) * MIN;
  const all = [duty, sub, job("other", "idle")];
  assert.equal(lastMoved(duty, all, at(18)), now - 18 * MIN);
  assert.equal(lastMoved(duty, [duty], () => undefined), undefined);
  assert.deepEqual(jobFindings([duty, sub], at(18), now, () => "pi-host task terminal", new Set(), all), []);
  assert.deepEqual(jobFindings([duty], at(18), now, undefined, new Set(), [duty, { ...sub, status: "idle" }]), [], "a subagent that ended 18 min ago moved the job too");

  const quiet = jobFindings([duty, sub], at(50), now, () => "pi-host task running", new Set(), all);
  assert.deepEqual(quiet.map(i => [i.sig, i.at, i.context]), [["stuck:d:102", now - 50 * MIN, ["started 5 h ago, pi-host task running", `a subagent of job "${duty.name}"`]]],
    "one item, at the quiet subagent, which names the job it works for");
  assert.match(quiet[0]!.text, /"small agent config answer" reads working with no new entry for 50 min$/);

  const flag = "retrying since 08:22: pi-pool token hook lock_wait_timeout";
  assert.deepEqual(jobFindings([duty, { ...sub, retrying: flag }], at(50), now).map(i => i.sig), ["retrying:d:102"], "a job that waits on a retrying subagent is not stuck");
  assert.deepEqual(jobFindings([duty, sub], at(50), now, undefined, new Set(["d:102"])).map(i => i.sig), ["stuck:d"], "a waiting subagent alone leaves its quiet job listed");
  const ended = jobFindings([duty], at(50), now, undefined, new Set(), [duty, { ...sub, status: "idle" }]);
  assert.deepEqual(ended.map(i => [i.sig, i.at]), [["stuck:d", now - 50 * MIN]], "a job whose only subagent ended 50 min ago is stuck itself");
  assert.match(ended[0]!.text, /reads working with no new entry from it or its subagent for 50 min$/);
});

test("a job pi-host flags as retrying reads retrying since, not stuck, while it works or sleeps", () => {
  const flag = "retrying since 08:22: pi-pool token hook lock_wait_timeout";
  const jobs = [{ ...job("retry", "sleeping"), retrying: flag }, { ...job("retry-work", "working"), retrying: flag }, job("quiet", "working")];
  const items = jobFindings(jobs, () => now - 60 * MIN, now);
  assert.deepEqual(items.map(i => [i.kind, i.sig]), [["job_retrying", "retrying:t:retry"], ["job_retrying", "retrying:t:retry-work"], ["job_stuck", "stuck:t:quiet"]]);
  assert.equal(items[0]!.text, `x job "retry" is ${flag}`);
  assert.match(items[0]!.context?.[0] ?? "", new RegExp(`ago, ${flag}$`));
  assert.ok(items.every(i => !(i.kind === "job_stuck" && i.sig.includes("retry"))), "a retrying job is never stuck");
});

test("an item is worth a look when new or last raised a day ago", () => {
  const item = (sig: string): Item => ({ kind: "duty_off", sig, agent: "x", text: sig, link: "#" });
  const first = worthALook([item("a"), item("b")], {}, now);
  assert.equal(first.fresh.length, 2);
  const second = worthALook([item("a"), item("c")], first.next, now + 180 * MIN);
  assert.deepEqual(second.fresh.map(i => i.sig), ["c"]);
  assert.deepEqual(Object.keys(second.next.raised ?? {}).sort(), ["a", "c"], "a fixed item leaves the state");
  assert.deepEqual(worthALook([item("a")], second.next, now + 24 * 60 * MIN).fresh.map(i => i.sig), ["a"]);
});

const dir = mkdtempSync(join(tmpdir(), "fable-sweep-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a job's newest entry time comes from its thread file", () => {
  const file = join(dir, "t.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)");
  const add = db.prepare("INSERT INTO entries (conversation_id, commit_seq, record) VALUES (?, 0, ?)");
  add.run(2, JSON.stringify({ model: [{ role: "assistant", timestamp: 100 }] }));
  add.run(2, JSON.stringify({ model: [{ role: "toolResult", timestamp: 200 }] }));
  add.run(2, JSON.stringify({ kind: "agent.message" }));
  add.run(3, JSON.stringify({ model: [{ role: "assistant", timestamp: 900 }] }));
  db.close();
  assert.deepEqual([...lastEntries(file, [2, 4])], [[2, 200]]);
  assert.equal(lastEntries(join(dir, "missing.sqlite"), [2]).size, 0);
});

test("a sweep after one that was not passed on lists that sweep's items as fresh again", () => {
  const item = (sig: string): Item => ({ kind: "duty_off", sig, agent: "a", text: sig, link: "l" });
  const first = worthALook([item("duty:a/d1"), item("step:a/p1")], {}, now);
  const state = { ...first.next, lastRun: { at: now, fresh: 2, sigs: first.fresh.map(each => each.sig) } };
  assert.deepEqual(worthALook([item("duty:a/d1"), item("step:a/p1")], state, now + 180 * MIN).fresh, [], "raised 3 h ago, so not fresh");
  assert.deepEqual(unraised(state).raised, {});
  assert.deepEqual(worthALook([item("duty:a/d1"), item("step:a/p1")], unraised(state), now + 180 * MIN).fresh.map(each => each.sig), ["duty:a/d1", "step:a/p1"]);
  // An item an older sweep raised stays raised.
  const older = { raised: { "job:x": now - 300 * MIN, "duty:a/d1": now }, lastRun: { at: now, fresh: 1, sigs: ["duty:a/d1"] } };
  assert.deepEqual(unraised(older).raised, { "job:x": now - 300 * MIN });
  assert.deepEqual(unraised({ raised: { a: 1 } }).raised, { a: 1 }, "a state with no last sweep changes nothing");
});

test("the last sweep is red only when its job sent a report for his DM and no post followed", () => {
  const since = now - 180 * MIN;
  const auditor = { id: "ag_fable-auditor", kind: "chat" };
  const state = (dm: Post[], job?: { status?: string; said?: string[] }) => reportState({ dm, agent: auditor.id, since, ...(job ? { job } : {}) });
  const atBar = ["A paying customer gets 500 on every search since 02:10."];
  assert.equal(state([], { status: "idle", said: atBar }), "unposted", "an item at his bar and no post");
  assert.equal(state([reply("p1", 200, { author: auditor })], { status: "idle", said: atBar }), "unposted", "a post before the sweep is an older sweep's");
  assert.equal(state([reply("p1", 170, { author: auditor })], { status: "idle", said: atBar }), "posted");
  assert.equal(state([reply("p1", 170, { author: auditor })], { status: "working", said: atBar }), "posted", "the job reported, its post is in the DM, and it works on");
  assert.equal(state([], { status: "failed", said: [] }), "unposted");
  assert.equal(state([]), "unposted", "a sweep that started no job passed nothing on");
});

test("a sweep whose job reported nothing at his bar owes no DM post", () => {
  const since = now - 180 * MIN;
  const auditor = { id: "ag_fable-auditor", kind: "chat" };
  const state = (dm: Post[], job?: { status?: string; said?: string[] }) => reportState({ dm, agent: auditor.id, since, ...(job ? { job } : {}) });
  assert.equal(state([], { status: "idle", said: ["nothing to report"] }), "nothing", "the 01:34 KST job of 11-30, which the 04:34 KST sweep read red");
  assert.equal(state([], { status: "idle", said: ["Nothing to report."] }), "nothing");
  assert.equal(state([post("p2", 10)], { status: "idle", said: [] }), "nothing", "the job ended and sent nothing");
  assert.equal(state([], { said: [] }), "nothing", "a job the list no longer holds has ended");
  assert.equal(state([], { status: "sleeping", said: ["nothing to report"] }), "nothing", "it answered, and now holds the next sweep's lights");
  for (const status of ["working", "sleeping", "away"]) assert.equal(state([], { status, said: [] }), "waiting");
  assert.equal(state([reply("p1", 170, { author: auditor })], { status: "sleeping", said: [] }), "waiting", "a DM post while the sweep's job has sent nothing is another post, such as a reply to the owner (11-30 07:34 KST)");
  assert.equal(state([], { status: "idle" }), "unread", "what the job sent could not be read");
});

test("a sweep job's first text that says nothing went to his DM owes no post, in each way its jobs wrote it from 11-22 to 12-02", () => {
  const since = now - 180 * MIN;
  const state = (said: string[]) => reportState({ dm: [], agent: "ag_fable-auditor", since, job: { status: "idle", said } });
  // The 21:41 KST sweep of 12-01, which the 00:41 KST sweep of 12-02 read red, 1 report.
  assert.equal(state([
    "I sent no post to the owner's DM, because nothing in the sweep meets the bar. No customer is hurt now, no money is being lost, and no item needs a call only he can make.\n\n- One new item came up in the 21:41 KST sweep, and it went to agent factory.",
    "Agent factory already knows about its red duty \"Owner style reaches every agent\" and is fixing it, so this needs nothing more from me now.\n\nThe next sweep will check this duty's lights again. Nothing here meets the bar for the owner's DM, so I sent him nothing.",
  ]), "nothing");
  for (const first of [
    "Nothing for his DM from the sweeps of 07:34 to 22:36 KST. One item was still open: his posts 13 and 14 in #ops-playground reached no agent.",
    "Nothing needed work in this run, so I sent nothing to the owner or to any agent.",
  ]) assert.equal(state([first]), "nothing", first);
  assert.equal(state(["nothing to report", "Saved a memory note: jobs on the Mac that retry the token hook timeout mean the Mac is away, and they need no message."]), "nothing",
    "a follow-up after the report is no report (11-25 22:25 KST)");
  for (const report of [
    "4 things from this sweep, none urgent.\n- [thread open walk] finished at 10:42 KST on 11-20 but still reads working.",
    "A paying customer's username fix still waits on a prod promote, plus three smaller items.",
    "This sweep is 8 h late, and five duties are off target.",
    "Your p4 and p5 in #1124-cost-management had no answer after 10 min at 07:20 KST, and Vent counts 37 provider keys outside it.",
  ]) assert.equal(state([report]), "unposted", report);
});

test("what a job sent is the send_message texts of its finished turns, and the answer of a turn before its first send_message", () => {
  const items = [{ kind: "turn", text: "The helper read 71 KB." }, { kind: "turn", text: "joined", sent: ["red because the proxy is down", "p4 holds it"] }, { kind: "message", text: "[skill-route]" },
    { kind: "turn", text: "", sent: [] }, { kind: "turn", live: true, sent: ["still typing"] }, { kind: "turn" }];
  assert.deepEqual(sentBy(items), ["The helper read 71 KB.", "red because the proxy is down", "p4 holds it"]);
});

const lit = (label: string, color: Light["color"], value: number | string = 0, target = "at most 0"): Light => ({ label, value, target, color });
const dutyRun = (minutesAgo: number, extra: Partial<DutyRun> = {}): DutyRun => ({ at: now - minutesAgo * MIN, trigger: "schedule", ms: 1, lights: [], ...extra });
const dutyRow = (runs: DutyRun[], status: "active" | "paused" = "active"): DutyRow => ({
  duty: { id: "d2", name: "Portal matches crawler", text: "", schedule: { kind: "daily", at: "07:00" }, status, createdAt: 0, updatedAt: 0, runCount: runs.length }, nextAt: null, running: false, runs,
});

test("a duty whose newest run shows red or whose helper failed is an item: passed on while its job works, fresh once that job ended", () => {
  const portal = { id: "ag_api-portal", name: "API portal", status: "idle", thread: "tp" };
  const JOB = { id: "j1", name: "Portal matches crawler duty 261122-070000" };
  const red = dutyRun(300, { lights: [lit("staging working pct", "red", 91, "at least 99"), lit("prod working pct", "green", 100, "at least 99")], job: JOB });
  const row = dutyRow([red, dutyRun(300 + 1440, { lights: [lit("staging working pct", "red", 88, "at least 99")] }), dutyRun(300 + 2880, { lights: [lit("staging working pct", "green", 100, "at least 99")] })]);
  // Its job still works: listed, and never fresh.
  const working = dutyFinding({ agent: portal, row, jobStatus: "working" })!;
  assert.equal(working.text, 'API portal d2 "Portal matches crawler" red: staging working pct 91 (target at least 99), 2 runs in a row');
  assert.equal(working.passedOn, "its job Portal matches crawler duty 261122-070000 is working");
  assert.equal(working.context!.at(-1), "passed on: its job Portal matches crawler duty 261122-070000 is working");
  assert.equal(worthALook([working], {}, now).fresh.length, 0);
  assert.equal(dutyFinding({ agent: portal, row, jobStatus: "sleeping" })!.passedOn, "its job Portal matches crawler duty 261122-070000 is sleeping");
  assert.equal(dutyFinding({ agent: portal, row, jobStatus: "away" })!.passedOn, "its job Portal matches crawler duty 261122-070000 sits on a box that is away");
  // The job ended and the card still reads red: worth a look, with what the job reported under it.
  const ended = dutyFinding({ agent: portal, row, jobStatus: "idle", sent: ["Bing answers 502 on 14 routes; fix step p129 waits until 12-06."] })!;
  assert.equal(ended.passedOn, undefined);
  assert.deepEqual([ended.kind, ended.sig, ended.link, ended.at], ["duty_off", "duty:ag_api-portal/d2", "#/agents/ag_api-portal", red.at]);
  assert.deepEqual(ended.context, [
    "11-22 16:00 KST red staging working pct 91 (target at least 99), green prod working pct 100 (target at least 99)",
    "11-21 16:00 KST red staging working pct 88 (target at least 99)",
    "11-20 16:00 KST green staging working pct 100 (target at least 99)",
    "its job Portal matches crawler duty 261122-070000 ended and reported: Bing answers 502 on 14 routes; fix step p129 waits until 12-06.",
  ]);
  assert.equal(worthALook([ended], {}, now).fresh.length, 1);
  assert.equal(dutyFinding({ agent: portal, row })!.context!.at(-1), "its job Portal matches crawler duty 261122-070000 ended and sent no report", "a job the list no longer holds has ended");
  assert.equal(dutyFinding({ agent: portal, row: dutyRow([{ ...red, job: undefined }]) })!.context!.at(-1), "the run started no job");
  // A failed helper is an item too, and counts in the streak beside red runs.
  const failed = dutyFinding({ agent: portal, row: dutyRow([dutyRun(10, { error: "exit 1: TypeError: fetch failed", job: JOB }), red]), jobStatus: "idle" })!;
  assert.equal(failed.text, 'API portal d2 "Portal matches crawler" helper failed: exit 1: TypeError: fetch failed, 2 runs in a row');
  assert.equal(failed.context![0], "11-22 20:50 KST helper failed: exit 1: TypeError: fetch failed");
  // Green, amber, paused and a duty that never ran are no item.
  assert.equal(dutyFinding({ agent: portal, row: dutyRow([dutyRun(10, { lights: [lit("a", "green"), lit("b", "amber", "not measured")] })]) }), undefined);
  assert.equal(dutyFinding({ agent: portal, row: dutyRow([red], "paused") }), undefined);
  assert.equal(dutyFinding({ agent: portal, row: dutyRow([]) }), undefined);
  assert.deepEqual(dutyContext([dutyRun(0)]), ["11-22 21:00 KST no lights"]);
});

/**
 * A pi-host thread file with the tables the sweep reads: one task per [conversation, status, deferred handle id, background], and one entry
 * per [conversation, kind, timestamp, stop reason].
 */
function threadFile(folder: string, thread: string, tasks: readonly (readonly [number, string, string?, number?])[], entries: readonly (readonly [number, string, number, string?])[] = []): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${thread}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)");
  db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, background INTEGER NOT NULL, record TEXT NOT NULL)");
  const task = db.prepare("INSERT INTO tasks (conversation_id, kind, status, background, record) VALUES (?, ?, ?, ?, ?)");
  for (const [conversation, status, handle, background = 0] of tasks) {
    task.run(conversation, background ? "rlm.deliver" : "pi.generation", status, background,
      JSON.stringify(handle ? { state: { checkpoint: { phase: "poll", handle: { id: handle, data: { message: "waiting for an account slot" } } } } } : {}));
  }
  const entry = db.prepare("INSERT INTO entries (conversation_id, commit_seq, record) VALUES (?, 0, ?)");
  for (const [conversation, kind, at, stopReason] of entries) {
    entry.run(conversation, JSON.stringify({ kind, model: [{ role: kind === "pi.assistant" ? "assistant" : "user", timestamp: at, ...(stopReason ? { stopReason } : {}) }] }));
  }
  db.close();
  return file;
}

test("one rule says who waits for a model account: a turn asleep on pi-pool's slot, or in flight while pi-pool parks its tree (11-27, 07:27 to 12:07 KST)", async () => {
  const file = threadFile(dir, "rule", [[2, "terminal"], [3, "sleeping", "pi-pool-slot"], [3, "waiting", undefined, 1], [4, "running"], [5, "waiting", undefined, 1], [6, "sleeping", "pi-pool-turn"]]);
  assert.deepEqual([2, 3, 4, 5, 6].map(conversation => turnOf(file, conversation)), [undefined, "slot", "live", undefined, "live"],
    "a newer background delivery hides no slot wait and is no turn, and a wait for a working slot is no account wait");
  assert.equal(turnOf(join(dir, "missing.sqlite"), 1), undefined);
  assert.deepEqual([waitsForAccount("slot", false), waitsForAccount("live", true), waitsForAccount("live", false), waitsForAccount(undefined, true)], [true, true, false, false],
    "a conversation with no turn in flight never waits, however long its tree is parked");

  // Every tree also reads a dry-run slot on openai-codex, a provider it never asked, as each did on 11-28; only a reserved wait parks a tree.
  const who = (slotAt: number | null) => ({ code: 0, err: "", out: JSON.stringify({ providers: { anthropic: { wait: slotAt === null ? null : { account: "7bec9951", slot_at: slotAt / 1000, reserved: true } },
    "openai-codex": { wait: { account: "e5365eda", slot_at: (now + 3 * 86_400_000) / 1000, reserved: false } } } }) });
  const slots: Record<string, number | null> = { geonode: now + 20 * MIN, leftovers: now + 10 * MIN, polls: null, quiet: now - MIN };
  const asked: string[][] = [];
  const read = (async (threads: readonly { session: string | null; model: string | null }[]) => {
    asked.push(threads.map(t => t.session ?? ""));
    return { at: now, queue: who(null), config: who(null), threads: new Map(threads.map(t => [`${t.session}|`, { who: who(slots[t.session!.replace("pi-durable:", "")]!), ls: {}, at: now }])) };
  }) as unknown as Parameters<typeof parkedTrees>[2];
  assert.deepEqual([...await parkedTrees(["geonode", "leftovers", "polls", "geonode", "quiet"], now, read)].sort(), ["geonode", "leftovers"]);
  assert.deepEqual(asked, [["pi-durable:geonode", "pi-durable:leftovers", "pi-durable:polls", "pi-durable:quiet"]], "one pool read, one tree per thread");
  assert.equal((await parkedTrees(["geonode"], now, (async () => { throw new Error("pi-pool failed"); }) as unknown as Parameters<typeof parkedTrees>[2])).size, 0);

  const jobs = [job("geonode", "working"), job("quiet", "working")];
  assert.deepEqual(jobFindings(jobs, () => now - 5 * 60 * MIN, now, () => "pi-host task terminal", new Set(["t:geonode"])).map(i => i.sig), ["stuck:t:quiet"]);
});

test("a step whose job read idle while its subagents waited for a model account is no item (fable auditor p70 and three more, 11-28 22:31 KST)", () => {
  const auditor = { id: "ag_fable-auditor", name: "fable auditor", status: "working", thread: "ta" };
  const of = (name: string, conversation: number, status: string, parent?: number): Job => ({ id: `ta:${conversation}`, name, status, thread: "ta", conversation, createdAt: now - 102 * MIN,
    agent: { id: auditor.id, name: auditor.name }, ...(parent ? { parent: { id: `ta:${parent}` } } : {}) });
  const outreach = of("can outreach run on virev crm", 37343, "idle");
  const subs = [of("gtm-sends", 37429, "working", 37343), of("crm-contacts", 37440, "working", 37343)];
  const ended = subs.map(sub => ({ ...sub, status: "idle" }));
  const plan = [{ id: "p70", text: "Say whether our outreach can run on the product's own CRM", status: "doing", job: outreach.name }];
  // The job's own turn ended at 20:50 KST, and each subagent's turn slept on the account slot from 20:53 KST.
  const file = threadFile(dir, "ta", [[37343, "terminal"], [37429, "sleeping", "pi-pool-slot"], [37440, "sleeping", "pi-pool-slot"]]);
  const waiting = new Set(subs.filter(sub => waitsForAccount(turnOf(file, sub.conversation), false)).map(sub => sub.id));
  assert.deepEqual([...waiting], ["ta:37429", "ta:37440"]);
  assert.equal(waitsForAccount(turnOf(file, outreach.conversation), true), false, "the job itself has no turn in flight, so only its subagents wait");
  const last = () => now - 98 * MIN;
  const steps = (jobs: Job[], wait?: AgentWait) => {
    const read = stalledSteps({ agent: auditor, plan, todos: [], jobs, now, seen: {}, last, ...(wait ? { wait } : {}) });
    return [read.stalled.map(i => i.text), read.waiting];
  };
  assert.deepEqual(steps([outreach, ...subs], { job: each => waiting.has(each.id), thread: false }), [[], 1], "counted as waiting for an account, not listed");
  assert.deepEqual(steps([outreach, ...subs]), [[], 0], "a subagent that works moves its job's step");
  assert.deepEqual(steps([outreach, ...ended, of("deep", 37500, "sleeping", 37429)]), [[], 0], "at any depth below the job");
  assert.deepEqual(steps([outreach, ...ended]),
    [["fable auditor p70 doing, its job can outreach run on virev crm is idle, open 102 min+: Say whether our outreach can run on the product's own CRM"], 0],
    "a job whose subagents all ended stalls its step");
  assert.deepEqual(jobFindings(subs, last, now, undefined, waiting), [], "and the waiting subagents are no stuck jobs");
});

test("a step whose job sits on a box that is away waits on the box and is no item, and a step with an ended job or none still lists (5180 designer p20, 11-29 10:33 KST)", () => {
  // The owner's Mac slept from 06:13 KST; the job had worked when the link dropped, so GET /api/jobs gave it status away.
  const designer = { id: "ag_5180-designer", name: "5180 designer", status: "away", thread: "td" };
  const of = (name: string, conversation: number, status: string, parent?: number): Job => ({ id: `td:${conversation}`, name, status, thread: "td", conversation, createdAt: now - 840 * MIN,
    agent: { id: designer.id, name: designer.name }, ...(parent ? { parent: { id: `td:${parent}` } } : {}) });
  const home = of("5180 home after brand added", 8801, "away");
  const handed = [of("5180 brand rail", 8900, "idle"), of("rail-states", 8901, "away", 8900)];
  const ended = of("5180 empty states", 8950, "idle");
  const plan: PlanItem[] = [
    { id: "p20", text: "Fix Staging-line Home after a competitor brand is added", status: "doing", job: home.name },
    { id: "p21", text: "Draw the brand rail states", status: "doing", job: handed[0]!.name },
    { id: "p22", text: "Draw the empty states", status: "doing", job: ended.name },
    { id: "p23", text: "Pick the next screen", status: "todo" },
  ];
  const read = stalledSteps({ agent: designer, plan, todos: [], jobs: [home, ...handed, ended], now, seen: {}, last: () => now - 300 * MIN });
  assert.deepEqual([read.stalled.map(i => i.sig), read.away, read.waiting], [["step:ag_5180-designer/p22", "step:ag_5180-designer/p23"], 2, 0],
    "p20's job and the subagent of p21's job resume when the box answers; p22's job ended and p23 has none");
  const back = stalledSteps({ agent: designer, plan: [plan[0]!], todos: [], jobs: [{ ...home, status: "idle" }], now, seen: {}, last: () => now - 300 * MIN });
  assert.deepEqual([back.stalled.map(i => i.text), back.away],
    [["5180 designer p20 doing, its job 5180 home after brand added is idle, open 14 h+: Fix Staging-line Home after a competitor brand is added"], 0],
    "once the box answers, a job that reads idle stalls its step as before");
});

test("a step is no item while the agent's work thread waits for a model account in its own turn (enrichment researcher p1, 11-28 22:31 KST; vent p220, 11-29 00:50 KST)", () => {
  const researcher = { id: "ag_enrichment-researcher", name: "enrichment researcher", status: "working", thread: "te" };
  const first: PlanItem = { id: "p1", text: "Recommend what to do with the AI enrichment pipeline", status: "todo" };
  const steps = (agent: typeof researcher, plan: PlanItem[], jobs: Job[], wait?: AgentWait) => {
    const read = stalledSteps({ agent, plan, todos: [], jobs, now, seen: {}, last: () => now - 60 * MIN, ...(wait ? { wait } : {}) });
    return [read.stalled.map(i => i.sig), read.waiting];
  };
  const noJob = () => false;
  // Made at 22:07:13 KST; pi-pool parked its first turn at 22:07:51 KST, and a message from Crawler guy reached it while it waited.
  const file = threadFile(dir, "te", [[1, "sleeping", "pi-pool-slot"], [1, "waiting", undefined, 1]], [[1, "agent.message", now - 24 * MIN]]);
  const wait: AgentWait = { job: noJob, thread: waitsForAccount(turnOf(file, 1), false) };
  assert.equal(wait.thread, true);
  assert.deepEqual(steps(researcher, [first], [], wait), [[], 1], "the thread that would give the step a job has had no turn");
  assert.deepEqual(steps(researcher, [first], [], { job: noJob, thread: false }), [["step:ag_enrichment-researcher/p1"], 0], "a step with no job on a thread that does not wait is nobody's");

  // vent's p220: its wake went out at 00:45 KST, and the work thread's turn on that wake slept on the account slot at 00:50 KST.
  const vent = { id: "ag_vent", name: "vent", status: "working", thread: "tv" };
  const drop: Job = { id: "tv:45530", name: "drop vent count weight", status: "idle", thread: "tv", conversation: 45530, createdAt: now - 720 * MIN, agent: { id: vent.id, name: vent.name } };
  const p220: PlanItem = { id: "p220", text: "Remove the old vent.count weight once its rows age out", status: "blocked", job: drop.name };
  assert.deepEqual(steps(vent, [p220], [drop], { job: noJob, thread: true }), [[], 1]);
  assert.deepEqual(steps(vent, [p220], [drop], { job: noJob, thread: false }), [["step:ag_vent/p220"], 0]);
  assert.deepEqual(steps(vent, [p220], [{ ...drop, status: "working" }], { job: noJob, thread: true }), [[], 0], "a step its job moves is not counted as waiting");
});

/**
 * The 22:31 KST sweep of 11-28 through the real helper with --peek, while 1 of 42 Claude accounts took new work. It listed fable auditor's
 * p70 as "its job is idle" and enrichment researcher's p1 as "no job". In each, the turn that would move the step slept on pi-pool's
 * account slot. A duty job whose own turn ended reads working while its subagent waits (11-27), so its red duty is passed on.
 */
test("a sweep lists no step or job that waits for a model account and counts each in read (11-28 22:31 KST)", async () => {
  const live = Date.now();
  const made = live - 24 * MIN;
  const agentOf = (slug: string, name: string, thread: string) => ({ id: `ag_${slug}`, name, status: "working", thread, room: `dm_${slug}` });
  const [auditor, factory, researcher] = [agentOf("fable-auditor", "fable auditor", "ta"), agentOf("agent-factory", "agent factory", "tf"), agentOf("enrichment-researcher", "enrichment researcher", "te")];
  const jobOf = (owner: { id: string; name: string }, thread: string, conversation: number, name: string, status: string, parent?: string) =>
    ({ id: conversation === 1 ? thread : `${thread}:${conversation}`, name, status, thread, conversation, createdAt: live - 180 * MIN, agent: { id: owner.id, name: owner.name }, ...(parent ? { parent: { id: parent } } : {}) });
  const routes: Record<string, unknown> = {
    "/api/agents": [auditor, factory, researcher],
    "/api/jobs": [
      jobOf(auditor, "ta", 37343, "can outreach run on virev crm", "idle"), jobOf(auditor, "ta", 37429, "gtm-sends", "working", "ta:37343"),
      jobOf(factory, "tf", 310641, "his calls behind a read burst", "idle"), jobOf(factory, "tf", 310777, "burst-reads", "working", "tf:310641"),
      jobOf(factory, "td", 1, "Vendor bills stay inside plan duty 261126-061043", "working"), jobOf(factory, "td", 5, "vercel spend cut", "working", "td"),
      jobOf(factory, "tf", 400, "release walk", "working"),
    ],
    "/api/search/recent": { hits: [] },
    "/api/agents/ag_fable-auditor/board": { board: { todos: [], plan: [{ id: "p70", text: "Say whether our outreach can run on the product's own CRM", status: "doing", job: "can outreach run on virev crm" }] } },
    "/api/agents/ag_fable-auditor/duties": { duties: [] },
    "/api/agents/ag_agent-factory/board": { board: { todos: [], plan: [{ id: "p279", text: "Cut the slow Meilisearch answers", status: "doing", job: "his calls behind a read burst" }] } },
    "/api/agents/ag_agent-factory/duties": { duties: [dutyRow([
      dutyRun(0, { at: live - 27 * MIN, lights: [lit("search p90", "red", "1,305 ms", "at most 260 ms")], job: { id: "td", name: "Vendor bills stay inside plan duty 261126-061043" }, sent: true }),
      dutyRun(0, { at: live - 960 * MIN, lights: [lit("search p90", "red", "338 ms", "at most 260 ms")], job: { id: "td", name: "Vendor bills stay inside plan duty 261126-061043" } }),
    ])] },
    "/api/agents/ag_enrichment-researcher/board": { board: { todos: [], plan: [{ id: "p1", text: "Recommend what to do with the AI enrichment pipeline", status: "todo" }] } },
    "/api/agents/ag_enrichment-researcher/duties": { duties: [] },
  };
  const server = createServer((req, res) => {
    const body = routes[new URL(req.url ?? "/", "http://x").pathname];
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const work = mkdtempSync(join(tmpdir(), "fable-sweep-waits-"));
  try {
    const threads = join(work, "threads");
    const old = live - 98 * MIN;
    threadFile(threads, "ta", [[37343, "terminal"], [37429, "sleeping", "pi-pool-slot"]], [[37343, "pi.assistant", old], [37429, "pi.tool-result", old]]);
    threadFile(threads, "tf", [[310641, "terminal"], [310777, "sleeping", "pi-pool-slot"], [400, "terminal"]], [[310641, "pi.assistant", old], [310777, "pi.tool-result", old], [400, "pi.tool-result", old]]);
    threadFile(threads, "td", [[1, "terminal"], [5, "sleeping", "pi-pool-slot"]], [[1, "pi.assistant", old], [5, "pi.tool-result", old]]);
    threadFile(threads, "te", [[1, "sleeping", "pi-pool-slot"]], [[1, "agent.message", made]]);
    const out = join(work, "peek.json");
    await promisify(execFile)("node", ["--import", "tsx", "scripts/duties/fable-sweep.ts", "--agent", "ag_fable-auditor", "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      "--threads-dir", threads, "--data-dir", join(work, "data"), "--peek"], { cwd: join(dirname(fileURLToPath(import.meta.url)), "../.."), env: { ...process.env, OUTPUT_FILE: out } });
    const { read, items } = JSON.parse(readFileSync(out, "utf8")) as { read: Record<string, number>; items: (Item & { fresh: boolean })[] };
    assert.deepEqual(items.map(i => [i.sig, i.fresh, i.passedOn]).sort(), [
      ["duty:ag_agent-factory/d2", false, "its job Vendor bills stay inside plan duty 261126-061043 is working"],
      ["stuck:tf:400", true, undefined],
    ], "the three steps and the waiting jobs are no items; a quiet working job with no turn in flight still is");
    assert.deepEqual([read.poolWaits, read.stepPoolWaits], [4, 3], "two waiting subagents, the duty job above its waiting subagent and that subagent; p70, p279 and p1");
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
});

test("a step an open For you todo links, by its step field or by naming its id, is the owner's and not stalled (CRM developer VP p17, 11-28 07:30 KST)", () => {
  const crm = { id: "ag_crm-developer-vp", name: "CRM developer VP", status: "idle", thread: "tcrm" };
  const p17: PlanItem = { id: "p17", text: "Answer the 17 customer live chats that got no reply", status: "blocked", job: "support inbox" };
  const t8 = { id: "t8", text: "Send these 17 replies to customers?", done: false, from: "agent" as const, step: "p17" };
  const idle: Job = { id: "tcrm:5", name: "support inbox", status: "idle", thread: "tcrm", conversation: 5, createdAt: now - 2000 * MIN, agent: { id: crm.id, name: crm.name } };
  const steps = (todos: Parameters<typeof stalledSteps>[0]["todos"]) => stalledSteps({ agent: crm, plan: [p17], todos, jobs: [idle], now, seen: {}, last: () => now - 2000 * MIN }).stalled;
  assert.deepEqual(steps([t8]), [], "a step an open todo links is the owner's");
  assert.deepEqual(steps([{ id: "t8", text: "Send the p17 replies?", done: false, from: "agent" }]), [], "a todo that names the step's id links it too, as d9 reads it");
  assert.deepEqual(steps([{ ...t8, done: true }]).map(i => i.sig), ["step:ag_crm-developer-vp/p17"]);
});

/**
 * Two sweeps through the real helper, each given the sweep before it in STATE_FILE and LAST_RUNS_FILE. Crawler guy's d1 is red and its job
 * still works; its d2 is red and its job ended with a report; seo's d1 is red since over a day and its d2's helper failed.
 */
test("a sweep reads whether the sweep before it reached the DM, lists red duties by their job, and prints its lights first", async () => {
  const live = Date.now();
  const sweepAt = live - 180 * MIN;
  const auditor = { id: "ag_fable-auditor", name: "fable auditor", status: "idle", thread: "ta", room: "dm_fable-auditor" };
  const crawler = { id: "ag_crawler-guy", name: "Crawler guy", status: "idle", thread: "tc" };
  const red = (minutesAgo: number, job: string, extra: Partial<DutyRun> = {}) => dutyRun(0, { at: live - minutesAgo * MIN, lights: [lit("proxy kb per read", "red", 71, "at most 50")], job: { id: `j-${job}`, name: job }, ...extra });
  const row = (id: string, name: string, runs: DutyRun[]): DutyRow => ({ ...dutyRow(runs), duty: { ...dutyRow(runs).duty, id, name } });
  const routes: Record<string, unknown> = {
    "/api/agents": [auditor, crawler, { id: "ag_seo", name: "seo", status: "idle", thread: "ts" }],
    "/api/jobs": [{ id: "j-cost 1", name: "cost 1", status: "working", thread: "j-cost 1", conversation: 1, createdAt: live - 20 * MIN, agent: { id: crawler.id, name: crawler.name } }],
    "/api/search/recent": { hits: [] },
    "/api/agents/ag_crawler-guy/board": { board: { todos: [], plan: [] } },
    "/api/agents/ag_crawler-guy/duties": { duties: [row("d1", "Crawler read cost", [red(32, "cost 1"), red(200, "cost 0")]), row("d2", "GeoNode proxy use", [red(32, "proxy 1")])] },
    "/api/c/j-proxy 1/items": { items: [{ kind: "turn", sent: ["The month is at 212 GB; p50 cuts the census reads."] }] },
    "/api/agents/ag_seo/board": { board: { todos: [], plan: [] } },
    "/api/agents/ag_seo/duties": { duties: [
      row("d1", "Search traffic", [red(60, "t1"), red(1500, "t0")]), row("d2", "Area review", [dutyRun(0, { at: live - 60 * MIN, error: "exit 1: no valid JSON in OUTPUT_FILE", job: { id: "j-r", name: "review 1" } })]),
      row("d3", "Green", [dutyRun(0, { at: live - 60 * MIN, lights: [lit("x", "green")] })]),
    ] },
    "/api/agents/ag_fable-auditor/board": { board: null },
    "/api/agents/ag_fable-auditor/duties": { duties: [row("d1", "Everything at a glance", [red(10, "own")])] },
    "/api/c/dm_fable-auditor/items": { items: [{ id: "p1", at: sweepAt + 60 * MIN, author: { id: auditor.id, kind: "chat" }, text: "2 things" }] },
  };
  const server = createServer((req, res) => {
    const body = routes[decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname)];
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const work = mkdtempSync(join(tmpdir(), "fable-sweep-run-"));
  try {
    const appDir = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const [stateFile, lastRuns, out] = [join(work, "d1.state.json"), join(work, "last-runs.json"), join(work, "d1-run.json")];
    const lastSweep = { raised: { "duty:ag_seo/d1": sweepAt - 1500 * MIN, "duty:ag_seo/d2": sweepAt, "duty:ag_crawler-guy/d2": sweepAt }, seen: {}, lastRun: { at: sweepAt, fresh: 2, sigs: ["duty:ag_seo/d2", "duty:ag_crawler-guy/d2"] } };
    writeFileSync(lastRuns, JSON.stringify([dutyRun(0, { at: sweepAt - 400, job: { id: "j-sweep", name: "Everything at a glance duty", reported: true } })]));
    const sweep = async (extra: string[] = []) => {
      await promisify(execFile)("node", ["--import", "tsx", "scripts/duties/fable-sweep.ts", "--agent", "ag_fable-auditor", "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        "--threads-dir", join(work, "threads"), "--data-dir", join(work, "data"), ...extra], { cwd: appDir, env: { ...process.env, OUTPUT_FILE: out, STATE_FILE: stateFile, LAST_RUNS_FILE: lastRuns } });
      return JSON.parse(readFileSync(out, "utf8")) as { lights: Light[]; itemsFile: string; summary: string; lastSweep?: { fresh: number; report: string }; counts: Record<string, number>; read: Record<string, number>; items: (Item & { fresh: boolean })[] };
    };

    // The last sweep's job sent a report and the DM holds the post: the headline is green, and only what is new or a day old is fresh.
    const said = (...sent: string[]) => ({ items: [{ kind: "message", at: sweepAt - 400, text: "the brief" }, { kind: "turn", at: sweepAt + 30 * MIN, text: "", sent }] });
    routes["/api/c/j-sweep/items"] = said("2 things");
    writeFileSync(stateFile, JSON.stringify(lastSweep));
    const posted = await sweep();
    assert.deepEqual(Object.keys(posted).slice(0, 2), ["lights", "itemsFile"], "the lights come first, then the file the job reads");
    assert.deepEqual(parseLights(posted).map(each => [each.label, each.value, each.color]), [
      ["last sweep's report for his DM with no post", "0 reports", "green"], ["minutes since the sweep before", "180 min", "green"],
    ]);
    assert.equal(posted.lastSweep?.report, "posted");
    assert.deepEqual(posted.items.map(i => [i.sig, i.fresh, i.passedOn]).sort(), [
      ["duty:ag_crawler-guy/d1", false, "its job cost 1 is working"],
      ["duty:ag_crawler-guy/d2", false, undefined],
      ["duty:ag_seo/d1", true, undefined],
      ["duty:ag_seo/d2", false, undefined],
    ], "the auditor's own duty is no item, and seo d1 was last raised over a day ago");
    assert.deepEqual(posted.read, { agents: 3, posts: 0, jobs: 1, duties: 6, steps: 0, poolWaits: 0, stepPoolWaits: 0, stepBoxWaits: 0 }, "read counts each kind the sweep read");
    assert.deepEqual(posted.counts, { items_fresh: 1, items_open: 4, duty_off: 4 });
    const file = readFileSync(posted.itemsFile, "utf8");
    assert.match(file, /- \(passed on\) Crawler guy d1 "Crawler read cost" red: proxy kb per read 71 \(target at most 50\), 2 runs in a row/);
    assert.match(file, /- \(raised before\) Crawler guy d2 "GeoNode proxy use" red: .*\n(?:  - .*\n)*  - its job proxy 1 ended and reported: The month is at 212 GB; p50 cuts the census reads\./);
    assert.match(file, /- seo d1 "Search traffic" red: .*, 2 runs in a row/);
    assert.match(file, /- \(raised before\) seo d2 "Area review" helper failed: exit 1: no valid JSON in OUTPUT_FILE/);
    const kept = JSON.parse(readFileSync(stateFile, "utf8")) as typeof lastSweep;
    assert.deepEqual([kept.lastRun.fresh, kept.lastRun.sigs], [1, ["duty:ag_seo/d1"]]);

    // An item at his bar and no post: the job's report reached the work thread only, so the headline is red and its 2 items are fresh again.
    writeFileSync(stateFile, JSON.stringify(lastSweep));
    routes["/api/c/dm_fable-auditor/items"] = { items: [] };
    const unposted = await sweep();
    assert.deepEqual([unposted.lights[0]!.value, unposted.lights[0]!.color, unposted.counts.items_fresh], ["1 report", "red", 3]);
    assert.equal(unposted.lastSweep?.report, "unposted");
    assert.deepEqual(unposted.items.filter(i => i.fresh).map(i => i.sig).sort(), ["duty:ag_crawler-guy/d2", "duty:ag_seo/d1", "duty:ag_seo/d2"]);

    // The job reported with nothing at his bar and the DM holds no post: green, and the last sweep's items stay raised (c241).
    for (const sent of [["nothing to report"], []]) {
      routes["/api/c/j-sweep/items"] = said(...sent);
      writeFileSync(stateFile, JSON.stringify(lastSweep));
      const quiet = await sweep();
      assert.deepEqual([quiet.lights[0]!.value, quiet.lights[0]!.color, quiet.lastSweep?.report, quiet.counts.items_fresh], ["0 reports", "green", "nothing", 1]);
    }

    // What the job sent cannot be read: not measured, never green.
    delete routes["/api/c/j-sweep/items"];
    writeFileSync(stateFile, JSON.stringify(lastSweep));
    const unread = await sweep();
    assert.deepEqual([unread.lights[0]!.value, unread.lights[0]!.color, unread.lastSweep?.report], ["not measured", "amber", "unread"]);

    // While the job of the last sweep has sent nothing and still works the headline is amber, and a peek writes no state.
    routes["/api/c/j-sweep/items"] = { items: [{ kind: "message", at: sweepAt - 400, text: "the brief" }] };
    writeFileSync(stateFile, JSON.stringify(lastSweep));
    (routes["/api/jobs"] as unknown[]).push({ id: "j-sweep", name: "Everything at a glance duty", status: "working", thread: "j-sweep", conversation: 1, createdAt: sweepAt });
    writeFileSync(lastRuns, JSON.stringify([dutyRun(0, { at: sweepAt - 400, job: { id: "j-sweep", name: "Everything at a glance duty" } })]));
    const waiting = await sweep();
    assert.deepEqual(waiting.lights[0], { label: "last sweep's report for his DM with no post", value: "its job has sent nothing yet", target: "at most 0 reports", color: "amber" });
    writeFileSync(stateFile, JSON.stringify(lastSweep));
    const peek = await sweep(["--peek"]);
    assert.deepEqual(peek.items.filter(i => i.fresh).map(i => i.sig).sort(), ["duty:ag_crawler-guy/d2", "duty:ag_seo/d1", "duty:ag_seo/d2"], "a peek judges the last sweep's own items");
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), lastSweep);
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
});

/**
 * The 11-28 case through the real helper with --peek: the sweep flagged agent factory for the Fable 5.2 the owner had set from his page at
 * 19:19 KST. The server says who set an agent's current model (`AgentSummary.modelSet`), and only a Fable agent with no owner record is an item.
 */
test("a Fable work thread the owner set himself is no item, and one an agent or a job set still is (agent factory, 11-28 19:19 KST)", async () => {
  const fable = { provider: "anthropic", id: "claude-fable-5-2", label: "Fable 5.2" };
  const one = (slug: string, extra: Record<string, unknown> = {}) => ({ id: `ag_${slug}`, name: slug, status: "idle", thread: `t-${slug}`, room: `dm_${slug}`, model: fable, ...extra });
  const routes: Record<string, unknown> = {
    "/api/agents": [
      one("fable-auditor"), one("agent-factory", { modelSet: { by: "owner", at: Date.parse("2026-11-28T10:19:17Z") } }), one("vent"),
      one("seo", { model: { provider: "anthropic", id: "claude-opus-5-5", label: "Opus 5.5" } }),
    ],
    "/api/jobs": [], "/api/search/recent": { hits: [] },
  };
  const server = createServer((req, res) => {
    const body = routes[new URL(req.url ?? "/", "http://x").pathname];
    res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" }).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const work = mkdtempSync(join(tmpdir(), "fable-sweep-model-"));
  try {
    const out = join(work, "peek.json");
    await promisify(execFile)("node", ["--import", "tsx", "scripts/duties/fable-sweep.ts", "--agent", "ag_fable-auditor", "--server", `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      "--threads-dir", join(work, "threads"), "--data-dir", join(work, "data"), "--peek"], { cwd: join(dirname(fileURLToPath(import.meta.url)), "../.."), env: { ...process.env, OUTPUT_FILE: out } });
    const { items } = JSON.parse(readFileSync(out, "utf8")) as { items: Item[] };
    assert.deepEqual(items.filter(item => item.kind === "model_off").map(item => [item.sig, item.agent]), [["model:ag_vent/claude-fable-5-2", "vent"]]);
  } finally {
    server.close();
    rmSync(work, { recursive: true, force: true });
  }
});
