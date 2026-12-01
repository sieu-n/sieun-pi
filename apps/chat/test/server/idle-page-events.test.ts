/**
 * What a page that watches no room gets while an agent with jobs works: only the rows its lists show, each when it changes. On 11-30 such
 * a page on live :5184 got 7,960 events and 3.35 MB of JSON a minute after its hello with nobody typing: 1.72 MB of `jobs` events, a
 * thread's whole job tree at each change, which no page read, and 7,103 `status` events, 99% of them the status the page held, since
 * pi-host sends one at each wake it sets (~/work/p466-mac-memory/socket-events). On the owner's Mac the page held 370 to 816 MB in its
 * first hour.
 *
 * Here frontend bro's work thread holds 150 ended jobs and a running one, a second page watches it as his pages watch each agent's work
 * thread, and the thread works for ROUNDS list reads: an entry lands, pi-host sets WAKES wakes, and the list is read.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/idle-page-events.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread, TreeNode } from "../../server/host/types.ts";
import type { PageEventsReport } from "../../server/page-events.ts";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

const ENDED_JOBS = 150;
const RUNNING_JOBS = 1;
const ROUNDS = 10;
const WAKES = 20;
/**
 * The events a list read of the working thread sends the idle page: the thread's conversation row and its agent's card, whose time and
 * preview moved, and one `times` event for the running job, whose job row and conversation row carry the thread's time and changed
 * nothing else (test/server/row-times.test.ts). With a status at each wake, as before the fix, a read sends WAKES more.
 */
const EVENTS_PER_READ = 3;
/** The most JSON text one such read may send, in characters: the two rows and the time came to 1,443; with the job's two rows whole they came to 2,302. */
const CHARS_PER_READ = 2_000;
/**
 * The most list reads that send the thread's rows: the server's own 2 s read can fall between a round's entry and its wakes, which move
 * the thread's time again, so a round's rows go out at most twice. Six runs sent them 9 to 11 times.
 */
const READS = ROUNDS * 2;

let s: Running;
let host: FixtureHost;
let watcher: LiveClient;
let idle: LiveClient;
let jobs: TreeNode[];

const thread = () => host.threadsById.get(ids.frontend)!;
/** What pi-host does at each wake it sets for the thread: the row takes the status and each watcher hears it. */
const setStatus = (status: DurableThread["status"]): void => host["setStatus"](thread(), status);
const report = (): Promise<PageEventsReport> => s.get<PageEventsReport>("/api/debug/events");

/** The events the idle page got after `from`, once it holds every event the server says it sent every page. */
async function idleEvents(from: { socket: number; server: PageEventsReport }): Promise<{ events: LiveEvent[]; server: PageEventsReport }> {
  const server = await report();
  const sent = server.total.events - from.server.total.events;
  await until(async () => idle.events.length - from.socket, got => got >= sent);
  return { events: idle.events.slice(from.socket), server };
}

const mark = async () => ({ socket: idle.events.length, server: await report() });
const chars = (events: readonly LiveEvent[]): number => events.reduce((sum, event) => sum + JSON.stringify(event).length, 0);
const kinds = (events: readonly LiveEvent[]): string => {
  const count = new Map<string, number>();
  for (const event of events) count.set(event.type, (count.get(event.type) ?? 0) + 1);
  return [...count].map(([type, n]) => `${n} ${type}`).join(", ");
};

before(async () => {
  s = await start();
  host = s.host as FixtureHost;
  const at = Date.now();
  for (let i = 0; i < ENDED_JOBS; i++) host.addChild(thread(), 1, `ended job ${i}`, at - 60_000 + i);
  jobs = Array.from({ length: RUNNING_JOBS }, (_, i) => host.addChild(thread(), 1, `running job ${i}`, at - 1_000 + i, "running"));
  watcher = await s.live();
  watcher.watch(ids.frontend);
  await watcher.waitFor(e => e.type === "status" && e.conversation === ids.frontend);
  setStatus("running");
  await s.app.threads.poll();
  // As a page opens its socket (web/src/lib/api/live.svelte.ts).
  idle = await s.live("?sidebar=rows&times=ids");
  await idle.waitFor(e => e.type === "hello");
  // The count starts once the server's start and this setup send nothing more: the seeded agents' rooms settle at the first list reads, and
  // the sidebar goes out 150 ms after the change that moved it.
  let sent = -1;
  await until(async () => {
    await s.app.threads.poll();
    await new Promise(resolve => setTimeout(resolve, 400));
    const before = sent;
    sent = (await report()).total.events;
    return sent === before;
  }, quiet => quiet);
});
after(async () => {
  watcher.close();
  idle.close();
  await s.close();
});

