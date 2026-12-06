/**
 * Prime's `refine` Python module in a durable thread: `refine.run` and `refine.status`, with Prime's answers (agent-session.ts
 * `handleRefineHostRequest`). `refine.run` only schedules: the request waits in the conversation's `prime.refine` document, so a pi-host restart
 * before the run settles keeps it. When the run settles (`settled`), the module plans with Prime's planner prompt on the conversation's own model,
 * applies the edits to the conversation's local store (`HostCall.harnessDir`, the agent's store in an agent's thread) or with `global=True` to the
 * global one, records the refine, and hands the conversation Prime's `[self-refinement]` notice as an input, so the agent resumes and the next
 * turn's digest update (`prime-harness.ts`) shows the change. This keeps owner rule c86, a refine in the same turn as its correction.
 *
 * Prime's auto-refine runs here too: at a settle with no request, after Prime's turn interval or a compaction and its cooldown, Prime's review
 * gate asks the model whether the turns hold something to keep, and a yes runs the planner with Prime's auto instructions. In an agent's
 * thread the root and every job conversation refine into the agent's store, and the root auto-refines into it, with the planner and review
 * told it is the agent's memory (pi-harness `agentPolicy`), so an agent keeps its own memory with no one asking. The planner sees each
 * entry it may edit in full and the agent's memory row (pi-harness `KEEP_POLICY`, `memory-row.ts`), so an update keeps what the entry held.
 *
 * A general standard, such as a coding standard or how every agent writes, goes to a skill rather than a store (owner, #sw-factory-build p110):
 * the planner returns it as a skill route (pi-harness `ROUTE_POLICY`), and a `[skill-route]` input has the file's owner make the edit through a
 * commit, as sieun-pi's `skills/refine-harness` says: the owner by the skills DB gets it in its work thread, and the learner's root gets the
 * routes for its own agent's files and for files no agent owns (`skill-route.ts`). A walk's throwaway test agent (`HostCall.test`) gets no route and no global
 * write: every refine of it writes its own store, which goes with it, since a lesson from a made-up task must not change shared rules. On 11-21
 * a blind run's test agent got a route and pushed d87524e0, a config/AGENTS.md change for every agent.
 *
 * The planning, the edit rules and the texts are pi-harness's port of Prime 0.9.8 (`packages/pi-harness/src/core`). A store write goes through its
 * `updateState`, which holds the file lock Prime's `harness.py` takes, and two refines of one store run one after the other.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { defineDoc, ROOT_CONVERSATION_ID, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";
import { conversationText } from "../../../pi-harness/src/core/conversation.ts";
import { readMemoryRow } from "../../../pi-harness/src/core/memory-row.ts";
import {
  applyProposal, autoRefineInstructions, mergeHistory, newRefineId, noticeContent, outcomeContent, parseProposal, parseReview, plannerRequest, reviewRequest,
  type AutoReason, type RefineRequest, type RefineResult,
} from "../../../pi-harness/src/core/refine.ts";
import { appendRefinementLog, filesIdentity, mergeStates, readRefinementLog, readState, REFINEMENT_LOG, stateFile, updateState, type HarnessState, type Scope } from "../../../pi-harness/src/core/store.ts";
import { assistantsAfter, contextSummary } from "./context-summary.ts";
import type { HostCall, HostModule, HostModuleOptions } from "./host-modules.ts";
import { track } from "../loop-stall.ts";
import { harnessNearest } from "./digest-worker.ts";
import { sendRefine } from "./refine-cache.ts";
import { ChatApp } from "./chat-app.ts";
import { chatDesk, handRoutes, type HeldRoute, type RouteDesk } from "./skill-route.ts";
import { getGlobalHarnessStateDir } from "./vendor/prime-harness.ts";

const context = BACKGROUND_CONTEXT;

/** Prime's answer to `refine.run` outside a run. */
export const NO_ACTIVE_TURN = "no active turn; refine can only be requested while a turn is running";
/** Prime's note for a scheduled refine. */
export const SCHEDULED_NOTE =
  "Refinement runs when the current turn ends; applied edits are appended to your context as a refinement notice and you resume automatically. Continue working normally.";
