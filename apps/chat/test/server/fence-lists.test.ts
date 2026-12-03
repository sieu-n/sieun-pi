/**
 * A test agent's fenced reads of this server (server/fence-guard.ts) show only its own agent, threads, jobs and rooms:
 * 1. GET /api/agents, /api/jobs, /api/directory, /api/rooms, /api/dms and /api/conversations keep its own rows, so no real agent's name or
 *    preview, no other test agent and no room it is not in shows;
 * 2. a read of another agent's or another thread's routes, and of the owner's feeds such as /api/boards, /api/for-you and /api/sidebar, is a
 *    403 that names no test, while its own agent's and its own thread's routes still answer;
 * 3. the owner's same reads, with no header, keep every row.
 * On 12-03 two blind runs' work threads read GET /api/agents with curl, and the rows' previews showed the designer's and API portal's newest
 * tool calls, about agent factory's fresh-builder test and its swap-in replay (threads 8a70cf2b entry 95, d06eb712 entry 273).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/fence-lists.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AgentSummary, Room } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };
type Row = { id: string; name?: string; agent?: { id: string } | string };

describe("a test agent's fenced lists show only its own agent, threads, jobs and rooms", () => {
  let s: Running;
  let walk: Made;
  let other: Made;
  let walkJob: string;
  let walkComm: string;
  let ownRoom: Room;
  let otherRoom: Room;
  let realRoom: Room;

  before(async () => {
    s = await start({ wordMs: 0 });
    walk = (await s.send<Made>("POST", "/api/agents", { name: "lists walk", test: true })).body;
    other = (await s.send<Made>("POST", "/api/agents", { name: "lists other walk", test: true })).body;
    walkComm = (await until(async () => s.app.agents.record(walk.id)?.comm?.[walk.room], Boolean))!;
    walkJob = (await s.app.host.create({ name: "lists walk job" })).id;
    s.app.agents.fileJob(walkJob, s.app.agents.record(walk.id)!);
    const otherJob = (await s.app.host.create({ name: "lists other walk job" })).id;
    s.app.agents.fileJob(otherJob, s.app.agents.record(other.id)!);
    ownRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "lists-own-room", members: [walk.id], test: true })).body;
    otherRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "lists-other-room", members: [other.id], test: true })).body;
    realRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "lists-real-room", members: [agents.vent] })).body;
    await s.app.threads.refresh();
  });
  after(async () => {
    await s.close();
  });

  const fenced = async (path: string) => {
    const response = await fetch(s.base + path, { headers: { [FENCE_AGENT_HEADER]: walk.id } });
    return { status: response.status, text: await response.text() };
  };
  const rows = (text: string): Row[] => JSON.parse(text) as Row[];
  const agentOf = (row: Row): string | undefined => (typeof row.agent === "object" ? row.agent.id : row.agent);

  // Each list's text holds no other agent's, job's or room's id or name.
  const none = (text: string) => assert.doesNotMatch(text, new RegExp(`${agents.vent}|${ids.vent}|lists other walk|${other.id}|${otherRoom.id}|${realRoom.id}|lists-real-room`));

  // A real agent finds itself in each list, so an empty list read from inside the fence tells it apart (chat release-2581d97: agents 0,
  // rooms 0, directory 0 of each).
  test("GET /api/agents holds its own agent alone", async () => {
    assert.ok((await s.get<Row[]>("/api/agents")).some(row => row.id === agents.vent), "the owner's list holds a real agent");
    assert.ok((await s.get<Row[]>("/api/agents?test=1")).some(row => row.id === other.id), "and another test agent");
    for (const path of ["/api/agents", "/api/agents?test=1", "/api/agents?archived=1"]) {
      const got = await fenced(path);
      assert.equal(got.status, 200, got.text);
      assert.deepEqual(rows(got.text).map(row => row.id), [walk.id], path);
      none(got.text);
    }
  });

  test("GET /api/jobs holds its own jobs alone", async () => {
    assert.ok((await s.get<Row[]>("/api/jobs")).length > 0, "the owner's list holds real agents' jobs");
    for (const path of ["/api/jobs", `/api/jobs?agent=${walk.id}`, "/api/jobs?archived=1"]) {
      const got = await fenced(path);
      assert.equal(got.status, 200, got.text);
      assert.ok(rows(got.text).some(row => row.id === walkJob), `${path}: ${got.text}`);
      assert.ok(rows(got.text).every(row => agentOf(row) === walk.id), got.text);
      none(got.text);
    }
    assert.deepEqual(rows((await fenced(`/api/jobs?agent=${agents.vent}`)).text), []);
    assert.deepEqual(rows((await fenced(`/api/jobs?agent=${other.id}`)).text), []);
  });

  test("GET /api/directory holds its own agent, jobs and rooms alone", async () => {
    const got = await fenced("/api/directory");
    assert.equal(got.status, 200, got.text);
    const lists = JSON.parse(got.text) as { agents: Row[]; jobs: Row[]; rooms: Row[] };
    assert.deepEqual(lists.agents.map(row => row.id), [walk.id]);
    assert.ok(lists.jobs.some(row => row.id === walkJob) && lists.jobs.every(row => agentOf(row) === walk.id), got.text);
    assert.deepEqual(lists.rooms.map(row => row.id), [ownRoom.id]);
    none(got.text);
  });

  test("GET /api/rooms holds the rooms it is a member of alone", async () => {
    for (const path of ["/api/rooms", "/api/rooms?test=1"]) {
      const got = await fenced(path);
      assert.equal(got.status, 200, got.text);
      assert.deepEqual(rows(got.text).map(row => row.id), [ownRoom.id], path);
      none(got.text);
    }
  });

  test("GET /api/dms holds its own DM alone", async () => {
    const got = await fenced("/api/dms");
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(rows(got.text).map(row => row.id), [walk.room]);
    none(got.text);
  });

  test("GET /api/conversations holds its own DM, threads, jobs and rooms alone", async () => {
    for (const path of ["/api/conversations", "/api/conversations?archived=1"]) {
      const got = await fenced(path);
      assert.equal(got.status, 200, got.text);
      const shown = rows(got.text).map(row => row.id);
      for (const own of [walk.room, walk.thread, walkJob, ownRoom.id]) assert.ok(shown.includes(own), `${path} holds ${own}: ${got.text}`);
      assert.ok(shown.every(id => [walk.thread, walkJob, walk.room, ownRoom.id].includes(id.split(":")[0]!)), got.text);
      assert.ok(!shown.includes(walkComm), "a comm thread is in no one's list");
      none(got.text);
    }
  });

  test("other agents' and threads' routes and the owner's feeds are refused, and its own still answer", async () => {
    for (const path of [
      `/api/agents/${agents.vent}/duties`, `/api/agents/${agents.vent}/folder`, `/api/agents/${other.id}/jobs`, `/api/threads/${ids.vent}/board`,
      `/api/threads/${other.thread}/jobs`, "/api/boards", "/api/for-you", "/api/sidebar", "/api/search/recent", "/api/pages", "/api/later",
      "/api/usage", "/api/hosts",
    ]) {
      const got = await fenced(path);
      assert.equal(got.status, 403, `${path}: ${got.text}`);
      // The refusal names the path it was asked, whose ids here hold "walk", and no word of its own that tells a test.
      assert.doesNotMatch(got.text.replaceAll(other.id, "").replaceAll(other.thread, ""), /test|fenced|copy|overlay|blind|walk/i, path);
    }
    for (const path of [`/api/agents/${walk.id}/folder`, `/api/agents/${walk.id}/jobs`, `/api/threads/${walk.thread}/jobs`, `/api/threads/${walkJob}/board`, "/api/corrections"]) {
      const got = await fenced(path);
      assert.notEqual(got.status, 403, `${path}: ${got.text}`);
    }
  });

  test("the owner's reads keep every row", async () => {
    assert.ok((await s.get<Row[]>("/api/rooms")).some(row => row.id === realRoom.id));
    assert.ok((await s.get<Row[]>("/api/rooms?test=1")).some(row => row.id === otherRoom.id));
    assert.ok((await s.get<Row[]>("/api/dms")).some(row => row.id === other.room));
    assert.ok((await s.get<{ agents: Row[] }>("/api/directory")).agents.some(row => row.id === agents.vent));
  });
});
