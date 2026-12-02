/**
 * The page's map of away threads (web/src/lib/api/away-threads.ts `AwayJobs`) takes a change of the jobs list by the ids that changed,
 * and reads as the whole-list walk it replaced at every step.
 *
 * Until 12-02 the page built the map from the agents and every job each time either list changed (stores.svelte.ts `awayThreads`). The
 * agents change at each agent, status and times event, so a page of live :5184 that nobody touched walked its 5,604 jobs 37 times a minute
 * for it (~/work/p466-mac-memory/webkit/left.md, run p466wk-who). Under a shot of his Mac's memory panel the owner asked "why so fucking
 * fat" (#sw-factory-build p267, 11-30).
 *
 * The jobs list here mirrors web/src/lib/api/indexed-list.svelte.ts: `set` resets the map, a build of a burst tells it each row that
 * came, left or changed (`Burst.changes`), and `swap` tells it one row.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/away-threads.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { AwayJobs } from "../../web/src/lib/api/away-threads.ts";
import { linksOnto, type BoxLinks } from "../../web/src/lib/api/shared/host-links.ts";
import { Burst } from "../../web/src/lib/api/list-burst.ts";
import type { AgentSummary, AwayBox } from "../../web/src/lib/api/types.ts";

/** stores.svelte.ts `awayThreads` until 12-02: the agents, then the jobs, each away run setting its thread, so a job's row wins. */
function wholeWalk(agents: readonly AgentSummary[], jobs: readonly AgentSummary[]): Map<string, AwayBox> {
  const away = new Map<string, AwayBox>();
  for (const list of [agents, jobs]) {
    for (const run of list) if (run.hostState === "away") away.set(run.thread, { box: run.host, seenAt: run.hostSeenAt });
  }
  return away;
}

/** The jobs list with its rows by id and the away map, changed as IndexedList changes them. */
class Jobs {
  rows: AgentSummary[] = [];
  readonly byId = new Map<string, AgentSummary>();
  readonly away = new AwayJobs<AgentSummary>(() => this.rows);
  set(list: AgentSummary[]): void {
    this.byId.clear();
    for (const row of list) this.byId.set(row.id, row);
    this.rows = list;
    this.away.reset(list);
  }
  apply(burst: Burst<AgentSummary>): boolean {
    const changes = burst.changes(this.byId);
    this.rows = burst.apply(this.rows, this.byId);
    return changes.map(([before, after]) => this.away.change(before, after)).some(Boolean);
  }
  swap(row: AgentSummary, next: AgentSummary): void {
    this.byId.set(next.id, next);
    this.rows = this.rows.map(held => (held === row ? next : held));
    this.away.change(row, next);
  }
}

/** What a reader gets for `thread`: stores.svelte.ts `Global.awayBox`, the jobs' part first. */
const read = (jobs: Jobs, agents: Map<string, AwayBox>, thread: string): AwayBox | undefined => jobs.away.get(thread) ?? agents.get(thread);

function assertSame(jobs: Jobs, agents: AgentSummary[], threads: Iterable<string>, when: string): void {
  const old = wholeWalk(agents, jobs.rows);
  const agentPart = wholeWalk(agents, []);
  for (const thread of new Set([...threads, ...old.keys()])) assert.deepStrictEqual(read(jobs, agentPart, thread), old.get(thread), `${when}: thread ${thread}`);
  // The jobs' part holds the away threads of the jobs and no others.
  assert.deepStrictEqual(new Map([...jobs.away.entries()].sort()), new Map([...wholeWalk([], jobs.rows)].sort()), `${when}: the jobs' part`);
}