/** Prime's planner keeps the last 80,000 characters of the conversation (refinement.ts `planRefinement`). */
const PLANNER_CONVERSATION = 80_000;
/** Prime's `REFINEMENT_MAX_OUTPUT_TOKENS`, the planner's output cap when reasoning is off. */
const NO_THINKING_PLANNER_TOKENS = 32_000;
/** Prime's review gate reads the last 40,000 characters and answers in at most 4,096 tokens with reasoning off (pi-harness `index.ts`). */
const REVIEW_CONVERSATION = 40_000;
const NO_THINKING_REVIEW_TOKENS = 4_096;
/** The local entries an agent's review sees, nearest the conversation first: Prime's VFn shows the planner and the review 40 per kind. */
const REVIEW_LOCAL_ENTRIES = 40;
/**
 * The global entries a plan shows, the ones that best match the words that say what it is about (`nearestGlobal`). A plan in an agent's
 * thread cannot edit a global entry, and it reads these to see what the shared store already holds: of the 1,121 plans of 11-24 to
 * 11-30 none changed a global entry, and 47 wrote an entry that overlaps one, 60 pairs by text match. The first 40 per kind in file
 * order, shown until 12-01, held 1 of the 60 entries; the best 10 by the reviewer's rationale hold 47, the best 20 hold 51 and the
 * best 40 hold 53. 20 lines are about 3.9k tokens of fresh input (~/work/p467-prompt-slop/refine-global-pick/REPORT.md).
 */
const PLAN_GLOBAL_ENTRIES = 20;
const NO_DIGEST_FLAGS = { includeIpythonExamples: false, includeShellExamples: false, includeRefineExamples: false };
/** A message's text parts, which the review ranks the agent's entries by. */
const textOfMessage = (m: Message): string => typeof m.content === "string" ? m.content
  : (m.content as { type: string; text?: string }[]).flatMap(part => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
/** The note a job of an agent gets: its refine writes the agent's memory and, as a child, it is not resumed with a notice. */
export const JOB_SCHEDULED_NOTE =
  "Refinement runs when the current turn ends and writes your agent's memory, which every later thread of the agent reads. You get no notice; continue working normally.";

/** Prime's `autoRefine` settings keys in `<agentDir>/settings.json`, with Prime's defaults: on, every 25 assistant turns and at a compaction, 20 minutes apart. */
export type AutoRefine = { enabled: boolean; turnInterval: number; compact: boolean; cooldownMs: number };
export function autoRefineSettings(agentDir: string): AutoRefine {
  let raw: Record<string, unknown> = {};
  try {
    const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>;
    if (settings.autoRefine && typeof settings.autoRefine === "object") raw = settings.autoRefine as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const num = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  return { enabled: raw.enabled !== false, turnInterval: Math.max(1, num(raw.turnInterval, 25)), compact: raw.compact !== false, cooldownMs: Math.max(0, num(raw.cooldownMs, 1_200_000)) };
}

/**
 * A `refine.run` the conversation's next settle serves; `id` tells a request that came while a refine planned from the one it serves.
 * `about` holds an auto-refine's reviewer rationale and instructions, the words its plan's global entries are ranked by. The plan's
 * `instructions` wrap them in the fixed sentences of `autoRefineInstructions`, whose words put the global note on refine.run among the
 * best 20 for 1,069 of 1,121 real plans, against 75 by the rationale alone.
 */
type Pending = { id: string; instructions?: string; about?: string; global?: boolean; at: number; auto?: AutoReason };
/** The last auto-refine review: when it ran and the newest context entry it read, so the next one counts the turns after it. */
type Reviewed = { at: number; after: number };

/**
 * Prime's `prime-agent.refinement` session entries: the pending request and each refine record of the conversation, and the last auto review.
 * `held` keeps each skill route to another agent's work thread whose box was away, which a later settle or retry sends (`skill-route.ts`).
 */
export const RefineDoc = defineDoc<{ pending: Pending | null; records: JsonObject[]; reviewed?: Reviewed; held?: HeldRoute[] }>({
  kind: "prime.refine",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ pending: null, records: [] }),
  checkpointWhen: () => true,
});

