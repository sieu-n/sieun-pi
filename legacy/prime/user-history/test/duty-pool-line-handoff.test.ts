// Replays the AI harness chat's Wiki dream (d4) of 12-01 from 10:09Z to 11:58Z. Its job "wiki dream AI harness developer environment 18:23"
// started at 09:36:48Z and waited in pi-pool's line for an account until 12:00:00Z (pi-pool.log: parked 11 times, rebooked 30 times by
// high-class trees, first vend 12:00:00Z). The chat itself had no account until 11:38:00Z, so the runs to 11:27Z rightly handed nobody the
// pages and said so. The 11:42Z run, after the chat's account came back, handed the line-held job only its 2 new pages and the chat none of
// the 40 that counted, so wiki_problems stayed at 40 until the job's writers started at 12:02Z. A run now hands the chat the items while the
// job's own account is more than POOL_LEAD_MS away and the chat has one.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dutyJobHost } from "../src/chat-duty-job.ts";
import { Duties, IN_POOL_LINE } from "../src/chat-duty-run.ts";
import { DutyStore } from "../src/chat-duty-store.ts";
import { treeFilesOf } from "../src/send-once.ts";
import { type Duty, type DutyJobRef, type FlaggedSlice, STILL_WORKING } from "../src/shared/chat-duties.ts";
import type { SessionRow } from "../src/shared/types.ts";

const CHAT = "01a1164b-4a2d-742d-b27a-82f086ed0200";
const JOB: DutyJobRef = { id: "01a230f6-c455-70ce-9cde-bcef05b20489", name: "wiki dream AI harness developer environment 18:23" };
const STARTED = Date.parse("2026-12-01T09:36:48.000Z");
/** What pi-pool told the runs about the chat (d4-261201-1909.json to -2027.json): no account until 11:36Z; its vend came at 11:38:00Z. */
const CHAT_BACK = Date.parse("2026-12-01T11:36:00.000Z");
/** The job tree's first vend (pi-pool.log, 12:00:00Z). */
const JOB_BACK = Date.parse("2026-12-01T12:00:00.000Z");
/** The d4 run times of 12-01 from 19:09 to 20:58 KST (runs.jsonl). */
const RUNS = ["2026-12-01T10:09:33.000Z", "2026-12-01T10:25:03.000Z", "2026-12-01T10:40:32.000Z", "2026-12-01T10:56:03.000Z", "2026-12-01T11:11:37.000Z", "2026-12-01T11:27:02.000Z", "2026-12-01T11:42:34.000Z", "2026-12-01T11:58:03.000Z"];

