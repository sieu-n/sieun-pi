/**
 * New thread replies in a channel (#sw-factory-build p282): a reply he has not read makes the channel's sidebar row bold (`hasNew`) and
 * counts on its root's pill (`thread.unread`), in a thread he is in or not, and never his own reply. A read of the room leaves it, the
 * thread's own read clears it, Mark all as read clears every thread and its Undo brings them back, and a room whose mark holds no thread
 * read point starts with every reply read (server/group-rooms.ts `summary`, `readThread`, `readAll`, `startThreads`).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/thread-unread.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { RoomPost } from "../../server/agent-store.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import type { ConversationSummary, Item, LiveEvent, ReadPoint, Sidebar } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

type Message = Extract<Item, { kind: "message" }>;
let n = 0;

const row = async (s: Running, id: string): Promise<ConversationSummary> => (await s.get<Sidebar>("/api/sidebar")).channels.find(c => c.id === id)!;
const channel = async (s: Running): Promise<string> => (await s.send("POST", "/api/rooms", { kind: "channel", name: `threads-${crypto.randomUUID().slice(0, 8)}`, members: [] })).body.id as string;
const own = async (s: Running, room: string, text: string, extra: Record<string, unknown> = {}): Promise<{ id: string; seq: number }> =>
  (await s.send("POST", `/api/c/${room}/send`, { text, requestId: crypto.randomUUID(), ...extra })).body.item;
const agent = (s: Running, room: string, extra: Partial<RoomPost> = {}): RoomPost => {
  const made = s.app.agentStore.append({ room, author: agents.vent, text: `agent post ${++n}`, images: [], at: Date.now(), requestId: `thread-unread:${n}`, ...extra }).post;
  s.app.groups.emit(s.app.groups.row(room)!, [made]);
  return made;
};
const read = (s: Running, room: string, body: Record<string, unknown>) => s.send("POST", `/api/c/${room}/read`, body);
/** How many new replies the root's pill shows, as the thread's own read answers its root. */
const pill = async (s: Running, room: string, root: string): Promise<number> => ((await s.get<{ root: Message }>(`/api/c/${room}/replies/${root}`)).root.thread?.unread ?? 0);

