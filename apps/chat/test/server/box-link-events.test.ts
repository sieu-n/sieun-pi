/**
 * A pi-host restart makes its box's link go away once and come back once. A run's row carries its box's link
 * (`hostState` "away" with `hostSeenAt`, server/agents.ts `hostFields`), so each change of the link changed every row of the box. At the
 * 12-01 11:39:46Z pi-host restart on us-metal02 the server's `job` count went from 322 events, 194 KB to 51,791 events, 32,627 KB in 5
 * minutes: the 7,361 job rows of the box, 4.29 MB, went to each page about 7 times (~/work/p466-mac-memory/times-event/measure.md).
 *
 * Part of it was the link itself: while pi-host restarted, its relay took the chat server's link each second, said hello with pi-host
 * down and closed it (components/prime-relay/agents/link.ts), and the server read each such hello as the link up (server/host/relay-host.ts),
 * so the box went up and away 5 times in 4 s, and each change ran a thread list read (server/app.ts `onLink`).
 *
 * The rest was the rows: a page now asks with `hosts=boxes` and gets one `hosts` event per change, the links of every box, which it puts on
 * the rows it holds (web/src/lib/api/shared/host-links.ts), and the rows whose link alone changed go whole only to a socket that did not ask.
 *
 * Here an agent on the box "mac" holds JOBS jobs, behind a fake relay (test/server/fake-relay.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/box-link-events.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { WebSocket } from "ws";
import { App } from "../../server/app.ts";
import { fixtureFolders, readConfig } from "../../server/config.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { MultiHost } from "../../server/host/multi-host.ts";
import { RelayHost } from "../../server/host/relay-host.ts";
import type { LinkState } from "../../server/host/relay-host.ts";
import { serve } from "../../server/http.ts";
import { digests, threadTimes, timed, untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { linksOnto, withoutLinks } from "../../web/src/lib/api/shared/host-links.ts";
import type { AgentSummary, AwayBox, LiveEvent } from "../../web/src/lib/api/types.ts";
import { FakeRelay } from "./fake-relay.ts";
import { partsWithNoScan, until } from "./helpers.ts";

const TOKEN = "test-token";
/** The jobs of the agent on the Mac. */
const JOBS = 300;
/** The links the relay takes and closes with pi-host down, as it did 4 times in 4 s at the 11:39:46Z restart. */
const DOWN_HELLOS = 4;
/** The times the Mac's link drops and comes back in the event test. */
const ROUNDS = 3;
/**
 * The most text the rounds may send a page that asked, as a multiple of one `hosts` event per change: the event itself, and room for the
 * few rows that change for another reason, such as the agent's sidebar row. The same changes whole were every row of the box each time.
 */
const EVENT_TIMES = 3;

let dataDir: string;
let relay: FakeRelay;
let remote: RelayHost;
let app: App;
let server: ReturnType<typeof serve>;
let base: string;
let agent: AgentSummary;
const sockets: WebSocket[] = [];
/** The events every socket got, which `settled` waits to stop growing. */
let received = 0;

/** A page's socket, with every event it got and its JSON length. */
interface Socket { events: { event: LiveEvent; chars: number }[] }

async function live(query: string): Promise<Socket> {
  const socket = new WebSocket(`${base.replace(/^http/, "ws")}/api/live${query}`);
  sockets.push(socket);
  const out: Socket = { events: [] };
  socket.on("message", data => {
    const text = String(data);
    out.events.push({ event: JSON.parse(text) as LiveEvent, chars: text.length });
    received += 1;
  });
  await new Promise(resolve => socket.once("open", resolve));
  await until(async () => out.events.some(e => e.event.type === "hello"), Boolean);
  return out;
}

const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.ok(response.ok, `${method} ${path}: ${response.status}`);
  return await response.json() as T;
};

