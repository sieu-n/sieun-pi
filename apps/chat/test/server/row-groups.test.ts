/**
 * Each agent's jobs as a group the jobs list's changes keep, with no pass over the whole list per change (web/src/lib/api/row-groups.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/row-groups.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Burst } from "../../web/src/lib/api/list-burst.ts";
import { RowGroups } from "../../web/src/lib/api/row-groups.ts";

type Job = { id: string; agent?: { id: string }; status: string; host: string; updatedAt: number };
type Op = { put: Job } | { remove: string };

const keyOf = (job: Job): string | undefined => job.agent?.id;

/** The grouping the page ran over the whole list at each build until 12-02 (stores.svelte.ts `jobsByAgent`). */
function wholeGrouping(jobs: readonly Job[]): Map<string, Job[]> {
  const out = new Map<string, Job[]>();
  for (const job of jobs) {
    const agent = job.agent?.id;
    if (!agent) continue;
    const list = out.get(agent);
    if (list) list.push(job);
    else out.set(agent, [job]);
  }
  return out;
}

/** One build of the jobs list with its watcher calls, as IndexedList.apply makes them (indexed-list.svelte.ts, `Burst.changes`). */
function build(list: readonly Job[], held: Map<string, Job>, ops: Op[], groups: RowGroups<Job>): Job[] {
  const burst = new Burst<Job>("first");
  for (const op of ops) "put" in op ? burst.put(op.put, held) : burst.remove(op.remove);
  const calls = burst.changes(held);
  const out = burst.apply(list, held);
  for (const [was, now] of calls) groups.change(was, now);
  return out;
}

test("random adds, replaces, removes, status, host and agent changes leave each group as the whole-list grouping, 600 rounds", () => {
  let seed = 11;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const agentOf = () => (random(6) ? { id: `a${random(5)}` } : undefined);
  let made = 0;
  const job = (id: string): Job => ({ id, agent: agentOf(), status: "idle", host: "metal", updatedAt: made++ });
  let kept = 0;
  for (let round = 0; round < 600; round++) {
    let list: Job[] = Array.from({ length: random(30) }, (_, i) => job(`j${i}`));
    const held = new Map(list.map((row) => [row.id, row]));
    const groups = new RowGroups<Job>(keyOf, "first");
    groups.reset(list);
    const read = new Map<string, readonly Job[]>();
    for (let step = 0; step < 8; step++) {
      const kind = random(10);
      if (kind === 0) {
        // A box's link changed: the rows of one host take it and the list comes whole (stores.svelte.ts case "hosts").
        list = list.map((row) => (row.host === "metal" && random(2) ? { ...row, host: "mac" } : row));
        held.clear();
        for (const row of list) held.set(row.id, row);
        groups.reset(list);
      } else if (kind === 1 && list.length) {
        // An agent's own status swaps one row in place (IndexedList.swap).
        const row = list[random(list.length)]!;
        const next = { ...row, status: random(2) ? "working" : "idle" };
        list = list.map((held) => (held === row ? next : held));
        held.set(next.id, next);
        groups.change(row, next);
      } else {
        const ops: Op[] = Array.from({ length: 1 + random(20) }, () => {
          const id = `j${random(40)}`;
          const was = held.get(id);
          const pick = random(6);
          if (pick === 0) return { remove: id };
          if (!was || pick === 1) return { put: job(id) };
          if (pick === 2) return { put: { ...was, status: random(2) ? "working" : "done" } };
          if (pick === 3) return { put: { ...was, updatedAt: made++ } };
          if (pick === 4) return { put: { ...was, host: random(2) ? "mac" : "metal" } };
          return { put: { ...was, agent: agentOf() } };
        });
        list = build(list, held, ops, groups);
      }
      // Some builds are read and some are not, so a read builds the changes of several at once.
      if (random(3)) continue;
      const want = wholeGrouping(list);
      for (const key of ["a0", "a1", "a2", "a3", "a4"]) {
        const got = groups.get(key, list);
        assert.deepEqual([...got], want.get(key) ?? [], `round ${round}, step ${step}, group ${key}`);
        for (let at = 0; at < got.length; at++) assert.equal(got[at], want.get(key)![at], `round ${round}, step ${step}, group ${key}, row ${at}`);
        // A group whose rows did not change since its last read keeps its array.
        const last = read.get(key);
        if (last && last.length === got.length && last.every((row, at) => row === got[at])) {
          assert.equal(got, last, `round ${round}, step ${step}, group ${key} kept its rows and its array`);
          kept++;
        }
        read.set(key, got);
      }
    }
  }
  assert.ok(kept > 500, `groups that kept their array: ${kept}`);
});

test("100 job, times and status events into a list of 5,000 jobs make no pass over the list for the groups; the old grouping made 100", () => {
  const agents = Array.from({ length: 10 }, (_, i) => `a${i}`);
  let list: Job[] = Array.from({ length: 5000 }, (_, i) => ({ id: `j${i}`, agent: { id: agents[i % 10]! }, status: "idle", host: "metal", updatedAt: 5000 - i }));
  const held = new Map(list.map((row) => [row.id, row]));
  const groups = new RowGroups<Job>(keyOf, "first");
  groups.reset(list);
  let passes = 0;
  const counted = (rows: Job[]) => new Proxy(rows, { get: (target, key) => (key === Symbol.iterator ? (passes++, target[Symbol.iterator].bind(target)) : Reflect.get(target, key)) });
  const events: Op[] = [];
  for (let n = 0; n < 100; n++) {
    const was = held.get(`j${n * 37}`)!;
    if (n % 3 === 0) events.push({ put: { ...was, status: "working" } });
    else if (n % 3 === 1) events.push({ put: { ...was, updatedAt: 9000 + n } });
    else events.push({ put: { ...was, host: "mac" } });
  }
  events.push({ put: { id: "new1", agent: { id: "a3" }, status: "idle", host: "metal", updatedAt: 9999 } }, { remove: "j5" });
  const shown = new Map(agents.map((agent) => [agent, groups.get(agent, list)]));
  for (const event of events) {
    list = build(list, held, [event], groups);
    const rows = counted(list);
    for (const agent of agents) shown.set(agent, groups.get(agent, rows));
  }
  // The same events through the old grouping: one pass at each build.
  let wholePasses = 0;
  for (let n = 0; n < events.length; n++) {
    const rows = new Proxy(list, { get: (target, key) => (key === Symbol.iterator ? (wholePasses++, target[Symbol.iterator].bind(target)) : Reflect.get(target, key)) });
    wholeGrouping(rows);
  }
  console.log(`row-groups: ${events.length} events into 5,000 jobs: ${passes} passes over the list for the groups, ${wholePasses} with the old grouping`);
  assert.equal(passes, 0, "passes over the whole list for the groups");
  assert.equal(wholePasses, events.length);
  const want = wholeGrouping(list);
  for (const agent of agents) assert.deepEqual([...shown.get(agent)!], want.get(agent));
});
