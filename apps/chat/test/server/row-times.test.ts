/**
 * A row whose time alone moved reaches a page as its id under the new time. A running job carries its thread's time (threads.ts
 * `jobTime`), so each entry any conversation of a thread writes moves the time of every running job of it, on its job row and on its
 * conversation row, and of its agent's card. Until 12-01 each such row went to every page whole: in 120 s on live :5184, 654 of 762
 * `job` events, 693 of 963 `conversation` events and 86 of 133 `agent` events differed from the row before only in the time, about 890
 * of the 1,174 KB the three types sent (~/work/p466-mac-memory/times-event/before-row-diffs.json). The page parsed each one and built its
 * lists of 6,128 jobs and 6,647 conversations again for each burst, on a Mac where the page held 370 to 816 MB in its first hour.
 *
 * Here frontend bro's work thread holds RUNNING_JOBS running jobs. One socket asks for times (`?times=ids`, as
 * web/src/lib/api/live.svelte.ts does) and one does not, as a page loaded before 12-01, and neither watches a room. The test puts what
 * each gets on the lists of its hello the way stores.svelte.ts does, and compares the two pages with each other and with what the server
 * answers: `GET /api/agents`, `GET /api/jobs` and a fresh hello's conversations.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/row-times.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { DurableThread, EntryRecord, TreeNode } from "../../server/host/types.ts";
import type { PageEventsReport } from "../../server/page-events.ts";
import { Burst } from "../../web/src/lib/api/list-burst.ts";
import { untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { timeOnto, withTime } from "../../web/src/lib/api/shared/row-times.ts";
import type { AgentSummary, ConversationSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

const RUNNING_JOBS = 8;
/** The entries a running job writes in the size test, each followed by a list read. */
const WRITES = 12;
/**
 * The most text the writes may send a page that asked for times, as a multiple of WRITES `times` events that each name the agent, its
 * work thread and the running jobs. Each write moves one time, so it sends one such event; the same rows whole came to 20 times that.
 */
const EVENT_TIMES = 2;

type Hello = Extract<LiveEvent, { type: "hello" }>;
type Times = Extract<LiveEvent, { type: "times" }>;

const newestFirst = (a: AgentSummary, b: AgentSummary): number => b.updatedAt - a.updatedAt;
const byId = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map(row => [row.id, row]));
const chars = (events: readonly LiveEvent[]): number => events.reduce((sum, event) => sum + JSON.stringify(event).length, 0);
const kinds = (events: readonly LiveEvent[]): string => {
  const count = new Map<string, number>();
  for (const event of events) count.set(event.type, (count.get(event.type) ?? 0) + 1);
  return [...count].map(([type, n]) => `${n} ${type}`).join(", ") || "none";
};
/** The Agents grid: newest activity first, then by name (web/src/pages/agents/agents-model.ts `agentsShown`). */
const agentsShown = (list: readonly AgentSummary[]): AgentSummary[] => list.filter(agent => !agent.archived).sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
/** Cmd K's Recent activity and the search In picker: newest activity first (web/src/pages/search/search-model.ts). */
const recent = (list: readonly ConversationSummary[]): string[] => [...list].sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? -1 : 1)).map(row => row.id);
/** The order of `GET /api/jobs`, with rows of one time by id, since a thread's running jobs share theirs. */
const newestJobs = (list: readonly AgentSummary[]): string[] => [...list].sort((a, b) => newestFirst(a, b) || (a.id < b.id ? -1 : 1)).map(row => row.id);

/** The three lists a page holds, built from its socket's events as stores.svelte.ts `Global` builds them. */
class Page {
  agents: AgentSummary[] = [];
  jobs: AgentSummary[] = [];
  conversations: ConversationSummary[] = [];
  private taken = 0;
  private ready = false;
  private parts: { hello: Hello; left: number } | undefined;
  private readonly jobBurst = new Burst<AgentSummary>("first");
  private readonly conversationBurst = new Burst<ConversationSummary>("last");

  constructor(readonly socket: LiveClient) {}

  private lists(hello: Hello): void {
    // The hello's lists are newer than any row an event before it brought (stores.svelte.ts `takeLists`).
    this.jobBurst.clear();
    this.conversationBurst.clear();
    this.jobs = untimed("jobs", hello.jobs, hello.times).sort(newestFirst);
    this.conversations = untimed("conversations", hello.conversations, hello.times);
    this.ready = true;
  }

