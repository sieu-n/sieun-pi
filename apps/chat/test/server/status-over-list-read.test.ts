/**
 * A status event that came while a thread list read was on its way is newer than the row that read brings. On 11-29 a read-only listen
 * on live :5184 saw the late row win 3 times in 952 s: product analytics bot's and fable auditor's run ended, a card that said working
 * came 172 to 1,088 ms after the idle status event, and the next list read put it back to idle 1.0 to 1.2 s later
 * (~/work/p445-agents-reds/flips/README.md). The tests hold one list read's answer and change the run's status meanwhile.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/status-over-list-read.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread } from "../../server/host/types.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

let s: Running;
let live: LiveClient;
let host: FixtureHost;
let agent: AgentSummary;
let room: string;

before(async () => {
  s = await start();
  host = s.host as FixtureHost;
  live = await s.live();
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: "list read order" });
  assert.equal(made.status, 200);
  agent = made.body;
  assert.ok(agent.room, "a new agent has its DM room");
  room = agent.room;
  // pi-host sends a thread's status only to a server that watches it, as each page makes the server do for every agent's work thread.
  live.watch(agent.thread);
  await live.waitFor(e => e.type === "status" && e.conversation === agent.thread);
});
after(async () => {
  live.close();
  await s.close();
});

/** What pi-host does when a run starts or ends: the row takes the status and each watcher hears of it. */
const setStatus = (status: DurableThread["status"]): void => host["setStatus"](host.threadsById.get(agent.thread)!, status);

/**
 * Starts a thread list read whose answer, the rows as they are now, comes only when `land` is called. The caller awaits the read
 * before it and nothing else since, so no other read is on its way and the 2 s poll joins this one.
 */
function heldRead(): { land: () => Promise<void> } {
  const read = host.threads.bind(host);
  let answer!: () => void;
  const held = new Promise<void>(done => (answer = done));
  host.threads = async opts => {
    host.threads = read;
    const rows = await read(opts);
    await held;
    return rows;
  };
  const landed = s.app.threads.poll();
  return { land: () => (answer(), landed) };
}

const listed = async (): Promise<AgentSummary["status"] | undefined> => (await s.get<AgentSummary[]>("/api/agents")).find(a => a.id === agent.id)?.status;

/** Resolves with the count of events once the socket has brought every event the server sent before now. */
async function eventsSoFar(): Promise<number> {
  const mark = live.events.length;
  // The server answers a watch with the room's status, after every event it sent this socket before.
  live.watch(room);
  await live.waitFor(e => live.events.indexOf(e) >= mark && e.type === "status" && e.conversation === room);
  return live.events.length;
}

const cards = (from: number, to: number): AgentSummary["status"][] =>
  live.events.slice(from, to).filter((e): e is Extract<LiveEvent, { type: "agent" }> => e.type === "agent" && e.agent.id === agent.id).map(e => e.agent.status);

test("a run that ended while a list read was on its way stays idle when the read lands", async () => {
  assert.equal(await listed(), "idle");
  await s.app.threads.poll();
  setStatus("running");
  const read = heldRead();
  const from = await eventsSoFar();
  setStatus("idle");
  await read.land();
  assert.equal(await listed(), "idle", "the list read's row said running, and the status event after it said idle");
  assert.deepEqual(cards(from, await eventsSoFar()).filter(status => status === "working"), [], "no card says working after the run ended");
  await s.app.threads.poll();
  assert.equal(await listed(), "idle");
});

test("a run that started while a list read was on its way reads working when the read lands", async () => {
  assert.equal(await listed(), "idle");
  await s.app.threads.poll();
  const read = heldRead();
  setStatus("running");
  await read.land();
  assert.equal(await listed(), "working", "the list read's row said idle, and the status event after it said running");
  setStatus("idle");
  await s.app.threads.poll();
  assert.equal(await listed(), "idle", "a read that began after the last status event brings the row as it is");
});

test("a list read that began after a status event brings its own row", async () => {
  setStatus("running");
  // The row changes with no event, as a status the server heard nothing of: a watch that dropped, or a box that came back.
  host.threadsById.get(agent.thread)!.row.status = "idle";
  await s.app.threads.poll();
  await s.app.threads.poll();
  assert.equal(await listed(), "idle", "an older status event does not hold a newer row back");
});
