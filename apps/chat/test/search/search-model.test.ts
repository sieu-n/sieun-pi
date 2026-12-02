import assert from "node:assert/strict";
import { test } from "node:test";
import { snippetPieces } from "../../web/src/pages/search/match.ts";
import { NO_FILTERS, readFilters } from "../../web/src/pages/search/filters.ts";
import { shortAge } from "../../web/src/pages/search/hit-view.ts";
import { inChannels, namedChannel } from "../../web/src/pages/search/in-channels.ts";
import { matchName } from "../../web/src/pages/search/match.ts";
import { channelMatches, namedRows, newestLive, NO_HITS, peopleMatches } from "../../web/src/pages/search/search-model.ts";
import { answered, buildGroups, distinctRecent, RECENT_SEARCHES, recentKey, SEE_ALL, type Conversation, type Hit, type Person, type RecentSearch, type SearchInput } from "../../web/src/pages/search/search-model.ts";

const conversations: Conversation[] = [
  { id: "c-vent", kind: "solo", name: "Vent", lastActivityAt: 5, preview: "tests pass" },
  { id: "c-cut", kind: "channel", name: "pi-cutover", lastActivityAt: 9 },
  { id: "c-old", kind: "solo", name: "Venue notes", lastActivityAt: 1, archived: true },
  { id: "c-dm", kind: "dm", name: "frontend bro", lastActivityAt: 7, preview: "done" },
  { id: "c-job", kind: "job", name: "hosts relay job", lastActivityAt: 3 },
];
const people: Person[] = [
  { id: "owner", name: "Sieun", kind: "owner", aliases: ["owner", "me"] },
  { id: "c-dm", name: "frontend bro", kind: "agent", conversationId: "c-dm" },
  { id: "c-vent", name: "Vent", kind: "agent", conversationId: "c-vent" },
  { id: "c-job", name: "hosts relay job", kind: "agent", conversationId: "c-job", detail: "Job of Vent" },
  { id: "c-venom", name: "Venom checker", kind: "agent", conversationId: "c-venom", detail: "Job of Vent" },
];
const base: SearchInput = { text: "", filters: NO_FILTERS, sort: "relevance", conversations, people, messages: { state: "idle" }, now: new Date(2026, 9, 28) };
const labels = (input: Partial<SearchInput>) => buildGroups({ ...base, ...input }).map(group => `${group.label}: ${group.rows.map(row => row.label).join(", ")}`);

test("an empty field shows a slim search-here row and the 4 newest live conversations", () => {
  assert.deepEqual(labels({ current: "c-cut" }), [
    "This conversation: Search in #pi-cutover",
    "Recent activity: pi-cutover, frontend bro, Vent, hosts relay job",
  ]);
});

test("the newest live conversations are the ones a stable sort by activity puts first, ties in list order", () => {
  for (let round = 0; round < 200; round++) {
    const list: Conversation[] = Array.from({ length: round % 40 }, (_, n) => ({
      id: `r${n}`,
      kind: "solo",
      name: `r${n}`,
      lastActivityAt: n % 5 ? Math.floor(Math.random() * 6) : undefined,
      archived: Math.random() < 0.2,
    }));
    const sorted = list.filter(one => !one.archived).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    for (const count of [1, 4, 10]) assert.deepEqual(newestLive(list, count).map(one => one.id), sorted.slice(0, count).map(one => one.id));
  }
});

