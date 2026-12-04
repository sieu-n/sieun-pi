/**
 * Prime's harness digest in a durable thread: the same text, placed where Prime places it, from the same stores.
 *
 * Prime (agent-session.ts `_nextHarnessDigestMessage`) checks the harness at each turn it starts. A context with no digest gets the full
 * `[harness-digest]` message before the turn's input; a context whose newest digest has another state fingerprint gets a
 * `[harness-digest update]` with the lines that changed, and earlier digests stay where they are, so the cached prefix holds. The state is
 * the global store merged with the session's local one, and the entries are ranked by the turn's input, the goal and the last four
 * messages. A conversation's local store is its thread's own (`threadHarnessDir`), or, in a thread that belongs to an agent, the agent's
 * store, which every conversation of that thread shares (`agent-profile.ts` `conversationHarnessDir`). All of it runs here with Prime's
 * own code (`vendor/prime-harness.ts`, copied by `scripts/vendor-prime-harness.mjs`).
 *
 * pi-durable stores no message that is not an entry, and an entry with a user message would show in the chat and its search as one the owner
 * sent. So each delivery goes in the conversation's `prime.harness-digests` document, anchored after the newest entry the context held, and a
 * `beforeRequest` hook puts it into every request as its own user message before the first input after that anchor. The text and the place
 * never change afterwards, as a Prime digest message's do not, so the cached prefix holds. A compaction ends the deliveries before it, and
 * the next input gets the full digest again.
 */
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import { defineDoc, type ContextView, type EntryRecord } from "@earendil-works/pi-durable";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  formatHarnessDigestDelta, formatHarnessStateForPrompt, getGlobalHarnessStateDir, getHarnessStatePath, getLocalHarnessStateDir, HARNESS_DIGEST_DELTA_PREFIX,
  HARNESS_DIGEST_DELTA_SUFFIX, HARNESS_DIGEST_PREFIX, HARNESS_DIGEST_SUFFIX, harnessDigestFingerprint, harnessDigestQueryTerms, harnessEntryMalformation,
  loadHarnessState, mergeHarnessStates, scoreHarnessEntries, type HarnessEntry, type HarnessQueryTerms, type HarnessState, type RefinementKind,
} from "./vendor/prime-harness.ts";
import { countMemory, getMemory, listMemory, memoryRevision, memoryTerms, recentMemory, searchMemory } from "../../../pi-harness/src/core/memory-store.ts";

/** One digest the conversation got: Prime's digest message content (`text`) and details, and the entry it was sent after. */
export type DigestDelivery = {
  /** The newest entry of the context when it was sent, or 0 for an empty context. It goes before the first input after that entry. */
  after: number;
  /** Prime's message timestamp, which the next delta reads changes since. */
  at: number;
  text: string;
  /** The full digest, also for an update whose text shows only the change. */
  digest: string;
  stateFingerprint: string;
  stacked?: true;
};

export const HarnessDigestDoc = defineDoc<{ deliveries: DigestDelivery[] }>({
  kind: "prime.harness-digests",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ deliveries: [] }),
  checkpointWhen: () => true,
});

/** The render flags Prime's `_harnessDigestMaterial` sets from the session's tools and the skills the model sees. */
export type DigestFlags = { includeIpythonExamples: boolean; includeShellExamples: boolean; includeRefineExamples: boolean };
export function digestFlags(tools: readonly string[], skills: readonly { name: string; disableModelInvocation?: boolean }[]): DigestFlags {
  const ipython = tools.includes("ipython");
  return {
    includeIpythonExamples: ipython,
    includeShellExamples: tools.includes("bash"),
    includeRefineExamples: ipython && skills.some(skill => !skill.disableModelInvocation && skill.name === "refine"),
  };
}

/**
 * A thread conversation's local harness store, by Prime's rule for a session (`getLocalHarnessStateDir(getSessionArtifactPath(...))`): the
 * `harness` folder of `session-artifacts/<id>` next to the sessions folder, here the threads folder. The root conversation's id is the
 * thread's; a child conversation's is `<thread>-<conversation>`, the name its job_reply guideline gives its scratch folder. Prime's kernel
 * writes the same file through `RLM_HARNESS_STATE_DIR`.
 */
export function threadHarnessDir(threadFile: string, sessionId: string): string {
  return getLocalHarnessStateDir(join(dirname(dirname(threadFile)), "session-artifacts", sessionId))!;
}