/** The events from index `from` on, as "<n> <type>" and their characters. */
function tally(socket: Socket, from: number): { kinds: Map<string, { n: number; chars: number }>; chars: number } {
  const kinds = new Map<string, { n: number; chars: number }>();
  let chars = 0;
  for (const { event, chars: c } of socket.events.slice(from)) {
    const kind = kinds.get(event.type) ?? { n: 0, chars: 0 };
    kind.n += 1;
    kind.chars += c;
    kinds.set(event.type, kind);
    chars += c;
  }
  return { kinds, chars };
}
const shown = (t: ReturnType<typeof tally>): string => [...t.kinds].map(([type, k]) => `${k.n} ${type} (${k.chars})`).join(", ") || "none";

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-box-link-"));
  const config = { ...readConfig([]), dataDir, port: 0, fixture: true, box: "test-box", ...fixtureFolders(dataDir), hostsFile: join(dataDir, "hosts.json") };
  const local = new FixtureHost();
  local.wordMs = 0;
  relay = new FakeRelay("mac", TOKEN);
  await relay.listening;
  // The relay's own redial wait is 1 s; a shorter one keeps the test short and leaves each link's change apart from the next.
  remote = new RelayHost({ box: "mac", url: relay.url, token: TOKEN, dataDir, redialWait: () => 100 });
  const host = new MultiHost("test-box", [{ box: "test-box", label: "metal", host: local }, { box: "mac", label: "Mac", host: remote }], dataDir,
    { box: "test-box", platform: "linux", home: config.home, projects: config.projects, agentsDir: config.agentsDir });
  app = new App(config, host, () => {});
  await app.start();
  server = serve(app, partsWithNoScan(app));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await until(async () => remote.state().state, state => state === "up");
  agent = await call<AgentSummary>("POST", "/api/agents", { name: "Mac agent", host: "mac" });
  const work = relay.host.threadsById.get(agent.thread)!;
  for (let i = 0; i < JOBS; i++) relay.host.addChild(work, 1, `mac job ${i}`, Date.now() - (JOBS - i) * 1000);
  await until(async () => (await call<AgentSummary[]>("GET", "/api/jobs?archived=1")).filter(j => j.agent?.id === agent.id).length, n => n === JOBS);
});

after(async () => {
  for (const socket of sockets) socket.close();
  server.closeAllConnections();
  server.close();
  await app.stop();
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
});

test("while the box's pi-host restarts, its relay's hellos that say pi-host is down leave the link away, so the box goes away once and back once", async t => {
  const page = await live("?sidebar=rows&times=ids");
  const from = page.events.length;
  const changes: LinkState["state"][] = [];
  remote.onLink(link => changes.push(link.state));
  relay.piHostDown = "connect ENOENT /run/user/1001/pi-host/host.sock";
  relay.drop();
  await until(async () => relay.downHellos, n => n >= DOWN_HELLOS);
  relay.piHostDown = undefined;
  await until(async () => remote.state().state, state => state === "up");
  await settled();
  const sent = tally(page, from);
  t.diagnostic(`${relay.downHellos} hellos with pi-host down; link changes ${changes.join(", ")}; page got ${sent.chars} characters: ${shown(sent)}`);
  assert.deepEqual(changes, ["away", "up"], "one change away and one back");
  const jobs = sent.kinds.get("job")?.n ?? 0;
  assert.ok(jobs <= 2 * JOBS, `${jobs} job events for ${JOBS} jobs: each hello with pi-host down sent the box's rows again`);
});

/** The agents and jobs a page holds, built from its socket's events as stores.svelte.ts `Global` builds them. */
class Page {
  agents: AgentSummary[] = [];
  jobs: AgentSummary[] = [];
  private taken = 0;
  private ready = false;
  private parts: { hello: Extract<LiveEvent, { type: "hello" }>; left: number } | undefined;
  constructor(readonly name: string, readonly socket: Socket) {}

  take(): void {
    for (const { event } of this.socket.events.slice(this.taken)) {
      if (event.type === "hello") {
        this.agents = event.agents;
        this.parts = event.parts ? { hello: { ...event, jobs: [...event.jobs] }, left: event.parts } : undefined;
        if (!this.parts) this.lists(event);
      } else if (event.type === "list_part" && this.parts) {
        this.parts.hello.jobs.push(...event.jobs);
        if (--this.parts.left === 0) this.lists(this.parts.hello);
      } else if (event.type === "agent") this.agents = [event.agent, ...this.agents.filter(a => a.id !== event.agent.id)];
      else if (event.type === "agent_removed") this.agents = this.agents.filter(a => a.id !== event.id);
      else if (event.type === "job") this.jobs = [event.job, ...this.jobs.filter(j => j.id !== event.job.id)];
      else if (event.type === "job_removed") this.jobs = this.jobs.filter(j => j.id !== event.id);
      else if (event.type === "times") {
        const ids = new Set(event.ids);
        const at = (row: AgentSummary) => (ids.has(row.id) ? { ...row, updatedAt: event.at } : row);
        this.agents = this.agents.map(at);
        this.jobs = this.jobs.map(at);
      } else if (event.type === "hosts" && this.ready) {
        this.agents = linksOnto(this.agents, event.boxes, "agent").list;
        this.jobs = linksOnto(this.jobs, event.boxes, "job").list;
      }
    }
    this.taken = this.socket.events.length;
  }

  private lists(hello: Extract<LiveEvent, { type: "hello" }>): void {
    this.jobs = untimed("jobs", hello.jobs, hello.times);
    this.ready = true;
  }

