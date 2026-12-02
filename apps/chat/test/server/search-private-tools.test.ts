/**
 * An agent with `privateTools` (`PUT /api/agents/:id/private-tools`) keeps its tool calls and tool output out of every search: its tool
 * results and the call arguments pi-host writes into its answers' text are found by no search_messages query, no `full` read of a hit and
 * no Cmd K search, in its work thread and its job threads alike. Its answers' own words stay searchable, and another agent's tool output
 * is found as before. On 12-02 search held every tool row of vent's 136 threads, and vent's calls carry the API keys it handles.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/search-private-tools.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary, SearchResult } from "../../web/src/lib/api/types.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { filterText, type Cond } from "../../server/search-engine.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

let s: Running;
let secret: Made;
let late: Made;
let plain: Made;
const jobs = new Map<string, string>();
const filters: string[] = [];

let clock = Date.now() - 600_000;
let call = 0;
/** One answer with its own words and a bash call, and that call's output, each carrying its marker plus `tag`. */
const work = (thread: string, tag: string) => {
  const host = s.host as FixtureHost;
  const fake = host.threadsById.get(thread)!;
  const id = `call-${++call}`;
  host.append(fake, 1, {
    kind: "pi.assistant",
    model: [{
      role: "assistant", content: [{ type: "text", text: `checking the wordnote${tag} first` }, { type: "toolCall", id, name: "bash", arguments: { command: `curl -H 'key: callmark${tag}'` } }],
      provider: "anthropic", model: "claude-opus-5-5", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse", timestamp: clock++,
    }],
  });
  host.append(fake, 1, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: `{"api_key": "outmark${tag}"}` }], isError: false, timestamp: clock++ }] });
};

const search = (query: string) => s.get<SearchResult>(`/api/search?limit=100&${query}`);
const threadsOf = (result: SearchResult) => [...new Set(result.hits.map(hit => hit.conversation.id.replace(/:\d+$/, "")))].sort();
const flag = (agent: Made, on: boolean) => s.send<{ agent: string; privateTools: boolean }>("PUT", `/api/agents/${agent.id}/private-tools`, { privateTools: on });

before(async () => {
  s = await start({ wordMs: 0 });
  const engine = s.app.searchEngine;
  // A search Meilisearch does not answer within this wait comes from memory without the indexed entries, which on a loaded box read as 0.
  engine.meiliWaitMs = 60_000;
  const ask = engine.search.bind(engine);
  engine.search = (q: string, where: Cond, opts, split) => {
    filters.push(filterText(where));
    return ask(q, where, opts, split);
  };
  for (const name of ["private tools secret", "private tools late", "private tools plain"]) {
    const made = (await s.send<Made>("POST", "/api/agents", { name })).body;
    const job = (await s.app.host.create({ name: `${name} job` })).id;
    s.app.agents.fileJob(job, s.app.agents.record(made.id)!);
    jobs.set(made.id, job);
    if (name.endsWith("secret")) secret = made;
    else if (name.endsWith("late")) late = made;
    else plain = made;
  }
  await s.app.threads.refresh();
  const set = await flag(secret, true);
  assert.equal(set.status, 200, JSON.stringify(set.body));
  for (const agent of [secret, late, plain]) {
    work(agent.thread, "alpha");
    work(jobs.get(agent.id)!, "alpha");
  }
  await engine.settled();
});
after(() => s.close());

test("a private agent's tool output and call arguments are found by no search, scoped or not, and another agent's are", async () => {
  const own = [plain.thread, jobs.get(plain.id)!].sort();
  for (const marker of ["outmarkalpha", "callmarkalpha"]) {
    for (const query of [`q=${marker}`, `q=${marker}&place=tools,jobs`, `q=${marker}&brief=1`, `q=${marker}&sort=recent`]) {
      const found = await search(query);
      assert.deepEqual(threadsOf(found), [...own, late.thread, jobs.get(late.id)!].sort(), query);
      assert.equal(found.total, 4, query);
    }
    for (const thread of [secret.thread, jobs.get(secret.id)!]) {
      const scoped = await search(`q=${marker}&in=${encodeURIComponent(thread)}`);
      assert.equal(scoped.total, 0, `${marker} in ${thread}`);
    }
  }
  const listed = await search(`place=tools&in=${encodeURIComponent(jobs.get(secret.id)!)}`);
  assert.equal(listed.total, 0, "a filter-only listing of the private job's tool output found rows");
});