const states = new Map<string, { identity: string; state: HarnessState }>();
/** Prime's `_harnessStateFilesIdentity`: inode, size and change times of each store, which `saveHarnessState` replaces by rename. */
const identityOf = (dirs: readonly string[]): string => dirs.map(dir => {
  const stats = statSync(getHarnessStatePath(dir), { throwIfNoEntry: false });
  return stats ? `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` : "none";
}).join("|");

/**
 * Prime's `_loadMergedHarnessState`: the global store with the session's local one over it, read again only when a file changed. A local
 * store keeps its memory entries in `memory.sqlite` (pi-harness `memory-store.ts`); `withMemory` adds them, as a thread's own small store
 * needs, while an agent's store, which can hold tens of thousands, leaves them to `formatDigest`'s ranked search.
 */
export function mergedHarnessState(agentDir: string, localDir?: string, withMemory = false, globalDir = getGlobalHarnessStateDir(agentDir)): HarnessState {
  const key = `${globalDir}\0${localDir ?? ""}\0${withMemory}`;
  const identity = identityOf(localDir ? [globalDir, localDir] : [globalDir]) + (localDir && withMemory ? `|${memoryRevision(localDir)}` : "");
  const kept = states.get(key);
  if (kept?.identity === identity) return kept.state;
  const local = localDir ? loadHarnessState(localDir, "local") : undefined;
  if (local && localDir && withMemory) {
    for (const entry of listMemory(localDir)) {
      if ((local.entries.memory[entry.id]?.updated_at ?? "") <= entry.updated_at) local.entries.memory[entry.id] = entry as unknown as HarnessEntry;
    }
  }
  const state = mergeHarnessStates(loadHarnessState(globalDir, "global"), local);
  states.set(key, { identity, state });
  return state;
}

const textOf = (content: UserMessage["content"]): string => typeof content === "string" ? content
  : content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");

/**
 * Prime's `harnessQueryMessageText` over a durable entry's message: an assistant's text, and a user message's text unless the entry is a
 * compaction summary, which Prime holds as a `compactionSummary` message it does not read.
 */
export function queryText(entry: EntryRecord, message: Message): string {
  if (message.role === "assistant") return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
  if (message.role === "user" && entry.kind !== "pi.compaction") return textOf(message.content);
  return "";
}

/** Prime's `_buildHarnessDigestQueryTerms`: the turn's input at weight 4, the goal at 3, then the last four messages, newest first. */
export function digestQueryTerms(input: readonly string[], recent: readonly string[], goal = ""): HarnessQueryTerms {
  const last = recent.filter(Boolean).slice(-4).reverse();
  return harnessDigestQueryTerms([
    { text: [...input].reverse().join("\n"), weight: 4 },
    { text: goal, weight: 3 },
    ...last.map((text, index) => ({ text, weight: Math.max(1, 2 - index * 0.5) })),
  ]);
}

/**
 * Prime's `_nextHarnessDigestMessage`: the full digest for a context with none, nothing when the newest one has the state's fingerprint,
 * else an update with the change (or the full digest when the change has no line). `delivered` are the deliveries in context, oldest first.
 *
 * In an agent's thread (`memory` set) a later input brings only the memory entries that match its own words (`turnRecall`), and an input
 * that matches none brings no update: Prime's lists of added, changed and removed entries, its refinement log and its totals line are
 * left out there (`storeDelta`).
 *
 * A cold request of a comm root (`comm` and `cold`) gets the full digest again, ranked for its input, and `leanHistory` drops the older
 * full digest from its earlier turns. Before 12-04 a comm root kept its first digest for good, since an agent's update holds no change
 * and comm roots seldom compact: on 12-04 the 89 live comm roots each held 1 full digest, 9.2 days old at the median, and 47 of 79 named
 * entries the store no longer held (d10, ~/work/d10-261204/dm-comm-vp-of-gtm.md). The cold request writes its whole prefix anyway.
 */
