import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSystemOutput } from "../scripts/duties/chat-system.ts";
import { failingRun, type FailingSession } from "../scripts/duties/failing-turns.ts";
import { manualRefusal, transientTurnError, turnErrorCause } from "../src/turn-error.ts";

// From 12-04 16:55Z to 12-06 15:55Z slack green guy (01a11b0b) failed 393 turns on its Manual pi-pool account after the account lost its Team
// seat, and d9 flagged nothing: it read a transcript only for a chat on its push list, and the error read as a transient token wait.
const REFUSED = "Failed to resolve API key for provider \"anthropic\" from shell command: /home/sieun/.config/pi-pool/bin/pi-pool-token " +
  "pi-pool: Manual 34194297-c6b8-436d-97a4-f56b19dacb34 remains selected. Manual account pool11@example.com: oauth not allowed for organization";
const SLOT_WAIT = "token hook gave no token (credential_unavailable): pi-pool: this session waits for its slot at 2026-12-06T00:00:00.000Z.";
const turn = (at: string, error?: string) => JSON.stringify({ type: "message", timestamp: at, message: { role: "assistant", provider: "anthropic",
  ...error ? { stopReason: "error", errorMessage: error } : { stopReason: "stop" } } });

test("a Manual pin on an account pi-pool refuses reads as that refusal, and as no transient wait", () => {
  assert.deepEqual(manualRefusal(REFUSED), { account: "pool11@example.com", reason: "oauth not allowed for organization" });
  assert.equal(turnErrorCause(REFUSED), "pi-pool Manual pin on pool11@example.com refused (oauth not allowed for organization)");
  assert.equal(transientTurnError(REFUSED), false);
  assert.equal(transientTurnError(SLOT_WAIT), true);
  assert.equal(manualRefusal(SLOT_WAIT), undefined);
});

test("a run of failed turns on one error counts from 30 min old while its last failure is under 2 h old", () => {
  const now = Date.parse("2026-12-05T01:00:00Z");
  const lines = [turn("2026-12-04T16:40:00Z"), turn("2026-12-04T16:55:41Z", REFUSED), turn("2026-12-04T23:23:25Z", REFUSED), turn("2026-12-05T00:50:00Z", REFUSED)];
  assert.deepEqual(failingRun(lines, now), { since: Date.parse("2026-12-04T16:55:41Z"), last: Date.parse("2026-12-05T00:50:00Z"), turns: 3, error: REFUSED,
    cause: "pi-pool Manual pin on pool11@example.com refused (oauth not allowed for organization)" });
  assert.equal(failingRun([...lines, turn("2026-12-05T00:55:00Z")], now), undefined, "a good turn ends the run");
  assert.equal(failingRun([...lines, turn("2026-12-05T00:55:00Z", SLOT_WAIT)], now), undefined, "a slot wait is a wait, not a failure");
  assert.equal(failingRun([turn("2026-12-05T00:40:00Z", REFUSED)], now), undefined, "under 30 min");
  assert.equal(failingRun(lines, Date.parse("2026-12-05T03:00:00Z")), undefined, "no failure in the last 2 h");
  const changed = failingRun([...lines, turn("2026-12-05T00:55:00Z", "Connection error.")], now);
  assert.equal(changed, undefined, "a new error starts a new run, 5 min old");
});

test("d9 counts a failing chat or job in turns_failing_30m and flags it with its session and error", () => {
  const failing: FailingSession = { chat: "01a11b0b-7c15-73da-9481-8de15903eab4", session: "01a11b0b-7c15-73da-9481-8de15903eab4", name: "slack green guy", job: false,
    since: Date.parse("2026-12-04T16:55:41Z"), last: Date.parse("2026-12-06T15:54:03Z"), turns: 393, error: REFUSED,
    cause: "pi-pool Manual pin on pool11@example.com refused (oauth not allowed for organization)" };
  const out = chatSystemOutput({ names: new Map([[failing.chat, "slack green guy"]]), stuck: [], upkeep: [], fleet: { pct: 100, primePct: 100, red: [] },
    stuckDuties: [], idleGoals: [], followUps: [], detail: "/tmp/d9.md", failing: [failing] });
  assert.equal(out.metrics.turns_failing_30m, 1);
  const line = out.flagged!.find(slice => slice.kind === "turns_failing");
  assert.equal(line?.chat, failing.chat);
  assert.match(line!.excerpt, /^turns_failing: chat slack green guy \(01a11b0b-7c15-73da-9481-8de15903eab4\) has failed every turn since 2026-12-04T16:55Z on one error, 393 failed turns, the last at 2026-12-06T15:54Z: pi-pool Manual pin on pool11@example\.com refused \(oauth not allowed for organization\)/);
  const none = chatSystemOutput({ names: new Map(), stuck: [], upkeep: [], fleet: { pct: 100, primePct: 100, red: [] }, stuckDuties: [], idleGoals: [], followUps: [], detail: "/tmp/d9.md" });
  assert.equal(none.metrics.turns_failing_30m, 0);
});
