import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { RunStatus } from "../../web/src/lib/api/types.ts";

(globalThis as { document?: unknown }).document = { visibilityState: "visible", addEventListener: () => undefined };
const { ReadAhead, READ_AGAIN_MS } = await import("../../web/src/lib/api/read-ahead.ts");

const settle = () => new Promise(resolve => setImmediate(resolve));

/** A queue whose reads end at once, on a page clock the test moves, and the page clock of each read by id. */
function queue() {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const read: string[] = [];
  const at: number[] = [];
  const ahead = new ReadAhead(async wanted => {
    read.push(wanted.id);
    at.push(Date.now());
  });
  const want = async (list: { id: string; at: number; status: RunStatus }[]) => {
    ahead.want(list);
    await settle();
  };
  const tick = async (ms: number) => {
    mock.timers.tick(ms);
    await settle();
  };
  return { read, at, want, tick };
}

test("a run that flips between working and sleeping is read once, and again once it is idle", async (t) => {
  t.after(() => mock.timers.reset());
  const { read, want, tick } = queue();
  await want([{ id: "ag_fable-auditor", at: 1, status: "working" }]);
  // Each model call waits for a slot or an account, which pi-host reports as sleeping, and each flip moves the agent's updatedAt.
  for (let at = 2; at < 40; at += 1) {
    await want([{ id: "ag_fable-auditor", at, status: at % 2 ? "working" : "sleeping" }]);
    await tick(2_000);
  }
  assert.deepEqual(read, ["ag_fable-auditor"]);
  await want([{ id: "ag_fable-auditor", at: 41, status: "idle" }]);
  await tick(READ_AGAIN_MS);
  await want([{ id: "ag_fable-auditor", at: 41, status: "idle" }]);
  assert.deepEqual(read, ["ag_fable-auditor", "ag_fable-auditor"]);
});

test("an agent at rest whose jobs step every 2 s is read at most twice in 3 min, the last change included", async (t) => {
  t.after(() => mock.timers.reset());
  const { at, want, tick } = queue();
  let updated = 1;
  for (let step = 0; step < 90; step += 1) {
    await want([{ id: "ag_seo", at: updated, status: "idle" }]);
    updated += 1;
    await tick(2_000);
  }
  const windows = at.map(start => at.filter(when => when >= start && when < start + 180_000).length);
  assert.ok(Math.max(...windows) <= 2, `reads at ${at.join(", ")} ms`);
  // The last change came at 178 s with no event after it, and the queue still read it once `READ_AGAIN_MS` passed, then no more.
  await tick(READ_AGAIN_MS);
  assert.ok(at.at(-1)! >= 178_000, `reads at ${at.join(", ")} ms`);
  const reads = at.length;
  await tick(READ_AGAIN_MS);
  assert.equal(at.length, reads);
});

test("reads of one item stay 2 in 3 min even when the timing log's 10 s batches pull them closer", async (t) => {
  t.after(() => mock.timers.reset());
  const { at, want, tick } = queue();
  let updated = 1;
  for (let step = 0; step < 150; step += 1) {
    await want([{ id: "ag_seo", at: updated, status: "idle" }]);
    updated += 1;
    await tick(2_000);
  }
  // A line reaches the log up to 10 s after its read, so the log sees the reads as if 10 s closer.
  const windows = at.map(start => at.filter(when => when >= start && when <= start + 180_000 + 10_000).length);
  assert.ok(Math.max(...windows) <= 2, `reads at ${at.join(", ")} ms`);
});

test("an idle or failed one is read again only when its activity is newer than the last read", async (t) => {
  t.after(() => mock.timers.reset());
  const { read, want, tick } = queue();
  await want([{ id: "a", at: 5, status: "idle" }, { id: "b", at: 5, status: "failed" }]);
  await tick(READ_AGAIN_MS);
  await want([{ id: "a", at: 5, status: "idle" }, { id: "b", at: 5, status: "failed" }]);
  await want([{ id: "a", at: 6, status: "idle" }, { id: "b", at: 6, status: "failed" }]);
  assert.deepEqual(read, ["a", "b", "a", "b"]);
});