test("the named rows are the ones the old rule gave, which matched and ranked a row for every listed room", () => {
  type Ranked = { key: string; name: string; archived: boolean; at: number };
  const oldRule = (list: readonly Conversation[], named: readonly Person[], text: string): string[] => {
    const listed: Ranked[] = list.filter(one => one.kind !== "job").map(one => ({ key: `conversation:${one.id}`, name: one.name, archived: !!one.archived, at: one.lastActivityAt ?? 0 }));
    const listedIds = new Set(list.filter(one => one.kind !== "job").map(one => one.id));
    const lastAt = new Map(list.map(one => [one.id, one.lastActivityAt ?? 0]));
    const agents: Ranked[] = named
      .filter(person => person.kind === "agent" && person.conversationId && !listedIds.has(person.conversationId))
      .map(person => ({ key: `person:${person.id}`, name: person.name, archived: !!person.archived, at: lastAt.get(person.conversationId!) ?? 0 }));
    return [...listed, ...agents]
      .flatMap(one => {
        const rank = matchName(one.name, text)?.rank;
        return rank === undefined ? [] : [{ one, rank }];
      })
      .sort((a, b) => a.rank - b.rank || b.one.at - a.one.at)
      .map(({ one }) => one)
      .sort((a, b) => Number(a.archived) - Number(b.archived))
      .slice(0, 3)
      .map(one => one.key);
  };
  const words = ["deploy", "deploy relay", "relay", "vent", "pi", "hosts relay job", "x", "de re"];
  for (let round = 0; round < 300; round++) {
    const list: Conversation[] = Array.from({ length: round % 50 }, (_, n) => ({
      id: `r${n % 45}`,
      kind: (["solo", "channel", "dm", "job"] as const)[n % 4]!,
      name: `${words[(n * 7 + round) % words.length]} ${n % 3 ? "#ops" : "vent"}`,
      lastActivityAt: n % 5 ? Math.floor(Math.random() * 6) : undefined,
      archived: Math.random() < 0.2,
    }));
    const named: Person[] = Array.from({ length: 8 }, (_, n) => ({
      id: `ag${n}`,
      name: `${words[(n + round) % words.length]} agent`,
      kind: "agent",
      conversationId: n % 4 === 3 ? undefined : `r${(n * 11 + round) % 60}`,
      archived: n % 5 === 0,
    }));
    for (const text of ["de", "relay", "vent", "pi re", "agent", "zzz"])
      assert.deepEqual(namedRows(list, named, text).map(row => row.key), oldRule(list, named, text), `round ${round}, text ${text}`);
  }
});

test("plain text leads with See all results, then at most 3 chats, agents and channels in one ranked group, live before archived", () => {
  assert.deepEqual(labels({ text: "ven" }), ["All results: See all results for “ven”", "Conversations: Vent, Venom checker, Venue notes", "Messages: "]);
  assert.deepEqual(labels({ text: "relay" }), ["All results: See all results for “relay”", "Conversations: hosts relay job", "Messages: "]);
  assert.deepEqual(labels({ text: "cut" }), ["All results: See all results for “cut”", "Conversations: pi-cutover", "Messages: "]);
  const many = Array.from({ length: 6 }, (_, i): Conversation => ({ id: `c-${i}`, kind: i % 2 ? "channel" : "solo", name: `deploy ${i}`, lastActivityAt: i }));
  assert.deepEqual(labels({ text: "deploy", conversations: many }).slice(1, 2), ["Conversations: deploy 5, deploy 4, deploy 3"]);
});

test("in a conversation, typed text puts its search-here row with no heading right under See all results", () => {
  const groups = buildGroups({ ...base, text: "ven", current: "c-cut" });
  assert.deepEqual(groups.map(group => [group.label, !!group.hideLabel]), [["All results", true], ["This conversation", true], ["Conversations", false], ["Messages", false]]);
  assert.deepEqual(groups[1]!.rows[0]!.action, { type: "scope", conversation: "c-cut" });
});

test("a message row's snippet starts near its first match, so a one-line row shows it", () => {
  const groups = buildGroups({
    ...base,
    text: "rate",
    messages: { state: "ready", total: 1, more: false, loadingMore: false, hits: [{ ...hit("x"), snippet: "…the deploy went out on time and then we hit a <mark>rate</mark> limit" }] },
  });
  assert.equal(groups.at(-1)!.rows[0]!.snippet!.map(piece => piece.text).join(""), "…time and then we hit a rate limit");
});

test("See all results is the first row, opens the full page and says how many there are", () => {
  const groups = buildGroups({ ...base, text: "rate", messages: { state: "ready", total: 1234, more: true, loadingMore: false, hits: [] } });
  const first = groups[0]!.rows[0]!;
  assert.equal(first.key, SEE_ALL);
  assert.deepEqual(first.action, { type: "page" });
  assert.equal(first.detail, "1,234 results");
  assert.equal(groups[0]!.hideLabel, true);
});