describe("new thread replies on a channel's row and on the root's pill", () => {
  let s: Running;
  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
  });

  test("a reply in a thread he is not in is new, a read of the room leaves it, and the thread's read clears it on every page", async () => {
    const room = await channel(s);
    const theirs = agent(s, room);
    await read(s, room, { seq: theirs.seq });
    assert.equal((await row(s, room)).hasNew, false);

    const first = agent(s, room, { threadRoot: theirs.id });
    agent(s, room, { threadRoot: theirs.id, author: agents.frontend });
    const bold = await row(s, room);
    assert.deepEqual([bold.hasNew, bold.unread, bold.newThreads], [true, 0, [theirs.id]], "a reply in a thread he never posted in is new, and a channel counts only mentions");
    assert.equal(await pill(s, room, theirs.id), 2);

    await read(s, room, { seq: first.seq + 1 });
    assert.equal((await row(s, room)).hasNew, true, "the room's own read leaves the thread's replies new");
    assert.equal(await pill(s, room, theirs.id), 2);

    const live = await s.live();
    live.watch(room);
    await live.waitFor(e => e.type === "status" && e.conversation === room);
    assert.equal((await read(s, room, { thread: theirs.id })).status, 200);
    const cleared = (e: LiveEvent): boolean => e.type === "items" && e.conversation === room && e.items.some(i => i.id === theirs.id && i.kind === "message" && i.thread?.replies === 2 && i.thread.unread === undefined);
    await live.waitFor(cleared);
    const done = await row(s, room);
    assert.deepEqual([done.hasNew, done.newThreads], [false, undefined], "the root went to the room's pages with its pill cleared, and the row reads");
    live.close();

    agent(s, room, { threadRoot: theirs.id });
    assert.equal(await pill(s, room, theirs.id), 1, "a reply after the thread's read is new again");
    assert.equal((await read(s, room, { thread: "p999" })).status, 400, "a thread read names a root post of the room");
  });

  test("his own reply never counts and reads the thread to it, and a reply that names him counts as a mention until the thread is read", async () => {
    const room = await channel(s);
    const root = await own(s, room, "who owns the relay?");
    agent(s, room, { threadRoot: root.id });
    assert.equal(await pill(s, room, root.id), 1);

    await own(s, room, "on it", { threadRoot: root.id });
    assert.deepEqual([await pill(s, room, root.id), (await row(s, room)).hasNew], [0, false], "his reply reads the thread to it");

    agent(s, room, { threadRoot: root.id, mentions: ["owner"] });
    const named = await row(s, room);
    assert.deepEqual([named.hasNew, named.unread], [true, 1]);
    await read(s, room, {});
    assert.equal((await row(s, room)).unread, 1, "the mention stays until its thread is read");
    await read(s, room, { thread: root.id });
    assert.deepEqual([(await row(s, room)).hasNew, (await row(s, room)).unread], [false, 0]);
  });

  test("a reply also sent to the channel reads with the room, and a deleted reply is not new", async () => {
    const room = await channel(s);
    const root = agent(s, room);
    const also = agent(s, room, { threadRoot: root.id, alsoInChannel: true });
    assert.equal(await pill(s, room, root.id), 1);
    await read(s, room, { seq: also.seq });
    assert.deepEqual([await pill(s, room, root.id), (await row(s, room)).hasNew], [0, false], "he saw its row in the channel");

    const gone = agent(s, room, { threadRoot: root.id });
    s.app.agentStore.set(gone, { deletedAt: Date.now() });
    assert.deepEqual([await pill(s, room, root.id), (await row(s, room)).hasNew], [0, false]);
  });

  test("Mark all as read clears every thread, and its Undo brings each thread back", async () => {
    const room = await channel(s);
    const [a, b] = [agent(s, room), agent(s, room)];
    agent(s, room, { threadRoot: a.id });
    await read(s, room, { thread: a.id });
    agent(s, room, { threadRoot: a.id });
    agent(s, room, { threadRoot: b.id });
    agent(s, room, { threadRoot: b.id });
    assert.deepEqual([await pill(s, room, a.id), await pill(s, room, b.id)], [1, 2]);

    const all = await s.send<{ before: ReadPoint[] }>("POST", "/api/read", { rooms: [room] });
    assert.deepEqual([(await row(s, room)).hasNew, await pill(s, room, a.id), await pill(s, room, b.id)], [false, 0, 0]);
    assert.equal((await s.send("POST", "/api/read", { restore: all.body.before })).status, 200);
    assert.deepEqual([(await row(s, room)).hasNew, await pill(s, room, a.id), await pill(s, room, b.id)], [true, 1, 2], "each thread reads from where it did");
    assert.equal((await s.send("POST", "/api/read", { restore: [{ room, seq: 0, threads: { [a.id]: "x" } }] })).status, 400);
  });

  test("a Solo room counts each new reply, and a DM's thread reply still reads with the DM", async () => {
    const solo = (await s.send("POST", "/api/rooms", { kind: "solo", agenda: `thread counts ${crypto.randomUUID().slice(0, 8)}`, members: [agents.vent] })).body.id as string;
    const soloRow = async (): Promise<ConversationSummary> => (await s.get<Sidebar>("/api/sidebar")).solo.find(c => c.id === solo)!;
    await read(s, solo, {});
    const before = (await soloRow()).unread;
    agent(s, solo, { threadRoot: "p1" });
    assert.equal((await soloRow()).unread, before + 1);
    await read(s, solo, { thread: "p1" });
    assert.equal((await soloRow()).unread, 0);
    assert.equal((await read(s, "dm_vent", { thread: "p1" })).status, 404, "a DM keeps one read point");
  });
});

describe("a room from before thread read points", () => {
  test("starts with every reply it holds read, counts the replies after that, and a second start leaves its marks", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "apps-chat-test-"));
    let s = await start({ wordMs: 0, dataDir });
    try {
      // The fixture's #general holds Vent's reply in the owner's thread and no read mark, as a room no server gave thread read points.
      assert.equal(s.app.store.state.reads[ids.generalChannel]?.threadsFrom, 2);
      assert.deepEqual([(await row(s, ids.generalChannel)).hasNew, await pill(s, ids.generalChannel, "p1")], [false, 0]);
      const room = await channel(s);
      const root = agent(s, room);
      agent(s, room, { threadRoot: root.id });
      const mark = s.app.store.state.reads[room]!;
      assert.equal(mark.threadsFrom, 0, "a new room's threads read from its start");
      delete mark.threadsFrom;
      s.app.store.saveMarks();
      const host = s.host;
      await s.close();

      s = await start({ wordMs: 0, dataDir, host: host as never });
      assert.equal(s.app.store.state.reads[room]?.threadsFrom, 2);
      assert.equal(await pill(s, room, root.id), 0, "the reply the room held reads as read");
      agent(s, room, { threadRoot: root.id });
      assert.equal(await pill(s, room, root.id), 1);
      const marks = JSON.stringify(s.app.store.state.reads);
      await s.close();

      s = await start({ wordMs: 0, dataDir, host: host as never });
      assert.equal(JSON.stringify(s.app.store.state.reads), marks);
      assert.deepEqual([await pill(s, room, root.id), (await row(s, room)).hasNew], [1, true], "a start keeps what was new");
    } finally {
      await s.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