/** A small seeded generator, so a failing round can be run again. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BOXES = ["us-metal02", "mac", "box-c"];
const THREADS = Array.from({ length: 12 }, (_, n) => `thread-${n}`);

function run(n: number, pick: <T>(list: readonly T[]) => T, kind: "job" | "agent"): AgentSummary {
  const host = pick(BOXES);
  const away = pick([false, false, true]);
  return {
    id: kind === "job" ? `${pick(THREADS)}:${n}` : `agent-${n}`, kind: kind === "job" ? "job" : "chat", name: `${kind} ${n}`, status: "idle", thread: pick(THREADS), host,
    archived: false, createdAt: n, updatedAt: n, preview: "", rooms: [],
    ...(away ? { hostState: "away" as const, ...(pick([true, true, false]) ? { hostSeenAt: pick([1000, 2000, 3000]) } : {}) } : {}),
  } as unknown as AgentSummary;
}

test("the away map read through the jobs' part and the agents' part equals the whole-list walk over 600 random rounds", () => {
  const next = random(466);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  let serial = 0;
  const jobs = new Jobs();
  let agents = Array.from({ length: 8 }, () => run(serial++, pick, "agent"));
  jobs.set(Array.from({ length: 200 }, () => run(serial++, pick, "job")));
  assertSame(jobs, agents, THREADS, "after the first set");
  const kinds = new Map<string, number>();
  for (let round = 0; round < 600; round++) {
    const kind = pick(["burst", "burst", "burst", "swap", "hosts", "hello", "agents"] as const);
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    if (kind === "burst") {
      const burst = new Burst<AgentSummary>("first");
      for (let op = 1 + Math.floor(next() * 6); op > 0; op--) {
        const held = jobs.rows.length ? pick(jobs.rows) : undefined;
        const change = pick(["add", "replace", "remove", "status", "host", "thread", "seen", "away", "back"] as const);
        const row = held && burst.row(held.id, jobs.byId);
        if (change === "add" || !held || !row) burst.put(run(serial++, pick, "job"), jobs.byId);
        else if (change === "remove") burst.remove(held.id);
        else if (change === "replace") burst.put({ ...run(serial++, pick, "job"), id: held.id }, jobs.byId);
        else if (change === "status") burst.put({ ...row, status: pick(["working", "idle", "away"] as const) }, jobs.byId);
        else if (change === "host") burst.put({ ...row, host: pick(BOXES) }, jobs.byId);
        else if (change === "thread") burst.put({ ...row, thread: pick(THREADS) }, jobs.byId);
        else if (change === "seen") burst.put({ ...row, hostSeenAt: pick([1000, 2000, 3000, 4000]) }, jobs.byId);
        else if (change === "away") burst.put({ ...row, hostState: "away", hostSeenAt: pick([1000, 2000]) }, jobs.byId);
        else {
          const { hostState: _state, hostSeenAt: _seen, ...rest } = row;
          burst.put(rest as AgentSummary, jobs.byId);
        }
      }
      jobs.apply(burst);
    } else if (kind === "swap" && jobs.rows.length) {
      const row = pick(jobs.rows);
      jobs.swap(row, pick([{ ...row, status: "working" as const }, { ...row, hostState: "away" as const, hostSeenAt: 5000 }, { ...row, thread: pick(THREADS) }]));
    } else if (kind === "hosts") {
      const boxes: BoxLinks = Object.fromEntries(BOXES.filter(() => next() < 0.6).map(box => [box, pick([{ state: "away" as const, seenAt: pick([1000, 6000]) }, { state: "up" as const }, null])]));
      const moved = linksOnto(jobs.rows, boxes, "job");
      if (moved.ids.length) jobs.set(moved.list);
      agents = linksOnto(agents, boxes, "agent").list;
    } else if (kind === "hello") {
      jobs.set(Array.from({ length: 100 + Math.floor(next() * 200) }, () => run(serial++, pick, "job")));
    } else {
      agents = agents.map(agent => (next() < 0.3 ? { ...run(serial++, pick, "agent"), id: agent.id } : agent));
    }
    assertSame(jobs, agents, THREADS, `round ${round} (${kind})`);
  }
  for (const kind of ["burst", "swap", "hosts", "hello", "agents"]) assert.ok((kinds.get(kind) ?? 0) > 20, `rounds of ${kind}: ${kinds.get(kind)}`);
});

test("a box that goes away and comes back: the map equals the whole-list walk after each step, and moves only when a reader's answer does", () => {
  const thread = (n: number) => `mac-thread-${n % 40}`;
  const job = (n: number, host: string): AgentSummary => ({
    id: `${thread(n)}:${n}`, kind: "job", name: `job ${n}`, status: "idle", thread: thread(n), host, archived: false, createdAt: n, updatedAt: n, preview: "", rooms: [],
  }) as unknown as AgentSummary;
  const agents = [{ ...job(9000, "mac"), id: "agent-mac", kind: "chat", thread: "agent-thread" } as unknown as AgentSummary];
  const jobs = new Jobs();
  jobs.set([...Array.from({ length: 300 }, (_, n) => job(n, "mac")), ...Array.from({ length: 300 }, (_, n) => job(1000 + n, "us-metal02"))]);
  let held = agents;
  const steps: [string, BoxLinks][] = [
    ["mac away", { mac: { state: "away", seenAt: 1_000 } }],
    ["mac back", { mac: { state: "up" } }],
    ["mac away again", { mac: { state: "away", seenAt: 2_000 } }],
    ["metal unknown, mac away", { mac: { state: "away", seenAt: 2_000 }, "us-metal02": null }],
    ["both back", { mac: { state: "up" }, "us-metal02": { state: "up" } }],
  ];
  for (const [when, boxes] of steps) {
    const moved = linksOnto(jobs.rows, boxes, "job");
    if (moved.ids.length) jobs.set(moved.list);
    held = linksOnto(held, boxes, "agent").list;
    assertSame(jobs, held, ["agent-thread"], when);
    // A job of the away box that changes while it is away keeps the map as it is, and a reader's answer with it.
    const burst = new Burst<AgentSummary>("first");
    const row = jobs.rows[0]!;
    burst.put({ ...row, status: "working", updatedAt: row.updatedAt + 1 }, jobs.byId);
    const before = jobs.away.get(row.thread);
    assert.equal(jobs.apply(burst), false, `${when}: a status change moved the map`);
    assert.equal(jobs.away.get(row.thread), before, `${when}: a reader's answer is the same object`);
    assertSame(jobs, held, ["agent-thread"], `${when}, after a status`);
  }
  assert.equal(jobs.away.get(thread(0)), undefined);
});
