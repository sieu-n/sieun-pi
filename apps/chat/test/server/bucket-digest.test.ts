/**
 * A bucket's digest (shared/hello-buckets.ts `bucketDigest`, `digestOfJson`) is FNV-1a over the 4 bytes of each item's row hash in id order,
 * each row hash FNV-1a over the item's JSON, and the page keeps each row's hash by the row, so a digest of rows that did not change
 * stringifies none of them again. Until 12-02 each digest stringified every item and joined the bucket's text: a page of live :5184 that
 * nobody touched stringified about 12,400 of its 17,000 rows at each 30 s keep of its lists (stores.svelte.ts `keepHeld`), 5.50 M
 * characters a keep and 10.7 M a minute, and joined 14.5 MB a minute in WebKit (~/work/p466-mac-memory/webkit/ahead/alloc, run
 * p466wk-allochook; ~/work/p466-mac-memory/p466-bucket-digest/bench.mts on a live hello of 17,838 rows).
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/bucket-digest.test.ts
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { helloLists } from "../../server/hello-lists.ts";
import { bucketsDiffering, HELLO_BUCKET_CACHE, heldNow, HeldList, keptLists } from "../../web/src/lib/api/hello-keep.ts";
import {
  bucketDigest, byBucket, digestOfJson, digests, HELLO_BUCKETS, mergeBuckets, PARTIAL_LISTS, threadTimes, timed, untimed,
} from "../../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary } from "../../web/src/lib/api/types.ts";
import { AwayJobs } from "../../web/src/lib/api/away-threads.ts";
import { Burst } from "../../web/src/lib/api/list-burst.ts";
import { RowGroups } from "../../web/src/lib/api/row-groups.ts";
import { linksOnto, withoutLinks } from "../../web/src/lib/api/shared/host-links.ts";
import { timeOnto, withTime } from "../../web/src/lib/api/shared/row-times.ts";

type Row = { id: string; [key: string]: unknown };

function fnv(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}
const byId = (a: Row, b: Row): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const hex = (hash: number): string => (hash >>> 0).toString(16).padStart(8, "0");
/** The digest as it was until 12-02: FNV-1a over the items' JSON joined by "\n" in id order, as a page loaded before then names it. */
const oldDigest = (items: readonly Row[]): string => hex(fnv([...items].sort(byId).map(item => JSON.stringify(item)).join("\n")));
/** The digest as this file states it, written out apart from hello-buckets.ts. */
function reference(items: readonly Row[]): string {
  let hash = 0x811c9dc5;
  for (const item of [...items].sort(byId)) {
    const row = fnv(JSON.stringify(item));
    for (const byte of [row & 0xff, (row >>> 8) & 0xff, (row >>> 16) & 0xff, row >>> 24]) hash = Math.imul(hash ^ byte, 0x01000193);
  }
  return hex(hash);
}

/** A seeded generator, so a failing round prints a seed that runs it again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0;
    return state / 2 ** 32;
  };
}

const TEXTS = ["", "plain", "한국어 미리보기", "émoji 🙂 and \u2028 line", "quote \" and \\ back", "\n\n", "日本語", "x".repeat(900)];

function row(next: () => number, n: number): Row {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  return {
    id: `${Math.floor(next() * 1e6).toString(36)}-${n}:${n % 7}`, kind: "job", name: pick(TEXTS), status: pick(["idle", "working", "done"]),
    preview: pick(TEXTS), updatedAt: 1_795_000_000_000 + n, ...(next() < 0.3 ? { "@t": 1 } : {}), rooms: next() < 0.5 ? [] : [pick(TEXTS)],
  };
}

/** Counts JSON.stringify calls and characters while `run` runs. */
function counted<T>(run: () => T): { out: T; calls: number; chars: number } {
  const stringify = JSON.stringify;
  let calls = 0;
  let chars = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const out = stringify(...args);
    calls++;
    chars += out.length;
    return out;
  }) as typeof JSON.stringify;
  try {
    return { out: run(), calls, chars };
  } finally {
    JSON.stringify = stringify;
  }
}

