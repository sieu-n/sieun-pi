/**
 * What a page cache writes to IndexedDB for a kept page, and what a page load makes of it (web/src/lib/api/page-store.ts). Until 11-30
 * each change of a kept page wrote the whole page again: in 10 minutes left on #sw-factory-build the page wrote 1.90 MB a minute, 288 KB
 * of it pages with the same content as before and the rest whole pages of 14 to 40 items for one changed item, and WebKit's storage on
 * disk grew by what was written (~/work/p466-mac-memory/p466-fix-kept-answers/report.md).
 * If a test here fails, a save writes more than what changed again, or a reload shows another page than the view did.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/channel/page-store.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeptPage } from "../../web/src/lib/api/page-db.ts";
import { foldPatches, keyOfPatch, pageWrite, PageStore, patchCache } from "../../web/src/lib/api/page-store.ts";

type Item = { id: string; text: string };
type Page = { items: Item[]; older?: string; header: { name: string; members: string[] } };

const NAME = "timeline";
const PATCHES = patchCache(NAME);

/** IndexedDB as page-db.ts shows it to a store: records by cache and key, each stamped when it was put, and a count of what was written. */
function fakeDb() {
  const records = new Map<string, KeptPage>();
  const log: { op: "put" | "drop"; cache: string; key: string; bytes: number }[] = [];
  let now = 1_000;
  return {
    log,
    put(cache: string, key: string, value: unknown) {
      const copy = structuredClone(value);
      records.set(`${cache}\u0001${key}`, { cache, key, at: (now += 1), value: copy });
      log.push({ op: "put", cache, key, bytes: JSON.stringify(copy).length });
    },
    drop(cache: string, key: string) {
      records.delete(`${cache}\u0001${key}`);
      log.push({ op: "drop", cache, key, bytes: 0 });
    },
    /** What a page load reads (page-db.ts `all`): every record, the oldest first, as new objects. */
    all: (): KeptPage[] => [...records.values()].map(record => structuredClone(record)).sort((a, b) => a.at - b.at),
    keys: (cache: string): string[] => [...records.values()].filter(record => record.cache === cache).map(record => record.key).sort(),
    /** Since `from` log entries: how many puts, and their bytes. */
    since(from: number) {
      const puts = log.slice(from).filter(entry => entry.op === "put");
      return { puts: puts.length, bytes: puts.reduce((sum, entry) => sum + entry.bytes, 0), caches: [...new Set(puts.map(entry => entry.cache))] };
    },
  };
}

let gens = 0;
const store = (db: ReturnType<typeof fakeDb>) => new PageStore<Page>(NAME, db, () => `g${(gens += 1)}`);
const item = (id: string, text = `the text of ${id}, `.repeat(40)): Item => ({ id, text });
const page = (ids: string[], more: Partial<Page> = {}): Page => ({ items: ids.map(id => item(id)), older: "cursor-1", header: { name: "a room", members: ["owner", "ag_one"] }, ...more });
const IDS = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"];
/** The page a load after the writes so far shows for `key`. */
const reloaded = (db: ReturnType<typeof fakeDb>, key = "room") => store(db).restore(db.all()).find(kept => kept.key === key)?.value;