/** The 42 items of the 11:42Z run (d4-261201-2042.json), excerpts cut: 40 count and 2 wait. */
const FLAGGED: FlaggedSlice[] = [
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/how-to/teach-an-agent.html", "excerpt": "checked 2026-12-01T07:03Z (last_verified 2026-12-01T07:03:45", "handOff": true, "sig": "2026-12-01T07:03:45.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/memory-and-skills.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:22", "handOff": true, "sig": "2026-12-01T07:04:22.000Z"},
  {"kind": "stale_vs_code", "item": "apps/search/onboarding-orgs.html", "excerpt": "checked 2026-11-30T20:24Z (last_verified 2026-11-30T20:24:05", "handOff": true, "sig": "2026-11-30T20:24:05.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/env-and-secrets/index.html", "excerpt": "checked 2026-11-30T15:28Z (last_verified 2026-11-30T15:28:04", "handOff": true, "sig": "2026-11-30T15:28:04.000Z"},
  {"kind": "stale_vs_code", "item": "apps/search/brand-tracking-watches.html", "excerpt": "checked 2026-11-30T15:21Z (last_verified 2026-11-30T15:21:49", "handOff": true, "sig": "2026-11-30T15:21:49.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/getting-started.html", "excerpt": "checked 2026-11-30T15:19Z (last_verified 2026-11-30T15:19:18", "handOff": true, "sig": "2026-11-30T15:19:18.000Z"},
  {"kind": "stale_vs_code", "item": "domains/architecture/brand-watch-async-flow/push-and-buffers.html", "excerpt": "checked 2026-11-29T07:21Z (last_verified 2026-11-29T07:21:34", "handOff": true, "sig": "2026-11-29T07:21:34.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/adding-a-platform/enrichment.html", "excerpt": "checked 2026-11-28T18:11Z (last_verified 2026-11-28T18:11:06", "handOff": true, "sig": "2026-11-28T18:11:06.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/board-duties-wakes.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:35", "handOff": true, "sig": "2026-12-01T07:04:35.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/how-it-runs.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:32", "handOff": true, "sig": "2026-12-01T07:04:32.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/reference/http-api.html", "excerpt": "checked 2026-12-01T07:03Z (last_verified 2026-12-01T07:03:43", "handOff": true, "sig": "2026-12-01T07:03:43.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/reference/agent-tools.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:18", "handOff": true, "sig": "2026-12-01T07:04:18.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/reference/comm-tools.html", "excerpt": "checked 2026-11-30T21:42Z (last_verified 2026-11-30T21:42:45", "handOff": true, "sig": "2026-11-30T21:42:45.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/ci-cd-pipeline/land-and-promote/deploy/staging-proof.html", "excerpt": "checked 2026-11-29T01:20Z (last_verified 2026-11-29T01:20Z);", "handOff": true, "sig": "2026-11-29T01:20:59.999Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/convex-release-path.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:00", "handOff": true, "sig": "2026-12-01T07:04:00.000Z"},
  {"kind": "stale_vs_code", "item": "domains/architecture/outside-calls/vendors.html", "excerpt": "checked 2026-12-01T02:20Z (last_verified 2026-12-01T02:20:30", "handOff": true, "sig": "2026-12-01T02:20:30.000Z"},
  {"kind": "stale_vs_code", "item": "apps/vent/walkthrough.html", "excerpt": "checked 2026-12-01T00:45Z (last_verified 2026-12-01T00:45:22", "handOff": true, "sig": "2026-12-01T00:45:22.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/design/daily-duties-shape.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:33", "handOff": true, "sig": "2026-12-01T07:04:33.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/deploy-runbook/index.html", "excerpt": "checked 2026-11-30T06:31Z (last_verified 2026-11-30T06:31:26", "handOff": true, "sig": "2026-11-30T06:31:26.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/agents-rooms-threads.html", "excerpt": "checked 2026-12-01T07:03Z (last_verified 2026-12-01T07:03:50", "handOff": true, "sig": "2026-12-01T07:03:50.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/how-to/release.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:14", "handOff": true, "sig": "2026-12-01T07:04:14.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/design/fail-loudly-places.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:28", "handOff": true, "sig": "2026-12-01T07:04:28.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/reference/files-and-units.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:13", "handOff": true, "sig": "2026-12-01T07:04:13.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/design/one-database.html", "excerpt": "checked 2026-11-29T17:37Z (last_verified 2026-11-29T17:37:39", "handOff": true, "sig": "2026-11-29T17:37:39.000Z"},
  {"kind": "stale_vs_code", "item": "domains/email-deliverability/index.html", "excerpt": "checked 2026-11-30T15:27Z (last_verified 2026-11-30T15:27:03", "handOff": true, "sig": "2026-11-30T15:27:03.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/platforms/instagram/endpoint-emissions-profile-reads.html", "excerpt": "checked 2026-12-01T07:39Z (last_verified 2026-12-01T07:39:29", "handOff": true, "sig": "2026-12-01T07:39:29.000Z"},
  {"kind": "stale_vs_code", "item": "domains/platform-apis/instagram/index.html", "excerpt": "checked 2026-12-01T07:38Z (last_verified 2026-12-01T07:38:57", "handOff": true, "sig": "2026-12-01T07:38:57.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/platforms/instagram/endpoint-emissions-post-reads.html", "excerpt": "checked 2026-12-01T01:18Z (last_verified 2026-12-01T01:18:38", "handOff": true, "sig": "2026-12-01T01:18:38.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/platforms/instagram/endpoint-emissions.html", "excerpt": "checked 2026-11-30T15:29Z (last_verified 2026-11-30T15:29:00", "handOff": true, "sig": "2026-11-30T15:29:00.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/transport.html", "excerpt": "checked 2026-11-27T21:26Z (last_verified 2026-11-27T21:26:25", "handOff": true, "sig": "2026-11-27T21:26:25.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/architecture/instagram-authed-engage/tagged-lane.html", "excerpt": "checked 2026-11-26T21:30Z (last_verified 2026-11-26T21:30:59", "handOff": true, "sig": "2026-11-26T21:30:59.000Z"},
  {"kind": "stale_vs_code", "item": "apps/crawler-v3/platforms/discovery-mechanisms.html", "excerpt": "checked 2026-11-25T21:48Z (last_verified 2026-11-25T21:48Z);", "handOff": true, "sig": "2026-11-25T21:48:59.999Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/reference/search-filters.html", "excerpt": "checked 2026-11-30T16:01Z (last_verified 2026-11-30T16:01:33", "handOff": true, "sig": "2026-11-30T16:01:33.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/storage.html", "excerpt": "checked 2026-11-30T21:42Z (last_verified 2026-11-30T21:42:32", "handOff": true, "sig": "2026-11-30T21:42:32.000Z"},
  {"kind": "stale_vs_code", "item": "apps/api-portal/platform/billing.html", "excerpt": "checked 2026-11-30T17:18Z (last_verified 2026-11-30T17:18:37", "handOff": true, "sig": "2026-11-30T17:18:37.000Z"},
  {"kind": "stale_vs_code", "item": "apps/convex/billing-webhooks.html", "excerpt": "checked 2026-11-30T15:30Z (last_verified 2026-11-30T15:30:28", "handOff": true, "sig": "2026-11-30T15:30:28.000Z"},
  {"kind": "stale_vs_code", "item": "apps/admin/operations-console/access-review.html", "excerpt": "checked 2026-11-30T15:29Z (last_verified 2026-11-30T15:29:47", "handOff": true, "sig": "2026-11-30T15:29:47.000Z"},
  {"kind": "stale_vs_code", "item": "apps/admin/operations-console/interactions.html", "excerpt": "checked 2026-11-30T15:29Z (last_verified 2026-11-30T15:29:27", "handOff": true, "sig": "2026-11-30T15:29:27.000Z"},
  {"kind": "stale_vs_code", "item": "apps/admin/operations-console/audit-log.html", "excerpt": "checked 2026-11-30T15:28Z (last_verified 2026-11-30T15:28:13", "handOff": true, "sig": "2026-11-30T15:28:13.000Z"},
  {"kind": "stale_vs_code", "item": "domains/auth-billing/index.html", "excerpt": "checked 2026-11-30T15:22Z (last_verified 2026-11-30T15:22:03", "handOff": true, "sig": "2026-11-30T15:22:03.000Z"},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/explanation/one-post-end-to-end.html", "excerpt": "checked 2026-12-01T09:37Z (last_verified 2026-12-01T09:37:58", "handOff": true, "sig": "2026-12-01T09:37:58.000Z", "waits": true},
  {"kind": "stale_vs_code", "item": "domains/devops/sw-factory/how-to/debug-a-stuck-thread.html", "excerpt": "checked 2026-12-01T07:04Z (last_verified 2026-12-01T07:04:16", "handOff": true, "sig": "2026-12-01T07:04:16.000Z", "waits": true},
];
const key = (slice: FlaggedSlice) => `${slice.kind}|${slice.item}|${slice.sig}`;
const COUNTED = FLAGGED.filter(slice => !slice.waits);
const NEW = COUNTED.slice(0, 2);

const row = (id: string, name: string, working: boolean): SessionRow => ({ id, name, cwd: "/home/sieun", kind: "root", status: working ? "working" : "idle",
  archived: false, messageCount: 40, working, subagentsRunning: 0, unread: false, tags: [], priority: 0 } as unknown as SessionRow);

async function runsAt(times: readonly string[]) {
  const dir = await mkdtemp(join(tmpdir(), "duty-pool-line-handoff-"));
  try {
    const agentDir = join(dir, "agent");
    await mkdir(join(agentDir, "sessions"), { recursive: true });
    const precheck = join(dir, "precheck.mjs");
    await writeFile(precheck, `import { writeFileSync } from "node:fs"; writeFileSync(process.env.OUTPUT_FILE, JSON.stringify(${JSON.stringify({ metrics: { wiki_problems: COUNTED.length }, flagged: FLAGGED })}));`);
    const store = new DutyStore(dir);
    await store.update(CHAT, duties => {
      duties.push({ id: "d4", name: "Wiki dream", ownerWords: "the wiki stays in sync", goal: "the wiki stays in sync",
        metrics: [{ key: "wiki_problems", label: "Wiki problems", op: "<=", target: 0, headline: true }], schedule: { kind: "daily", at: "01:30" },
        precheck: { command: ["node", precheck], cwd: dir, timeoutMs: 30_000 }, onMiss: "fix each problem", status: "active",
        createdAt: STARTED - 86_400_000, updatedAt: STARTED - 86_400_000, runCount: 2960, lastRunAt: STARTED } satisfies Duty);
    });
    await store.appendRun(CHAT, { duty: "d4", at: STARTED, slot: STARTED, trigger: "push", ms: 90_000, verdict: "met",
      metrics: { wiki_problems: { value: 0, target: 0, op: "<=", met: true } }, summary: "wiki_problems 0 (on target)", job: JOB });
    await mkdir(store.chatDir(CHAT), { recursive: true });
    // The job's brief and the 09:38Z and 09:54Z hand-offs named every page but 2, which the first replayed run hands it.
    await writeFile(join(store.chatDir(CHAT), "d4.handed.json"), JSON.stringify({ job: JOB.id, keys: FLAGGED.filter(slice => !NEW.includes(slice)).map(key) }));
    const rows = new Map<string, SessionRow>([[CHAT, row(CHAT, "AI harness developer environment VP", false)], [JOB.id, row(JOB.id, JOB.name, true)]]);
    const started: string[] = [];
    const steered: string[] = [];
    const told: string[] = [];
    const summaries: string[] = [];
    const host = dutyJobHost({ threads: {} as never, archives: { add: async () => {} }, registry: {} as never, board: id => id,
      rows: async () => [...rows.values()], schedules: async () => new Map(), treeFiles: id => treeFilesOf(id, agentDir) });
    const clock = { now: 0 };
    const freeAt = (back: number) => clock.now < back ? back : clock.now;
    const duties = new Duties(store, {
      isChat: async () => true, now: () => clock.now, tickMs: 0, node: process.execPath, log: () => {},
      poolHolds: async tree => tree === JOB.id && clock.now < JOB_BACK ? "line" : null,
      writerFreeAt: async tree => tree === CHAT ? freeAt(CHAT_BACK) : tree === JOB.id ? freeAt(JOB_BACK) : null,
      message: async () => {},
      tell: async (_chat, text) => { told.push(text); return true; },
      jobs: { ...host, chat: async id => ({ id, name: rows.get(id)!.name, cwd: dir, board: id }),
        kept: async () => null,
        steer: async (_job, text) => { steered.push(text); },
        retire: async job => { rows.get(job.id)!.archived = true; },
        start: async (_chat, name) => { const id = `new-${started.length + 1}`; started.push(name); rows.set(id, row(id, name, true)); return { id, name }; } },
    });
    try {
      for (const at of times) {
        clock.now = Date.parse(at);
        assert.ok(await duties.runNow(CHAT, "d4"));
        await duties.settled();
        summaries.push((await store.runs(CHAT)).find(record => record.at === clock.now)!.summary);
      }
      const chatHanded = JSON.parse(await readFile(join(store.chatDir(CHAT), "d4.chat-handed.json"), "utf8").catch(() => "[]")) as string[];
      return { summaries, started, steered, told, chatHanded };
    } finally { duties.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("while pi-pool gives the chat no account, runs beside the line-held dream job tell the chat nothing (12-01 10:09Z to 11:27Z)", async () => {
  const { summaries, started, told } = await runsAt(RUNS.slice(0, 6));
  assert.deepEqual(started, [], "the job in the line stays");
  assert.deepEqual(told, [], "no session can write, so the chat gets no notice");
  for (const summary of summaries) {
    assert.ok(summary.includes(`${STILL_WORKING} (job ${JOB.name} ${IN_POOL_LINE})`), summary);
    assert.ok(summary.includes("pi-pool gives this chat no account until 11:36Z"), summary);
  }
});

test("once the chat has an account and the job waits past POOL_LEAD_MS, the run hands the chat every counted page (12-01 11:42Z)", async () => {
  const { summaries, started, told, steered, chatHanded } = await runsAt(RUNS);
  assert.deepEqual(started, [], "a new job would ask the same pool");
  assert.equal(told.length, 1, summaries[6]);
  for (const slice of COUNTED) assert.ok(told[0]!.includes(slice.item!), `${slice.item} reaches the chat`);
  for (const slice of FLAGGED.filter(entry => entry.waits)) assert.ok(!told[0]!.includes(slice.item!), `${slice.item} still waits`);
  assert.deepEqual(chatHanded.slice().sort(), COUNTED.map(key).sort(), "the job skips what the chat took");
  assert.ok(summaries[6]!.includes("pi-pool gives the job no account until 12:00Z while the chat has one"), summaries[6]);
  assert.ok(summaries[6]!.includes("handed the chat 40 new flagged items"), summaries[6]);
  assert.ok(!summaries[6]!.includes("handed it"), `the 11:42Z run steers no line-held job: ${summaries[6]}`);
  assert.equal(told.length, 1, `the 11:58Z run, 2 min before the job's account, tells the chat nothing twice: ${summaries[7]}`);
  assert.equal(steered.length, 1, "only the 10:09Z run steers the job, with its 2 new pages");
  assert.ok(summaries[0]!.includes("handed it 2 new flagged items"), summaries[0]);
});
