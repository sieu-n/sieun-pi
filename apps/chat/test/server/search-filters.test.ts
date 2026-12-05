/**
 * Search filters for people and agents alike (owner, #sw-factory-build p115: "search에서 filter 직관적으로 할수 있어야됨 (especially for
 * humans, and allow the same filter feature for Agents too) . 일단 큰 소스 (by which agent/user), in root message, in thread, diggen in
 * some internal tool call"). `from` and `place` take many values, names stand in for ids, and every hit says where it sits and links there.
 */
import assert from "node:assert/strict";
import { after, before, describe as suite, test } from "node:test";
import type { SearchHit, SearchPlace, SearchResult } from "../../web/src/lib/api/types.ts";
import { FIXTURE_AGENTS as agents, FIXTURE_IDS as ids } from "../../server/fixture/seed.ts";
import { startOwnMeili } from "../../server/meili.ts";
import { and, eq, holds, not, SearchEngine, type EntryDoc, type PostDoc } from "../../server/search-engine.ts";
import { hitLink, parseHas, parseQuery, SEARCH_PLACES, threadTitle } from "../../server/search.ts";
import { describe, indexedAuthor } from "../../server/search-snippet.ts";
import { start, type Running } from "./helpers.ts";

const ids_ = (result: SearchResult) => result.hits.map(hit => hit.id).sort();