test("from: offers people and agents, and choosing one makes a chip", () => {
  const groups = buildGroups({ ...base, text: "deploy from:fro" });
  assert.deepEqual(groups.map(group => group.rows.map(row => row.label)), [[], ["frontend bro"]]);
  assert.deepEqual(groups[1]!.rows[0]!.action, { type: "operator", operator: { kind: "from", id: "c-dm" } });
});

test("from: finds the owner by an alias", () => {
  assert.deepEqual(buildGroups({ ...base, text: "from:own" })[0]!.rows.map(row => row.label), ["Sieun"]);
});

test("after: offers date presets until a full date is typed", () => {
  assert.equal(buildGroups({ ...base, text: "after:" })[0]!.label, "Dates");
  assert.equal(buildGroups({ ...base, text: "after:2026-10-0" })[0]!.label, "Dates");
});

test("filters ask for messages only, and each row says who said it, where and when, with the server's exact total", () => {
  const groups = buildGroups({
    ...base,
    text: "rate",
    filters: { ...NO_FILTERS, from: ["owner", "c-job"] },
    messages: {
      state: "ready", total: 1234, more: true, loadingMore: false,
      hits: [
        { id: "h1", conversation: { id: "c-cut", kind: "channel", name: "pi-cutover" }, messageId: "m1", author: { id: "owner", name: "Sieun", kind: "owner" }, at: new Date(2026, 9, 27).getTime(), kind: "post", role: "owner", where: "root", link: "#/c/c-cut?m=m1", snippet: "hit a <mark>rate</mark> limit" },
        {
          id: "h2", conversation: { id: "c-job", kind: "dm", name: "Vent integrations duty", parent: { id: "c-vent", name: "vent" } }, messageId: "e9",
          author: { id: "c-job", name: "Vent integrations duty", kind: "agent" }, at: new Date(2026, 9, 26).getTime(), kind: "tool", role: "tool", tool: "bash", where: "tool", link: "#/c/c-job?m=e9", snippet: "<mark>rate</mark>: 5/s",
        },
      ],
    },
  });
  assert.deepEqual(groups.map(group => group.label), ["All results", "Messages"]);
  const messages = groups[1]!;
  assert.equal(messages.count, 1234);
  assert.equal(messages.rows[0]!.detail, "You · #pi-cutover · Oct 27");
  assert.equal(messages.rows[1]!.detail, "Vent integrations duty · vent › Vent integrations duty · tool output · bash · Oct 26");
  assert.equal(messages.rows[1]!.hit?.id, "h2");
  assert.deepEqual(messages.rows[0]!.action, { type: "open", conversation: "c-cut", messageId: "m1", link: "#/c/c-cut?m=m1" });
});

test("scoped search shows only messages, with a Show more row", () => {
  const groups = buildGroups({ ...base, filters: { ...NO_FILTERS, in: "c-cut" }, sort: "recent", text: "x", messages: { state: "ready", hits: [], total: 25, more: true, loadingMore: false } });
  assert.deepEqual(groups.map(group => group.label), ["All results", "Most recent"]);
  assert.equal(groups[1]!.rows.at(-1)!.key, "more-messages");
});

test("a search with no hits leads with the ways to widen it, and says what to check", () => {
  const none = { state: "ready" as const, hits: [], total: 0, more: false, loadingMore: false };
  const scoped = buildGroups({ ...base, text: "zz", filters: { ...NO_FILTERS, in: "c-cut", from: ["owner"] }, messages: none });
  assert.deepEqual(scoped[0]!.rows.map(row => row.label), ["Search everywhere", "Remove filters"]);
  assert.deepEqual(scoped[0]!.rows.map(row => row.action), [
    { type: "filters", filters: { ...NO_FILTERS, from: ["owner"], in: undefined } },
    { type: "filters", filters: { ...NO_FILTERS, in: "c-cut" } },
  ]);
  assert.equal(scoped.at(-1)!.empty, NO_HITS);
  // With no place lit the search looked in channels and DMs, so the first way out is the places it left out.
  const everyPlace = { type: "filters", filters: { ...NO_FILTERS, place: ["channels", "dms", "solo", "jobs", "tools"] } };
  assert.deepEqual(buildGroups({ ...base, text: "zz", messages: none })[0]!.rows.map(row => [row.label, row.action]), [["Search in Solo, Jobs and Tool calls too", everyPlace]]);
  const mine = buildGroups({ ...base, text: "zz", filters: { ...NO_FILTERS, from: ["owner"] }, messages: none })[0]!.rows;
  assert.deepEqual(mine.map(row => row.label), ["Search in Solo, Jobs and Tool calls too", "Remove filters"]);
  assert.deepEqual(mine[0]!.action, { type: "filters", filters: { ...everyPlace.filters, from: ["owner"] } });
  assert.deepEqual(buildGroups({ ...base, text: "zz", filters: { ...NO_FILTERS, place: ["tools"] }, messages: none })[0]!.rows.map(row => row.label), ["Remove filters"]);
});

