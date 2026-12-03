/**
 * A driver's overlay pair can say `standIns: true` (pi-host fence.ts `Overlay`), when it wrote key files of the copy's own with sieun-pi
 * scripts/blind/stand-in-keys.mjs. The flag goes on the test agent's record and on every agent.ref, a job's included, so its fence shows
 * those files; a flag that is not a boolean is a 400 and makes no agent.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/stand-ins-ref.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { type AgentRef, sameRef } from "../../server/agent-folder.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

describe("a driver's stand-in flag on a checkout copy", () => {
  let s: Running;
  const real = realpathSync(mkdtempSync(join(tmpdir(), "stand-ins-ref-")));
  mkdirSync(join(homedir(), "scratch"), { recursive: true });
  const copyRoot = realpathSync(mkdtempSync(join(homedir(), "scratch", "stand-ins-ref-")));
  const copy = join(copyRoot, "app");
  mkdirSync(copy);

  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
    for (const dir of [real, copyRoot]) rmSync(dir, { recursive: true, force: true });
  });

  test("goes on the test agent's record and every ref, and a flag that is not a boolean is a 400", async () => {
    const pairs = [{ real, copy, standIns: true }];
    const made = await s.send<Made>("POST", "/api/agents", { name: "stand-ins walk", test: true, overlays: pairs });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.deepEqual(s.app.agents.record(made.body.id)!.overlays, pairs);
    const job = (await s.app.host.create({ name: "stand-ins job" })).id;
    s.app.agents.fileJob(job, s.app.agents.record(made.body.id)!);
    for (const thread of [made.body.thread, job]) {
      const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as AgentRef | null, value => Boolean(value?.overlays));
      assert.deepEqual(ref?.overlays, pairs, thread);
      assert.equal(sameRef({ ...ref, overlays: [{ real, copy }] }, ref!), false, "a ref without the flag is another ref");
    }

    const bad = await s.send<{ error: string }>("POST", "/api/agents", { name: "stand-ins bad", test: true, overlays: [{ real, copy, standIns: "yes" }] });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.equal(s.app.agents.list().some(agent => agent.name === "stand-ins bad"), false);
  });
});
