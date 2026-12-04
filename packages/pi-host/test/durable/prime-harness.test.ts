/**
 * A durable thread's harness digest is Prime's: the same bytes for the same entries, from the global store and the thread's local one, sent
 * where Prime sends it, as its own message before the input of the turn it goes with, and later as `[harness-digest update]` messages that
 * leave the earlier ones and the cached prefix in place.
 *
 * `test/fixtures/prime-harness/expected.json` is what Prime's own, unchanged refinement.ts gives for the fixture's stores, from the commit of
 * the release the daemon ran (`scripts/vendor-prime-harness.mjs`). The first test fails when pi-host's digest drifts from it, and the second
 * when the running Prime release's code is no longer the copy in `vendor/prime-harness.ts`.
 */
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { ContextView, EntryRecord } from "@earendil-works/pi-durable";
import { messageIdNote } from "../../../../legacy/prime/user-history/src/shared/chat-feed.ts";
import { digestFlags, digestPrefix, digestQueryTerms, formatDigest, memoryQuery, mergedHarnessState, nearestLocal, nextDelivery, placeDeliveries, RECALL_PREFIX, threadHarnessDir, withDigests, type DigestDelivery } from "../../src/durable/prime-harness.ts";
import { withTurnWrappers } from "../../src/durable/prime-chat.ts";
import { roomIdNote } from "../../src/durable/room-post.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { HARNESS_DIGEST_DELTA_PREFIX, HARNESS_DIGEST_DELTA_SUFFIX, HARNESS_DIGEST_PREFIX, HARNESS_DIGEST_SUFFIX } from "../../src/durable/vendor/prime-harness.ts";
import { MODEL, textOf } from "./crash-scenario.ts";
import { countMemory, deleteMemory, getMemory, putMemory } from "../../../pi-harness/src/core/memory-store.ts";
import { migrateMemory } from "../../../pi-harness/src/core/store.ts";

const fixture = join(import.meta.dirname, "../fixtures/prime-harness");
const expected = JSON.parse(readFileSync(join(fixture, "expected.json"), "utf8"));
const testCase = JSON.parse(readFileSync(join(fixture, "case.json"), "utf8")) as { input: string[]; recent: string[]; since: string };
// The box's home, for the Prime source checkout and release; the tests themselves run with an empty home.
const boxHome = homedir();
const primeRepo = join(boxHome, "work/prime-agent-fix-p8/repo");
const dir = mkdtempSync(join(tmpdir(), "pi-host-prime-harness-"));
after(() => rmSync(dir, { recursive: true, force: true }));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);

const PRIME_TOOLS = ["ipython", "search_history", "chat_board", "tell_owner", "correction_add", "poteto_mode"];
const PI_TOOLS = ["read", "bash", "edit", "write"];

/** An agent dir with the fixture's global store, and the fixture's local store as thread `t`'s, whose file is `<agentDir>/pi-host/durable/threads/t.sqlite`. */
function stores(name: string, from = fixture) {
  const agentDir = join(dir, name, "agent");
  const file = join(agentDir, "pi-host", "durable", "threads", "t.sqlite");
  const local = threadHarnessDir(file, "t");
  const put = (source: string) => {
    cpSync(join(source, "global"), join(agentDir, "harness"), { recursive: true });
    cpSync(join(source, "local"), local, { recursive: true });
  };
  put(from);
  return { agentDir, file, local, put };
}

test("an agent's auto-refine review gets its local entries nearest the conversation, at most the limit, and no global entry", () => {
  const at = "2026-11-23T00:00:00.000Z";
  const entry = (id: string, title: string, scope: "local" | "global") => ({
    id, kind: "memory" as const, title, content: `${title}.`, path: "test", scope, reference: {}, arguments: {}, metadata: {}, source: "test", created_at: at, updated_at: at, version: 1,
  });
  const entries = [
    entry("deploy_rule", "Release apps chat with the release script", "local"),
    entry("lunch", "The team eats lunch at noon", "local"),
    entry("pool", "pi-pool slots and the turn queue", "local"),
    entry("release_global", "Release apps chat with the release script", "global"),
  ];
  const state = { schema: 1, entries: { prompt: {}, memory: Object.fromEntries(entries.map(e => [e.id, e])), skill: {}, subagent: {} }, refinements: [] };
  assert.deepEqual(nearestLocal(state, ["how do I release apps chat?"], 2)[0], "memory:deploy_rule");
  assert.equal(nearestLocal(state, ["how do I release apps chat?"], 2).length, 2);
  assert.ok(!nearestLocal(state, ["release"], 10).includes("memory:release_global"));
});