test("has:, is:, during: and to: prompt their choices, and in: and from: list archived ones last", () => {
  assert.deepEqual(buildGroups({ ...base, text: "x has:" })[0]!.rows.map(row => row.label), ["has:link", "has:reaction", "has:pin"]);
  assert.deepEqual(buildGroups({ ...base, text: "is:s" })[0]!.rows.map(row => row.action), [{ type: "operator", operator: { kind: "has", has: "saved" } }]);
  assert.deepEqual(buildGroups({ ...base, text: "is:" })[0]!.rows.map(row => row.label), ["is:saved"]);
  assert.deepEqual(buildGroups({ ...base, text: "during:nov" })[0]!.rows.map(row => row.label), ["Nov"]);
  assert.equal(buildGroups({ ...base, text: "during:" })[0]!.rows[0]!.label, "Today");
  const archived = { ...base, conversations: [...base.conversations, { id: "c-old", kind: "channel" as const, name: "#old-cut", archived: true }] };
  assert.deepEqual(buildGroups({ ...archived, text: "in:cut" }).map(group => [group.label, group.rows.map(row => row.label)]), [["Channels", ["pi-cutover"]], ["Archived channels", ["old-cut"]]]);
});

test("in: lists channels only, the 10 with the newest activity, and names no DM, Solo room or job", () => {
  const listed = (input: Partial<SearchInput>) => buildGroups({ ...base, ...input }).map(group => [group.label, group.rows.map(row => row.label), group.empty]);
  // The base list also holds a Solo room, an archived Solo room, a DM and a job.
  assert.deepEqual(listed({ text: "in:" }), [["Channels", ["pi-cutover"], undefined]]);
  assert.deepEqual(listed({ text: "in:ven" }), [["Channels", [], "No matching channels."]], "Vent and Venue notes are Solo rooms");
  assert.deepEqual(listed({ text: "in:relay" }), [["Channels", [], "No matching channels."]], "hosts relay job is a job");
  const many = [...base.conversations, ...Array.from({ length: 12 }, (_, n) => ({ id: `ch-${n}`, kind: "channel" as const, name: `team-${n}`, lastActivityAt: 20 + n }))];
  assert.deepEqual(listed({ text: "in:", conversations: many })[0]![1], ["team-11", "team-10", "team-9", "team-8", "team-7", "team-6", "team-5", "team-4", "team-3", "team-2"]);
  assert.deepEqual(buildGroups({ ...base, text: "in:team-1", conversations: many })[0]!.rows[0]!.action, { type: "operator", operator: { kind: "in", id: "ch-1" } }, "an exact name leads");
  assert.deepEqual(namedChannel(base.conversations, "pi-cutover"), "c-cut");
  assert.deepEqual(namedChannel(base.conversations, "#PI-cutover"), "c-cut");
  assert.deepEqual(namedChannel(base.conversations, "frontend bro"), undefined, "a DM is reached with the DMs pill and From");
  assert.deepEqual(inChannels([...many, { id: "ch-old", kind: "channel", name: "#old", lastActivityAt: 99, archived: true }]).map(room => room.id).slice(-3), ["ch-0", "c-cut", "ch-old"], "archived channels come last");
});

