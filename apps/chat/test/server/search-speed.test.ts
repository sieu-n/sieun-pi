/**
 * Search answers with exact totals (c191) and adds little to what Meilisearch itself takes for the same words. On 11-03 the owner's ⌘K popup
 * took 0.58 to 2.39 s per keystroke of "delete". On 2026-10-28 the first search on :5184 took 14.8 s: the server read every match from
 * pi-host with its snippet, built a hit for each, and read each page hit's thread through the host to name its item, which opened cold
 * thread files.
 * The thread here holds 10,000 matching entries, and every host read waits 50 ms, the way a read that opens a cold thread file waits.
 * No search is held to a number of ms: us-metal02 ran at load 230 to 720 on 12-04 and 12-05, and the bounds of 1 s and 150 ms failed 4 of
 * 5 runs with no change to search (~/work/p581-flake-speed/loop.log). Each search is timed against a control taken right after it in the
 * same run, which pays what any search pays at that moment: the same words asked of Meilisearch straight from this process, and a GET
 * /api/me to this server. At load 525 on 12-05 the fastest of five runs of a warm search took 1.8 to 4.3 times the fastest Meilisearch
 * answer alone for 39 of 42 searches, 7.0 times for the keystroke "r" with filters on, and 6.8 and 14.9 times for "zephyr relay", which no
 * timed search here asks (~/work/p581-flake-speed/explore1.log).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { SearchResult, TimelinePage } from "../../web/src/lib/api/types.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { Meili } from "../../server/meili.ts";
import type { RequestTiming } from "../../server/request-log.ts";
import { SPLIT_INDEXES } from "../../server/search-engine.ts";
import { start, until, type Running } from "./helpers.ts";

const ENTRIES = 10_000;
const HOST_READ_MS = 50;
/** How many times its control a search may take; the slow keystrokes of 11-03 took 20 to 100 times what Meilisearch took. */
const RATIO = 8;
const ROUNDS = 5;
let s: Running;
let meili: Meili;
/** The host reads of the thread "Big", which a search never needs: it reads Meilisearch's copy of each hit. */
let hostReads = 0;

before(async () => {
  s = await start();
  const host = s.host as FixtureHost;
  const thread = host.addThread({ name: "Big", createdAt: Date.now() - 3600_000 });
  for (let i = 0; i < ENTRIES; i++) {
    const timestamp = Date.now() - (ENTRIES - i) * 1000;
    if (i % 50 === 0) host.append(thread, 1, { kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: `check the zephyr relay ${i}` }], timestamp }] });
    else host.append(thread, 1, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: [{ type: "text", text: `zephyr relay line ${i}` }], isError: false, timestamp }] });
  }
  // The index is filled once, as the live Meilisearch keeps it across restarts; the first search after a start then reads a full index.
  await s.app.searchEngine.settled();
  meili = (s.app.searchEngine as unknown as { meili: Meili }).meili;
  const entries = host.entries.bind(host);
  host.entries = async (...args) => {
    if (args[0] === thread.row.id) hostReads++;
    await new Promise(resolve => setTimeout(resolve, HOST_READ_MS));
    return entries(...args);
  };
});
after(() => s.close());

async function timed<T>(read: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const started = performance.now();
  const value = await read();
  return { ms: performance.now() - started, value };
}


/** A search answered by Meilisearch, never from memory alone: a partial answer misses the thread entries and reads as a wrong count. */
function answered(path: string, body: SearchResult): SearchResult {
  assert.equal(body.partial, undefined, `${path} answered from memory, partial`);
  return body;
}

/**
 * The fastest of `ROUNDS` runs of the search at `path`, and the fastest of its control, run right after each: `words` asked of each of
 * Meilisearch's three indexes at once for `hitsPerPage` hits with no filter, plus a GET /api/me. The box's load only adds time, in stalls of 50 ms to 1.7 s that hit a run of
 * the search and miss its control (~/work/p581-flake-speed/diag3.log), and work a change adds to search shows in every run, so the fastest
 * runs are compared. With the median of five a search failed 2 of 5 runs at load 425 to 514. `check` reads each answer.
 */
async function paired(path: string, words: string, hitsPerPage: number, check: (body: SearchResult) => void): Promise<{ server: number; control: number }> {
  const server: number[] = [];
  const control: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const search = await timed(() => s.get<SearchResult>(path));
    check(answered(path, search.value));
    server.push(search.ms);
    const direct = await timed(() => Promise.all(Object.values(SPLIT_INDEXES).map(uid => meili.search(uid, { q: words, page: 1, hitsPerPage, matchingStrategy: "all" }))));
    const me = await timed(() => s.get("/api/me"));
    control.push(direct.ms + me.ms);
  }
  return { server: Math.min(...server), control: Math.min(...control) };
}

const shown = (ms: number) => ms.toFixed(0);


test("the first search after a start counts every match exactly, asks Meilisearch for one page and reads nothing from the host", async () => {
  const asks: number[] = [];
  const search = meili.search.bind(meili);
  meili.search = (async (uid: string, body: Record<string, unknown>) => {
    asks.push(Number(body.hitsPerPage));
    return search(uid, body);
  }) as Meili["search"];
  try {
    const first = answered("the first search", await s.get<SearchResult>("/api/search?q=zephyr%20relay"));
    assert.equal(first.total, ENTRIES);
    assert.equal(first.hits.length, 20);
  } finally {
    meili.search = search;
  }
  assert.equal(hostReads, 0, "the first search read threads from the host");
  assert.ok(asks.length > 0 && asks.every(hits => hits <= 20), `the first search asked Meilisearch for ${asks.join(", ")} hits`);
});

