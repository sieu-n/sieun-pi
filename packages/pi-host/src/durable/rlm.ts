/**
 * Prime's `ipython` tool and its RLM runtime in a durable thread: pi-rlm's tool definition, loaded through the adapter in
 * `pi-extensions.ts` so its text is the extension's own, run on pi-rlm's kernel (`Kernel`, the relay under a systemd scope, the bootstrap
 * cell, the Python skills) with the kernel's host requests answered from the thread file. The kernel's `RLM_HARNESS_STATE_DIR` is the
 * conversation's local harness store, which is the agent's for a thread that belongs to one (`agent-profile.ts`).
 *
 * One kernel per conversation, started at its first `ipython` call and kept across turns while pi-host runs. A kernel is snapshotted
 * (`kernel-state.dill`, pi-rlm's format) after each settled run and freed once its conversation has had no cell for `idleMs`, no run
 * that can send one (`runHoldsKernel`) and no live `bash()` handle (owner rule c92); the next call starts a fresh kernel and revives what the snapshot holds with
 * Prime's `[python-state-restored]` line alone. pi-host's stop frees every kernel the same way. Only a kernel that ended any other way
 * (it died, or was stopped mid-cell) brings pi-rlm's `<ipython_kernel_reset>` note. A kill of pi-host leaves the relay
 * running with no client: the next process kills it before it starts that conversation's kernel, and the relay ends itself after
 * `idleMs` with no client (`PI_RLM_RELAY_TTL_S`). The cell a restart cut off is not replay-safe, so it gets pi-durable's `interrupted`.
 *
 * The family is the thread file: `rlm.spawn` commits a background `rlm.deliver` task in the parent conversation and a child
 * conversation that task owns, and returns at admission with Prime's `rlm_child_id`, `name`, `session_dir` and `model`. The task hands
 * the child its `[task from parent]` input and waits for the run to settle; when the child did not reply itself with
 * `agent_message.send(receiver_role="parent")`, it hands the parent pi-rlm's `[child-exited: no-reply child:<name>]` (or
 * `[child-failed ...]`) as an agent message input, as pi-rlm's ChildManager does. A child whose `bash()` handle outlives its run stays
 * running until the handle and the run its `[bash-done]` input starts are over (`workDone`), as Prime's `waitForRlmQuiescence` holds it.
 * A parent's later message to a child runs the same task.
 * Request ids keep a restart from delivering anything twice. `rlm.list_subagents`, `rlm.collect`, `rlm.delete_subagent`,
 * `rlm.progress_note`, `rlm.find_models`, `rlm.create_session`, `agent_message.send` and `agent_observe.*` read and write that family,
 * with Prime's reach rule (pi-rlm `bus/family.ts`): the parent, siblings and direct children, and every thread's root a sibling of the others.
 * `agent_observe` reads another pi-host thread's root through `RlmThread.observeRoot` (its run, messages, live rlm children and turn-queue
 * place) without submitting anything to it; a listing reads only the files already open.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  configure, defineExtension, LiveDoc, ROOT_CONVERSATION_ID, type ConversationId, type ConversationRecord, type Extension, type Harness, type LiveState, type ModelRef,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { header, endpoint, receipt, parseMode, newMessageId } from "../../../pi-rlm/src/core/bus/message.ts";
import { family, relationship, type Member, type Relationship } from "../../../pi-rlm/src/core/bus/family.ts";
import { preview as previewOf, LATEST_CHARS, FIRST_CHARS } from "../../../pi-rlm/src/core/bus/observe.ts";
import { bootstrapCode, parseSkillImportErrors } from "../../../pi-rlm/src/core/bootstrap.ts";
import { coalesceStream, Kernel, KernelBusyError, relayPaths, type CellResult, type HostRequest, type RestoreResult } from "../../../pi-rlm/src/core/kernel.ts";
import { AGENT_MESSAGE_SKILL, busSkills, kernelPython, pythonSkillOf, rlmSkills, RUNTIME_SRC, type PythonSkill } from "../../../pi-rlm/src/core/python.ts";
import { NOTE_INTERVAL_MS } from "../../../pi-rlm/src/pi/children.ts";
import piRlm, { baseEnv, BUSY_NO_UI, cellImages, formatCell, KERNEL_RESET, noticeMessage, restoreLine, SNAPSHOT_LIMITS, STILL_RUNNING, type Notice } from "../../../pi-rlm/src/pi/index.ts";
import type { Leftovers, LeftoverSource } from "../../../../legacy/prime/user-history/src/job-leftovers.ts";
import { withKernelGuard } from "../../../sieun-rules/src/kernel-guard.ts";
import { enabled } from "../../../sieun-rules/src/log.ts";
import { agentName, type AgentRef, conversationHarnessDir, dropAgentRole, globalHarnessOf, harnessSessionOf, threadAgent } from "./agent-profile.ts";
import { getGlobalHarnessStateDir } from "./vendor/prime-harness.ts";
import { AgentMessageUnconfirmed, CHAT_URL_ENV, ChatApp, DEFAULT_CHAT_URL } from "./chat-app.ts";
import { agentIdOf, artifactDirOf, childEnded, childWakes, childWork, closingThreads, DeliverTask, jobChain, RlmChildDoc, sessionOf, textOfMessage, type RlmChild } from "./children.ts";
import { childTitle } from "./job-title.ts";
import type { PoolWait } from "./pool-wait.ts";
import { durableTool, loadPiExtension, type PiTool, type PiToolResult } from "./pi-extensions.ts";
import { stopJobContainers, stopJobUnits, stopThreadContainers, stopThreadUnits, type JobEnd } from "./thread-units.ts";
import { attachedPaths, noteOpened } from "./shots-opened.ts";
import { copiesDir, onThisBox, turnInputs, withImageLines, withPostWords } from "./post-images.ts";
import { piThreadHeader } from "./prime-roots.ts";
import { bundledSkillsDir, primeResources } from "./prime-prompt.ts";
import { CHILD_DROPS } from "./subagent.ts";
import type { HostCall, HostModule } from "./host-modules.ts";
import type { UsageRow } from "./index-db.ts";
import { goalModule } from "./goal.ts";
import { heartbeatModule } from "./heartbeat.ts";
import { mcpModule, primeMcp } from "./mcp.ts";
import { jobDefaults } from "./models.ts";
import { refineModule } from "./refine.ts";
import { stablePath } from "./release-path.ts";
import { ownerTag } from "./owner-tag.ts";
import { fencedRelaySocket } from "./fence.ts";
import { ownedInOwnScratch, removeOwnScratch } from "./fence-owned.ts";
import { fenceCommand, testFence } from "./test-fence.ts";
import { kernelEnvOf } from "./kernel-env.ts";
import { track } from "../loop-stall.ts";
import { hostApi } from "../api.ts";
import type { Scheduler } from "../scheduler.ts";

const context: Context = BACKGROUND_CONTEXT;
export const RLM_EXTENSION = "rlm";
export const IPYTHON_TOOL = "ipython";
/** The display record `rlm.bash` emits when a `bash()` handle starts, ends or turns out to be a detached service. */
const BASH_ACTIVITY = "application/vnd.prime-agent.bash-activity+json";
const MARKER = "kernel-started";
/**
 * Whether a conversation's run keeps its idle kernel. A run whose generation sleeps out a retry backoff or polls a deferred response, as
 * pi-pool's account and working slot waits do (pi-pool `pool-provider.ts`), sends no request and runs no tool, so no cell can come until it
 * gets an answer, and its kernel is freed like an idle one. From 07:56Z to 09:10Z on 11-26 pi-pool had no account slot on us-metal02, and
 * every pi-host run on the box slept in that wait with its kernel, while d7's quiet_agent_gb read 4.2 to 8.7 GB with no session working.
 */
export function runHoldsKernel(live: LiveState | undefined): boolean {
  if (!live?.run) return false;
  if (live.tools?.some(tool => tool.status === "pending" || tool.status === "running")) return true;
  return !live.generation?.retry && !live.generation?.deferred;
}

/** The marker's text for a kernel stopped mid-cell, which the next pi-host reports with the reset note. */
const LOST = "lost";
/**
 * The file a close writes in a conversation's session folder when it ends a kernel that runs `bash()` handles: the time, the close's reason
 * and each handle's pid. No `[bash-done]` notice comes for such a handle, so the conversation's delivery would report a held job done and
 * stop its units; the next delivery hold sends the job this as a notice instead (`cutNotice`).
 */
const CUT = "bash-cut.json";
interface Cut { at: number; reason: string; pids: number[] }
const cutMessage = (cut: Cut): string =>
  `[bash-cut] pi-host closed this thread (${cut.reason}) at ${new Date(cut.at).toISOString()} and ended this conversation's Python kernel with ` +
  `the ${cut.pids.length} bash() handle(s) it ran${cut.pids.length ? ` (pid ${cut.pids.join(", ")})` : ""}. No [bash-done] notice comes for them. A ` +
  "command that ran inside a handle ended with the kernel. A unit it started with systemd-run still runs and stays this job's. Check what " +
  "each handle waited for and go on.";

// ---------------------------------------------------------------------------------------------------------------------------
// One thread, as the RLM runtime reaches it.

export interface RlmSubmit {
  conversation: number;
  text: string;
  requestId: string;
  whenBusy: "steer" | "followUp";
  entry: { kind: "agent.message"; data: { from: string; via: string } };
}

export interface RlmThread {
  id: string;
  file: string;
  name: () => string;
  cwd: string;
  harness: () => Harness | undefined;
  /** The thread's model registry, for host requests that come outside an ipython cell. */
  models?: Models;
  /** Admits an input to a conversation of this thread; default the conversation's own submit. pi-host passes `DurableThreads.submit`. */
  submit?: (input: RlmSubmit) => Promise<unknown>;
  /**
   * The roots Prime's reach rule makes siblings of this thread's root: the other threads' and the Prime root sessions (`prime-roots.ts`), with
   * why some are missing when a listing failed.
   */
  roots?: () => Promise<{ rows: RootRow[]; missing?: string }>;
  /** Admits an input to another root: a thread's root conversation, or a Prime root through the chat service's outbox. */
  submitRoot?: (root: RootRow, input: Omit<RlmSubmit, "conversation">) => Promise<unknown>;
  /**
   * Reads another pi-host thread's root for `agent_observe`, with nothing submitted to it. With `open` false, a closed thread file stays
   * closed and gives undefined, so a listing never opens every file.
   */
  observeRoot?: (id: string, open: boolean) => Promise<PiRootView | undefined>;
  /** `rlm.create_session`: a new thread with this first input. */
  createSession?: (input: { prompt: string; name?: string; model?: ModelRef; thinking?: string; cwd: string }) => Promise<{ id: string; name: string; file: string; model: string }>;
  /** Gives back the pi-pool working slot of `session`, a session that no settle releases; pi-host passes its turn queue's release. */
  releaseSlot?: (session: string) => Promise<void>;
  /** Records a model call that leaves no entry in the usage ledger; pi-host passes its index's `addUsage`. */
  recordUsage?: (row: UsageRow) => void;
  /** What a conversation's turn waits for in pi-pool now; pi-host passes the open file's `LiveTasks.waitOf` (`pool-wait.ts`). */
  poolWait?: (conversation: number) => Promise<PoolWait | undefined>;
  /**
   * Whether the thread is archived now; pi-host passes its index's flag. A kernel start that fails once its thread is archived is the
   * archive's doing and no failed start (`ensure`).
   */
  archived?: () => boolean;
  log?: (line: string) => void;
}

/**
 * What `agent_observe` reads of another pi-host thread's root: its run, its harness (whose root context gives the row's message fields),
 * its live rlm children and its turn-queue place.
 */
