/**
 * The hello's two big lists, jobs and conversations, as the strings a socket open sends (`App.connect`, `helloMessages`).
 *
 * Every socket open builds a hello on the server's loop, and every page opens its socket again at each release. Until 11-29 a hello built
 * anew whenever one item of either list had changed since the hello before, which on live is each time: it made every item's `Timed` form,
 * its JSON, and for a page that named what it holds its JSON again inside each bucket's digest. On 11-28 that held the loop 132 and 278 ms
 * at 23:40:03Z and 23:38:19Z (4,896 jobs, 5,354 conversations, 4.4 MB of JSON; the request lines' `late`), and 34 to 58 ms of a hello's
 * 125 ms on a copy of the live data went to the digests alone (~/work/p155-sweep/rig-split.md).
 *
 * Here a hello keeps each item's JSON and bucket by id. The next one reuses them for every item whose fields and whose "at its thread's
 * time" are the same, builds only the others, and digests again only the buckets whose JSON changed, from the kept strings.
 *
 * Until 12-01 an item was reused only while it was the same object under the same thread time. Each new entry of a thread builds all its
 * job and conversation rows anew and moves its time. On a copy of the live data a hello after 5 to 20 threads moved built 1,600 to 2,700
 * of the 6,645 jobs and as many conversations (agent factory's work thread alone has 1,025 jobs), and on live 9 hellos in an hour held the
 * loop 100 to 192 ms at box load 57 to 110 on 11-30. An
 * item's untimed JSON is the one the thread list read already wrote to send its rows (threads.ts `jsonOf`), so the compare costs no new
 * JSON, and an item off its thread's time sends that JSON as it is.
 */
import {
  bucketOf, changedBuckets, digestOfJson, HELLO_BUCKETS, PARTIAL_LISTS, threadOf, threadTimes, TIME_FIELD, timed, type PartialList, type ThreadTimes,
} from "../web/src/lib/api/shared/hello-buckets.ts";
import type { AgentSummary, ConversationSummary, LiveEvent } from "../web/src/lib/api/types.ts";
import { rowDigest, type RowMarks } from "./row-marks.ts";
import { withoutLinks } from "../web/src/lib/api/shared/host-links.ts";
import { jsonOf } from "./threads.ts";

type Keyed = { readonly id: string; readonly thread?: string };

/**
 * One item as the last hello sent it: the object, its thread, whether its time was its thread's (`timed` drops it then), its JSON as the
 * thread list read wrote it, its `Timed` form's JSON and its bucket.
 */
type HeldItem = { item: Keyed; thread: string; atThread: boolean; raw: string; json: string; bucket: number; linked: boolean; plain: string };

/**
 * One list as the last hello built it. `ids`, `json` and `buckets` follow the list's order. `digests` holds each bucket's digest from the
 * last hello a page asked them of, and `dirty` the buckets whose JSON changed since, which the next such hello digests again.
 */
type HeldList = {
  items: Map<string, HeldItem>; ids: string[]; json: string[]; buckets: number[]; digests?: string[]; dirty: Set<number>;
  /** The ids whose JSON, with no time form and no link, changed or came new since the list before, and those that left it (row-marks.ts `saw`). */
  moved: string[]; left: string[];
};

/** The lists of the last hello, which the next hello reuses item by item. */
export type HelloBase = { times: ThreadTimes; lists: Record<PartialList, HeldList> };

/** A hello's lists as `helloMessages` sends them: each item's JSON, each thread's time and the buckets a partial hello carries. */
export type HelloLists = Record<PartialList, string[]> & Pick<Extract<LiveEvent, { type: "hello" }>, "partial" | "times" | "rows" | "gone">;

/**
 * The list with each item's JSON: kept from `before` for an item with the same fields, the same object or one whose JSON is the same, and
 * the same answer to whether its time is its thread's, since its `Timed` form reads only those (shared/hello-buckets.ts `timed`), and built
 * for the others. An item off its thread's time is its own `Timed` form, so its JSON is the one `jsonOf` keeps.
 */
