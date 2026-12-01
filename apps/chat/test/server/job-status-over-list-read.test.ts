/**
 * A job's run start or end that came while a thread list read was on its way is newer than the tree that read brings. On 12-01 a
 * read-only listen on live :5184 saw the late tree win 9 times in 952 s: a job's run ended, its row said working again 215 to 342 ms
 * after the idle status event, and the next list read put it back 0.9 to 3.2 s later (~/work/p445-agents-reds/flips/README.md,
 * after3-short-rows.txt). The tests hold one list read's tree and start or end the job's run meanwhile.
 * With that fixed, 6 more rows on 12-01 from 11:43Z said working 13 to 540 ms after their idle status event: the read had taken their
 * thread's tree already and was still reading other threads' trees (after4-short-rows.txt). The last test holds a read there.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/job-status-over-list-read.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread, TreeNode } from "../../server/host/types.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
let live: LiveClient;
let host: FixtureHost;
let agent: AgentSummary;
let job: TreeNode;
let jobId: string;

const fake = () => host.threadsById.get(agent.thread)!;
/** What pi-host does to the thread's row when a run of any of its conversations starts or ends. */
const setRow = (status: DurableThread["status"]): void => host["setStatus"](fake(), status);
/** What pi-host does when the job's run starts or ends: the tree node takes the status and the conversation's watchers get the event. */
function setRun(status: TreeNode["status"]): void {
  fake().nodes.find(node => node.id === job.id)!.status = status;
  host["emit"](fake(), { type: "events", conversation: job.id, events: [{ type: status === "running" ? "run_start" : "run_end", inputs: [] }] } as never);
}

before(async () => {
  s = await start();
  host = s.host as FixtureHost;
  live = await s.live();
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: "job tree order" });
  assert.equal(made.status, 200);
  agent = made.body;
  job = host.addChild(fake(), 1, "sort the notes", Date.now(), "running");
  jobId = `${agent.thread}:${job.id}`;
  setRow("running");
  await s.app.threads.poll();
  // pi-host sends a conversation's run events only to a server that watches it, as a page that shows the job makes the server do.
  live.watch(jobId);
  await live.waitFor(e => e.type === "status" && e.conversation === jobId);
});
after(async () => {
  live.close();
  await s.close();
});

/**
 * Starts a thread list read whose tree of the agent's thread, the nodes as they are when the read asks, comes only when `land` is
 * called. `asked` resolves once the read has taken the nodes, so a change made after it is one the read does not hold.
 */
function heldTree(): { asked: Promise<void>; land: () => Promise<void> } {
  const read = host.tree.bind(host);
  let answer!: () => void;
  const held = new Promise<void>(done => (answer = done));
  let took!: () => void;
  const asked = new Promise<void>(done => (took = done));
  host.tree = async id => {
    if (id !== agent.thread) return read(id);
    host.tree = read;
    const nodes = await read(id);
    took();
    await held;
    return nodes;
  };
  const landed = s.app.threads.poll();
  return { asked, land: () => (answer(), landed) };
}

const listed = async (): Promise<string | undefined> => (await s.get<{ id: string; status: string }[]>(`/api/threads/${agent.thread}/jobs`)).find(row => row.id === jobId)?.status;

/**
 * Resolves with the count of events once the socket has brought every event the server sent before now. The server answers a new watch
 * with the room's status, after every event it sent this socket before, and gives a watch it already holds no answer, so each call
 * watches the room of an agent made for it. Call it only while no list read is held, since making an agent waits for the read.
 */
async function eventsSoFar(): Promise<number> {
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: `barrier ${live.events.length}` });
  assert.equal(made.status, 200);
  const room = made.body.room!;
  live.watch(room);
  await live.waitFor(e => e.type === "status" && e.conversation === room);
  return live.events.length;
}

const rows = (from: number, to: number): string[] =>
  live.events.slice(from, to).filter((e): e is Extract<LiveEvent, { type: "job" }> => e.type === "job" && e.job.id === jobId).map(e => e.job.status);

test("a job whose run ended while a list read's tree was on its way stays idle when the read lands", async () => {
  assert.equal(await listed(), "working");
  const read = heldTree();
  await read.asked;
  // Every earlier change of the job was awaited on this socket, so what comes from here on is new.
  const from = live.events.length;
  setRun("idle");
  setRow("idle");
  await live.waitFor(e => live.events.indexOf(e) >= from && e.type === "status" && e.conversation === jobId && e.status === "idle");
  await read.land();
  assert.equal(await listed(), "idle", "the list read's tree said running, and the run's end after it said idle");
  assert.deepEqual(rows(from, await eventsSoFar()).filter(status => status === "working"), [], "no job row says working after the run ended");
  await s.app.threads.poll();
  assert.equal(await listed(), "idle");
});