suite("search filters", () => {
  let s: Running;
  before(async () => { s = await start(); });
  after(() => s.close());
  const search = (query: string) => s.get<SearchResult>(`/api/search?q=relay&limit=100&${query}`);
  /**
   * Runs `measure` until the `control` search reads the same hits before and after it, and gives what that run measured, so the sums and
   * lists a test compares come from one state of the index. The fixture's agents write at real time after the server starts and after each
   * post: at box load 330 to 660 on 12-05 their notes, such as QUIET_NOTE ("Read the relay log and the board..."), reached search between
   * two searches of one measurement, 14 entries of the work threads, and a sum of places was 14 more than the search of all of them.
   */
  const steady = async <T>(measure: () => Promise<T>, control = () => search("")): Promise<T> => {
    for (let run = 1; ; run++) {
      const before = ids_(await control());
      const measured = await measure();
      const after = ids_(await control());
      if (JSON.stringify(after) === JSON.stringify(before)) return measured;
      assert.ok(run < 20, `the index changed during each of ${run} runs`);
    }
  };

  test("each hit's where is root, thread or tool: rooms hold root and thread, threads only thread, and jobs and tools only tool", async () => {
    const { all, rooms, thread, tool, roomsAndThreads } = await steady(async () => {
      const all = await search("");
      const [rooms, thread, tool] = await Promise.all([search("place=channels,dms,solo"), search("place=threads"), search("place=jobs,tools")]);
      return { all, rooms, thread, tool, roomsAndThreads: await search("place=channels,dms,solo,threads") };
    });
    assert.ok(rooms.total > 0 && thread.total > 0 && tool.total > 0);
    assert.equal(rooms.total + tool.total, all.total);
    assert.ok(rooms.hits.every(hit => hit.where === "root" || hit.where === "thread"), "rooms");
    assert.ok(rooms.hits.some(hit => hit.where === "root") && rooms.hits.some(hit => hit.where === "thread"), "rooms hold posts and replies");
    for (const [where, result] of [["thread", thread], ["tool", tool]] as const) assert.ok(result.hits.every(hit => hit.where === where), where);
    assert.deepEqual(ids_(thread), rooms.hits.filter(hit => hit.where === "thread").map(hit => hit.id).sort(), "threads is the replies among the rooms' hits");
    assert.ok(all.hits.filter(hit => hit.kind === "tool").every(hit => hit.where === "tool"));
    assert.deepEqual(ids_(roomsAndThreads), ids_(rooms), "threads adds no hit to the rooms that hold it");
  });

  test("a room's place finds the replies in its threads, and no reply of another kind of room", async () => {
    // Owner, #sw-factory-build p284: "i usually only want to search from either DM or Channel (also dont separate Channel and thread why the fuck would you)".
    const send = async (room: string, text: string, requestId: string, threadRoot?: string) => {
      const sent = await s.send("POST", `/api/c/${room}/send`, { text, requestId, ...(threadRoot ? { threadRoot } : {}) });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      return s.app.agentStore.postsOf(room).find(post => post.requestId === requestId)!;
    };
    // "quiet" keeps the fixture's agents from answering with the words of the post.
    await send(ids.cutoverChannel, "quiet: numbat in a channel's thread", "place-reply-channel", "p1");
    const dmRoot = await send("dm_vent", "quiet: the numbat thread starts in the DM", "place-root-dm");
    await send("dm_vent", "quiet: numbat in a DM's thread", "place-reply-dm", dmRoot.id);
    const found = async (place: string) => (await s.get<SearchResult>(`/api/search?q=numbat&limit=100&from=owner&place=${place}`)).hits.map(hit => `${hit.conversation.id}/${hit.messageId} ${hit.where}`).sort();
    const channelReply = `${ids.cutoverChannel}/${s.app.agentStore.postsOf(ids.cutoverChannel).find(post => post.requestId === "place-reply-channel")!.id} thread`;
    const dmPosts = s.app.agentStore.postsOf("dm_vent");
    const dmReply = `dm_vent/${dmPosts.find(post => post.requestId === "place-reply-dm")!.id} thread`;
    assert.deepEqual(await found("channels"), [channelReply]);
    assert.deepEqual(await found("dms"), [dmReply, `dm_vent/${dmRoot.id} root`].sort());
    assert.deepEqual(await found("threads"), [channelReply, dmReply].sort());
    assert.deepEqual(await found("solo"), []);
    assert.deepEqual(await found("solo,threads"), [channelReply, dmReply].sort(), "threads reaches the rooms no place names, for their replies alone");
    assert.deepEqual(await found("channels,dms"), [channelReply, dmReply, `dm_vent/${dmRoot.id} root`].sort());
    const [channels, dms, both] = await Promise.all(["channels", "dms", "channels,dms"].map(place => s.get<SearchResult>(`/api/search?q=numbat&place=${place}`)));
    assert.equal(both!.total, channels!.total + dms!.total, "the total is the exact count of the two places together");
  });

  test("a root chat's own words are root, and its jobs and every work thread are tool", async () => {
    const words = await s.get<SearchResult>("/api/search?q=clock&place=channels,dms,solo&limit=100");
    assert.ok(words.total > 0 && words.hits.every(hit => hit.conversation.id === ids.solo), "the root chat's own words are root");
    const job = await s.get<SearchResult>("/api/search?q=clock&place=jobs,tools&limit=100");
    assert.ok(job.total > 0 && job.hits.every(hit => hit.conversation.id.startsWith(`${ids.solo}:`)), "its job's words are inside the work");
    const root = await search("place=channels,dms,solo");
    const tool = await search("place=jobs,tools");
    assert.ok(tool.hits.some(hit => hit.conversation.id === ids.vent && hit.role !== "tool"), "a work thread's answer is inside the work");
    assert.ok(tool.hits.some(hit => hit.conversation.id === `${ids.vent}:14`), "a job's entries are inside the work");
    assert.ok(!root.hits.some(hit => hit.conversation.kind === "job"));
  });

  test("channels, dms, solo, jobs and tools split every hit, threads is the replies of the first three, OR-ed within, AND-ed with in and from", async () => {
    // "quiet" keeps Vent from posting an answer, which said "relay" too; its private note still lands at real time, and `steady` waits it out.
    const dm = await s.send("POST", "/api/c/dm_vent/send", { text: "quiet: is the relay up in the DM too", requestId: "filters-place-dm" });
    assert.equal(dm.status, 200, JSON.stringify(dm.body));
    const m = await steady(async () => ({
      all: await search(""),
      by: Object.fromEntries(await Promise.all(SEARCH_PLACES.map(async place => [place, await search(`place=${place}`)] as const))),
      words: await s.get<SearchResult>("/api/search?q=clock&place=solo&limit=100"),
      rootWords: await s.get<SearchResult>("/api/search?q=clock&place=channels,dms,solo&limit=100"),
      mix: await search("place=jobs,threads"),
      channelsAndThreads: await search("place=channels,threads"),
      repeated: await search("place=jobs&place=threads"),
      cased: await search("place=Job,THREAD"),
      typed: await s.get<SearchResult>("/api/search?q=relay%20place:jobs%20place:threads&limit=100"),
      toolCalls: await search("place=tool%20calls"),
      every: await search("place=channels,dms,solo,threads,jobs,tools"),
      none: await search(`in=${ids.cutoverChannel}&place=solo,dms`),
      ownerJobs: await search("from=owner&place=jobs"),
    }));
    const { all, by, mix } = m;
    const inRoom = (hit: SearchHit) => hit.where === "root" || hit.where === "thread";
    const fits: Record<SearchPlace, (hit: SearchHit) => boolean> = {
      channels: hit => inRoom(hit) && hit.conversation.kind === "channel",
      dms: hit => inRoom(hit) && hit.conversation.kind === "dm",
      solo: hit => inRoom(hit) && hit.conversation.kind === "solo",
      threads: hit => hit.where === "thread",
      jobs: hit => hit.where === "tool" && hit.kind !== "tool",
      tools: hit => hit.kind === "tool",
    };
    for (const place of SEARCH_PLACES) {
      assert.ok(by[place]!.total > 0, place);
      assert.ok(by[place]!.hits.every(fits[place]), place);
    }
    const disjoint = SEARCH_PLACES.filter(place => place !== "threads");
    assert.equal(disjoint.reduce((sum, place) => sum + by[place]!.total, 0), all.total);
    assert.deepEqual(disjoint.flatMap(place => by[place]!.hits.map(hit => hit.id)).sort(), ids_(all), "each hit sits in one of the five");
    const replies = (["channels", "dms", "solo"] as const).flatMap(place => by[place]!.hits.filter(hit => hit.where === "thread").map(hit => hit.id)).sort();
    assert.deepEqual(ids_(by.threads!), replies, "threads is the replies among channels, dms and solo");
    assert.ok(by.channels!.hits.some(hit => hit.where === "thread") && by.channels!.hits.some(hit => hit.where === "root"), "a channel's posts and its replies");
    assert.ok(by.solo!.hits.some(hit => hit.conversation.id === ids.soloRoom), "a Solo room's posts");
    assert.deepEqual(ids_(m.words), ids_(m.rootWords), "a root chat's words");
    assert.equal(mix.total, by.jobs!.total + by.threads!.total);
    assert.equal(m.channelsAndThreads.total, by.channels!.total + by.threads!.total - by.channels!.hits.filter(hit => hit.where === "thread").length, "a reply named by two places counts once");
    assert.deepEqual(ids_(m.repeated), ids_(mix));
    assert.deepEqual(ids_(m.cased), ids_(mix));
    assert.deepEqual(ids_(m.typed), ids_(mix));
    assert.deepEqual(ids_(m.toolCalls), ids_(by.tools!));
    assert.deepEqual(ids_(m.every), ids_(all));
    assert.equal(m.none.total, 0);
    assert.ok(m.ownerJobs.hits.every(hit => fits.jobs(hit) && hit.author.id === "owner"));
  });

  test("each hit carries the link that opens it, and a reply names its thread", async () => {
    const all = await search("");
    const reply = all.hits.find(hit => hit.conversation.id === ids.cutoverChannel && hit.messageId === "p3")!;
    assert.equal(reply.where, "thread");
    assert.deepEqual(reply.thread, { root: "p1", title: "@AI harness developer environment VP what still blocks the…" });
    assert.equal(reply.link, "#/c/ch_cutover?thread=p1&m=p3");
    const post = all.hits.find(hit => hit.conversation.id === ids.cutoverChannel && hit.messageId === "p5")!;
    assert.deepEqual([post.where, post.thread, post.link], ["root", undefined, "#/c/ch_cutover?m=p5"]);
    const job = all.hits.find(hit => hit.conversation.id === `${ids.vent}:14`)!;
    assert.equal(job.link, `#/c/${encodeURIComponent(`${ids.vent}:14`)}?m=${job.messageId}`);
    assert.match(job.messageId, /^e\d+$/);
  });

  test("from takes many values as a comma list or repeated, OR-ed, and agent names in any case", async () => {
    const m = await steady(async () => ({
      owner: await search("from=owner"), vent: await search(`from=${agents.vent}`), crawler: await search(`from=${agents.crawler}`),
      both: await search(`from=owner,${agents.vent}`), repeated: await search(`from=owner&from=${agents.vent}`), named: await search("from=Vent"),
      crawlerNamed: await search("from=crawler%20vp"), typed: await s.get<SearchResult>("/api/search?q=relay%20from:owner%20from:vent&limit=100"),
    }));
    assert.ok(m.owner.total > 0 && m.vent.total > 0 && m.crawler.total > 0);
    assert.equal(m.both.total, m.owner.total + m.vent.total);
    assert.deepEqual(ids_(m.repeated), ids_(m.both));
    assert.deepEqual(ids_(m.named), ids_(m.vent));
    assert.deepEqual(ids_(m.crawlerNamed), ids_(m.crawler));
    assert.deepEqual(ids_(m.typed), ids_(m.both));
  });

  test("from an agent finds its posts, its agent messages and its own work, jobs included", async () => {
    const vent = await search(`from=${agents.vent}`);
    assert.ok(vent.hits.every(hit => hit.author.id !== "owner"));
    assert.ok(vent.hits.some(hit => hit.conversation.id === `${ids.vent}:14`), "its job");
    assert.ok(vent.hits.some(hit => hit.conversation.id === ids.generalChannel && hit.where === "thread"), "its channel reply");
  });

  test("filters combine: from, place and in narrow each other", async () => {
    const agentsReplies = await search("from=agents&place=threads");
    assert.ok(agentsReplies.total > 0 && agentsReplies.hits.every(hit => hit.where === "thread" && hit.author.id !== "owner"));
    const ownerTool = await search("from=owner&place=jobs,tools");
    assert.ok(ownerTool.hits.every(hit => hit.where === "tool" && hit.author.id === "owner"));
    const inChannel = await search(`in=${ids.cutoverChannel}&place=threads`);
    assert.ok(inChannel.total > 0 && inChannel.hits.every(hit => hit.conversation.id === ids.cutoverChannel && hit.where === "thread"));
    assert.equal((await search(`in=${ids.cutoverChannel}&place=jobs,tools`)).total, 0);
  });

  test("in takes a channel or Solo room name, with or without #, and an agent name for its DM", async () => {
    const m = await steady(async () => ({
      channel: await search(`in=${ids.cutoverChannel}`), channelName: await search("in=pi-cutover"), channelHash: await search("in=%23PI-Cutover"),
      room: await search(`in=${ids.soloRoom}`), roomName: await search("in=Relay%20Protocol"),
      dm: await search(`in=${agents.vent}`), dmName: await search("in=vent"),
    }), async () => {
      // Vent's DM reaches its comm thread, which only a scoped search reads.
      const [all, dm] = await Promise.all([search(""), search(`in=${agents.vent}`)]);
      return { hits: [...all.hits, ...dm.hits], total: all.total + dm.total };
    });
    assert.ok(m.channel.total > 0);
    assert.deepEqual(ids_(m.channelName), ids_(m.channel));
    assert.deepEqual(ids_(m.channelHash), ids_(m.channel));
    assert.ok(m.room.total > 0);
    assert.deepEqual(ids_(m.roomName), ids_(m.room));
    assert.deepEqual(ids_(m.dmName), ids_(m.dm));
  });

  test("in takes a job's name as a hit shows it, so an agent scopes to a job the way it reads it", async () => {
    const id = `${ids.vent}:14`;
    const job = (await search("")).hits.find(hit => hit.conversation.id === id)!;
    const byId = () => search(`in=${encodeURIComponent(id)}`);
    const { scoped, named } = await steady(async () => ({ scoped: await byId(), named: await search(`in=${encodeURIComponent(job.conversation.name.toUpperCase())}`) }), byId);
    assert.ok(scoped.total > 0);
    assert.deepEqual(ids_(named), ids_(scoped));
  });

  test("an unknown value is a 400 that names it", async () => {
    for (const [query, word] of [["place=inbox", "inbox"], ["place=jobs,nowhere", "nowhere"], ["from=nobody", "nobody"], ["from=owner,nobody", "nobody"], ["in=nowhere", "nowhere"]] as const) {
      const answer = await s.send("GET", `/api/search?q=relay&${query}`);
      assert.equal(answer.status, 400, query);
      assert.match((answer.body as { error: string }).error, new RegExp(`"${word}"`), query);
    }
  });

  test("a reply that just landed is found by place before Meilisearch has it", async () => {
    const sent = await s.send("POST", `/api/c/${ids.cutoverChannel}/send`, { text: "zanzibar relay reply", requestId: "filters-reply", threadRoot: "p1" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const thread = await s.get<SearchResult>("/api/search?q=zanzibar&place=threads");
    assert.equal(thread.total, 1);
    assert.deepEqual([thread.hits[0]!.where, thread.hits[0]!.thread?.root], ["thread", "p1"]);
    assert.deepEqual(ids_(await s.get<SearchResult>("/api/search?q=zanzibar&place=channels")), ids_(thread), "its channel's place finds it too");
    assert.equal((await s.get<SearchResult>("/api/search?q=zanzibar&place=dms,solo")).total, 0);
  });

  test("a filter with no words lists every message it keeps, newest first, and no filter and no words list nothing", async () => {
    const vent = await s.get<SearchResult>(`/api/search?q=&from=${agents.vent}&limit=100`);
    assert.ok(vent.total > 0 && vent.hits.length > 0);
    assert.ok(vent.hits.every(hit => hit.author.id !== "owner"));
    assert.deepEqual(vent.hits.map(hit => hit.at), [...vent.hits.map(hit => hit.at)].sort((a, b) => b - a), "newest first");
    const room = await s.get<SearchResult>(`/api/search?in=${ids.cutoverChannel}&sort=relevance&limit=100`);
    assert.ok(room.total > 0 && room.hits.every(hit => hit.conversation.id === ids.cutoverChannel));
    assert.deepEqual(await s.get<SearchResult>("/api/search?q=&limit=100"), { hits: [], total: 0 });
  });

  test("has keeps room posts with a link, a reaction or a save, AND-ed, and no thread entry", async () => {
    const send = async (text: string, requestId: string) => {
      const sent = await s.send<{ item: { id: string } }>("POST", `/api/c/${ids.cutoverChannel}/send`, { text, requestId });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      return s.app.agentStore.postsOf(ids.cutoverChannel).find(post => post.requestId === requestId)!;
    };
    const linked = await send("the wombat notes are at https://example.com/wombat", "has-link");
    const reacted = await send("wombat with a reaction", "has-reaction");
    await send("wombat with nothing", "has-none");
    assert.equal((await s.send("POST", `/api/c/${ids.cutoverChannel}/posts/${reacted.id}/reactions`, { emoji: "+1" })).status, 200);
    assert.equal((await s.send("POST", "/api/later", { room: ids.cutoverChannel, post: linked.id })).status, 200);
    assert.equal((await s.send("POST", `/api/c/${ids.cutoverChannel}/posts/${reacted.id}/pin`, { pinned: true })).status, 200);
    // The fixture's agents answer in the channel with the words of the post, so only the owner's posts are counted.
    const posts = (query: string) => s.get<SearchResult>(`/api/search?${query}&from=owner&limit=100`).then(result => result.hits.map(hit => hit.messageId).sort());
    assert.deepEqual(await posts("q=wombat&has=link"), [linked.id]);
    assert.deepEqual(await posts("q=wombat%20has:reaction"), [reacted.id]);
    assert.deepEqual(await posts("q=wombat&has=saved"), [linked.id]);
    assert.deepEqual(await posts("q=wombat%20is:saved%20has:link"), [linked.id]);
    assert.deepEqual(await posts("q=wombat&has=saved,reaction"), []);
    assert.deepEqual(await posts("q=wombat%20is:pinned"), [reacted.id]);
    assert.equal((await s.send("POST", `/api/c/${ids.cutoverChannel}/posts/${reacted.id}/pin`, { pinned: false })).status, 200);
    assert.deepEqual(await posts("q=wombat&has=pin"), [], "an un-pinned post leaves has:pin");
    assert.ok((await s.get<SearchResult>("/api/search?has=link&limit=100")).hits.every(hit => hit.kind === "post"), "a filter with no words");
    assert.equal((await s.send("GET", "/api/search?q=wombat&has=file")).status, 400);
  });

  test("a duty push the chat typed as the owner's turn is no word of his, and from=agents leaves it out too", async () => {
    const pushed = await s.send("POST", `/api/c/${ids.solo}/send`, { text: "[d9 push 2026-10-23T04:07Z] quokka found in your chat", requestId: "filters-push" });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.body));
    const said = await s.send("POST", `/api/c/${ids.solo}/send`, { text: "does the quokka still show", requestId: "filters-said" });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    const all = await s.get<SearchResult>("/api/search?q=quokka");
    const push = all.hits.find(hit => hit.kind === "message" && hit.snippet.includes("found in your chat"))!;
    assert.deepEqual([push.role, push.author.kind, push.author.name], ["system", "system", "Duty"]);
    const owner = await s.get<SearchResult>("/api/search?q=quokka&from=owner");
    assert.deepEqual(owner.hits.map(hit => hit.role), ["owner"]);
    const agentsSaid = await s.get<SearchResult>("/api/search?q=quokka&from=agents");
    assert.ok(agentsSaid.total > 0 && agentsSaid.hits.every(hit => hit.role === "agent"), "the echo turns, and no push");
  });
});