/** Each kind of change to a kept page, the page after it, and whether a patch can say it. */
const CHANGES: { name: string; patch: boolean; change: (first: Page) => Page }[] = [
  { name: "an item added at the end", patch: true, change: first => ({ ...first, items: [...first.items, item("p11")] }) },
  { name: "an item changed", patch: true, change: first => ({ ...first, items: first.items.map(one => (one.id === "p10" ? { ...one, text: "the turn went on" } : one)) }) },
  { name: "an item changed and two added", patch: true, change: first => ({ ...first, items: [...first.items.map(one => (one.id === "p4" ? { ...one, text: "edited" } : one)), item("p11"), item("p12")] }) },
  { name: "an item removed", patch: false, change: first => ({ ...first, items: first.items.filter(one => one.id !== "p3") }) },
  { name: "the order changed", patch: false, change: first => ({ ...first, items: [first.items[1]!, first.items[0]!, ...first.items.slice(2)] }) },
  { name: "an item added in the middle", patch: false, change: first => ({ ...first, items: [...first.items.slice(0, 5), item("p5a"), ...first.items.slice(5)] }) },
  { name: "the cursor of older items changed", patch: true, change: first => ({ ...first, older: "cursor-2" }) },
  { name: "the cursor of older items gone", patch: true, change: ({ older: _older, ...first }) => first },
  { name: "the header changed", patch: true, change: first => ({ ...first, header: { ...first.header, members: [...first.header.members, "ag_two"] } }) },
  { name: "the header changed and an item came", patch: true, change: first => ({ ...first, header: { ...first.header, name: "renamed" }, items: [...first.items, item("p11")] }) },
];

for (const { name, patch, change } of CHANGES) {
  test(`a reload after ${name} shows the page the view showed, written as ${patch ? "patches" : "the whole page"}`, () => {
    const db = fakeDb();
    const pages = store(db);
    const first = page(IDS);
    pages.save("room", first);
    assert.deepEqual(reloaded(db), first);
    const from = db.log.length;
    const next = change(first);
    pages.save("room", next);
    assert.deepEqual(db.since(from).caches, [patch ? PATCHES : NAME]);
    assert.deepEqual(reloaded(db), next);
    // The store a load made goes on from what IndexedDB holds: the same page writes nothing, and one more change comes back too.
    const after = store(db);
    const [kept] = after.restore(db.all());
    const mark = db.log.length;
    after.save("room", kept!.value);
    assert.equal(db.since(mark).puts, 0);
    const last = { ...kept!.value, items: [...kept!.value.items, item("p99")] };
    after.save("room", last);
    assert.deepEqual(reloaded(db), last);
  });
}

test("a page with the same content writes nothing, also as new objects, as a read ahead of an unchanged room brings it", () => {
  const db = fakeDb();
  const pages = store(db);
  const first = page(IDS);
  pages.save("room", first);
  const from = db.log.length;
  pages.save("room", first);
  pages.save("room", { ...first, items: [...first.items] });
  pages.save("room", structuredClone(first));
  assert.deepEqual(db.log.slice(from), []);
});

test("an item that changes 300 times writes its own bytes each time, and the page whole never", () => {
  const db = fakeDb();
  const pages = store(db);
  let shown = page(IDS);
  pages.save("room", shown);
  const whole = db.log[0]!.bytes;
  const from = db.log.length;
  let changedBytes = 0;
  for (let turn = 0; turn < 300; turn++) {
    const last = { id: "p10", text: `word ${turn} `.repeat(120) };
    changedBytes += JSON.stringify(last).length;
    shown = { ...shown, items: [...shown.items.slice(0, -1), last] };
    pages.save("room", shown);
  }
  const wrote = db.since(from);
  assert.equal(wrote.puts, 300);
  assert.deepEqual(wrote.caches, [PATCHES]);
  assert.ok(wrote.bytes < changedBytes * 1.2, `300 changes of one item wrote ${wrote.bytes} bytes for ${changedBytes} bytes of changed items; whole pages would be ${whole * 300}`);
  assert.deepEqual(db.keys(PATCHES), ["room\u0000p10"]);
  assert.deepEqual(reloaded(db), shown);
});

