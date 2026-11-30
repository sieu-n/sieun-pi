/**
 * `reviewRequest` and `plannerRequest` (`refine.ts`), the review and plan prompts in the order the prompt cache needs:
 * 1. For an agent's thread, a thread with no agent and a global refine, each request holds every line of Prime's order of the prompt.
 * 2. The global entries block is the same text for every agent, for a thread with no agent, for a review and for a plan, and holds no
 *    count and no local entry, so two calls differ only after it. A global refine shows those entries whole and has its own block.
 * 3. The system prompt is that block, the history and the role's prompt, and the conversation text is only in the user prompt.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { plannerOverview } from "../src/core/digest.ts";
import { plannerPrompt, plannerRequest, PLANNER_PROMPT, REVIEW_PROMPT, reviewPrompt, reviewRequest, type RefineResult } from "../src/core/refine.ts";
import { emptyState, mergeStates, type HarnessEntry, type HarnessState, type Kind } from "../src/core/store.ts";

const entry = (kind: Kind, id: string, scope: "global" | "local", content: string): HarnessEntry =>
  ({ id, kind, title: `title of ${id}`, content, path: "general", scope, reference: kind === "skill" ? { type: "python", import: "m", callable: "f" } : {}, arguments: {}, metadata: {}, source: "refine", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z", version: 1 });

function store(scope: "global" | "local", counts: Partial<Record<Kind, number>>, word: string): HarnessState {
  const state = emptyState();
  for (const [kind, count] of Object.entries(counts) as [Kind, number][]) {
    for (let i = 0; i < count; i++) state.entries[kind][`${word}_${kind}_${i}`] = entry(kind, `${word}_${kind}_${i}`, scope, `${word} ${kind} ${i}: ${"fact ".repeat(70)}`);
  }
  return state;
}

const global = store("global", { prompt: 45, memory: 60, skill: 2 }, "shared");
const history: RefineResult[] = [{ id: "refine_1", summary: "one", rationale: "", expectedOutcome: "kept", harnessStatePath: "", scope: "local", appliedEdits: [{ action: "create", kind: "memory", id: "a", applied: true }] }];
const CONVERSATION = "[User]: the conversation text";

test("each request holds every line of Prime's order, and the conversation is only in the user prompt", () => {
  const vent = mergeStates(global, store("local", { memory: 50, subagent: 1 }, "vent"));
  const shown = Array.from({ length: 40 }, (_, i) => `memory:vent_memory_${i}`);
  const plans = [
    { state: vent, args: { global: false, agent: "vent", routes: true, localShown: shown, instructions: "save the rule", row: [{ title: "How vent releases", match: ["release-apps-chat"] }] } },
    { state: mergeStates(global, store("local", { memory: 3, skill: 1 }, "thread")), args: { global: false } },
    { state: global, args: { global: true, instructions: "for every session" } },
  ];
  for (const { state, args } of plans) {
    const request = plannerRequest(state, history, args);
    const text = `${request.system}\n\n${request.own(CONVERSATION)}`;
    for (const line of `${PLANNER_PROMPT}\n\n${plannerPrompt(state, history, CONVERSATION, args)}`.split("\n")) assert.ok(text.includes(line), `plan ${JSON.stringify(args).slice(0, 60)} keeps: ${line.slice(0, 80)}`);
    assert.equal(request.system, [request.shared, request.history, PLANNER_PROMPT].join("\n\n"));
    assert.ok(!request.system.includes(CONVERSATION) && request.own(CONVERSATION).includes(`<conversation>\n${CONVERSATION}\n</conversation>`));
  }
  const reviews = [
    { state: vent, trigger: { reason: "turn_interval" as const, turnsSinceLastReview: 26, agent: "vent", localShown: shown } },
    { state: mergeStates(global, store("local", { memory: 3 }, "thread")), trigger: { reason: "compact" as const, turnsSinceLastReview: 31 } },
  ];
  for (const { state, trigger } of reviews) {
    const request = reviewRequest(state, history, trigger);
    const text = `${request.system}\n\n${request.own(CONVERSATION)}`;
    for (const line of `${REVIEW_PROMPT}\n\n${reviewPrompt(state, history, CONVERSATION, trigger)}`.split("\n")) assert.ok(text.includes(line), `review ${trigger.reason} keeps: ${line.slice(0, 80)}`);
    assert.equal(request.system, [request.shared, request.history, REVIEW_PROMPT].join("\n\n"));
    assert.ok(request.own(CONVERSATION).startsWith(`<trigger>\n${trigger.reason}; ${trigger.turnsSinceLastReview} assistant turns`));
  }
});

test("the global entries block is the same for every agent and for a review and a plan, with no count and no local entry", () => {
  const vent = mergeStates(global, store("local", { memory: 50 }, "vent"));
  const seo = mergeStates(global, store("local", { memory: 900, prompt: 4 }, "seo"));
  const thread = mergeStates(global, store("local", { memory: 3 }, "thread"));
  const blocks = [
    reviewRequest(vent, history, { reason: "turn_interval", turnsSinceLastReview: 26, agent: "vent" }).shared,
    plannerRequest(vent, [], { global: false, agent: "vent", routes: true }).shared,
    reviewRequest(seo, [], { reason: "compact", turnsSinceLastReview: 90, agent: "seo", localShown: ["memory:seo_memory_7"] }).shared,
    plannerRequest(thread, history, { global: false }).shared,
    reviewRequest(thread, history, { reason: "turn_interval", turnsSinceLastReview: 25 }).shared,
  ];
  for (const block of blocks) assert.equal(block, blocks[0]);
  const shared = blocks[0]!;
  assert.ok(shared.startsWith("<global_harness_state>\nprompt:\n- [global:shared_prompt_0] ") && shared.endsWith("\n</global_harness_state>"));
  assert.equal(shared.split("\n").filter(line => line.startsWith("- [global:")).length, 40 + 40 + 2, "40 prompt notes, 40 memories and both skills");
  assert.ok(!/local:|vent|seo|thread|: \d+\n|more /.test(shared), "no count, no local entry and no line that follows the store's size");
  // The lines the global block took are the overview's global lines, each unchanged.
  const overview = plannerOverview(vent, { localFirst: true }).split("\n");
  for (const line of overview.filter(line => line.startsWith("- [global:"))) assert.ok(shared.includes(`\n${line}\n`));
  const own = reviewRequest(vent, history, { reason: "turn_interval", turnsSinceLastReview: 26, agent: "vent" }).own(CONVERSATION);
  for (const line of overview.filter(line => !line.startsWith("- [global:"))) assert.ok(own.includes(`\n${line}\n`), `the call's own text keeps: ${line.slice(0, 60)}`);
  assert.match(own, /memory: 110\n(- \[local:vent_memory_\d+\][^\n]*\n){50}- 40 global memory entries are in <global_harness_state> above\n- \+20 more memory entries\n/);

  const whole = plannerRequest(global, [], { global: true }).shared;
  assert.notEqual(whole, shared, "a global refine edits the global entries, so it shows them whole");
  assert.ok(whole.includes("fact ".repeat(70).trimEnd()) && !shared.includes("fact ".repeat(70).trimEnd()));
  assert.equal(reviewRequest(store("local", { memory: 2 }, "vent"), [], { reason: "turn_interval", turnsSinceLastReview: 25, agent: "vent" }).shared, "", "no global entry, no block");
});
