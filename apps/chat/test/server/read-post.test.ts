/**
 * read_post for agents (app.ts `readAsAgent`, later-agents.ts `read`) on the fixture server: a comm thread names a post as set_emoji does,
 * and reads it whole with its `<room>/<post>` id, author and time, then its thread; a bad or unknown id answers one sentence. A read
 * reaches every room search_messages reaches, so the agent need not be in the room, while a tool that writes keeps the member rule.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=120000 test/server/read-post.test.ts
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FIXTURE_AGENTS as agents } from "../../server/fixture/seed.ts";
import { start, type Running } from "./helpers.ts";

describe("an agent's read_post on the fixture server", () => {
  let s: Running;
  let comm: string;
  const read = (message: string | undefined, thread = comm) =>
    s.send<{ room: string; post: string; text: string; error?: string }>("GET", `/api/threads/${encodeURIComponent(thread)}/post${message === undefined ? "" : `?message=${encodeURIComponent(message)}`}`);
  before(async () => {
    s = await start({ wordMs: 1 });
    comm = s.app.agents.record(agents.crawler)!.comm!.ch_cutover!;
  });
  after(async () => {
    await s.close();
  });

  test("a bare post id reads the post whole, then its thread in the lines a reminder shows", async () => {
    const posts = s.app.agentStore.postsOf("ch_cutover");
    const reply = posts.find(p => p.threadRoot && p.deletedAt === undefined)!;
    const answer = await read(reply.id);
    assert.equal(answer.status, 200, answer.body.error);
    assert.equal(answer.body.room, "ch_cutover");
    assert.equal(answer.body.post, reply.id);
    const [where, header, ...rest] = answer.body.text.split("\n");
    assert.match(where!, new RegExp(`^ch_cutover/${reply.id} in #pi-cutover, a reply in the thread of ${reply.threadRoot}, \\d{4}-\\d\\d-\\d\\d\\.$`));
    assert.match(header!, new RegExp(`^\\[post ${reply.seq} \\(${reply.id}\\) from .+, at \\d\\d:\\d\\d:\\d\\dZ\\]$`), "the header a held call uses (moved.ts postHeader)");
    assert.ok(rest.join("\n").includes(reply.text), "the post's whole text follows its header");
    const root = posts.find(p => p.id === reply.threadRoot)!;
    assert.match(answer.body.text, /\n\nThe rest of its thread, \d+ repl(y|ies) in all:\n/);
    assert.match(answer.body.text, new RegExp(`^\\[post ${root.seq} \\(${root.id}\\) from `, "m"), "the thread shows its root under the same header");
    assert.equal(answer.body.text.split(`(${reply.id}) from`).length, 2, "the named post shows once");
  });

  test("a room-qualified id names the same post", async () => {
    const reply = s.app.agentStore.postsOf("ch_cutover").find(p => p.threadRoot && p.deletedAt === undefined)!;
    assert.equal((await read(`ch_cutover/${reply.id}`)).body.text, (await read(reply.id)).body.text);
  });

  test("a root job filed under the agent, such as its duty job, reads the agent's posts, and still sets no reaction (fable auditor's Area review, 11-26)", async () => {
    const job = (await s.send<{ thread: string }>("POST", "/api/agents", { name: "Area review duty 261126-0650", kind: "job", parent: agents.crawler })).body.thread;
    const reply = s.app.agentStore.postsOf("ch_cutover").find(p => p.threadRoot && p.deletedAt === undefined)!;
    const answer = await read(`ch_cutover/${reply.id}`, job);
    assert.equal(answer.status, 200, answer.body.error);
    assert.equal(answer.body.text, (await read(`ch_cutover/${reply.id}`)).body.text, "the job reads the post as the agent's comm thread does");
    const react = await s.send<{ error?: string }>("POST", `/api/threads/${encodeURIComponent(job)}/reactions`, { message: `ch_cutover/${reply.id}`, emoji: "👀", on: true });
    assert.equal(react.status, 404, JSON.stringify(react.body));
    assert.match(react.body.error!, /is no agent's comm thread or work thread; call set_emoji from the agent's own thread\./);
  });

  test("a post in a channel the agent is not in reads whole with its thread, every post the search lists there, and a tool that writes is still refused", async () => {
    // On 11-30 the jobs of three blind runs made 16 read_post calls on a channel their agent was not in, each refused, then read the same posts with search_messages.
    const crawler = s.app.agents.record(agents.crawler)!;
    const general = s.app.groups.row("ch_general")!;
    assert.ok(!general.members.some(m => m.agent === crawler.id) && !crawler.comm?.ch_general, "Crawler VP is not in #general");
    const posts = s.app.agentStore.postsOf("ch_general").filter(p => p.deletedAt === undefined);
    const [root, reply] = [posts.find(p => !p.threadRoot)!, posts.find(p => p.threadRoot)!];
    const cursors = () => JSON.stringify([s.app.agentStore.rooms.feed[crawler.id], s.app.agentStore.rooms.commFeed?.[comm]]);
    const before = cursors();
    const answer = await read(`ch_general/${root.id}`);
    assert.equal(answer.status, 200, answer.body.error);
    assert.deepEqual([answer.body.room, answer.body.post], ["ch_general", root.id]);
    const [where, header, body] = answer.body.text.split("\n");
    assert.match(where!, new RegExp(`^ch_general/${root.id} in #general, \\d{4}-\\d\\d-\\d\\d\\.$`));
    assert.match(header!, new RegExp(`^\\[post ${root.seq} \\(${root.id}\\) from Sieun \\(owner\\), at \\d\\d:\\d\\d:\\d\\dZ\\]$`));
    assert.equal(body, root.text, "the post is whole");
    assert.match(answer.body.text, /\n\nThe rest of its thread, 1 reply in all:\n/);
    assert.ok(answer.body.text.includes(reply.text), "its thread follows");
    const listed = await s.get<{ total: number; hits: { messageId: string }[] }>("/api/search?q=*&in=ch_general&limit=100");
    assert.deepEqual(listed.hits.map(hit => hit.messageId).sort(), posts.map(p => p.id).sort(), "search_messages lists the same posts of the channel");
    for (const hit of listed.hits) assert.equal((await read(`ch_general/${hit.messageId}`)).status, 200, `read_post opens the hit ${hit.messageId}`);
    const job = (await s.send<{ thread: string }>("POST", "/api/agents", { name: "export history page", kind: "job", parent: agents.crawler })).body.thread;
    assert.equal((await read(`ch_general/${root.id}`, job)).body.text, answer.body.text, "a job of the agent reads it too");
    assert.equal(cursors(), before, "a read in a room the agent is not in moves none of its read marks");
    const message = `ch_general/${root.id}`;
    const refused = /^Crawler VP is not in room ch_general; name a post in its DM dm_crawler-vp or in a channel it is in, such as dm_crawler-vp\/p12\.$/;
    for (const [tool, path, input] of [
      ["set_emoji", "reactions", { message, emoji: "👀", on: true }], ["save_message", "later", { message, state: "open" }],
      ["edit_message", "edits", { message, text: "Morning." }],
    ] as const) {
      const write = await s.send<{ error?: string }>("POST", `/api/threads/${encodeURIComponent(comm)}/${path}`, input);
      assert.equal(write.status, 404, `${tool}: ${JSON.stringify(write.body)}`);
      assert.match(write.body.error!, refused, `${tool} keeps the member rule and its sentence`);
    }
    assert.deepEqual(s.app.agentStore.postsOf("ch_general").find(p => p.id === root.id)!.reactions ?? [], root.reactions ?? [], "no reaction was set");
  });

  test("a Solo room and another agent's DM read too, as search_messages with in reaches them, and a read there marks nothing read in the agent's own DM", async () => {
    const crawler = s.app.agents.record(agents.crawler)!;
    const solo = s.app.groups.row("so_0f1e0001")!;
    assert.ok(!solo.members.some(m => m.agent === crawler.id), "Crawler VP is not in the Solo room");
    const inSolo = await read("so_0f1e0001/p2");
    assert.equal(inSolo.status, 200, inSolo.body.error);
    assert.match(inSolo.body.text, /^so_0f1e0001\/p2 in Solo "relay protocol", \d{4}-\d\d-\d\d\.\n\[post 2 \(p2\) from Vent, at /);
    const dmThread = s.app.agents.roomThread(crawler);
    // The DM thread is in a run, so each post read_post shows it counts as read (`readAsAgent`).
    const cursor = s.app.agentStore.rooms.feed[crawler.id]!;
    cursor.read = { at: Date.now(), seen: [] };
    const own = s.app.agentStore.postsOf(crawler.room).find(p => p.deletedAt === undefined)!;
    assert.equal((await read(`${crawler.room}/${own.id}`, dmThread)).status, 200);
    assert.ok(cursor.read.seen.some(seen => seen.startsWith(`${own.id}@`)), "a post of its own DM counts as read");
    const mark = () => JSON.stringify(s.app.agentStore.rooms.feed[crawler.id]!.read);
    const before = mark();
    const vent = s.app.agentStore.postsOf("dm_vent").filter(p => p.deletedAt === undefined);
    for (const thread of [comm, dmThread]) {
      const answer = await read(`dm_vent/${vent[0]!.id}`, thread);
      assert.equal(answer.status, 200, answer.body.error);
      assert.deepEqual([answer.body.room, answer.body.post], ["dm_vent", vent[0]!.id]);
      assert.match(answer.body.text, new RegExp(`^dm_vent/${vent[0]!.id} in Vent's DM, \\d{4}-\\d\\d-\\d\\d\\.\\n`));
      assert.ok(answer.body.text.includes(vent[0]!.text), "the post is whole");
    }
    assert.equal(mark(), before, `a read of dm_vent/${vent[0]!.id} from the DM's own thread counts no post of ${crawler.room} as read`);
    const listed = await s.get<{ hits: { conversation: { id: string }; messageId: string; where: string }[] }>("/api/search?q=*&in=dm_vent&limit=100");
    const hits = listed.hits.filter(hit => hit.conversation.id === "dm_vent" && /^p\d+$/.test(hit.messageId));
    for (const hit of hits) assert.equal((await read(`dm_vent/${hit.messageId}`)).status, 200, `read_post opens the hit dm_vent/${hit.messageId}`);
    const save = await s.send<{ error?: string }>("POST", `/api/threads/${encodeURIComponent(comm)}/later`, { message: `dm_vent/${vent[0]!.id}`, state: "open" });
    assert.match(save.body.error!, /^Crawler VP is not in room dm_vent; name a post in its DM/, "save_message keeps the member rule there");
  });

  test("an id that names no channel, Solo room or DM, such as a search hit inside a job, answers what read_post reads and the search that reads the hit", async () => {
    const job = (await s.send<{ thread: string }>("POST", "/api/agents", { name: "relay port check", kind: "job", parent: agents.crawler })).body.thread;
    for (const room of [job, `${job}:1`, "ch_nosuchroom", "dm_no-such-agent", agents.vent]) {
      const answer = await read(`${room}/e12`);
      assert.equal(answer.status, 404, JSON.stringify(answer.body));
      assert.equal(answer.body.error, `No channel, Solo room or DM has the id ${room}; read_post reads a post in one of those, such as ch_1a2b3c4d/p12 or dm_vent/p7. ` +
        `A search hit inside a job or thread, with an id that ends in /e and a number, is read with search_messages, in: that job and full: true.`);
    }
    const react = await s.send<{ error?: string }>("POST", `/api/threads/${encodeURIComponent(comm)}/reactions`, { message: "ch_nosuchroom/p1", emoji: "👀", on: true });
    assert.match(react.body.error!, /^Crawler VP is not in room ch_nosuchroom; name a post in its DM/, "a tool that writes keeps its sentence for an unknown room");
  });

  test("an unknown post, a missing id and a thread that is no agent's answer one sentence each", async () => {
    for (const [answer, status] of [[await read("p9999"), 404], [await read(undefined), 400], [await read("p1", "no-such-thread"), 404]] as const) {
      assert.equal(answer.status, status, JSON.stringify(answer.body));
      assert.match(answer.body.error!, /^[^\n]+\.$/);
    }
  });
});