export interface PiRootView {
  status: string;
  running: boolean;
  cwd: string;
  harness: Harness;
  children: { id: string; name: string; status: string; progressNote: string | null }[];
  /** The root's place in pi-pool's turn queue; absent without the queue or before the root's first request. */
  turnQueue?: unknown;
}

/** What a row shows of a conversation's model context: the message count, the first user message's text and the newest message's preview. */
interface ContextSummary { count: number; firstUser: string; latest?: ReturnType<typeof previewOf> }

function summaryOf(messages: readonly Message[]): ContextSummary {
  const last = messages.length - 1;
  return {
    count: messages.length, firstUser: textOfMessage(messages.find(msg => msg.role === "user")),
    ...(last >= 0 ? { latest: previewOf(messages[last] as never, last, LATEST_CHARS) } : {}),
  };
}

/** A row's message fields: the count, the first input (or a child's task) and a preview of the newest message. */
function messageFields(summary: ContextSummary, task?: string): Record<string, unknown> {
  const flat = (task ?? summary.firstUser).replace(/^\[task from parent\]\s*/, "").trim();
  return {
    messageCount: summary.count,
    ...(flat ? { firstMessage: flat.length > FIRST_CHARS ? `${flat.slice(0, FIRST_CHARS - 3).trimEnd()}...` : flat } : {}),
    ...(summary.latest ? { latestMessage: summary.latest } : {}),
  };
}

/**
 * A function to await between the rows of a long listing: it gives the event loop a turn once `sliceMs` of work ran since the last one, so
 * pi-host's other commands, host requests and tool calls run between rows. On 11-23 one list_agents built 2,558 rows in a single 5.1 s loop
 * turn (~/work/pi-host-stalls/b-list-agents/report.md); the stall goal is no loop turn over 50 ms, so a slice stays well under it.
 */
export function loopSlices(sliceMs = 10): () => Promise<void> {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < sliceMs) return;
    await new Promise<void>(resolve => setImmediate(resolve));
    since = performance.now();
  };
}

/** Another pi-host thread's root. */
export interface PiRootRow { kind: "pi"; id: string; name: string; cwd?: string; status?: string }
/**
 * A Prime root session on some box; `activeId` is its active session id, which a send may name as well. An `unlisted` root is a saved one
 * that is no chat: no roster lists it, and only its full id reaches it.
 */
export interface PrimeRootRow { kind: "prime"; id: string; activeId?: string; name: string; box: string; status: string; unlisted?: true }

const unlisted = (known: Known): boolean => known.root?.kind === "prime" && known.root.unlisted === true;
export type RootRow = PiRootRow | PrimeRootRow;

/** A member of the thread's family: a conversation of this thread, or another root, whose row says where a send to it goes. */
interface Known { member: Member; conversation?: number; thread: string; root?: RootRow }

/** A member as an error names it, with its full id and where it runs. */
function described(known: Known): string {
  const where = known.root?.kind === "prime" ? `, a Prime session on ${known.root.box}` : known.root?.kind === "pi" ? ", a pi-host thread" : "";
  return `${known.member.name} (${known.member.id}${where})`;
}

/**
 * What a walk's test agent (`AgentRef.test`) reads when its agent message names a root that is no test agent's thread; nothing is sent, and
 * the error stays in its transcript. `threads.ts` refuses the send (`sendRoot`, `submitRoot`). In the 14 days to 11-30, 5 of the 1,427
 * sends from test agents' threads on us-metal02 went to a real agent's thread, each from a test DM comm thread that handed its owner ask to
 * "agent factory · DM", which answered (~/work/p477-common-designer/reach/count-14d.txt).
 */
export const testReach = (target: string): string => `Not sent: ${target} is not a thread this agent can reach.`;

/**
 * The row a test agent's broadcast gets for the roots it left out. Neither text says the caller is a test agent: on 12-02 the wiki's 403 that
 * did told a blind run's job what it was, and its report said so (apps/chat server/test-reach.ts, which words its refusals the same way).
 */
export const TEST_BROADCAST = "Not sent to other threads: a broadcast from this agent stays in its own thread. Name a thread of this agent to reach it.";

interface Start { kernel: Kernel; restarted: boolean; restore?: RestoreResult; skillErrors?: Record<string, string> }

/** One conversation's kernel and what rides on it. */
class Slot {
  kernel: Kernel | undefined;
  starting: Promise<Start> | undefined;
  /** Ends a start that still waits for its relay's socket, which an archive does (`endKernels`). */
  startAbort: AbortController | undefined;
  /** A free in flight. A start waits for it, because the old relay listens on the socket the new kernel would attach to until it ends. */
  freeing: Promise<void> | undefined;
  /** The ipython call running now, for host requests that need its model catalog, and the children its cell spawned. */
  call: { api: ToolExecutionApi; spawned: number[] } | undefined;
  notices = new Map<number, Notice>();
  /** The `bash()` handles the kernel reports as running, by the id of their activity record (`rlm.bash` emits one per handle), with their pids. */
  jobs = new Map<string, number | undefined>();
  /** The `[bash-done]` notices on their way: being submitted, or in a run that has not settled. */
  sending = 0;
  /** Who waits for this conversation's background work to end (`DurableRlm.workDone`). */
  waiters: (() => void)[] = [];
  idleTimer: NodeJS.Timeout | undefined;
  lastUsed = Date.now();
  /** Set once this process killed whatever kernel a previous process left for this conversation. */
  cleared = false;
  /** The folder the kernel works in, so a thread whose cwd changed moves its kernel there before the next cell. */
  cwd: string | undefined;
  readonly session: string;
  readonly artifactDir: string;

  constructor(readonly thread: RlmThread, readonly conversation: number) {
    this.session = sessionOf(thread.id, conversation);
    this.artifactDir = artifactDirOf(thread.file, thread.id, conversation);
  }

  get snapshotPath(): string {
    return join(this.artifactDir, "kernel-state.dill");
  }
}

export interface DurableRlmOptions {
  agentDir: string;
  /** How long a kernel with no cell, no run and no live `bash()` handle is kept; pi-host passes its idle close time for thread files. */
  idleMs?: number;
  /** RLM_MAX_DEPTH; default the env's, else 2, as pi-rlm. */
  maxDepth?: number;
  /** Prime's bundled skills folder, for the Python skills the prompt lists; default `bundledSkillsDir()`. */
  bundledSkillsDir?: string;
  /** The folder whose `rlm/kernel-venv` holds the durable kernels' Python; default `<agentDir>/pi-host/durable`. `PI_RLM_PYTHON` wins. */
  venvRoot?: string;
  /** apps/chat's URL, which the board skill reads and writes this thread's board through; default `PI_HOST_CHAT_URL`, else :5184. */
  chatUrl?: string;
  /** How long a cross-box agent message keeps trying with no answer or a down link (chat-app.ts `AGENT_MESSAGE_WAIT_MS`); a test shortens it. */
  agentMessageWaitMs?: number;
  /** What a job's end stops and deletes through (`endJob`); default Prime's `leftoverSource`. */
  leftovers?: LeftoverSource;
  /** The scheduler whose heartbeats a removed job loses (`forget`); default pi-host's own (`hostApi().scheduler`). */
  scheduler?: () => Pick<Scheduler, "cancelSession"> | undefined;
  /** The modules that answer the `goal`, `refine`, `rlm_heartbeat` and `mcp` host requests; default all four (`host-modules.ts`). */
  modules?: HostModule[];
  log?: (line: string) => void;
}

/** pi-rlm's `ipython` as its extension registers it. */
export async function loadIpythonTool(): Promise<PiTool> {
  const loaded = await loadPiExtension(piRlm as (pi: never) => unknown);
  const tool = loaded.tools.get(IPYTHON_TOOL);
  if (!tool) throw new Error("pi-rlm registered no ipython tool");
  return tool;
}

/**
 * Whether each cell starts with sieun-rules' kernel prelude, as kernel-guard.ts's tool_call handler starts a Prime cell (p1330, p1331): the run-time
 * send guard (c37), the cwd report, the ~/scratch owner record, the transcript guard and the write journal, in the kernel and every Python it
 * starts. The prelude goes to the kernel only, so the thread keeps the cell as the model wrote it. `GLOBAL_RULES_GUARD=off` turns it off.
 */
const guardOn = (): boolean => enabled("GLOBAL_RULES_GUARD");
/** Whether a fetch failed because nothing listens at the address, as on a box with no chat; a timeout or a dropped socket is not that. */
const refused = (error: unknown): boolean => {
  const cause = (error as { cause?: { code?: unknown; errors?: readonly { code?: unknown }[] } } | undefined)?.cause;
  return cause?.code === "ECONNREFUSED" || (cause?.errors?.length ? cause.errors.every(each => each.code === "ECONNREFUSED") : false);
};

/** Kills a relay a previous pi-host left for this socket and waits until it is gone. */
async function killLeftover(socket: string): Promise<boolean> {
  if (!existsSync(socket)) return false;
  const killed = await new Promise<boolean>(resolve => {
    const conn = createConnection(socket);
    const done = (value: boolean) => { clearTimeout(timer); conn.destroy(); resolve(value); };
    const timer = setTimeout(() => done(true), 5_000);
    conn.once("connect", () => conn.write('{"type":"relay_kill"}\n'));
    conn.once("close", () => done(true));
    conn.once("error", () => done(false));
    conn.on("data", () => {});
  });
  rmSync(socket, { force: true });
  return killed;
}

export class DurableRlm {
  private readonly slots = new Map<string, Slot>();
  private readonly idleMs: number;
  private readonly maxDepth: number;
  private readonly modules: HostModule[];
  /** Each thread whose extension was built, so a settle reaches the host modules of a conversation that has no kernel slot yet. */
  private readonly threads = new Map<string, RlmThread>();
  /** Whether the chat has answered a wake read since this pi-host started (`wakePending`). */
  private chatAnswered = false;
  /**
   * Each listed conversation's context summary by `<thread>:<conversation>`, with the id of the conversation's newest entry when it was read.
   * Entries up to that id never change, so the same newest entry means the same context; a new entry reads the context again.
   */
  private readonly summaries = new Map<string, { tail: number; summary: ContextSummary }>();

  private constructor(readonly tool: PiTool, private readonly options: DurableRlmOptions) {
    const moduleOptions = { agentDir: options.agentDir, log: (line: string) => this.log(line), ...(options.chatUrl ? { chatUrl: options.chatUrl } : {}) };
    this.modules = options.modules ?? [goalModule(moduleOptions), refineModule(moduleOptions), heartbeatModule(moduleOptions), mcpModule(moduleOptions)];
    this.idleMs = options.idleMs ?? 10 * 60_000;
    const env = Number(process.env.RLM_MAX_DEPTH ?? "2");
    this.maxDepth = options.maxDepth ?? (Number.isInteger(env) && env >= 0 ? env : 2);
  }

  static async load(options: DurableRlmOptions): Promise<DurableRlm> {
    // Prime's job-leftovers module, which `endJob` imports, loads here, before pi-host listens: its first import held the loop 250 to 270 ms
    // in one turn on us-metal02 on 11-23, inside the first rlm.delete_subagent or archive after a restart (h-restart-resume/report.md).
    await import("../../../../legacy/prime/user-history/src/job-leftovers.ts");
    // Prime's MCP modules too: the first mcp.config after a start held the loop 533 and 574 ms loading them on 11-23. A box without Prime
    // fails here as its first mcp request would, so the failure stays with that request.
    await primeMcp().catch(() => undefined);
    return new DurableRlm(await loadIpythonTool(), options);
  }

  private log(line: string): void {
    this.options.log?.(`rlm: ${line}`);
  }

