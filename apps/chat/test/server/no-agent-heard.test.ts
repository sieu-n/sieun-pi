/**
 * The owner's posts no agent heard (server/unheard.ts, group-rooms.ts rule 9). On 11-30 #ops-playground had no agent member: his p13, a
 * root post that named nobody, and p14 under it went to no agent and sat 14 hours with nothing on the page. A post that wakes nobody reads
 * `unheard` until a later post brings it to an agent, and a member that joins and wakes on every post gets each such post, oldest first,
 * under a line with its age.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/no-agent-heard.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Item, LiveEvent, Room, TimelinePage } from "../../web/src/lib/api/types.ts";
import type { RoomPost } from "../../server/agent-store.ts";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import type { FixtureHost } from "../../server/host/fixture.ts";
import type { SubmitInput } from "../../server/host/types.ts";
import { unheard } from "../../server/unheard.ts";
import { start, until, type LiveClient, type Running } from "./helpers.ts";

type Message = Extract<Item, { kind: "message" }>;
const posts = async (s: Running, room: string): Promise<Message[]> =>
  (await s.get<TimelinePage>(`/api/c/${room}/items?limit=200`)).items.filter((i): i is Message => i.kind === "message");
const replies = async (s: Running, room: string, root: string): Promise<Message[]> =>
  (await s.get<{ items: Message[] }>(`/api/c/${room}/replies/${root}`)).items;
const marks = (list: Message[]): [string, boolean][] => list.map(p => [p.id, p.unheard === true]);
/** A live socket that watches `room`, once the server has taken the watch: its answer opens with the room's status. */
async function watching(s: Running, room: string): Promise<LiveClient> {
  const live = await s.live();
  live.watch(room);
  await live.waitFor((e: LiveEvent) => e.type === "status" && e.conversation === room);
  return live;
}

describe("the rule", () => {
  const post = (seq: number, author: string, extra: Partial<RoomPost> = {}): RoomPost =>
    ({ room: "ch_x", id: `p${seq}`, seq, author, text: "", images: [], at: seq, requestId: `r${seq}`, deliveries: [], ...extra }) as RoomPost;
  const to = (target: string) => ({ deliveries: [{ target, state: "delivered" as const, attempts: 1, at: 0, requestId: "d" }] });

  test("his post with no delivery is unheard, and an agent's post, a delivered post, a deleted post and a test send never are", () => {
    const all = [post(1, "owner"), post(2, "ag_a"), post(3, "owner", to("ag_a")), post(4, "owner", { deletedAt: 9 }), post(5, "owner", { testSend: { by: "job", reason: "walk", at: 5 } }), post(6, "owner")];
    assert.deepEqual(all.filter(p => unheard(all, p, "solo")).map(p => p.id), ["p1", "p6"]);
  });

  test("a later post of its thread that an agent wrote or that reached an agent ends it, and his own later reply that reached none does not", () => {
    const quiet = [post(1, "owner"), post(2, "owner", { threadRoot: "p1" })];
    assert.deepEqual(quiet.filter(p => unheard(quiet, p, "channel")).map(p => p.id), ["p1", "p2"], "#ops-playground p13 and p14");
    const named = [...quiet, post(3, "owner", { threadRoot: "p1", ...to("ag_a") })];
    assert.deepEqual(named.filter(p => unheard(named, p, "channel")).map(p => p.id), [], "his reply that names an agent carries the thread so far");
    assert.deepEqual(named.filter(p => unheard(named, p, "channel", new Set(["p3"]))).map(p => p.id), ["p1", "p2"], "without that reply both read unheard");
    const answered = [...quiet, post(3, "ag_a", { threadRoot: "p1" })];
    assert.deepEqual(answered.filter(p => unheard(answered, p, "channel")).map(p => p.id), []);
    const other = [...quiet, post(3, "owner"), post(4, "ag_a", { threadRoot: "p3" })];
    assert.deepEqual(other.filter(p => unheard(other, p, "channel")).map(p => p.id), ["p1", "p2"], "an agent in another thread heard neither");
  });

  test("in a channel a later channel post that reached an agent carries the channel posts before it, and in a Solo room it carries none", () => {
    const all = [post(1, "owner"), post(2, "owner", { threadRoot: "p1" }), post(3, "owner", to("ag_a"))];
    assert.deepEqual(all.filter(p => unheard(all, p, "channel")).map(p => p.id), ["p2"], "the root went along as the channel before p3, its thread reply did not");
    assert.deepEqual(all.filter(p => unheard(all, p, "solo")).map(p => p.id), ["p1", "p2"]);
    const inThread = [post(1, "owner"), post(2, "ag_a"), post(3, "owner", { threadRoot: "p2", ...to("ag_a") })];
    assert.deepEqual(inThread.filter(p => unheard(inThread, p, "channel")).map(p => p.id), ["p1"], "a delivered reply in another thread carries no channel post");
  });
});