/** A running turn as a timeline holds it: one item whose steps, text and counters grow with each step. */
type Turn = { id: string; kind: "turn"; live: boolean; text: string; steps: { kind: string; text: string; status?: string }[]; usage: { output: number } };
type TurnPage = { items: (Item | Turn)[]; header: { name: string } };
const turnStore = (db: ReturnType<typeof fakeDb>) => new PageStore<TurnPage>(NAME, db, () => `g${(gens += 1)}`);
const turnReloaded = (db: ReturnType<typeof fakeDb>) => turnStore(db).restore(db.all()).find(kept => kept.key === "job")?.value;
/** The turn after one more step: a thought, a tool call that runs, and the call before it now done. */
const stepped = (turn: Turn, step: number): Turn => ({
  ...turn, text: `${turn.text}${turn.text ? "\n\n" : ""}Sent line ${step}.`, usage: { output: turn.usage.output + 60 },
  steps: [
    ...turn.steps.map((one, at) => (at === turn.steps.length - 1 && one.status === "running" ? { ...one, status: "done" } : one)),
    { kind: "thinking", text: `Step ${step}: the relay log names the box that dropped the link, so the next read is the durable inbox of that box. `.repeat(2) },
    { kind: "tool", text: `rg -n "relay ${step}" packages/pi-host/src/durable --glob "*.ts"`, status: "running" },
  ],
});
const patchPuts = (db: ReturnType<typeof fakeDb>, from: number) => db.log.slice(from).filter(entry => entry.op === "put" && entry.cache === PATCHES);

test("a turn that grows by 200 steps writes each step once and the turn whole a few times, under 4 times its bytes, and every reload shows it whole", () => {
  const db = fakeDb();
  const pages = turnStore(db);
  let turn: Turn = { id: "t2", kind: "turn", live: true, text: "", steps: [], usage: { output: 0 } };
  let shown: TurnPage = { items: [item("e1"), item("e2"), turn], header: { name: "a job" } };
  pages.save("job", shown);
  const from = db.log.length;
  let wholeEachStep = 0;
  let most = 0;
  for (let step = 1; step <= 200; step++) {
    turn = stepped(turn, step);
    shown = { ...shown, items: [...shown.items.slice(0, -1), turn] };
    pages.save("job", shown);
    wholeEachStep += JSON.stringify(turn).length;
    most = Math.max(most, db.keys(PATCHES).length);
    if (step % 20 === 0 || step < 5) assert.deepEqual(turnReloaded(db), shown, `a reload after step ${step}`);
  }
  turn = { ...turn, live: false, steps: turn.steps.map(one => (one.status === "running" ? { ...one, status: "done" } : one)) };
  shown = { ...shown, items: [...shown.items.slice(0, -1), turn] };
  pages.save("job", shown);
  assert.deepEqual(turnReloaded(db), shown, "a reload after the turn's end");
  const wrote = db.since(from);
  const size = JSON.stringify(turn).length;
  const wholes = patchPuts(db, from).filter(entry => entry.key === "job\u0000t2").length;
  const summary = `a turn that grew to ${size} bytes in 200 steps wrote ${wrote.bytes} bytes in ${wrote.puts} puts, ${wholes} of them the turn whole, with at most ${most} records at once; the turn whole at each step would be ${wholeEachStep}`;
  console.log(`page store: ${summary}`);
  assert.deepEqual(wrote.caches, [PATCHES], "the page is never written whole for a turn that grows");
  assert.ok(wrote.bytes < size * 4, summary);
  assert.ok(wholes <= 12, summary);
  // A load reads every record, so the changes kept are those since the turn was last written whole: at most half its steps here.
  assert.ok(most <= 102, summary);
  // The store a load made goes on with changes, and dropping the page drops every record of it.
  const after = turnStore(db);
  const [kept] = after.restore(db.all());
  const mark = db.log.length;
  after.save("job", kept!.value);
  assert.equal(db.since(mark).puts, 0);
  const more = { ...kept!.value, items: [...kept!.value.items.slice(0, -1), stepped(kept!.value.items.at(-1) as Turn, 201)] };
  after.save("job", more);
  assert.ok(db.since(mark).bytes < 1_000, `one more step after a reload wrote ${db.since(mark).bytes} bytes`);
  assert.deepEqual(turnReloaded(db), more);
  after.forget("job");
  assert.deepEqual(db.keys(PATCHES), []);
});

