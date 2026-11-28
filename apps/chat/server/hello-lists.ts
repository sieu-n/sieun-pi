/**
 * The hello's two big lists, jobs and conversations, as the strings a socket open sends (`App.connect`, `helloMessages`).
 *
 * Every socket open builds a hello on the server's loop, and every page opens its socket again at each release. Until 11-29 a hello built
 * anew whenever one item of either list had changed since the hello before, which on live is each time: it made every item's `Timed` form,
 * its JSON, and for a page that named what it holds its JSON again inside each bucket's digest. On 11-28 that held the loop 132 and 278 ms
 * at 23:40:03Z and 23:38:19Z (4,896 jobs, 5,354 conversations, 4.4 MB of JSON; the request lines' `late`), and 34 to 58 ms of a hello's
 * 125 ms on a copy of the live data went to the digests alone (~/work/p155-sweep/rig-split.md).
 *
 * Here a hello keeps each item's JSON and bucket by id. The next one reuses them for every item that is the same object under the same
 * thread time, builds only the others, and digests again only the buckets whose JSON changed, from the kept strings.
 */
import {
  bucketOf, changedBuckets, digestOfJson, HELLO_BUCKETS, PARTIAL_LISTS, threadOf, threadTimes, timed, type PartialList, type ThreadTimes,
} from "../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary, LiveEvent } from "../web/src/lib/api/types.ts";

type Keyed = { readonly id: string; readonly thread?: string };

/** One item as the last hello sent it: the object, its thread and that thread's time then, its `Timed` form's JSON and its bucket. */
type HeldItem = { item: Keyed; thread: string; time: number | undefined; json: string; bucket: number };

/**
 * One list as the last hello built it. `ids`, `json` and `buckets` follow the list's order. `digests` holds each bucket's digest from the
 * last hello a page asked them of, and `dirty` the buckets whose JSON changed since, which the next such hello digests again.
 */
type HeldList = { items: Map<string, HeldItem>; ids: string[]; json: string[]; buckets: number[]; digests?: string[]; dirty: Set<number> };

/** The lists of the last hello, which the next hello reuses item by item. */
export type HelloBase = { times: ThreadTimes; lists: Record<PartialList, HeldList> };

/** A hello's lists as `helloMessages` sends them: each item's JSON, each thread's time and the buckets a partial hello carries. */
export type HelloLists = Record<PartialList, string[]> & Pick<Extract<LiveEvent, { type: "hello" }>, "partial" | "times">;

/**
 * The list with each item's JSON: kept from `before` for an item that is the same object under the same thread time, since its `Timed` form
 * reads only those two (shared/hello-buckets.ts `timed`), and built for the others. A summary list hands out the same object until the
 * summary changes (threads.ts), and the few a list builds anew at each read are built here again.
 */
function heldList(name: PartialList, items: readonly Keyed[], times: ThreadTimes, before: HeldList | undefined): HeldList {
  const next: HeldList = { items: new Map(), ids: [], json: [], buckets: [], digests: before?.digests, dirty: before?.dirty ?? new Set() };
  const fresh: number[] = [];
  items.forEach((item, at) => {
    const kept = before?.items.get(item.id);
    next.ids.push(item.id);
    if (kept && kept.item === item && kept.time === times[kept.thread]) {
      next.items.set(item.id, kept);
      next.json.push(kept.json);
      next.buckets.push(kept.bucket);
      return;
    }
    fresh.push(at);
    next.json.push("");
    next.buckets.push(kept?.bucket ?? bucketOf(item.id));
  });
  const forms = timed(name, fresh.map(at => items[at]!), times);
  fresh.forEach((at, index) => {
    const item = items[at]!;
    const json = JSON.stringify(forms[index]);
    const bucket = next.buckets[at]!;
    if (before?.items.get(item.id)?.json !== json) next.dirty.add(bucket);
    const thread = threadOf(item);
    next.items.set(item.id, { item, thread, time: times[thread], json, bucket });
    next.json[at] = json;
  });
  // An item that moved in the list changes no digest, since a bucket's digest reads its items in id order.
  for (const [id, kept] of before?.items ?? []) if (!next.items.has(id)) next.dirty.add(kept.bucket);
  for (const list of before ? [before, next] : [next]) for (const bucket of duplicateBuckets(list)) next.dirty.add(bucket);
  return next;
}

/** The buckets of the ids a list holds more than once. `items` keeps one item an id, so it cannot tell which copy changed or left. */
function duplicateBuckets(list: HeldList): number[] {
  if (list.items.size === list.ids.length) return [];
  const seen = new Set<string>();
  return list.ids.flatMap((id, at) => (seen.has(id) ? [list.buckets[at]!] : (seen.add(id), [])));
}

/** Each bucket's digest as 8 hex digits, all in one string, equal to `digests` of the list's timed items (shared/hello-buckets.ts). */
function listDigests(list: HeldList): string {
  const all = !list.digests;
  if (all || list.dirty.size) {
    const members = new Map<number, number[]>();
    list.buckets.forEach((bucket, at) => {
      if (!all && !list.dirty.has(bucket)) return;
      const held = members.get(bucket);
      if (held) held.push(at);
      else members.set(bucket, [at]);
    });
    const out = list.digests ?? new Array<string>(HELLO_BUCKETS);
    const byId = (a: number, b: number): number => (list.ids[a]! < list.ids[b]! ? -1 : list.ids[a]! > list.ids[b]! ? 1 : a - b);
    for (const bucket of all ? out.keys() : list.dirty) out[bucket] = digestOfJson((members.get(bucket) ?? []).sort(byId).map(at => list.json[at]!));
    list.digests = out;
    list.dirty.clear();
  }
  return list.digests!.join("");
}

/**
 * The hello's jobs and conversations in their `Timed` form with each thread's time in `times`: whole for a page that named nothing it
 * holds, else only the buckets whose digest differs from the page's (shared/hello-buckets.ts), with their numbers in `partial`.
 * `kept` holds the last hello's lists, which this one reuses item by item and replaces.
 */
export function helloLists(held: URLSearchParams, lists: { jobs: readonly AgentSummary[]; conversations: readonly ConversationSummary[] }, kept: { base?: HelloBase } = {}): HelloLists {
  const times = threadTimes(lists.jobs);
  const base: HelloBase = { times, lists: { jobs: heldList("jobs", lists.jobs, times, kept.base?.lists.jobs), conversations: heldList("conversations", lists.conversations, times, kept.base?.lists.conversations) } };
  kept.base = base;
  const out: Record<PartialList, string[]> = { jobs: base.lists.jobs.json, conversations: base.lists.conversations.json };
  const partial: Partial<Record<PartialList, number[]>> = {};
  for (const name of PARTIAL_LISTS) {
    const page = held.get(name);
    const list = base.lists[name];
    const changed = page ? changedBuckets(page, listDigests(list)) : null;
    if (!changed) continue;
    partial[name] = [...changed];
    out[name] = list.json.filter((_, at) => changed.has(list.buckets[at]!));
  }
  return { ...out, times, ...(Object.keys(partial).length ? { partial } : {}) };
}