test("the page's digest of rows equals the server's of their JSON, over 500 rounds of changed, added and removed rows", () => {
  const next = random(466);
  let rows = Array.from({ length: 300 }, (_, n) => row(next, n));
  let made = 300;
  let before = byBucket(rows).map(bucket => bucket.map(item => JSON.stringify(item)).sort().join("\u0000"));
  let digestsBefore = byBucket(rows).map(bucketDigest);
  for (let round = 0; round < 500; round++) {
    rows = rows.flatMap(item => {
      const roll = next();
      if (roll < 0.03) return [];
      if (roll < 0.1) return [{ ...item, preview: TEXTS[Math.floor(next() * TEXTS.length)]!, updatedAt: (item.updatedAt as number) + 1 }];
      return [item];
    });
    for (let n = Math.floor(next() * 12); n > 0; n--) rows.push(row(next, made++));
    const buckets = byBucket(rows);
    const now = buckets.map(bucket => bucket.map(item => JSON.stringify(item)).sort().join("\u0000"));
    for (let bucket = 0; bucket < HELLO_BUCKETS; bucket++) {
      const items = buckets[bucket]!;
      const digest = bucketDigest(items);
      assert.equal(digest, reference(items), `round ${round}, bucket ${bucket}`);
      assert.equal(digest, digestOfJson([...items].sort(byId).map(item => JSON.stringify(item))), `round ${round}, bucket ${bucket}, server form`);
      if (now[bucket] !== before[bucket]) assert.notEqual(digest, digestsBefore[bucket], `round ${round}, bucket ${bucket} changed and kept its digest`);
      else assert.equal(digest, digestsBefore[bucket], `round ${round}, bucket ${bucket}`);
    }
    before = now;
    digestsBefore = buckets.map(bucketDigest);
  }
});

test("one changed, added or removed row, and the same change in two rows, each change the bucket's digest", () => {
  const items: Row[] = Array.from({ length: 6 }, (_, n) => ({ id: `t:${n}`, status: "idle", preview: "" }));
  const digest = bucketDigest(items);
  assert.notEqual(bucketDigest(items.map((item, at) => (at === 2 ? { ...item, status: "working" } : item))), digest);
  assert.notEqual(bucketDigest([...items, { id: "t:9", status: "idle", preview: "" }]), digest);
  assert.notEqual(bucketDigest(items.slice(1)), digest);
  assert.notEqual(bucketDigest(items.map((item, at) => (at === 1 || at === 4 ? { ...item, status: "working" } : item))), digest);
  // Two rows that trade their other fields hold the same set of hashes in another id order.
  const pair = (a: number, b: number): Row[] => [{ id: "a", s: a }, { id: "b", s: b }];
  assert.notEqual(bucketDigest(pair(1, 2)), bucketDigest(pair(2, 1)));
  assert.equal(bucketDigest([]), "811c9dc5");
  assert.equal(digestOfJson([]), "811c9dc5");
  const order = items.map(item => item.id).reverse();
  const reversed = [...items].reverse();
  bucketDigest(reversed);
  assert.deepEqual(reversed.map(item => item.id), order, "the caller's array keeps its order");
});

