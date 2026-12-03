/**
 * Archiving a walk's test agent removes its folder from the agents dir, which the wiki mounts as `agents/`, and a real agent keeps its
 * folder on archive (#sw-factory-build p237, "agents folder full of slop clean up"). Its test rooms are archived with it, and the board
 * clock's next pass removes its duties file and folder in the data dir.
 * Run: TMPDIR=/tmp/<short> node apps/chat/scripts/spec-clean.mjs -- node --test --test-force-exit --test-isolation=none test/server/test-agent-folder.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary, Room } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";
import { ownFolder } from "../../../../packages/pi-host/src/durable/own-ledger.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

/** Makes an agent, gives its folder a page as a job's wiki write would, archives it and answers its folder. */
async function archived(name: string, testAgent: boolean): Promise<string> {
  const agent = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name, ...(testAgent ? { test: true } : {}) })).body;
  const record = s.app.agents.record(agent.id)!;
  const dir = join(s.app.config.agentsDir, record.slug);
  mkdirSync(join(dir, "work"), { recursive: true });
  writeFileSync(join(dir, "work", "notes.html"), "<h1>notes</h1>");
  // The folder of its own files beside it, which pi-host makes for a test agent (own-ledger.ts `ownFolder`).
  mkdirSync(join(ownFolder(dir), ".tmp"), { recursive: true });
  assert.equal((await s.send("PATCH", `/api/c/${agent.thread}`, { archived: true })).status, 200);
  await until(async () => s.app.agents.record(agent.id)?.archived, Boolean);
  await s.app.agents.dropped();
  return dir;
}

test("archiving a test agent removes its folder from the agents dir", async () => {
  const dir = await archived("blind folder probe", true);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(ownFolder(dir)), false, "the folder of its own files beside it goes too");
});

test("a test agent's folder written again after its archive is removed on the next thread list read", async () => {
  const dir = await archived("late write probe", true);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "working-memory.md"), "late turn");
  await until(async () => {
    await s.app.threads.poll();
    return existsSync(dir);
  }, gone => !gone);
});

test("a server start removes the folder an archived test agent wrote again before the start", async () => {
  const dir = await archived("restart probe", true);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "working-memory.md"), "late turn before a restart");
  const { store, state, host, config } = s.app.agents;
  const restarted = new (s.app.agents.constructor as new (...args: unknown[]) => typeof s.app.agents)(store, state, host, config);
  restarted.follow(new Map());
  await restarted.dropped();
  assert.equal(existsSync(dir), false);
});

test("archiving a real agent keeps its folder", async () => {
  const dir = await archived("real folder probe", false);
  assert.equal(existsSync(join(dir, "work", "notes.html")), true);
});

test("a test room is archived with its last unarchived test agent, and a plain room it was in stays open", async () => {
  // blind-replies.mjs archived its agent and never its channel: on 11-29 the rooms store held 405 open channels named blind-replies-*.
  const make = async (name: string) => (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name, test: true })).body;
  const [first, second] = [await make("blind room probe a"), await make("blind room probe b")];
  const room = async (name: string, members: string[], test: boolean) =>
    (await s.send<Room>("POST", "/api/rooms", { kind: "channel", name, members, ...(test ? { test: true } : {}) })).body.id;
  const alone = await room("blind-room-alone", [first.id], true);
  const shared = await room("blind-room-shared", [first.id, second.id], true);
  const plain = await room("blind-room-plain", [first.id], false);
  const open = async () => (await s.get<Room[]>("/api/rooms?test=1")).map(r => r.id);

  assert.equal((await s.send("PATCH", `/api/c/${first.thread}`, { archived: true })).status, 200);
  await until(open, ids => !ids.includes(alone));
  const left = await open();
  assert.deepEqual([shared, plain].filter(id => !left.includes(id)), [], "a room with a test agent left, and a plain room, stay open");

  assert.equal((await s.send("PATCH", `/api/c/${second.thread}`, { archived: true })).status, 200);
  await until(open, ids => !ids.includes(shared));
  assert.ok((await open()).includes(plain));
});

test("the board clock removes an archived test agent's duties file and data folder, and keeps a real agent's", async () => {
  // Each new agent gets the Area review duty, paused on a test agent: on 11-29 480 of the 508 folders under the data dir's agents/ held
  // only such a file of an archived test agent.
  const kept = (id: string) => s.app.boards.dutiesKept(id)?.duties.length ?? 0;
  const made: Record<string, AgentSummary & { thread: string }> = {};
  for (const [key, test] of [["walk", true], ["real", false]] as const) {
    made[key] = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: `duty data probe ${key}`, ...(test ? { test: true } : {}) })).body;
    assert.equal(kept(made[key].id), 1, "the Area review duty");
    mkdirSync(join(s.app.config.dataDir, "agents", made[key].id, "duties"), { recursive: true });
    assert.equal((await s.send("PATCH", `/api/c/${made[key].thread}`, { archived: true })).status, 200);
    await until(async () => s.app.agents.record(made[key]!.id)?.archived, Boolean);
  }
  await s.app.boards.tick();
  assert.equal(kept(made.walk!.id), 0);
  assert.equal(existsSync(join(s.app.config.dataDir, "agents", made.walk!.id)), false);
  assert.equal(kept(made.real!.id), 1);
  assert.equal(existsSync(join(s.app.config.dataDir, "agents", made.real!.id, "duties")), true);
  await s.app.boards.tick();
});