suite("the pieces filters are built from", () => {
  const reply = { id: "p_ch_p9", source: "post", kind: "room.reply", text: "x", reactions: "", at: 1, tier: 0, author: "owner", room: "ch", post: "p9", dm: false, listed: true, ownerPost: true, has: ["link"] } satisfies PostDoc;
  const entry = { id: "e1_x", source: "entry", text: "x", at: 1, tier: 0, kind: "pi.user", author: "owner", entry: 1, threads: ["t"], convs: ["t:1"], keys: ["t:1"], channelCopy: false } satisfies EntryDoc;

  test("a pending document meets the where filter in memory as Meilisearch reads it", () => {
    assert.ok(holds(and(eq("source", "post"), eq("kind", "room.reply")), reply));
    assert.ok(!holds(not(eq("kind", "room.reply")), reply));
    // A document with no kind of a post, as one indexed before posts had it, is a top-level post, as `NOT (kind = ...)` reads it.
    const { kind: _kind, ...bare } = reply;
    assert.ok(holds(not(eq("kind", "room.reply")), bare as unknown as PostDoc));
    assert.ok(holds(not(eq("kind", "room.reply")), entry));
  });

  test("has: and is: tokens become marks, and is:thread the Threads place", () => {
    const parsed = parseQuery({ q: "relay has:link is:saved is:thread has:reaction,pin" });
    assert.deepEqual([parsed.q, parsed.has, parsed.place], ["relay", ["link", "saved", "reaction", "pin"], ["threads"]]);
    assert.deepEqual([...parseHas(["Links", "pinned", "reactions", "saved"])], ["link", "pin", "reaction", "saved"]);
    assert.throws(() => parseHas(["file"]), /No has value "file"/);
    assert.ok(holds(eq("has", "link"), reply) && !holds(eq("has", "pin"), reply));
  });

  test("from: tokens add values, and explicit params win", () => {
    assert.deepEqual(parseQuery({ q: "relay from:owner from:vent,crawler" }).from, ["owner", "vent", "crawler"]);
    assert.deepEqual(parseQuery({ q: "relay from:owner", from: ["agents"] }).from, ["agents"]);
  });

  test("an owner turn the chat or Prime wrote is indexed under system, and his own words under owner", () => {
    assert.equal(indexedAuthor("pi.user", "owner", "[d9 push 2026-10-23T04:07Z] The chat system duty (d9) found these"), "system");
    assert.equal(indexedAuthor("pi.user", "owner", "[check-in] Keep going"), "system");
    assert.equal(indexedAuthor("pi.user", "owner", "does 5174 connect to local Convex?"), "owner");
    assert.equal(indexedAuthor("pi.user", "ag_vent", "[check-in] Keep going"), "ag_vent");
    assert.deepEqual(describe("pi.user", "system", "[duty d1] relay is down", []), { role: "system", label: "Duty", text: "relay is down" });
  });

  test("links and thread titles", () => {
    assert.equal(hitLink("t:3", "e9"), "#/c/t%3A3?m=e9");
    assert.equal(hitLink("ch_x", "p4", "p1"), "#/c/ch_x?thread=p1&m=p4");
    assert.equal(threadTitle("**Ship** the `relay`\n\nnow"), "Ship the relay now");
  });
});

