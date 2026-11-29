/**
 * What a save of the rooms costs the thread list (server/threads.ts `summariesFresh`, `forgetRooms`; server/agent-store.ts `saveFeed`):
 * a member change builds again the summaries of that agent alone, a post that moves a feed cursor or a room's read mark (server/store.ts
 * `saveMarks`) builds none, and a thread list read with no summary dropped or built compares nothing. Until 11-29 each save of rooms.json dropped every thread's summaries: the 20 member
 * changes of a walk step built 5,300 threads' summaries again each (7.5 MB a second), and so did each agent turn that moved a feed cursor.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/summaries-kept.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Room } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { start, until, type Running } from "./helpers.ts";

describe("the thread summaries after a save of the rooms", () => {
  let s: Running;
  let room: Room;
  const built: string[] = [];
  const inner = () => s.app.threads as unknown as { buildAgentsOf(row: { id: string }): unknown[]; agentCache: Map<string, string> };

  before(async () => {
    s = await start({ wordMs: 0 });
    const made = await s.send("POST", "/api/rooms", { kind: "channel", name: "summaries-walk", members: [agents.vent] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    room = made.body as Room;
    // The member's comm thread is made once; from here a member change saves the rooms and nothing else.
    await s.send("POST", `/api/rooms/${room.id}/members`, { agents: [agents.crawler] });
    await until(async () => s.app.agents.record(agents.crawler)!.comm?.[room.id], id => id !== undefined);
    assert.equal((await s.send("DELETE", `/api/rooms/${room.id}/members/${agents.crawler}`)).status, 200);
    await s.app.threads.refresh();
    await s.app.threads.refresh();
    assert.ok(!s.app.threads.agent(agents.crawler)!.rooms.includes(room.id));
    const build = inner().buildAgentsOf.bind(s.app.threads);
    inner().buildAgentsOf = row => { built.push(row.id); return build(row); };
  });
  after(async () => {
    await s.close();
  });

  test("a thread list read with nothing changed builds no summary and compares no agent row", async () => {
    built.length = 0;
    const kept = inner().agentCache;
    await s.app.threads.refresh();
    assert.deepEqual(built, []);
    assert.equal(inner().agentCache, kept, "the read made no new map of the agents' rows");
  });

  test("a member added or removed builds that agent's summaries alone, and an archived room each member's", async () => {
    const threads = s.app.threads;
    built.length = 0;
    const saves = s.app.agentStore.version;
    assert.equal((await s.send("POST", `/api/rooms/${room.id}/members`, { agents: [agents.crawler] })).status, 200);
    assert.ok(s.app.agentStore.version > saves, "the member change saved the rooms");
    await threads.refresh();
    assert.ok(threads.agent(agents.crawler)!.rooms.includes(room.id), "the agent's summary names its new room");
    assert.deepEqual([...new Set(built)], [ids.crawler], "one agent's summaries were built");
    assert.ok(threads.agent(agents.vent)!.rooms.includes(room.id), "a member no change touched keeps its rooms");

    built.length = 0;
    assert.equal((await s.send("DELETE", `/api/rooms/${room.id}/members/${agents.crawler}`)).status, 200);
    await threads.refresh();
    assert.ok(!threads.agent(agents.crawler)!.rooms.includes(room.id));
    assert.deepEqual([...new Set(built)], [ids.crawler]);

    built.length = 0;
    assert.equal((await s.send("PATCH", `/api/rooms/${room.id}`, { archived: true })).status, 200);
    await threads.refresh();
    assert.ok(!threads.agent(agents.vent)!.rooms.includes(room.id), "an archived room is in no member's summary");
    assert.deepEqual([...new Set(built)], [ids.vent]);
  });

  test("a room's read mark and a sidebar pref save state.json and build no summary", async () => {
    const dm = s.app.agents.record(agents.vent)!.room;
    await s.app.threads.refresh();
    built.length = 0;
    const saves = s.app.store.version;
    for (const id of [ids.generalChannel, dm]) assert.equal((await s.send("POST", `/api/c/${id}/read`, {})).status, 200, id);
    assert.equal((await s.send("PUT", `/api/c/${ids.generalChannel}/prefs`, { muted: true })).status, 200);
    assert.equal((await s.send("PUT", `/api/c/${ids.generalChannel}/prefs`, { muted: false })).status, 200);
    await s.app.threads.refresh();
    assert.deepEqual(built, [], "no summary is built after them");
    assert.equal(s.app.store.version, saves, "none counts as a change of what the thread summaries read");
  });

  test("an agent's turn that moves its feed cursor saves rooms.json and counts as no change of the records or the rooms", async () => {
    const dm = s.app.agents.record(agents.vent)!.room;
    const cursor = () => JSON.stringify(s.app.agentStore.rooms.feed[agents.vent]);
    await s.app.threads.refresh();
    const before = s.app.agentStore.version;
    const at = cursor();
    const sent = await s.send("POST", `/api/c/${dm}/send`, { text: "summaries kept?", requestId: "summaries-1" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    await until(async () => { await s.app.threads.refresh(); return cursor(); }, now => now !== at);
    assert.equal(s.app.agentStore.version, before);
  });
});
