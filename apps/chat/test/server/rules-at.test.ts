/**
 * When an agent's threads load a repo's path-scoped rule file (`AgentRecord.rulesAt`, pi-host scoped-rules.ts): "write", the default, at the
 * first write under the rule's paths, "touch" at the first call that touches them, a read included, and "before-write" before the first
 * write or edit tool call under them runs. A test agent gets it at create
 * (`POST /api/agents {test: true, rulesAt}`) and a real agent by `PUT /api/agents/:id/rules-at`; the value goes on the agent.ref of its work
 * thread, its comm thread and a job filed under it, and "write" leaves no field.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/rules-at.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };
type Ref = { rulesAt?: unknown; test?: boolean } | null;

describe("when an agent's threads load a scoped rule file", () => {
  let s: Running;

  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
  });

  const refOf = (thread: string) => s.app.host.docGet(thread, "agent.ref") as Promise<Ref>;

  test("a test agent made with rulesAt \"touch\" carries it on the record and on every ref", async () => {
    const made = (await s.send<Made>("POST", "/api/agents", { name: "touch walk", test: true, rulesAt: "touch" })).body;
    const record = s.app.agents.record(made.id)!;
    assert.equal(record.rulesAt, "touch");
    const comm = (await until(async () => s.app.agents.record(made.id)?.comm?.[made.room], Boolean))!;
    const job = (await s.app.host.create({ name: "touch walk job" })).id;
    s.app.agents.fileJob(job, record);
    for (const thread of [made.thread, comm, job]) {
      const ref = await until(() => refOf(thread), value => value?.rulesAt === "touch");
      assert.equal(ref?.test, true, thread);
    }
  });

  test("a test agent made with rulesAt \"write\" or none carries no field, which is the default", async () => {
    for (const body of [{ name: "write walk", test: true, rulesAt: "write" }, { name: "plain walk", test: true }]) {
      const made = (await s.send<Made>("POST", "/api/agents", body)).body;
      assert.equal(s.app.agents.record(made.id)!.rulesAt, undefined);
      const ref = await until(() => refOf(made.thread), Boolean);
      assert.equal(ref?.rulesAt, undefined, body.name);
    }
  });

  test("PUT sets \"touch\" on a real agent's refs and \"write\" takes it off again", async () => {
    const made = (await s.send<Made>("POST", "/api/agents", { name: "portal owner" })).body;
    await until(() => refOf(made.thread), Boolean);
    const on = await s.send<{ agent: string; rulesAt: string }>("PUT", `/api/agents/${made.id}/rules-at`, { rulesAt: "touch" });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual(on.body, { agent: made.id, rulesAt: "touch" });
    assert.equal(s.app.agents.record(made.id)!.rulesAt, "touch");
    await s.app.agents.sweepRefs();
    assert.equal((await until(() => refOf(made.thread), value => value?.rulesAt === "touch"))?.test, undefined);
    const off = await s.send<{ agent: string; rulesAt: string }>("PUT", `/api/agents/${made.id}/rules-at`, { rulesAt: "write" });
    assert.deepEqual(off.body, { agent: made.id, rulesAt: "write" });
    assert.equal(s.app.agents.record(made.id)!.rulesAt, undefined);
    await s.app.agents.sweepRefs();
    await until(() => refOf(made.thread), value => value !== null && !("rulesAt" in value));
  });

  test("a test agent made with rulesAt \"before-write\" carries it on its ref, and PUT sets it on a real agent and \"write\" takes it off", async () => {
    const walk = (await s.send<Made>("POST", "/api/agents", { name: "before write walk", test: true, rulesAt: "before-write" })).body;
    assert.equal(s.app.agents.record(walk.id)!.rulesAt, "before-write");
    assert.equal((await until(() => refOf(walk.thread), value => value?.rulesAt === "before-write"))?.test, true);
    const made = (await s.send<Made>("POST", "/api/agents", { name: "portal before write" })).body;
    await until(() => refOf(made.thread), Boolean);
    const on = await s.send<{ agent: string; rulesAt: string }>("PUT", `/api/agents/${made.id}/rules-at`, { rulesAt: "before-write" });
    assert.deepEqual(on.body, { agent: made.id, rulesAt: "before-write" });
    await s.app.agents.sweepRefs();
    await until(() => refOf(made.thread), value => value?.rulesAt === "before-write");
    const off = await s.send<{ agent: string; rulesAt: string }>("PUT", `/api/agents/${made.id}/rules-at`, { rulesAt: "write" });
    assert.deepEqual(off.body, { agent: made.id, rulesAt: "write" });
    await s.app.agents.sweepRefs();
    await until(() => refOf(made.thread), value => value !== null && !("rulesAt" in value));
  });

  test("another value, a real agent's create and a job's create with rulesAt are a 400", async () => {
    const made = (await s.send<Made>("POST", "/api/agents", { name: "bad value" })).body;
    for (const rulesAt of ["read", true, undefined]) {
      const res = await s.send<{ error: string }>("PUT", `/api/agents/${made.id}/rules-at`, rulesAt === undefined ? {} : { rulesAt });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error, /rulesAt is "touch"/);
    }
    assert.equal((await s.send("PUT", "/api/agents/ag_nobody/rules-at", { rulesAt: "touch" })).status, 404);
    for (const [body, why] of [
      [{ rulesAt: "touch" }, /for a test agent only/],
      [{ test: true, kind: "job", rulesAt: "touch" }, /for a test agent only/],
      [{ test: true, rulesAt: "read" }, /"touch", "before-write" or "write"/],
    ] as const) {
      const name = `rules bad ${JSON.stringify(body)}`;
      const res = await s.send<{ error: string }>("POST", "/api/agents", { name, ...body });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      assert.match(res.body.error, why);
      assert.equal(s.app.agents.list().some(agent => agent.name === name), false);
    }
  });
});