test("an agent's thread gets no list of added, changed or removed entries before an input, and a session with no agent gets Prime's", async () => {
  const s = stores("moved");
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const first = nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags, input: testCase.input, recent: testCase.recent, delivered: [], after: 0, now: Date.parse(testCase.since) });
  assert.ok(first);
  // A changed local entry, a removed global one and a new refinement, as in Prime's update below.
  s.put(join(fixture, "changed"));
  const plain = nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags, input: testCase.input, recent: testCase.recent, delivered: [first], after: 5, now: Date.parse(testCase.since) + 1 });
  assert.match(plain?.text ?? "", /Added or changed:[\s\S]*- removed \[global:staging_deploys\]/, "Prime's update for a session with no agent");

  await migrateMemory(s.local);
  assert.equal(countMemory(s.local), 2);
  const next = (delivered: DigestDelivery[]) => nextDelivery({
    state: mergedHarnessState(s.agentDir, s.local), flags, input: testCase.input, recent: testCase.recent, delivered, after: 5, now: Date.parse(testCase.since) + 1,
    agent: "test agent", memoryDir: s.local,
  });
  // The same change in an agent's thread: no input matched an entry, so nothing goes before it. On 11-30 such lists were 8,038 lines in
  // 2,072 updates, and no later turn named a global entry one of them listed.
  assert.equal(next([first]), undefined);
  const shown = [...first.text.matchAll(/^- \[local:([^\]]+)\] /gm)].map(match => match[1]!);
  deleteMemory(s.local, [shown.find(id => getMemory(s.local, id))!]);
  assert.equal(next([first]), undefined, "an entry deleted from the agent's store");
});

/**
 * An agent's store of 60 entries on unrelated subjects and three the cases ask about, and the digest a context of that agent starts with.
 * FTS5's BM25 gives a word a weight by how few entries hold it, so a store of three entries scores every match near zero.
 */
function agentStore(name: string) {
  const local = join(dir, name, "harness");
  const at = "2026-11-29T00:00:00.000Z";
  const entry = (id: string, title: string, content: string, updated_at = at) => ({
    id, kind: "memory" as const, title, content, path: "general", scope: "local" as const, reference: {}, arguments: {}, metadata: {}, source: "test", created_at: at, updated_at, version: 1,
  });
  const subjects = ["harbor", "orchard", "quarry", "lantern", "meadow", "glacier", "violin", "saddle", "anchor", "kettle", "pepper", "ribbon"];
  putMemory(local, [
    ...Array.from({ length: 60 }, (_, i) => entry(`filler_${i}`, `The ${subjects[i % 12]} ledger number ${i}`,
      `The ${subjects[i % 12]} ${subjects[(i + 5) % 12]} report is filed on the agent message board for the owner post each week, batch ${i}.`)),
    entry("geonode_terms", "GeoNode plan terms: 250 GB a month, top-up 50 GB for $38.50", "The GeoNode proxy plan holds 250 GB a month. A top-up buys 50 GB for $38.50, and past 0 GB the proxy answers 466."),
    entry("sibling_send", "agent_message.send to a sibling needs its exact session name", "A message from a sibling agent is answered with agent_message.send and receiver_role sibling."),
    entry("release_chat", "Release apps chat with the release script", "Run node scripts/release-apps-chat.mjs with the sha, detached."),
  ]);
  const state = { schema: 1, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} }, refinements: [] as { id: string; trigger: string; changes: string[]; evidence: string; outcome: string; created_at: string }[] };
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const next = (input: string, delivered: DigestDelivery[], from = state) =>
    nextDelivery({ state: from, flags, input: [input], recent: ["the harbor ledger and the orchard report"], delivered, after: 5, now: Date.parse(at) + 60_000, agent: "test agent", memoryDir: local });
  const first = nextDelivery({ state, flags, input: ["hello"], recent: [], delivered: [], after: 0, now: Date.parse(at), agent: "test agent", memoryDir: local });
  assert.ok(first);
  assert.ok(first.text.startsWith(digestPrefix("test agent")));
  assert.doesNotMatch(first.text, /produced across this session/, "an agent's digest names the agent's memory, which outlives the session");
  const sent = (update: DigestDelivery | undefined) => [...(update?.text ?? "").matchAll(/^- \[agent:([^\]]+)\] /gm)].map(match => match[1]);
  return { local, state, entry, next, first, sent };
}

