// Guards c281 (owner, #dev-app-search-prospect p100, 12-02, "아오 이런 병신같은 로직 전부 검사해서 없애"): the Throughput goal helper
// (scripts/duties/throughput-goal.ts) typed `AGENT_ID = "ag_crawler-guy"` until 12-02, and now reads its agent from the duty runner's DUTY_AGENT.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { boardUrl, dutyAgent } from "../scripts/duties/throughput-goal.ts";

const HELPER = fileURLToPath(new URL("../scripts/duties/throughput-goal.ts", import.meta.url));

test("the helper types no agent id and reads its agent from DUTY_AGENT", () => {
  assert.doesNotMatch(readFileSync(HELPER, "utf8"), /["'`]ag_[\w-]+/);
  assert.equal(dutyAgent({ DUTY_AGENT: "ag_one" }), "ag_one");
  assert.match(boardUrl("ag_one"), /\/api\/agents\/ag_one\/board$/);
  assert.throws(() => dutyAgent({}), /^Error: throughput-goal: DUTY_AGENT is not set/);
});

test("a run with no DUTY_AGENT fails with one line before it reads anything", async () => {
  const dir = mkdtempSync(join(tmpdir(), "throughput-goal-"));
  const { DUTY_AGENT: _unset, ...env } = process.env;
  try {
    const run = promisify(execFile)(process.execPath, ["--import", "tsx", HELPER], { env: { ...env, OUTPUT_FILE: join(dir, "out.json") } });
    await assert.rejects(run, (error: { code: number; stderr: string }) =>
      error.code === 2 && /^throughput-goal: DUTY_AGENT is not set[^\n]*\n$/.test(error.stderr));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