test("a post changed again while the send of its earlier copy is on its way is counted once, from memory", async () => {
  // At box load 330 to 660 on 12-05 a channel reply came back twice, once from Meilisearch and once from memory: its second change dropped
  // the mark of the send in flight, a search's fetch found no copy yet, and the filter stopped naming it before Meilisearch indexed that send.
  const own = await startOwnMeili();
  const cursors = new Map<string, string>();
  const engine = new SearchEngine({
    connect: async () => own.meili, sources: [], allPosts: () => [],
    cursors: { get: box => cursors.get(box), set: (box, cursor) => void cursors.set(box, cursor) }, channelCopy: /^\[#/, log: () => undefined,
  });
  const { put } = own.meili;
  try {
    await engine.settled();
    const held: (() => void)[] = [];
    const tasks: Promise<{ taskUid: number }>[] = [];
    own.meili.put = (uid, docs) => {
      const task = new Promise<void>(resolve => held.push(resolve)).then(() => put.call(own.meili, uid, docs));
      tasks.push(task);
      return task;
    };
    const post = (text: string): PostDoc => ({ id: "p_ch_p9", source: "post", kind: "room.reply", text, reactions: "", at: 1, tier: 0, author: "owner", room: "ch", post: "p9", dm: false, listed: true, ownerPost: true, has: [] });
    engine.postChanged("p_ch_p9", post("the numbat reply"));
    // The first send after a quiet spell leaves at once; it waits here until the test lets it reach Meilisearch.
    for (let turn = 0; !held.length; turn++) {
      assert.ok(turn < 10_000, "the send left");
      await new Promise(resolve => setImmediate(resolve));
    }
    engine.postChanged("p_ch_p9", post("the numbat reply, edited"));
    const posts = eq("source", "post");
    assert.equal((await engine.search("numbat", posts, { sort: "relevance", limit: 10 })).total, 1, "before Meilisearch has the first copy");
    held[0]!();
    await own.meili.waitTask(await tasks[0]!);
    for (const sort of ["relevance", "recent"] as const) {
      const answer = await engine.search("numbat", posts, { sort, limit: 10 });
      assert.deepEqual([answer.total, answer.docs.map(doc => doc.text)], [1, ["the numbat reply, edited"]], sort);
    }
  } finally {
    own.meili.put = put;
    engine.stop();
    own.stop();
  }
});
