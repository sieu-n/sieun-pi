/**
 * A walk's test agent's search_messages (`GET /api/search?as=<its thread>`) finds only its own work and job threads, its own DM and the
 * test rooms it is a member of (test-reach.ts `searchReach`): no real room, no real agent's thread, no other test agent's run. A real
 * agent's search, with or without `as`, finds what it found before. On 12-01 2 of 84 blind runs saw an earlier blind run of their ask or
 * the transcript of the job that drove them through their own search.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-test-reach.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AgentSummary, Room, SearchResult } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };
const WORD = "quollreach";

describe("a walk's test agent's search reads only its own threads and test rooms", () => {
  let s: Running;
  let walk: Made;
  let other: Made;
  let walkComm: string;
  let walkJob: string;
  let plain: string;
  let testRoom: Room;
  let otherRoom: Room;
  let realRoom: Room;

  let clock = Date.now() - 60_000;
  const write = (thread: string, text: string) => {
    const host = s.host as FixtureHost;
    host.append(host.threadsById.get(thread)!, 1, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: clock++ }] });
  };
  const post = async (room: string, text: string) => {
    const sent = await s.send("POST", `/api/c/${room}/send`, { text: `quiet: ${text}`, requestId: `reach-${room}` });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
  };

  before(async () => {
    s = await start({ wordMs: 0 });
    walk = (await s.send<Made>("POST", "/api/agents", { name: "search reach walk", test: true })).body;
    other = (await s.send<Made>("POST", "/api/agents", { name: "search reach other", test: true })).body;
    walkComm = (await until(async () => s.app.agents.record(walk.id)?.comm?.[walk.room], Boolean))!;
    walkJob = (await s.app.host.create({ name: "search reach walk job" })).id;
    s.app.agents.fileJob(walkJob, s.app.agents.record(walk.id)!);
    plain = (await s.app.host.create({ name: "search reach plain chat" })).id;
    testRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "search-reach-test", members: [walk.id], test: true })).body;
    otherRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "search-reach-other", members: [other.id], test: true })).body;
    realRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "search-reach-real", members: [agents.vent] })).body;
    await s.app.threads.refresh();
    for (const thread of [walk.thread, walkJob, other.thread, ids.vent, plain]) write(thread, `the ${WORD} entry of ${thread}`);
    for (const room of [testRoom.id, otherRoom.id, realRoom.id, walk.room, other.room, "dm_vent"]) await post(room, `the ${WORD} post of ${room}`);
    await s.app.searchEngine.settled();
  });
  after(async () => {
    await s.close();
  });

  const search = (query: string) => s.get<SearchResult>(`/api/search?q=${WORD}&limit=100&${query}`);
  /** The thread or room of each hit. */
  const places = (result: SearchResult): string[] => [...new Set(result.hits.map(hit => hit.conversation.id.replace(/:\d+$/, "")))].sort();

  test("from its work thread, comm thread or job it finds its own threads, its DM and its test room, and nothing else", async () => {
    const own = [walk.thread, walkJob, testRoom.id, walk.room].sort();
    for (const as of [walk.thread, walkComm, walkJob]) {
      const found = await search(`as=${as}`);
      assert.deepEqual(places(found), own, as);
      assert.equal(found.total, 4, as);
    }
    const jobs = await search(`as=${walk.thread}&place=jobs,tools`);
    assert.deepEqual(places(jobs), [walk.thread, walkJob].sort());
    for (const where of [realRoom.id, "#search-reach-real", otherRoom.id, ids.vent, other.thread, "dm_vent", "Vent"]) {
      const named = await search(`as=${walk.thread}&in=${encodeURIComponent(where)}`);
      assert.equal(named.total, 0, where);
    }
    assert.deepEqual(places(await search(`as=${walk.thread}&in=${testRoom.id}`)), [testRoom.id]);
  });

  test("a real agent's search finds what the owner's finds, with no test agent's thread or room", async () => {
    const owner = await search("");
    assert.deepEqual(places(owner), [ids.vent, plain, realRoom.id, "dm_vent"].sort());
    for (const as of [ids.vent, plain]) {
      const real = await search(`as=${as}`);
      assert.deepEqual(real.hits.map(hit => hit.id), owner.hits.map(hit => hit.id), as);
      assert.equal(real.total, owner.total, as);
    }
  });
});