export function nextDelivery(input: {
  state: HarnessState; flags: DigestFlags; input: readonly string[]; recent: readonly string[]; delivered: readonly DigestDelivery[]; after: number; now: number;
  /** The conversation's goal objective, which Prime ranks entries by at weight 3. */
  goal?: string;
  /** The agent whose store is the local one (`formatDigest`). */
  agent?: string;
  /** The agent's memory store folder, the `memory.sqlite` its block ranks. */
  memoryDir?: string;
  /** The root of an agent's job thread, whose full digest is a job's (`formatDigest`). */
  job?: boolean;
  /** The root of an agent's comm thread, whose digest goes without the refinement log, the call contract and the refine line (`formatDigest`). */
  comm?: boolean;
  /** Whether the request this input starts finds the cache gone (`cache-shape.ts` coldAt). */
  cold?: boolean;
}): DigestDelivery | undefined {
  const stateFingerprint = harnessDigestFingerprint(input.state, input.flags);
  const latest = input.delivered.at(-1);
  const memory = input.agent && input.memoryDir ? { dir: input.memoryDir, query: memoryQuery(input.input, input.recent, input.goal) } : undefined;
  const renew = Boolean(latest && memory && input.comm && input.cold);
  const recall = memory && latest && !renew ? turnRecall(memory.dir, input.input, input.delivered) : [];
  // Ranking a large store takes most of a second, so a fresh context skips it; Prime renders first and compares after, with the same result.
  if (!renew && latest?.stateFingerprint === stateFingerprint && !recall.length) return undefined;
  const deliveredTexts = input.delivered.map(delivery => delivery.text);
  const delta = renew || !latest || latest.stateFingerprint === stateFingerprint ? undefined
    : memory ? storeDelta(input.state, deliveredTexts, latest.at) : formatHarnessDigestDelta(input.state, deliveredTexts, latest.at);
  if (!renew && delta === "" && !recall.length) return undefined;
  const digest = formatDigest(input.state, { ...input.flags, queryTerms: digestQueryTerms(input.input, input.recent, input.goal) }, input.agent, memory, input.job, input.comm);
  const full = digestPrefix(memory && input.agent) + digest + HARNESS_DIGEST_SUFFIX;
  if (!latest) return { after: input.after, at: input.now, text: full, digest, stateFingerprint };
  if (renew || (delta === undefined && latest.stateFingerprint !== stateFingerprint)) return { after: input.after, at: input.now, text: full, digest, stateFingerprint, stacked: true };
  const recallText = recall.length ? [`Agent ${input.agent}'s memory entries that match this input:`, ...recall.map(entry => agentLine(entry))].join("\n") : "";
  // An agent's recall is no change, and keepRecent may have dropped the digest, so it leaves out Prime's line about the digest above.
  const text = memory && !delta ? RECALL_PREFIX + recallText + HARNESS_DIGEST_DELTA_SUFFIX
    : HARNESS_DIGEST_DELTA_PREFIX + [recallText, delta ?? ""].filter(Boolean).join("\n\n") + HARNESS_DIGEST_DELTA_SUFFIX;
  return { after: input.after, at: input.now, text, digest, stateFingerprint, stacked: true };
}

/**
 * The head of a full digest: Prime's, or in an agent's thread one that names the agent's memory. Prime's second line, "The persistent
 * memories produced across this session so far:", sat five lines above `agentScopeLines`, which says every thread of the agent reads
 * them in any later week (d10, 12-03). The first line stays, since prompt-view.ts and prompt-sample.ts match on it.
 */
export function digestPrefix(agent?: string): string {
  return agent ? `[harness-digest]\n\nAgent ${agent}'s memory and the global entries every agent shares:\n\n<harness_state>\n` : HARNESS_DIGEST_PREFIX;
}

/** The head of an agent's recall update: Prime's first line, which prompt-view.ts and prompt-sample.ts match on, and no claim of a change. */
export const RECALL_PREFIX = "[harness-digest update]\n\n<harness_update>\n";

const AGENT_LINE = /^- \[agent:([^\]]+)\] .*$/gm;
/**
 * What Prime's delta is for an agent's thread: no line. Prime lists every entry of the state that was added, changed or removed since the
 * context's last delivery ("Added or changed", "Removed"), its refinement log and its totals, whatever the next input is about. In an
 * agent's thread a changed entry of its own memory comes with the input that matches it (`turnRecall`). The rest was a save by any
 * session reaching every thread: of 8,038 such lines in the 2,072 updates that 662 threads still held on 11-30, 59 named an entry the
 * thread named again later, each one an entry of its own memory that it had saved itself, and none of the 2,141 global lines was
 * (~/work/p467-prompt-slop/memory-match/acted.py). The refinement log and totals took 4,601 tokens in 8 of 30 updates read that day.
 * Undefined when Prime finds no change to list, where `nextDelivery` sends the full digest again as Prime does.
 */
function storeDelta(state: HarnessState, delivered: readonly string[], since: number): "" | undefined {
  return formatHarnessDigestDelta(state, delivered, since) === undefined ? undefined : "";
}