test("the results page's Channels and People tabs list name matches, live before archived", () => {
  const rooms = [
    { id: "a", kind: "channel" as const, name: "#cut-old", archived: true, lastActivityAt: 9 },
    { id: "b", kind: "channel" as const, name: "#pi-cutover", lastActivityAt: 1 },
    { id: "c", kind: "dm" as const, name: "cut bot" },
  ];
  assert.deepEqual(channelMatches(rooms, "cut").map(one => one.id), ["b", "a"]);
  const people = [{ id: "x", name: "Vent", kind: "agent" as const, archived: true }, { id: "y", name: "Venture", kind: "agent" as const }, { id: "owner", name: "Sieun", kind: "owner" as const }];
  assert.deepEqual(peopleMatches(people, "ven").map(one => one.id), ["y", "x"]);
});

test("global search always reads Messages, whatever the scoped sort was", () => {
  assert.equal(buildGroups({ ...base, sort: "recent", text: "x" }).at(-1)!.label, "Messages");
});

test("loading says it is searching, and an error says search is unavailable", () => {
  assert.equal(buildGroups({ ...base, text: "a", messages: { state: "loading", hits: [] } }).at(-1)!.empty, "Searching messages…");
  assert.equal(buildGroups({ ...base, text: "a", messages: { state: "error", message: "x" } }).at(-1)!.empty, "Message search is unavailable.");
});

const hit = (id: string): Hit => ({
  id, conversation: { id: "c-cut", kind: "channel", name: "#pi-cutover" }, messageId: `m-${id}`,
  author: { id: "owner", name: "Sieun", kind: "owner" }, at: new Date(2026, 9, 27).getTime(), kind: "message", where: "root", link: `#/c/c-cut?m=m-${id}`, snippet: `<mark>${id}</mark>`,
});

test("an answer brings every box's hits, its exact total and its cursor", () => {
  const full = answered({ hits: [hit("mac1"), hit("a")], total: 9, nextCursor: "20" });
  assert.deepEqual(full, { state: "ready", hits: [hit("mac1"), hit("a")], total: 9, more: true, loadingMore: false });
  assert.equal(buildGroups({ ...base, text: "a", messages: full })[0]!.rows[0]!.detail, "9 results");
});

test("a next page appends only hits not already shown", () => {
  const next = answered({ hits: [hit("a"), hit("b")], total: 9 }, [hit("a")]);
  assert.deepEqual(next.hits.map(one => one.id), ["a", "b"]);
  assert.equal(next.more, false);
});

test("a snippet reads as plain text, with Markdown's marks taken out and its matches kept", () => {
  const read = (snippet: string) => snippetPieces(snippet).map(piece => (piece.mark ? `[${piece.text}]` : piece.text)).join("");
  assert.equal(read("**<mark>Decision</mark> for you:** I asked"), "[Decision] for you: I asked");
  assert.equal(read("see [the docs](https://x.y/z) and `npm test`"), "see the docs and npm test");
  assert.equal(read("## Heading\n&gt; quoted <mark>delete</mark>\n- item one\n1. first"), "Heading quoted [delete] item one first");
  assert.equal(read("snake_case_name, 2 * 3, *em* and _u_"), "snake_case_name, 2 * 3, em and u");
  assert.equal(read("a &amp; b &lt;tag&gt; ~~gone~~ #vent-dev"), "a & b <tag> gone #vent-dev");
});

test("filters with no words list their messages under See all results, and a hit with a link opens through it", () => {
  const filtered = buildGroups({ ...base, filters: { ...NO_FILTERS, place: ["tools"] }, messages: { state: "ready", hits: [hit("t")], total: 7, more: false, loadingMore: false } });
  assert.deepEqual(filtered.map(group => [group.label, group.count]), [["All results", undefined], ["Messages", 7]]);
  assert.deepEqual(filtered[0]!.rows.map(row => [row.label, row.detail]), [["See all results", "7 results"]]);
  const link = "#/c/ch_cut?thread=p1&m=p4";
  const groups = buildGroups({ ...base, text: "x", messages: { state: "ready", total: 1, more: false, loadingMore: false, hits: [{ ...hit("r"), where: "thread", thread: { root: "p1", title: "what blocks" }, link }] } });
  assert.deepEqual(groups.at(-1)!.rows[0]!.action, { type: "open", conversation: "c-cut", messageId: "m-r", link });
});

/**
 * Cmd K builds its rows at every keystroke and again at the answer. Each toLocaleDateString call made a new formatter, 257 us in Node on
 * us-metal02 against 4 us for a kept one, and with two per row it was the largest single cost of a keystroke (p156,
 * ~/work/p156-search/p156-client/summary.md).
 */
