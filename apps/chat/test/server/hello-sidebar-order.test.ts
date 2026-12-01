/**
 * A hello carries the sidebar as it is when the hello goes out. The server reads the For you count before it sends a hello or a
 * `sidebar` event, and until 11-30 it built the sidebar's rows before that read: a hello whose read took longer than a `sidebar` event's
 * went out after the event with rows from before it, and the page, which takes each one whole, showed the older rows until the next
 * change. The test holds the hello's count read, adds a channel, and waits for the `sidebar` event that lists it before the hello goes.
 * Since 11-30 a socket gets no sidebar event before its hello (app.ts `sidebarNow`), so a second socket, which has its hello, waits for it.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/hello-sidebar-order.test.ts
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { LiveEvent, Sidebar } from "../../web/src/lib/api/types.ts";
import { start, type Running } from "./helpers.ts";

let s: Running;
before(async () => {
  s = await start();
});
after(async () => {
  await s.close();
});

test("a hello that waited for its For you count lists a channel made meanwhile, as the sidebar event before it did", async () => {
  const greeted = await s.live();
  await greeted.waitFor(event => event.type === "hello");
  const boards = s.app.boards;
  const count = boards.forYouCount.bind(boards);
  let answer!: () => void;
  const held = new Promise<void>(done => (answer = done));
  let hold = true;
  boards.forYouCount = async now => {
    if (hold) await held;
    return count(now);
  };
  // The server starts a socket's hello, and its count read, before the socket's open reaches this side, so that read waits. A read
  // from here on, the sidebar event's among them, goes through.
  const live = await s.live();
  hold = false;
  const made = await s.send<{ id: string }>("POST", "/api/rooms", { kind: "channel", name: `hello-order-${Date.now().toString(36)}`, members: [] });
  assert.equal(made.status, 200);
  const lists = (sidebar: Sidebar): boolean => sidebar.channels.some(channel => channel.id === made.body.id);
  await greeted.waitFor(event => event.type === "sidebar" && lists(event.sidebar));
  assert.equal(live.events.some(event => event.type === "hello" || event.type === "sidebar"), false, "the hello still waits for its count, and no sidebar event goes before it");
  answer();
  const hello = await live.waitFor((event): event is Extract<LiveEvent, { type: "hello" }> => event.type === "hello");
  assert.equal(lists(hello.sidebar), true, "the hello, sent after the sidebar event, has the channel the event listed");
  boards.forYouCount = count;
  live.close();
  greeted.close();
});