test("an input brings only the agent's memory entries that match its own words, and none when nothing matches", () => {
  const s = agentStore("match");
  assert.ok(!s.first.text.includes("[agent:geonode_terms]"), "the first digest shows 40 of the 63 entries, not this one");

  const update = s.next("Turn on the GeoNode top-up so reads go on past 250 GB? It buys 50 GB for $38.50.", [s.first]);
  assert.deepEqual(s.sent(update), ["geonode_terms"], "the one entry on the input's subject, with no fill up to a count");
  assert.ok(update);
  assert.ok(update.text.startsWith(`${RECALL_PREFIX}Agent test agent's memory entries that match this input:\n- [agent:geonode_terms] `));
  assert.doesNotMatch(update.text, /changed after the harness digest above/, "a recall is no change, and the context may hold no digest");
  assert.doesNotMatch(update.text, /New refinements:|Totals now:/);

  // A context that holds no entry line, so only the match decides. One shared word is no match, however rare the word.
  const bare = [{ ...s.first, text: "[harness-digest]" }];
  assert.deepEqual(s.sent(s.next("Is the release script for apps chat detached?", bare)), ["release_chat"]);
  assert.equal(s.next("release?", bare), undefined, "a one-word input");
  assert.equal(s.next("release umbrella", bare), undefined, "an entry that holds one of the input's two words");
  assert.equal(s.next("sure", bare), undefined);
  // Two words that a sixth of the store holds are a weak match. Without the store-size term of the floor this input brought 8 entries.
  assert.equal(s.next("The harbor report was late again, and the quarry numbers too.", bare), undefined, "a weak match in a store of 63 entries");
  // The floor's value on this store. A short question on an entry's subject clears it (1.34 and 1.30 against 0.8), and one clause on that
  // subject in a message of 22 terms does not (0.57). So a floor of half or twice 0.8, or one that ignores the input's length, fails here.
  assert.deepEqual(s.sent(s.next("What does a GeoNode top-up cost?", bare)), ["geonode_terms"]);
  assert.deepEqual(s.sent(s.next("The proxy answers 466 again.", bare)), ["geonode_terms"]);
  const notes = "The weekly notes: the lantern count is up, the meadow team moved, the violin order shipped, the kettle broke, pepper stock is low, the ribbon vendor called, and the GeoNode plan renews on Monday.";
  assert.equal(s.next(notes, bare), undefined, "a passing mention in a long message");
  assert.equal(s.next("The violet umbrella arrived yesterday afternoon.", [s.first]), undefined, "words no entry holds");
  assert.equal(s.next("What is filed for the owner each week?", [s.first]), undefined, "words most entries hold score under the floor");

  // The header of an agent message and the earlier posts under a room post are not the input's own words.
  const header = "[agent-message from sibling:release bot (01a1164b, a Prime session); answer with agent_message.send(text, receiver_role=\"sibling\")]\n\n";
  assert.equal(s.next(`${header}The violet umbrella arrived yesterday afternoon.`, [s.first]), undefined, "the header's words match the sibling entry, and it is not sent");
  const post = "[#cost · post 9 from You (owner) · hops 0]\n(a reply in the thread of post 4; your answer goes in that thread)\n\nlooks fine to me\n\n(thread so far)\n4 You: GeoNode top-up 50 GB for $38.50 past 250 GB?\n\n(pinned in this room)\n2 You: GeoNode plan 250 GB";
  assert.equal(s.next(post, [s.first]), undefined, "the thread's earlier posts and the pins bring nothing");
  assert.deepEqual(s.sent(s.next(`${header}GeoNode top-up: 50 GB for $38.50 once the 250 GB plan runs out.`, [s.first])), ["geonode_terms"]);
});