/** The sections apps/chat puts under a room post (group-rooms.ts `envelope`, pins.ts), and an input's header line with the notes under it. */
const CONTEXT_HEAD = /\n\((?:thread so far|channel before this post|pinned in this room)\)\n/u;
const ENVELOPE_HEAD = /^\[[^\n]*\]\n(?:\([^\n]*\)\n)*/u;

/**
 * An input's own words: without its header line, such as `[agent-message from sibling:vent]` or `[#room · post 4 from You (owner) · hops 0]`,
 * and without the earlier posts of the thread and the pins under a room post. Those words are in most inputs, so they matched entries on
 * how to send an agent message or on the sender, whatever the message said.
 */
export function ownWords(text: string): string {
  return text.split(CONTEXT_HEAD)[0]!.replace(ENVELOPE_HEAD, "");
}

/**
 * The memory entries the next input brings: at most `TURN_RECALL_ENTRIES`, best first, that match the input's own words at or above
 * `RECALL_FLOOR`, hold two of its terms, and whose line the context does not hold as it reads now. An entry a delivery already showed
 * comes again only when its text changed since and a later input matches it. Before 11-30 every input brought the 8 best matches not
 * yet shown, ranked with the last four messages and with no floor, and every shown entry whose `updated_at` moved: vent's work thread
 * got `mocks_live_only_in_vent` five times in 58 minutes, once with the same text.
 */
function turnRecall(dir: string, input: readonly string[], delivered: readonly DigestDelivery[]): HarnessEntry[] {
  const text = ownWords(input.join("\n"));
  const terms = new Set(memoryTerms(text));
  if (terms.size < 2) return [];
  const held = new Map(delivered.flatMap(delivery => [...delivery.text.matchAll(AGENT_LINE)].map(match => [match[1]!, match[0]] as const)));
  // One shared word is no match: "sure" brought three owner rules and "status?" five entries on page status from agent factory's store.
  const sharesTwo = (entry: HarnessEntry): boolean =>
    [...new Set(memoryTerms(`${entry.id.replaceAll("_", " ")} ${entry.title} ${entry.content}`))].filter(term => terms.has(term)).length >= 2;
  const floor = RECALL_FLOOR * Math.sqrt(terms.size) * Math.log(1 + countMemory(dir));
  return searchMemory(dir, text, TURN_RECALL_ENTRIES + held.size)
    .filter(hit => -hit.score >= floor)
    .map(hit => hit.entry)
    .filter(entry => held.get(entry.id) !== agentLine(entry) && sharesTwo(entry))
    .slice(0, TURN_RECALL_ENTRIES);
}

/**
 * Prime's two lines on scope, which read the local store as one session's. In a thread that belongs to an agent the local store is the
 * agent's memory, which every thread and job of the agent reads, so `formatDigest` puts `agentScopeLines` in their place.
 */
const PRIME_SCOPE_LINES = [
  "Local continual harness entries belong to this Prime Agent session. Global continual harness entries persist across Prime Agent sessions.",
  "Default to local continual harness refinement for current task progress, temporary blockers, and session coordination. Use global continual harness refinement only for stable cross-session lessons, durable user preferences, reusable skills/subagents, or explicitly project-qualified facts.",
] as const;

/** What an agent keeps in its own memory and what it leaves out, said where the model reads its memory (c130). */
export function agentScopeLines(agent: string): [string, string] {
  return [
    `Local entries are agent ${agent}'s own memory: every thread and job of ${agent} reads them in this digest, in any later week. \`rlm.harness\` writes there unless you pass \`global_=True\`, and so does \`await refine.run()\`. Global entries are shared by every agent and Prime chat.`,
    `Save to ${agent}'s memory, in the turn you learn it, each fact ${agent} needs again in a later thread: an owner rule or correction for its work in his words with its message id, a console URL and how to sign in (where a secret lives, never its value), a release or deploy command, and how one of its systems works. ` +
      `First look for the entry that covers the point with \`rlm.harness.search("<topic words>", "memory")\`, then call \`rlm.harness.update_memory(id, title, content)\` on it or \`rlm.harness.create_memory(title, content)\` for a new one; these calls are synchronous and take no \`await\`. Put the fact first and keep an entry under 600 characters, the length this block shows. ` +
      `Keep step status, progress, open waits and session notes on the board, never in memory. Use \`global_=True\` only for a lesson every agent needs.`,
  ];
}