/** 7,614 jobs of about 570 characters and 10,224 conversations of about 330, in 206 threads, as a live hello held on 12-02. */
function liveSized() {
  const threads = Array.from({ length: 206 }, (_, t) => `${String(t).padStart(8, "0")}-4ee6-4a84-8833-3b664e03e193`);
  const jobs = Array.from({ length: 7614 }, (_, n) => {
    const thread = threads[n % threads.length]!;
    return {
      id: `${thread}:${n + 2}`, kind: "job", name: `job ${n} of its thread`, avatar: { initials: "HW", hue: n % 360 },
      model: { provider: "anthropic", id: "claude-opus-5-5", label: "Opus 5.5" }, thinkingLevel: "high", status: "idle",
      parent: { id: "ag_search-product-misc", name: "Search product, misc." }, thread, conversation: n + 2, archived: false, createdAt: 1_796_000_000_000 + n,
      updatedAt: 1_796_000_000_000 + n, preview: "Vent's mock mode is fully back, and local Vent answers in mock mode by default again. ".repeat(2), rooms: [],
      host: "us-metal02", agent: { id: "ag_search-product-misc", name: "Search product, misc." },
    } as unknown as AgentSummary;
  });
  const conversations = Array.from({ length: 10_224 }, (_, n) => ({
    id: `${threads[n % threads.length]!}:${n + 2}`, kind: "job", name: `conversation ${n}`, status: "idle", archived: false,
    lastActivityAt: 1_796_000_000_000 + n, preview: "Everything that was deleted was put back by new commits, and the fakes stayed. ".repeat(2), unread: 0, hasNew: false,
    working: [], agent: "ag_vent", commStatus: "idle",
  }) as unknown as ConversationSummary);
  return { jobs, conversations };
}

// Before 12-02 this keep stringified all 17,838 rows, 9.74 M characters, since the 50 moved threads have rows in every bucket.
test("a keep of 17,838 rows after 100 changed stringifies at most 0.32 M characters", () => {
  const page = liveSized();
  const first = heldNow(undefined, new Set(), page.jobs, page.conversations);
  first.jobs.held();
  first.conversations.held();
  // 50 jobs run, which moves their threads' times, and 50 conversations change: each comes as a new object, as an event's row does.
  const touched = new Set<string>();
  for (let n = 0; n < 50; n++) {
    const at = n * 151;
    page.jobs[at] = { ...page.jobs[at]!, status: "working", updatedAt: 1_797_000_000_000 + n };
    touched.add(page.jobs[at]!.id);
    const c = n * 203;
    page.conversations[c] = { ...page.conversations[c]!, preview: `a new post ${n}` };
    touched.add(page.conversations[c]!.id);
  }
  const started = performance.now();
  const keep = counted(() => {
    const held = heldNow(first, touched, page.jobs, page.conversations);
    return { jobs: bucketsDiffering(first.jobs, held.jobs, []), conversations: bucketsDiffering(first.conversations, held.conversations, []), held };
  });
  const ms = performance.now() - started;
  const rows = page.jobs.length + page.conversations.length;
  console.log(`bucket-digest: a keep of ${rows} rows after 100 changed stringified ${keep.calls} rows, ${keep.chars} characters, in ${ms.toFixed(1)} ms; ${keep.out.jobs.length} jobs and ${keep.out.conversations.length} conversations buckets differ`);
  assert.ok(keep.chars <= 320_000, `a keep after 100 changed rows stringified ${keep.chars} characters of ${keep.calls} rows`);
  // The keep's digests are the digests of the lists as they are now.
  const times = threadTimes(page.jobs);
  assert.equal(keep.out.held.jobs.held(), digests(timed("jobs", page.jobs, times)));
  assert.equal(keep.out.held.conversations.held(), digests(timed("conversations", page.conversations, times)));
  // A second digest of the same rows stringifies none of them.
  digests(page.jobs) + digests(page.conversations);
  const again = counted(() => digests(page.jobs) + digests(page.conversations));
  assert.ok(again.calls <= 5, `a second digest of ${rows} unchanged rows stringified ${again.calls} rows, ${again.chars} characters`);
});

/** Server lists of 2,000 jobs and conversations, sorted as the server keeps them. */
function serverWorld() {
  const page = liveSized();
  return { jobs: page.jobs.slice(0, 2000), conversations: page.conversations.slice(0, 2000) };
}

