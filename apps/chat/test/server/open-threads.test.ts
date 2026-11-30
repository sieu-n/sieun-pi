/**
 * A room's open threads (owner, #sw-factory-build p282: "i want a button to see only Non-completed threads"): the root posts he has not
 * marked done page newest first without the done ones, the deleted ones, the replies and the member lines, the header carries their count
 * and his choice to see only them, and each change of the room brings the count to its watchers.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/open-threads.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ConversationHeader, ConversationPrefs, Item, LiveEvent, TimelinePage } from "../../web/src/lib/api/types.ts";
import type { RoomPost } from "../../server/agent-store.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { applyPrefs, parsePrefsPatch } from "../../server/sidebar-prefs.ts";
import { isOpenThread } from "../../server/thread-done.ts";
import { start, type Running } from "./helpers.ts";

type Message = Extract<Item, { kind: "message" }>;

function post(seq: number, extra: Partial<RoomPost> = {}): RoomPost {
  return { id: `p${seq}`, seq, room: "ch_x", author: "owner", text: `post ${seq}`, images: [], at: seq, requestId: `r:${seq}`, ...extra };
}

describe("the open thread rule and the stored choice", () => {
  test("a root post is open until he marks it done, with replies or none; a reply and a deleted root never are", () => {
    assert.equal(isOpenThread(post(1)), true, "a root with no replies that he never marked done");
    assert.equal(isOpenThread(post(2, { done: { done: true, at: 5 } })), false);
    assert.equal(isOpenThread(post(3, { done: { done: false, at: 6 } })), true, "a reopened thread");
    assert.equal(isOpenThread(post(4, { threadRoot: "p1" })), false);
    assert.equal(isOpenThread(post(5, { threadRoot: "p1", alsoInChannel: true })), false, "a reply also sent to the channel is no thread of its own");
    assert.equal(isOpenThread(post(6, { deletedAt: 9 })), false);
  });

  test("openOnly is a boolean in a prefs patch, kept as true and dropped when off", () => {
    assert.deepEqual(parsePrefsPatch({ openOnly: true }), { openOnly: true });
    assert.equal(parsePrefsPatch({ openOnly: "yes" }), "openOnly is true or false.");
    assert.deepEqual(applyPrefs({ starred: true }, { openOnly: true }, 1), { starred: true, openOnly: true });
    assert.deepEqual(applyPrefs({ starred: true, openOnly: true }, { openOnly: false }, 1), { starred: true });
    assert.equal(applyPrefs({ openOnly: true }, { openOnly: false }, 1), undefined);
  });
});

describe("open threads on the fixture server", () => {
  let s: Running;
  let room: string;
  const sent: string[] = [];
  const send = async (text: string, extra: Record<string, unknown> = {}): Promise<string> =>
    (await s.send<{ item: Message }>("POST", `/api/c/${room}/send`, { text, requestId: crypto.randomUUID(), ...extra })).body.item.id;
  const open = (query = "") => s.get<TimelinePage>(`/api/c/${room}/open-threads${query}`);
  const ids = (page: TimelinePage): string[] => page.items.map(item => item.id);
  const header = () => s.get<ConversationHeader>(`/api/c/${room}`);
  const done = (postId: string, value: boolean) => s.send("POST", `/api/c/${room}/posts/${postId}/done`, { done: value });
  const counted = (count: number) => (e: LiveEvent) => e.type === "items" && e.conversation === room && e.openThreads === count;

  before(async () => {
    s = await start({ wordMs: 1 });
    room = (await s.send<{ id: string }>("POST", "/api/rooms", { kind: "channel", name: `open-threads-${Date.now().toString(36)}`, members: [], test: true })).body.id;
    for (let n = 1; n <= 6; n++) sent.push(await send(`thread ${n}`));
  });
  after(async () => {
    await s.close();
  });

  test("the list leaves out done threads, replies, deleted roots and member lines, and the header counts the rest", async () => {
    const [p1, p2, p3, p4, p5, p6] = sent as [string, string, string, string, string, string];
    await send("a reply also sent to the channel", { threadRoot: p1, alsoInChannel: true });
    await send("a reply in a thread he then marks done", { threadRoot: p2 });
    assert.equal((await done(p2, true)).status, 200);
    assert.equal((await done(p4, true)).status, 200);
    assert.equal((await s.send("DELETE", `/api/c/${room}/posts/${p5}`)).status, 200);
    assert.equal((await s.send("POST", `/api/rooms/${room}/members`, { agents: [agents.crawler], wakeOn: "none" })).status, 200);

    const feed = await s.get<TimelinePage>(`/api/c/${room}/items?limit=200`);
    assert.ok(feed.items.some(item => item.kind === "system"), "the room's own feed holds the member line");
    assert.ok(feed.items.some(item => item.id === p2), "and the done thread");

    const page = await open();
    assert.deepEqual(ids(page), [p1, p3, p6], "oldest first, as the feed reads");
    assert.equal(page.older, undefined);
    assert.ok(page.items.every(item => item.kind === "message" && !item.done && !item.deleted && !item.threadRoot));
    assert.equal((page.items[0] as Message).thread?.replies, 1, "an open thread keeps its reply count");
    assert.equal((await header()).openThreads, 3);
  });

  test("it pages by `before`, and a cursor whose thread he marked done since still pages from its place", async () => {
    const [p1, p3, p6] = [sent[0]!, sent[2]!, sent[5]!];
    const newest = await open("?limit=2");
    assert.deepEqual(ids(newest), [p3, p6]);
    assert.equal(newest.older, p3);
    assert.equal((await done(p3, true)).status, 200);
    const older = await open(`?limit=2&before=${newest.older}`);
    assert.deepEqual(ids(older), [p1]);
    assert.equal(older.older, undefined);
    assert.equal((await done(p3, false)).status, 200);
    assert.deepEqual(ids(await open()), [p1, p3, p6], "a reopened thread is back in its place");
  });

  test("the room's watchers get the count with a new post, a done mark, his reply that reopens and a delete", async () => {
    const live = await s.live();
    live.watch(room);
    await live.waitFor(e => e.type === "status" && e.conversation === room);
    const fresh = await send("a seventh thread");
    await live.waitFor(counted(4));
    await done(fresh, true);
    await live.waitFor(counted(3));
    await send("his reply reopens it", { threadRoot: fresh });
    await live.waitFor(counted(4));
    assert.ok(ids(await open()).includes(fresh));
    await s.send("DELETE", `/api/c/${room}/posts/${fresh}`);
    await live.waitFor(counted(3));
    assert.equal((await header()).openThreads, 3);
    live.close();
  });

  test("his choice to see only open threads is kept with the room and comes with its header", async () => {
    assert.equal((await header()).openOnly, undefined);
    const on = await s.send<ConversationPrefs>("PUT", `/api/c/${room}/prefs`, { openOnly: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.openOnly, true);
    assert.equal((await header()).openOnly, true);
    assert.equal(s.app.store.state.sidebar?.[room]?.openOnly, true);
    await s.send("PUT", `/api/c/${room}/prefs`, { openOnly: false });
    assert.equal((await header()).openOnly, undefined);
  });

  test("a DM has no open threads list", async () => {
    const dm = (await s.get<{ dms: { id: string }[] }>("/api/sidebar")).dms[0]!.id;
    assert.equal((await s.get<ConversationHeader>(`/api/c/${dm}`)).openThreads, undefined);
    const res = await fetch(`${s.base}/api/c/${dm}/open-threads`);
    assert.equal(res.status, 400);
  });
});