/**
 * The agent block shows the 40 memory entries that best match the turn, drawn from the whole store (`memory.sqlite`, which holds tens of
 * thousands), with Prime's six ranked lines of 180 characters per kind kept for the global store. On the 30 recall questions of
 * ~/work/agent-memory-scale (11-26), the right entry was in the top 40 for 25 of 30 at 10,000 entries and 23 of 30 at 50,000.
 */
const AGENT_BLOCK_ENTRIES = 40;
/**
 * A job's block shows its first 10 entries in full and each later one as its title and the first 200 characters of its text. A job reads
 * the block once, at its start, and every later request reads it again from the cache: in the 14 days to 11-29 the 40 full entries were
 * about 12,100 of the 49,523 tokens of a job's first request, and 1,000 tokens in every job request cost $77.30
 * (~/work/p467-prompt-slop/job/REPORT.md). In the 922 jobs of 11-27 to 11-30 a job wrote a word that only one entry of the store holds,
 * before any tool result or message held it, for 5.0% of the entries at ranks 1 to 10, 2.9% at ranks 11 to 40 and 0.65% of the entries
 * not listed. 86% of the words used from ranks 11 to 40 were not in the title, and 47% of those started in the first 200 characters
 * (~/work/fable-injected-prompt/round2/row4-job-digest-40-to-10.md). `python3 ~/work/p467-prompt-slop/job-start/rank-trace.py` counts the
 * same use on the jobs that started after this change.
 */
const JOB_FULL_ENTRIES = 10;
const JOB_SHORT_CONTENT = 200;
/** Each later input adds at most this many entries (`turnRecall`). */
const TURN_RECALL_ENTRIES = 8;
/**
 * The least match an entry needs to ride on an input: its BM25 score against the input's own words (`searchMemory`), divided by the square
 * root of the count of the input's distinct terms, since a longer input scores every entry higher, and by the log of the store's size,
 * since BM25 weighs a rare word by it. Set from a hand read of 30 real inputs of six agents on 11-30 (stores of 92 to 1,055 entries;
 * ~/work/p467-prompt-slop/memory-match/labels.json). The 65 entries on the input's topic scored a median of 0.81 (middle half 0.58 to
 * 0.98), and 440 of the 448 off topic scored under 0.8. At 0.8, 43 entries pass and 33 are on topic (77%); at 0.7, 66 pass and 43 are
 * (65%); at 0.9, 27 pass and 24 are (89%). With no floor 13 of the 242 entries sent were (5%).
 */
const RECALL_FLOOR = 0.8;
const AGENT_BLOCK_CONTENT = 600;
const AGENT_KINDS: readonly RefinementKind[] = ["prompt", "memory", "skill", "subagent"];