test("an entry the context holds is not sent again until its text changes and an input matches it", () => {
  const s = agentStore("held");
  const ask = "Turn on the GeoNode top-up so reads go on past 250 GB? It buys 50 GB for $38.50.";
  const update = s.next(ask, [s.first]);
  assert.deepEqual(s.sent(update), ["geonode_terms"]);
  assert.equal(s.next(ask, [s.first, update!]), undefined, "the context holds the line");

  // A write that moves updated_at and leaves the line as it reads sends nothing; the old code sent every such entry again.
  putMemory(s.local, [{ ...getMemory(s.local, "geonode_terms")!, updated_at: "2026-11-30T00:00:00.000Z" }]);
  assert.equal(s.next(ask, [s.first, update!]), undefined);

  putMemory(s.local, [s.entry("geonode_terms", "GeoNode plan terms: 500 GB a month since 12-01, top-up 50 GB for $38.50", "The GeoNode proxy plan holds 500 GB a month. A top-up buys 50 GB for $38.50.", "2026-11-30T01:00:00.000Z")]);
  assert.equal(s.next("The violet umbrella arrived yesterday afternoon.", [s.first, update!]), undefined, "a changed entry waits for an input on its subject");
  const again = s.next(ask, [s.first, update!]);
  assert.deepEqual(s.sent(again), ["geonode_terms"]);
  assert.match(again!.text, /500 GB a month since 12-01/);
  assert.equal(s.next(ask, [s.first, update!, again!]), undefined, "the newest line the context holds is the one compared");

  // What a thread reads of an entry is one line: its title and the first 600 characters of its content. An edit below them changes no
  // line it holds, so it brings nothing; a new title does.
  const body = "The saddle vendor invoice for the glacier depot is paid from the Lisbon account on the ninth of each month. ".repeat(7);
  assert.ok(body.length > 700);
  const invoice = (title: string, foot: string, at: string) => putMemory(s.local, [s.entry("saddle_invoice", title, body + foot, at)]);
  invoice("Saddle vendor invoice for the glacier depot", "Checked in March.", "2026-11-30T02:00:00.000Z");
  const asked = "Who pays the saddle vendor invoice for the glacier depot, and from which account?";
  const shown = s.next(asked, [s.first]);
  assert.deepEqual(s.sent(shown), ["saddle_invoice"]);
  invoice("Saddle vendor invoice for the glacier depot", "Checked again in November, and the depot moved to the tenth.", "2026-11-30T03:00:00.000Z");
  assert.equal(s.next(asked, [s.first, shown!]), undefined, "an edit below the line's 600 characters");
  invoice("Saddle vendor invoice for the glacier depot, paid on the tenth since 12-01", "Checked again in November.", "2026-11-30T04:00:00.000Z");
  assert.deepEqual(s.sent(s.next(asked, [s.first, shown!])), ["saddle_invoice"], "a changed title");
});

test("a cold request of a comm root gets the full digest again, ranked for its input, and a warm one or a work thread's cold one does not", () => {
  const s = agentStore("cold-comm");
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const at = Date.parse("2026-11-29T00:00:00.000Z");
  const input = "What does a GeoNode top-up cost?";
  const ask = (extra: { comm?: boolean; cold?: boolean }, words = "The violet umbrella arrived yesterday afternoon.") =>
    nextDelivery({ state: s.state, flags, input: [words], recent: [], delivered: [s.first], after: 9, now: at + 9 * 86_400_000, agent: "test agent", memoryDir: s.local, ...extra });
  assert.equal(ask({ comm: true, cold: false }), undefined, "a warm comm request with no change and no match gets nothing");
  assert.equal(ask({ cold: true }), undefined, "a work thread keeps its digest, since nothing drops the old one there");
  // The store lost an entry since the first digest; the fingerprint does not see the memory store, so only the cold rule sends a new one.
  const gone = s.sent(s.first)[0]!;
  deleteMemory(s.local, [gone]);
  const renewed = ask({ comm: true, cold: true }, input);
  assert.ok(renewed?.stacked && renewed.text.startsWith(digestPrefix("test agent")) && renewed.text.endsWith(HARNESS_DIGEST_SUFFIX));
  assert.equal(renewed.after, 9);
  assert.ok(!s.sent(renewed).includes(gone), `the new digest no longer names ${gone}, deleted since the first`);
  assert.match(renewed.text, /^- \[agent:geonode_terms\] /m);
});

test("a refine run alone puts no update before an agent's next input", () => {
  const s = agentStore("refined");
  const refined = { ...s.state, refinements: [{ id: "refine_1", trigger: "Add one memory", changes: ["create memory:geonode_terms"], evidence: "test", outcome: "Kept", created_at: "2026-11-29T00:00:30.000Z" }] };
  assert.equal(s.next("The violet umbrella arrived yesterday afternoon.", [s.first], refined), undefined, "only the refinement log and the totals changed");
  const update = s.next("Turn on the GeoNode top-up so reads go on past 250 GB? It buys 50 GB for $38.50.", [s.first], refined);
  assert.deepEqual(s.sent(update), ["geonode_terms"]);
  assert.doesNotMatch(update!.text, /New refinements:|Totals now:|refine_1/);
  assert.ok(update!.text.endsWith(HARNESS_DIGEST_DELTA_SUFFIX));
});

