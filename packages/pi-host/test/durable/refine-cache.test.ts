/**
 * A refine review or plan request on the wire (`refine-cache.ts` `sendRefine`), through pi-ai's Anthropic provider and `withCacheShape`
 * as a thread's models send it, with a fetch that keeps the body and answers 400:
 * 1. Two reviews of one thread, a plan, and a review of another agent's thread send the same bytes up to the breakpoint after the global
 *    entries, though their turn counts, local entries, counts and transcripts differ.
 * 2. A review and the plan after it also send the same bytes up to the 5 minute breakpoint after the history, and the role's prompt and
 *    the call's own text have no breakpoint.
 * 3. Each request holds every line Prime's order of the prompt held.
 * 4. A body whose system prompt has no breakpoint, another provider's or one sent with the cache off, is left as it is.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { createModels } from "@earendil-works/pi-ai/models";
import { plannerPrompt, plannerRequest, PLANNER_PROMPT, REVIEW_PROMPT, reviewPrompt, reviewRequest, type RefineRequest, type RefineResult } from "../../../pi-harness/src/core/refine.ts";
import { emptyState, mergeStates, type HarnessEntry, type HarnessState, type Kind } from "../../../pi-harness/src/core/store.ts";
import { withCacheShape } from "../../src/durable/cache-shape.ts";
import { refineBreakpoints, sendRefine } from "../../src/durable/refine-cache.ts";

type Block = { type: string; text: string; cache_control?: { type: string; ttl?: string } };
type Body = { system: Block[]; messages: { role: string; content: Block[] }[]; tools?: unknown };

const entry = (kind: Kind, id: string, scope: "global" | "local", content: string): HarnessEntry =>
  ({ id, kind, title: `title of ${id}`, content, path: "general", scope, reference: {}, arguments: {}, metadata: {}, source: "refine", created_at: "2026-11-01T00:00:00.000Z", updated_at: "2026-11-01T00:00:00.000Z", version: 1 });

function store(scope: "global" | "local", counts: Partial<Record<Kind, number>>, word: string): HarnessState {
  const state = emptyState();
  for (const [kind, count] of Object.entries(counts) as [Kind, number][]) {
    for (let i = 0; i < count; i++) state.entries[kind][`${word}_${kind}_${i}`] = entry(kind, `${word}_${kind}_${i}`, scope, `${word} ${kind} ${i}: ${"fact ".repeat(80)}`);
  }
  return state;
}

const record = (id: string): RefineResult => ({
  id, summary: `summary of ${id}`, rationale: "", expectedOutcome: `outcome of ${id}`, harnessStatePath: "", scope: "local",
  appliedEdits: [{ action: "create", kind: "memory", id: `entry_of_${id}`, applied: true }],
});

/** The body `sendRefine` puts on the wire for `request`, with `apiKey` an API key or an OAuth token. */
async function wire(request: RefineRequest, conversation: string, apiKey: string): Promise<Body> {
  const models = createModels();
  models.setProvider(withCacheShape(anthropicProvider()));
  const model = models.getModels("anthropic").find(m => m.reasoning);
  assert.ok(model, "pi-ai lists an Anthropic model");
  let body: unknown;
  const fetch = async (_url: unknown, init?: { body?: unknown }) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "test" } }), { status: 400, headers: { "content-type": "application/json" } });
  };
  await sendRefine(models, model, request, conversation, 4096, { apiKey, fetch, cacheRetention: "long", maxRetries: 0, reasoning: "low", sessionId: "thread-1" } as never);
  assert.ok(body, "the request reached the fetch");
  return body as Body;
}

/** The request's tools and system blocks up to the one whose text is `text`, breakpoints included: what the cache reads for the next call. */
function prefixThrough(body: Body, text: string): string {
  const at = body.system.findIndex(block => block.text === text);
  assert.ok(at >= 0, `a system block holds ${JSON.stringify(text.slice(0, 40))} alone`);
  assert.ok(body.system[at]!.cache_control, "that block has a breakpoint");
  return JSON.stringify({ tools: body.tools, system: body.system.slice(0, at + 1) });
}

const everyText = (body: Body): string => [...body.system, ...body.messages.flatMap(message => message.content)].map(block => block.text).join("\n\n");