test("a change record that never reached the disk leaves the turn as it was before it, never with a step missing in the middle, and the next save writes the page whole", () => {
  const db = fakeDb();
  const pages = turnStore(db);
  let turn: Turn = { id: "t2", kind: "turn", live: true, text: "", steps: [], usage: { output: 0 } };
  let shown: TurnPage = { items: [item("e1"), item("e2"), turn], header: { name: "a job" } };
  pages.save("job", shown);
  const versions: Turn[] = [];
  const changes = (): string[] => db.keys(PATCHES).filter(key => key.startsWith("job\u0000t2\u0000"));
  // Steps until the turn's newest three records are changes; it is written whole in between.
  for (let step = 1; changes().length < 3; step++) {
    assert.ok(step < 100, "a turn that grows gets change records");
    turn = stepped(turn, step);
    versions.push(turn);
    shown = { ...shown, items: [...shown.items.slice(0, -1), turn] };
    pages.save("job", shown);
  }
  const bySeq = changes().sort((a, b) => Number(a.split("\u0000")[2]) - Number(b.split("\u0000")[2]));
  // The record before the last two is lost.
  db.drop(PATCHES, bySeq.at(-3)!);
  const back = turnReloaded(db)!;
  const got = back.items.at(-1) as Turn;
  assert.deepEqual(got, versions.at(-4), "the turn as it was before the lost change");
  const after = turnStore(db);
  const [kept] = after.restore(db.all());
  const mark = db.log.length;
  after.save("job", shown);
  assert.deepEqual(db.since(mark).caches, [NAME]);
  assert.deepEqual(turnReloaded(db), shown);
  assert.equal(kept!.key, "job");
});

test("a header that changes with each post writes the header and the post, and the page whole only once half its items have a patch", () => {
  const db = fakeDb();
  const pages = store(db);
  let shown = page(IDS);
  pages.save("room", shown);
  const from = db.log.length;
  let changedBytes = 0;
  for (let n = 11; n <= 14; n++) {
    const arrived = item(`p${n}`);
    const header = { ...shown.header, name: `a room, read to ${n}` };
    changedBytes += JSON.stringify(arrived).length + JSON.stringify({ older: shown.older, header }).length;
    shown = { ...shown, header, items: [...shown.items, arrived] };
    pages.save("room", shown);
    assert.deepEqual(reloaded(db), shown);
  }
  const wrote = db.since(from);
  assert.deepEqual(wrote.caches, [PATCHES]);
  assert.ok(wrote.bytes < changedBytes * 1.3, `4 posts with a changed header wrote ${wrote.bytes} bytes for ${changedBytes} changed`);
  assert.deepEqual(db.keys(PATCHES), ["room\u0000", "room\u0000p11", "room\u0000p12", "room\u0000p13", "room\u0000p14"]);
  pages.forget("room");
  assert.deepEqual(db.keys(PATCHES), []);
});

test("a page that grows writes each new item once and the page whole once half its items have a patch, and under 4 times the new items' bytes in all", () => {
  const db = fakeDb();
  const pages = store(db);
  let shown = page(IDS);
  pages.save("room", shown);
  const from = db.log.length;
  let newBytes = 0;
  for (let n = 11; n <= 110; n++) {
    const arrived = item(`p${n}`);
    newBytes += JSON.stringify(arrived).length;
    shown = { ...shown, items: [...shown.items, arrived] };
    pages.save("room", shown);
    assert.deepEqual(reloaded(db), shown);
  }
  const wrote = db.since(from);
  const wholes = db.log.slice(from).filter(entry => entry.op === "put" && entry.cache === NAME).length;
  assert.ok(wholes >= 1 && wholes <= 6, `${wholes} whole writes for 100 new items`);
  assert.ok(wrote.bytes < newBytes * 4, `100 new items of ${newBytes} bytes wrote ${wrote.bytes}`);
  // A whole write drops the patches it folded in.
  assert.ok(db.keys(PATCHES).length * 2 <= shown.items.length);
});