test("a job's digest shows 10 entries in full and the next 30 as title and 200 characters, with no refinement log or call contract, a work root's drops only those two, and a comm root's also the refine line", () => {
  const local = join(dir, "job-digest", "harness");
  const minute = (n: number) => new Date(Date.parse("2026-11-29T00:00:00.000Z") + n * 60_000).toISOString();
  const entry = (id: string, title: string, content: string, n: number, scope: "local" | "global" = "local") => ({
    id, kind: "memory" as const, title, content, path: "general", scope, reference: {}, arguments: {}, metadata: {}, source: "test", created_at: minute(0), updated_at: minute(n), version: 1,
  });
  // Each text holds one fact before its 200th character and one after it. With no word of the task in any entry, the newest 40 are listed.
  const subjects = ["harbor", "orchard", "quarry", "lantern", "meadow", "glacier", "violin", "saddle", "anchor", "kettle", "pepper", "ribbon"];
  const text = (i: number) => `Early fact ${i} sits near the start. ${`the ${subjects[i % 12]} ${subjects[(i + 5) % 12]} report is filed each week, `.repeat(4)}and late fact ${i} sits past the cut.`;
  const geonode = `The GeoNode proxy plan holds 250 GB a month. ${"The plan renews on the first day of each month and the invoice comes by mail. ".repeat(2)}A top-up buys 50 GB for $38.50, and past 0 GB the proxy answers 466.`;
  putMemory(local, [...Array.from({ length: 45 }, (_, i) => entry(`note_${i}`, `The ${subjects[i % 12]} ledger number ${i}`, text(i), i < 25 ? i : i + 1)), entry("geonode_terms", "GeoNode plan terms", geonode, 25)]);
  const shared = entry("shared_rule", "A rule every agent reads", "Run reviews beside the work.", 0, "global");
  const state = {
    schema: 1, entries: { prompt: {}, memory: { shared_rule: shared }, skill: {}, subagent: {} },
    refinements: [{ id: "refine_1", trigger: "Add one memory", changes: ["create memory:note_44"], evidence: "test", outcome: "Kept", created_at: minute(50) }],
  };
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const digest = (job: boolean, comm = false) => formatDigest(state, { ...flags, queryTerms: digestQueryTerms(["hello"], []) }, "test agent", { dir: local, query: memoryQuery(["hello"], []) }, job, comm);
  const listed = (from: string) => from.match(/^- \[agent:[^\]]+\] .*$/gm) ?? [];

  const whole = digest(false);
  assert.match(whole, /^## Agent test agent's memory \(46 entries; the 40 that best match this turn\)$/m);
  assert.equal(listed(whole).length, 40);
  assert.ok(listed(whole).filter(line => line.includes("note_")).every(line => /late fact \d+ sits past the cut\.$/.test(line)), "a work or comm thread reads every listed entry in full");
  assert.match(whole, /^- \+6 more; find them with `rlm\.harness\.search\("<topic words>", "memory"\)`$/m);
  assert.doesNotMatch(whole, /recent refinements|refine_1|Call contract: /, "a work root reads no refinement log and no second copy of the call contract");

  const job = digest(true);
  assert.match(job, /^## Agent test agent's memory \(46 entries; the 40 that best match this task, the first 10 in full and the next 30 cut at 200 characters\)$/m);
  const lines = listed(job);
  assert.deepEqual(lines.map(line => /^- \[agent:([^\]]+)\]/.exec(line)![1]), listed(whole).map(line => /^- \[agent:([^\]]+)\]/.exec(line)![1]), "the same 40 entries in the same order");
  assert.deepEqual(lines.slice(0, 10), listed(whole).slice(0, 10), "the first 10 as a work thread reads them");
  for (const line of lines.slice(10)) {
    const [, id, title, content] = /^- \[agent:([^\]]+)\] memory: ([^:]+): (.*)$/.exec(line)!;
    assert.ok(title && content!.endsWith("...") && content!.length === 203, `${id}: its title and 200 characters, then "..."`);
    assert.ok(/^Early fact \d+ sits near the start\. |^The GeoNode proxy plan holds 250 GB a month\. /.test(content!) && !/late fact|answers 466/.test(content!), `${id}: the fact in its first 200 characters stays`);
  }
  assert.ok(lines.slice(10).some(line => line.startsWith("- [agent:geonode_terms] ")), "the GeoNode entry is one of the cut ones");
  assert.match(job, /^- A cut entry reads in full with `rlm\.harness\.search\("<topic words>", "memory"\)`, on words of its title, and the same call finds the 6 entries not listed\.$/m);
  assert.doesNotMatch(job, /recent refinements|refine_1|older refinement events|Call contract: /, "no refinement log and no second copy of the call contract");
  // What stays: when to save and refine, the agent's scope lines and the global store's ranked lines.
  for (const kept of [/^When to call `await refine\.run\(\)`: /m, /^Save to test agent's memory, /m, /^memory: 1\n- \[global:shared_rule\] /m, /^subagent: 0$/m]) assert.match(job, kept);
  const dropped = whole.split("\n").filter(line => !job.split("\n").includes(line));
  assert.ok(dropped.every(line => /^## Agent|^- \[agent:|^- \+6 more|^Call contract: |^recent refinements: 1$|^- \[refine_1\] /.test(line)), dropped.join("\n"));

  // A comm root reads a work root's digest without the refine line: the 40 entries in full, without the refinement log and the call contract.
  const comm = digest(false, true);
  assert.match(whole, /^When to call `await refine\.run\(\)`: .*\n\n/m);
  assert.equal(comm, whole.replace(/^When to call `await refine\.run\(\)`: .*\n\n/m, ""));
  assert.doesNotMatch(comm, /When to call|\n\n\n/);
  const commRoot = nextDelivery({ state, flags, recent: [], agent: "test agent", memoryDir: local, comm: true, input: ["hello"], delivered: [], after: 0, now: Date.parse(minute(60)) });
  assert.equal(commRoot?.text, digestPrefix("test agent") + comm + HARNESS_DIGEST_SUFFIX);

  // Fewer entries than 10: all in full, and the heading says so.
  const few = join(dir, "job-digest-few", "harness");
  putMemory(few, [entry("note_0", "The harbor ledger number 0", text(0), 0)]);
  const small = formatDigest(state, flags, "test agent", { dir: few, query: [] }, true);
  assert.match(small, /^## Agent test agent's memory \(1 entries; the 1 that best match this task\)\n\n- \[agent:note_0\] memory: The harbor ledger number 0: Early fact 0 .* late fact 0 sits past the cut\.\n\nWhen to call/m);

  // The root of an agent's job thread gets the same digest as its first message, and a later input on a cut entry's subject brings it in full.
  const root = { state, flags, recent: [], agent: "test agent", memoryDir: local, job: true };
  const first = nextDelivery({ ...root, input: ["hello"], delivered: [], after: 0, now: Date.parse(minute(60)) });
  assert.equal(first?.text, digestPrefix("test agent") + job + HARNESS_DIGEST_SUFFIX);
  const update = nextDelivery({ ...root, input: ["What does a GeoNode top-up cost?"], delivered: [first!], after: 5, now: Date.parse(minute(61)) });
  assert.match(update?.text ?? "", /^\[harness-digest update\][\s\S]*\n- \[agent:geonode_terms\] memory: GeoNode plan terms: .*A top-up buys 50 GB for \$38\.50, and past 0 GB the proxy answers 466\.$/m);

  // A job of a thread with no agent reads Prime's digest without the same two parts.
  const s = stores("job-bytes");
  const prime = formatDigest(mergedHarnessState(s.agentDir, s.local), flags).split("\n");
  const plain = formatDigest(mergedHarnessState(s.agentDir, s.local), flags, undefined, undefined, true).split("\n");
  assert.ok(prime.some(line => line.startsWith("Call contract: ")) && prime.some(line => line.startsWith("- [refine_")));
  assert.deepEqual(plain, prime.slice(0, prime.findIndex(line => /^recent refinements: \d+$/.test(line)) - 1).filter((line, index, all) => !line.startsWith("Call contract: ") && !all[index - 1]?.startsWith("Call contract: ")));
});

test("an agent's work root ranks no global prompt entry whose title cites a correction id, and a job, a comm root and a Prime chat rank all of them", () => {
  const local = join(dir, "cited-prompts", "harness");
  const entry = (id: string, kind: "memory" | "prompt", title: string, scope: "local" | "global") => ({
    id, kind, title, content: `${title} holds.`, path: "policy", scope, reference: {}, arguments: {}, metadata: {}, source: "test",
    created_at: "2026-12-04T00:00:00.000Z", updated_at: "2026-12-04T00:00:00.000Z", version: 1,
  });
  putMemory(local, [entry("own_note", "memory", "The agent's own note", "local")]);
  const prompts = {
    cited: entry("cited", "prompt", "Never copy the repo to run a test or check (policy/tests, c193, v1)", "global"),
    two_cited: entry("two_cited", "prompt", "Owner replies: one dry, plain answer sentence (c18+c104)", "global"),
    plain: entry("plain", "prompt", "Search session logs with rg from bash", "global"),
    sha: entry("sha", "prompt", "The vendored copy differs from cc6abc7c5 when the digest code changed", "global"),
  };
  const memoryCited = entry("memory_cited", "memory", "Every limit is a soft cap (c98)", "global");
  const state = { schema: 1, entries: { prompt: prompts, memory: { memory_cited: memoryCited }, skill: {}, subagent: {} }, refinements: [] };
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const ids = (text: string) => (text.match(/^- \[global:[^\]]+\]/gm) ?? []).map(line => line.slice(10, -1)).sort();
  const all = ["cited", "memory_cited", "plain", "sha", "two_cited"];
  assert.deepEqual(ids(formatDigest(state, flags, "test agent", { dir: local, query: [] })), ["memory_cited", "plain", "sha"], "a work root keeps a memory entry and the prompt entries that cite no id");
  // A job's or comm root's corrections block prints a few lines, so a cited entry may hold a rule nothing else in its prompt does.
  assert.deepEqual(ids(formatDigest(state, flags, "test agent", { dir: local, query: [] }, true)), all);
  assert.deepEqual(ids(formatDigest(state, flags, "test agent", { dir: local, query: [] }, false, true)), all);
  assert.deepEqual(ids(formatDigest(state, flags)), all);
});

test("the digest and its update are Prime's own bytes for the same global and local entries", () => {
  const s = stores("bytes");
  assert.equal(s.local, join(s.agentDir, "pi-host", "durable", "session-artifacts", "t", "harness"));
  const flags = digestFlags(PRIME_TOOLS, [{ name: "refine" }]);
  const first = nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags, input: testCase.input, recent: testCase.recent, delivered: [], after: 0, now: Date.parse(testCase.since) });
  assert.ok(first);
  assert.equal(first.text, HARNESS_DIGEST_PREFIX + expected.prime.digest + HARNESS_DIGEST_SUFFIX);
  assert.equal(first.stateFingerprint, expected.prime.stateFingerprint);
  assert.match(first.text, /\nmemory: 10\n/, "the two local memories count with the eight global ones");
  assert.match(first.text, /- \[local:staging_deploys\] /, "a local entry with a global entry's id keeps both");

  const pi = nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags: digestFlags(PI_TOOLS, [{ name: "refine" }]), input: testCase.input, recent: testCase.recent, delivered: [], after: 0, now: 0 });
  assert.equal(pi?.digest, expected.pi.digest);
  assert.equal(pi?.stateFingerprint, expected.pi.stateFingerprint);

  // Unchanged stores: nothing to send.
  assert.equal(nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags, input: ["anything else"], recent: [], delivered: [first], after: 5, now: 1 }), undefined);

  // A changed local entry, a removed global one and a new refinement: Prime's update, which names only what changed since the digest.
  s.put(join(fixture, "changed"));
  const update = nextDelivery({ state: mergedHarnessState(s.agentDir, s.local), flags, input: testCase.input, recent: testCase.recent, delivered: [first], after: 5, now: 2 });
  assert.ok(update);
  assert.equal(update.text, HARNESS_DIGEST_DELTA_PREFIX + expected.changed.delta + HARNESS_DIGEST_DELTA_SUFFIX);
  assert.equal(update.digest, expected.changed.digest);
  assert.equal(update.stateFingerprint, expected.changed.stateFingerprint);
  assert.equal(update.stacked, true);
});