  /** stores.svelte.ts `awayThreads`: the threads whose box has no link, each with its box and its last answer. */
  away(): Map<string, AwayBox> {
    return new Map([...this.agents, ...this.jobs].filter(run => run.hostState === "away").map((run): [string, AwayBox] => [run.thread, { box: run.host, seenAt: run.hostSeenAt }]));
  }
}

const byId = (rows: readonly AgentSummary[]): Record<string, AgentSummary> => Object.fromEntries([...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).map(row => [row.id, row]));

/** The agent's card and its jobs as the server answers them now. */
async function answered(): Promise<{ agents: Record<string, AgentSummary>; jobs: Record<string, AgentSummary> }> {
  const agents = await call<AgentSummary[]>("GET", "/api/agents");
  const jobs = await call<AgentSummary[]>("GET", "/api/jobs?archived=1");
  return { agents: byId(agents.filter(a => a.id === agent.id)), jobs: byId(jobs.filter(j => j.agent?.id === agent.id)) };
}

/** Each page's card and jobs of the agent, and their JSON, equal the server's, so the row order in each is the server's too. */
async function sameAsServer(pages: Page[], when: string): Promise<{ away: number }> {
  await settled();
  const now = await answered();
  assert.equal(Object.keys(now.jobs).length, JOBS);
  for (const page of pages) {
    page.take();
    const held = { agents: byId(page.agents.filter(a => a.id === agent.id)), jobs: byId(page.jobs.filter(j => j.agent?.id === agent.id)) };
    assert.deepEqual(held, now, `${when}: the rows of ${page.name} differ from the server's`);
    for (const id of Object.keys(now.jobs)) assert.equal(JSON.stringify(held.jobs[id]), JSON.stringify(now.jobs[id]), `${when}: ${id} holds its fields in another order, so its hello bucket's digest differs`);
  }
  const [mine, old] = pages.map(page => page.away());
  assert.deepEqual(mine, old, `${when}: the pages read other threads away`);
  return { away: mine!.size };
}

/** One list read after the link's change, and one more, so every row the change moved has gone out, and each socket has taken it. */
async function settled(): Promise<void> {
  await app.threads.refresh();
  await app.threads.refresh();
  let last = -1;
  await until(async () => {
    await new Promise(resolve => setTimeout(resolve, 150));
    const now = received;
    const quiet = now === last;
    last = now;
    return quiet;
  }, Boolean);
}

test("a box that goes away and comes back ROUNDS times sends a page that asked one small event per change, and its rows equal whole rows'", async t => {
  const page = new Page("the page that asked for hosts", await live("?sidebar=rows&times=ids&hosts=boxes"));
  const old = new Page("the page that did not", await live("?sidebar=rows&times=ids"));
  const pages = [page, old];
  const from = [page.socket.events.length, old.socket.events.length];
  await sameAsServer(pages, "before");
  const seen = new Set<number>();
  for (let round = 1; round <= ROUNDS; round++) {
    relay.drop(true);
    await until(async () => remote.state().state, state => state === "away");
    await settled();
    const away = await sameAsServer(pages, `round ${round}, away`);
    assert.equal(away.away, 1, "the agent's work thread, which holds its card and its jobs, reads away");
    const seenAt = page.agents.find(a => a.id === agent.id)!.hostSeenAt!;
    assert.ok(seenAt > 0 && !seen.has(seenAt), `round ${round}: the card says when the Mac last answered, a new time each round`);
    seen.add(seenAt);
    // While the box stays away, a list read sends neither page anything about it: its last answer does not move.
    const quiet = [page.socket.events.length, old.socket.events.length];
    await settled();
    await settled();
    assert.deepEqual([page.socket.events.length, old.socket.events.length], quiet, "list reads while the box stays away send nothing");
    relay.down = false;
    await until(async () => remote.state().state, state => state === "up");
    await settled();
    const back = await sameAsServer(pages, `round ${round}, back`);
    assert.equal(back.away, 0);
  }
  const mine = tally(page.socket, from[0]!);
  const theirs = tally(old.socket, from[1]!);
  const hosts = mine.kinds.get("hosts");
  t.diagnostic(`${ROUNDS} rounds: the page that asked got ${mine.chars} characters: ${shown(mine)}; the other got ${theirs.chars}: ${shown(theirs)}`);
  assert.equal(hosts?.n, 2 * ROUNDS, "one hosts event per change of the link");
  assert.ok(mine.chars <= 2 * ROUNDS * EVENT_TIMES * (hosts!.chars / hosts!.n), `${mine.chars} characters for ${2 * ROUNDS} changes: rows went whole (${shown(mine)})`);
  assert.equal(mine.kinds.get("job")?.n ?? 0, 0, "no job row whose link alone changed");
});

