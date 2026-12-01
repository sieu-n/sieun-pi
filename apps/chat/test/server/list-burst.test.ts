/**
 * A burst of list events costs one build of the list and leaves it as taking the events one by one would (web/src/lib/api/list-burst.ts).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/list-burst.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Burst } from "../../web/src/lib/api/list-burst.ts";

type Row = { id: string; v: number };
type Op = { put: Row } | { remove: string };

/** The jobs list as the page built it at each event until 11-29: a known row in place, a new one first. */
const oneByOneFirst = (list: Row[], ops: Op[]): Row[] =>
  ops.reduce((rows, op) => ("put" in op ? (rows.some(r => r.id === op.put.id) ? rows.map(r => (r.id === op.put.id ? op.put : r)) : [op.put, ...rows]) : rows.filter(r => r.id !== op.remove)), list);
/** The conversations list: a known row in place, a new one last. */
const oneByOneLast = (list: Row[], ops: Op[]): Row[] =>
  ops.reduce((rows, op) => ("put" in op ? (rows.some(r => r.id === op.put.id) ? rows.map(r => (r.id === op.put.id ? op.put : r)) : [...rows, op.put]) : rows.filter(r => r.id !== op.remove)), list);

function burstOf(where: "first" | "last", list: Row[], ops: Op[]): Row[] {
  const burst = new Burst<Row>(where);
  const held = new Map(list.map(row => [row.id, row]));
  for (const op of ops) "put" in op ? burst.put(op.put, held) : burst.remove(op.remove);
  const out = burst.apply(list, held);
  assert.equal(burst.size, 0);
  // The rows by id took the same changes: they are the built list's rows and no others (web/src/lib/api/indexed-list.svelte.ts).
  assert.equal(held.size, out.length);
  for (const row of out) assert.equal(held.get(row.id), row);
  return out;
}

test("1,000 job events into a list of 5,000 build the list once and leave it as one build per event did", () => {
  const list = Array.from({ length: 5000 }, (_, i) => ({ id: `job${i}`, v: 0 }));
  const ops: Op[] = Array.from({ length: 1000 }, (_, i) => ({ put: { id: `job${(i * 7) % 5200}`, v: i + 1 } }));
  let builds = 0;
  const counted = new Proxy(list, { get: (target, key) => (key === Symbol.iterator ? (builds++, target[Symbol.iterator].bind(target)) : Reflect.get(target, key)) });
  const burst = new Burst<Row>("first");
  const held = new Map(list.map(row => [row.id, row]));
  for (const op of ops) if ("put" in op) burst.put(op.put, held);
  const out = burst.apply(counted);
  assert.equal(builds, 1, "one pass over the list");
  assert.deepEqual(out, oneByOneFirst(list, ops));
});

test("rows that change, leave, come back and come new end where one event at a time leaves them", () => {
  const list = [{ id: "a", v: 0 }, { id: "b", v: 0 }, { id: "c", v: 0 }];
  const ops: Op[] = [
    { put: { id: "b", v: 1 } }, { put: { id: "x", v: 1 } }, { put: { id: "y", v: 1 } }, { put: { id: "x", v: 2 } }, { remove: "a" }, { put: { id: "a", v: 3 } },
    { remove: "y" }, { put: { id: "y", v: 4 } }, { remove: "c" }, { put: { id: "b", v: 5 } }, { remove: "nobody" },
  ];
  assert.deepEqual(burstOf("first", list, ops), oneByOneFirst(list, ops));
  assert.deepEqual(burstOf("last", list, ops), oneByOneLast(list, ops));
});

test("any 200 puts and removes over a few ids end as one event at a time ends, 300 times", () => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 300; round++) {
    const list = Array.from({ length: random(6) }, (_, i) => ({ id: `r${i}`, v: 0 }));
    const ops: Op[] = Array.from({ length: 200 }, (_, i) => (random(3) ? { put: { id: `r${random(9)}`, v: i + 1 } } : { remove: `r${random(9)}` }));
    assert.deepEqual(burstOf("first", list, ops), oneByOneFirst(list, ops), `round ${round}, new rows first`);
    assert.deepEqual(burstOf("last", list, ops), oneByOneLast(list, ops), `round ${round}, new rows last`);
  }
});

test("a build of a list of 5,000 rows grows no array by push: the rows go into one array made at its length", () => {
  const list = Array.from({ length: 5000 }, (_, i) => ({ id: `job${i}`, v: 0 }));
  const held = new Map(list.map(row => [row.id, row]));
  const burst = new Burst<Row>("first");
  for (let i = 0; i < 40; i++) burst.put({ id: `job${i * 100}`, v: 1 }, held);
  burst.put({ id: "new", v: 1 }, held);
  burst.remove("job7");
  // An array pushed past 1,000 entries got a block from the engine at each step of its growth, which is what this build must not cost.
  const push = Array.prototype.push;
  let grown = 0;
  Array.prototype.push = function (this: unknown[], ...rows: unknown[]) {
    const before = this.length;
    const length = push.apply(this, rows);
    if (before < 1000 && length >= 1000) grown++;
    return length;
  };
  let out: Row[];
  try {
    out = burst.apply(list, held);
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(grown, 0, "arrays grown by push past 1,000 entries in one build");
  assert.equal(out.length, 5000);
  assert.deepEqual(out.slice(0, 3).map(row => row.id), ["new", "job0", "job1"]);
  assert.equal(out.includes(undefined as unknown as Row), false, "the list has no hole");
});
