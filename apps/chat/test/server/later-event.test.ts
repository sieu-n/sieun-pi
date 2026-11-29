/**
 * The live `later` event (server/app.ts): each Later write sends the row it wrote, so a page changes its Saved list with no read, and a
 * write on a post of a walk's test room goes only to the pages that watch `later:test`. On 11-29 the route sweep's 114 writes on its test
 * room's posts each reached the owner's page as `{type: "later", by, open}`, and the page read GET /api/later for each, 107 reads counted
 * as his own waits (~/work/d2-later-reads/summary.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/later-event.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Item, LaterItem, LaterList, LiveEvent, TimelinePage } from "../../web/src/lib/api/types.ts";
import { start, type LiveClient, type Running } from "./helpers.ts";

type LaterEvent = Extract<LiveEvent, { type: "later" }>;
const isLater = (event: LiveEvent): event is LaterEvent => event.type === "later";
const laterOf = (live: LiveClient): LaterEvent[] => live.events.filter(isLater);

describe("the live later event", () => {
  let s: Running;
  const save = (body: Record<string, unknown>) => s.send<{ item: LaterItem; error?: string }>("POST", "/api/later", body);
  const patch = (id: string, body: Record<string, unknown>) => s.send<{ item: LaterItem; error?: string }>("PATCH", `/api/later/${encodeURIComponent(id)}`, body);
  const unsave = (id: string) => s.send<{ item: LaterItem | null }>("DELETE", `/api/later/${encodeURIComponent(id)}`);
  const lastPost = async (room: string): Promise<string> => ((await s.get<TimelinePage>(`/api/c/${room}/items?limit=200`)).items as Extract<Item, { kind: "message" }>[]).at(-1)!.id;
  before(async () => {
    s = await start({ wordMs: 1 });
  });
  after(async () => {
    await s.close();
  });

  test("each write sends the row it wrote, and an unsave names the row it removed", async () => {
    const live = await s.live();
    const post = await lastPost("ch_cutover");
    const id = `ch_cutover:${post}`;
    await save({ room: "ch_cutover", post });
    const saved = await live.waitFor((e): e is LaterEvent => isLater(e) && e.row.id === id);
    assert.deepEqual(saved.row, (await s.get<LaterList>("/api/later")).items.find(row => row.id === id), "the event's row is the list's row");
    assert.equal(saved.removed, undefined);

    const at = Date.now() + 3_600_000;
    await patch(id, { remindAt: at });
    assert.equal((await live.waitFor((e): e is LaterEvent => isLater(e) && e.row.remindAt === at)).row.state, "open");
    await patch(id, { state: "done" });
    const done = await live.waitFor((e): e is LaterEvent => isLater(e) && e.row.state === "done");
    assert.ok(done.row.doneAt);
    assert.equal(done.open, (await s.get<LaterList>("/api/later")).open);

    await unsave(id);
    const removed = await live.waitFor((e): e is LaterEvent => isLater(e) && e.removed === true);
    assert.equal(removed.row.id, id);
    assert.equal(laterOf(live).length, 4, "one event a write");
    live.close();
  });

  test("a write on a test room's post reaches only the pages that watch later:test", async () => {
    const owner = await s.live();
    const walk = await s.live();
    walk.watch("later:test");
    const room = (await s.send<{ id: string }>("POST", "/api/rooms", { kind: "channel", name: "later-event-test", members: [], test: true })).body.id;
    const post = (await s.send<{ item: { id: string } }>("POST", `/api/c/${room}/send`, { text: "walk post", requestId: crypto.randomUUID() })).body.item.id;
    const id = `${room}:${post}`;
    // The watch is in once the server answers a read sent after it.
    await s.get("/api/later");
    assert.equal((await save({ room, post })).status, 200);
    assert.equal((await patch(id, { state: "done" })).status, 200);
    assert.equal((await unsave(id)).status, 200);
    const gone = await walk.waitFor((e): e is LaterEvent => isLater(e) && e.removed === true && e.row.id === id);
    assert.equal(gone.row.test, true);
    assert.deepEqual(laterOf(walk).map(e => e.row.state), ["open", "done", "done"]);

    // A real save after them reaches every page, so the owner's page has by now been sent all it gets.
    const real = await lastPost("dm_vent");
    await save({ room: "dm_vent", post: real });
    await owner.waitFor((e): e is LaterEvent => isLater(e) && e.row.id === `dm_vent:${real}`);
    assert.deepEqual(laterOf(owner).map(e => e.row.id), [`dm_vent:${real}`], "no event of the test room's post came");
    await walk.waitFor((e): e is LaterEvent => isLater(e) && e.row.id === `dm_vent:${real}`);
    await unsave(`dm_vent:${real}`);
    owner.close();
    walk.close();
  });
});