  /** Puts the socket's new events on the lists, one build of the lists for all of them, and answers the events. */
  take(): LiveEvent[] {
    const events = this.socket.events.slice(this.taken);
    this.taken = this.socket.events.length;
    let jobsById = byId(this.jobs);
    let conversationsById = byId(this.conversations);
    // The page's index follows its lists (indexed-list.svelte.ts), so a row or a time right behind a hello finds the hello's rows. Until
    // 12-06 these maps stayed the ones made before the hello: with a board tick in before(), the check-ins' rows came behind the hello in
    // one take, went in as new rows a second time, and a time for a held job found no row, which read as a row the page had lost.
    const taken = (hello: Hello): void => {
      this.lists(hello);
      jobsById = byId(this.jobs);
      conversationsById = byId(this.conversations);
    };
    for (const event of events) {
      if (event.type === "hello") {
        this.agents = event.agents;
        this.parts = event.parts ? { hello: { ...event, jobs: [...event.jobs], conversations: [...event.conversations] }, left: event.parts } : undefined;
        if (!this.parts) taken(event);
      } else if (event.type === "list_part" && this.parts) {
        this.parts.hello.jobs.push(...event.jobs);
        this.parts.hello.conversations.push(...event.conversations);
        if (--this.parts.left === 0) taken(this.parts.hello);
      } else if (event.type === "agent") this.agents = this.agents.some(a => a.id === event.agent.id) ? this.agents.map(a => (a.id === event.agent.id ? event.agent : a)) : [event.agent, ...this.agents];
      else if (event.type === "agent_removed") this.agents = this.agents.filter(a => a.id !== event.id);
      else if (event.type === "job") this.jobBurst.put(event.job, jobsById);
      else if (event.type === "job_removed") this.jobBurst.remove(event.id);
      else if (event.type === "conversation") this.conversationBurst.put(event.conversation, conversationsById);
      else if (event.type === "times") {
        this.agents = withTime(this.agents, event);
        if (!this.ready) continue;
        timeOnto(this.jobBurst, jobsById, "updatedAt", event);
        timeOnto(this.conversationBurst, conversationsById, "lastActivityAt", event);
      }
    }
    this.jobs = this.jobBurst.apply(this.jobs);
    this.conversations = this.conversationBurst.apply(this.conversations);
    return events;
  }
}

let s: Running;
let host: FixtureHost;
/** A page that asked for times, and one that did not. */
let page: Page;
let old: Page;
let running: TreeNode[];