test("a job whose run started while a list read's tree was on its way reads working when the read lands", async () => {
  await s.app.threads.poll();
  assert.equal(await listed(), "idle");
  // The row runs before the conversation's run does, as pi-host marks a thread active when it admits the input.
  setRow("running");
  const read = heldTree();
  await read.asked;
  // Every earlier change of the job was awaited on this socket, so what comes from here on is new.
  const from = live.events.length;
  setRun("running");
  await live.waitFor(e => live.events.indexOf(e) >= from && e.type === "status" && e.conversation === jobId && e.status === "working");
  await read.land();
  assert.equal(await listed(), "working", "the list read's tree said idle, and the run's start after it said running");
  assert.deepEqual(rows(from, await eventsSoFar()).filter(status => status !== "working"), [], "no job row says idle after the run started");
  await s.app.threads.poll();
  assert.equal(await listed(), "working");
});

test("a list read that began after a job's run event brings its own tree", async () => {
  assert.equal(await listed(), "working");
  // Every earlier change of the job was awaited on this socket, so what comes from here on is new.
  const from = live.events.length;
  setRun("idle");
  await live.waitFor(e => live.events.indexOf(e) >= from && e.type === "status" && e.conversation === jobId && e.status === "idle");
  // The node runs again with no event, as a run whose start this server's watch missed.
  fake().nodes.find(node => node.id === job.id)!.status = "running";
  await s.app.threads.poll();
  assert.equal(await listed(), "working", "a read that began after the event is newer than the event");
  fake().nodes.find(node => node.id === job.id)!.status = "idle";
  setRow("idle");
  await s.app.threads.poll();
  assert.equal(await listed(), "idle");
});

test("a job whose run ended after a list read took its thread's tree, while the read took another thread's, stays idle when the read lands", async () => {
  // Two threads with a running, watched job each. The read takes the tree of whichever it lists first and is held at the other's.
  const pair: { thread: ReturnType<typeof fake>; node: TreeNode; id: string }[] = [];
  for (const name of ["tree read first", "tree read second"]) {
    const made = await s.send<AgentSummary>("POST", "/api/agents", { name });
    assert.equal(made.status, 200);
    const thread = host.threadsById.get(made.body.thread)!;
    const node = host.addChild(thread, 1, "read the batch", Date.now(), "running");
    host["setStatus"](thread, "running");
    pair.push({ thread, node, id: `${made.body.thread}:${node.id}` });
  }
  await s.app.threads.poll();
  for (const one of pair) {
    live.watch(one.id);
    await live.waitFor(e => e.type === "status" && e.conversation === one.id);
  }
  // Each row moves, as a thread's row does on live while its other jobs work, so the read sends each running job's row again.
  for (const one of pair) host["setStatus"](one.thread, "running");
  const read = host.tree.bind(host);
  let first: (typeof pair)[number] | undefined;
  let answer!: () => void;
  const held = new Promise<void>(done => (answer = done));
  let took!: () => void;
  const asked = new Promise<void>(done => (took = done));
  host.tree = async id => {
    const one = pair.find(each => each.thread.row.id === id);
    if (!one) return read(id);
    if (!first) {
      first = one;
      return read(id);
    }
    host.tree = read;
    const nodes = await read(id);
    took();
    await held;
    return nodes;
  };
  const landed = s.app.threads.poll();
  await asked;
  const ended = first!;
  const from = live.events.length;
  ended.thread.nodes.find(node => node.id === ended.node.id)!.status = "idle";
  host["emit"](ended.thread, { type: "events", conversation: ended.node.id, events: [{ type: "run_end", inputs: [] }] } as never);
  await live.waitFor(e => live.events.indexOf(e) >= from && e.type === "status" && e.conversation === ended.id && e.status === "idle");
  answer();
  await landed;
  const status = (await s.get<{ id: string; status: string }[]>(`/api/threads/${ended.thread.row.id}/jobs`)).find(row => row.id === ended.id)?.status;
  assert.equal(status, "idle", "the read took the tree while the run was on, and the run's end after it said idle");
  const sent = live.events.slice(from, await eventsSoFar()).filter((e): e is Extract<LiveEvent, { type: "job" }> => e.type === "job" && e.job.id === ended.id).map(e => e.job.status);
  assert.deepEqual(sent.filter(each => each === "working"), [], "no job row says working after the run ended");
});
