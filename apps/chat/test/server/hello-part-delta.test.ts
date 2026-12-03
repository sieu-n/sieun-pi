/**
 * A page that reconnects names each agent's and each thread time's digest (`ae`, `te`), and a hello whose agents or times differ carries
 * only the entries the page does not hold (shared/hello-parts.ts `partDelta`). Until 12-03 any change sent the whole part: 17 agents in
 * 20,954 characters, and 196 thread times in 10,389, on live at 07:01Z.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-part-delta.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyDelta, ENTRY_PARAM, entryDigests, parseEntries, partDelta, PART_PARAM, partDigest } from "../../web/src/lib/api/shared/hello-parts.ts";
import { digests, markParam, threadTimes, timed, untimed, type ThreadTimes } from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, LiveEvent } from "../../web/src/lib/api/types.ts";
import { FixtureHost } from "../../server/host/fixture.ts";
import { seedFixture } from "../../server/fixture/seed.ts";
import { start, type LiveClient } from "./helpers.ts";

const agent = (id: string, status = "sleeping", preview = "x".repeat(1_000)): AgentSummary =>
  ({ id, kind: "chat", name: id, status, updatedAt: 1_000, preview, rooms: [], host: "us-metal02" } as unknown as AgentSummary);

test("the agents delta names each held agent by id, carries only changed and new ones, and rebuilds the server's agents in its order", () => {
  const page = Array.from({ length: 17 }, (_, at) => agent(`ag_${at}`));
  // While the page was away: two agents worked, one left, one came, and the server lists them in another order.
  const server = [...page.slice(1).reverse(), agent("ag_new")].filter(one => one.id !== "ag_5")
    .map(one => (one.id === "ag_3" || one.id === "ag_9" ? { ...one, status: "working", updatedAt: 2_000 } as AgentSummary : one));
  const delta = partDelta("agents", entryDigests("agents", page), server);
  assert.notEqual(delta, "same");
  if (delta === "same") return;
  const full = delta.filter(entry => typeof entry !== "string") as AgentSummary[];
  assert.deepEqual(full.map(one => one.id).sort(), ["ag_3", "ag_9", "ag_new"]);
  assert.deepEqual(applyDelta("agents", page, delta), server);
  assert.ok(JSON.stringify(delta).length * 4 < JSON.stringify(server).length, `${JSON.stringify(delta).length} chars against ${JSON.stringify(server).length}`);
  assert.equal(partDelta("agents", entryDigests("agents", server), server), "same");
});

test("the times delta sets only moved and new thread times and drops the ones that left", () => {
  const page: ThreadTimes = Object.fromEntries(Array.from({ length: 196 }, (_, at) => [`${String(at).padStart(8, "0")}-e04e-4284-a4da-3547edb6a3d9`, 1_796_000_000_000 + at]));
  const ids = Object.keys(page);
  const server: ThreadTimes = { ...page, [ids[4]!]: 1_796_999_000_000, [ids[77]!]: 1_796_999_000_001, "new-thread": 1_796_999_000_002 };
  delete server[ids[150]!];
  // The page builds its times from its own job list, newest first, so its keys come in another order.
  const reversed = Object.fromEntries(Object.entries(page).reverse());
  const delta = partDelta("times", entryDigests("times", reversed), server);
  assert.notEqual(delta, "same");
  if (delta === "same") return;
  assert.deepEqual(Object.keys(delta.set).sort(), [ids[4], ids[77], "new-thread"].sort());
  assert.equal(delta.drop.length, 3, "the two moved times and the one that left");
  const rebuilt = applyDelta("times", reversed, delta);
  assert.deepEqual(Object.fromEntries(Object.entries(rebuilt).sort()), Object.fromEntries(Object.entries(server).sort()));
  assert.equal(partDigest("times", rebuilt), partDigest("times", server));
  assert.ok(JSON.stringify(delta).length * 20 < JSON.stringify(server).length);
});

test("a malformed entry parameter reads as none, so the hello sends the part whole", () => {
  assert.equal(parseEntries(null), undefined);
  assert.equal(parseEntries("abc"), undefined);
  assert.equal(parseEntries("0123456z"), undefined);
  assert.deepEqual(parseEntries("0123456789abcdef"), ["01234567", "89abcdef"]);
  assert.deepEqual(parseEntries(""), []);
});

type Hello = Extract<LiveEvent, { type: "hello" }>;
async function helloOn(live: LiveClient): Promise<Hello> {
  return (await live.waitFor(e => e.type === "hello")) as Hello;
}

test("on the fixture server a return that names its agents and times entry by entry gets only the entries that changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-part-delta-"));
  const host = new FixtureHost();
  seedFixture(host, dir);
  const s = await start({ dataDir: dir, host });
  try {
    const query = "times=ids&hosts=boxes&sidebar=rows";
    const first = await s.live(`?${query}`);
    const hello = await helloOn(first);
    first.close();
    const jobs = untimed("jobs", hello.jobs, hello.times) as AgentSummary[];
    const times = threadTimes(jobs);
    const lists = `jobs=${digests(timed("jobs", jobs, times))}&conversations=${digests(timed("conversations", untimed("conversations", hello.conversations, hello.times), times))}&n=${markParam(hello.events.boot, hello.n!)}`;
    const named = (agents: readonly AgentSummary[], held: ThreadTimes) =>
      `${PART_PARAM.sidebar}=${partDigest("sidebar", hello.sidebar)}&${ENTRY_PARAM.agents}=${entryDigests("agents", agents).join("")}&${ENTRY_PARAM.times}=${entryDigests("times", held).join("")}`;
    const raw = async (url: string): Promise<{ text: string; hello: Hello }> => {
      const live = await s.live(url);
      const next = await helloOn(live);
      live.close();
      return { text: JSON.stringify(next), hello: next };
    };
    assert.ok(hello.agents.length >= 2, "the fixture lists agents");
    assert.ok(Object.keys(hello.times).length >= 2, "the fixture lists thread times");

    const same = await raw(`?${query}&${lists}&${named(hello.agents, hello.times)}`);
    assert.deepEqual(same.hello.same, ["sidebar", "agents", "times"]);
    assert.equal(same.hello.delta, undefined);

    // The page holds one agent with an older preview, misses one agent, and holds one thread's older time and a thread that left.
    const [stale, gone, ...rest] = hello.agents;
    const pageAgents = [{ ...stale!, preview: "older" } as AgentSummary, ...rest];
    const [moved] = Object.keys(hello.times);
    const pageTimes: ThreadTimes = { ...hello.times, [moved!]: hello.times[moved!]! - 60_000, "left-thread": 1 };
    const back = await raw(`?${query}&${lists}&${named(pageAgents, pageTimes)}`);
    assert.deepEqual(back.hello.same, ["sidebar"]);
    assert.equal("agents" in back.hello, false, "the agents go as a delta");
    assert.equal("times" in back.hello, false, "the times go as a delta");
    const delta = back.hello.delta!;
    assert.deepEqual((delta.agents!.filter(entry => typeof entry !== "string") as AgentSummary[]).map(one => one.id).sort(), [stale!.id, gone!.id].sort());
    assert.deepEqual(applyDelta("agents", pageAgents, delta.agents!), hello.agents);
    assert.deepEqual(Object.keys(delta.times!.set), [moved]);
    assert.deepEqual(applyDelta("times", pageTimes, delta.times!), hello.times);
    assert.equal(partDigest("times", applyDelta("times", pageTimes, delta.times!)), partDigest("times", hello.times));

    // A page on the build before names whole digests only and gets the whole parts that differ, as before.
    const old = await raw(`?${query}&${lists}&${PART_PARAM.agents}=${partDigest("agents", pageAgents)}&${PART_PARAM.times}=${partDigest("times", pageTimes)}`);
    assert.equal(old.hello.delta, undefined);
    assert.deepEqual(old.hello.agents, hello.agents);
    assert.deepEqual(old.hello.times, hello.times);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