test("a page that names digests from before 12-02 gets every bucket once, then a hello with nothing again", () => {
  const lists = serverWorld();
  const times = threadTimes(lists.jobs);
  const forms = { jobs: timed("jobs", lists.jobs, times), conversations: timed("conversations", lists.conversations, times) };
  const named = (digest: (items: Row[]) => string) =>
    new URLSearchParams(Object.fromEntries(PARTIAL_LISTS.map(name => [name, byBucket(forms[name] as unknown as Row[]).map(digest).join("")])));
  const across = helloLists(named(oldDigest), lists);
  for (const name of PARTIAL_LISTS) {
    const filled = byBucket(forms[name] as unknown as Row[]).flatMap((items, bucket) => (items.length ? [bucket] : []));
    assert.deepEqual([...across.partial![name]!].sort((a, b) => a - b), filled, `${name}: every bucket that holds a row`);
    assert.equal(across[name].length, lists[name].length, `${name}: every row`);
  }
  // The page digests what it took as the server does, so the next hello sends nothing.
  const page = { jobs: untimed("jobs", across.jobs.map(json => JSON.parse(json)), across.times), conversations: untimed("conversations", across.conversations.map(json => JSON.parse(json)), across.times) };
  const held = heldNow(undefined, new Set(), page.jobs as AgentSummary[], page.conversations as ConversationSummary[]);
  const after = helloLists(new URLSearchParams({ jobs: held.jobs.held(), conversations: held.conversations.held() }), lists);
  for (const name of PARTIAL_LISTS) {
    assert.deepEqual(after.partial![name], [], `${name}: no bucket differs`);
    assert.equal(after[name].length, 0, `${name}: no row`);
  }
});

test("buckets IndexedDB keeps with digests from before 12-02 are rewritten at the first hello and not at the next keep", () => {
  const lists = serverWorld();
  const times = threadTimes(lists.jobs);
  const forms = { jobs: timed("jobs", lists.jobs, times), conversations: timed("conversations", lists.conversations, times) };
  const pages = PARTIAL_LISTS.flatMap(name => byBucket(forms[name] as unknown as Row[]).map((items, bucket) => ({
    cache: HELLO_BUCKET_CACHE, key: `${name}/${bucket}`, at: 0, value: { items, digest: oldDigest(items) },
  })));
  const stored = keptLists(pages)!;
  // The hello names every bucket that holds a row (the test above), and the page's lists after it are its rows.
  for (const name of PARTIAL_LISTS) {
    const items = forms[name] as readonly Row[];
    const filled = byBucket(items).filter(bucket => bucket.length).length;
    const list = stored[name].next(items, Array.from({ length: HELLO_BUCKETS }, (_, bucket) => bucket));
    // Every bucket that holds a row has a new digest, so `bucketsDiffering` takes it with no help from the hello's own list.
    assert.equal(bucketsDiffering(stored[name], list, []).length, filled, `${name}: the first hello rewrites every bucket that holds a row`);
    const kept = new HeldList(list.items, Array.from({ length: HELLO_BUCKETS }, (_, bucket) => list.digestOf(bucket)));
    assert.deepEqual(bucketsDiffering(kept, new HeldList(items), []), [], `${name}: the next keep rewrites none`);
  }
});

/** Freezes `value` and every object under it, so a write to any field of a row throws in this module's strict mode. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const field of Object.values(value)) deepFreeze(field);
  }
  return value;
}

/**
 * A row's hash stays right only while nothing writes to the row after it was digested. Every row here is frozen, the ones the list code
 * makes too, and a round of hello, job, job_removed, conversation, times, status and hosts events goes through the page's list code as
 * stores.svelte.ts calls it (indexed-list.svelte.ts's apply is Burst.apply plus its watchers, which a node test cannot load), then a keep,
 * a merge and the digests. A write to a row would throw.
 */
