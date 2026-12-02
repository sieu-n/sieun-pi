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
  const url = new URL(path, "http://page");
  const answer = url.pathname === "/api/accounts/views"
    ? { views: url.searchParams.getAll("thread").map(viewOf) }
    : viewOf(url.searchParams.get("thread"));
  return Promise.resolve(answer);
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
  assert.deepEqual(calls[2], { path: "/api/accounts?thread=again-a", wait: { background: "shown" } });
  clock += READ_AGAIN_MS;
  await Promise.all([view("again-a"), view("again-b")]);
  assert.equal(calls.length, 4, "two chips asked in one task read in one call");
  assert.deepEqual(calls[3], { path: "/api/accounts/views?thread=again-a&model=&thread=again-b&model=", wait: { background: "shown" } });
  assert.equal(heldViews().entries, 2);
});

test("a read on its way is shared, and a fresh read goes out however new the answer is", async () => {
  calls.length = 0;
  const [one, two] = await Promise.all([view("flight"), view("flight")]);
  assert.equal(one, two);
  assert.equal(calls.length, 1);
  await accountsView({ thread: "flight", model: null }, true);
  assert.deepEqual(calls[1], { path: "/api/accounts?thread=flight", wait: { background: "shown" } });
});