describe("a channel with no agent member", () => {
  let s: Running;
  let host: FixtureHost;
  let room: Room;
  const submits: { thread: string; input: SubmitInput }[] = [];
  before(async () => {
    s = await start({ wordMs: 0 });
    host = s.host as FixtureHost;
    host.beforeSubmit = (thread, input) => void submits.push({ thread, input });
    const made = await s.send("POST", "/api/rooms", { kind: "channel", name: "ops-playground" });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    room = made.body;
  });
  after(async () => {
    await s.close();
  });
  const roomSubmits = () => submits.filter(x => x.input.requestId?.startsWith(`d:${room.id}:`));

  test("his root post that names nobody and his reply under it reach no agent, and each reads unheard", async () => {
    const root = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: can you make it take any handle?", requestId: "nah-1" });
    assert.equal(root.status, 200, JSON.stringify(root.body));
    assert.deepEqual(root.body.deliveries, []);
    assert.equal(root.body.item.unheard, true, "the send's own answer carries the mark, so the line shows with the post");
    const reply = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: make it a separate playground", requestId: "nah-2", threadRoot: "p1" });
    assert.equal(reply.body.item.unheard, true);
    assert.deepEqual(marks(await posts(s, room.id)), [["p1", true]]);
    assert.deepEqual(marks(await replies(s, room.id, "p1")), [["p2", true]]);
    assert.equal(roomSubmits().length, 0);
  });

  test("a member added as mentions-only gets none of them", async () => {
    const added = await s.send("POST", `/api/rooms/${room.id}/members`, { agents: [agents.frontend], wakeOn: "none" });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    assert.deepEqual(marks(await posts(s, room.id)), [["p1", true]]);
    assert.equal(roomSubmits().length, 0);
  });

  test("an agent he adds gets both posts, oldest first, each under a line with its age, and the marks go for every watcher", async () => {
    const live = await watching(s, room.id);
    const added = await s.send("POST", `/api/rooms/${room.id}/members`, { agents: [agents.vent] });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    await until(async () => roomSubmits().length, n => n === 2);
    const comm = s.app.agents.record(agents.vent)!.comm![room.id]!;
    assert.deepEqual(roomSubmits().map(x => [x.thread, x.input.requestId, x.input.ownerTurn]), [
      [comm, `d:${room.id}:p1:${agents.vent}`, true], [comm, `d:${room.id}:p2:${agents.vent}`, true],
    ]);
    const [first, second] = roomSubmits().map(x => x.input.text!);
    assert.match(first!, /^\[written 1 min ago at \d\d:\d\dZ; no agent in #ops-playground got it then, and it comes to you because you joined now\]\n\n\[#ops-playground · post 1 from You \(owner\) · hops 0\]\n\nquiet: can you make it take any handle\?/);
    assert.match(second!, /^\[written 1 min ago at [^\]]+\]\n\n\[#ops-playground · post 2 from You \(owner\) · hops 0\]\n\(a reply in the thread of post 1; your answer goes in that thread\)\n\nquiet: make it a separate playground/);
    const page = await until(() => posts(s, room.id), p => p[0]!.deliveries.every(d => d.state !== "queued"));
    assert.deepEqual(marks(page), [["p1", false]]);
    assert.deepEqual(page[0]!.deliveries.map(d => d.target), [agents.vent], "the mentions-only member got none");
    assert.deepEqual(marks(await replies(s, room.id, "p1")), [["p2", false]]);
    const sent = (await live.waitFor((e: LiveEvent) => e.type === "items" && e.conversation === room.id && e.items.some(i => i.kind === "message" && i.id === "p2" && i.deliveries.length > 0))) as Extract<LiveEvent, { type: "items" }>;
    assert.deepEqual(sent.items.flatMap(i => (i.kind === "message" ? [[i.id, i.unheard === true]] : [])), [["p1", false], ["p2", false]]);
    live.close();
    assert.equal(s.app.agentStore.postsOf(room.id).every(p => p.deliveries?.every(d => d.late === true)), true, "the stored delivery keeps its mark for a retry");
  });

  test("his next root post reaches the member as any post does, and his reply in the old thread reaches it too", async () => {
    const root = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: and one more", requestId: "nah-3" });
    assert.deepEqual(root.body.deliveries.map((d: { target: string }) => d.target), [agents.vent]);
    assert.equal(root.body.item.unheard, undefined);
    const reply = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: hello?", requestId: "nah-4", threadRoot: "p1" });
    assert.deepEqual(reply.body.deliveries.map((d: { target: string }) => d.target), [agents.vent]);
    await until(async () => roomSubmits().length, n => n === 4);
    assert.doesNotMatch(roomSubmits().at(-1)!.input.text!, /^\[written /, "a post it got when he wrote it opens with no age");
  });
});

describe("where the mark never shows, and what ends it", () => {
  let s: Running;
  before(async () => {
    s = await start({ wordMs: 0 });
  });
  after(async () => {
    await s.close();
  });
  const channel = async (name: string, extra: Record<string, unknown> = {}): Promise<Room> => {
    const made = await s.send("POST", "/api/rooms", { kind: "channel", name, ...extra });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return made.body;
  };

  test("a post that reached a member, a DM post and a Solo room's post carry none", async () => {
    const room = await channel("heard", { members: [agents.vent] });
    const sent = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: hi", requestId: "heard-1" });
    assert.equal(sent.body.item.unheard, undefined);
    const dm = s.app.agents.record(agents.vent)!.room;
    const direct = await s.send("POST", `/api/c/${dm}/send`, { text: "quiet: hi", requestId: "heard-2" });
    assert.equal(direct.status, 200, JSON.stringify(direct.body));
    assert.equal(direct.body.item.unheard, undefined);
    assert.equal((await posts(s, dm)).some(p => p.unheard), false);
    const solo = await s.send("POST", "/api/rooms", { kind: "solo", agenda: "quiet: a note", members: [agents.vent] });
    assert.equal((await posts(s, solo.body.id)).some(p => p.unheard), false);
  });

  test("his later reply that names an agent ends it for the root and for his earlier reply, and their rows go again without it", async () => {
    const room = await channel("named-later");
    await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: first", requestId: "later-1" });
    await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: second", requestId: "later-2", threadRoot: "p1" });
    const live = await watching(s, room.id);
    const named = await s.send("POST", `/api/c/${room.id}/send`, { text: "quiet: @Vent this one", requestId: "later-3", threadRoot: "p1", mentions: [agents.vent] });
    assert.deepEqual(named.body.deliveries.map((d: { target: string }) => d.target), [agents.vent]);
    const sent = (await live.waitFor((e: LiveEvent) => e.type === "items" && e.conversation === room.id && e.items.some(i => i.id === "p3"))) as Extract<LiveEvent, { type: "items" }>;
    assert.deepEqual(sent.items.flatMap(i => (i.kind === "message" ? [[i.id, i.unheard === true]] : [])), [["p1", false], ["p2", false], ["p3", false]]);
    live.close();
  });

  test("an archived room shows none, and a real agent added to a walk's test room gets none of its posts", async () => {
    const old = await channel("gone");
    await s.send("POST", `/api/c/${old.id}/send`, { text: "quiet: note", requestId: "gone-1" });
    assert.deepEqual(marks(await posts(s, old.id)), [["p1", true]]);
    assert.equal((await s.send("PATCH", `/api/rooms/${old.id}`, { archived: true })).status, 200);
    assert.deepEqual(marks(await posts(s, old.id)), [["p1", false]]);

    const walk = await channel("walk-room", { test: true });
    await s.send("POST", `/api/c/${walk.id}/send`, { text: "quiet: a walk's post", requestId: "walk-1" });
    assert.deepEqual(marks(await posts(s, walk.id)), [["p1", true]], "a walk's room shows the line, for the walk");
    const submits: SubmitInput[] = [];
    (s.host as FixtureHost).beforeSubmit = (_thread, input) => void submits.push(input);
    await s.send("POST", `/api/rooms/${walk.id}/members`, { agents: [agents.vent] });
    const tester = await s.send("POST", "/api/agents", { kind: "chat", name: "walk tester", test: true });
    await s.send("POST", `/api/rooms/${walk.id}/members`, { agents: [tester.body.id] });
    await until(async () => submits.filter(i => i.requestId?.startsWith(`d:${walk.id}:`)).length, n => n === 1);
    assert.deepEqual((await posts(s, walk.id))[0]!.deliveries.map(d => d.target), [tester.body.id], "only the test agent, since a test room wakes no real agent");
  });
});