const compact = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 3)}...`;
};

/** Texts a memory search ranks by, each with its weight: the turn's input, the goal, the last messages. */
export type MemoryQuery = readonly { text: string; weight: number }[];

/** `digestQueryTerms`'s sources as texts: the turn's input at weight 4, the goal at 3, then the last four messages, newest first. */
export function memoryQuery(input: readonly string[], recent: readonly string[], goal = ""): MemoryQuery {
  const last = recent.filter(Boolean).slice(-4).reverse();
  return [{ text: [...input].reverse().join("\n"), weight: 4 }, { text: goal, weight: 3 }, ...last.map((text, index) => ({ text, weight: Math.max(1, 2 - index * 0.5) }))]
    .filter(source => source.text.trim());
}

/**
 * The `limit` memory entries of the store in `dir` that best match `query`: one BM25 search per text, fused by weighted reciprocal rank,
 * so the turn's input counts most. With no query text, the newest entries. Entries a store's file still holds (`legacy`) rank with them.
 */
export function rankMemory(dir: string | undefined, query: MemoryQuery, limit: number, legacy: readonly HarnessEntry[] = []): HarnessEntry[] {
  const fused = new Map<string, { entry: HarnessEntry; score: number }>();
  const add = (entries: readonly HarnessEntry[], weight: number) => entries.forEach((entry, rank) => {
    const kept = fused.get(entry.id);
    fused.set(entry.id, { entry: kept?.entry ?? entry, score: (kept?.score ?? 0) + weight / (60 + rank) });
  });
  if (legacy.length) {
    const scores = scoreHarnessEntries(legacy, harnessDigestQueryTerms(query));
    add([...legacy].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || a.id.localeCompare(b.id)), 1);
  }
  if (dir) for (const { text, weight } of query) add(searchMemory(dir, text, Math.max(limit, 50)).map(hit => hit.entry), weight);
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score).map(hit => hit.entry);
  if (ranked.length >= limit || !dir) return ranked.slice(0, limit);
  const seen = new Set(ranked.map(entry => entry.id));
  return [...ranked, ...recentMemory(dir, limit).filter(entry => !seen.has(entry.id))].slice(0, limit);
}

/** The agent's prompt notes, skills and subagents (kept in `harness_state.json`), each kind ranked by the query and newest first otherwise. */
function rankAgentEntries(entries: readonly HarnessEntry[], queryTerms: HarnessQueryTerms | undefined): HarnessEntry[] {
  const scores = queryTerms?.size ? scoreHarnessEntries(entries, queryTerms) : new Map<HarnessEntry, number>();
  return AGENT_KINDS.flatMap(kind => entries.filter(entry => entry.kind === kind).sort((a, b) =>
    (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || a.id.localeCompare(b.id)));
}

/**
 * The `limit` local entries nearest `recent`, the last message texts of a conversation, as `<kind>:<id>`: its prompt notes, skills and
 * subagents first, then the memory entries `rankMemory` picks from `localDir`. The auto-refine review shows only these (`refine.ts`).
 */
export function nearestLocal(state: HarnessState, recent: readonly string[], limit: number, localDir?: string): string[] {
  const local = Object.values(state.entries).flatMap(kind => Object.values(kind)).filter(entry => entry.scope === "local");
  const other = rankAgentEntries(local.filter(entry => entry.kind !== "memory"), digestQueryTerms([], recent));
  const memory = rankMemory(localDir, memoryQuery([], recent), limit, local.filter(entry => entry.kind === "memory"));
  return [...other, ...memory].slice(0, limit).map(entry => `${entry.kind}:${entry.id}`);
}

/**
 * The `limit` global entries that best match `texts`, as `<kind>:<id>`, best first: every global prompt note, memory, skill and
 * subagent ranked as one list with Prime's BM25 (`scoreHarnessEntries`). An entry that holds no term of the texts is left out, so texts
 * that match nothing give an empty list. A refine plan shows these in place of the first 40 per kind in file order (`refine.ts`).
 */
export function nearestGlobal(state: HarnessState, texts: readonly string[], limit: number): string[] {
  const entries = Object.values(state.entries).flatMap(kind => Object.values(kind)).filter(entry => (entry.scope ?? "global") === "global");
  const scores = scoreHarnessEntries(entries, harnessDigestQueryTerms(texts.map(text => ({ text, weight: 1 }))));
  const key = (entry: HarnessEntry) => `${entry.kind}:${entry.id}`;
  return entries.filter(entry => (scores.get(entry) ?? 0) > 0)
    .sort((a, b) => scores.get(b)! - scores.get(a)! || key(a).localeCompare(key(b)))
    .slice(0, limit).map(key);
}

/**
 * The agent's own entries, prompt notes first, each kind ranked by the query when there is one and newest first otherwise. A line names the
 * entry as `[agent:<id>]`, which Prime's delta does not read as one it delivered, so a later change to the entry still shows in the update.
 */
function agentBlock(agent: string, entries: readonly HarnessEntry[], queryTerms: HarnessQueryTerms | undefined, memory: AgentMemory | undefined, job: boolean): string[] {
  const legacy = entries.filter(entry => entry.kind === "memory");
  const total = entries.length - legacy.length + (memory ? countMemory(memory.dir) : 0) + legacy.filter(entry => !memory || !getMemory(memory.dir, entry.id)).length;
  if (!total) {
    return [`## Agent ${agent}'s memory`, "", `${agent} has no saved memory yet. Save the first durable fact or owner rule you learn for its work.`, ""];
  }
  const ranked = [
    ...rankAgentEntries(entries.filter(entry => entry.kind !== "memory"), queryTerms),
    ...rankMemory(memory?.dir, memory?.query ?? [], AGENT_BLOCK_ENTRIES, legacy),
  ].slice(0, AGENT_BLOCK_ENTRIES);
  const short = job ? Math.max(0, ranked.length - JOB_FULL_ENTRIES) : 0;
  const shown = short ? `the ${ranked.length} that best match this task, the first ${JOB_FULL_ENTRIES} in full and the next ${short} cut at ${JOB_SHORT_CONTENT} characters` : `the ${ranked.length} that best match this ${job ? "task" : "turn"}`;
  const lines = [`## Agent ${agent}'s memory (${total} entries; ${shown})`, ""];
  ranked.forEach((entry, rank) => lines.push(agentLine(entry, job && rank >= JOB_FULL_ENTRIES ? JOB_SHORT_CONTENT + "...".length : AGENT_BLOCK_CONTENT)));
  const find = "`rlm.harness.search(\"<topic words>\", \"memory\")`";
  if (short) lines.push(`- A cut entry reads in full with ${find}, on words of its title${total > ranked.length ? `, and the same call finds the ${total - ranked.length} entries not listed` : ""}.`);
  else if (total > ranked.length) lines.push(`- +${total - ranked.length} more; find them with ${find}`);
  lines.push("");
  return lines;
}

