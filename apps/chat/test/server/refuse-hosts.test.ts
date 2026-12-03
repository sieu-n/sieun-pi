/**
 * A blind run's driver names the hosts a test agent's egress proxy closes to it (`POST /api/agents {test: true, refuseHosts}`, pi-host
 * fence-net.ts `parseRefuseHosts`). The list goes on the record and on the agent.ref of its work thread, its comm thread and a job filed
 * under it, in one form: `*.convex.cloud` reads as `.convex.cloud`. A real agent, a job and a list that is not host names are a 400.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/refuse-hosts.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

describe("a test agent's closed hosts", () => {
  let s: Running;

  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
  });

  test("the list goes on the record and every ref in one form, and an agent with none carries none", async () => {
    const made = (await s.send<Made>("POST", "/api/agents", { name: "closed walk", test: true, refuseHosts: ["Convex.Virev.AI", "*.convex.cloud", ".convex.site", "api.virev.ai."] })).body;
    const record = s.app.agents.record(made.id)!;
    const want = ["convex.virev.ai", ".convex.cloud", ".convex.site", "api.virev.ai"];
    assert.deepEqual(record.refuseHosts, want);
    const comm = (await until(async () => s.app.agents.record(made.id)?.comm?.[made.room], Boolean))!;
    const job = (await s.app.host.create({ name: "closed walk job" })).id;
    s.app.agents.fileJob(job, record);
    for (const thread of [made.thread, comm, job]) {
      const ref = await until(async () => (await s.app.host.docGet(thread, "agent.ref")) as { test?: boolean; refuseHosts?: unknown } | null, value => Boolean(value?.refuseHosts));
      assert.equal(ref?.test, true, thread);
      assert.deepEqual(ref?.refuseHosts, want, thread);
    }
    const plain = (await s.send<Made>("POST", "/api/agents", { name: "open walk", test: true })).body;
    assert.equal(s.app.agents.record(plain.id)!.refuseHosts, undefined);
    const ref = await until(async () => (await s.app.host.docGet(plain.thread, "agent.ref")) as Record<string, unknown> | null, Boolean);
    assert.equal(ref?.refuseHosts, undefined);
  });

  test("a real agent, a job and a list that is not host names are a 400, and no agent is made", async () => {
    for (const [body, why] of [
      [{ refuseHosts: ["convex.virev.ai"] }, /for a test agent only/],
      [{ test: true, kind: "job", refuseHosts: ["convex.virev.ai"] }, /for a test agent only/],
      [{ test: true, refuseHosts: "convex.virev.ai" }, /a list of host names/],
      [{ test: true, refuseHosts: ["https://convex.virev.ai/"] }, /a list of host names/],
      [{ test: true, refuseHosts: ["convex.virev.ai", 7] }, /a list of host names/],
      [{ test: true, refuseHosts: ["*"] }, /a list of host names/],
    ] as const) {
      const name = `closed bad ${JSON.stringify(body)}`;
      const res = await s.send<{ error: string }>("POST", "/api/agents", { name, ...body });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error, why);
      assert.equal(s.app.agents.list().some(agent => agent.name === name), false);
    }
  });
});
