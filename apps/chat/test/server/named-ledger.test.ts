/**
 * A blind run's driver names a corrections ledger for its test agent at create (`POST /api/agents {test: true, corrections}`), and the
 * agent reads that ledger in place of the owner's (pi-host fence.ts `NamedLedger`):
 * 1. The path goes on the agent's record and on the agent.ref of its work thread, its comm thread and a job filed under it.
 * 2. GET /api/corrections from the agent's fenced command answers with the named ledger, and from another test agent or any other caller
 *    with the owner's, as before.
 * 3. A real agent, a relative path, a file outside ~/work or ~/scratch, a missing file and a file that is no ledger are a 400, and no
 *    agent is made.
 * On 12-03 a builder run's `board.corrections("c281")` gave it the rule its ask replays, with its room, post id and the owner's words.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/named-ledger.test.ts
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };
type Row = { id: string; rule: string };

/** The prompt job's two ledgers (board step p538): the ledger of 12-02 13:04:32Z, before c281, and a byte copy of the live one on 12-03. */
const LEDGERS = "/home/sieun/work/p467-prompt-slop/rows/p538-typed-lists/ledgers";
const dir = mkdtempSync(join(tmpdir(), "named-ledger-"));
const shared = join(dir, "browser-chat");
mkdirSync(shared);
process.env.AGENT_CHAT_SHARED_DIR = shared;
copyFileSync(join(LEDGERS, "ledger-now"), join(shared, "corrections.json"));
// A named file must sit under ~/work or ~/scratch of the server's box.
const run = mkdtempSync(join(homedir(), "scratch", "named-ledger-"));
const named = join(run, "ledger-before-c281");
copyFileSync(join(LEDGERS, "ledger-before-c281"), named);

describe("a test agent's named corrections ledger", () => {
  let s: Running;
  let made: Made;
  let plain: Made;

  before(async () => {
    s = await start({ wordMs: 0 });
    made = (await s.send<Made>("POST", "/api/agents", { name: "ledger walk", test: true, corrections: named })).body;
    plain = (await s.send<Made>("POST", "/api/agents", { name: "ledger plain walk", test: true })).body;
  });
  after(async () => {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  });

  const ids = async (headers: Record<string, string>): Promise<string[]> =>
    ((await (await fetch(`${s.base}/api/corrections`, { headers })).json()) as { corrections: Row[] }).corrections.map(entry => entry.id);

  test("the file goes on the record and every ref, and the agent's fenced reads get it in place of the owner's", async () => {
    const record = s.app.agents.record(made.id)!;
    assert.equal(record.corrections, named);
    const comm = (await until(async () => s.app.agents.record(made.id)?.comm?.[made.room], Boolean))!;
    const job = (await s.app.host.create({ name: "ledger walk job" })).id;
    s.app.agents.fileJob(job, record);
    for (const thread of [made.thread, comm, job]) {
      const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as { test?: boolean; corrections?: string } | null, value => Boolean(value?.corrections));
      assert.equal(ref?.test, true, thread);
      assert.equal(ref?.corrections, named, thread);
    }
    assert.equal(s.app.agents.record(plain.id)!.corrections, undefined);

    const own = await ids({ [FENCE_AGENT_HEADER]: made.id });
    assert.equal(own.length, 234);
    assert.ok(own.includes("c280") && !own.includes("c281"), "the named ledger, and never c281");
    const others: Record<string, string>[] = [{ [FENCE_AGENT_HEADER]: plain.id }, {}];
    for (const headers of others) assert.ok((await ids(headers)).includes("c281"), "a test agent with no file and the owner's page read his ledger");
  });

  test("a real agent, a relative path, a file outside ~/work or ~/scratch, a missing file and a file that is no ledger are a 400", async () => {
    const empty = join(run, "empty.json");
    writeFileSync(empty, "{}");
    const loose = join(run, "loose.json");
    writeFileSync(loose, JSON.stringify({ corrections: [{ id: "c1" }] }));
    const outside = join(dir, "ledger.json");
    copyFileSync(named, outside);
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ corrections: named }, /for a test agent only/],
      [{ test: true, corrections: "work/corrections.json" }, /absolute path/],
      [{ test: true, corrections: outside }, /is not under ~\/work or ~\/scratch/],
      [{ test: true, corrections: join(run, "missing.json") }, /cannot be read as JSON/],
      [{ test: true, corrections: empty }, /is no ledger/],
      [{ test: true, corrections: loose }, /is no ledger/],
    ];
    for (const [i, [body, error]] of cases.entries()) {
      const answer = await s.send<{ error: string }>("POST", "/api/agents", { name: `ledger bad ${i}`, ...body });
      assert.equal(answer.status, 400, JSON.stringify(answer.body));
      assert.match(answer.body.error, error);
      assert.equal(s.app.agents.list().some(agent => agent.name === `ledger bad ${i}`), false);
    }
  });
});
