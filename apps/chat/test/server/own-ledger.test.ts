/**
 * Once a test agent has its own corrections copy beside its folder (pi-host own-ledger.ts), which its correction_add writes, GET /api/corrections
 * from its fenced command answers with that copy, in place of the file its driver named and of the owner's ledger. Before the copy exists
 * the named file answers, and another caller still reads the owner's.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/own-ledger.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start, type Running } from "./helpers.ts";
import { ownFolder } from "../../../../packages/pi-host/src/durable/own-ledger.ts";

const ledger = (ids: string[]): string => JSON.stringify({ corrections: ids.map(id => ({ id, rule: `Rule ${id}.` })) });
const dir = mkdtempSync(join(tmpdir(), "own-ledger-"));
const shared = join(dir, "browser-chat");
mkdirSync(shared);
process.env.AGENT_CHAT_SHARED_DIR = shared;
writeFileSync(join(shared, "corrections.json"), ledger(["c1", "c2", "c3"]));
// A named file must sit under ~/work or ~/scratch of the server's box.
const run = mkdtempSync(join(homedir(), "scratch", "own-ledger-"));
const named = join(run, "ledger.json");
writeFileSync(named, ledger(["c1"]));

describe("a test agent's own corrections copy", () => {
  let s: Running;
  let made: AgentSummary;

  before(async () => {
    s = await start({ wordMs: 0 });
    made = (await s.send<AgentSummary>("POST", "/api/agents", { name: "own ledger walk", test: true, corrections: named })).body;
  });
  after(async () => {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  });

  const ids = async (headers: Record<string, string>): Promise<string[]> =>
    ((await (await fetch(`${s.base}/api/corrections`, { headers })).json()) as { corrections: { id: string }[] }).corrections.map(entry => entry.id);

  test("its fenced reads get the copy once it exists, before it the named file, and others the owner's ledger", async () => {
    const fenced = { [FENCE_AGENT_HEADER]: made.id };
    assert.deepEqual(await ids(fenced), ["c1"]);
    const folder = s.app.agents.folderDirOn(s.app.agents.record(made.id)!);
    mkdirSync(ownFolder(folder), { recursive: true });
    writeFileSync(join(ownFolder(folder), "corrections.json"), ledger(["c1", "c2"]));
    assert.deepEqual(await ids(fenced), ["c1", "c2"]);
    assert.deepEqual(await ids({}), ["c1", "c2", "c3"]);
  });
});