  /** The pi-durable extension a thread's conversations select: `ipython` with pi-rlm's definition, and the delivery task. */
  extension(thread: RlmThread): Extension {
    this.threads.set(thread.id, thread);
    childWork.set(thread.id, (conversation, signal) => this.workDone(thread.id, conversation, signal));
    childWakes.set(thread.id, (conversation, signal) => this.wakePending(thread.id, conversation, signal));
    childEnded.set(thread.id, conversation => this.stopUnits(thread.id, conversation, "finished"));
    closingThreads.delete(thread.id);
    return defineExtension({
      name: RLM_EXTENSION,
      tools: [durableTool(this.tool, {
        session: api => ({ id: sessionOf(thread.id, api.conversationId), name: thread.name(), file: thread.file, cwd: thread.cwd }),
        execute: (params, api, ctx) => this.execute(thread, params as { code?: unknown }, api, ctx),
        details: result => result.details as JsonValue | undefined,
      })],
    });
  }

  private slot(thread: RlmThread, conversation: number): Slot {
    const key = `${thread.id}:${conversation}`;
    let slot = this.slots.get(key);
    if (!slot) {
      slot = new Slot(thread, conversation);
      this.slots.set(key, slot);
    }
    return slot;
  }

  /** Kernels running now, by `<thread>:<conversation>`, for tests and the host's log. */
  live(): string[] {
    return [...this.slots.entries()].filter(([, slot]) => slot.kernel?.alive).map(([key]) => key);
  }

  kernelPid(thread: string, conversation: number): number | undefined {
    const kernel = this.slots.get(`${thread}:${conversation}`)?.kernel;
    return kernel?.alive ? (kernel as unknown as { link?: { pid?: number } }).link?.pid : undefined;
  }

  // ---- The kernel.

  /**
   * The Python skills the prompt lists, with pi-rlm's own agent-message in place of Prime's, because its `send` takes `mode`. Prime's
   * bundled goal, compact, edit and agent-observe, whose host requests are answered here, load also when the prompt's list lacks them.
   * Read at each kernel start, because a Prime update moves its bundled skills to a new release folder and deletes the old one.
   */
  private async pythonSkills(cwd: string): Promise<PythonSkill[]> {
    const bundled = this.options.bundledSkillsDir ?? bundledSkillsDir();
    const agentMessage = pythonSkillOf(basename(AGENT_MESSAGE_SKILL), AGENT_MESSAGE_SKILL);
    const out = new Map<string, PythonSkill>();
    try {
      const resources = await primeResources(this.options.agentDir, cwd, bundled);
      for (const skill of resources.skills) {
        const py = pythonSkillOf(skill.name, dirname(skill.filePath));
        if (py && !out.has(py.importName)) out.set(py.importName, py.importName === agentMessage?.importName ? agentMessage : py);
      }
    } catch (error) {
      this.log(`skills not read: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const dir of [...rlmSkills(bundled), ...busSkills(bundled)]) {
      const skill = pythonSkillOf(basename(dir), dir);
      if (skill && !out.has(skill.importName)) out.set(skill.importName, skill);
    }
    return [...out.values()];
  }

  private async ensure(slot: Slot, depth: number, progress: (text: string) => void): Promise<Start> {
    while (slot.freeing) await slot.freeing;
    if (slot.kernel?.alive && !slot.starting) return { kernel: slot.kernel, restarted: false };
    const began = Date.now();
    // host.log's "kernel start failed" and "kernel start slow" lines are what apps/chat scripts/duties/kernel-starts.ts counts. A start that
    // fails after its thread's archive gets a line of its own: the chat server removes an archived test agent's folder at once, while the
    // archive still aborts the thread's runs, so its fence's bwrap finds no folder to bind. Four of the 12 failed starts the 06:32 KST
    // 12-06 Area review counted were these (908428c5 twice, 6dd1ac53, 5af217c0), each logged under 0.1 s before "archived: aborted its runs".
    slot.starting ??= this.start(slot, depth, progress).catch(error => {
      const why = `after ${Math.round((Date.now() - began) / 1000)} s: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`;
      if (slot.thread.archived?.()) this.log(`${slot.session}: kernel start ended by the thread's archive ${why}`);
      else if (!slot.startAbort?.signal.aborted) this.log(`${slot.session}: kernel start failed ${why}`);
      throw error;
    }).finally(() => (slot.starting = undefined));
    return slot.starting;
  }

  private async start(slot: Slot, depth: number, progress: (text: string) => void): Promise<Start> {
    mkdirSync(slot.artifactDir, { recursive: true });
    progress("Starting Python kernel...");
    const skills = await this.pythonSkills(slot.thread.cwd);
    const { python, binDir } = await kernelPython(this.options.venvRoot ?? join(this.options.agentDir, "pi-host", "durable"), skills, progress);
    const agent = await threadAgent(slot.thread.harness(), context);
    // A test agent's relay listens in its agent's own folder of sockets, since its fence hides the folder of every other kernel's.
    const paths = { ...relayPaths(slot.artifactDir, slot.session), ...(agent?.test ? { socket: fencedRelaySocket(agent.agent, slot.session) } : {}) };
    let leftover = false;
    if (!slot.cleared) {
      slot.cleared = true;
      leftover = await killLeftover(paths.socket);
      if (leftover) this.log(`${slot.session}: killed the kernel a previous pi-host left`);
    }
    const sep = process.platform === "win32" ? ";" : ":";
    const env = baseEnv();
    // A test agent's kernel, and every bash() child of it, runs inside its fence (`test-fence.ts`).
    const fence = await testFence(agent, {
      thread: slot.thread.id, conversation: slot.conversation, cwd: slot.thread.cwd, sessionDir: slot.artifactDir, binds: [dirname(paths.socket)], python,
      chatUrl: this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL,
    });
    Object.assign(env, {
      PYTHONPATH: [...[RUNTIME_SRC, ...skills.map(s => s.src)].map(stablePath), env.PYTHONPATH].filter(Boolean).join(sep),
      PYTHONUNBUFFERED: "1",
      ...ownerTag(slot.thread.id, [binDir, env.PATH].filter(Boolean).join(sep), sep, undefined, await jobChain(this.harnessOf(slot.thread), slot.conversation)),
      RLM_SESSION_DIR: slot.artifactDir,
      RLM_HARNESS_STATE_DIR: conversationHarnessDir(slot.thread, slot.conversation, agent),
      // A test agent's copy of the global store, made again, and on macOS its name (kernel-env.ts).
      ...kernelEnvOf(agent, this.options.agentDir),
      RLM_DEPTH: String(depth),
      RLM_MAX_DEPTH: String(this.maxDepth),
      PI_CODING_AGENT_DIR: this.options.agentDir,
      PRIME_AGENT_CODING_AGENT_DIR: this.options.agentDir,
      PRIME_AGENT_KERNEL_OWNER_PID: String(process.pid),
      // A relay whose pi-host died ends itself after the idle time, so a kill frees its kernel within that time.
      PI_RLM_RELAY_TTL_S: String(Math.max(60, Math.round(this.idleMs / 1000))),
      PI_HOST_THREAD: slot.thread.id,
      PI_HOST_CONVERSATION: String(slot.conversation),
      PI_HOST_SESSION_ID: harnessSessionOf(slot.thread.id, slot.conversation),
      PI_HOST_CHAT_URL: this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL,
    });
    const cwd = slot.thread.cwd;
    let kernel: Kernel | undefined;
    slot.jobs.clear();
    const abort = new AbortController();
    slot.startAbort = abort;
    const onSlowStart = (line: string): void => {
      progress(`Starting Python kernel: ${line}`);
      this.log(`${slot.session}: kernel start slow: ${line}`);
    };
    kernel = await Kernel.relay({
      python, cwd, env, ...(fence ? { wrap: fenceCommand(fence) } : {}), stderrLogPath: join(slot.artifactDir, "kernel-stderr.log"),
      onHostRequest: request => track(request.type, harnessSessionOf(slot.thread.id, slot.conversation), () => this.hostRequest(slot, request)),
      onDisplay: data => this.onBashActivity(slot, data[BASH_ACTIVITY]),
      interruptGraceMs: Number(process.env.PI_RLM_INTERRUPT_GRACE_MS ?? 3000),
      onExit: () => { if (slot.kernel === kernel) slot.kernel = undefined; this.wake(slot); },
    }, { ...paths, wakeSession: "", onSlowStart, signal: abort.signal }, true);
    if (!kernel) throw new Error(`the kernel relay for ${slot.session} did not start`);
    await kernel.ready;
    const marker = join(slot.artifactDir, MARKER);
    // The marker holds the pid of the pi-host that started the kernel. Another pi-host's marker means a lost kernel only when that
    // pi-host stopped it mid-cell or left its relay running; a release before 2296ca28 left one after every idle free.
    const owner = existsSync(marker) ? readFileSync(marker, "utf8").trim() : undefined;
    const restarted = owner !== undefined && (owner === String(process.pid) || owner === LOST || leftover);
    writeFileSync(marker, `${process.pid}\n`);
    let restore: RestoreResult | undefined;
    if (existsSync(slot.snapshotPath)) {
      progress("Restoring Python state...");
      restore = await kernel.restore(slot.snapshotPath);
    }
    progress("Preparing Python runtime...");
    const boot = await kernel.execute(bootstrapCode(skills.map(s => s.importName)));
    if (boot.status !== "ok") {
      await kernel.shutdown();
      throw new Error(`Failed to initialize the rlm runtime in the Python kernel:\n${boot.stderr}\n${boot.error?.traceback.join("\n") ?? ""}`);
    }
    slot.kernel = kernel;
    slot.cwd = cwd;
    const skillErrors = parseSkillImportErrors(boot.stdout);
    return { kernel, restarted, ...(restore ? { restore } : {}), ...(skillErrors ? { skillErrors } : {}) };
  }

  /** The ipython call: pi-rlm's cell run and result text, with the thread's family behind the kernel's host requests. */
  private async execute(thread: RlmThread, params: { code?: unknown }, api: ToolExecutionApi, ctx: Context): Promise<PiToolResult> {
    const slot = this.slot(thread, api.conversationId);
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    const call = { api, spawned: [] as number[] };
    slot.call = call;
    const progress = (text: string) => api.output(`${text}\n`);
    try {
      const depth = await this.depthOf(thread, api.conversationId);
      const start = await this.ensure(slot, depth, progress);
      if (slot.cwd !== thread.cwd) {
        const moved = await start.kernel.execute(`__import__("os").chdir(${JSON.stringify(thread.cwd)})`);
        if (moved.status === "ok") slot.cwd = thread.cwd;
        else this.log(`${slot.session}: the kernel did not move to ${thread.cwd}: ${moved.error?.evalue ?? moved.stderr}`);
      }
      let r: CellResult;
      // Each stdout chunk goes to the call's output once, joined with the chunks of the same loop turn. On 11-23 the output so far went
      // through startsWith and slice at every chunk, and one cell's prints held pi-host's loop 736 s (22:08-22:22Z).
      // A cell still running when the call returns prints on, and the call's output takes nothing after it settled.
      let live = true;
      const stream = coalesceStream(chunk => {
        if (live) api.output(chunk);
      });
      try {
        const code = String(params.code ?? "");
        r = await start.kernel.execute(guardOn() ? withKernelGuard(code) ?? code : code, {
          ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
          onStream: stream.push,
        });
      } catch (error) {
        if (error instanceof KernelBusyError && !ctx.abortSignal?.aborted) throw new Error(BUSY_NO_UI);
        throw error;
      } finally {
        stream.flush();
        live = false;
      }
      let text = formatCell(r);
      const notes: string[] = [];
      if (start.restarted) notes.push(KERNEL_RESET);
      if (r.stillRunning) text = `${text ? `${text}\n\n` : ""}${STILL_RUNNING}`;
      if (start.restore) notes.push(restoreLine(start.restore));
      if (start.skillErrors) notes.push(`[python-skills-unavailable]\n${Object.entries(start.skillErrors).map(([k, v]) => `- ${k}: ${v}`).join("\n")}`);
      if (notes.length) text = `${notes.join("\n\n")}${text ? `\n\n${text}` : ""}`;
      const images = cellImages(r.displays);
      // An image the root conversation loaded with attach_image goes into its agent's open log (`shots-opened.ts`, c118).
      const shots = api.conversationId === ROOT_CONVERSATION_ID ? attachedPaths(r.displays, thread.cwd) : [];
      const agent = shots.length ? await threadAgent(thread.harness(), ctx).catch(() => undefined) : undefined;
      if (agent) noteOpened(agent.dir, { thread: thread.id, role: agent.role, paths: shots });
      return {
        content: [{ type: "text", text }, ...images],
        ...(call.spawned.length ? { details: { conversationId: call.spawned[0]!, conversations: call.spawned } } : {}),
        ...(r.status !== "ok" ? { isError: true } : {}),
      };
    } finally {
      if (slot.call === call) slot.call = undefined;
      slot.lastUsed = Date.now();
      this.armIdle(slot);
    }
  }

