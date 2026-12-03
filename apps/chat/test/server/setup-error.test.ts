/**
 * When a test agent's fence cannot be built from its driver's options, pi-host keeps the full reason in the agent's setup record
 * (pi-host fence.ts `setupFence`), and GET /api/agents?test=1 shows it on the agent as `setupError` to the driver. The agent's own fenced
 * call gets the list without it, since the reason names the driver's checkout copy.
 * Run: node apps/chat/scripts/spec-clean.mjs --files <changed files> -- node --test --test-force-exit --test-isolation=none apps/chat/test/server/setup-error.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { start, type Running } from "./helpers.ts";

type Listed = AgentSummary & { setupError?: string };
/** The record pi-host fence.ts `setupErrorPath` names, written out here so the old code runs too. */
const setupErrorPath = (agent: string) => join(homedir(), ".prime", "agent", "pi-host", "fence", "setup", `${agent}.json`);

describe("a test agent's setup record", () => {
  let s: Running;
  let made: AgentSummary;
  let file = "";

  before(async () => {
    s = await start({ wordMs: 0 });
    made = (await s.send<AgentSummary>("POST", "/api/agents", { name: "setup record walk", test: true })).body;
    file = setupErrorPath(made.id);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ agent: made.id, reason: "The checkout copy /drive2/x for /y needs both folders to exist.", at: "2026-12-03T00:00:00Z" }));
  });
  after(async () => {
    rmSync(file, { force: true });
    await s.close();
  });

  const listed = async (headers: Record<string, string> = {}, query = "?test=1"): Promise<Listed | undefined> =>
    ((await (await fetch(`${s.base}/api/agents${query}`, { headers })).json()) as Listed[]).find(agent => agent.id === made.id);

  test("the driver reads it on the test list, and the agent's own call and other lists do not", async () => {
    assert.equal((await listed())?.setupError, "The checkout copy /drive2/x for /y needs both folders to exist.");
    const own = await listed({ [FENCE_AGENT_HEADER]: made.id });
    assert.ok(own, "the agent's own call lists it");
    assert.equal(own.setupError, undefined);
    rmSync(file);
    assert.equal((await listed())?.setupError, undefined);
  });
});
