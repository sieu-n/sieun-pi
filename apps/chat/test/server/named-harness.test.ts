/**
 * A blind run's driver names a global harness store for its test agent at create (`POST /api/agents {test: true, harnessGlobal}`), which
 * the agent reads in place of the owner's global store (pi-host fence.ts `harnessGlobalRefusal`):
 * 1. A file's path, or "empty", goes on the agent's record and on the agent.ref of its work thread, its comm thread and a job filed under it.
 * 2. A real agent, a relative path, a file outside ~/work or ~/scratch, a missing file and a file that is no harness store are a 400, and
 *    no agent is made.
 * On 12-03 a test agent's `rlm.harness.search` found a global memory that cites c281, the rule its ask replays (p551).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

// A named file must sit under ~/work or ~/scratch of the server's box.
const run = mkdtempSync(join(homedir(), "scratch", "named-harness-"));
const named = join(run, "harness_state.json");
writeFileSync(named, JSON.stringify({ schema: 1, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} }, refinements: [] }));

describe("a test agent's named global harness store", () => {
  let s: Running;
  let made: Made;
  let empty: Made;
  let plain: Made;

  before(async () => {
    s = await start({ wordMs: 0 });
    made = (await s.send<Made>("POST", "/api/agents", { name: "harness walk", test: true, harnessGlobal: named })).body;
    empty = (await s.send<Made>("POST", "/api/agents", { name: "harness empty walk", test: true, harnessGlobal: "empty" })).body;
    plain = (await s.send<Made>("POST", "/api/agents", { name: "harness plain walk", test: true })).body;
  });
  after(async () => {
    await s.close();
    rmSync(run, { recursive: true, force: true });
  });

  test("the value goes on the record and every ref of the agent", async () => {
    for (const [agent, value] of [[made, named], [empty, "empty"]] as const) {
      const record = s.app.agents.record(agent.id)!;
      assert.equal(record.harnessGlobal, value);
      const comm = (await until(async () => s.app.agents.record(agent.id)?.comm?.[agent.room], Boolean))!;
      const job = (await s.app.host.create({ name: `${agent.name} job` })).id;
      s.app.agents.fileJob(job, record);
      for (const thread of [agent.thread, comm, job]) {
        const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as { test?: boolean; harnessGlobal?: string } | null, got => Boolean(got?.harnessGlobal));
        assert.equal(ref?.test, true, thread);
        assert.equal(ref?.harnessGlobal, value, thread);
      }
    }
    assert.equal(s.app.agents.record(plain.id)!.harnessGlobal, undefined);
  });

  test("a real agent, a relative path, a file outside ~/work or ~/scratch, a missing file and a file that is no store are a 400", async () => {
    const loose = join(run, "loose.json");
    writeFileSync(loose, JSON.stringify({ entries: [] }));
    const outside = join(mkdtempSync(join(tmpdir(), "named-harness-")), "harness_state.json");
    writeFileSync(outside, JSON.stringify({ entries: {} }));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ harnessGlobal: named }, /for a test agent only/],
      [{ test: true, harnessGlobal: "scratch/harness_state.json" }, /neither "empty" nor the absolute path/],
      [{ test: true, harnessGlobal: outside }, /is not under ~\/work or ~\/scratch/],
      [{ test: true, harnessGlobal: join(run, "missing.json") }, /cannot be read as JSON/],
      [{ test: true, harnessGlobal: loose }, /is no harness store/],
    ];
    for (const [i, [body, error]] of cases.entries()) {
      const answer = await s.send<{ error: string }>("POST", "/api/agents", { name: `harness bad ${i}`, ...body });
      assert.equal(answer.status, 400, JSON.stringify(answer.body));
      assert.match(answer.body.error, error);
      assert.equal(s.app.agents.list().some(agent => agent.name === `harness bad ${i}`), false);
    }
    rmSync(dirname(outside), { recursive: true, force: true });
  });
});
