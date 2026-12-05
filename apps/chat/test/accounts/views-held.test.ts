/**
 * What the account chips' shared pool answers (web/src/pages/accounts/views.ts) keep on the page. Each answer is one thread's whole pool,
 * about 44 K characters of JSON, and until p466 the page kept every thread's last answer for good: a rig page on live :5184 held 14 answers
 * and 621 K characters after 40 thread opens (run p466wk-dose2). An answer older than `READ_AGAIN_MS` is never served again, so it goes.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

type Wait = { background?: string } | undefined;
type Call = { path: string; wait: Wait };

const calls: Call[] = [];
const PAD = "x".repeat(2_000);
const viewOf = (thread: string | null) => ({ model: { id: "m" }, thread, providers: [{ pad: PAD }] });
const sizeOf = (thread: string): number => JSON.stringify(viewOf(thread)).length;

(globalThis as { poolGet?: unknown }).poolGet = ({ path }: { path: string }, wait: Wait) => {
  calls.push({ path, wait });
  return Promise.resolve(viewOf(new URL(path, "http://page").searchParams.get("thread")));
};

// views.ts reads the pool through client.ts, whose upload state needs Svelte runes; the test gives it a client whose `get` is the fake above.
const FAKE_CLIENT = `data:text/javascript,${encodeURIComponent("export const AHEAD_LANE = 4; export const get = (...args) => globalThis.poolGet(...args);")}`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "$lib/api/client" || (specifier === "./client.ts" && context.parentURL?.endsWith("/lib/api/read-ahead.ts"))) {
      return { url: FAKE_CLIENT, format: "module", shortCircuit: true };
    }
    if (specifier === "$lib/api/read-ahead") return next("../../lib/api/read-ahead.ts", context);
    return next(specifier, context);
  },
});

let clock = 1_000;
Object.defineProperty(performance, "now", { value: () => clock, configurable: true });

const { accountsView, heldViews } = await import("../../web/src/pages/accounts/views.ts");
const { READ_AGAIN_MS } = await import("../../web/src/lib/api/read-ahead.ts");
const view = (thread: string) => accountsView({ thread, model: null });

test("pool answers older than READ_AGAIN_MS leave the page at its next read, however many threads he viewed", async () => {
  const threads = Array.from({ length: 25 }, (_, i) => `held-${i}`);
  for (const thread of threads) {
    await view(thread);
    clock += 1_000;
  }
  const chars = threads.reduce((sum, thread) => sum + sizeOf(thread), 0);
  assert.deepEqual(heldViews(), { entries: threads.length, chars }, "each thread viewed in the last READ_AGAIN_MS keeps its answer");
  clock += READ_AGAIN_MS;
  await view("held-last");
  assert.deepEqual(heldViews(), { entries: 1, chars: sizeOf("held-last") }, "only the answer read now stays");
});

test("a read within READ_AGAIN_MS answers from the kept answer with no call, and a read after the drop still says the chip showed it", async () => {
  calls.length = 0;
  const first = await view("again-a");
  await view("again-b");
  assert.deepEqual(calls.map(call => call.wait), [undefined, undefined], "a first read is his wait");
  clock += READ_AGAIN_MS - 1;
  assert.equal(await view("again-a"), first, "the kept answer, with no call");
  assert.equal(calls.length, 2);
  clock += 2;
  await view("again-a");
  assert.deepEqual(calls[2], { path: "/api/accounts?thread=again-a&kept=1", wait: { background: "shown" } });
  assert.equal(heldViews().entries, 1, "again-b's answer, older than READ_AGAIN_MS, left at that read");
});

test("a read on its way is shared, and a read again goes out however new the answer is", async () => {
  calls.length = 0;
  const [one, two] = await Promise.all([view("flight"), view("flight")]);
  assert.equal(one, two);
  assert.equal(calls.length, 1);
  await accountsView({ thread: "flight", model: null }, "again");
  assert.deepEqual(calls[1], { path: "/api/accounts?thread=flight&kept=1", wait: { background: "shown" } });
});

test("a fresh read after his pick asks the server to read the pool, takes no read on its way and is his wait", async () => {
  calls.length = 0;
  await view("picked");
  clock += READ_AGAIN_MS;
  const before = accountsView({ thread: "picked", model: null }, "again");
  const after = await accountsView({ thread: "picked", model: null }, "fresh");
  await before;
  assert.notEqual(after, await before, "the fresh read is its own call");
  assert.deepEqual(calls.slice(1), [
    { path: "/api/accounts?thread=picked&kept=1", wait: { background: "shown" } },
    { path: "/api/accounts?thread=picked&fresh=1", wait: undefined },
  ]);
  assert.equal(await view("picked"), after, "the page keeps the fresh answer, not the read that left before it");
});

test("an answer older than the view the page holds does not put it back, by checkedAt, the views' revision", async () => {
  const { replaces } = await import("../../web/src/pages/accounts/views.ts");
  const held = { sessionId: "t", model: { id: "m" }, checkedAt: "2026-12-05T00:00:02.000Z" } as never;
  assert.equal(replaces({ sessionId: "t", model: { id: "m" }, checkedAt: "2026-12-05T00:00:01.000Z" } as never, held), false);
  assert.equal(replaces({ sessionId: "t", model: { id: "m" }, checkedAt: "2026-12-05T00:00:03.000Z" } as never, held), true);
  assert.equal(replaces({ sessionId: "u", model: { id: "m" }, checkedAt: "2026-12-05T00:00:01.000Z" } as never, held), true, "another tree's pool");
});
