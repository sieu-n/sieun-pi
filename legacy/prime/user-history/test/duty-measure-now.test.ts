// Replays metal-management's d1 "Box tools parity" on 12-06. The 09:54Z run missed tool_rows_off, its job's fix p296 closed and a verify run read
// all 4 metrics on target at 10:03Z, and the job's after-job measure at 10:05Z read tool_rows_off 1 from a devstack row. d9's jobs then ran
// box-parity.ts by hand at 10:07Z and 12:08Z and read 0, but no run kept those readings, so d9 counted d1 red until its next daily run.
import assert from "node:assert/strict";
import { request } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChatBackend } from "../src/chat-backend.ts";
import { Duties } from "../src/chat-duty-run.ts";
import { DutyStore } from "../src/chat-duty-store.ts";
import { startChatServer } from "../src/chat-server.ts";
import type { Duty, DutyRunRecord, MetricResult } from "../src/shared/chat-duties.ts";
import { verdictNow } from "../src/shared/duty-streak.ts";

const CHAT = "01a14d31-6ec0-7005-bbe8-c38b7ae73cfb";
const JOB = "01a24ac8-201e-7200-9cbe-08d0a09c1ea8";
const at = (time: string): number => Date.parse(`2026-12-06T${time}Z`);
const KEYS = ["tool_rows_off", "resource_limits_set", "rcu_boost_off", "public_ssh_open"];
const reading = (rows: number): Record<string, MetricResult> =>
  Object.fromEntries(KEYS.map(key => [key, { value: key === "tool_rows_off" ? rows : 0, target: 0, op: "<=" as const, met: key !== "tool_rows_off" || rows === 0 }]));

async function rig(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "duty-measure-now-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const precheck = join(dir, "precheck.mjs");
  await writeFile(precheck, `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.OUTPUT_FILE, JSON.stringify({ metrics: ${JSON.stringify(Object.fromEntries(KEYS.map(key => [key, 0])))} }));`);
  const store = new DutyStore(dir);
  const duty: Duty = { id: "d1", name: "Box tools parity", ownerWords: "box parity", goal: "the box has every tool the Mac has",
    metrics: KEYS.map((key, index) => ({ key, label: key, op: "<=" as const, target: 0, ...index === 0 ? { headline: true } : {} })),
    schedule: { kind: "daily", at: "06:55" }, precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "fix it", status: "active",
    createdAt: at("00:00:00"), updatedAt: at("00:00:00"), runCount: 2, lastRunAt: at("09:54:34") };
  await store.update(CHAT, duties => { duties.push(duty); });
  const missed: DutyRunRecord = { duty: "d1", at: at("09:54:34"), slot: at("09:54:34"), trigger: "host-back", ms: 83_519, verdict: "missed", metrics: reading(1),
    summary: "tool_rows_off 1 (target at most 0)", job: { id: JOB, name: "box tools parity metal-management 18:54" },
    after: { at: at("10:05:25"), verdict: "missed", metrics: reading(1), summary: "tool_rows_off 1 (target at most 0)" } };
  const verify: DutyRunRecord = { duty: "d1", at: at("10:03:35"), slot: at("10:03:35"), trigger: "verify", ms: 22_600, verdict: "met", metrics: reading(0),
    summary: "tool_rows_off 0 (on target); all 4 on target" };
  await store.appendRun(CHAT, missed);
  await store.appendRun(CHAT, verify);
  let now = at("12:08:00");
  const duties = new Duties(store, {
    isChat: async () => true, now: () => now, tickMs: 0, node: process.execPath,
    jobs: { chat: async id => ({ id, name: "metal-management", cwd: dir, board: id }), working: async () => false, retire: async () => {},
      start: async () => { throw new Error("a fresh reading starts no job"); } },
    board: async () => null, fixLive: async () => false,
  });
  t.after(async () => duties.close());
  return { store, duties, setNow: (next: number) => { now = next; } };
}

test("before a fresh reading, the 10:05Z after-job measure is d1's newest reading and reads red", async t => {
  const { store } = await rig(t);
  assert.equal(verdictNow((await store.runs(CHAT)).filter(run => run.duty === "d1")), "missed");
});

test("a fresh reading is saved as a measure run with its time and source, starts no job, and d1 reads green (metal-management, 12-06)", async t => {
  const { store, duties } = await rig(t);
  const run = await duties.measureNow(CHAT, "d1", "01a24b3f-aaec-773e-88be-aef549a102ec");
  assert.ok(run);
  assert.deepEqual([run.trigger, run.source, run.at, run.verdict, run.job], ["measure", "01a24b3f-aaec-773e-88be-aef549a102ec", at("12:08:00"), "met", undefined]);
  const own = (await store.runs(CHAT)).filter(entry => entry.duty === "d1");
  assert.equal(own.filter(entry => entry.trigger === "measure").length, 1, "the reading is one run record");
  assert.equal(verdictNow(own), "met", "the 12:08Z reading is newer than the 10:05Z after-job measure, so it wins");
  assert.equal(await duties.measureNow(CHAT, "d9", "owner"), null, "an unknown duty measures nothing");
});

function post(port: number, path: string, body: unknown, session?: string): Promise<{ status: number; json: unknown }> {
  const origin = `http://127.0.0.1:${port}`;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST", agent: false,
      headers: { host: `127.0.0.1:${port}`, origin, "content-type": "application/json", "x-chat-token": "token", ...session ? { "x-chat-agent-session": session } : {} } }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject); req.end(JSON.stringify(body));
  });
}

test("the duties route's measure action saves the caller's session as the run's source (scripts/duties/measure.ts)", async t => {
  const { store, duties } = await rig(t);
  const asset = { body: Buffer.from(""), etag: "e", contentType: "text/plain" };
  const backend = { close: async () => {}, duties, chats: { ids: async () => new Set([CHAT]) } } as unknown as ChatBackend;
  const server = await startChatServer({ backend, bundle: { js: asset, css: asset, version: "test" }, port: 0, capability: "cap", csrfToken: "token", stopToken: "stop",
    identity: { pid: process.pid, instanceId: "test", socketPath: "/isolated-root.sock" }, onStop: async () => {} });
  t.after(() => server.close());
  const port = Number(new URL(server.url).port);
  const path = `/cap/api/threads/${CHAT}/duties`;
  const answer = await post(port, path, { action: "measure", duty: "d1" }, "01a24b3f-aaec-773e-88be-aef549a102ec");
  assert.equal(answer.status, 200);
  assert.deepEqual((({ trigger, source, verdict }) => ({ trigger, source, verdict }))((answer.json as { run: DutyRunRecord }).run),
    { trigger: "measure", source: "01a24b3f-aaec-773e-88be-aef549a102ec", verdict: "met" });
  assert.equal(verdictNow(await store.runs(CHAT)), "met");
  assert.equal((await post(port, path, { action: "measure", duty: "d7" })).status, 404);
  assert.equal((await post(port, path, { action: "measure", duty: "checkin" })).status, 400);
});