const hasPrime = existsSync(join(primeRepo, ".git")) && existsSync(join(boxHome, ".local/share/prime-agent/bin/prime-agent"));
test("vendor/prime-harness.ts and expected.json are the code and output of the Prime release the daemon runs", { skip: !hasPrime && "no Prime source checkout or release on this box" }, () => {
  const script = join(import.meta.dirname, "../../../../scripts/vendor-prime-harness.mjs");
  const out = execFileSync(process.execPath, [script, "--check", "--repo", primeRepo], { encoding: "utf8", env: { ...process.env, HOME: boxHome } });
  assert.match(out, /match [0-9a-f]{40}/);
});

/** A context view of the given entries, one message each. */
function viewOf(entries: { id: number; kind: string; message: Message }[], head?: number): ContextView {
  const records = entries.map(entry => ({ id: entry.id, kind: entry.kind, conversationId: 1, model: [entry.message] }) as unknown as EntryRecord);
  return { head: head === undefined ? undefined : records.find(record => record.id === head), entries: records, contributions: records.map(record => record.model ?? []), messages: records.flatMap(record => record.model ?? []) };
}
const user = (text: string, timestamp: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp });
const assistant = (text: string, timestamp: number): Message => ({ role: "assistant", content: [{ type: "text", text }], timestamp } as unknown as Message);
const delivery = (after: number, text: string): DigestDelivery => ({ after, at: 0, text, digest: text, stateFingerprint: text });

