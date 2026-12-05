// Replays 12-05 23:27Z on us-metal02. The d4 job "wiki dream AI harness developer environment 01:01" (01a241d1) spawned 21 page writers,
// dream-stale-329 to 349, from 23:24:41Z to 23:26:08Z. Each one's first model call met pi-pool's slot wait and slept in Prime's credential wait.
// The idle unload stopped them as pool waits at 23:27:11Z and 23:28:11Z (unload-receipts.jsonl). Prime read each stop as the end of the
// writer's task, and the parent got "[child-exited: no-reply ...]" for 20 of them when it loaded again at 23:34:15Z, so it deleted all 21.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionSummary } from "prime-agent";
import { retryCandidates, unloadPlan } from "../src/idle-unload.ts";

const ROOT = "01a241d1-d347-7519-a970-cf73ce4018f6";
const WRITERS = ["01a2435f-cbcb-72d6-97b1-c1edae6d8244", "01a2435f-de5f-7771-a0f5-8adead872abc", "01a2435f-efdb-73df-a344-e35b8192dc72"];
const MIN = 60_000;
const at = (clock: string): number => Date.parse(`2026-12-04T${clock}Z`);

const row = (sessionId: string, fields: Partial<SessionSummary>): SessionSummary => ({ sessionId, activeSessionId: sessionId, lifecycle: "live",
  activity: "working", isSessionActive: true, workerState: "ready", workerPid: 1, attachedClients: 0, isStreaming: false, isCompacting: false,
  isBashRunning: false, hasRunningRlmChildren: false, isRunningTools: false, sessionActions: { queuedCount: 0, steering: [], followUps: [] },
  sessionFile: `/s/${sessionId}.jsonl`, model: { provider: "anthropic", id: "claude-opus-5-5" }, ...fields }) as unknown as SessionSummary;

const writer = (sessionId: string, index: number, replied: boolean): SessionSummary => row(sessionId, { sessionName: `dream-stale-${329 + index}`,
  runtimeKind: "subagent", rlmDepth: 1, parentSessionId: ROOT, repliedSinceTask: replied, lastActivityAt: new Date(at("23:24:44") + index * 4_000).toISOString() });

const plan = (writers: readonly SessionSummary[]) => {
  const now = at("23:27:11");
  const input = { attached: new Set<string>(), pool: new Set<string>(), now, idleMs: 15 * MIN };
  const held = new Map(writers.map(w => [w.sessionId, at("23:34:00")] as const));
  return { candidates: retryCandidates(writers, input).map(r => r.sessionId), stops: unloadPlan(writers, { ...input, held }).map(r => r.sessionId) };
};

test("a writer asleep in its first credential wait keeps its turn, so its parent never reads the stop as a reply-less end", () => {
  const { candidates, stops } = plan(WRITERS.map((id, i) => writer(id, i, false)));
  assert.deepEqual(candidates, [], "at 23:27:11Z the unload took all three as pool waits");
  assert.deepEqual(stops, []);
});

test("a writer that already answered its parent still stops on a pool wait", () => {
  const { stops } = plan(WRITERS.map((id, i) => writer(id, i, i === 0)));
  assert.deepEqual(stops, [WRITERS[0]]);
});