const thread = () => host.threadsById.get(ids.frontend)!;
const report = (): Promise<PageEventsReport> => s.get<PageEventsReport>("/api/debug/events");
const setStatus = (status: DurableThread["status"]): void => host["setStatus"](thread(), status);
/** An answer of one of the thread's conversations, which moves the thread's time and, on a job's conversation, nothing else of a row. */
const write = (conversation: number, text: string): EntryRecord => host.append(thread(), conversation, {
  kind: "pi.assistant",
  model: [{ role: "assistant", content: [{ type: "text", text }], provider: "anthropic", model: "claude-opus-5-5", usage: { input: 40, output: 8, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now() }],
});

/** A fresh socket's whole hello, as a page that loads now gets it. */
async function freshHello(): Promise<Page> {
  const socket = await s.live();
  const fresh = new Page(socket);
  await until(async () => (fresh.take(), fresh), now => now.conversations.length > 0);
  socket.close();
  return fresh;
}

/**
 * Reads the list until the server has sent nothing more for 400 ms and both sockets hold what it sent, then answers the events each
 * page took. The sidebar goes out 150 ms after the change that moved it.
 */
async function settled(): Promise<{ page: LiveEvent[]; old: LiveEvent[] }> {
  const got = { page: [] as LiveEvent[], old: [] as LiveEvent[] };
  let seen = "";
  await until(async () => {
    await s.app.threads.poll();
    await new Promise(resolve => setTimeout(resolve, 400));
    const before = seen;
    seen = `${(await report()).total.events} ${page.socket.events.length} ${old.socket.events.length}`;
    return seen === before;
  }, quiet => quiet);
  got.page.push(...page.take());
  got.old.push(...old.take());
  return got;
}

/** The page that asked for times holds the rows the other page holds, in its order, and both hold what the server answers. */
async function same(what: string): Promise<void> {
  assert.deepEqual(page.agents, old.agents, `${what}: agents, as if each row had come whole`);
  assert.deepEqual(page.jobs, old.jobs, `${what}: jobs, as if each row had come whole`);
  assert.deepEqual(page.conversations, old.conversations, `${what}: conversations, as if each row had come whole`);

  const served = { agents: await s.get<AgentSummary[]>("/api/agents"), jobs: await s.get<AgentSummary[]>("/api/jobs"), hello: await freshHello() };
  assert.deepEqual(byId(page.agents), byId(served.agents), `${what}: the agents are the ones GET /api/agents answers`);
  assert.deepEqual(agentsShown(page.agents).map(a => a.id), agentsShown(served.agents).map(a => a.id), `${what}: the Agents grid's order`);
  assert.deepEqual(byId(page.jobs), byId(served.jobs), `${what}: the jobs are the ones GET /api/jobs answers`);
  assert.deepEqual(newestJobs(page.jobs), newestJobs(served.jobs), `${what}: the jobs' order, newest first`);
  assert.deepEqual(served.jobs.map(job => job.updatedAt), [...page.jobs].sort(newestFirst).map(job => job.updatedAt), `${what}: each place of the job list holds the time GET /api/jobs has there`);
  assert.deepEqual(byId(page.conversations), byId(served.hello.conversations), `${what}: the conversations are a fresh hello's`);
  assert.deepEqual(recent(page.conversations), recent(served.hello.conversations), `${what}: Cmd K's Recent activity order`);
}

const timesOf = (events: readonly LiveEvent[]): Times[] => events.filter((e): e is Times => e.type === "times");
const wholeOf = (events: readonly LiveEvent[], id: string): string[] =>
  events.flatMap(e => (e.type === "agent" && e.agent.id === id ? ["agent"] : e.type === "job" && e.job.id === id ? ["job"] : e.type === "conversation" && e.conversation.id === id ? ["conversation"] : []));
const jobId = (node: TreeNode): string => `${ids.frontend}:${node.id}`;

before(async () => {
  s = await start();
  // The fixture's check-ins are due, and the board clock's first tick 30 s after the start begins their jobs. When test 1 ran past 30 s,
  // at box load 389 to 418 on 12-06, those jobs' rows and times fell into its reads (14 times events for 12 writes). The test measures the
  // events of its own writes, so it stops the clock's timer; a tick here instead left the page that asks for times without a job row.
  clearInterval((s.app.boards as unknown as { timer: NodeJS.Timeout }).timer);
  host = s.host as FixtureHost;
  const at = Date.now();
  running = Array.from({ length: RUNNING_JOBS }, (_, i) => host.addChild(thread(), 1, `running job ${i}`, at - 1_000 + i, "running"));
  setStatus("running");
  await s.app.threads.poll();
  page = new Page(await s.live("?sidebar=rows&times=ids"));
  old = new Page(await s.live());
  await page.socket.waitFor(e => e.type === "hello");
  await old.socket.waitFor(e => e.type === "hello");
  await settled();
});
after(async () => {
  page.socket.close();
  old.socket.close();
  await s.close();
});

test("a running job's writes send a page one small event each, and the rows read as if they had come whole", async () => {
  await same("at the start");
  const from = await report();
  const got = { page: [] as LiveEvent[], old: [] as LiveEvent[] };
  for (let i = 0; i < WRITES; i++) {
    write(running[0]!.id, `Step ${i} of the job.`);
    await s.app.threads.poll();
    const step = await settled();
    // The skill scan a server runs at its start sends one `skills` event when it ends, which may fall in these reads.
    got.page.push(...step.page.filter(e => e.type !== "skills"));
    got.old.push(...step.old.filter(e => e.type !== "skills"));
  }
  const server = await report();
  const named = [agents.frontend, ids.frontend, ...running.map(jobId)];
  const one = JSON.stringify({ type: "times", at: Date.now(), ids: named } satisfies LiveEvent).length;
  console.log(`row times: ${WRITES} writes with ${RUNNING_JOBS} running jobs sent ${chars(got.page)} characters (${kinds(got.page)}) to the page that asked, ${chars(got.old)} (${kinds(got.old)}) to the one that did not; one times event is ${one}`);

  const times = timesOf(got.page);
  assert.equal(times.length, WRITES, "each write moves one time, so it sends one event");
  for (const event of times) assert.deepEqual([...event.ids].sort(), [...named].sort(), "which names the agent, its work thread and each running job once");
  assert.deepEqual(got.page.filter(e => e.type === "agent" || e.type === "job" || e.type === "conversation").map(e => e.type), [], "no row came whole");
  assert.ok(chars(got.page) <= EVENT_TIMES * WRITES * one, `at most ${EVENT_TIMES} times event's text a write, ${EVENT_TIMES * WRITES * one} characters: ${chars(got.page)}`);
  // The socket that did not ask still gets each row whole: the agent, its work thread, and each running job as a job and a conversation.
  assert.equal(got.old.filter(e => e.type === "agent" || e.type === "job" || e.type === "conversation").length, WRITES * (2 + 2 * RUNNING_JOBS));
  assert.deepEqual(timesOf(got.old), [], "and no times event");
  assert.ok(chars(got.old) > 10 * chars(got.page), `whole rows are over 10 times the text: ${chars(got.old)} against ${chars(got.page)}`);

  // The server's own count, which GET /api/debug/events answers on the live box, is what the page that asked got.
  const sent = (report: PageEventsReport) => report.byType.find(row => row.type === "times") ?? { events: 0, kb: 0 };
  assert.equal(sent(server).events - sent(from).events, times.length);
  assert.equal(Math.round((sent(server).kb - sent(from).kb) * 10), Math.round(chars(times) / 100));
  await same("after the writes");
});

test("a write of the work thread itself moves its preview, so its rows come whole and its jobs' times as one event", async () => {
  write(1, "The relay check passed on both boxes.");
  const got = await settled();
  assert.deepEqual(wholeOf(got.page, ids.frontend), ["conversation"], "the thread's row carries the new preview");
  assert.deepEqual(wholeOf(got.page, agents.frontend), ["agent"], "and so does the agent's card");
  assert.deepEqual(timesOf(got.page).map(e => [...e.ids].sort()), [running.map(jobId).sort()], "the running jobs take the time");
  await same("after a write of the work thread");
});

test("a job that ends, a job that starts, a status flip and a rename each leave the page with the server's rows", async () => {
  const ended = running.pop()!;
  ended.status = "idle";
  write(ended.id, "Done.");
  let got = await settled();
  assert.deepEqual(wholeOf(got.page, jobId(ended)), ["job", "conversation"], "a job that ended comes whole, with its status");
  assert.ok(!timesOf(got.page).some(e => e.ids.includes(jobId(ended))), "and no times event names it");
  assert.equal(byId(page.jobs).get(jobId(ended))?.status, "idle");
  await same("after a job ended");

  // An ended job keeps the time of its end while the thread writes on (`jobTime`), so no later time is put on it.
  write(running[0]!.id, "Another step.");
  got = await settled();
  assert.ok(!timesOf(got.page).some(e => e.ids.includes(jobId(ended))), "a later write names no ended job");
  assert.deepEqual(wholeOf(got.page, jobId(ended)), []);
  await same("after a write past an ended job");

  const started = host.addChild(thread(), 1, "a job that starts", Date.now(), "running");
  running.push(started);
  write(started.id, "On it.");
  got = await settled();
  assert.deepEqual(wholeOf(got.page, jobId(started)), ["job", "conversation"], "a new job comes whole");
  assert.equal(page.jobs[0]?.id, jobId(started), "and goes first in the page's job list, as a whole row does");
  await same("after a job started");

  for (const node of running) node.status = "idle";
  setStatus("idle");
  got = await settled();
  assert.deepEqual(wholeOf(got.page, agents.frontend), ["agent"], "the agent's card comes whole when its status flips");
  assert.notEqual(byId(page.agents).get(agents.frontend)?.status, "working");
  await same("after the agent went idle");

  setStatus("running");
  running[0]!.status = "running";
  got = await settled();
  assert.equal(byId(page.agents).get(agents.frontend)?.status, "working");
  await same("after the agent went back to work");

  const renamed = await s.send("PATCH", `/api/c/${ids.uptimeDuty}`, { name: "uptime duty, renamed" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  got = await settled();
  assert.deepEqual(wholeOf(got.page, ids.uptimeDuty), ["job", "conversation"], "a renamed job comes whole");
  assert.equal(byId(page.jobs).get(ids.uptimeDuty)?.name, "uptime duty, renamed");
  assert.equal(byId(page.conversations).get(ids.uptimeDuty)?.name, "uptime duty, renamed");
  await same("after a rename");
});

test("a status the list read took from a status event is no time-only move: the row comes whole", async () => {
  // A page watches the thread, so the server hears pi-host's status events for it (`Threads.heard`).
  const watcher = await s.live();
  watcher.watch(ids.frontend);
  await watcher.waitFor(e => e.type === "status" && e.conversation === ids.frontend);
  await settled();
  assert.equal(byId(page.conversations).get(ids.frontend)?.status, "working");

  // The thread writes, and a list read begins: it lists the thread running, at the new time. Alone that is a time-only move.
  await s.app.threads.poll();
  write(running[0]!.id, "A step right before the run ends.");
  const read = s.app.threads.poll();
  // The run ends while the read is out, and the status event wins over the read's row.
  setStatus("idle");
  await read;
  // The first word of the thread's row after the write: its whole row, or a time for it. A later read may move its time again.
  const from = page.socket.events.length - page.take().length;
  const first = await page.socket.waitFor(e => page.socket.events.indexOf(e) >= from
    && ((e.type === "conversation" && e.conversation.id === ids.frontend) || (e.type === "times" && e.ids.includes(ids.frontend))));
  assert.equal(first.type === "conversation" && first.conversation.status, "idle", `the thread's row came whole with the status the event gave: ${JSON.stringify(first).slice(0, 200)}`);
  watcher.close();
  await settled();
  await same("after a status event over a list read");
});

test("a time that moves around a page's hello reaches that page: before the hello, between the socket's open and the hello, and right behind it", async () => {
  setStatus("running");
  await s.app.threads.poll();
  await settled();
  const node = running[0]!;
  const id = jobId(node);
  const asks = "?sidebar=rows&times=ids";
  /** What a page that just loaded holds of the job, its conversation row and its agent's card, against what the server answers once it is quiet. */
  const holds = async (fresh: Page, what: string): Promise<void> => {
    await settled();
    fresh.take();
    const served = byId(await s.get<AgentSummary[]>("/api/jobs")).get(id)!;
    assert.deepEqual(byId(fresh.jobs).get(id), served, `${what}: the job's row`);
    assert.equal(byId(fresh.conversations).get(id)?.lastActivityAt, served.updatedAt, `${what}: its conversation row's time`);
    const card = (await s.get<AgentSummary[]>("/api/agents")).find(agent => agent.id === agents.frontend)!;
    assert.equal(fresh.agents.find(agent => agent.id === agents.frontend)?.updatedAt, card.updatedAt, `${what}: its agent's time`);
    fresh.socket.close();
  };

  // The thread writes and no list read has seen it when the page opens: the hello or the read's time brings it.
  write(node.id, "A step no list read has seen when the page opens.");
  const early = new Page(await s.live(asks));
  await early.socket.waitFor(e => e.type === "hello");
  await holds(early, "a write before the hello");

  // The socket is open and its hello waits for the page's word (`greet=ask`, as live.svelte.ts opens it). A list read sends the time
  // first, which the page drops, since it holds no row yet (stores.svelte.ts `case "times"`), and the hello behind it carries the time.
  const waiting = new Page(await s.live(`${asks}&greet=ask`));
  write(node.id, "A step a list read sends before the page's hello.");
  await s.app.threads.poll();
  await waiting.socket.waitFor(e => e.type === "times" && e.ids.includes(id));
  waiting.socket.send({ type: "greet" });
  await waiting.socket.waitFor(e => e.type === "hello");
  const order = waiting.socket.events.map(e => e.type);
  assert.ok(order.indexOf("times") < order.indexOf("hello"), `the time came before the hello: ${order.join(", ")}`);
  await holds(waiting, "a time that came before the hello");

  // The hello is on the page, and the thread writes before the next list read: the read sends the time behind the hello.
  const late = new Page(await s.live(asks));
  await late.socket.waitFor(e => e.type === "hello");
  const from = late.socket.events.length;
  write(node.id, "A step right behind the page's hello.");
  await holds(late, "a write right behind the hello");
  assert.ok(timesOf(late.socket.events.slice(from)).some(e => e.ids.includes(id)), "which came as a time, not as the row");
});
