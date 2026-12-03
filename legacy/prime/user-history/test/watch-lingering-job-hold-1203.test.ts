// At 00:55:30Z on 12-03 d7 named slack green guy (01a11b0b) as lingering, idle 100 min by its own last work, alone on worker 3094676. Its
// check-in job "check-in slack green guy 09:51" (01a23962) still worked then, a root session in worker 3899493 with no parent the daemon
// lists, so `busyAncestors` missed it, while the hub held the chat attached for that running job (`ThreadHub.resting`), and the job's report
// woke the chat at 00:56Z. d7 now reads the hub's roster hold (`jobsHold`) and leaves such a chat out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jobsHold } from "../src/chat-dormancy.ts";
import { type Footprints, watchLine } from "../src/mac-usable-watch.ts";
import type { ChildAgent } from "../src/shared/types.ts";

const now = Date.parse("2026-12-03T00:55:30Z");
const CHAT = "01a11b0b-7c15-73da-9481-8de15903eab4";
const JOB = "01a23962-ebe7-7476-b31c-86c801435ce0";
const footprints: Footprints = { workers: { 3094676: { pids: 4, bytes: 0.36e9 }, 3899493: { pids: 4, bytes: 0.4e9 } }, kernels: [], orphans: [],
  swap_used_bytes: null, pressure_level: null, cpu_s: 0 };
const rows = [
  { sessionId: CHAT, sessionName: "slack green guy", lifecycle: "live", activeSessionId: "6a9e63879e63", activity: "idle", isSessionActive: false,
    attachedClients: 1, workerPid: 3094676, workerState: "ready", lastActivityAt: "2026-12-02T23:15:30.000Z" },
  { sessionId: JOB, sessionName: "check-in slack green guy 09:51", lifecycle: "live", activeSessionId: "7029e121729b", activity: "working",
    isSessionActive: true, isStreaming: true, attachedClients: 0, workerPid: 3899493, workerState: "ready", lastActivityAt: "2026-12-03T00:55:20.000Z" },
];
const checkIn = (more: Partial<ChildAgent> = {}): ChildAgent =>
  ({ id: JOB, sessionId: JOB, label: "check-in slack green guy 09:51", status: "running", lastActivityAt: Date.parse("2026-12-03T00:55:20Z"), ...more });
const lingering = (children: readonly ChildAgent[]) => watchLine({ now, rows, footprints, queue: null, chats: new Set([CHAT]), title: () => null, cpuMs: 0,
  idleClock: id => id === CHAT ? Date.parse("2026-12-02T23:15:30Z") : undefined, holds: id => id === CHAT && jobsHold(children, now) }).lingering;

test("a chat the hub holds attached for its running root duty job does not linger", () => {
  assert.equal(lingering([checkIn()]), undefined);
});

test("the chat lingers once its job ended, the daemon stopped it or it went silent", () => {
  const named = [{ session: CHAT, name: "slack green guy", tree: "slack green guy", worker: 3094676, idleMin: 100 }];
  assert.deepEqual(lingering([]), named);
  assert.deepEqual(lingering([checkIn({ status: "done" })]), named);
  const { lastActivityAt: _stopped, ...stopped } = checkIn();
  assert.deepEqual(lingering([stopped]), named);
  assert.deepEqual(lingering([checkIn({ lastActivityAt: now - 181 * 60_000 })]), named);
});
