/**
 * A page tells with no read whether an answer it read before its live socket joined missed an event (shared/event-marks.ts): each /api
 * answer names the server's count of sent events as it began, and a socket's hello names the count at the last event of each type.
 */
import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { EVENTS_HEADER, holdsEvents, olderMark } from "../../web/src/lib/api/shared/event-marks.ts";
import type { LiveEvent } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

type Hello = Extract<LiveEvent, { type: "hello" }>;
const isHello = (event: LiveEvent): event is Hello => event.type === "hello";

let chat: Running | undefined;
after(() => chat?.close());

test("an answer begun before a room event misses it at the next hello, and one begun after it holds it", async () => {
  chat = await start();
  const mark = async (path: string) => (await fetch(`${chat!.base}${path}`)).headers.get(EVENTS_HEADER) ?? undefined;
  const hello = async () => {
    const live = await chat!.live();
    const event = await live.waitFor(isHello);
    live.close();
    return event.events;
  };

  const before = await mark("/api/rooms");
  assert.match(before ?? "", /^[0-9a-f]{8}:\d+$/);
  const quiet = await hello();
  assert.equal(holdsEvents(before, quiet, ["room"]), true, "no room event since the answer");

  assert.equal((await chat.send("POST", "/api/rooms", { kind: "channel", name: "event-marks", members: [] })).status, 200);
  const joined = await hello();
  assert.ok((joined.last.room ?? 0) > (quiet.last.room ?? 0), "the room event was counted");
  assert.equal(holdsEvents(before, joined, ["room"]), false, "the answer began before the room event");
  assert.equal(holdsEvents(await mark("/api/rooms"), joined, ["room"]), true, "an answer begun after the event holds it");
  // The same answer missed no event of a type the server did not send since.
  assert.equal(holdsEvents(before, joined, ["owner_settings"]), true);
});

test("an answer no event changes always holds, and one of another boot or with no mark never does", () => {
  const sent = { boot: "aaaaaaaa", last: { room: 7 } };
  assert.equal(holdsEvents(undefined, undefined, []), true);
  assert.equal(holdsEvents("aaaaaaaa:7", sent, ["room"]), true);
  assert.equal(holdsEvents("aaaaaaaa:6", sent, ["room"]), false);
  assert.equal(holdsEvents("aaaaaaaa:0", sent, ["later"]), true);
  assert.equal(holdsEvents("bbbbbbbb:9", sent, ["room"]), false);
  assert.equal(holdsEvents(undefined, sent, ["room"]), false);
  assert.equal(holdsEvents("aaaaaaaa:9", undefined, ["room"]), false);
});

// A room's items and its header are read with one wait, and the header's answer may be the one begun first.
test("of two answers' marks the older one holds for both, and marks of two boots or a missing one hold for neither", () => {
  assert.equal(olderMark("aaaaaaaa:7", "aaaaaaaa:9"), "aaaaaaaa:7");
  assert.equal(olderMark("aaaaaaaa:9", "aaaaaaaa:7"), "aaaaaaaa:7");
  assert.equal(olderMark("aaaaaaaa:7", "bbbbbbbb:9"), undefined);
  assert.equal(olderMark("aaaaaaaa:7", undefined), undefined);
});