/** The planner call for one request and conversation text, which a test replaces; default the conversation's model through `call.models`. */
export type PlannerCall = (call: HostCall, request: RefineRequest, conversation: string, signal: AbortSignal, noThinkingCap?: number) => Promise<string>;

export interface RefineModuleOptions extends HostModuleOptions {
  /** The global store; default `<agentDir>/harness`, the one the digest reads (`prime-harness.ts` `mergedHarnessState`). */
  globalDir?: string;
  planner?: PlannerCall;
  /** Prime's auto-refine settings; default `autoRefineSettings(agentDir)`, read at each settle. */
  autoRefine?: () => AutoRefine;
  /** Where skill routes go by the owner of their file; default apps/chat at `chatUrl` (`skill-route.ts` `chatDesk`). */
  desk?: RouteDesk;
  chatUrl?: string;
}

/** How long a route held for an away box waits before the next try, doubling up to the last. */
const HELD_RETRY_MS = [60_000, 120_000, 300_000, 900_000];

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** A file's inode, size, mtime and ctime, so a cached read notices a write from any process, as pi-harness's `filesIdentity` does. */
function identityOf(file: string): string {
  try {
    const s = statSync(file);
    return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
  } catch {
    return "none";
  }
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

let usageSeq = 0;
/**
 * Puts a review or plan call in the usage ledger under its conversation. Its reply is no entry, so the row takes a negative id, unique per
 * millisecond and call; before this the ledger left these calls out (11-23: 214 calls in 1.9 h, about 165k tokens each for agent factory).
 */
function recordCall(call: HostCall, reply: AssistantMessage): void {
  const usage = reply.usage;
  if (!usage) return;
  call.recordUsage?.({
    entryId: -(Date.now() * 1000 + (usageSeq++ % 1000)), model: `${reply.provider}/${reply.model}`, at: Date.now(),
    input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, cost: usage.cost.total,
    costInput: usage.cost.input, costOutput: usage.cost.output, costCacheRead: usage.cost.cacheRead, costCacheWrite: usage.cost.cacheWrite,
  });
}

/** The conversation's model reply to one review or plan request, with Prime's auxiliary reasoning level (`getAuxiliaryThinkingLevel`). */
const modelPlanner: PlannerCall = async (call, request, conversation, signal, noThinkingCap = NO_THINKING_PLANNER_TOKENS) => {
  const agent = await (await call.harness.conversation(call.conversation as ConversationId, context))?.agent(context);
  if (!agent?.model) throw new Error("No model selected.");
  const model = call.models?.getModel(agent.model.provider, agent.model.modelId);
  if (!call.models || !model) throw new Error(`model ${agent.model.provider}/${agent.model.modelId} is not in the thread's catalog`);
  const thinking = agent.thinkingLevel ?? "low";
  const reasoning = clampThinkingLevel(model, thinking === "off" || thinking === "minimal" ? thinking : "low");
  const reply = await sendRefine(call.models, model, request, conversation, noThinkingCap, { ...(reasoning === "off" ? {} : { reasoning }), signal, sessionId: call.session });
  recordCall(call, reply);
  if (reply.stopReason === "error") throw new Error(reply.errorMessage || "Unknown error");
  if (reply.stopReason === "aborted") throw new Error("aborted");
  if (reply.stopReason === "length") throw new Error("the model stopped before completing its JSON object. This usually means the output budget was exhausted; retry with a smaller request.");
  return reply.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
};

export function refineModule(options: RefineModuleOptions): HostModule {
  const globalDir = options.globalDir ?? getGlobalHarnessStateDir(options.agentDir);
  const planner = options.planner ?? modelPlanner;
  const autoSettings = options.autoRefine ?? (() => autoRefineSettings(options.agentDir));
  /** The refine running for each `<thread>:<conversation>`, with the request it serves. */
  const running = new Map<string, { serves: string; abort: AbortController }>();
  /** The last refine of each store, so two refines of one store never overlap. */
  const stores = new Map<string, Promise<unknown>>();
  const keyOf = (call: HostCall) => `${call.thread.id}:${call.conversation}`;
  let deskMade: RouteDesk | undefined;
  const desk = () => (deskMade ??= options.desk ?? chatDesk(new ChatApp(options.chatUrl)));
  /** The retry timer of each conversation's held routes, by `keyOf`. */
  const retries = new Map<string, { timer: ReturnType<typeof setTimeout>; step: number }>();

  /**
   * Each store and refinement log as last parsed, by file, kept while the file's identity holds. A review and a refine read the global store,
   * the local one and the global log; on 11-23 agent factory's store, the global store and the log were 1.5, 1.6 and 1.6 MB, one review
   * parsed them in about 80 ms of one loop turn, and the reviews that settle together after a pi-host restart did it one after another.
   * A caller never changes what it gets: `mergeStates` and `mergeHistory` copy, and `applyProposal` reads its baseline.
   */
  const parsed = new Map<string, { identity: string; value: unknown }>();
  // Cleared when no refine runs (`serve`), so an idle pi-host keeps no store in memory.
  const cached = <T>(key: string, file: string, read: () => T, identity = identityOf(file)): T => {
    const hit = parsed.get(key);
    if (hit?.identity === identity) return hit.value as T;
    const value = read();
    parsed.set(key, { identity, value });
    return value;
  };
  const stateOf = (dir: string, scope: Scope): HarnessState => {
    const file = resolve(stateFile(dir));
    // A local store's memory entries live in memory.sqlite, whose revision `filesIdentity` adds to the file's identity.
    return cached(`${scope}:${file}`, file, () => readState(dir, scope), filesIdentity([dir]));
  };
  const logOf = (dir = globalDir): RefineResult[] => {
    const file = resolve(join(dir, REFINEMENT_LOG));
    return cached(`log:${file}`, file, () => readRefinementLog<RefineResult>(dir));
  };
  /** The global store a call reads: a test agent's own when its driver named one (`HostCall.globalDir`), else the global store. */
  const globalOf = (call: HostCall): string => call.globalDir ?? globalDir;

  const read = async (call: HostCall) => call.harness.snapshot(RefineDoc, call.conversation as ConversationId, context);
  const write = (call: HostCall, change: (doc: { pending: Pending | null; records: JsonObject[]; reviewed?: Reviewed; held?: HeldRoute[] }) => void) =>
    call.harness.commit(async tx => change(await tx.doc(RefineDoc, call.conversation as ConversationId) as never), context);

  /** Runs `work` after the last refine of the store in `dir`. */
  const exclusive = <T>(dir: string, work: () => Promise<T>): Promise<T> => {
    const key = resolve(stateFile(dir));
    const run = (stores.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    const kept = run.catch(() => undefined);
    stores.set(key, kept);
    void kept.then(() => { if (stores.get(key) === kept) stores.delete(key); });
    return run;
  };

  /** One refine: plan on the conversation's context, then apply under the store lock and record the event (agent-session.ts `_planRefine`, `_applyRefine`). */
  const refine = async (call: HostCall, ask: Pending, signal: AbortSignal): Promise<RefineResult> => {
    const scope: Scope = ask.global && !call.test ? "global" : "local";
    const dir = scope === "global" ? globalDir : call.harnessDir;
    return exclusive(dir, async () => {
      const records = mergeHistory(logOf(globalOf(call)), ((await read(call))?.records ?? []) as unknown as RefineResult[]);
      const global = stateOf(globalOf(call), "global");
      const local = stateOf(call.harnessDir, "local");
      const messages = await contextMessages(call);
      const text = await track("refine context", call.session, async () => conversationText(messages as never).slice(-PLANNER_CONVERSATION));
      const recent = messages.slice(-4).map(textOfMessage);
      // The global entries are ranked by the reviewer's words or the refine.run's instructions, and by the last messages when there are none.
      const about = (ask.about ?? ask.instructions ?? "").trim();
      // An agent's memory can hold tens of thousands of entries, so the planner sees the ones nearest the conversation, as the review does.
      const nearest = await harnessNearest({
        agentDir: options.agentDir, localDir: call.harnessDir, ...(call.globalDir ? { globalDir: call.globalDir } : {}), flags: NO_DIGEST_FLAGS, ...(call.agent ? { agent: call.agent } : {}),
        ...(scope === "local" && call.agent ? { local: { recent: [...recent, ask.instructions ?? ""], limit: REVIEW_LOCAL_ENTRIES } } : {}),
        global: { by: about ? [about] : recent, limit: PLAN_GLOBAL_ENTRIES },
      }, call.log);
      const localShown = scope === "local" && call.agent ? nearest.local : undefined;
      // The agent's memory check grades its store against the row in its folder, so the planner sees the words each expected entry keeps.
      const row = scope === "local" && call.agent ? readMemoryRow(call.harnessDir) : [];
      const args = {
        global: scope === "global", routes: !call.test, ...(ask.instructions ? { instructions: ask.instructions } : {}), ...(scope === "local" && call.agent ? { agent: call.agent } : {}),
        ...(localShown ? { localShown } : {}), globalShown: nearest.global, ...(row.length ? { row } : {}),
      };
      const reply = await planner(call, plannerRequest(scope === "global" ? global : mergeStates(global, local), records, args), text, signal);
      const proposal = parseProposal(reply);
      if (signal.aborted) throw new Error("Refinement cancelled.");
      const id = newRefineId();
      const result = await updateState(dir, scope, state => applyProposal(state, proposal, { id, scope, baseline: scope === "global" ? global : local }));
      result.harnessStatePath = stateFile(dir);
      if (scope === "global") appendRefinementLog(globalDir, result);
      return result;
    });
  };

  /**
   * Whether Prime's auto-refine review is due at this settle (pi-harness `afterRun`): Prime's turn interval of assistant messages since the last
   * review, or a compaction after it, and the cooldown since it. It runs for a thread's root conversation only, as Prime's does for a depth 0
   * session (pi-harness `afterRun`): a job's lessons reach the agent's memory through the job's own `refine.run`, or through its report,
   * which the root's next review reads. From 20:38 to 22:31Z on 11-23 jobs ran 132 of pi-host's 161 reviews and 43 of its 53 plans.
   */
  const autoDue = async (call: HostCall, reviewed: Reviewed | undefined): Promise<{ reason: AutoReason; turns: number; tail: number } | undefined> => {
    if (call.conversation !== ROOT_CONVERSATION_ID) return undefined;
    const auto = autoSettings();
    if (!auto.enabled) return undefined;
    if (reviewed && Date.now() - reviewed.at < auto.cooldownMs) return undefined;
    const summary = await contextSummary(call.harness, call.conversation as ConversationId, context);
    if (!summary) return undefined;
    const after = reviewed?.after ?? 0;
    const turns = assistantsAfter(summary, after);
    const head = summary.head;
    const compacted = auto.compact && head?.kind === "pi.compaction" && head.id > after;
    const reason: AutoReason = compacted ? "compact" : "turn_interval";
    if (reason === "turn_interval" && turns < auto.turnInterval) return undefined;
    return { reason, turns, tail: summary.tail };
  };

  /** Prime's review gate: asks the conversation's model whether the turns since the last review hold something to keep; records the review first. */
  const review = async (call: HostCall, due: { reason: AutoReason; turns: number; tail: number }, signal: AbortSignal) => {
    await write(call, d => { d.reviewed = { at: Date.now(), after: due.tail }; });
    const records = mergeHistory(logOf(globalOf(call)), ((await read(call))?.records ?? []) as unknown as RefineResult[]);
    const state = mergeStates(stateOf(globalOf(call), "global"), stateOf(call.harnessDir, "local"));
    const messages = await contextMessages(call);
    const text = await track("auto-refine context", call.session, async () => conversationText(messages as never).slice(-REVIEW_CONVERSATION));
    // An agent's review sees its 40 local entries nearest the conversation, as Prime's VFn shows 40 per kind; the store keeps every entry.
    const localShown = call.agent
      ? (await harnessNearest({ agentDir: options.agentDir, localDir: call.harnessDir, ...(call.globalDir ? { globalDir: call.globalDir } : {}), agent: call.agent, flags: NO_DIGEST_FLAGS, local: { recent: messages.slice(-4).map(textOfMessage), limit: REVIEW_LOCAL_ENTRIES } }, call.log)).local
      : undefined;
    // A review shows no global entry, only each kind's count. It answers whether the turns hold a fact the conversation's own store
    // lacks, and a yes writes that store. Of 1,335 reviews of 11-24 to 11-30, 3 named a global entry, 2 entries in all, and neither was
    // among the 80 lines shown. Ranked by the last four messages, the best 20 held 18 of the 60 global entries the plans' new entries overlap.
    const trigger = { reason: due.reason, turnsSinceLastReview: due.turns, ...(call.agent ? { agent: call.agent } : {}), ...(localShown ? { localShown } : {}), globalShown: [] };
    return parseReview(await planner(call, reviewRequest(state, records, trigger), text, signal, NO_THINKING_REVIEW_TOKENS));
  };

  /**
   * Serves the conversation's pending request, or Prime's auto-refine when one is due, once no run of it is going, in the background so the
   * settle never waits on the model. It records the refine and hands a root conversation the notice of a refine it asked for; a request that
   * came during the refine is served after it.
   */
  const serve = async (call: HostCall): Promise<void> => {
    const key = keyOf(call);
    if (running.has(key)) return;
    const doc = await read(call);
    if (await call.running()) return;
    const ask = doc?.pending ?? undefined;
    if (ask && lastAborted(await contextMessages(call))) {
      // Prime drops a pending refine.run when its turn was aborted (agent-session.ts `_checkCompaction`).
      await write(call, d => { if (d.pending?.id === ask.id) d.pending = null; });
      call.log(`refine ${ask.id} dropped: its turn was aborted`);
      return;
    }
    const due = ask ? undefined : await track("auto-refine check", call.session, () => autoDue(call, doc?.reviewed));
    if (!ask && !due) return;
    const abort = new AbortController();
    running.set(key, { serves: ask?.id ?? "auto", abort });
    void (async () => {
      try {
        let job = ask;
        if (!job && due) {
          const decision = await review(call, due, abort.signal);
          call.log(`auto-refine review (${due.reason}, ${due.turns} turns): ${decision.shouldRefine ? "refine" : "no refine"}; ${decision.rationale}`);
          if (decision.shouldRefine) {
            job = { id: "auto", at: Date.now(), auto: due.reason, instructions: autoRefineInstructions(due.reason, decision, call.agent), about: `${decision.rationale}\n${decision.instructions ?? ""}` };
          }
        }
        if (!job) return;
        const served = job;
        const result = await refine(call, served, abort.signal);
        await write(call, d => {
          if (d.pending?.id === served.id) d.pending = null;
          d.records.push(json(result) as unknown as JsonObject);
        });
        const applied = result.appliedEdits.filter(e => e.applied).length;
        const routed = result.skillRoutes?.length ? `, ${result.skillRoutes.length} skill routes` : "";
        call.log(`${outcomeContent(result)} (${result.id}, ${applied} of ${result.appliedEdits.length} edits applied, ${result.scope}${routed}${served.auto ? `, auto ${served.auto}` : ""})`);
        // A general standard goes to a skill through a commit (skills/refine-harness, #sw-factory-build p110). The file's owner makes that
        // commit: a route for another agent's file goes to that agent's work thread, and the rest start a turn of this thread's root, also
        // for an auto-refine or a job's refine, since the root is the conversation that edits and commits or hands it on (`route`).
        if (result.skillRoutes?.length && call.test) call.log(`skill routes of ${result.id} dropped: a test agent changes no shared rule`);
        else if (result.skillRoutes?.length) void route(call, result).catch(error => call.log(`skill route ${result.id} failed: ${message(error)}`));
        // Prime posts no notice for a refine with no applied edit, and an auto-refine's notice starts no turn; a job is not resumed either.
        if (applied > 0 && !served.auto && call.conversation === ROOT_CONVERSATION_ID) {
          call.submit({
            text: noticeContent(result, "self"), requestId: `refine-notice:${call.session}:${result.id}`, whenBusy: "followUp",
            entry: { kind: "agent.message", data: { from: "refine", via: "refine-notice" } },
          }).catch(error => call.log(`refine notice ${result.id} failed: ${message(error)}`));
        }
      } catch (error) {
        call.log(`Refinement failed: ${message(error)}`);
        // Prime does not retry a failed refine.run (`_emitRefineFailed`); a pi-host stop mid-plan keeps the request for the next settle.
        if (ask && !abort.signal.aborted) await write(call, d => { if (d.pending?.id === ask.id) d.pending = null; }).catch(() => undefined);
      } finally {
        // The review and the planner ask pi-pool's turn queue as `call.session`, which no settle releases, so the slot goes back here, on
        // success, error and abort. On 11-22 these slots stayed held for the 1800 s lease after each 20 to 40 s refine and took 12.8 of
        // the box's 40 working slots on average (~/work/pool-p145/tree-audit.md).
        await call.releaseSlot().catch(error => call.log(`refine slot release failed: ${message(error)}`));
        if (running.get(key)?.abort === abort) running.delete(key);
        // The parsed stores serve the refines that overlap, such as the burst after a restart; with none left, pi-host holds none of them.
        if (running.size === 0) parsed.clear();
      }
      if (!abort.signal.aborted) await serve(call).catch(error => call.log(`refine: ${message(error)}`));
    })();
  };

  /**
   * Hands a refine's skill routes on by the owner of each file (`skill-route.ts`). The root gets the routes it edits or sends on and a line
   * for each owner pi-host sent to; a send whose box is away waits in the doc's `held` for `sendHeld`.
   */
  const route = async (call: HostCall, result: RefineResult): Promise<void> => {
    const job = call.conversation === ROOT_CONVERSATION_ID ? undefined : call.conversation;
    const learner = { thread: call.thread.id, session: call.session, ...(call.agent ? { agent: call.agent } : {}), ...(job === undefined ? {} : { job }) };
    const out = await handRoutes(result.skillRoutes ?? [], learner, result.id, desk());
    if (out.held.length) {
      await write(call, d => { d.held = [...(d.held ?? []).filter(h => !out.held.some(o => o.requestId === h.requestId)), ...out.held]; });
      retryHeld(call, 0);
    }
    if (out.sent || out.held.length) call.log(`skill routes of ${result.id}: ${out.sent} sent to their owners' work threads, ${out.held.length} held for an away box`);
    if (out.learner) {
      await call.submitRoot({
        text: out.learner, requestId: `skill-route:${call.session}:${result.id}`, whenBusy: "followUp",
        entry: { kind: "agent.message", data: { from: "refine", via: "skill-route" } },
      });
    }
  };

  /** Sends the conversation's held routes again; the ones whose box is still away stay, and one apps/chat refuses is dropped with a log line. */
  const sendHeld = async (call: HostCall): Promise<number> => {
    const held = (await read(call))?.held ?? [];
    const done: string[] = [];
    for (const item of held) {
      const answer = await desk().send(call.thread.id, item);
      if (answer === "away") continue;
      done.push(item.requestId);
      call.log(answer === "sent" ? `held skill route ${item.requestId} sent to ${item.to}` : `held skill route ${item.requestId} dropped: ${answer.missing}`);
    }
    if (done.length) await write(call, d => { d.held = (d.held ?? []).filter(h => !done.includes(h.requestId)); });
    return held.length - done.length;
  };

  /** Tries the held routes after `delay`, and again after each next `HELD_RETRY_MS` step while some stay held. */
  const retryHeld = (call: HostCall, step: number, delay = HELD_RETRY_MS[step]!): void => {
    const key = keyOf(call);
    if (retries.has(key)) return;
    const timer = setTimeout(() => {
      retries.delete(key);
      void sendHeld(call)
        .then(left => { if (left) retryHeld(call, Math.min(step + 1, HELD_RETRY_MS.length - 1)); })
        .catch(error => call.log(`held skill routes: ${message(error)}`));
    }, delay);
    timer.unref?.();
    retries.set(key, { timer, step });
  };

  /** Prime registers refine.* only for a depth 0 session; a job of an agent's thread gets it too, since its store is the agent's memory. */
  const refines = (call: HostCall): boolean => call.conversation === ROOT_CONVERSATION_ID || call.agent !== undefined;

  return {
    name: "refine",
    types: ["refine.run", "refine.status"],
    async request(call, type, payload) {
      if (!refines(call)) throw new Error(`${type} runs only in a thread's root conversation, as Prime registers refine.* only at depth 0`);
      if (type === "refine.status") {
        const pending = (await read(call))?.pending;
        const now = running.get(keyOf(call));
        return { pending: Boolean(pending && pending.id !== now?.serves), in_flight: now !== undefined };
      }
      const instructions = payload.instructions;
      if (instructions !== undefined && typeof instructions !== "string") throw new Error("refine.run instructions must be a string when provided");
      const global = payload.global;
      if (global !== undefined && typeof global !== "boolean") throw new Error("refine.run global must be a boolean when provided");
      if (!(await call.running())) return { scheduled: false, reason: NO_ACTIVE_TURN };
      const serving = running.get(keyOf(call))?.serves;
      await write(call, doc => {
        const previous = doc.pending && doc.pending.id !== serving ? doc.pending : undefined;
        const merged = { instructions: instructions ?? previous?.instructions, global: global ?? previous?.global };
        doc.pending = { id: randomBytes(4).toString("hex"), at: Date.now(), ...(merged.instructions !== undefined ? { instructions: merged.instructions } : {}), ...(merged.global !== undefined ? { global: merged.global } : {}) };
      });
      return { scheduled: true, note: call.conversation === ROOT_CONVERSATION_ID ? SCHEDULED_NOTE : JOB_SCHEDULED_NOTE };
    },
    async settled(call) {
      if (!refines(call)) return;
      if ((await read(call))?.held?.length) {
        clearTimeout(retries.get(keyOf(call))?.timer);
        retries.delete(keyOf(call));
        retryHeld(call, 0, 0);
      }
      await serve(call);
    },
    async closeThread(threadId) {
      for (const [key, now] of running) if (key.startsWith(`${threadId}:`)) now.abort.abort();
      for (const [key, retry] of retries) if (key.startsWith(`${threadId}:`)) { clearTimeout(retry.timer); retries.delete(key); }
    },
    async shutdown() {
      for (const now of running.values()) now.abort.abort();
      for (const retry of retries.values()) clearTimeout(retry.timer);
      retries.clear();
    },
  };
}

async function contextMessages(call: HostCall): Promise<Message[]> {
  const conv = await call.harness.conversation(call.conversation as ConversationId, context);
  return conv ? (await conv.context(context)).messages.filter(m => m.role !== "system") as Message[] : [];
}

/** Whether the run's last answer was aborted. */
function lastAborted(messages: readonly Message[]): boolean {
  const last = messages.findLast(m => m.role === "assistant") as AssistantMessage | undefined;
  return last?.stopReason === "aborted";
}