test("a patch for a page that is gone is dropped at a load, and so is one of an earlier whole write of its page", () => {
  const db = fakeDb();
  const pages = store(db);
  const first = page(IDS);
  pages.save("room", first);
  pages.save("room", { ...first, items: [...first.items, item("p11")] });
  pages.save("gone", first);
  pages.save("gone", { ...first, items: [...first.items, item("p11")] });
  assert.deepEqual(db.keys(PATCHES), ["gone\u0000p11", "room\u0000p11"]);
  // The page record of "gone" went without its patch, as a build that knows no patches drops it.
  db.drop(NAME, "gone");
  // "room" was written whole again by such a build, with the `gen` it read and one more item changed.
  const old = db.all().find(record => record.cache === NAME && record.key === "room")!.value as Page & { gen: string };
  const rewritten = { ...old, items: old.items.map(one => (one.id === "p2" ? { ...one, text: "newer than the patch" } : one)) };
  db.put(NAME, "room", rewritten);
  const { gen: _gen, ...shown } = rewritten;
  assert.deepEqual(reloaded(db), shown, "the patch of p11 is older than the whole page and stays out");
  assert.deepEqual(db.keys(PATCHES), []);
});

test("a page from a build before patches restores as it is and is written whole at its first change", () => {
  const db = fakeDb();
  const first = page(IDS);
  db.put(NAME, "room", first);
  const pages = store(db);
  const [kept] = pages.restore(db.all());
  assert.deepEqual(kept, { key: "room", value: first });
  const from = db.log.length;
  const next = { ...kept!.value, items: [...kept!.value.items, item("p11")] };
  pages.save("room", next);
  assert.deepEqual(db.since(from).caches, [NAME]);
  assert.deepEqual(reloaded(db), next);
});

test("dropping a page drops its patches, and a load brings the pages back the one written longest ago first", () => {
  const db = fakeDb();
  const pages = store(db);
  for (const key of ["a", "b", "c"]) pages.save(key, page(IDS));
  // "a" gets a patch after "c" was written, so it is the newest.
  pages.save("a", { ...page(IDS), items: [...page(IDS).items, item("p11")] });
  pages.save("b", { ...page(IDS), items: [...page(IDS).items, item("p11")] });
  assert.deepEqual(store(db).restore(db.all()).map(kept => kept.key), ["c", "a", "b"]);
  pages.forget("a");
  assert.deepEqual(db.keys(NAME), ["b", "c"]);
  assert.deepEqual(db.keys(PATCHES), ["b\u0000p11"]);
  // A store a load made drops them the same way.
  const after = store(db);
  after.restore(db.all());
  after.forget("b");
  assert.deepEqual(db.keys(PATCHES), []);
});

test("pageWrite and foldPatches change neither the page nor what they were given", () => {
  const first = Object.freeze(page(IDS));
  const whole = pageWrite("room", undefined, first, () => "g");
  assert.equal(whole?.kind, "whole");
  const next = { ...first, items: [...first.items, item("p11")] };
  const patches = pageWrite("room", whole!.written, next, () => "h");
  assert.equal(patches?.kind, "patches");
  assert.equal(whole!.written.order.length, 10, "the first write's state stays as it was");
  const records: KeptPage[] = [{ cache: NAME, key: "room", at: 1, value: whole!.kind === "whole" ? whole!.value : undefined }];
  const patchRecords: KeptPage[] = patches!.kind === "patches" ? patches!.patches.map((patch, at) => ({ cache: PATCHES, key: keyOfPatch(patch), at: 2 + at, value: patch })) : [];
  const folded = foldPatches<Page>(records, patchRecords);
  assert.deepEqual(folded.pages.map(kept => kept.value), [next]);
  assert.deepEqual(folded.stale, []);
  assert.equal((records[0]!.value as Page).items.length, 10);
});
