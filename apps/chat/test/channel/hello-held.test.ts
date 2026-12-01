/**
 * The digests a socket open names (web/src/lib/api/hello-keep.ts `heldNow`). A bucket keeps the last hello's digest while no event named
 * one of its rows and no thread time of its rows moved, and every other bucket is digested again. If a test here fails, a page names a
 * digest for rows it no longer holds, and the server leaves out a bucket the page needs, so the page keeps a stale row.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/channel/hello-held.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { heldNow, HeldList } from "../../web/src/lib/api/hello-keep.ts";
import { digests, threadTimes, timed, untimed } from "../../web/src/lib/api/shared/hello-buckets.ts";

type Job = { id: string; thread: string; status: string; updatedAt: number; name: string };
type Conversation = { id: string; status: string; lastActivityAt: number; preview: string };

/** 40 threads of 30 jobs each; a thread's jobs share their thread's newest time in groups, as idle jobs do on live. */
function world() {
  const jobs: Job[] = [];
  const conversations: Conversation[] = [];
  for (let t = 0; t < 40; t++) {
    const thread = `0000${t}-aaaa-4bbb-8ccc-${String(t).padStart(12, "0")}`;
    for (let n = 0; n < 30; n++) {
      const updatedAt = 1_000_000 + t * 100 + (n % 3 === 0 ? 99 : n);
      jobs.push({ id: `${thread}:${n + 2}`, thread, status: "idle", updatedAt, name: `job ${n}` });
      conversations.push({ id: `${thread}:${n + 2}`, status: "idle", lastActivityAt: updatedAt, preview: "" });
    }
  }
  return { jobs, conversations };
}

/** What the page holds after a hello of `server`: the timed lists, its times, and the untimed rows. */
function hello(server: ReturnType<typeof world>) {
  const times = threadTimes(server.jobs);
  const held = { jobs: new HeldList(timed("jobs", server.jobs, times)), conversations: new HeldList(timed("conversations", server.conversations, times)), times };
  return { held, jobs: untimed("jobs", held.jobs.items, times), conversations: untimed("conversations", held.conversations.items, times) };
}

/** The digests the server makes of its lists (server/hello-lists.ts), as `digests` of the timed items. */
function serverDigests(server: ReturnType<typeof world>) {
  const times = threadTimes(server.jobs);
  return { jobs: digests(timed("jobs", server.jobs, times)), conversations: digests(timed("conversations", server.conversations, times)) };
}

/** Each change applies to the server's rows and to the page's as its socket event does, and names the ids the event names. */
const CHANGES: { name: string; change: (lists: { jobs: Job[]; conversations: Conversation[] }) => string[] }[] = [
  { name: "a job of a thread runs, so its thread's time moves", change: lists => {
    const job = lists.jobs[45]!;
    lists.jobs[45] = { ...job, status: "working", updatedAt: 9_000_000 };
    return [job.id];
  } },
  { name: "a status event", change: lists => {
    const at = lists.conversations.findIndex(row => row.id === lists.jobs[300]!.id);
    lists.conversations[at] = { ...lists.conversations[at]!, status: "working" };
    lists.jobs[300] = { ...lists.jobs[300]!, status: "working" };
    return [lists.jobs[300]!.id];
  } },
  { name: "a conversation row changes", change: lists => {
    lists.conversations[700] = { ...lists.conversations[700]!, preview: "a new post" };
    return [lists.conversations[700]!.id];
  } },
  { name: "a job leaves and its thread's newest job goes with it", change: lists => {
    const gone = lists.jobs.find(job => job.updatedAt === 1_000_000 + 7 * 100 + 99)!;
    lists.jobs.splice(lists.jobs.indexOf(gone), 1);
    return [gone.id];
  } },
  { name: "a job of a new thread comes", change: lists => {
    const job = { id: "ffff0000-aaaa-4bbb-8ccc-000000000000:2", thread: "ffff0000-aaaa-4bbb-8ccc-000000000000", status: "working", updatedAt: 9_100_000, name: "new" };
    lists.jobs.unshift(job);
    return [job.id];
  } },
];

for (const { name, change } of CHANGES) {
  test(`after ${name}, the digests a socket open names equal the server's`, () => {
    const server = world();
    const page = hello(server);
    const serverLists = { jobs: [...server.jobs], conversations: [...server.conversations] };
    change(serverLists);
    const pageLists = { jobs: [...page.jobs], conversations: [...page.conversations] } as unknown as { jobs: Job[]; conversations: Conversation[] };
    const touched = new Set(change(pageLists));
    const now = heldNow(page.held, touched, pageLists.jobs, pageLists.conversations);
    assert.deepEqual({ jobs: now.jobs.held(), conversations: now.conversations.held() }, serverDigests(serverLists));
  });
}

test("with no event since the hello, every digest comes from the hello and equals the server's", () => {
  const server = world();
  const page = hello(server);
  const now = heldNow(page.held, new Set(), page.jobs, page.conversations);
  assert.deepEqual({ jobs: now.jobs.held(), conversations: now.conversations.held() }, serverDigests(server));
});

test("a bucket no event named keeps the hello's digest without digesting its rows again", () => {
  const server = world();
  const page = hello(server);
  // A row changed behind the page's back: its bucket still names the hello's digest, so the page digested none of its rows.
  const rows = page.conversations.map(row => (row === page.conversations[5] ? { ...row, preview: "unseen" } : row));
  const now = heldNow(page.held, new Set(), page.jobs, rows);
  assert.equal(now.conversations.held(), page.held.conversations.held());
});