test("a delivery goes before the first input after its anchor, waits while that input is queued, and ends at a compaction", () => {
  const view = viewOf([
    { id: 1, kind: "pi.user", message: user("first", 10) },
    { id: 2, kind: "pi.assistant", message: assistant("ok", 11) },
    { id: 3, kind: "agent.message", message: user("[job] report", 12) },
  ]);
  const placed = placeDeliveries(view, [delivery(0, "D0"), delivery(2, "D2"), delivery(3, "D3")]);
  assert.deepEqual(placed.map(p => [p.delivery.text, p.before]), [["D0", 0], ["D2", 2], ["D3", -1]]);
  const messages = withDigests(view.messages, view, [delivery(0, "D0"), delivery(2, "D2"), delivery(3, "D3")])!;
  assert.deepEqual(messages.map(m => textOf(m.content)), ["D0", "first", "ok", "D2", "[job] report"]);

  // After a compaction (entry 9) that kept entry 3, every delivery from before it is gone, even D3 whose input it kept, as Prime's rebuilt
  // context drops digest messages from before a compaction. One sent after it goes before the next input.
  const compacted = viewOf([
    { id: 9, kind: "pi.compaction", message: user("summary", 20) },
    { id: 3, kind: "agent.message", message: user("[job] report", 12) },
    { id: 10, kind: "pi.user", message: user("next", 21) },
  ], 9);
  assert.deepEqual(placeDeliveries(compacted, [delivery(0, "D0"), delivery(2, "D2"), delivery(3, "D3"), delivery(9, "D9")]).map(p => [p.delivery.text, p.before]), [["D9", 2]]);
});