test("the page's list code writes to no row: a round of events over frozen rows throws nothing and digests as whole lists do", () => {
  const page = liveSized();
  const jobs0 = deepFreeze(page.jobs.slice(0, 3000));
  const conversations0 = deepFreeze(page.conversations.slice(0, 3000));
  const groups = new RowGroups<AgentSummary>(job => job.agent?.id, "first");
  let jobs: AgentSummary[] = jobs0;
  const away = new AwayJobs<AgentSummary>(() => jobs);
  const watchers = [groups, away];
  const jobsById = new Map(jobs.map(job => [job.id, job]));
  let conversations: ConversationSummary[] = conversations0;
  const conversationsById = new Map(conversations.map(row => [row.id, row]));
  for (const watcher of watchers) watcher.reset(jobs);
  const first = heldNow(undefined, new Set(), jobs, conversations);
  first.jobs.held();
  first.conversations.held();
  const jobBurst = new Burst<AgentSummary>("first");
  const conversationBurst = new Burst<ConversationSummary>("last");
  const apply = () => {
    const changes = jobBurst.changes(jobsById);
    jobs = deepFreeze(jobBurst.apply(jobs, jobsById));
    for (const watcher of watchers) for (const [before, after] of changes) watcher.change(before, after);
    conversations = deepFreeze(conversationBurst.apply(conversations, conversationsById));
  };
  const touched = new Set<string>();
  for (let n = 0; n < 60; n++) {
    const job = jobs[n * 37]!;
    jobBurst.put(deepFreeze({ ...job, status: "working", updatedAt: 1_797_000_000_000 + n, preview: `round ${n}` }), jobsById);
    const conversation = conversations[n * 41]!;
    conversationBurst.put(deepFreeze({ ...conversation, preview: `post ${n}` }), conversationsById);
    timeOnto(jobBurst, jobsById, "updatedAt", { at: 1_798_000_000_000 + n, ids: [jobs[n * 7 + 1]!.id] });
    timeOnto(conversationBurst, conversationsById, "lastActivityAt", { at: 1_798_000_000_000 + n, ids: [conversations[n * 9 + 2]!.id] });
    const status = jobsById.get(jobs[n * 11 + 3]!.id)!;
    jobBurst.put(deepFreeze({ ...status, status: "idle" }), jobsById);
    if (n % 10 === 0) jobBurst.remove(jobs[n * 13 + 5]!.id);
    for (const id of [job.id, conversation.id, status.id]) touched.add(id);
    apply();
  }
  deepFreeze(withTime(jobs, { at: 1_799_000_000_000, ids: [jobs[0]!.id] }));
  const host = jobs[0]!.host;
  const linked = linksOnto(jobs, { [host]: { state: "away", seenAt: 1_799_000_000_000 } }, "job");
  jobs = deepFreeze(linked.list);
  for (const id of linked.ids) touched.add(id);
  for (const watcher of watchers) watcher.reset(jobs);
  assert.ok(away.get(jobs[0]!.thread), "the box went away");
  assert.ok(groups.get(jobs[0]!.agent!.id, jobs).length > 0);
  const kept = heldNow(first, touched, jobs, conversations);
  const differ = { jobs: bucketsDiffering(first.jobs, kept.jobs, []), conversations: bucketsDiffering(first.conversations, kept.conversations, []) };
  assert.ok(differ.jobs.length > 0 && differ.conversations.length > 0);
  const times = threadTimes(jobs);
  // A hello's jobs and the digests carry no box link (shared/host-links.ts `withoutLinks`), so a box that went away changes none.
  assert.equal(kept.jobs.held(), digests(timed("jobs", jobs.map(withoutLinks), times)), "the kept digests are the lists' as they are now, without the links");
  assert.equal(kept.conversations.held(), digests(timed("conversations", conversations, times)));
  // A hello swaps some buckets for its rows and the page puts each thread's time back.
  const hello = deepFreeze(timed("jobs", jobs.slice(0, 200).map(job => ({ ...job, preview: "from the hello" })), times));
  const merged = deepFreeze(mergeBuckets(kept.jobs.items, differ.jobs, hello));
  const back = deepFreeze(untimed("jobs", merged, times));
  assert.equal(back.length, merged.length);
  // Every row digested above is frozen, so nothing wrote to it after its hash was kept, and its digest equals a fresh copy's.
  const copies = (list: readonly Row[]) => list.map(row => JSON.parse(JSON.stringify(row)) as Row);
  assert.equal(digests(jobs), digests(copies(jobs as unknown as Row[])));
  assert.equal(digests(conversations), digests(copies(conversations as unknown as Row[])));
});
