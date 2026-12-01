/**
 * search_history and walk test agents (scope.ts `readTestThreads`, the chat's test-threads.json): a test agent's search finds only its own
 * threads, with no Prime session, no real agent's thread and no other test agent's run, and a real agent's search leaves every walk thread
 * out. The owner's search, which carries no caller, still finds everything. On 12-01 2 of 84 blind runs saw an earlier blind run of their
 * ask through their own search.
 * Run: cd packages/pi-history && node --import tsx --test --test-force-exit --test-isolation=none test/test-threads.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { historyGet } from "../src/client.ts";
import { type SearchResult, startServer } from "../src/server.ts";
import { makeDurable, makeIndex } from "./fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-history-tests-"));
const T = Date.parse("2026-12-01T00:00:00Z");
const PRIME = "01a10001-0000-7000-8000-000000000000";
const WALK = ["walk-work", "walk-job", "walk-comm"];
const OTHER_WALK = "other-walk";
const DROPPED = "dropped-walk";
const REAL = "real-work";

const hosts = join(dir, "hosts.json");
writeFileSync(hosts, JSON.stringify({ hosts: [{ name: "us-metal02", hostname: "metal-test" }] }));
const db = join(dir, "history.db");
makeIndex(db, [{ session: PRIME, name: "frontend bro" }], [{ session: PRIME, at: T, kind: "user", text: "the quoll ask in a Prime chat" }]).close();
const durable = join(dir, "durable.sqlite");
const threads = [...WALK, OTHER_WALK, DROPPED, REAL];
makeDurable(durable, threads.map(id => ({ id, name: id })),
  threads.map((thread, i) => ({ thread, kind: "pi.assistant", author: "agent", at: T + (i + 1) * 60_000, text: `the quoll ask in ${thread}` }))).close();
const testThreads = join(dir, "test-threads.json");
writeFileSync(testThreads, JSON.stringify({ v: 1, agents: { "ag_walk": WALK, "ag_other-walk": [OTHER_WALK] }, others: [DROPPED] }));
const settings = join(dir, "settings.json");
writeFileSync(settings, JSON.stringify({ box: "us-metal02", peers: hosts, agentScope: "all", durableIndexes: [durable], testThreads }));
const socket = join(dir, "history.sock");

let server: { close(): Promise<void> };
before(async () => { server = await startServer({ socket, dbPath: db, settingsFile: settings }); });
after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });

const search = (params: Record<string, string>) => historyGet<SearchResult>("/v1/search", { q: "quoll", limit: "100", ...params }, socket);
const sessions = (result: SearchResult): string[] => result.hits.map(hit => hit.session).sort();

test("a walk test agent's search finds only its own threads, from each of them", async () => {
  for (const caller of WALK) {
    const result = await search({ caller });
    assert.deepEqual(sessions(result), [...WALK].sort(), caller);
    assert.equal(result.total, WALK.length, caller);
  }
  assert.deepEqual(sessions(await search({ caller: OTHER_WALK })), [OTHER_WALK]);
});

test("a real agent's search leaves out every walk thread, and the owner's still finds them", async () => {
  const real = await search({ caller: REAL });
  assert.deepEqual(sessions(real), [PRIME, REAL].sort());
  assert.equal(real.total, 2);
  const owner = await search({});
  assert.deepEqual(sessions(owner), [PRIME, ...threads].sort());
  assert.equal(owner.total, threads.length + 1);
});

test("with no test-threads.json every caller's search is as before", async () => {
  rmSync(testThreads);
  assert.equal((await search({ caller: REAL })).total, threads.length + 1);
  assert.equal((await search({ caller: WALK[0]! })).total, threads.length + 1);
});
