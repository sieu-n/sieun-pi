import { test } from "node:test";
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

/**
 * The page keeps each room's page in IndexedDB (web/src/lib/api/page-db.ts), and a followed thread's page is kept again on each of the
 * socket's events for it. Each write used to go out at once in a transaction of its own and hold its whole page until IndexedDB ended it:
 * after an hour of the owner's 11-29 opens replayed on 11-30 the page held the newest 673 writes that way, 81 to 88 pages of each of seven
 * work threads and 147 copies of one 141 KB text (~/work/p466-mac-memory/pending-pages/pending-puts-hour.txt). These tests run the module
 * on an IndexedDB whose transactions end only when the test ends them.
 */
type Op = { kind: "put"; value: { cache: string; key: string; at: number; value: unknown } } | { kind: "delete"; key: [string, string] };
type Tx = { mode: string; ops: Op[]; oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error: null; end: () => void };

const transactions: Tx[] = [];
const records = new Map<string, unknown>();
const db = {
  onversionchange: undefined as (() => void) | undefined,
  objectStoreNames: { contains: () => true },
  transaction(_store: string, mode = "readonly"): Tx & { objectStore: () => unknown } {
    const tx: Tx = {
      mode, ops: [], error: null,
      end() {
        for (const op of tx.ops.splice(0)) {
          if (op.kind === "put") records.set(`${op.value.cache}\u0000${op.value.key}`, op.value.value);
          else records.delete(op.key.join("\u0000"));
        }
        tx.oncomplete?.();
      },
    };
    transactions.push(tx);
    return Object.assign(tx, {
      objectStore: () => ({
        put: (value: Extract<Op, { kind: "put" }>["value"]) => (tx.ops.push({ kind: "put", value }), { result: undefined }),
        delete: (key: [string, string]) => (tx.ops.push({ kind: "delete", key }), { result: undefined }),
      }),
    });
  },
};
(globalThis as { indexedDB?: unknown }).indexedDB = {
  open() {
    const request: { result: typeof db; onsuccess?: () => void } = { result: db };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  },
};
const { pageDb } = await import("../../web/src/lib/api/page-db.ts");

/** Lets every promise chain that can go on do so; no timer of the page is involved, so a write that waits on one would never start here. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** The write transactions the page began and the test has not ended. */
const open = () => transactions.filter(tx => tx.mode === "readwrite" && tx.ops.length);
/** Ends the open transactions, oldest first, until the page begins no more. */
async function drain(): Promise<void> {
  await settle();
  for (let tx = open()[0]; tx; tx = open()[0]) {
    tx.end();
    await settle();
  }
}
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

