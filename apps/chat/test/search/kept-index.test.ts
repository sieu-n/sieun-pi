/**
 * The posts of the rooms the page keeps as Cmd K hits (web/src/pages/search/kept-index.ts), and how the server's answer settles the page's
 * own rows (search-model.ts `settled`, p488).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item } from "../../web/src/lib/api/types.ts";
import { NO_FILTERS } from "../../web/src/pages/search/filters.ts";
import { keptHit, KeptIndex } from "../../web/src/pages/search/kept-index.ts";
import { LocalFeed, localHits } from "../../web/src/pages/search/local-index.ts";
import { settled, type Hit } from "../../web/src/pages/search/search-model.ts";

const owner = { id: "owner" as const, kind: "owner" as const, name: "You", avatar: { initials: "Me", hue: 210 } };
const agent = { id: "ag_vent", kind: "chat" as const, name: "vent", avatar: { initials: "VE", hue: 10 } };
const post = (id: string, text: string, at: number, more: Partial<Extract<Item, { kind: "message" }>> = {}): Item => ({
  kind: "message", id, at, author: owner, text, images: [], mentions: [], deliveries: [], ...more,
});
const places = new Map([
  ["ch_ops", { id: "ch_ops", kind: "channel" as const, name: "ops", archived: false }],
  ["dm_vent", { id: "dm_vent", kind: "dm" as const, name: "vent", archived: false }],
]);
const place = (id: string) => places.get(id);

test("a kept post reads as the server's hit of it, and a reply opens in its thread pane", () => {
  const root = post("p1", "**Deploy** plan for the relay", 1);
  const reply = post("p2", "relay is up", 2, { threadRoot: "p1", author: agent });
  assert.deepEqual(keptHit(places.get("ch_ops")!, root), {
    id: "ch_ops/p1", conversation: { id: "ch_ops", kind: "channel", name: "ops" }, messageId: "p1", author: { id: "owner", name: "You", kind: "owner" }, at: 1,
    kind: "post", role: "owner", where: "root", link: "#/c/ch_ops?m=p1", snippet: "**Deploy** plan for the relay", text: "**Deploy** plan for the relay",
  });
  const hit = keptHit(places.get("ch_ops")!, reply, "**Deploy** plan for the relay")!;
  assert.equal(hit.where, "thread");
  assert.deepEqual(hit.thread, { root: "p1", title: "Deploy plan for the relay" });
  assert.equal(hit.link, "#/c/ch_ops?thread=p1&m=p2");
  assert.deepEqual(hit.author, { id: "ag_vent", name: "vent", kind: "agent" });
});

test("a send on its way, a deleted post, a job's test send and a room the sidebar does not list give no hit", () => {
  const index = new KeptIndex();
  const entries = index.entries([
    { conversation: "ch_ops", items: [post("r:1", "relay sending", 1, { pending: true }), post("p3", "", 2, { deleted: true }), post("p4", "relay test", 3, { testSend: { by: agent, reason: "walk" } }), post("p5", "relay kept", 4)] },
    { conversation: "ch_test", items: [post("p1", "relay in a walk's room", 5)] },
  ], place);
  assert.deepEqual(entries.map(entry => entry.hit.id), ["ch_ops/p5"]);
});

test("each kept post is read once per item object, and a thread page's root counts with its replies", () => {
  const index = new KeptIndex();
  const items = [post("p1", "relay one", 1)];
  const first = index.entries([{ conversation: "ch_ops", items }], place);
  const again = index.entries([{ conversation: "ch_ops", items }], place);
  assert.equal(first[0], again[0]);
  const thread = index.entries([
    { conversation: "dm_vent", items: [post("p7", "relay root", 1)] },
    { conversation: "dm_vent", root: post("p7", "relay root", 1), items: [post("p8", "relay reply", 2, { threadRoot: "p7" })] },
  ], place);
  assert.deepEqual(thread.map(entry => [entry.hit.id, entry.hit.where, entry.hit.conversation.kind]), [["dm_vent/p7", "root", "dm"], ["dm_vent/p8", "thread", "dm"]]);
});

test("the feed's copy of a post wins over the kept one, and a key finds a kept post the feed lacks", () => {
  const feed = new LocalFeed();
  feed.add([{ ...keptHit(places.get("ch_ops")!, post("p1", "relay from the feed", 1))!, snippet: "relay from the feed" }]);
  const kept = new KeptIndex().entries([{ conversation: "ch_ops", items: [post("p1", "relay kept copy", 1), post("p2", "relay landed later", 9)] }], place, id => feed.has(id));
  const pool = [...feed.entries(), ...kept];
  assert.deepEqual(pool.map(entry => entry.plain), ["relay from the feed", "relay landed later"]);
  assert.deepEqual(localHits([], pool, { q: "landed", filters: NO_FILTERS, limit: 20 }).map(hit => hit.id), ["ch_ops/p2"]);
});

const hit = (id: string, at: number): Hit => ({
  id, conversation: { id: "ch_ops", kind: "channel", name: "ops" }, messageId: id, author: { id: "owner", name: "You", kind: "owner" }, at, kind: "post", role: "owner", where: "root", link: `#/c/ch_ops?m=${id}`, snippet: id,
});

test("the answer keeps the page's rows down to the selected one in place, as the server's copies, and the rest take the server's order", () => {
  const held = [hit("a", 3), hit("b", 2), hit("x", 1)];
  const answer = { hits: [{ ...hit("c", 0), snippet: "server c" }, { ...hit("b", 2), snippet: "server b" }, { ...hit("a", 3), snippet: "server a" }], total: 40, nextCursor: "20" };
  const kept = settled(answer, held, 2);
  assert.deepEqual(kept.hits.map(one => one.snippet), ["server a", "server b", "server c"]);
  assert.equal(kept.total, 40);
  assert.equal(kept.more, true);
  // The selection on See all keeps none, so the list is the server's page; a page row the server did not return leaves.
  assert.deepEqual(settled(answer, held, 0).hits.map(one => one.id), ["c", "b", "a"]);
  // A kept row the server did not return stays until the next key, since moving it would move the row under the selection.
  assert.deepEqual(settled(answer, held, 3).hits.map(one => one.id), ["a", "b", "x", "c"]);
});
