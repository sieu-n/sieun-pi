/**
 * The pool read behind "does this job wait for a model account" (legacy/prime/user-history/src/chat-pool.ts `readSnapshot`, `reservedWaits`),
 * which the duty runner, the fable sweep and d7 share.
 * 1. A read never fails on its size: `readSnapshot` asks SNAPSHOT_THREADS threads a `pi-pool snapshot`. At 07:27 KST on 11-29 the CLI path
 *    printed 3.76 MB for 31 threads and failed on 40 with "stdout maxBuffer length exceeded", its 4 MB limit.
 * 2. A failed read is never "no wait": the reader answers a failed read with its last good reading, and `reservedWaits` throws on a reading
 *    from before its ask, so the caller leaves the job in place.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/pool-waits.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PoolStatusReader, SNAPSHOT_THREADS, readSnapshot, reservedWaits, type PoolPart, type PoolThread } from "../../../../legacy/prime/user-history/src/chat-pool.ts";

const NOW = Date.parse("2026-11-28T22:27:00Z");
const ok = (out: unknown): PoolPart => ({ code: 0, out: JSON.stringify(out), err: "" });
/** `pi-pool who` of a tree: a wait on anthropic that holds its cell when `reserved`, and the dry-run slot on openai-codex every tree shows. */
const who = (reserved: boolean): PoolPart => ok({ providers: {
  anthropic: { wait: reserved ? { account: "7bec9951", slot_at: (NOW + 600_000) / 1000, reserved: true } : null },
  "openai-codex": { wait: { account: "e5365eda", slot_at: (NOW + 3 * 86_400_000) / 1000, reserved: false } },
} });
const threadsOf = (args: readonly string[]): PoolThread[] => args.flatMap((arg, n) => arg === "--thread" ? [{ session: args[n + 1] || null, model: args[n + 2] || null }] : []);
/** A `pi-pool snapshot` that fails as the CLI path does past `limit` threads; `asked` gets the thread count of each call. */
const pool = (waiting: ReadonlySet<string>, asked: number[], limit = Infinity) => async (args: readonly string[]): Promise<PoolPart> => {
  const threads = threadsOf(args);
  asked.push(threads.length);
  if (threads.length > limit) return { code: 1, out: "", err: "stdout maxBuffer length exceeded" };
  return ok({ queue: ok({ enabled: true }), config: ok({}), threads: threads.map(thread => ({ ...thread, who: who(waiting.has(thread.session ?? "")), ls: { anthropic: ok({ rows: [] }), "openai-codex": ok({ rows: [] }) } })) });
};
const trees = (count: number): PoolThread[] => Array.from({ length: count }, (_, n) => ({ session: `pi-durable:job-${n}`, model: null }));

test("a snapshot of more threads than one read holds is read 20 threads at a time, so the CLI's 4 MB limit fails none (54 trees, 11-29)", async () => {
  assert.equal(SNAPSHOT_THREADS, 20);
  const asked: number[] = [];
  // The CLI path passed 31 threads and failed 40 on 11-29.
  const snapshot = await readSnapshot(trees(54), pool(new Set(), asked, 34));
  assert.deepEqual(asked, [20, 20, 14]);
  assert.deepEqual(snapshot.threads.map(thread => thread.session), trees(54).map(thread => thread.session), "every thread, in the order asked");
  assert.deepEqual(JSON.parse(snapshot.queue.out), { enabled: true }, "the queue and config are the first read's");
  asked.length = 0;
  assert.equal((await readSnapshot([], pool(new Set(), asked))).threads.length, 0);
  assert.deepEqual(asked, [0], "a read of no thread still reads the queue and config once");
});

test("only a wait that holds the tree's own cell is a wait, and a failed or old reading is never taken as no wait", async () => {
  const asked: number[] = [];
  const reader = () => new PoolStatusReader(threads => readSnapshot(threads, pool(new Set(["pi-durable:job-1", "pi-durable:job-30"]), asked)), 0, () => NOW);
  const fresh = reader();
  const waits = await reservedWaits(trees(45).map(tree => tree.session!), NOW, { read: (threads = [], options) => fresh.current(threads, options) });
  assert.deepEqual([...waits], [["pi-durable:job-1", "anthropic"], ["pi-durable:job-30", "anthropic"]], "the dry-run slot on openai-codex parks no tree");
  assert.deepEqual(asked, [20, 20, 5]);
  assert.equal((await reservedWaits([], NOW, { read: async () => { throw new Error("no read is needed for no tree"); } })).size, 0);

  // The pool answers once, then fails. The reader keeps the first reading and answers with it, which knows no wait that began after it.
  let clock = NOW;
  let down = false;
  const flaky = new PoolStatusReader(async threads => {
    if (down) throw new Error("pi-pool failed: stdout maxBuffer length exceeded");
    return readSnapshot(threads, pool(new Set(), []));
  }, 0, () => clock);
  const read = (threads: readonly PoolThread[] = [], options?: { maxAgeMs?: number }) => flaky.current(threads, options);
  assert.equal((await reservedWaits(["pi-durable:job-1"], clock, { read })).size, 0, "a good reading with no reserved wait is no wait");
  down = true;
  clock += 60_000;
  assert.equal((await flaky.current([{ session: "pi-durable:job-1", model: null }], { maxAgeMs: 0 })).threads.size, 1, "the reader still answers, with the reading of a minute ago");
  await assert.rejects(reservedWaits(["pi-durable:job-1"], clock, { read }), /pi-pool's read failed: the newest reading of pi-durable:job-1 is from 2026-11-28T22:27:00.000Z/);
  await assert.rejects(reservedWaits(["pi-durable:job-2"], clock, { read }), /pi-pool failed: stdout maxBuffer length exceeded/, "a tree never read fails with the pool's error");
});
