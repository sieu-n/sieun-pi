/**
 * The agents list, the boards, the duties and For you read each thread's summaries once per thread list read, and the agent records'
 * lookups read maps, not scans. On 11-03 on us-metal02 the 2 s thread list read, /api/boards, each duty read and the step owners' tick built
 * every thread's summaries again, up to once per chat, and held the event loop for 250 to 310 ms at a time, so the agent page's calls waited
 * up to 4.3 s in the browser while their handlers took 6 to 44 ms.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/summaries-once.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { Threads } from "../../server/threads.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
let builds = 0;
before(async () => {
  s = await start();
  const proto = Threads.prototype as unknown as { buildAgentsOf: (...args: unknown[]) => unknown };
  const build = proto.buildAgentsOf;
  proto.buildAgentsOf = function (this: unknown, ...args: unknown[]) {
    builds += 1;
    return build.apply(this, args);
  };
});
after(async () => {
  await s.close();
});

test("the boards, duties, For you and the agents list build each thread's summaries at most once until something changes", async () => {
  await s.app.threads.refresh();
  const threads = s.app.threads.threadsList().length;
  assert.ok(threads > 3, "the fixture holds threads");
  builds = 0;
  for (let i = 0; i < 5; i++) {
    await s.app.boards.index();
    await s.app.boards.forYou();
    for (const chat of s.app.boards.chats()) s.app.boards.duties(chat);
    await s.get<AgentSummary[]>("/api/agents");
  }
  assert.ok(builds <= threads, `${builds} builds for ${threads} threads`);
});

test("a new agent, a thread kind and a thread list read each show at once", async () => {
  const before = await s.get<AgentSummary[]>("/api/agents?test=1");
  const made = await s.send<AgentSummary>("POST", "/api/agents", { name: "summaries once walk", test: true });
  assert.equal(made.status, 200);
  const listed = await s.get<AgentSummary[]>("/api/agents?test=1");
  assert.equal(listed.length, before.length + 1);
  assert.ok(listed.some(a => a.id === made.body.id));

  const record = s.app.agents.record(made.body.id)!;
  s.app.agents.store.agents.agents = s.app.agents.store.agents.agents.filter(r => r.id !== record.id);
  assert.equal(s.app.agents.record(made.body.id), undefined, "a records list replaced without a save reads at once");
  s.app.agents.store.agents.agents.push(record);
  assert.equal(s.app.agents.record(made.body.id), record, "a record pushed without a save reads at once");

  const work = record.workThread;
  s.app.agents.store.agents.agents = s.app.agents.store.agents.agents.filter(r => r.id !== record.id);
  s.app.agents.store.saveAgents("all");
  s.app.store.state.threads[work] = { kind: "job" };
  s.app.store.saveState([work]);
  assert.equal(s.app.threads.agent(work)?.kind, "job", "a thread kind saved reads at once");
});

/** Runs `change`, then reads every thread's summaries, and returns how many were built for both. */
async function builtAfter(change: () => unknown = () => {}): Promise<number> {
  builds = 0;
  await change();
  s.app.threads.allSummaries({ archived: true });
  return builds;
}

test("a save of one agent's record builds that agent's summaries again, not every thread's", async () => {
  await s.app.threads.refresh();
  const all = await builtAfter(() => s.app.agents.store.saveAgents("all"));
  assert.ok(all > 5, `the fixture builds ${all} threads' summaries`);
  assert.equal(await builtAfter(), 0, "a second read builds none");
  const record = s.app.agents.list().find(r => !r.archived)!;
  const built = await builtAfter(() => s.app.agents.homeSet(record, `${record.home ?? "/tmp"}/moved`));
  assert.equal(s.app.threads.agent(record.id)?.home, record.home, "the saved home reads at once");
  assert.ok(built < all / 2, `${built} of ${all} threads' summaries built again after one agent's save`);
});

test("a box link that comes up builds only its agents' summaries again, and one that goes away builds every one", async () => {
  await s.app.threads.refresh();
  const all = await builtAfter(() => s.app.agents.store.saveAgents("all"));
  const agents = s.app.agents.list().length;
  const link = s.app.agents.link;
  let state: "up" | "away" = "up";
  s.app.agents.link = () => ({ state, since: 0 });
  try {
    const up = await builtAfter(() => s.app.threads.refresh());
    assert.ok(s.app.agents.list().every(r => s.app.threads.agent(r.id)?.hostState === "up"), "each agent reads its box up");
    assert.ok(up <= agents && up < all, `${up} of ${all} threads' summaries built again for ${agents} agents after their box came up`);

    state = "away";
    const away = await builtAfter(() => s.app.threads.refresh());
    assert.ok(s.app.agents.list().every(r => s.app.threads.agent(r.id)?.hostState === "away"), "each agent reads its box away");
    assert.equal(away, all, "a box that went away builds every summary again");
  } finally {
    s.app.agents.link = link;
    await s.app.threads.refresh();
  }
});

test("a box that goes away builds again the summaries of its threads and of the agents, not of threads on other boxes", async () => {
  await s.app.threads.refresh();
  const all = await builtAfter(() => s.app.agents.store.saveAgents("all"));
  const records = s.app.agents.list();
  const record = records.find(r => !r.archived)!;
  const host = record.host;
  const link = s.app.agents.link;
  let state: "up" | "away" = "up";
  record.host = "elsewhere";
  s.app.agents.link = box => (box === "elsewhere" ? { state, since: 0 } : undefined);
  try {
    const up = await builtAfter(() => s.app.threads.refresh());
    assert.equal(s.app.threads.agent(record.id)?.hostState, "up");
    assert.ok(up <= 1, `${up} of ${all} threads' summaries built again after one agent's box came up`);
    state = "away";
    const away = await builtAfter(() => s.app.threads.refresh());
    assert.equal(s.app.threads.agent(record.id)?.hostState, "away");
    assert.ok(away <= records.length && away < all, `${away} of ${all} threads' summaries built again for ${records.length} agents after a box with none of them went away`);
  } finally {
    record.host = host;
    s.app.agents.link = link;
    await s.app.threads.refresh();
  }
});

test("a start's first build counts as no box link change, and only a box going away or coming back counts", async () => {
  const fresh = await start();
  try {
    await fresh.app.threads.refresh();
    await fresh.app.threads.refresh();
    assert.equal(fresh.app.threads.summaryWork.hosts, 0, "the first build is no box change");
    const record = fresh.app.agents.list().find(r => !r.archived)!;
    const host = record.host;
    const link = fresh.app.agents.link;
    let state: "up" | "away" = "up";
    record.host = "elsewhere";
    fresh.app.agents.link = box => (box === "elsewhere" ? { state, since: 0 } : undefined);
    try {
      await fresh.app.threads.refresh();
      assert.equal(fresh.app.threads.summaryWork.hosts, 0, "a box link going from none to up is no box going away");
      state = "away";
      await fresh.app.threads.refresh();
      assert.equal(fresh.app.threads.summaryWork.hosts, 1, "a box that went away counts once");
    } finally {
      record.host = host;
      fresh.app.agents.link = link;
    }
  } finally {
    await fresh.close();
  }
});