test(`every search costs at most ${RATIO} times its control, paged, filtered and sorted by date`, async () => {
  const searches: [path: string, words: string, hitsPerPage: number][] = [
    ["/api/search?q=zephyr", "zephyr", 20],
    ["/api/search?q=relay&cursor=200&limit=100", "relay", 300],
    ["/api/search?q=zephyr%20from:owner", "zephyr", 20],
    ["/api/search?q=relay&sort=recent", "relay", 20],
    ["/api/search?q=zephyr%20line", "zephyr line", 20],
  ];
  // Rows the fixture wrote since the last send wait for Meilisearch first, as before the keystrokes: on 12-05 at load 721 the first search
  // here took 239 ms against 21 ms for its control without this wait, which took 5.3 s in another run (~/work/p581-flake-speed/diag2.log).
  await s.app.searchEngine.settled();
  const slow: string[] = [];
  for (const [path, words, hitsPerPage] of searches) {
    const { server, control } = await paired(path, words, hitsPerPage, () => undefined);
    if (server > RATIO * control) slow.push(`${path} took ${shown(server)} ms against ${shown(control)} ms for its control`);
  }
  assert.deepEqual(slow, []);
  assert.equal(answered("from:owner", await s.get<SearchResult>("/api/search?q=zephyr%20from:owner")).total, ENTRIES / 50);
  assert.equal(answered("zephyr line", await s.get<SearchResult>("/api/search?q=zephyr%20line")).total, ENTRIES - ENTRIES / 50);
  assert.equal(hostReads, 0, "a search read threads from the host");
});

/**
 * Each keystroke of "zephyr" and "relay" against its control, the fastest of `ROUNDS` runs each; at the 90th percentile of the 11
 * keystrokes a search may take `RATIO` times its control.
 */
async function keystrokes(filters: string, expected: number): Promise<void> {
  await s.app.searchEngine.settled();
  const ratios: number[] = [];
  const times: string[] = [];
  for (const q of ["z", "ze", "zep", "zeph", "zephy", "zephyr", "r", "re", "rel", "rela", "relay"]) {
    const { server, control } = await paired(`/api/search?q=${q}&limit=20${filters}`, q, 20, body => {
      assert.ok(body.total >= expected, `${q}${filters}: ${body.total}`);
      assert.equal(body.hits.length, 20);
    });
    ratios.push(server / control);
    times.push(`${q} ${shown(server)}/${shown(control)}`);
  }
  const p90 = [...ratios].sort((a, b) => a - b)[Math.ceil(ratios.length * 0.9) - 1]!;
  assert.ok(p90 <= RATIO, `keystrokes${filters} took ${times.join(", ")} ms against their control, p90 ${p90.toFixed(1)} times`);
}

test(`each keystroke costs at most ${RATIO} times its control at the 90th percentile with the exact count, once Meilisearch holds the index`, async () => {
  await keystrokes("", ENTRIES);
  assert.equal(answered("zephyr relay", await s.get<SearchResult>("/api/search?q=zephyr%20relay")).total, ENTRIES);
});

test("so does each keystroke with filters on: many from values and places", async () => {
  // "Big" is a root chat no agent holds: the owner's inputs are its root words, and the tool output is inside the work.
  await keystrokes("&place=jobs,tools&from=owner,agents", ENTRIES - ENTRIES / 50);
  await keystrokes("&place=channels,dms,solo,threads&from=owner", ENTRIES / 50);
  assert.equal(answered("jobs,tools", await s.get<SearchResult>("/api/search?q=zephyr&place=jobs,tools")).total, ENTRIES - ENTRIES / 50);
  assert.equal(answered("channels,dms,solo", await s.get<SearchResult>("/api/search?q=zephyr&place=channels,dms,solo")).total, ENTRIES / 50);
});

test("a search's request log line says where its handler time went", async () => {
  await s.get<SearchResult>("/api/search?q=zephyr%20split");
  const file = join(s.app.config.dataDir, "requests", `${new Date().toISOString().slice(0, 10)}.jsonl`);
  // The line is appended after the answer goes out, so the test waits for it to land rather than for a time.
  const line = await until(async () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(text => JSON.parse(text) as RequestTiming)
    .find(timing => timing.src === "server" && timing.r === "/api/search" && timing.split !== undefined) : undefined), found => found !== undefined, 60_000);
  assert.ok(line?.split, "no /api/search line with a split");
  for (const part of ["prep", "read", "ready", "local", "meili", "hits", "pending", "filterKb"]) assert.equal(typeof line.split[part], "number", part);
});

// Last, because opening the page of "Big" starts a scan of its 10,000 entries for their first send (threads.ts `settleFirstSend`), 50 host
// reads that ran behind the keystroke tests and made their searches 5 to 14 times their control on 12-05 (~/work/p581-flake-speed/diag.log).
test("a thread hit opens the page around its entry, focused on the item that holds it", async () => {
  const { hits } = await s.get<SearchResult>("/api/search?q=zephyr%20line%209999");
  const hit = hits.find(h => h.kind === "tool")!;
  const page = await s.get<TimelinePage>(`/api/c/${encodeURIComponent(hit.conversation.id)}/items?around=${hit.messageId}`);
  const input = Number(hit.messageId.slice(1)) - (9_999 % 50);
  assert.equal(page.focus, `t${input}`);
  assert.ok(page.items.some(i => i.id === page.focus));
  // The page reads "Big" from the host, so the count the searches above found at 0 does count those reads.
  assert.ok(hostReads > 0, "opening the page read nothing of the thread from the host");
});
