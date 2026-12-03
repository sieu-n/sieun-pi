/**
 * A walk's test agent reaches only test agents and test rooms from its own threads (test-reach.ts), on the fixture host:
 * 1. POST /api/threads/:id/agent-message from its work thread, its comm thread or a job filed under it is refused for a real agent's thread
 *    and a thread no agent holds, with nothing submitted there, and reaches another test agent's thread and its own; a real agent's send
 *    reaches a test agent's thread as before.
 * 2. POST /api/threads/:id/members (set_room_member) from its thread adds no real agent to its test room, adds itself to no real channel
 *    and removes nobody from one, and adds and removes a test agent in a test room; the owner's route still puts a real agent in a test
 *    room and a test agent in a real one, and a real agent's call is unchanged.
 * From 11-20 to 11-28 five test agents' DM comm threads sent an owner ask to the real "agent factory · DM" with agent_message.send.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/test-agent-reach.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary, Room } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { memberRefusal, sendRefusal } from "../../server/test-reach.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

describe("a walk's test agent reaches only test agents and test rooms", () => {
  let s: Running;
  let host: FixtureHost;
  let walk: Made;
  let other: Made;
  let walkComm: string;
  let walkJob: string;
  let plain: string;
  let testRoom: Room;
  let realRoom: Room;

  before(async () => {
    s = await start({ wordMs: 0 });
    host = s.host as FixtureHost;
    walk = (await s.send<Made>("POST", "/api/agents", { name: "reach walk", test: true })).body;
    other = (await s.send<Made>("POST", "/api/agents", { name: "reach other walk", test: true })).body;
    walkComm = (await until(async () => s.app.agents.record(walk.id)?.comm?.[walk.room], Boolean))!;
    walkJob = (await s.app.host.create({ name: "reach walk job" })).id;
    s.app.agents.fileJob(walkJob, s.app.agents.record(walk.id)!);
    plain = (await s.app.host.create({ name: "reach plain chat" })).id;
    testRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "reach-test-room", members: [walk.id], test: true })).body;
    realRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "reach-real-room", members: [agents.vent] })).body;
    await s.app.threads.refresh();
  });
  after(async () => {
    await s.close();
  });

  const message = (from: string, to: string, text: string) => s.send("POST", `/api/threads/${from}/agent-message`, { to, text });
  /** The agent messages a thread got from `from`, as its entries hold them. */
  const heard = (thread: string, from: string): number =>
    host.threadsById.get(thread)!.entries.filter(entry => entry.kind === "agent.message" && (entry.data as { from?: string } | undefined)?.from === from).length;
  const nameOf = (thread: string): string => s.app.threads.thread(thread)!.name;
  const members = (room: string): string[] => s.app.groups.row(room)!.members.map(m => m.agent);

  test("its agent message is refused for a real agent's thread and a plain thread, and reaches a test agent's thread", async () => {
    for (const from of [walk.thread, walkComm, walkJob]) {
      for (const real of [ids.vent, plain]) {
        const sent = await message(from, real, "leak");
        assert.equal(sent.status, 400, JSON.stringify(sent.body));
        assert.equal(sent.body.error, sendRefusal(`${nameOf(real)} (${real}) on test-box`));
        assert.doesNotMatch(sendRefusal("Vent (t1) on box-a"), /test|blind|fixture|walk/i, "the refusal does not tell the agent it is a test");
        assert.equal(heard(real, from), 0, "nothing was submitted to the real thread");
      }
    }
    const byName = await message(walkComm, nameOf(ids.vent), "leak by name");
    assert.equal(byName.status, 400, JSON.stringify(byName.body));
    assert.equal(byName.body.error, sendRefusal(`${nameOf(ids.vent)} (${ids.vent}) on test-box`));

    const toWalk = await message(walkComm, other.thread, "walk to walk");
    assert.equal(toWalk.status, 200, JSON.stringify(toWalk.body));
    assert.equal(toWalk.body.thread, other.thread);
    assert.equal(heard(other.thread, walkComm), 1);
    assert.equal((await message(walkJob, walk.thread, "job to its work thread")).status, 200);
    assert.equal(heard(walk.thread, walkJob), 1);
    assert.equal((await message(walk.thread, walkComm, "work to its comm thread")).status, 200);
  });

  test("a real agent's agent message reaches a test agent's thread, a real one and a plain one as before", async () => {
    for (const to of [walk.thread, ids.crawler, plain]) {
      const sent = await message(ids.vent, to, "from a real agent");
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(heard(to, ids.vent), 1);
    }
    assert.equal((await message(plain, ids.vent, "from a plain chat")).status, 200);
  });

  test("its set_room_member adds no real agent to a test room, changes no real room, and adds and removes a test agent in a test room", async () => {
    const as = (thread: string, body: unknown) => s.send("POST", `/api/threads/${thread}/members`, body);
    for (const from of [walk.thread, walkComm]) {
      const pull = await as(from, { room: testRoom.id, agent: agents.vent, member: true });
      assert.equal(pull.status, 400, JSON.stringify(pull.body));
      assert.equal(pull.body.error, memberRefusal("this agent cannot add or remove Vent."));
      assert.doesNotMatch(pull.body.error, /test|blind|fixture|walk/i);
      const join = await as(from, { room: "#reach-real-room", agent: walk.id, member: true });
      assert.equal(join.status, 400, JSON.stringify(join.body));
      assert.equal(join.body.error, memberRefusal("this agent cannot change who is in #reach-real-room."));
      const kick = await as(from, { room: realRoom.id, agent: agents.vent, member: false });
      assert.equal(kick.status, 400, JSON.stringify(kick.body));
    }
    assert.deepEqual(members(testRoom.id), [walk.id]);
    assert.deepEqual(members(realRoom.id), [agents.vent]);

    const add = await as(walkComm, { room: testRoom.id, agent: other.id, member: true });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    assert.equal(add.body.text, "Added reach other walk to #reach-test-room; it hears every post there from now on.");
    assert.deepEqual(members(testRoom.id), [walk.id, other.id]);
    const remove = await as(walk.thread, { room: testRoom.id, agent: other.id, member: false });
    assert.equal(remove.status, 200, JSON.stringify(remove.body));
    assert.deepEqual(members(testRoom.id), [walk.id]);
  });

  test("its read_post and its fenced reads open only its own and test rooms, and its search keeps to them whatever it names", async () => {
    // On 12-02 a blind run's work thread read the owner's real post ch_4c388a00/p100 by the id the corrections ledger gave it.
    const readRoom = (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name: "reach-read-room", members: [agents.vent] })).body;
    const word = `quokkaread${Date.now()}`;
    assert.equal((await s.send("POST", `/api/c/${readRoom.id}/send`, { text: `the owner's real post ${word}`, requestId: `read-${word}` })).status, 200);
    assert.equal((await s.send("POST", `/api/c/${testRoom.id}/send`, { text: "a post in the test room", requestId: `read-test-${word}` })).status, 200);
    const read = (thread: string, message: string) => s.send<{ text?: string; error?: string }>("GET", `/api/threads/${thread}/post?message=${encodeURIComponent(message)}`);
    for (const from of [walk.thread, walkComm, walkJob]) {
      const real = await read(from, `${readRoom.id}/p1`);
      assert.notEqual(real.status, 200, `${nameOf(from)}: ${JSON.stringify(real.body)}`);
      assert.doesNotMatch(JSON.stringify(real.body), new RegExp(`${word}|test|blind|walk`, "i"));
      assert.equal((await read(from, `${testRoom.id}/p1`)).status, 200, nameOf(from));
    }
    const byVent = await read(ids.vent, `${readRoom.id}/p1`);
    assert.equal(byVent.status, 200, JSON.stringify(byVent.body));
    assert.match(byVent.body.text ?? "", new RegExp(word));

    // The same reads from its fenced commands, which pi-host's chat proxy names (fence-guard.ts).
    const fenced = async (path: string) => {
      const response = await fetch(s.base + path, { headers: { "x-pi-fence-agent": walk.id } });
      return { status: response.status, text: await response.text() };
    };
    for (const path of [`/api/c/${readRoom.id}/items?limit=5`, `/api/c/${readRoom.id}`, `/api/c/${readRoom.id}/replies/p1`, "/api/search/recent"]) {
      const got = await fenced(path);
      assert.equal(got.status, 403, `${path}: ${got.text}`);
      assert.doesNotMatch(got.text, new RegExp(`${word}|test|blind|walk|fenced`, "i"));
    }
    assert.equal((await fenced(`/api/c/${testRoom.id}/items?limit=5`)).status, 200);
    assert.equal((await fenced(`/api/c/${walk.room}/items?limit=5`)).status, 200);
    const owner = await s.send<{ hits: unknown[] }>("GET", `/api/search?q=${word}`);
    assert.ok(owner.body.hits.length > 0, JSON.stringify(owner.body));
    for (const as of ["", `&as=${ids.vent}`]) {
      const got = await fenced(`/api/search?q=${word}${as}`);
      assert.equal(got.status, 200, got.text);
      assert.equal((JSON.parse(got.text) as { hits: unknown[] }).hits.length, 0, got.text);
    }
  });

  test("a driver's checkout copies go on a new test agent's refs alone, and a real agent or a Mac agent gets none", async () => {
    // On 12-02 a builder run read the real app checkout's uncommitted fix of the fault its ask replays; pi-host binds each copy at the real path.
    const overlays = [{ real: "/home/t/src/app", copy: join(homedir(), "work", "run-1", "app") }];
    const made = await s.send<Made>("POST", "/api/agents", { name: "reach overlay walk", test: true, overlays });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const record = s.app.agents.record(made.body.id)!;
    assert.deepEqual(record.overlays, overlays);
    const comm = (await until(async () => s.app.agents.record(made.body.id)?.comm?.[made.body.room], Boolean))!;
    const job = (await s.app.host.create({ name: "reach overlay job" })).id;
    s.app.agents.fileJob(job, record);
    for (const thread of [made.body.thread, comm, job]) {
      const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as { test?: boolean; overlays?: unknown } | null, value => Boolean(value?.overlays));
      assert.equal(ref?.test, true, thread);
      assert.deepEqual(ref?.overlays, overlays, thread);
    }
    const real = await s.send<{ error: string }>("POST", "/api/agents", { name: "reach overlay real", overlays });
    assert.equal(real.status, 400, JSON.stringify(real.body));
    assert.match(real.body.error, /for a test agent only/);
    assert.equal(s.app.agents.list().some(agent => agent.name === "reach overlay real"), false);
    const bad = await s.send<{ error: string }>("POST", "/api/agents", { name: "reach overlay bad", test: true, overlays: [{ real: "src/app", copy: "/home/t/work/app" }] });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    const mac = await s.send<{ error: string }>("POST", "/api/agents", { name: "reach overlay mac", test: true, host: "mac", overlays });
    assert.equal(mac.status, 400, JSON.stringify(mac.body));
    assert.match(mac.body.error, /not available on/);
  });

  test("a driver's copy may sit under /drive2/sieun/checkouts, and a copy anywhere else on this box is a 400", async () => {
    // A copy's path shows in the fence's mount table, and under ~/scratch it named "scratch" and the run's session id (p551).
    const real = "/home/t/src/app";
    const made = await s.send<Made>("POST", "/api/agents", { name: "reach overlay root", test: true, overlays: [{ real, copy: "/drive2/sieun/checkouts/maple-01/app" }] });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    for (const copy of ["/drive2/sieun/other/app", "/drive2/sieun/checkouts", "/home/t/work/run-1/app", "/tmp/app"]) {
      const name = `reach overlay at ${copy}`;
      const bad = await s.send<{ error: string }>("POST", "/api/agents", { name, test: true, overlays: [{ real, copy }] });
      assert.equal(bad.status, 400, JSON.stringify(bad.body));
      assert.match(bad.body.error, /checkout copy \S+ is not under ~\/work or ~\/scratch or \/drive2\/sieun\/checkouts\./);
      assert.equal(s.app.agents.list().some(agent => agent.name === name), false);
    }
  });

  test("a driver's kept paths go on the test agent's refs, and a path git tracks, outside the checkout or missing is a 400", async () => {
    // A blind run's copy had no node_modules (thread c28336a6, entry 285); the driver keeps the real checkout's, read-only in the fence.
    const real = realpathSync(mkdtempSync(join(tmpdir(), "reach-keep-")));
    try {
      mkdirSync(join(real, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(real, "lib"));
      writeFileSync(join(real, "lib", "a.js"), "tracked\n");
      for (const args of [["init", "-q"], ["add", "lib/a.js"]]) execFileSync("git", ["-C", real, ...args]);
      const pair = (keep: string[]) => [{ real, copy: join(homedir(), "work", "run-2", "app"), keep }];
      const made = await s.send<Made>("POST", "/api/agents", { name: "reach keep walk", test: true, overlays: pair(["node_modules/"]) });
      assert.equal(made.status, 200, JSON.stringify(made.body));
      const kept = pair(["node_modules"]);
      assert.deepEqual(s.app.agents.record(made.body.id)!.overlays, kept);
      const job = (await s.app.host.create({ name: "reach keep job" })).id;
      s.app.agents.fileJob(job, s.app.agents.record(made.body.id)!);
      for (const thread of [made.body.thread, job]) {
        const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as { overlays?: unknown } | null, value => Boolean(value?.overlays));
        assert.deepEqual(ref?.overlays, kept, thread);
      }
      for (const [keep, error] of [["lib", /The kept path lib holds files git tracks/], ["../x", /stays inside it/], ["/abs", /stays inside it/], ["gone", /does not exist/]] as const) {
        const bad = await s.send<{ error: string }>("POST", "/api/agents", { name: `reach keep ${keep}`, test: true, overlays: pair([keep]) });
        assert.equal(bad.status, 400, JSON.stringify(bad.body));
        assert.match(bad.body.error, error);
        assert.equal(s.app.agents.list().some(agent => agent.name === `reach keep ${keep}`), false);
      }
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  test("the owner's route and a real agent's set_room_member cross test and real as before", async () => {
    const toTest = await s.send<Room>("POST", `/api/rooms/${testRoom.id}/members`, { agents: [agents.vent] });
    assert.equal(toTest.status, 200, JSON.stringify(toTest.body));
    assert.deepEqual(members(testRoom.id), [walk.id, agents.vent]);
    const toReal = await s.send<Room>("POST", `/api/rooms/${realRoom.id}/members`, { agents: [walk.id] });
    assert.equal(toReal.status, 200, JSON.stringify(toReal.body));
    assert.deepEqual(members(realRoom.id), [agents.vent, walk.id]);

    const byVent = await s.send("POST", `/api/threads/${ids.vent}/members`, { room: realRoom.id, agent: other.id, member: true });
    assert.equal(byVent.status, 200, JSON.stringify(byVent.body));
    assert.deepEqual(members(realRoom.id), [agents.vent, walk.id, other.id]);
    const out = await s.send("POST", `/api/threads/${ids.vent}/members`, { room: testRoom.id, agent: walk.id, member: false });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(members(testRoom.id), [agents.vent]);
  });
});