  /** Frees a kernel that stayed unused for `idleMs`: no cell, no run that can send one (`runHoldsKernel`) and no live `bash()` handle. */
  private armIdle(slot: Slot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = setTimeout(() => void this.idleCheck(slot), this.idleMs);
    slot.idleTimer.unref();
  }

  private async idleCheck(slot: Slot): Promise<void> {
    slot.idleTimer = undefined;
    const kernel = slot.kernel;
    if (!kernel?.alive || slot.call || slot.starting) return;
    const busy = await this.running(slot).catch(() => false) || (await this.liveHandles(kernel)) > 0;
    if (busy) return this.armIdle(slot);
    if (slot.call) return;
    this.log(`${slot.session}: freeing the idle kernel`);
    await this.free(slot, 60_000, true);
  }

  private async running(slot: Slot): Promise<boolean> {
    const harness = slot.thread.harness();
    return Boolean(harness && runHoldsKernel(await harness.snapshot(LiveDoc, slot.conversation as ConversationId, context)));
  }

  private async liveHandles(kernel: Kernel): Promise<number> {
    if (!kernel.alive || kernel.busy) return 0;
    const r = await kernel.execute('__import__("rlm.bash", fromlist=["_live_handles"])._live_handles.__len__()').catch(() => undefined);
    return r?.status === "ok" ? Number(r.result ?? 0) || 0 : 0;
  }