/** A hello's jobs joined from its parts, with the box links the hello names put on them, as stores.svelte.ts `takeLists` holds them. */
async function helloJobs(query: string): Promise<{ hello: Extract<LiveEvent, { type: "hello" }>; jobs: AgentSummary[] }> {
  const socket = await live(query);
  await until(async () => {
    const hello = socket.events.find(e => e.event.type === "hello")!.event as Extract<LiveEvent, { type: "hello" }>;
    return socket.events.filter(e => e.event.type === "list_part").length === (hello.parts ?? 0);
  }, Boolean);
  const hello = socket.events.find(e => e.event.type === "hello")!.event as Extract<LiveEvent, { type: "hello" }>;
  const items = [...hello.jobs, ...socket.events.filter(e => e.event.type === "list_part").flatMap(e => (e.event as Extract<LiveEvent, { type: "list_part" }>).jobs)];
  sockets.at(-1)!.close();
  const jobs = untimed("jobs", items, hello.times);
  return { hello, jobs: hello.hosts ? linksOnto(jobs, hello.hosts, "job").list : jobs };
}

/** The digests a page names for the jobs it holds (hello-keep.ts `heldNow`): their timed form without the box links. */
const named = (jobs: AgentSummary[]): string => digests(timed("jobs", jobs.map(withoutLinks), threadTimes(jobs)));

test("a page that held the lists before the Mac went away, or before it came back, gets no jobs bucket again", async () => {
  const query = "?sidebar=rows&times=ids&hosts=boxes";
  let held = await helloJobs(query);
  for (const state of ["away", "up"] as const) {
    if (state === "away") relay.drop(true);
    else relay.down = false;
    await until(async () => remote.state().state, now => now === state);
    await settled();
    const next = await helloJobs(`${query}&jobs=${named(held.jobs)}`);
    assert.deepEqual(next.hello.partial?.jobs, [], `with the Mac ${state}, the hello sent jobs buckets again`);
    // The page's rows, the held ones with the hello's links on them, equal the server's, link fields included.
    const rows = linksOnto(held.jobs, next.hello.hosts!, "job").list;
    const now = await answered();
    for (const [id, row] of Object.entries(now.jobs)) assert.deepEqual(rows.find(job => job.id === id), row, `with the Mac ${state}: ${id}`);
    held = { ...next, jobs: rows };
  }
  // A page that did not ask for the links gets each row with its link, as before.
  relay.drop(true);
  await until(async () => remote.state().state, now => now === "away");
  await settled();
  const old = await helloJobs("?sidebar=rows&times=ids");
  assert.ok(old.jobs.filter(job => job.agent?.id === agent.id).every(job => job.hostState === "away"), "the rows say the Mac is away");
  relay.down = false;
  await until(async () => remote.state().state, now => now === "up");
  await settled();
});

test("a box that goes away and comes back marks none of its rows, so a page whose mark is from before gets only rows that changed", async () => {
  // At 08:31:45Z 12-03 a pi-host restart took us-metal02's link away and back, and each change marked all 8,465 job rows of the box as
  // changed though a hello's row leaves the link out (shared/host-links.ts `withoutLinks`). His page nzkyiycu, whose mark was older, got
  // them all back as rows on its 15:01:29Z return: 1,477,440 characters (server/row-marks.ts).
  const query = "?sidebar=rows&times=ids&hosts=boxes";
  const first = await live(query);
  await until(async () => {
    const hello = first.events.find(e => e.event.type === "hello")!.event as Extract<LiveEvent, { type: "hello" }>;
    return first.events.filter(e => e.event.type === "list_part").length === (hello.parts ?? 0);
  }, Boolean);
  const hello = first.events.find(e => e.event.type === "hello")!.event as Extract<LiveEvent, { type: "hello" }>;
  const items = [...hello.jobs, ...first.events.filter(e => e.event.type === "list_part").flatMap(e => (e.event as Extract<LiveEvent, { type: "list_part" }>).jobs)];
  sockets.at(-1)!.close();
  const held = untimed("jobs", items, hello.times);
  for (const state of ["away", "up"] as const) {
    if (state === "away") relay.drop(true);
    else relay.down = false;
    await until(async () => remote.state().state, now => now === state);
    await settled();
  }
  // A page whose every jobs bucket differs gets, in each, the rows changed since its mark: none changed but the box's link.
  const differ = named(held).replace(/[0-9a-f]{8}/g, "00000000");
  const next = await helloJobs(`${query}&jobs=${differ}&n=${hello.events.boot}.${hello.n}`);
  const sent = next.hello.jobs.length;
  assert.ok(Object.keys(next.hello.rows?.jobs ?? {}).length > 0, "the buckets go as rows");
  assert.ok(sent <= 2, `${sent} job rows went, though no job changed: the flips marked the box's rows`);
});