test("one the socket keeps current is not read again, and is once the socket stops keeping it", async (t) => {
  t.after(() => mock.timers.reset());
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const read: string[] = [];
  let kept = false;
  const ahead = new ReadAhead(async wanted => void read.push(wanted.id), () => false, () => kept);
  ahead.want([{ id: "ch_general", at: 1, status: "idle" }]);
  await settle();
  kept = true;
  for (let at = 2; at < 20; at += 1) {
    ahead.want([{ id: "ch_general", at, status: "idle" }]);
    mock.timers.tick(READ_AGAIN_MS);
    await settle();
  }
  assert.deepEqual(read, ["ch_general"]);
  kept = false;
  ahead.want([{ id: "ch_general", at: 21, status: "idle" }]);
  await settle();
  assert.deepEqual(read, ["ch_general", "ch_general"]);
});

/**
 * A keeper like kept.svelte.ts `Kept.ahead`: a read leaves `lane` ms after the queue asked for it, and until `READ_AGAIN_MS` after that
 * the keeper reads nothing and says how long it holds. `left` is the page clock at which each read left.
 */
function keeper(lane: number, sent = -Infinity) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const left: number[] = [];
  const ahead = new ReadAhead(async () => {
    const hold = sent + READ_AGAIN_MS - Date.now();
    if (hold > 0) return hold;
    sent = Date.now() + lane;
    left.push(sent);
    return 0;
  });
  const want = async (at: number, status: RunStatus = "idle") => {
    ahead.want([{ id: "ag_seo", at, status }]);
    await settle();
  };
  const tick = async (ms: number) => {
    mock.timers.tick(ms);
    await settle();
  };
  return { left, want, tick };
}

test("a change 1 s after a read that waited in the lane is read once the keeper's hold ends, not counted as read", async (t) => {
  t.after(() => mock.timers.reset());
  const { left, want, tick } = keeper(286);
  await want(1);
  await tick(1_000);
  await want(2);
  // The queue's own gap ends 100 s after it picked the read, 286 ms before the keeper's.
  await tick(READ_AGAIN_MS - 1_000);
  assert.deepEqual(left, [286]);
  await tick(285);
  assert.deepEqual(left, [286]);
  await tick(1);
  assert.deepEqual(left, [286, READ_AGAIN_MS + 286 + 286]);
  // The change is read now: nothing more goes until the next one.
  await tick(2 * READ_AGAIN_MS);
  assert.equal(left.length, 2);
});

test("an agent whose jobs step every 2 s, with reads that wait in the lane, is read each 100 s and its last change too", async (t) => {
  t.after(() => mock.timers.reset());
  const { left, want, tick } = keeper(286);
  for (let step = 0; step < 150; step += 1) {
    await want(step + 1);
    await tick(2_000);
  }
  const gaps = left.slice(1).map((when, index) => when - left[index]!);
  assert.ok(left.length >= 3 && Math.min(...gaps) >= READ_AGAIN_MS, `reads left at ${left.join(", ")} ms`);
  await tick(READ_AGAIN_MS);
  const reads = left.length;
  assert.ok(left.at(-1)! >= 298_000, `reads left at ${left.join(", ")} ms`);
  await tick(READ_AGAIN_MS);
  assert.equal(left.length, reads);
});

test("a first read the keeper holds, since another reader read its answer 40 s ago, goes once the hold ends, also for a working run", async (t) => {
  t.after(() => mock.timers.reset());
  const { left, want, tick } = keeper(0, -40_000);
  await want(1, "working");
  assert.deepEqual(left, []);
  await tick(59_999);
  assert.deepEqual(left, []);
  await tick(1);
  assert.deepEqual(left, [60_000]);
});
