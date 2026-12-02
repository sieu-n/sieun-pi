/**
 * A page that holds no lists yet asks with `/api/live?first=1` and gets the first screen's rows: every room, DM and solo conversation, the
 * rows of runs not at rest and the rows of the thread it opens (server/hello-lists.ts `firstCut`). Its `lists` command then brings the whole
 * lists, which equal a whole hello's. On 12-01 a fresh page's whole hello was 625 KB on the wire and held his 2.5 Mbit/s link 2 s (p486).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/first-hello.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";
import { FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { firstCut, helloLists, type HelloBase } from "../../server/hello-lists.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

type Row = { id: string; status: string; kind?: string; thread?: string };
type Lists = { jobs: Row[]; conversations: Row[] };
let s: Running;
const logged: string[] = [];
before(async () => {
  s = await start({ wordMs: 0, log: line => logged.push(line) });
});
after(async () => {
  await s.close();
});

/** The lists of the message of `type` the socket got at `from` or after, joined with its `list_part` messages. */
async function listsOf(live: LiveClient, type: "hello" | "lists", from = 0): Promise<Lists & { head: Extract<LiveEvent, { type: "hello" | "lists" }> }> {
  const head = (await live.waitFor(e => e.type === type && live.events.indexOf(e) >= from)) as Extract<LiveEvent, { type: "hello" | "lists" }>;
  const at = live.events.indexOf(head);
  const due = head.parts ?? 0;
  if (due) await live.waitFor(() => live.events.slice(at + 1).filter(e => e.type === "list_part").length >= due);
  const parts = live.events.slice(at + 1).filter((e): e is Extract<LiveEvent, { type: "list_part" }> => e.type === "list_part").slice(0, due);
  const jobs = untimed("jobs", [...head.jobs, ...parts.flatMap(p => p.jobs)] as never, head.times) as Row[];
  const conversations = untimed("conversations", [...head.conversations, ...parts.flatMap(p => p.conversations)] as never, head.times) as Row[];
  return { head, jobs, conversations };
}

const ids_ = (rows: Row[]) => rows.map(r => r.id).sort();

test("a page with no lists gets the first screen's rows, and its lists command brings lists equal to a whole hello's", async () => {
  const whole = await listsOf(await s.live(), "hello");
  const live = await s.live(`?first=1&open=${encodeURIComponent(ids.cutover)}&open=dm_nobody`);
  const first = await listsOf(live, "hello");
  assert.equal((first.head as Extract<LiveEvent, { type: "hello" }>).rest, true, "the hello says the rest comes on request");
  assert.ok(first.jobs.length < whole.jobs.length, `the first cut leaves rows out: ${first.jobs.length} of ${whole.jobs.length} jobs`);
  for (const row of whole.conversations.filter(r => r.kind !== "job")) assert.ok(first.conversations.some(c => c.id === row.id), `room ${row.id} is in the first cut`);
  for (const row of whole.jobs.filter(r => r.status !== "idle" && r.status !== "failed")) assert.ok(first.jobs.some(j => j.id === row.id), `run ${row.id} not at rest is in it`);
  const openThread = ids.cutover.split(":")[0];
  for (const row of whole.jobs.filter(r => r.thread === openThread)) assert.ok(first.jobs.some(j => j.id === row.id), `the opened thread's ${row.id} is in it`);

  const from = live.events.length;
  live.send({ type: "lists" });
  const rest = await listsOf(live, "lists", from);
  assert.deepEqual(ids_(rest.jobs), ids_(whole.jobs));
  assert.deepEqual(ids_(rest.conversations), ids_(whole.conversations));
  live.close();
});

test("a page that names the digests it holds gets no first cut", async () => {
  const live = await s.live(`?first=1&jobs=${"0".repeat(2048)}&conversations=${"0".repeat(2048)}`);
  const hello = (await live.waitFor(e => e.type === "hello")) as Extract<LiveEvent, { type: "hello" }>;
  assert.equal(hello.rest, undefined);
  live.close();
});

test("each hello logs its characters, list parts, kind, how long the page's last socket lived and which page it is", async () => {
  type Note = { chars: number; parts: number; kind: string; lived?: number; page?: string; web?: string; via: string; port?: number };
  const notes = () => logged.filter(line => line.startsWith("hello ")).map(line => JSON.parse(line.slice(6)) as Note);
  const from = notes().length;
  const live = await s.live("?lived=5460&page=k3x9q2ab&web=%2Fassets%2Findex-Bq7Zx1aP.js");
  const hello = (await live.waitFor(e => e.type === "hello")) as Extract<LiveEvent, { type: "hello" }>;
  await live.waitFor(() => notes().length > from);
  const note = notes()[from]!;
  assert.deepEqual(
    { parts: note.parts, kind: note.kind, lived: note.lived, page: note.page, web: note.web, via: note.via },
    { parts: hello.parts ?? 0, kind: "whole", lived: 5460, page: "k3x9q2ab", web: "Bq7Zx1aP", via: "local" },
  );
  assert.ok(Number.isInteger(note.port) && note.port! > 0, `the line names the socket's peer port, which ss -tnp ties to a process: ${note.port}`);
  assert.ok(note.chars > 1000, `the line counts the hello's characters: ${note.chars}`);
  live.close();
  const first = await s.live("?first=1");
  await first.waitFor(e => e.type === "hello");
  await first.waitFor(() => notes().length > from + 1);
  assert.equal(notes()[from + 1]!.kind, "first");
  assert.equal(notes()[from + 1]!.lived, undefined, "a page's first socket names no last socket");
  first.close();
});

test("a DM's first cut keeps its agent's jobs of the last day by each job's own time, not its thread's", () => {
  const now = 1_800_000_000_000;
  const thread = "0f1e9997-0000-4000-8000-000000000001";
  const job = (n: number, updatedAt: number) => ({
    id: `${thread}:${n}`, kind: "job", name: `job ${n}`, status: "idle", thread, conversation: n, archived: false, createdAt: updatedAt, updatedAt, preview: "", rooms: [],
    agent: { id: "ag_one", name: "one" },
  });
  // The thread moved a minute ago, with its newest job; the older job ended two days ago.
  const jobs = [job(2, now - 60_000), job(3, now - 2 * 86_400_000)];
  const kept: { base?: HelloBase } = {};
  const lists = helloLists(new URLSearchParams(), { jobs: jobs as never, conversations: [] }, kept);
  const cut = firstCut(lists, kept.base!, ["dm_one"], now);
  assert.deepEqual(cut.jobs.map(json => (JSON.parse(json) as { id: string }).id), [`${thread}:2`]);
  assert.deepEqual(firstCut(lists, kept.base!, [], now).jobs, []);
});