test("the puts of one key that come while a transaction is open begin no transaction, and only the newest value waits", async () => {
  await drain();
  void pageDb.put("timeline", "busy", { n: 0 });
  await settle();
  const begun = transactions.length;
  const N = 147;
  const values: WeakRef<object>[] = [];
  // In a function of its own, so no local of this test holds a value the page let go.
  const put = (from: number, to: number) => {
    for (let n = from; n <= to; n++) {
      const value = { n, text: `page ${n} ` + "x".repeat(1000) };
      values.push(new WeakRef(value));
      void pageDb.put("timeline", "thread", value);
    }
  };
  // Each put in a task of its own, as each of the socket's events is.
  for (let n = 1; n <= N; n++) {
    put(n, n);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(transactions.length - begun, 0, "the transaction in flight is the only one");
  collect();
  const alive = values.map(ref => ref.deref() as { n: number } | undefined).filter(value => value !== undefined).map(value => value.n);
  assert.deepEqual(alive, [N], "the page holds the newest value and has let the 146 before it go");

  // The next write starts as the one in flight ends, with no timer in between, and it is the newest page.
  open()[0]!.end();
  await settle();
  assert.equal(transactions.length - begun, 1);
  assert.deepEqual(open().map(tx => tx.ops.map(op => op.kind === "put" && (op.value.value as { n: number }).n)), [[N]]);
  await drain();
  assert.equal(transactions.length - begun, 1, "147 puts of one key began 1 transaction");
  assert.equal((records.get("timeline\u0000thread") as { n: number }).n, N);
});

test("a put with nothing in flight goes out in the task that asked for it, and its promise ends when its transaction does", async () => {
  await drain();
  const begun = transactions.length;
  let landed = false;
  void pageDb.put("timeline", "room", { n: 1 }).then(() => (landed = true));
  await settle();
  assert.equal(transactions.length - begun, 1);
  assert.equal(landed, false);
  // A put asked while that one is in flight ends with its own transaction, the next one.
  let later = false;
  void pageDb.put("timeline", "room", { n: 2 }).then(() => (later = true));
  open()[0]!.end();
  await settle();
  assert.deepEqual([landed, later], [true, false]);
  assert.deepEqual(records.get("timeline\u0000room"), { n: 1 });
  await drain();
  assert.equal(later, true);
  assert.equal(transactions.length - begun, 2);
  assert.deepEqual(records.get("timeline\u0000room"), { n: 2 });
});

test("the writes of one task go in one transaction, each key with its newest value and the time it was kept", async () => {
  await drain();
  const begun = transactions.length;
  const before = Date.now();
  void pageDb.put("timeline", "a", { n: 1 });
  void pageDb.put("replies", "b", { n: 2 });
  void pageDb.putMany("hello-bucket", [{ key: "rooms/0", value: { n: 3 } }, { key: "rooms/1", value: { n: 4 } }]);
  void pageDb.put("timeline", "a", { n: 5 });
  await settle();
  assert.equal(transactions.length - begun, 1);
  const written = open()[0]!.ops.map(op => (op.kind === "put" ? [op.value.cache, op.value.key, op.value.value, op.value.at >= before && op.value.at <= Date.now()] : op.kind));
  assert.deepEqual(written, [["timeline", "a", { n: 5 }, true], ["replies", "b", { n: 2 }, true], ["hello-bucket", "rooms/0", { n: 3 }, true], ["hello-bucket", "rooms/1", { n: 4 }, true]]);
  await drain();
  assert.equal(transactions.length - begun, 1);
});

test("a drop after a put of its key wins, and a put after a drop writes, in one task, behind an open transaction and one at a time", async () => {
  const orders = () => {
    void pageDb.put("timeline", "gone", { n: 1 });
    void pageDb.putMany("timeline", [{ key: "gone", value: { n: 2 } }]);
    void pageDb.drop("timeline", "gone");
    void pageDb.put("timeline", "back", { n: 3 });
    void pageDb.drop("timeline", "back");
    void pageDb.put("timeline", "back", { n: 4 });
  };
  const check = () => {
    assert.equal(records.has("timeline\u0000gone"), false);
    assert.deepEqual(records.get("timeline\u0000back"), { n: 4 });
  };
  await drain();
  orders();
  await drain();
  check();

  records.set("timeline\u0000gone", { n: 0 });
  void pageDb.put("timeline", "busy", { n: 0 });
  await settle();
  const begun = transactions.length;
  orders();
  await drain();
  assert.equal(transactions.length - begun, 1, "what waited went in one transaction");
  check();

  void pageDb.put("timeline", "gone", { n: 5 });
  await drain();
  void pageDb.drop("timeline", "gone");
  await drain();
  void pageDb.drop("timeline", "back");
  await drain();
  void pageDb.put("timeline", "back", { n: 4 });
  await drain();
  check();
});

test("a reload is held from a write until nothing waits, also across the writes that came meanwhile", async () => {
  const { reloadWhenSafe } = await import("../../web/src/lib/api/reload.ts");
  let reloads = 0;
  Object.assign(globalThis, {
    window: globalThis,
    document: { hidden: true, hasFocus: () => false, addEventListener: () => undefined },
    location: { reload: () => void reloads++ },
  });
  (globalThis as { addEventListener?: unknown }).addEventListener ??= () => undefined;
  await drain();
  void pageDb.put("timeline", "room", { n: 1 });
  await settle();
  // A newer build is there and the tab is hidden: the page would reload now, but for the write.
  reloadWhenSafe();
  assert.equal(reloads, 0);
  void pageDb.put("timeline", "room", { n: 2 });
  open()[0]!.end();
  await settle();
  assert.equal(reloads, 0, "the newest page has not landed yet");
  open()[0]!.end();
  await settle();
  assert.equal(reloads, 1);
  assert.deepEqual(records.get("timeline\u0000room"), { n: 2 });
});