test("review and plan calls share their bytes up to the breakpoint after the global entries, and a review and its plan up to the one after the history", async () => {
  const global = store("global", { prompt: 45, memory: 60 }, "shared");
  const vent = mergeStates(global, store("local", { memory: 50 }, "vent"));
  const ventLater = mergeStates(global, store("local", { memory: 53 }, "vent"));
  const seo = mergeStates(global, store("local", { memory: 7, prompt: 2 }, "seo"));
  const history = [record("refine_1"), record("refine_2")];
  const shown = (from: number) => Array.from({ length: 40 }, (_, i) => `memory:vent_memory_${from + i}`);
  const first = { reason: "turn_interval" as const, turnsSinceLastReview: 26, agent: "vent", localShown: shown(0) };
  const second = { reason: "compact" as const, turnsSinceLastReview: 58, agent: "vent", localShown: shown(10) };
  const other = { reason: "turn_interval" as const, turnsSinceLastReview: 25, agent: "seo" };
  const planArgs = { global: false, routes: true, agent: "vent", instructions: "Automatic refine review triggered by turn_interval.", localShown: shown(5), row: [{ title: "How vent releases", match: ["release-apps-chat"] }] };
  const calls = [
    { name: "first review", request: reviewRequest(vent, history, first), conversation: "[User]: first slice", old: `${REVIEW_PROMPT}\n\n${reviewPrompt(vent, history, "[User]: first slice", first)}` },
    { name: "its plan", request: plannerRequest(vent, history, planArgs), conversation: "[User]: earlier\n\n[User]: first slice", old: `${PLANNER_PROMPT}\n\n${plannerPrompt(vent, history, "[User]: earlier\n\n[User]: first slice", planArgs)}` },
    { name: "second review", request: reviewRequest(ventLater, [...history, record("refine_3")], second), conversation: "[User]: second slice", old: `${REVIEW_PROMPT}\n\n${reviewPrompt(ventLater, [...history, record("refine_3")], "[User]: second slice", second)}` },
    { name: "another agent's review", request: reviewRequest(seo, [], other), conversation: "[User]: seo slice", old: `${REVIEW_PROMPT}\n\n${reviewPrompt(seo, [], "[User]: seo slice", other)}` },
  ];
  const shared = calls[0]!.request.shared;
  assert.ok(shared.length > 20_000 && shared.includes("- [global:shared_memory_39]") && !shared.includes("shared_memory_40") && !/vent|seo|: \d+\n/.test(shared), "the shared block is the 40 global entries per kind, with no count and no local entry");
  for (const apiKey of ["sk-ant-api-test", "sk-ant-oat01-test"]) {
    const bodies: Body[] = [];
    for (const call of calls) bodies.push(await wire(call.request, call.conversation, apiKey));
    for (const [index, call] of calls.entries()) {
      const body = bodies[index]!;
      assert.equal(prefixThrough(body, shared), prefixThrough(bodies[0]!, shared), `${apiKey}, ${call.name}: byte for byte the first review's request up to the breakpoint after the global entries`);
      const text = everyText(body);
      for (const line of call.old.split("\n")) assert.ok(text.includes(line), `${call.name} keeps the line: ${line.slice(0, 80)}`);
      const marks = body.system.map(block => block.cache_control ? block.cache_control.ttl ?? "5m" : "none").slice(-3);
      assert.deepEqual(marks, ["1h", "5m", "none"], `${apiKey}, ${call.name}: the global entries, the history and the role's prompt, the longer lifetime first`);
      assert.equal(body.system.filter(block => block.cache_control).length, 2, `${apiKey}, ${call.name}: no other system breakpoint`);
      assert.deepEqual(body.messages.map(message => message.content.map(block => block.cache_control)), [[undefined]], `${call.name}: one user block, the call's own text, never written to the cache`);
    }
    const [review, plan, later] = bodies;
    const historyText = calls[0]!.request.history;
    assert.equal(prefixThrough(plan!, historyText), prefixThrough(review!, historyText), `${apiKey}: the plan sends its review's bytes up to the breakpoint after the history`);
    assert.ok(!later!.system.some(block => block.text === historyText), "a later review's history holds the refine between them");
    assert.equal(review!.system.at(-1)!.text, REVIEW_PROMPT);
    assert.equal(plan!.system.at(-1)!.text, PLANNER_PROMPT);
    const own = review!.messages[0]!.content[0]!.text;
    assert.ok(own.startsWith("<trigger>\nturn_interval; 26 assistant turns") && own.includes("memory: 110\n- 40 of 50 local memory entries") && own.includes("- 40 global memory entries are in <global_harness_state> above\n- +20 more memory entries"), "the turn count, the counts and the local entries are in the call's own text");
  }
});

test("an entry cut inside a character pair still splits, an empty global store sends no shared block, and a body with no system breakpoint is left as it is", async () => {
  // The 240-character cut of an entry's content can end on half of a character pair, which pi-ai drops from the text it sends.
  const cut = store("global", { memory: 1 }, "shared");
  cut.entries.memory.shared_memory_0!.content = `${"x".repeat(239)}\u{1F600} after the cut`;
  const split = reviewRequest(cut, [], { reason: "turn_interval", turnsSinceLastReview: 25 });
  assert.match(split.shared, /x\ud83d\n/, "the shared text ends an entry on an unpaired half");
  const sent = await wire(split, "[User]: hi", "sk-ant-oat01-test");
  assert.deepEqual(sent.system.map(block => block.cache_control ? block.cache_control.ttl ?? "5m" : "none"), ["none", "1h", "5m", "none"]);
  assert.deepEqual(sent.messages[0]!.content.map(block => block.cache_control), [undefined]);

  const request = reviewRequest(store("local", { memory: 2 }, "vent"), [], { reason: "turn_interval", turnsSinceLastReview: 25, agent: "vent" });
  assert.equal(request.shared, "");
  assert.equal(request.system, `${request.history}\n\n${REVIEW_PROMPT}`);
  const body = await wire(request, "[User]: hi", "sk-ant-api-test");
  assert.deepEqual(body.system.map(block => [block.text, block.cache_control]), [[request.history, { type: "ephemeral" }], [REVIEW_PROMPT, undefined]]);

  const openai = { input: [{ role: "user", content: [{ type: "input_text", text: "x" }] }] };
  assert.equal(refineBreakpoints(structuredClone(openai), request), undefined);
  const off = { system: [{ type: "text", text: request.system }], messages: [{ role: "user", content: [{ type: "text", text: "own" }] }] };
  const kept = structuredClone(off);
  assert.equal(refineBreakpoints(kept, request), undefined);
  assert.deepEqual(kept, off);
});