function agentLine(entry: HarnessEntry, max = AGENT_BLOCK_CONTENT): string {
  const bad = harnessEntryMalformation(entry);
  return bad ? `harness: skipped malformed entry ${entry.id} (${bad})` : `- [agent:${entry.id}] ${entry.kind}: ${entry.title}: ${compact(entry.content, max)}`;
}

/**
 * Prime's digest lines without the two parts a job has no use for.
 * - The refinement log, "recent refinements: N" and the five newest refine runs under it. It tells a session what its own refine runs
 *   changed, so it can check or roll one back. A job's log is the agent's, written by other threads.
 * - The "Call contract:" paragraph, which says how to call a skill, a subagent spec and `rlm.spawn`. A job's base prompt holds the same
 *   instructions under "RLM-native call contract:".
 * Of the 3,927 jobs of 16 agents in the 14 days to 11-30, 12 named the log, 1 wrote a listed refinement's id and 8 named the contract,
 * and the task of each was the prompt itself or Prime's refine code. None called a wrapper the contract forbids
 * (~/work/p467-prompt-slop/job-start/digest-parts-use.json; `digest-parts-use.py` beside it counts again).
 */
function jobLines(lines: readonly string[]): string[] {
  const log = lines.findLastIndex(line => /^recent refinements: \d+$/.test(line));
  const kept = log < 0 ? lines : lines.slice(0, log);
  return kept.filter((line, index) => !line.startsWith("Call contract: ") && !(line === "" && kept[index - 1]?.startsWith("Call contract: ")));
}

/**
 * Prime's line on when to call `refine.run()`, which a comm root goes without, with the blank line after it: in the 14 days to 12-05 the 94
 * comm threads ran 0 `refine.run(` cells in 7,914 requests, and role step 18 has a comm thread save a lesson with `rlm.harness` (d10,
 * ~/work/d10-261205/room-comm-crawler-guy.md).
 */
const REFINE_WHEN = /^When to call `await refine\.run\(\)`: /;
function commLines(lines: readonly string[]): string[] {
  return lines.filter((line, index) => !REFINE_WHEN.test(line) && !(line === "" && REFINE_WHEN.test(lines[index - 1] ?? "")));
}

/** The agent's memory store (`memory.sqlite` in its harness folder) and the texts its block ranks entries by. */
export type AgentMemory = { dir: string; query: MemoryQuery };

/**
 * A global prompt entry whose title cites a correction id, such as "(policy/tests, c193, v1)": it restates a ledger rule, and an agent's
 * thread prints the ledger in its corrections block. On 12-04 86 of the 105 global prompt entries cited one, and the six of them in vent's
 * work thread digest restated c117, c189, c190, c100 with c239, c196 with c197 and c108, all but c190 lines of that prompt's own block and
 * c190 cited in its guidance, 2,698 characters (d10, ~/work/d10-261204/work-vent.md finding 7). Only a work root drops them: its block held
 * about 149 lines that day, and a job's held 14 and a comm root's 10, so there most cited ids, such as c158, c168 and c137, are in no line.
 */
const CITES_CORRECTION = /\bc\d+\b/;

/**
 * Prime's digest of `state`, or in an agent's thread (`agent` set) the digest an agent gets: Prime's scope lines replaced by the agent's,
 * the agent's whole store as its own block after the header, and Prime's ranked kind sections over the global entries alone, so the
 * agent's entries do not compete with hundreds of shared ones for six lines. In a work root those sections leave out the global prompt
 * entries that cite a correction id (`CITES_CORRECTION`); `rlm.harness.search` still finds them.
 *
 * A job (`job`: a child conversation, or the root of an agent's job thread) gets the shorter digest of `jobLines` and `JOB_FULL_ENTRIES`.
 * The root of a comm thread (`comm`) and the root of a work thread get `jobLines` with every agent entry in full, and a comm root also
 * goes without the refine line (`commLines`). A Prime chat (no `agent`) keeps the whole digest.
 */