  private async snapshot(slot: Slot, timeoutMs: number): Promise<void> {
    const kernel = slot.kernel;
    if (!kernel?.alive || kernel.busy || slot.call) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      // The kernel stops pickling at this wait too, so a slow save never runs on behind the next cell (11-25, kernel-save-loop).
      kernel.snapshot(slot.snapshotPath, join(slot.artifactDir, "kernel-state.json"), { ...SNAPSHOT_LIMITS, maxSeconds: timeoutMs / 1000 }).catch(() => undefined),
      new Promise(resolve => (timer = setTimeout(resolve, timeoutMs))),
    ]);
    clearTimeout(timer);
  }

  /**
   * Snapshots and stops the kernel. Stopping an idle kernel is no exit, so the marker goes and the next start says only what the
   * snapshot revived, as Prime does after a resume. A kernel stopped mid-cell leaves the marker marked lost, and the next start sends the
   * reset note.
   */
  private async free(slot: Slot, snapshotMs: number, onlyIdle = false, cutFor?: string): Promise<void> {
    while (slot.freeing) await slot.freeing;
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
    const run = async () => {
      if (cutFor && slot.kernel?.alive && slot.jobs.size) {
        const cut: Cut = { at: Date.now(), reason: cutFor, pids: [...slot.jobs.values()].filter((pid): pid is number => typeof pid === "number") };
        try { writeFileSync(join(slot.artifactDir, CUT), `${JSON.stringify(cut)}\n`); } catch (error) { this.log(`${slot.session}: ${CUT} not written: ${error instanceof Error ? error.message : String(error)}`); }
      }
      await this.snapshot(slot, snapshotMs);
      // A cell that started while the idle free took its snapshot keeps the kernel.
      if (onlyIdle && slot.call) return;
      const kernel = slot.kernel;
      slot.kernel = undefined;
      const idle = Boolean(kernel?.alive && !kernel.busy && !slot.call);
      await kernel?.shutdown().catch(() => undefined);
      if (idle) rmSync(join(slot.artifactDir, MARKER), { force: true });
      else if (kernel) writeFileSync(join(slot.artifactDir, MARKER), `${LOST}\n`);
      this.wake(slot);
    };
    slot.freeing = run().finally(() => (slot.freeing = undefined));
    await slot.freeing;
  }

  /**
   * A run of the conversation settled: snapshot its kernel as pi-rlm does at `agent_end`, hand over the `bash()` notices held while it ran,
   * and start the idle clock. pi-host calls it from the thread's settle.
   */
  async settled(threadId: string, conversation: number): Promise<void> {
    const thread = this.slots.get(`${threadId}:${conversation}`)?.thread ?? this.threads.get(threadId);
    if (thread) {
      const call = await this.hostCall(this.slot(thread, conversation), false);
      for (const module of this.modules) {
        await module.settled?.(call).catch(error => this.log(`${call.session}: ${module.name} settle failed: ${error instanceof Error ? error.message : String(error)}`));
      }
    }
    const slot = this.slots.get(`${threadId}:${conversation}`);
    if (!slot?.kernel?.alive) return;
    await this.snapshot(slot, 60_000);
    const pending = [...slot.notices.values()];
    slot.notices.clear();
    // This settle runs inside the conversation's slot release, and a submit waits for that release, so awaiting the notices here would
    // never end and would hang every later submit to the conversation (10-30: two agent factory jobs sat 5 h in agent_message.send).
    slot.sending += pending.length;
    void pending.reduce((sent, notice) => sent.then(() => this.sendNotice(slot, notice)), Promise.resolve());
    this.armIdle(slot);
  }

  /** Frees every kernel of a thread whose file closes. */
  async closeThread(threadId: string, reason: string): Promise<void> {
    closingThreads.add(threadId);
    const slots = [...this.slots.entries()].filter(([key]) => key.startsWith(`${threadId}:`));
    await Promise.all(slots.map(async ([key, slot]) => {
      await this.free(slot, reason === "shutdown" ? 5_000 : 60_000, false, reason);
      this.slots.delete(key);
    }));
    this.threads.delete(threadId);
    childWork.delete(threadId);
    childWakes.delete(threadId);
    childEnded.delete(threadId);
    for (const key of this.summaries.keys()) if (key.startsWith(`${threadId}:`)) this.summaries.delete(key);
    await Promise.all(this.modules.map(module => module.closeThread?.(threadId).catch(() => undefined)));
  }

  async shutdown(): Promise<void> {
    for (const thread of this.threads.keys()) closingThreads.add(thread);
    for (const slot of this.slots.values()) closingThreads.add(slot.thread.id);
    await Promise.all([...this.slots.values()].map(slot => this.free(slot, 5_000, false, "shutdown")));
    this.slots.clear();
    await Promise.all(this.modules.map(module => module.shutdown?.().catch(() => undefined)));
  }

  /** The conversation as a host module reaches it; `inCell` gives it the ipython call running now. */
  private async hostCall(slot: Slot, inCell = true): Promise<HostCall> {
    const thread = slot.thread;
    const harness = this.harnessOf(thread);
    const api = inCell ? slot.call?.api : undefined;
    const models = api?.models ?? thread.models;
    const agent = await threadAgent(harness, context);
    const session = harnessSessionOf(thread.id, slot.conversation);
    return {
      thread, conversation: slot.conversation, session, harness, releaseSlot: async () => { await thread.releaseSlot?.(session); },
      recordUsage: row => thread.recordUsage?.({ ...row, thread: thread.id, conversation: slot.conversation }),
      harnessDir: conversationHarnessDir(thread, slot.conversation, agent), ...(agent ? { agent: agentName(agent) } : {}),
      ...(agent?.test ? { test: true as const } : {}), ...(api ? { api } : {}), ...(models ? { models } : {}),
      ...(agent?.harnessGlobal ? { globalDir: globalHarnessOf(agent, getGlobalHarnessStateDir(this.options.agentDir)) } : {}),
      running: () => this.running(slot),
      workOut: async () => {
        for (const child of await this.children(thread, slot.conversation)) {
          if (child.doc.status === "running" || (await harness.snapshot(LiveDoc, child.id as ConversationId, context))?.run) return true;
        }
        return slot.kernel ? (await this.liveHandles(slot.kernel)) > 0 : false;
      },
      submit: input => this.submit(thread, { ...input, conversation: slot.conversation }),
      submitRoot: input => this.submit(thread, { ...input, conversation: ROOT_CONVERSATION_ID }),
      log: line => this.log(`${slot.session}: ${line}`),
    };
  }

  // ---- Host requests.

  private async hostRequest(slot: Slot, request: HostRequest): Promise<unknown> {
    const { type, ...payload } = request;
    switch (type) {
      case "bash.completed":
        return this.onBashCompleted(slot, { pid: Number(payload.pid), command: String(payload.command ?? ""), exitCode: (payload.exitCode as number | null) ?? null });
      case "bash.consumed":
        slot.notices.delete(Number(payload.pid));
        this.wake(slot);
        return {};
      case "rlm.run":
        return this.spawn(slot, payload);
      case "rlm.list_subagents":
        return { subagents: await Promise.all((await this.children(slot.thread, slot.conversation)).map(c => this.row(slot.thread, c))) };
      case "rlm.delete_subagent":
        return { subagent: await this.deleteChild(slot, String(payload.target ?? "")), service_cleanup: "none" };
      case "rlm.collect":
        return { results: await this.collect(slot, Array.isArray(payload.targets) ? payload.targets.map(String) : [], typeof payload.timeout_ms === "number" ? payload.timeout_ms : 0) };
      case "rlm.progress.note":
        return this.progressNote(slot, String(payload.message ?? ""));
      case "rlm.find_models":
        return this.findModels(slot, String(payload.query ?? ""), typeof payload.limit === "number" ? payload.limit : 8);
      case "rlm.create_session":
        return this.createSession(slot, payload);
      case "agent_message.send":
        return this.send(slot, payload);
      case "agent_message.waiting": {
        const chat = new ChatApp(this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL);
        return { waiting: await chat.agentMessagesWaiting(slot.thread.id) };
      }
      case "agent_observe.list":
        return this.listAgents(slot);
      case "agent_observe.get": {
        const { known, rel, isCurrent } = await this.resolve(slot, String(payload.target ?? ""));
        return { agent: await this.agentRow(slot.thread, known, isCurrent, rel, await this.rootView(slot.thread, known, true)) };
      }
      case "agent_observe.recent":
        return this.recent(slot, payload);
      case "compact.run": {
        const harness = this.harnessOf(slot.thread);
        const conversation = await harness.conversation(slot.conversation as ConversationId, context);
        await conversation?.compact(typeof payload.instructions === "string" ? payload.instructions : undefined, context);
        return { scheduled: Boolean(conversation) };
      }
      case "compact.status":
        return { tokens: null, context_window: null, percent: null, scheduled: false };
      case "model.info": {
        // Prime's answer, whose `input` attach_image reads to decide that the model sees images.
        const ref = (await (await this.harnessOf(slot.thread).conversation(slot.conversation as ConversationId, context))?.agent(context))?.model;
        const model = ref && (slot.call?.api.models ?? slot.thread.models)?.getModel(ref.provider, ref.modelId);
        return { id: ref?.modelId ?? null, provider: ref?.provider ?? null, input: model?.input ?? [] };
      }
      default: {
        const module = this.modules.find(m => m.types.includes(type));
        if (module) return module.request(await this.hostCall(slot), type, payload);
        throw new Error(`${type} does not run in pi-host durable threads yet (docs/prime-pi-prompt-parity.md lists what does)`);
      }
    }
  }

  private harnessOf(thread: RlmThread): Harness {
    const harness = thread.harness();
    if (!harness) throw new Error(`thread ${thread.id} is not open`);
    return harness;
  }

  private onBashCompleted(slot: Slot, notice: Notice): Record<string, unknown> {
    // While a cell or a run is going, the notice waits for the run to settle, so a live cell that reads the handle drops it first.
    if (slot.call) {
      slot.notices.set(notice.pid, notice);
      return {};
    }
    slot.sending++;
    void this.running(slot).then(busy => {
      if (!busy) return this.sendNotice(slot, notice);
      slot.notices.set(notice.pid, notice);
      slot.sending--;
    }, () => this.sendNotice(slot, notice));
    return {};
  }

  /** Submits one notice the caller counted in `slot.sending`, and holds that count until the run the notice started or joined settles. */
  private async sendNotice(slot: Slot, notice: Notice): Promise<void> {
    try {
      await this.sendKernelInput(slot, noticeMessage(notice).content, `bash-done:${slot.session}:${notice.pid}:${Date.now()}`, "bash-done");
    } catch (error) {
      this.log(`${slot.session}: bash notice failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      slot.sending--;
      this.wake(slot);
    }
  }

  /** Submits one input from the kernel to the slot's conversation and resolves once the run it started or joined settles. */
  private async sendKernelInput(slot: Slot, text: string, requestId: string, via: string): Promise<void> {
    await this.submit(slot.thread, {
      conversation: slot.conversation, text, requestId, whenBusy: "steer",
      entry: { kind: "agent.message", data: { from: "kernel", via } },
    });
    const harness = this.harnessOf(slot.thread);
    const record = await harness.commit(tx => tx.submissionByRequest(slot.conversation as ConversationId, requestId), context);
    if (record) await (await harness.submission(record.id, context))?.wait(context);
  }

  /**
   * Sends the conversation the `[bash-cut]` notice of a close that ended its kernel's `bash()` handles (`CUT`), once the thread is open again,
   * and resolves when the run it starts settles. True when it sent one. The units those handles started keep running under the job, which
   * goes on from the notice and stops them when it finishes.
   */
  private async cutNotice(threadId: string, conversation: number): Promise<boolean> {
    const thread = this.threads.get(threadId);
    if (!thread || closingThreads.has(threadId)) return false;
    const file = join(artifactDirOf(thread.file, threadId, conversation), CUT);
    if (!existsSync(file)) return false;
    let cut: Cut;
    try {
      cut = JSON.parse(readFileSync(file, "utf8")) as Cut;
    } catch {
      rmSync(file, { force: true });
      return false;
    }
    const slot = this.slot(thread, conversation);
    try {
      await this.sendKernelInput(slot, cutMessage(cut), `bash-cut:${slot.session}:${cut.at}`, "bash-cut");
      rmSync(file, { force: true });
      this.log(`${slot.session}: sent the [bash-cut] notice of ${cut.pids.length} handle(s) the ${cut.reason} close ended`);
      return true;
    } catch (error) {
      // A close that began meanwhile keeps the file for the next open; any other failure drops it, so the hold never loops on it.
      if (!closingThreads.has(threadId)) rmSync(file, { force: true });
      this.log(`${slot.session}: bash-cut notice failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** The kernel's record of one `bash()` handle: running, or over once its notice went out, a cell read it or only a detached service is left. */
  private onBashActivity(slot: Slot, activity: unknown): void {
    const { id, active } = (activity ?? {}) as { id?: unknown; active?: unknown };
    if (typeof id !== "string") return;
    if (active === true) slot.jobs.set(id, typeof (activity as { pid?: unknown }).pid === "number" ? (activity as { pid: number }).pid : undefined);
    else if (slot.jobs.delete(id)) this.wake(slot);
  }

  private wake(slot: Slot): void {
    for (const resolve of slot.waiters.splice(0)) resolve();
  }

  /**
   * Resolves once the conversation has no `bash()` handle running and no `[bash-done]` notice held, on its way or in a run, as Prime's
   * `waitForRlmQuiescence` holds a child whose handle outlived its turn. True when it waited. A kernel that ended took its handles along.
   */
  private async workDone(threadId: string, conversation: number, signal: AbortSignal): Promise<boolean> {
    if (await this.cutNotice(threadId, conversation)) return true;
    const slot = this.slots.get(`${threadId}:${conversation}`);
    if (!slot) return false;
    let waited = false;
    const aborted = () => this.wake(slot);
    signal.addEventListener("abort", aborted);
    try {
      while (!signal.aborted && slot.kernel?.alive && (slot.jobs.size || slot.notices.size || slot.sending)) {
        waited = true;
        await new Promise<void>(resolve => slot.waiters.push(resolve));
      }
    } finally {
      signal.removeEventListener("abort", aborted);
    }
    return waited;
  }

  /**
   * Whether the conversation has a `board.wake` that apps/chat has not sent yet, which keeps a child running as Prime holds it. The kernel arms
   * a wake at the chat its `PI_HOST_CHAT_URL` names, so this asks the same chat. A chat that fails to answer after it answered once is
   * restarting, as an apps/chat release does, so it holds the child until the next read. So does one that has not answered yet when the read
   * fails any other way than a refused connection: on 11-30 the pi-host that started at 10:51Z timed out on 91 wake reads in its first hour,
   * while the chat was busy with the same restart, and reported three jobs done whose wakes were pending, among them p473-unread-replies,
   * which worked on for four hours. Only a chat that refuses the connection and never answered, as on a box with no chat, holds nothing.
   * On 11-20 a read during a release of :5184 failed and pi-host reported the job 'skills viewer' done with two wakes pending.
   */
  private async wakePending(threadId: string, conversation: number, signal: AbortSignal): Promise<boolean> {
    try {
      const pending = (await new ChatApp(this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL).wakes(threadId, conversation, signal)).length > 0;
      this.chatAnswered = true;
      return pending;
    } catch (error) {
      this.log(`${threadId}:${conversation}: the chat's wakes were not read: ${error instanceof Error ? error.message : String(error)}`);
      return this.chatAnswered || !refused(error);
    }
  }

  /**
   * Stops the units a job and the jobs under it started with `systemd-run` and the containers they started with `docker run`
   * (`thread-units.ts` `stopJobUnits`, `stopJobContainers`), when its delivery reports it done (`childEnded`) and when
   * `rlm.delete_subagent` removes it. `removed` are the conversations whose kernels the removal closed, whose kernel scopes stop too with
   * what a cell left running in them. A failure is logged and fails neither.
   */
  private async stopUnits(threadId: string, conversation: number, end: JobEnd, removed: readonly number[] = []): Promise<void> {
    const failed = (what: string) => (error: unknown): string[] => {
      this.log(`${threadId}:${conversation}: its ${what} were not read: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    };
    const [units, containers] = await Promise.all([
      stopJobUnits(threadId, conversation, end, removed).catch(failed("units")), stopJobContainers(threadId, conversation, end).catch(failed("containers")),
    ]);
    if (units.length || containers.length) this.log(`${threadId}:${conversation} ${end}: stopped ${[...units, ...containers.map(name => `container ${name}`)].join(", ")}`);
  }

  private async submit(thread: RlmThread, input: RlmSubmit): Promise<unknown> {
    if (thread.submit) return thread.submit(input);
    const conversation = await this.harnessOf(thread).conversation(input.conversation as ConversationId, context);
    if (!conversation) throw new Error(`thread ${thread.id} has no conversation ${input.conversation}`);
    return conversation.submit({ type: "input", content: input.text, requestId: input.requestId, whenBusy: input.whenBusy, entry: input.entry }, context);
  }

  // ---- The family.

  private async records(thread: RlmThread): Promise<ConversationRecord[]> {
    return this.harnessOf(thread).commit(async tx => {
      const out: ConversationRecord[] = [];
      let cursor: Parameters<typeof tx.scanConversations>[2];
      do {
        const page = await tx.scanConversations({}, 500, cursor);
        out.push(...page.items);
        cursor = page.next;
      } while (cursor !== undefined);
      return out;
    }, context);
  }

  async depthOf(thread: RlmThread, conversation: number): Promise<number> {
    return (await jobChain(this.harnessOf(thread), conversation)).length;
  }

  /** The rlm children of a conversation that are not deleted, oldest first. */
  private async children(thread: RlmThread, conversation: number): Promise<{ id: number; doc: Readonly<RlmChild> }[]> {
    const harness = this.harnessOf(thread);
    const out: { id: number; doc: Readonly<RlmChild> }[] = [];
    for (const record of await this.records(thread)) {
      if (record.owner?.conversationId !== conversation) continue;
      const doc = await harness.snapshot(RlmChildDoc, record.id, context);
      if (doc?.id && !doc.deleted) out.push({ id: record.id, doc });
    }
    return out;
  }

  /**
   * Every member of the thread in pi-rlm's member shape, and with `roots` the other roots, which only the root conversation reaches, so a
   * child's call never waits on the Prime listing.
   */
  private async members(thread: RlmThread, roots = false): Promise<{ all: Known[]; missing?: string }> {
    const harness = this.harnessOf(thread);
    const records = await this.records(thread);
    const parents = new Map(records.map(record => [record.id as number, record.owner?.conversationId as number | undefined]));
    const depth = (id: number) => { let d = 0; for (let at: number | undefined = id; at !== undefined && at !== ROOT_CONVERSATION_ID && d < 64; at = parents.get(at)) d++; return d; };
    const out: Known[] = [];
    const next = loopSlices();
    for (const record of records) {
      await next();
      const id = record.id as number;
      if (id === ROOT_CONVERSATION_ID) {
        out.push({ member: { id: thread.id, name: thread.name(), role: "root", depth: 0 }, conversation: id, thread: thread.id });
        continue;
      }
      const doc = await harness.snapshot(RlmChildDoc, record.id, context);
      if (!doc?.id || doc.deleted) continue;
      const parent = parents.get(id);
      out.push({ member: { id: agentIdOf(thread.id, id), name: doc.name, role: "child", depth: depth(id), ...(parent !== undefined ? { parentId: agentIdOf(thread.id, parent) } : {}) }, conversation: id, thread: thread.id });
    }
    if (!roots || !thread.roots) return { all: out };
    const listed = await thread.roots();
    for (const root of listed.rows) if (root.id !== thread.id) out.push({ member: { id: root.id, name: root.name, role: "root", depth: 0 }, thread: root.id, root });
    return { all: out, ...(listed.missing ? { missing: listed.missing } : {}) };
  }

  private async self(slot: Slot): Promise<Member> {
    const { all } = await this.members(slot.thread);
    const self = all.find(m => m.thread === slot.thread.id && m.conversation === slot.conversation);
    if (!self) throw new Error(`conversation ${slot.conversation} is not an agent of thread ${slot.thread.id}`);
    return self.member;
  }

  private async spawn(slot: Slot, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const prompt = payload.prompt;
    const kwargs = (payload.kwargs ?? {}) as Record<string, unknown>;
    if (typeof prompt !== "string") throw new Error("rlm.spawn prompt must be a string");
    const unknown = Object.keys(kwargs).filter(k => !["name", "model", "thinking"].includes(k));
    if (unknown.length) throw new Error(`rlm.spawn got unknown options: ${unknown.join(", ")}`);
    if (typeof kwargs.name !== "string") throw new Error("rlm.spawn needs name=");
    const name = kwargs.name;
    if (!name.trim()) throw new Error("rlm.spawn needs a non-empty name");
    const depth = await this.depthOf(slot.thread, slot.conversation);
    if (depth >= this.maxDepth) throw new Error(`rlm.spawn refused: this session is at depth ${depth} and RLM_MAX_DEPTH is ${this.maxDepth}`);
    if ((await this.children(slot.thread, slot.conversation)).some(c => c.doc.name === name)) {
      throw new Error(`a child named ${JSON.stringify(name)} already exists; pick another name or delete it first`);
    }
    const harness = this.harnessOf(slot.thread);
    // A job runs the host's job default unless named, whatever its parent runs (models.ts `jobDefaults`).
    const defaults = jobDefaults(this.options.agentDir);
    let model: ModelRef = defaults.model;
    if (typeof kwargs.model === "string") {
      const [provider, ...rest] = kwargs.model.split("/");
      const ref = { provider: provider!, modelId: rest.join("/") };
      const models = slot.call?.api.models;
      if (!ref.modelId || (models && !models.getModel(ref.provider, ref.modelId))) throw new Error(`model ${kwargs.model} is not in the catalog; pick one from rlm.find_models()`);
      model = ref;
    }
    const thinking = typeof kwargs.thinking === "string" ? kwargs.thinking : defaults.thinkingLevel;
    const id = `sub-${randomBytes(4).toString("hex")}`;
    const parentName = slot.conversation === ROOT_CONVERSATION_ID ? slot.thread.name() : (await harness.snapshot(RlmChildDoc, slot.conversation as ConversationId, context))?.name ?? slot.session;
    const brief = await this.withPostImages(slot, prompt, "brief");
    const child = await harness.commit(async tx => {
      const task = await tx.createTask(DeliverTask, {
        parent: slot.conversation, thread: slot.thread.id, name, content: `[task from parent]\n\n${brief}`, from: agentIdOf(slot.thread.id, slot.conversation),
        via: "rlm.spawn", requestId: `rlm-task:${id}`, whenBusy: "steer",
      }, { ownership: { kind: "conversation" }, conversationId: slot.conversation as ConversationId, background: true });
      const created = await tx.createConversation({ ownership: { kind: "task", taskId: task } });
      await configure(tx, created.id, { model, thinkingLevel: thinking as ModelThinkingLevel, extensions: { remove: CHILD_DROPS } });
      await dropAgentRole(tx, created.id);
      const doc = await tx.doc(RlmChildDoc, created.id);
      Object.assign(doc, { id, name, task: prompt, model: `${model.provider}/${model.modelId}`, thinking, sessionDir: artifactDirOf(slot.thread.file, slot.thread.id, created.id), createdAt: Date.now(), status: "running" });
      return created.id as number;
    }, context);
    slot.call?.spawned.push(child);
    this.log(`${slot.session} spawned ${name} as conversation ${child} (parent ${parentName})`);
    return { rlm_child_id: id, name, session_dir: artifactDirOf(slot.thread.file, slot.thread.id, child), model: `${model.provider}/${model.modelId}` };
  }

  private async find(slot: Slot, selector: string): Promise<{ id: number; doc: Readonly<RlmChild> }> {
    const rows = await this.children(slot.thread, slot.conversation);
    const exact = rows.find(r => r.doc.id === selector || agentIdOf(slot.thread.id, r.id) === selector || sessionOf(slot.thread.id, r.id) === selector);
    if (exact) return exact;
    const named = rows.filter(r => r.doc.name === selector);
    if (named.length === 1) return named[0]!;
    if (named.length > 1) throw new Error(`more than one child is named ${JSON.stringify(selector)}; use its rlm_child_id`);
    throw new Error(`no direct child matches ${JSON.stringify(selector)}`);
  }

  private async row(thread: RlmThread, child: { id: number; doc: Readonly<RlmChild> }): Promise<Record<string, unknown>> {
    const running = Boolean((await this.harnessOf(thread).snapshot(LiveDoc, child.id as ConversationId, context))?.run);
    const status = running ? "running" : child.doc.status === "error" ? "error" : child.doc.status === "running" ? "running" : "completed";
    // A child whose turn waits for pi-pool lists as Prime lists it: running, with what it waits for since when, and pi-pool's slot time.
    const wait = status === "running" ? await thread.poolWait?.(child.id) : undefined;
    return {
      rlm_child_id: child.doc.id,
      active_session_id: agentIdOf(thread.id, child.id),
      session_id: agentIdOf(thread.id, child.id),
      session_name: child.doc.name,
      session_dir: child.doc.sessionDir,
      status,
      activity: wait ? { kind: "waiting", waiting_for: wait.waitingFor, waiting_since: wait.since, resume_at: wait.resumeAt ?? null } : null,
      tool_use_count: null,
      duration_ms: child.doc.endedAt && !running ? child.doc.endedAt - child.doc.createdAt : Date.now() - child.doc.createdAt,
      answer_preview: child.doc.answerPreview || null,
      replied_since_task: child.doc.repliedAt > 0 && child.doc.repliedAt >= child.doc.createdAt,
      progress_note: child.doc.progressNote || null,
      last_activity_at: Math.round(Math.max(child.doc.createdAt, child.doc.endedAt, child.doc.progressAt, child.doc.repliedAt)),
    };
  }

  private async collect(slot: Slot, targets: string[], timeoutMs: number): Promise<Record<string, unknown>[]> {
    const harness = this.harnessOf(slot.thread);
    const pick = async () => (targets.length ? Promise.all(targets.map(t => this.find(slot, t))) : this.children(slot.thread, slot.conversation));
    const settled = async (c: { id: number; doc: Readonly<RlmChild> }) => !(await harness.snapshot(LiveDoc, c.id as ConversationId, context))?.run && c.doc.status !== "running";
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let rows = await pick();
    while (Date.now() < deadline && !(await Promise.all(rows.map(settled))).every(Boolean)) {
      await new Promise(resolve => setTimeout(resolve, 250));
      rows = await pick();
    }
    return Promise.all(rows.map(async c => {
      const row = await this.row(slot.thread, c);
      return {
        rlm_child_id: c.doc.id, session_name: c.doc.name, session_dir: c.doc.sessionDir, status: row.status === "completed" ? c.doc.status : row.status,
        settled: await settled(c), answer_preview: c.doc.answerPreview || null, error: c.doc.error || null, duration_ms: row.duration_ms, tool_use_count: null,
        replied_since_task: row.replied_since_task, activity: row.activity,
      };
    }));
  }

  private async deleteChild(slot: Slot, selector: string): Promise<Record<string, unknown>> {
    const child = await this.find(slot, selector);
    const row = await this.row(slot.thread, child);
    const harness = this.harnessOf(slot.thread);
    await harness.commit(async tx => { Object.assign(await tx.doc(RlmChildDoc, child.id as ConversationId), { deleted: true, status: "cancelled", endedAt: Date.now() }); }, context);
    await (await harness.conversation(child.id as ConversationId, context))?.abort(context, { background: true });
    await this.closeSlot(slot.thread.id, child.id);
    const parents = new Map((await this.records(slot.thread)).map(record => [record.id as number, record.owner?.conversationId as number | undefined]));
    const under = (id: number) => { for (let at = parents.get(id), n = 0; at !== undefined && n < 64; at = parents.get(at), n++) if (at === child.id) return true; return false; };
    const closed: number[] = [];
    for (const id of [child.id, ...[...parents.keys()].filter(under)]) {
      void this.forget(slot.thread.id, id);
      if (id !== child.id && (await harness.snapshot(LiveDoc, id as ConversationId, context))?.run) continue;
      if (id !== child.id) await this.closeSlot(slot.thread.id, id);
      closed.push(id);
      await this.endJob(slot.thread.id, slot.thread.file, id, await threadAgent(harness, context));
    }
    await this.stopUnits(slot.thread.id, child.id, "removed", closed);
    return { ...row, status: "completed", active_session_id: null };
  }

  /**
   * Stops what would run a removed job again: its heartbeats in pi-host's scheduler and the board.wakes apps/chat keeps for it. `deleteChild`
   * calls it for the job and each conversation under it, and `DurableThreads.submit` calls it again when a wake set before that reaches one.
   * On 11-20 a board.wake reached the removed job 28350de8:73 and ran it 10 min. A failure only logs.
   */
  async forget(threadId: string, conversation: number): Promise<void> {
    const heartbeats = (this.options.scheduler ?? (() => hostApi()?.scheduler))()?.cancelSession(harnessSessionOf(threadId, conversation)).length ?? 0;
    let wakes = 0;
    try {
      wakes = await new ChatApp(this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL).dropWakes(threadId, conversation);
    } catch (error) {
      this.log(`${threadId}:${conversation}: its wakes were not dropped: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (heartbeats || wakes) this.log(`${threadId}:${conversation} removed: cancelled ${heartbeats} heartbeats and ${wakes} wakes`);
  }

  /**
   * A job's end, as Prime's chat service ends a deleted or archived job (user-history src/job-leftovers.ts `endLeftovers`): it stops the units
   * and deletes the paths the conversation's owned.json records, and deletes its own ~/scratch/<session id> and /drive2/<user>/scratch/<session id>
   * folders, keeping a path a process still uses. Before this, a pi job's end deleted nothing, and on 11-03 jobs 24920 and 24956 of thread
   * 72ba1ed2 left their folders. A failure is logged and never fails the delete or archive.
   */
  async endJob(threadId: string, threadFile: string, conversation: number, agent?: Pick<AgentRef, "test" | "dir">): Promise<Leftovers | undefined> {
    const session = harnessSessionOf(threadId, conversation);
    try {
      const leftovers = await import("../../../../legacy/prime/user-history/src/job-leftovers.ts");
      // A test agent's ~/scratch paths name its own folder, never a real ~/scratch folder of the same name (`fence-owned.ts`).
      const mine = agent?.test ? await ownedInOwnScratch((await leftovers.sessionTree(artifactDirOf(threadFile, threadId, conversation))).ownedFiles, agent.dir) : [];
      // Tracked, so a stall line names a job end that runs outside rlm.delete_subagent, such as an archive's (`endThread`).
      let left = await track("job end", session, () => leftovers.endLeftovers(this.options.leftovers ?? leftovers.leftoverSource, artifactDirOf(threadFile, threadId, conversation), session));
      // Then those paths and the job's own folder in the test agent's own folder, which the sweep leaves as it is outside its roots.
      if (agent?.test) {
        const gone = await removeOwnScratch(mine, agent.dir, [...new Set([`${threadId}-${conversation}`, session])]);
        if (gone.length) left = { ...left, owned: [...left.owned, ...gone] };
      }
      if (left.owned.length || left.units.length || left.kept?.length) this.log(`${session} ended: deleted ${left.owned.join(", ") || "nothing"}${left.units.length ? `, stopped ${left.units.join(", ")}` : ""}${left.kept?.length ? `, kept ${left.kept.join("; ")}` : ""}`);
      return left;
    } catch (error) {
      this.log(`${session}: job end failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * Stops every kernel of a thread, with the `bash()` handles it holds, and drops the `[bash-done]` notices it kept for a later run. The
   * thread stays open, so its next cell starts a fresh kernel, which revives what the snapshot holds.
   */
  private async endKernels(threadId: string): Promise<void> {
    const slots = [...this.slots.entries()].filter(([key]) => key.startsWith(`${threadId}:`));
    await Promise.all(slots.map(async ([key, slot]) => {
      if (slot.starting) slot.startAbort?.abort();
      await slot.starting?.catch(() => undefined);
      slot.notices.clear();
      await this.free(slot, 5_000);
      if (this.slots.get(key) === slot) this.slots.delete(key);
    }));
  }

  /**
   * The end of an archived thread, after its runs were aborted (`DurableThreads.set`): its kernels stop (`endKernels`), then the systemd
   * units that still hold its processes, each kernel's scope and each service it started with `systemd-run` (`thread-units.ts`), and every
   * conversation that has a session folder ends as a removed job does (`endJob`). It reaches the same end however often it runs.
   */
  async endThread(threadId: string, threadFile: string, agent?: Pick<AgentRef, "test" | "dir">): Promise<void> {
    await this.endKernels(threadId).catch(error => this.log(`${threadId}: its kernels did not end: ${error instanceof Error ? error.message : String(error)}`));
    const units = await stopThreadUnits(threadId).catch(error => {
      this.log(`${threadId}: its units were not read: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
    const containers = await stopThreadContainers(threadId).catch(() => [] as string[]);
    if (units.length || containers.length) this.log(`${threadId} archived: stopped ${[...units, ...containers.map(name => `container ${name}`)].join(", ")}`);
    const prefix = `${threadId}-`;
    const dir = join(dirname(dirname(threadFile)), "session-artifacts");
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const conversation = entry.isDirectory() && entry.name.startsWith(prefix) ? Number(entry.name.slice(prefix.length)) : NaN;
      if (Number.isInteger(conversation) && conversation > 0) await this.endJob(threadId, threadFile, conversation, agent);
    }
  }

  private async closeSlot(threadId: string, conversation: number): Promise<void> {
    const key = `${threadId}:${conversation}`;
    const slot = this.slots.get(key);
    if (!slot) return;
    this.slots.delete(key);
    await this.free(slot, 5_000);
  }

  private async progressNote(slot: Slot, message: string): Promise<Record<string, unknown>> {
    if (slot.conversation === ROOT_CONVERSATION_ID) return { accepted: true };
    const harness = this.harnessOf(slot.thread);
    const now = Date.now();
    return harness.commit(async tx => {
      const doc = await tx.doc(RlmChildDoc, slot.conversation as ConversationId);
      if (doc.progressAt && now - doc.progressAt < NOTE_INTERVAL_MS) return { accepted: false, retry_after_ms: NOTE_INTERVAL_MS - (now - doc.progressAt) };
      Object.assign(doc, { progressNote: message, progressAt: now });
      return { accepted: true };
    }, context);
  }

  private async findModels(slot: Slot, query: string, limit: number): Promise<Record<string, unknown>> {
    const models = slot.call?.api.models;
    if (!models) throw new Error("rlm.find_models works only inside an ipython cell");
    const q = query.trim().toLowerCase();
    const available = await models.getAvailable().catch(() => models.getModels());
    return {
      models: available.filter(m => !q || `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(q)).slice(0, Math.max(1, Math.min(limit, 50)))
        .map(m => ({ provider: m.provider, id: m.id, name: m.name, selector: `${m.provider}/${m.id}` })),
    };
  }

  private async createSession(slot: Slot, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (slot.conversation !== ROOT_CONVERSATION_ID) throw new Error("rlm.create_session works only from a root session at depth 0");
    if (!slot.thread.createSession) throw new Error("rlm.create_session needs pi-host's thread list, which this thread was opened without");
    const kwargs = (payload.kwargs ?? {}) as Record<string, unknown>;
    const [provider, ...rest] = typeof kwargs.model === "string" ? kwargs.model.split("/") : [];
    const created = await slot.thread.createSession({
      prompt: await this.withPostImages(slot, String(payload.prompt ?? ""), "brief"), ...(typeof kwargs.name === "string" ? { name: kwargs.name } : {}),
      ...(provider && rest.length ? { model: { provider, modelId: rest.join("/") } } : {}),
      ...(typeof kwargs.thinking === "string" ? { thinking: kwargs.thinking } : {}),
      cwd: typeof kwargs.cwd === "string" ? kwargs.cwd : slot.thread.cwd,
    });
    return { active_session_id: created.id, session_id: created.id, name: created.name, session_file: created.file, model: created.model };
  }

  private async send(slot: Slot, payload: Record<string, unknown>): Promise<unknown> {
    const self = await this.self(slot);
    const mode = parseMode(payload.mode);
    if (typeof payload.message !== "string") throw new Error("agent_message.send message must be a string");
    const text = payload.message.trim();
    if (!text) throw new Error("Agent session message cannot be empty");
    const listed = await this.members(slot.thread, slot.conversation === ROOT_CONVERSATION_ID);
    const members = family(self, listed.all);
    if (typeof payload.target === "string") {
      if (payload.target !== "all") throw new Error("positional agent_message.send targets are not supported; use receiver_role and receiver_name");
      if (payload.receiver_role != null || payload.receiver_name != null) throw new Error("agent_message.send broadcast cannot be combined with receiver_role/receiver_name");
      // A broadcast stays among pi-host's own agents, as a Prime root's reaches only the roots its own daemon runs.
      const here = members.filter(m => m.item.root?.kind !== "prime");
      // A test agent's broadcast stays in its own thread. Whose thread another root is stands only in that thread's file, us-metal02 listed
      // 3,155 open threads on 11-30, and none of the 1,427 sends from test agents' threads in the 14 days before was a broadcast.
      const walk = members.some(m => m.item.root) && (await threadAgent(this.harnessOf(slot.thread), context))?.test === true;
      const local = walk ? here.filter(m => !m.item.root) : here;
      const settled = await Promise.allSettled(local.map(m => this.deliver(slot, self, m.relationship, m.item, text, mode)));
      const receipts = settled.map((r, i) => (r.status === "fulfilled" ? r.value : { target: local[i]!.item.member.id, error: r.reason instanceof Error ? r.reason.message : String(r.reason) }));
      return { receipts: walk ? [...receipts, { target: "other threads", error: TEST_BROADCAST }] : receipts };
    }
    const role = payload.receiver_role;
    if (role !== "parent" && role !== "sibling" && role !== "child") throw new Error('agent_message.send receiver_role must be "parent", "sibling", or "child"');
    const name = payload.receiver_name;
    if (role === "parent" && name != null) throw new Error("agent_message.send receiver_name must be omitted for parent messages");
    if (role !== "parent" && (typeof name !== "string" || !name.trim())) throw new Error("agent_message.send receiver_name is required for sibling and child messages");
    const wanted = typeof name === "string" ? name.trim() : undefined;
    // A full id or the exact name, never an id prefix (owner rule c149); a Prime root also answers to its full active session id.
    const matches = members.filter(m => m.relationship === role && (role === "parent" || (m.item.member.name === wanted && !unlisted(m.item)) || m.item.member.id === wanted
      || (m.item.root?.kind === "prime" && m.item.root.activeId === wanted)));
    if (matches.length === 0) {
      let why = role === "sibling" && listed.missing ? ` (${listed.missing})` : "";
      if (role === "sibling" && wanted && slot.conversation === ROOT_CONVERSATION_ID) {
        const across = await this.sendAcross(slot, self, wanted, text, mode);
        if (!("missing" in across)) return across;
        why += ` (${across.missing})`;
      }
      throw new Error(`No ${role} matches ${role === "parent" ? "the current agent" : JSON.stringify(name)}${why}`);
    }
    if (matches.length > 1) throw new Error(`${role} selector ${JSON.stringify(name)} is ambiguous: it names ${matches.map(m => described(m.item)).join(" and ")}; send to one full id`);
    return this.deliver(slot, self, matches[0]!.relationship, matches[0]!.item, text, mode);
  }

  /**
   * A root's sibling send to a thread root this pi-host does not run, such as an agent on the Mac from metal: apps/chat knows every box's
   * threads and submits it on the target's box through that box's relay (`POST /api/threads/:id/agent-message`). On 11-25 a send from metal
   * to 5180 designer's work thread on the Mac failed with "No sibling matches", because the roots listed here are this box's only.
   *
   * A thread whose own ref names a test agent says so (`test`), so apps/chat keeps its send to test agents' threads before it files the
   * thread: a root that a test agent's rlm.create_session starts holds that ref from its creation, and apps/chat files it at its next poll.
   *
   * When the target's box has not taken the message, as while it is away, apps/chat keeps it and answers `queued`; the receipt then reads
   * `deliveryStatus: "queued"` with a `waiting` line, and `agent_message.waiting()` lists the messages of this thread that still wait.
   */
  private async sendAcross(slot: Slot, self: Member, wanted: string, text: string, mode: ReturnType<typeof parseMode>) {
    const id = newMessageId();
    const chat = new ChatApp(this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL);
    const test = (await threadAgent(this.harnessOf(slot.thread), context))?.test === true;
    let sent: Awaited<ReturnType<ChatApp["agentMessage"]>>;
    try {
      sent = await chat.agentMessage(slot.thread.id, {
        to: wanted, text: `${piThreadHeader(self.name, self.id)}\n\n${text}`, requestId: `agentmsg:${id}`, whenBusy: mode === "follow_up" ? "followUp" : "steer",
        ...(test ? { test: true as const } : {}),
      }, undefined, this.options.agentMessageWaitMs);
    } catch (error) {
      // An answer from apps/chat, such as a 503 for a box that is away or a 400 for an ambiguous name, is the send's error, and so are tries
      // that may have arrived (`AgentMessageUnconfirmed`), which "No sibling matches" would misreport.
      if ((error as { status?: unknown }).status !== undefined || error instanceof AgentMessageUnconfirmed) throw error;
      return { missing: `apps/chat at ${chat.base} did not answer for the other boxes' threads: ${error instanceof Error ? error.message : String(error)}` };
    }
    if ("missing" in sent) return sent;
    const from = endpoint(self.id, self.name, self.role, "agent");
    const to = endpoint(sent.thread, sent.name, "root");
    const bus = { id, from: { id: self.id, name: self.name, role: self.role }, text, mode, sentAt: Date.now() };
    // apps/chat keeps a message the target's box has not taken, as while the box is away, and sends it once the box is back.
    if (sent.queued) return { ...receipt(bus, from, to, "queued", []), host: sent.box, crossHost: true, waiting: `${sent.queued} agent_message.waiting() lists what still waits.` };
    return { ...receipt(bus, from, to, "started", []), host: sent.box, crossHost: true };
  }

  /**
   * `text` on its way down with the paths of the owner's images (`post-images.ts`): a job's brief, the first input of a thread that
   * `rlm.create_session` starts or a message to a job (`brief`) gets a line for each owner post with images that it names, and a comm
   * thread's message to another thread (`hand`) also gets one for each owner post that started its run. Each path is a file on this box,
   * because where the chat server runs on another box the files are copied here first. A comm thread's hand-over to its own work thread
   * (`to`) also gets the words of each owner post of its run that it does not hold whole (`withPostWords`). Any other sender's `hand` and
   * a text apps/chat gives no post for go out with no image line, as does one whose read failed.
   */
  private async withPostImages(slot: Slot, said: string, way: "brief" | "hand", to?: string): Promise<string> {
    let text = said;
    try {
      const harness = this.harnessOf(slot.thread);
      const ref = way === "hand" && slot.conversation === ROOT_CONVERSATION_ID ? await threadAgent(harness, context) : undefined;
      const comm = ref?.role === "comm";
      if (way === "hand" && !comm) return text;
      const inputs = comm ? await turnInputs(harness, ROOT_CONVERSATION_ID as ConversationId, context) : [];
      if (ref?.role === "comm" && ref.work === to) text = withPostWords(text, inputs);
      const chat = new ChatApp(this.options.chatUrl ?? process.env[CHAT_URL_ENV] ?? DEFAULT_CHAT_URL);
      const posts = await chat.postImages(slot.thread.id, { text, ids: inputs.map(input => input.id) });
      return withImageLines(text, await onThisBox(posts, copiesDir(slot.thread.file), file => chat.postImage(slot.thread.id, file), line => this.log(`${slot.session}: ${line}`)));
    } catch (error) {
      this.log(`${slot.session} sent a text without its posts' image paths: ${error instanceof Error ? error.message : String(error)}`);
      return text;
    }
  }

  private async deliver(slot: Slot, self: Member, rel: Relationship, target: Known, said: string, mode: ReturnType<typeof parseMode>) {
    const id = newMessageId();
    const text = rel === "child" ? await this.withPostImages(slot, said, "brief") : target.root?.kind === "pi" ? await this.withPostImages(slot, said, "hand", target.root.id) : said;
    // What the sender is to the target, which names the header as Prime's host builds it; a Prime root also gets the full id to answer to.
    const back = relationship(target.member, self);
    const content = `${target.root?.kind === "prime" ? piThreadHeader(self.name, self.id) : header(self.name, back)}\n\n${text}`;
    const whenBusy = mode === "follow_up" ? "followUp" as const : "steer" as const;
    const entry = { kind: "agent.message" as const, data: { from: self.id, via: "agent_message" } };
    const harness = this.harnessOf(slot.thread);
    if (target.root) {
      if (!slot.thread.submitRoot) throw new Error(`${described(target)} is not reachable from here`);
      await slot.thread.submitRoot(target.root, { text: content, requestId: `agentmsg:${id}`, whenBusy, entry });
    } else if (rel === "child") {
      // A parent's message to its child runs like its task: the child's run end sends the parent a notice unless the child replied.
      await harness.commit(async tx => {
        await tx.createTask(DeliverTask, {
          parent: slot.conversation, child: target.conversation!, thread: slot.thread.id, name: target.member.name, content, from: self.id, via: "agent_message",
          requestId: `agentmsg:${id}`, whenBusy,
        }, { ownership: { kind: "conversation" }, conversationId: slot.conversation as ConversationId, background: true });
        Object.assign(await tx.doc(RlmChildDoc, target.conversation! as ConversationId), { status: "running" });
      }, context);
    } else {
      await this.submit(slot.thread, { conversation: target.conversation!, text: content, requestId: `agentmsg:${id}`, whenBusy, entry });
    }
    if (rel === "parent" && slot.conversation !== ROOT_CONVERSATION_ID) {
      await harness.commit(async tx => { Object.assign(await tx.doc(RlmChildDoc, slot.conversation as ConversationId), { repliedAt: Date.now() }); }, context);
    }
    const from = endpoint(self.id, self.name, self.role, "agent");
    const to = endpoint(target.member.id, target.member.name, target.member.role);
    const sent = receipt({ id, from: { id: self.id, name: self.name, role: self.role }, text, mode, sentAt: Date.now() }, from, to, "started", []);
    return target.root?.kind === "prime" ? { ...sent, host: target.root.box } : sent;
  }

  // ---- agent_observe.

  private async messagesOf(harness: Harness, conversation: number): Promise<Message[]> {
    const conv = await harness.conversation(conversation as ConversationId, context);
    if (!conv) return [];
    const view = await conv.context(context);
    return view.messages.filter(m => m.role !== "system") as Message[];
  }

  /**
   * A conversation's context summary for its row. It reads the newest entry's id, one indexed read, and derives the context again only when
   * that id moved since the kept summary: on 11-23 the context reads of 1,154 open roots took 2.0 s of one list_agents.
   */
  private async summary(threadId: string, harness: Harness, conversation: number): Promise<ContextSummary> {
    const conv = await harness.conversation(conversation as ConversationId, context);
    if (!conv) return summaryOf([]);
    const key = `${threadId}:${conversation}`;
    const tail = (await conv.entries({ order: "descending" }, 1, undefined, context)).items[0]?.id;
    const kept = this.summaries.get(key);
    if (kept && kept.tail === tail) return kept.summary;
    const summary = summaryOf(await this.messagesOf(harness, conversation));
    if (tail !== undefined) this.summaries.set(key, { tail, summary });
    return summary;
  }

  /**
   * Another pi-host root as `agent_observe` reads it, or undefined for any other member. `open` lets a closed thread file be opened to read
   * it, which only a lookup of that one member does.
   */
  private async rootView(thread: RlmThread, known: Known, open: boolean): Promise<PiRootView | undefined> {
    return known.root?.kind === "pi" && thread.observeRoot ? thread.observeRoot(known.root.id, open) : undefined;
  }

  /** One member's row; another pi-host root's is read from `view`, its listing row without one. */
  private async agentRow(thread: RlmThread, known: Known, isCurrent: boolean, rel?: Relationship, view?: PiRootView): Promise<Record<string, unknown>> {
    const m = known.member;
    const base = {
      sessionId: m.id, sessionName: m.name, runtimeKind: m.role === "child" ? "subagent" : "top-level", isCurrent, isCompacting: false, attachedClients: 0,
      ...(m.parentId ? { parentActiveSessionId: m.parentId, parentSessionId: m.parentId } : {}),
      ...(rel ? { relationship: rel } : {}),
    };
    // A Prime root's row comes from its listing; its messages are not read here (a Prime transcript lives on its own box).
    if (known.root?.kind === "prime") {
      const root = known.root;
      return { ...(root.activeId ? { activeSessionId: root.activeId } : {}), ...base, kind: "prime", host: root.box, status: root.status, isStreaming: root.status === "running", queuedCount: 0,
        isSessionActive: true };
    }
    if (known.thread !== thread.id || known.conversation === undefined) {
      if (view) {
        return {
          activeSessionId: m.id, ...base, kind: "pi", cwd: view.cwd, status: view.status, activity: view.running ? "model" : "idle", isStreaming: view.running, queuedCount: 0, isSessionActive: true,
          ...messageFields(await this.summary(known.thread, view.harness, ROOT_CONVERSATION_ID)), children: view.children, ...(view.turnQueue === undefined ? {} : { turnQueue: view.turnQueue }),
        };
      }
      return { ...base, kind: "pi", status: known.root?.status ?? "inactive", isStreaming: known.root?.status === "running", queuedCount: 0, isSessionActive: false };
    }
    const harness = this.harnessOf(thread);
    const running = Boolean((await harness.snapshot(LiveDoc, known.conversation as ConversationId, context))?.run);
    const summary = await this.summary(thread.id, harness, known.conversation);
    const doc = known.conversation === ROOT_CONVERSATION_ID ? undefined : await harness.snapshot(RlmChildDoc, known.conversation as ConversationId, context);
    return {
      activeSessionId: m.id, ...base, cwd: thread.cwd, status: running ? "running" : "idle", activity: running ? "model" : "idle", isStreaming: running,
      queuedCount: 0, isSessionActive: true,
      ...(rel === "child" && doc ? { repliedSinceTask: doc.repliedAt >= doc.createdAt && doc.repliedAt > 0 } : {}),
      ...messageFields(summary, doc?.task),
    };
  }

  /** A listing's row of one member; a root whose file closed while the listing gave the loop a turn gets a closed root's row, as a later listing would. */
  private async listedRow(thread: RlmThread, known: Known, rel: Relationship): Promise<Record<string, unknown>> {
    try {
      return await this.agentRow(thread, known, false, rel, await this.rootView(thread, known, false));
    } catch (error) {
      if (known.root?.kind !== "pi" || (await this.rootView(thread, known, false))) throw error;
      return this.agentRow(thread, known, false, rel);
    }
  }

  private async listAgents(slot: Slot): Promise<Record<string, unknown>> {
    const { all, missing } = await this.members(slot.thread, slot.conversation === ROOT_CONVERSATION_ID);
    const self = all.find(m => m.thread === slot.thread.id && m.conversation === slot.conversation);
    if (!self) throw new Error("agent observation is not available in this conversation");
    const members = family(self.member, all).filter(m => !unlisted(m.item));
    const current = await this.agentRow(slot.thread, self, true);
    const agents: Record<string, unknown>[] = [];
    const next = loopSlices();
    for (const m of members) {
      await next();
      agents.push(await this.listedRow(slot.thread, m.item, m.relationship));
    }
    return { current, agents, ...(missing ? { missing } : {}) };
  }

  private async resolve(slot: Slot, target: string): Promise<{ known: Known; rel?: Relationship; isCurrent: boolean }> {
    const { all } = await this.members(slot.thread, slot.conversation === ROOT_CONVERSATION_ID);
    const self = all.find(m => m.thread === slot.thread.id && m.conversation === slot.conversation)!;
    const wanted = target.trim();
    if (wanted === self.member.id || wanted === self.member.name) return { known: self, isCurrent: true };
    const members = family(self.member, all);
    const exact = members.filter(m => m.item.member.id === wanted || (m.item.member.name === wanted && !unlisted(m.item)));
    // The id suffix a child's agent id ends in (`<thread>:<conversation>`) stays a match for pi-host's own agents only (owner rule c149).
    const hits = exact.length > 0 ? exact : members.filter(m => m.item.root?.kind !== "prime" && wanted.length >= 4 && m.item.member.id.endsWith(wanted));
    if (hits.length === 1) return { known: hits[0]!.item, rel: hits[0]!.relationship, isCurrent: false };
    if (hits.length > 1) throw new Error(`agent selector ${JSON.stringify(target)} is ambiguous: it names ${hits.map(m => described(m.item)).join(" and ")}`);
    if (all.some(m => m.member.id === wanted || (m.member.name === wanted && !unlisted(m)))) throw new Error("Agent reach is limited to parent, siblings, and children");
    throw new Error(`No agent matches ${JSON.stringify(target)}`);
  }

  private async recent(slot: Slot, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const bounded = (value: unknown, fallback: number, min: number, max: number, name: string): number => {
      const n = value ?? fallback;
      if (typeof n !== "number" || !Number.isInteger(n)) throw new Error(`${name} must be an integer`);
      if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`);
      return n;
    };
    const limit = bounded(payload.limit, 8, 1, 50, "agent_observe limit");
    const maxChars = bounded(payload.max_chars, 800, 80, 2000, "agent_observe max_chars");
    const { known, rel, isCurrent } = await this.resolve(slot, String(payload.target ?? ""));
    const view = await this.rootView(slot.thread, known, true);
    const messages = known.thread === slot.thread.id && known.conversation !== undefined ? await this.messagesOf(this.harnessOf(slot.thread), known.conversation)
      : view ? await this.messagesOf(view.harness, ROOT_CONVERSATION_ID) : [];
    const start = Math.max(0, messages.length - limit);
    return {
      agent: await this.agentRow(slot.thread, known, isCurrent, rel, view),
      messages: messages.slice(start).map((m, i) => previewOf(m as never, start + i, maxChars)),
      limit, maxChars, truncated: start > 0,
    };
  }
}

/**
 * The title an rlm child goes by in the thread's tree: its spawn name, or its task's gist for a child named by its task's first line; undefined
 * for a conversation that is no rlm child.
 */
export async function rlmChildName(harness: Harness, conversation: ConversationId, ctx: Context = context): Promise<string | undefined> {
  const doc = await harness.snapshot(RlmChildDoc, conversation, ctx);
  return doc?.id ? childTitle(doc.name, doc.task) : undefined;
}