test("a working agent with jobs sends an idle page its changed rows and nothing else", async () => {
  const from = await mark();
  for (let round = 0; round < ROUNDS; round++) {
    host.append(thread(), 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: `Step ${round} of the relay check.` }], provider: "anthropic", model: "claude-opus-5-5", usage: { input: 40, output: 8, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now() }] });
    for (let wake = 0; wake < WAKES; wake++) setStatus("running");
    await s.app.threads.poll();
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  const { events: all, server } = await idleEvents(from);
  // The skill scan a server runs at its start sends one `skills` event when it ends, which may fall in these reads.
  const events = all.filter(e => e.type !== "skills");
  const summary = `${events.length} events, ${chars(events)} characters in ${ROUNDS} rounds: ${kinds(events)}`;
  console.log(`idle page: ${summary}`);

  assert.ok(!events.some(e => (e.type as string) === "jobs"), `no page reads a thread's whole job tree from the socket: ${summary}`);
  assert.deepEqual(events.flatMap(e => (e.type === "job" ? [e.job.name] : [])), [], `a running job whose time alone moved sends no whole row: ${summary}`);
  const statuses = events.filter((e): e is Extract<LiveEvent, { type: "status" }> => e.type === "status");
  assert.deepEqual(statuses.map(e => `${e.conversation} ${e.status}`), [], "the thread worked the whole time, so no status changed");
  // The page that watches the thread still gets each step as it lands, which its open view draws.
  await watcher.waitFor(e => e.type === "items" && e.conversation === ids.frontend && JSON.stringify(e.items).includes(`Step ${ROUNDS - 1} of the relay check.`));
  assert.ok(events.length <= READS * EVENTS_PER_READ, `at most ${EVENTS_PER_READ} events a list read, ${READS * EVENTS_PER_READ} in all: ${summary}`);
  assert.ok(chars(events) <= READS * CHARS_PER_READ, `at most ${CHARS_PER_READ} characters a list read, ${READS * CHARS_PER_READ} in all: ${summary}`);

  // The server's own count, which GET /api/debug/events answers on the live box, is what the idle page got.
  assert.equal(server.total.events - from.server.total.events, all.length);
  // Each of the server's two totals is rounded to 0.1 KB.
  assert.ok(Math.abs(server.total.kb - from.server.total.kb - chars(all) / 1000) <= 0.11, `${server.total.kb - from.server.total.kb} KB by the server's count, ${chars(all)} characters on the socket`);
  assert.ok(server.byType.every(row => row.type !== "jobs"));
});

test("a status goes out once when it changes, to the idle page too", async () => {
  const from = await mark();
  const watching = watcher.events.length;
  setStatus("sleeping");
  setStatus("sleeping");
  setStatus("running");
  setStatus("running");
  jobs[0]!.status = "idle";
  setStatus("idle");
  setStatus("idle");
  await s.app.threads.poll();
  // A list read that began before the job ended still lists it running, so its row may come with the read after.
  await idle.waitFor(e => idle.events.indexOf(e) >= from.socket && e.type === "job" && e.job.name === "running job 0" && e.job.status === "idle");
  await s.app.threads.poll();
  const { events } = await idleEvents(from);
  const statusesOf = (list: readonly LiveEvent[]) => list.flatMap(e => (e.type === "status" && e.conversation === ids.frontend ? [e.status] : []));
  assert.deepEqual(statusesOf(events), ["sleeping", "working", "idle"], "each change reaches the page that watches nothing, once");
  await watcher.waitFor(e => watcher.events.indexOf(e) >= watching && e.type === "status" && e.conversation === ids.frontend && e.status === "idle");
  assert.deepEqual(statusesOf(watcher.events.slice(watching)), ["sleeping", "working", "idle"], "and the page that watches the thread");
  const ended = events.flatMap(e => (e.type === "job" ? [`${e.job.name} ${e.job.status}`] : []));
  assert.deepEqual(ended, ["running job 0 idle"], "the one job that ended sends its row once");
});

test("a page that starts to watch gets the status in its answer, and the next change reaches every page", async () => {
  const late = await s.live();
  late.watch(ids.frontend);
  const answer = await late.waitFor(e => e.type === "status" && e.conversation === ids.frontend);
  assert.equal(answer.type === "status" && answer.status, "idle");
  const from = await mark();
  setStatus("running");
  const { events } = await idleEvents(from);
  assert.deepEqual(events.flatMap(e => (e.type === "status" && e.conversation === ids.frontend ? [e.status] : [])), ["working"]);
  await late.waitFor(e => e.type === "status" && e.conversation === ids.frontend && e.status === "working");
  late.close();
});