test("a private agent's answers stay searchable by their own words, and their full text holds no call", async () => {
  const found = await search(`q=wordnotealpha&in=${encodeURIComponent(jobs.get(secret.id)!)}`);
  assert.equal(found.total, 1);
  const hit = found.hits[0]!;
  const text = `${hit.snippet}\n${hit.text ?? ""}`;
  assert.ok(text.includes("wordnotealpha"), text);
  assert.ok(!text.includes("callmark") && !text.includes("curl"), text);
  const all = await search("q=wordnotealpha");
  assert.ok(threadsOf(all).includes(secret.thread) && threadsOf(all).includes(plain.thread));
});

test("the agent row says privateTools, and private-tool-threads.json lists its work, job and comm threads", async () => {
  const rows = await s.get<AgentSummary[]>("/api/agents");
  assert.equal(rows.find(row => row.id === secret.id)?.privateTools, true);
  assert.equal(rows.find(row => row.id === plain.id)?.privateTools, undefined);
  const file = join(s.app.agentStore.dir, "private-tool-threads.json");
  const read = await until(async () => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { v: number; agents: Record<string, string[]> }) : undefined), Boolean);
  assert.equal(read!.v, 1);
  assert.deepEqual(Object.keys(read!.agents), [secret.id]);
  const record = s.app.agents.record(secret.id)!;
  const expected = [record.workThread, jobs.get(secret.id)!, ...Object.values(record.comm ?? {})];
  assert.ok(Object.values(record.comm ?? {}).length > 0, "the agent has no comm thread to list");
  assert.deepEqual([...read!.agents[secret.id]!].sort(), [...new Set(expected)].sort());
  const bad = await s.send("PUT", `/api/agents/${secret.id}/private-tools`, { privateTools: "yes" });
  assert.equal(bad.status, 400);
});

test("an agent flagged after its tool rows were indexed loses them at once, and Meilisearch drops them once scrubbed", async () => {
  const before = await search("q=outmarkalpha");
  assert.ok(threadsOf(before).includes(late.thread), "the late agent's tool output was not indexed before its flag");
  assert.equal((await flag(late, true)).status, 200);
  for (const marker of ["outmarkalpha", "callmarkalpha"]) {
    const found = await search(`q=${marker}`);
    assert.deepEqual(threadsOf(found), [plain.thread, jobs.get(plain.id)!].sort(), marker);
    assert.equal(found.total, 2, marker);
  }
  assert.ok(filters.at(-1)!.includes(jobs.get(late.id)!), "the unscrubbed thread is not in the filter");
  await s.app.searchEngine.scrubPrivate();
  for (const marker of ["outmarkalpha", "callmarkalpha"]) {
    const found = await search(`q=${marker}`);
    assert.equal(found.total, 2, marker);
    assert.ok(!filters.at(-1)!.includes(jobs.get(late.id)!), "the scrubbed thread is still named in the filter");
  }
  const kept = await search(`q=wordnotealpha&in=${encodeURIComponent(jobs.get(late.id)!)}`);
  assert.equal(kept.total, 1);
  assert.ok(!`${kept.hits[0]!.snippet}${kept.hits[0]!.text ?? ""}`.includes("callmark"));
  work(jobs.get(late.id)!, "omega");
  await s.app.searchEngine.settled();
  assert.equal((await search("q=outmarkomega")).total, 0);
  assert.equal((await search("q=wordnoteomega")).total, 1);
});
