/**
 * A refine update keeps what the entry held (contact finder, refine_20261128222738212, 11-28 22:27Z): the planner saw the first 240
 * characters of a 614-character entry, rewrote it from that cut and dropped the words "crawler vp" its memory row needs, so the memory
 * check read the agent off its row four minutes after its own Area review had passed the same check.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MEMORY_ROW_FILE, readMemoryRow } from "../src/core/memory-row.ts";
import { agentPolicy, KEEP_POLICY, plannerPrompt, reviewPrompt } from "../src/core/refine.ts";
import { mergeStates, parseState } from "../src/core/store.ts";

const WHO_OWNS =
  "This agent owns the engine, contract, quality, Convex contactFind pipeline, bench, dataset and playground. The API portal agent keeps /v1/contacts/find wrappers, billing, prices display, docs, the portal playground route and the landing contact section. " +
  "In-app Find email UI in apps/search sits with the app chats (sep launch p178). Devops guy runs d10 'Component history', the daily live bench. CRM developer VP builds the domain subject kind in contacts/company/. " +
  "Crawler guy (12ebf3bd-55f3-496b-a9d5-c8a27cee783b) owns the census, crawl supply and prod crawler cuts since Crawler VP stopped (owner's t9, 11-24).";
const CUT_TAIL = "since Crawler VP stopped (owner's t9, 11-24)";
const LONG_GLOBAL = `${"A rule every agent reads. ".repeat(12)}Its last sentence names c229.`;

const entry = (id: string, title: string, content: string) => ({ id, kind: "memory", title, content, path: "test", version: 3 });
const store = (entries: ReturnType<typeof entry>[]) => ({ schema: 1, entries: { memory: Object.fromEntries(entries.map(e => [e.id, e])) }, refinements: [] });
const global = parseState(store([entry("proxy_rule", "No read without the paid proxy", LONG_GLOBAL)]), "global");
const local = parseState(store([entry("who_owns_the_pieces_around_the_finder", "Who owns the pieces around the finder", WHO_OWNS)]), "local");
const state = mergeStates(global, local);
const ROW = [{ title: "Who owns the pieces around the finder", match: ["/v1/contacts/find", "api portal|api-portal", "crawler vp"] }];

test("the planner sees each entry of the scope it edits in full, and the review gate keeps the 240-character cut", () => {
  assert.ok(WHO_OWNS.length > 240 && LONG_GLOBAL.length > 240);
  const agent = plannerPrompt(state, [], "conversation", { global: false, agent: "contact-finder", routes: true });
  assert.ok(agent.includes(WHO_OWNS), "an agent's planner reads the whole entry it may rewrite");
  assert.ok(!agent.includes("names c229"), "a global entry is read-only context for an agent's refine and stays cut");
  assert.ok(plannerPrompt(state, [], "conversation", { global: false }).includes(CUT_TAIL), "a thread's own store shows whole too");
  const globalPlan = plannerPrompt(global, [], "conversation", { global: true });
  assert.ok(globalPlan.includes(LONG_GLOBAL.replace(/\s+/g, " ")), "a global refine reads the global entries whole");
  const review = reviewPrompt(state, [], "conversation", { reason: "turn_interval", turnsSinceLastReview: 25, agent: "contact-finder" });
  assert.ok(review.includes(WHO_OWNS.slice(0, 240)) && !review.includes(CUT_TAIL), "the review writes no entry, so it keeps the short view");
});

test("the planner's policy says an update keeps what the entry holds, and an agent's adds a second entry when a fact does not fit", () => {
  assert.match(KEEP_POLICY, /keep every fact, reason, owner quote and source id the entry holds now/);
  assert.match(KEEP_POLICY, /Never drop what an entry holds to make room for a new fact/);
  const policy = (prompt: string) => prompt.slice(prompt.indexOf("<scope_policy>"), prompt.indexOf("</scope_policy>"));
  for (const args of [{ global: false, agent: "contact-finder", routes: true }, { global: false }, { global: true }])
    assert.ok(policy(plannerPrompt(state, [], "conversation", args)).includes(KEEP_POLICY), `scope ${JSON.stringify(args)} carries the keep policy`);
  assert.match(agentPolicy("contact-finder"), /keep an entry under 600 characters/);
  assert.match(agentPolicy("contact-finder"), /Never shorten an entry to get it under 600 characters: when an entry is already longer, or a new fact does not fit beside what it holds, change only what the conversation shows is wrong in it and create a second entry for the new fact\./);
});

test("an agent's planner prompt shows its memory row, read from the folder above its store", () => {
  const agents = mkdtempSync(join(tmpdir(), "pi-harness-row-"));
  try {
    const storeDir = join(agents, "contact-finder", "harness");
    mkdirSync(storeDir, { recursive: true });
    assert.deepEqual(readMemoryRow(storeDir), [], "an agent with no row file has no row");
    const file = join(agents, "contact-finder", MEMORY_ROW_FILE);
    writeFileSync(file, "{ not json");
    assert.deepEqual(readMemoryRow(storeDir), [], "a file that does not parse is no row");
    writeFileSync(file, JSON.stringify({
      slug: "contact-finder",
      expected: [{ kind: "memory", ...ROW[0], example: "an example the planner does not need", source: "owner mwqy08pf" }, { title: "No match words", match: [] }, { match: ["no title"] }],
      questions: [{ q: "a recall question", match: ["fast"] }],
    }));
    const row = readMemoryRow(storeDir);
    assert.deepEqual(row, ROW, "the row is each expected entry's title and match words");

    const prompt = plannerPrompt(state, [], "conversation", { global: false, agent: "contact-finder", routes: true, row });
    const block = prompt.slice(prompt.indexOf("<memory_row>"), prompt.indexOf("</memory_row>"));
    assert.ok(block.includes("- Who owns the pieces around the finder: /v1/contacts/find; api portal|api-portal; crawler vp"));
    assert.match(block, /one entry of contact-finder's memory must hold every listed word in its title or content/);
    assert.match(block, /An update, a split or a delete keeps those words together in one entry/);
    assert.ok(prompt.indexOf("</current_harness_state>") < prompt.indexOf("<memory_row>") && prompt.indexOf("</memory_row>") < prompt.indexOf("<conversation>"));
    assert.ok(!block.includes("an example the planner does not need"));
  } finally {
    rmSync(agents, { recursive: true, force: true });
  }
  assert.ok(!plannerPrompt(state, [], "conversation", { global: false, agent: "contact-finder", routes: true }).includes("<memory_row>"), "no row, no block");
  assert.ok(!plannerPrompt(state, [], "conversation", { global: false, row: ROW }).includes("<memory_row>"), "a thread with no agent has no row");
});