function heldList(name: PartialList, items: readonly Keyed[], times: ThreadTimes, before: HeldList | undefined): HeldList {
  const next: HeldList = { items: new Map(), ids: [], json: [], buckets: [], digests: before?.digests, dirty: before?.dirty ?? new Set(), moved: [], left: [] };
  const field = TIME_FIELD[name];
  const fresh: { at: number; held: HeldItem }[] = [];
  let added = 0;
  items.forEach((item, at) => {
    const kept = before?.items.get(item.id);
    next.ids.push(item.id);
    const same = kept?.item === item;
    const thread = same ? kept!.thread : threadOf(item);
    const time = (item as Record<string, unknown>)[field];
    const atThread = time !== undefined && times[thread] === time;
    if (kept && kept.atThread === atThread) {
      const raw = same ? kept.raw : jsonOf(item);
      if (raw === kept.raw) {
        next.items.set(item.id, same ? kept : { ...kept, item });
        next.json.push(kept.json);
        next.buckets.push(kept.bucket);
        return;
      }
    }
    if (!kept) added++;
    const raw = jsonOf(item);
    // A row on an away box carries the box's link, which the hello's item leaves out (shared/host-links.ts `withoutLinks`).
    const linked = raw.includes('"hostState"') || raw.includes('"hostSeenAt"');
    const json = linked ? JSON.stringify(withoutLinks(item)) : raw;
    // The row's own JSON with no time form: a page puts its held rows in the hello's time forms itself (shared/hello-buckets.ts `mergeHello`).
    const plain = rowDigest(json);
    if (kept?.plain !== plain) next.moved.push(item.id);
    const held: HeldItem = { item, thread, atThread, raw, json, bucket: kept?.bucket ?? bucketOf(item.id), linked, plain };
    next.items.set(item.id, held);
    next.json.push(json);
    next.buckets.push(held.bucket);
    if (atThread) fresh.push({ at, held });
    else if (kept?.json !== json) next.dirty.add(held.bucket);
  });
  const forms = timed(name, fresh.map(({ at }) => withoutLinks(items[at]!)), times);
  fresh.forEach(({ at, held }, index) => {
    const json = JSON.stringify(forms[index]);
    if (before?.items.get(held.item.id)?.json !== json) next.dirty.add(held.bucket);
    held.json = json;
    next.json[at] = json;
  });
  // An item that moved in the list changes no digest, since a bucket's digest reads its items in id order. With no id held twice, the
  // ids of `before` are all still here when as many of this list's ids were in it.
  const gone = !before || next.items.size !== next.ids.length || next.items.size - added !== before.items.size;
  if (gone) {
    for (const [id, kept] of before?.items ?? []) {
      if (next.items.has(id)) continue;
      next.dirty.add(kept.bucket);
      next.left.push(id);
    }
  }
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
 * holds, else only the buckets whose digest differs from the page's (shared/hello-buckets.ts), with their numbers in `partial`. With
 * `marks`, the lists tell it the rows that changed or left since the hello before (row-marks.ts `saw`). With `since` as well, the page's
 * mark of the last row event it took, each such bucket carries only the rows changed after it, its digest in `rows` and the ids removed
 * after it in `gone`. `linked` is for a page that did not ask for `hosts`. `kept` holds the last hello's lists, which this one reuses
 * item by item and replaces.
 */
export function helloLists(
  held: URLSearchParams, lists: { jobs: readonly AgentSummary[]; conversations: readonly ConversationSummary[] }, kept: { base?: HelloBase } = {},
  opts: { marks?: RowMarks; since?: number; linked?: boolean } = {},
): HelloLists {
  const times = threadTimes(lists.jobs);
  const before = kept.base;
  const base: HelloBase = { times, lists: { jobs: heldList("jobs", lists.jobs, times, before?.lists.jobs), conversations: heldList("conversations", lists.conversations, times, before?.lists.conversations) } };
  kept.base = base;
  const { marks, linked } = opts;
  if (marks) {
    for (const name of PARTIAL_LISTS) {
      if (marks.carried) marks.saw(name, { rows: [...base.lists[name].items].map(([id, item]) => ({ id, digest: item.plain })) });
      else if (before) marks.saw(name, base.lists[name]);
    }
    marks.sawAll();
  }
  const since = marks && opts.since !== undefined ? { n: opts.since, marks } : undefined;
  const out: Record<PartialList, string[]> = { jobs: base.lists.jobs.json, conversations: base.lists.conversations.json };
  const partial: Partial<Record<PartialList, number[]>> = {};
  const rows: Partial<Record<PartialList, Record<number, string>>> = {};
  const gone: Partial<Record<PartialList, string[]>> = {};
  for (const name of PARTIAL_LISTS) {
    const page = held.get(name);
    const list = base.lists[name];
    const digests = page ? listDigests(list) : "";
    const changed = page ? changedBuckets(page, digests) : null;
    if (linked) {
      // A page that did not ask for `hosts` holds each row with its link, which no digest reads, so a bucket with an away row goes whole.
      const away = new Set([...list.items.values()].filter(item => item.linked).map(item => item.bucket));
      const sent = changed ? new Set([...changed, ...away]) : undefined;
      if (sent) partial[name] = [...sent];
      out[name] = list.ids.flatMap((id, at) => {
        if (sent && !sent.has(list.buckets[at]!)) return [];
        const item = list.items.get(id)!;
        return [!item.linked ? list.json[at]! : item.atThread ? JSON.stringify(timed(name, [item.item], times)[0]) : item.raw];
      });
      continue;
    }
    if (!changed) continue;
    if (!since) {
      partial[name] = [...changed];
      out[name] = list.json.filter((_, at) => changed.has(list.buckets[at]!));
      continue;
    }
    partial[name] = [];
    rows[name] = Object.fromEntries([...changed].map(bucket => [bucket, digests.slice(bucket * 8, bucket * 8 + 8)]));
    out[name] = list.json.filter((_, at) => changed.has(list.buckets[at]!) && since.marks.after(name, list.ids[at]!, since.n));
    gone[name] = since.marks.removedAfter(name, since.n).filter(id => changed.has(bucketOf(id)) && !list.items.has(id));
  }
  return {
    ...out, times, ...(Object.keys(partial).length ? { partial } : {}), ...(Object.keys(rows).length ? { rows } : {}), ...(Object.keys(gone).length ? { gone } : {}),
  };
}

/** Each row of the lists `helloLists` last built with its digest, which a stop keeps for the next server (row-marks.ts `saved`). */
export function seenRows(base: HelloBase): Record<PartialList, { id: string; digest: string }[]> {
  const rows = (name: PartialList) => [...base.lists[name].items].map(([id, item]) => ({ id, digest: item.plain }));
  return { jobs: rows("jobs"), conversations: rows("conversations") };
}

/** The whole items of `buckets` in each list, as a `buckets` answer carries them (`App.command`), from the lists `helloLists` last built. */
export function bucketItems(base: HelloBase, buckets: Partial<Record<PartialList, readonly number[]>>): Record<PartialList, string[]> {
  const pick = (name: PartialList): string[] => {
    const want = new Set(buckets[name] ?? []);
    const list = base.lists[name];
    return want.size ? list.json.filter((_, at) => want.has(list.buckets[at]!)) : [];
  };
  return { jobs: pick("jobs"), conversations: pick("conversations") };
}

/**
 * How long an idle job stays in the hello's job list after its last change (`helloJobs`). On 12-04 the live list held 10,225 jobs in
 * 6.4 MB of JSON, 99% of them idle, and 5,158 of them (3.2 MB) had not changed in 3 days; the page kept both lists in IndexedDB as 513
 * records, 10.1 MB in a fresh profile. Of the 1,257 jobs his page read (GET /api/c/<job>/items, ~/.pi/agent/chat/requests) in the 7 days to
 * 12-04, the oldest was 2.14 days past its `updatedAt` when read, and 99% under 0.05 days.
 */
export const JOB_HELLO_WINDOW_MS = 72 * 3_600_000;

/**
 * The jobs a hello lists: every run not idle, and each idle job changed in the last `windowMs`. A page reads an older job on demand
 * (`GET /api/jobs?id=`, `?name=`, `GET /api/agents/:id/job-names`), and an agent's card counts its jobs from the agent's `jobCount`. A job
 * that changes comes back as a `job` event, since its `updatedAt` moves; one that ages out leaves at the next hello (row-marks.ts `saw`).
 */
export function helloJobs(jobs: readonly AgentSummary[], windowMs: number, now = Date.now()): AgentSummary[] {
  return jobs.filter(job => job.status !== "idle" || now - job.updatedAt < windowMs);
}

/**
 * The conversations a hello lists: every DM, channel, Solo room and root chat, and of the job rows (work threads, job threads and their
 * jobs) the ones `helloJobs` would keep, by the same window, plus any he starred or that reads unread. On 12-05 the live list held 13,786
 * rows in 4.9 MB of JSON, 13,676 of them job rows, and 7,420 of those had not changed in 72 h. A page reads an older one by id
 * (`GET /api/conversations?id=`); one that changes comes back as a `conversation` event, and one that ages out leaves at the next hello.
 */
export function helloConversations(conversations: readonly ConversationSummary[], windowMs: number, now = Date.now()): ConversationSummary[] {
  return conversations.filter(c => c.kind !== "job" || c.status !== "idle" || now - c.lastActivityAt < windowMs || c.unread > 0 || c.hasNew || c.starred);
}

/** A run status at rest, whose row the first screen does not need (`firstCut`). */
const atRest = (status: unknown): boolean => status === "idle" || status === "failed";

/**
 * How far back the first cut keeps the at-rest jobs of the agent whose DM opens, whose names a post's `job:` links show as pills. On 12-01
 * all 1,198 of agent factory's jobs had run in the last three days, and 228 in the last day.
 */
const OPEN_AGENT_JOBS_MS = 86_400_000;

/**
 * The first cut of a whole hello for a page that holds no lists yet (`/api/live?first=1`): every room, DM and solo conversation, the rows
 * of every run not at rest, every row of the threads the page opens (`open`, conversation ids) and, when one is a DM, its agent's jobs of
 * the last day. The page asks for the rest with a `lists` command once his own calls are done. On 12-01 a fresh page's whole hello
 * was 5.8 MB of JSON and 625 KB on the wire (5,524 jobs, 7,837 conversations): at 2.5 Mbit/s it held the link 2 s, and his first calls
 * waited about 330 ms behind it (~/work/p497-own-calls). Without the lists a hello was 17 KB on the wire, and with this cut about 40 KB.
 */
export function firstCut(lists: HelloLists, base: HelloBase, open: readonly string[], now = Date.now()): HelloLists {
  const threads = new Set(open.map(id => id.split(":")[0]!));
  const agents = new Set(open.filter(id => id.startsWith("dm_")).map(id => `ag_${id.slice(3)}`));
  const keep = (name: PartialList): string[] => {
    const list = base.lists[name];
    return list.json.filter((_, at) => {
      const held = list.items.get(list.ids[at]!);
      if (!held) return true;
      const row = held.item as Keyed & { status?: unknown; kind?: unknown; agent?: { id?: string }; updatedAt?: number };
      if (threads.has(held.thread) || !atRest(row.status)) return true;
      if (name === "conversations" && row.kind !== "job") return true;
      // A job's own time: its thread's is the agent's work thread's, which moves with every job of that agent.
      return !!row.agent?.id && agents.has(row.agent.id) && now - (row.updatedAt ?? 0) < OPEN_AGENT_JOBS_MS;
    });
  };
  return { jobs: keep("jobs"), conversations: keep("conversations"), times: lists.times };
}
