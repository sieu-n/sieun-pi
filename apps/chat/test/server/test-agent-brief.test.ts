/**
 * A test agent made with a `brief` gets brief.md at its create, written by the same code as a real agent's (app.ts `createAgent`,
 * agent-folder.ts `writeBrief`), so its folder at creation lists what a fresh real agent's lists (p551). On 12-03 a live test agent made
 * with no brief had no folder at all until its first turn wrote working-memory.md, and a driver must pass one.
 * Run: TMPDIR=/tmp/<short> node apps/chat/scripts/spec-clean.mjs -- node --test --test-force-exit --test-isolation=none test/server/test-agent-brief.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

async function made(name: string, testAgent: boolean): Promise<string> {
  const agent = (await s.send<AgentSummary>("POST", "/api/agents", { name, brief: `The brief of ${name}.`, ...(testAgent ? { test: true } : {}) })).body;
  return join(s.app.config.agentsDir, s.app.agents.record(agent.id)!.slug);
}

test("a test agent made with a brief holds brief.md at its create, as a real agent does", async () => {
  const real = await made("brief real probe", false);
  const fenced = await made("brief test probe", true);
  assert.equal(readFileSync(join(fenced, "brief.md"), "utf8").trim(), "The brief of brief test probe.");
  assert.deepEqual(readdirSync(fenced).sort(), readdirSync(real).sort());
  assert.ok(readdirSync(real).includes("brief.md"), readdirSync(real).join(" "));
});