export function formatDigest(state: HarnessState, options: Parameters<typeof formatHarnessStateForPrompt>[1] & {}, agent?: string, memory?: AgentMemory, job = false, comm = false): string {
  const prime = (from: HarnessState): string[] => {
    const lines = formatHarnessStateForPrompt(from, options).split("\n");
    // A comm root drops both parts too: 91 comm threads ran 0 refine.run or rlm.spawn cells in 6,772 requests to 12-02 (~/work/d10-261202b/comm-digest-use.py).
    // So does a work root: work roots named a refinement id in 0 tool calls of 53,792 requests to 12-04, and their base prompt holds the
    // call contract as "RLM-native call contract:" (d10, ~/work/d10-261204/work-vent.md finding 4).
    return comm ? commLines(jobLines(lines)) : job || agent ? jobLines(lines) : lines;
  };
  if (!agent) return prime(state).join("\n").trim();
  const own: HarnessEntry[] = [];
  const shared: HarnessState = { ...state, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} } };
  for (const kind of Object.keys(state.entries) as RefinementKind[]) {
    for (const [id, entry] of Object.entries(state.entries[kind])) {
      if (entry.scope === "local") own.push(entry);
      else if (kind !== "prompt" || job || comm || !CITES_CORRECTION.test(entry.title)) (shared.entries[kind] ??= {})[id] = entry;
    }
  }
  const [scope, keep] = agentScopeLines(agent);
  const lines = prime(shared).map(line => (line === PRIME_SCOPE_LINES[0] ? scope : line === PRIME_SCOPE_LINES[1] ? keep : line));
  const at = lines.findIndex((line, index) => index > 0 && line === "" && lines[index - 1]?.startsWith("Use these continual harness"));
  const block = agentBlock(agent, own, options.queryTerms, memory, job);
  return (at < 0 ? [...lines, "", ...block] : [...lines.slice(0, at + 1), ...block, ...lines.slice(at + 1)]).join("\n").trim();
}

/** An input the model reads as a user message: an owner's or agent's message, an imported Prime custom message. Not a summary or a reset. */
const isInput = (entry: EntryRecord, view: ContextView, index: number): boolean =>
  entry.kind !== "pi.compaction" && entry.kind !== "pi.reset" && view.contributions[index]?.[0]?.role === "user";

/** The deliveries a context whose head marker is `head` still holds: those sent at or after it. */
export const keptDeliveries = (head: number | undefined, deliveries: readonly DigestDelivery[]): DigestDelivery[] =>
  deliveries.filter(delivery => delivery.after >= (head ?? 0));

/**
 * The deliveries the context still holds, each with the index in `view.entries` of the input it goes before, or -1 while that input is
 * still queued. A compaction or reset ends every delivery sent before it, as Prime's rebuilt context keeps no digest message from before
 * its compaction and holds the snapshot instead; here the next input gets the full digest.
 */
export function placeDeliveries(view: ContextView, deliveries: readonly DigestDelivery[]): { delivery: DigestDelivery; before: number }[] {
  return keptDeliveries(view.head?.id as number | undefined, deliveries).map(delivery => ({
    delivery,
    before: view.entries.findIndex((entry, index) => entry.id !== view.head?.id && (entry.id as number) > delivery.after && isInput(entry, view, index)),
  }));
}

/**
 * The request's messages with each placed delivery as a user message right before its input. The message carries no timestamp, as the
 * turn wrappers (`withMessageIds`) mark every timed user message as the owner's, and Prime's digest is a custom message they skip.
 */
export function withDigests(messages: readonly Message[], view: ContextView, deliveries: readonly DigestDelivery[]): Message[] | undefined {
  const byInput = new Map<number, string[]>();
  for (const { delivery, before } of placeDeliveries(view, deliveries)) {
    if (before < 0) continue;
    const stamp = view.contributions[before]?.[0]?.timestamp;
    if (typeof stamp !== "number") continue;
    byInput.set(stamp, [...byInput.get(stamp) ?? [], delivery.text]);
  }
  if (!byInput.size) return undefined;
  const out: Message[] = [];
  for (const message of messages) {
    const texts = message.role === "user" ? byInput.get(message.timestamp) : undefined;
    if (texts) {
      for (const text of texts) out.push({ role: "user", content: [{ type: "text", text }] } as unknown as Message);
      byInput.delete(message.timestamp);
    }
    out.push(message);
  }
  return out;
}
