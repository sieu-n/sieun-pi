/**
 * `reviewRequest` and `plannerRequest` (`refine.ts`), the review and plan prompts as pi-host sends them:
 * 1. For an agent's thread, a thread with no agent and a global refine, each request holds every line of Prime's order of the prompt.
 * 2. The system prompt is the history and the role's prompt, so a review and its plan start with the same bytes, and the conversation
 *    text and every entry line are only in the user prompt.
 * 3. `globalShown` picks the global entries a call shows: the named ones in the order given, an empty list none, and without it Prime's
 *    first 40 per kind. Each kind's count and its "+N more" line say how many the store holds in every case.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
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
    { state: vent, args: { global: false, agent: "vent", routes: true, localShown: shown, globalShown: ["memory:shared_memory_50", "prompt:shared_prompt_2"], instructions: "save the rule", row: [{ title: "How vent releases", match: ["release-apps-chat"] }] } },
    { state: mergeStates(global, store("local", { memory: 3, skill: 1 }, "thread")), args: { global: false } },
    { state: global, args: { global: true, instructions: "for every session" } },
  ];
  for (const { state, args } of plans) {
    const request = plannerRequest(state, history, args);
    const text = `${request.system}\n\n${request.own(CONVERSATION)}`;
    for (const line of `${PLANNER_PROMPT}\n\n${plannerPrompt(state, history, CONVERSATION, args)}`.split("\n")) assert.ok(text.includes(line), `plan ${JSON.stringify(args).slice(0, 60)} keeps: ${line.slice(0, 80)}`);
    assert.equal(request.system, [request.history, PLANNER_PROMPT].join("\n\n"));
    assert.ok(!request.system.includes(CONVERSATION) && request.own(CONVERSATION).includes(`<conversation>\n${CONVERSATION}\n</conversation>`));
  }
  const reviews = [
    { state: vent, trigger: { reason: "turn_interval" as const, turnsSinceLastReview: 26, agent: "vent", localShown: shown, globalShown: [] } },
    { state: mergeStates(global, store("local", { memory: 3 }, "thread")), trigger: { reason: "compact" as const, turnsSinceLastReview: 31 } },
  ];
  for (const { state, trigger } of reviews) {
    const request = reviewRequest(state, history, trigger);
    const text = `${request.system}\n\n${request.own(CONVERSATION)}`;
    for (const line of `${REVIEW_PROMPT}\n\n${reviewPrompt(state, history, CONVERSATION, trigger)}`.split("\n")) assert.ok(text.includes(line), `review ${trigger.reason} keeps: ${line.slice(0, 80)}`);
    assert.equal(request.system, [request.history, REVIEW_PROMPT].join("\n\n"));
    assert.ok(request.own(CONVERSATION).startsWith(`<trigger>\n${trigger.reason}; ${trigger.turnsSinceLastReview} assistant turns`));
  }
});

test("globalShown picks the global entries a call shows, in its order, and an empty list shows none", () => {
  const vent = mergeStates(global, store("local", { memory: 50 }, "vent"));
  const globalLines = (text: string) => text.split("\n").filter(line => line.startsWith("- [global:")).map(line => /^- \[global:([^\]]+)\]/.exec(line)![1]);

  // The pick for a given turn: the named entries under their kind, best first, whatever their place in the store's file.
  const picked = ["memory:shared_memory_57", "prompt:shared_prompt_44", "memory:shared_memory_3", "memory:gone_since_the_ranking"];
  const plan = plannerRequest(vent, history, { global: false, agent: "vent", routes: true, globalShown: picked }).own(CONVERSATION);
  assert.deepEqual(globalLines(plan), ["shared_prompt_44", "shared_memory_57", "shared_memory_3"]);
  assert.match(plan, /prompt: 45\n- \[global:shared_prompt_44\][^\n]*\n- \+44 more prompt entries\n/);
  assert.match(plan, /memory: 110\n(- \[local:vent_memory_\d+\][^\n]*\n){50}- \[global:shared_memory_57\][^\n]*\n- \[global:shared_memory_3\][^\n]*\n- \+58 more memory entries\n/);
  assert.match(plan, /skill: 2\n- \+2 more skill entries\n/);
  const line = plan.split("\n").find(text => text.startsWith("- [global:shared_memory_57]"))!;
  assert.ok(line.endsWith(`: ${`shared memory 57: ${"fact ".repeat(70)}`.slice(0, 240)}`), "a plan in an agent's thread cannot edit a global entry, so it shows 240 characters of each");

  // A turn that matches nothing, and a review: no global line, and the counts still say what the store holds.
  for (const own of [
    plannerRequest(vent, history, { global: false, agent: "vent", globalShown: [] }).own(CONVERSATION),
    reviewRequest(vent, history, { reason: "turn_interval", turnsSinceLastReview: 26, agent: "vent", globalShown: [] }).own(CONVERSATION),
  ]) {
    assert.deepEqual(globalLines(own), []);
    assert.match(own, /prompt: 45\n- \+45 more prompt entries\nmemory: 110\n(- \[local:vent_memory_\d+\][^\n]*\n){50}- \+60 more memory entries\nskill: 2\n- \+2 more skill entries\nsubagent: 0\n/);
  }

  // Without the list, Prime's first 40 per kind in file order, as the Pi extension's prompts show them.
  const prime = plannerRequest(vent, history, { global: false, agent: "vent" }).own(CONVERSATION);
  assert.deepEqual(globalLines(prime), [...Array.from({ length: 40 }, (_, i) => `shared_prompt_${i}`), ...Array.from({ length: 40 }, (_, i) => `shared_memory_${i}`), "shared_skill_0", "shared_skill_1"]);

  // A thread with no agent: the matched global entries first, then the thread's own entries, which Prime's order left behind the first 40.
  const thread = mergeStates(global, store("local", { memory: 3 }, "thread"));
  const mixed = plannerRequest(thread, history, { global: false, globalShown: ["memory:shared_memory_9"] }).own(CONVERSATION);
  assert.match(mixed, /memory: 63\n- \[global:shared_memory_9\][^\n]*\n(- \[local:thread_memory_\d\][^\n]*\n){3}- \+59 more memory entries\n/);

  // A global refine edits the global entries, so the ones it shows are whole.
  const whole = plannerRequest(global, [], { global: true, globalShown: ["memory:shared_memory_12"] }).own(CONVERSATION);
  assert.deepEqual(globalLines(whole), ["shared_memory_12"]);
  assert.ok(whole.includes(`shared memory 12: ${"fact ".repeat(70).trimEnd()}`));
});

test("the system prompt is the history and the role's prompt, the same start for a review and its plan whatever each shows", () => {
  const vent = mergeStates(global, store("local", { memory: 50 }, "vent"));
  const review = reviewRequest(vent, history, { reason: "turn_interval", turnsSinceLastReview: 26, agent: "vent", globalShown: [] });
  const plan = plannerRequest(vent, history, { global: false, agent: "vent", routes: true, globalShown: ["memory:shared_memory_57"] });
  assert.equal(review.history, plan.history);
  assert.ok(review.history.startsWith("<refinement_history>\n[refine_1] one\n") && review.history.endsWith("\n</refinement_history>"));
  assert.equal(review.system, `${review.history}\n\n${REVIEW_PROMPT}`);
  assert.equal(plan.system, `${plan.history}\n\n${PLANNER_PROMPT}`);
  for (const request of [review, plan]) assert.ok(!/\[(global|local):/.test(request.system), "no entry line is in the system prompt");
  assert.notEqual(reviewRequest(vent, [], { reason: "turn_interval", turnsSinceLastReview: 26, agent: "vent" }).history, review.history, "another history, another start");
});