test("the rows of a page of hits read their days with kept formatters, never one per row", () => {
  const hits: Hit[] = Array.from({ length: 20 }, (_, n) => ({
    id: `h${n}`, conversation: { id: "c-cut", kind: "channel", name: "pi-cutover" }, messageId: `m${n}`, author: { id: "owner", name: "Sieun", kind: "owner" },
    at: new Date(2025 + (n % 2), 9, 1 + n).getTime(), kind: "post", role: "owner", where: "root", link: `#/c/c-cut?m=m${n}`, snippet: "a <mark>rate</mark> limit",
  }));
  const kept = { date: Date.prototype.toLocaleDateString, time: Date.prototype.toLocaleTimeString };
  const made: string[] = [];
  Date.prototype.toLocaleDateString = function (this: Date, ...args: Parameters<Date["toLocaleDateString"]>) {
    made.push("date");
    return kept.date.apply(this, args);
  };
  Date.prototype.toLocaleTimeString = function (this: Date, ...args: Parameters<Date["toLocaleTimeString"]>) {
    made.push("time");
    return kept.time.apply(this, args);
  };
  try {
    const rows = buildGroups({ ...base, text: "rate", messages: { state: "loading", hits } }).at(-1)!.rows;
    const ages = hits.map(hit => shortAge(hit.at, base.now));
    assert.equal(rows[0]!.detail, "You · #pi-cutover · Oct 1, 2025");
    assert.equal(rows[1]!.detail, "You · #pi-cutover · Oct 2");
    assert.deepEqual(ages.slice(0, 2), ["Oct 1, 2025", "Oct 2"]);
    assert.deepEqual(made, []);
  } finally {
    Date.prototype.toLocaleDateString = kept.date;
    Date.prototype.toLocaleTimeString = kept.time;
  }
});

test("an empty field lists up to 5 recent searches, with their filters in words, between the search-here row and recent activity", () => {
  const recent: RecentSearch[] = [
    { q: "relay", filters: { from: ["c-vent"], place: ["dms", "tools"], in: "c-cut", has: [] } },
    { q: "", filters: { from: ["owner"], place: [], has: ["link"] } },
    ...["a", "b", "c", "d"].map(q => ({ q, filters: NO_FILTERS })),
  ];
  const groups = buildGroups({ ...base, current: "c-cut", recent });
  assert.deepEqual(groups.map(group => group.label), ["This conversation", RECENT_SEARCHES, "Recent activity"]);
  const rows = groups[1]!.rows;
  assert.deepEqual(rows.map(row => [row.label, row.detail]), [["relay", "from Vent · in #pi-cutover · DMs · Tool calls"], ["from you · Has a link", undefined], ["a", undefined], ["b", undefined], ["c", undefined]]);
  assert.deepEqual(rows[0]!.action, { type: "recall", search: recent[0] });
  assert.equal(recentKey({ q: " Relay ", filters: NO_FILTERS }), recentKey({ q: "relay", filters: NO_FILTERS }));
  assert.deepEqual(labels({ recent: [] }).map(line => line.split(":")[0]), ["Recent activity"]);
  assert.ok(!labels({ text: "ven", recent }).some(line => line.startsWith(RECENT_SEARCHES)));
});

test("two stored searches that read as one list once, so no two rows share a key", () => {
  // The owner's list on 11-30: the same words alone and with the Threads place, which the page no longer has.
  const stored = [
    { q: "help", filters: { from: "owner" } },
    { q: "komodo password", filters: { place: "threads" } },
    { q: "komodo password", filters: {} },
    { q: "What an agent should be", filters: { place: "channels,solo,threads" } },
    { q: "What an agent should be", filters: {} },
  ];
  const recent = distinctRecent(stored.map(one => ({ q: one.q, filters: readFilters(one.filters) })));
  assert.deepEqual(recent.map(one => [one.q, one.filters.place]), [["help", []], ["komodo password", []], ["What an agent should be", ["channels", "solo"]], ["What an agent should be", []]]);
  const keys = buildGroups({ ...base, recent }).flatMap(group => group.rows.map(row => row.key));
  assert.equal(new Set(keys).size, keys.length);
});