test("the turn wrappers leave a digest message alone, as Prime's custom digest message, and mark the owner's input", () => {
  const view = viewOf([{ id: 1, kind: "pi.user", message: user("first", 10) }]);
  const shaped = withTurnWrappers(withDigests(view.messages, view, [delivery(0, "[harness-digest]\n\nD")])!, view);
  assert.deepEqual(shaped[0], { role: "user", content: [{ type: "text", text: "[harness-digest]\n\nD" }] });
  assert.deepEqual((shaped[1]!.content as { text: string }[]).map(part => part.text), ["first", roomIdNote(messageIdNote(10))]);
});

test("a thread gets the digest as a message before its first input, then only an update when an entry changes, and the prefix stays", async () => {
  const s = stores("thread");
  const requests: Message[][] = [];
  const systems: string[] = [];
  const threads = new DurableThreads({
    dir: join(s.agentDir, "pi-host", "durable"),
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 4 }, () => ({ messages }: { messages: Message[] }) => {
        requests.push(messages.filter(m => m.role !== "system"));
        systems.push(getCurrentSystemPrompt(messages));
        return fauxAssistantMessage("ok");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL,
    defaultThinkingLevel: "off",
    defaultCwd: dir,
    prompt: { agentDir: s.agentDir, bundledSkillsDir: join(dir, "no-bundled-skills") },
  });
  try {
    const thread = await threads.create({ name: "digest chat" });
    const local = threadHarnessDir(threads.fileOf(thread.id), thread.id);
    cpSync(join(fixture, "local"), local, { recursive: true });
    const ask = async (text: string) => {
      const { submission } = await threads.submit(thread.id, { text });
      assert.equal((await threads.wait(thread.id, submission)).status, "done");
    };
    const texts = (messages: Message[]) => messages.map(m => textOf(m.content));

    await ask("how do staging deploys run?");
    const [digest, input] = texts(requests[0]!);
    assert.match(digest!, /^\[harness-digest\]\n\nThe persistent memories produced across this session so far:\n\n<harness_state>\n# Continual Harness State\n/);
    assert.match(digest!, /\nmemory: 10\n/);
    assert.match(digest!, /<\/harness_state>$/);
    assert.equal(input, "how do staging deploys run?");
    assert.doesNotMatch(systems[0]!, /harness-digest|Continual Harness State/);

    await ask("second");
    assert.deepEqual(texts(requests[1]!), [digest, input, "ok", "second"], "unchanged stores send nothing new");

    // A local entry changed after the digest went out, as the kernel's rlm.harness writes it.
    const state = JSON.parse(readFileSync(join(local, "harness_state.json"), "utf8"));
    Object.assign(state.entries.memory.thread_progress, { content: "The job vendored Prime's digest code.", version: 2, updated_at: new Date(Date.now() + 1000).toISOString() });
    writeFileSync(join(local, "harness_state.json"), JSON.stringify(state));
    await ask("third");
    const third = texts(requests[2]!);
    assert.deepEqual(third.slice(0, 4), texts(requests[1]!), "the earlier digest and everything after it stay in place");
    assert.match(third[5]!, /^\[harness-digest update\]\n\n[\s\S]*- \[local:thread_progress\] .*v2\): The job vendored Prime's digest code/);
    assert.equal(third[6], "third");

    const entries = (await threads.entries(thread.id, { limit: 100 })).entries;
    assert.ok(entries.every(entry => ["pi.user", "pi.assistant", "pi.system"].includes(entry.kind)), "the digest is no entry, so the chat and its search never show it");
  } finally {
    await threads.shutdown();
  }
});
