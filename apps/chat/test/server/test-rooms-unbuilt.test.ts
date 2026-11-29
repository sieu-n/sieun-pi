/**
 * The sidebar, the list of the conversations and the DM rows that go out on a change build no row for a walk's test room
 * (`Rooms.summaries`, `GroupRooms.summaries` with `keep`). Until 11-29 each built every room's row and then dropped the test rooms':
 * 1,900 of the box's 1,919 DM rooms and 944 of its 967 channels and Solo rooms were test rooms, about 20 ms of each hello at a quiet
 * box, and 31 seconds of the 02:10Z sweep had a handler over 100 ms late behind such builds.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/test-rooms-unbuilt.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ConversationSummary } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

/** How many DM rows and room rows were built while `body` ran. */
async function built<T>(body: () => T | Promise<T>): Promise<{ dms: number; rooms: number; out: T }> {
  const { rooms, groups } = s.app;
  const [dm, room] = [rooms.summary, groups.summary];
  const seen = { dms: 0, rooms: 0 };
  rooms.summary = function (...args) { seen.dms += 1; return dm.apply(this, args); };
  groups.summary = function (...args) { seen.rooms += 1; return room.apply(this, args); };
  try {
    const out = await body();
    return { ...seen, out };
  } finally {
    rooms.summary = dm;
    groups.summary = room;
  }
}

test("a sidebar, a list of the conversations and a change of the DMs build the rows of no test room, and hold the rows they held", async () => {
  const isTest = (id: string) => s.app.agentStore.isTest(id);
  // What each read answered when it built every row and dropped the test rooms' after.
  const everyRow = () => {
    const dms = s.app.rooms.summaries().filter(c => !isTest(c.id));
    const rooms = s.app.groups.summaries().filter(c => !isTest(c.id));
    return { dms, rooms };
  };
  const ids = (rows: readonly ConversationSummary[]) => rows.map(c => c.id).sort();
  const open = everyRow();
  const sidebarBefore = await s.app.sidebar();

  // A walk leaves test agents and test rooms behind, far more than the owner's own.
  for (let n = 0; n < 12; n++) {
    const made = await s.send("POST", "/api/agents", { name: `walk probe ${n}`, test: true });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const room = await s.send("POST", "/api/rooms", { kind: "channel", name: `walk-room-${n}`, purpose: "a walk", test: true, members: [] });
    assert.equal(room.status, 200, JSON.stringify(room.body));
  }
  assert.equal(s.app.rooms.summaries().length, open.dms.length + 12);
  assert.equal(s.app.groups.summaries().length, open.rooms.length + 12);

  // The sidebar that goes out after the last create has gone.
  await new Promise(resolve => setTimeout(resolve, 400));
  const sidebar = await built(() => s.app.sidebar());
  assert.deepEqual([sidebar.dms, sidebar.rooms], [open.dms.length, open.rooms.filter(c => !c.archived).length], `the sidebar built ${sidebar.dms} DM rows and ${sidebar.rooms} room rows`);
  assert.deepEqual(ids([...sidebar.out.dms, ...sidebar.out.channels, ...sidebar.out.solo]), ids([...sidebarBefore.dms, ...sidebarBefore.channels, ...sidebarBefore.solo]));

  const listed = await built(() => s.app.threads.conversations());
  assert.deepEqual([listed.dms, listed.rooms], [open.dms.length, open.rooms.length], "the list of the conversations built a row per room that is no test room");
  const now = everyRow();
  // A root chat no agent holds is a `solo` row of the threads' own, so the rooms' rows are picked by id.
  const roomIds = new Set(s.app.groups.rows().map(row => row.id));
  assert.deepEqual(listed.out.filter(c => c.kind === "dm"), now.dms);
  assert.deepEqual(listed.out.filter(c => roomIds.has(c.id)), now.rooms);

  const changed = await built(() => (s.app as unknown as { roomsChanged: () => void }).roomsChanged());
  assert.equal(changed.dms, open.dms.length, "a change of the DMs built a row per DM that is no test agent's");
});
