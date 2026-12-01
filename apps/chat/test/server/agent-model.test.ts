/**
 * An agent's comm threads run on its work thread's model: an agent made on Fable 5.2 at xhigh gets its DM comm thread on Fable 5.2 at xhigh,
 * and an agent on the default model keeps Opus 5.5 at high (c31). Its duty jobs name no model and run the host's job default, and a PATCH
 * of one job's model moves that job only, never its thread (p483).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/agent-model.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { DutyFile } from "../../server/boards.ts";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import { start, until, type Running } from "./helpers.ts";

const FABLE = "anthropic/claude-fable-5-2";
let s: Running;
const host = () => s.host as FixtureHost;
const modelOf = (thread: string): [string, string] => {
  const row = host().threadsById.get(thread)!.row;
  return [`${row.provider}/${row.modelId}`, row.thinkingLevel];
};

before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

test("a Fable agent's DM comm thread runs on Fable at its thinking level, and a default agent's on Opus 5.5 high", async () => {
  const fable = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: "Fable probe", model: FABLE, thinkingLevel: "xhigh", test: true })).body;
  const plain = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: "Opus probe", test: true })).body;
  const commOf = (id: string) => s.app.agents.record(id)?.comm?.[s.app.agents.record(id)!.room];
  await until(async () => [commOf(fable.id), commOf(plain.id)], ([a, b]) => Boolean(a && b));
  assert.deepEqual(modelOf(fable.thread), [FABLE, "xhigh"]);
  assert.deepEqual(modelOf(commOf(fable.id)!), [FABLE, "xhigh"]);
  assert.deepEqual(modelOf(commOf(plain.id)!), ["anthropic/claude-opus-5-5", "high"]);
});

test("a duty job of a Fable agent names no model, so it runs the host's job default, Opus 5.5 at high", async () => {
  const fable = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: "Fable duty probe", model: FABLE, thinkingLevel: "xhigh", test: true })).body;
  const now = Date.now();
  const duty = { id: "f1", name: "Fable sweep probe", text: "Look it over.", schedule: { kind: "daily" as const, at: "07:04" }, status: "active" as const, createdAt: now, updatedAt: now, runCount: 0 };
  await s.app.boards.saveDuties(fable.id, { duties: [duty], runs: {} } satisfies DutyFile);
  assert.equal((await s.send("POST", `/api/threads/${fable.thread}/duties`, { duty: "f1", action: "run" })).status, 200);
  const job = await until(async () => [...host().threadsById.values()].find(t => t.row.name.startsWith("Fable sweep probe duty")), found => Boolean(found));
  assert.deepEqual(modelOf(job!.row.id), ["anthropic/claude-opus-5-5", "high"]);
});

test("a PATCH of a job's model moves that job only, and its agent's work thread keeps the owner's Fable", async () => {
  const fable = (await s.send<AgentSummary & { thread: string }>("POST", "/api/agents", { name: "Fable job probe", model: FABLE, thinkingLevel: "high", test: true })).body;
  const work = host().threadsById.get(fable.thread)!;
  const job = host().addChild(work, 1, "a job on Fable", Date.now());
  job.model = FABLE;
  await until(async () => (await s.send("GET", `/api/c/${fable.thread}:${job.id}`)).status, status => status === 200);
  const patched = await s.send("PATCH", `/api/c/${fable.thread}:${job.id}`, { model: "anthropic/claude-opus-5-5", thinkingLevel: "high" });
  assert.equal(patched.status, 200);
  assert.equal(job.model, "anthropic/claude-opus-5-5");
  assert.deepEqual(modelOf(fable.thread), [FABLE, "high"]);
  assert.equal((await s.send("PATCH", `/api/c/${fable.thread}:${job.id}`, { model: "anthropic/no-such-model" })).status, 400);
});
