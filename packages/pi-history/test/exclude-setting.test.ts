/**
 * Whose tool output stays out of search_history, from data and never from an id typed into code (core/exclude.ts). Prime chats come from
 * settings.json `excludeToolOutput.chats`; until 12-02 exclude.ts typed Vent's Prime chat id in as the default. sw factory agents come from
 * the chat's private-tool-threads.json, the threads of every agent flagged `privateTools`; until 12-02 nothing kept them out, and
 * search_history read the tool results and tool-call arguments of Vent's 136 threads on us-metal02 from pi-host's durable index.
 * Run: cd packages/pi-history && node --import tsx --test --test-force-exit --test-isolation=none test/exclude-setting.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { historyRaw } from "../src/client.ts";
import { openDb } from "../src/core/db.ts";
import { ToolOutputPolicy } from "../src/core/exclude.ts";
import { Indexer } from "../src/core/indexer.ts";
import type { RegistryReader } from "../src/core/scope.ts";
import { resultText } from "../src/pi/index.ts";
import { type SearchResult, startServer } from "../src/server.ts";
import { makeDurable, makeIndex } from "./fixture.ts";
import { header, named, tempHome, toolResult, user, write } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-history-exclude-"));
const T = Date.parse("2026-12-02T00:00:00Z");
const VENT_WORK = "vent-work";
const VENT_JOB = "vent-job";
const OTHER_JOB = "other-job";

const hosts = join(dir, "hosts.json");
writeFileSync(hosts, JSON.stringify({ hosts: [{ name: "us-metal02", hostname: "metal-test" }] }));
const db = join(dir, "history.db");
makeIndex(db, [], []).close();
const durable = join(dir, "durable.sqlite");
const entries = [
  { thread: VENT_JOB, kind: "pi.user", author: "owner", text: "zorbu rotate the key" },
  { thread: VENT_JOB, kind: "pi.assistant", author: "agent", text: "zorbu ipython {\"code\":\"TOKEN='zorbumarker'\"}" },
  { thread: VENT_JOB, kind: "pi.tool-result", author: "tool:ipython", text: "zorbu zorbumarker printed" },
  { thread: VENT_WORK, kind: "pi.tool-result", author: "tool:bash", text: "zorbu work zorbumarker" },
  { thread: OTHER_JOB, kind: "pi.tool-result", author: "tool:bash", text: "zorbu other zorbumarker" },
];
makeDurable(durable, [VENT_WORK, VENT_JOB, OTHER_JOB].map(id => ({ id, name: id })), entries.map((entry, i) => ({ ...entry, at: T + i * 60_000 }))).close();
const privateToolThreads = join(dir, "private-tool-threads.json");
const flagged = () => writeFileSync(privateToolThreads, JSON.stringify({ v: 1, agents: { ag_vent: [VENT_WORK, VENT_JOB] } }));
flagged();
const settingsFile = join(dir, "settings.json");
writeFileSync(settingsFile, JSON.stringify({ box: "us-metal02", peers: hosts, durableIndexes: [durable], privateToolThreads }));
const socket = join(dir, "history.sock");

let server: { close(): Promise<void> };
before(async () => { server = await startServer({ socket, dbPath: db, settingsFile }); });
after(async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); });

type Answer = SearchResult & { error?: string; messages?: { kind: string; text: string }[] };
const get = async (path: "/v1/search" | "/v1/read", params: Record<string, string>) => {
  const { status, body } = await historyRaw(path, params, socket);
  return { status, body: JSON.parse(body) as Answer };
};
const found = (answer: Answer): string[] => answer.hits.map(hit => `${hit.session} ${hit.kind}`).sort();

test("a privateTools agent's job tool output stays out of search and of a read around a hit, and a normal agent's does not", async () => {
  const marker = await get("/v1/search", { q: "zorbumarker", limit: "100" });
  assert.equal(marker.status, 200);
  assert.deepEqual(found(marker.body), [`${OTHER_JOB} tool_result`]);
  assert.equal(marker.body.total, 1);
  assert.deepEqual(found((await get("/v1/search", { q: "zorbu", limit: "100" })).body), [`${OTHER_JOB} tool_result`, `${VENT_JOB} user`]);

  const ask = (await get("/v1/search", { q: "rotate" })).body.hits[0]!;
  const around = await get("/v1/read", { ref: ask.ref, before: "5", after: "5" });
  assert.deepEqual(around.body.messages!.map(m => m.kind), ["user"], "a read around the job's own ask shows none of its tool output");
  assert.ok(!JSON.stringify(around.body).includes("zorbumarker"));
  const toolRef = ask.ref.replace(/#d0\.\d+$/, "#d0.3");
  assert.equal((await get("/v1/read", { ref: toolRef })).status, 403, "a read of the job's tool result by its ref is refused");

  const other = (await get("/v1/search", { q: "zorbumarker" })).body.hits[0]!;
  const otherAround = await get("/v1/read", { ref: other.ref });
  assert.ok(otherAround.body.messages!.some(m => m.text.includes("zorbumarker")), "a normal agent's tool result reads as before");
});

test("with no private-tool-threads.json a search still answers and says in its header that private tool rows may show", async () => {
  rmSync(privateToolThreads);
  try {
    const answer = await get("/v1/search", { q: "zorbumarker", limit: "100" });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.total, 4, "the three tool results and the tool call show while the list is unread");
    assert.match(answer.body.boxes["us-metal02"]!.warning ?? "", /private-tool-threads\.json is missing, so the tool rows of private agents may show/);
    assert.match(resultText(answer.body).split("\n")[0]!, /Warning on us-metal02: .*private-tool-threads\.json is missing/);
  } finally {
    flagged();
  }
  const again = await get("/v1/search", { q: "zorbumarker", limit: "100" });
  assert.equal(again.body.total, 1);
  assert.equal(again.body.boxes["us-metal02"]!.warning, undefined);
});

test("with no excludeToolOutput the indexer adds nothing and says why, and goes on once the setting is there", async () => {
  const t = tempHome();
  const vent = "01a14dd5-0000-7000-8000-00000000abcd";
  write(join(t.dirs[0]!, `${vent}.jsonl`), header(vent), named("vent"), user("quagga rotate"), toolResult("quaggasecret"));
  const file = join(t.home, "pi-history-settings.json");
  process.env.PI_HISTORY_SETTINGS = file;
  const index = openDb(join(t.home, "history.db"));
  const reader = { read: async () => ({ jobs: {} }) } as unknown as RegistryReader;
  const lines: string[] = [];
  const indexer = new Indexer({ db: index, dirs: t.dirs, log: line => lines.push(line), policy: new ToolOutputPolicy(index, t.dirs[0]!, reader) });
  await indexer.start();
  await indexer.idle();
  assert.match(indexer.status().policyError ?? "", /pi-history-settings\.json is missing; it must set excludeToolOutput/);
  assert.equal(indexer.status().docs, 0, "nothing is indexed while the setting is missing");
  assert.equal(lines.filter(line => line.includes("indexing stopped")).length, 1, "the reason is logged once");

  writeFileSync(file, JSON.stringify({ excludeToolOutput: { chats: [vent] } }));
  await indexer.sweep();
  await indexer.idle();
  assert.equal(indexer.status().policyError, undefined);
  const kinds = (index.prepare("SELECT kind FROM docs ORDER BY id").all() as { kind: string }[]).map(row => row.kind);
  assert.ok(kinds.includes("user"), `the chat's words are indexed (${kinds.join(", ")})`);
  assert.ok(!kinds.includes("tool_result"), "the excluded chat's tool result is not");
  await indexer.stop();
  index.close();
});
