/**
 * The one seam between the chat server and pi-host. Every host call goes through `Host`, which pi-host's socket (`pi-host.ts`) and the
 * fixture (`fixture.ts`) both implement. The shapes mirror pi-host's `durable_*` commands (packages/pi-host/src/durable/README.md).
 */
import type { RunStatus, TurnPlace } from "../../web/src/lib/api/types.ts";

export type ThreadStatus = "idle" | "running" | "sleeping" | "failed";

/**
 * A thread's or a job's run status as every screen and count reads it. `away` says the chat server has no link to the thread's box, so the
 * status is that box's last answer: a run that worked or slept then reads away, never working. On 11-29, with the Mac asleep since 06:13
 * KST, 5180 designer and its job showed working dots beside "Mac · away" and Hosts counted "1 working" on the offline box.
 */
export function statusOf(status: ThreadStatus, away: boolean): RunStatus {
  const run = status === "running" ? "working" : status;
  return away && (run === "working" || run === "sleeping") ? "away" : run;
}

export interface DurableThread {
  /** The box whose pi-host holds the thread; `MultiHost` sets it, and a host with one box leaves it out. */
  box?: string;
  id: string; name: string; provider: string; modelId: string; thinkingLevel: string; cwd: string;
  createdAt: number; updatedAt: number; wakeAt?: number; failed: boolean; archived: boolean; preview: string; children: number; status: ThreadStatus;
  /** pi-host's "retrying since HH:MM: <error kind>" (KST) while a run of the thread has retried a transient error past 5 minutes. */
  retrying?: string;
  /** While the row sleeps because its own turn waits for a model account: since when, read by the box's pi-host (turn-waits.ts `rowWait`). */
  accountWaitSince?: number;
}

export interface TreeNode {
  id: number; parent: number | null; ownerTask: number | null; name: string; depth: number; status: "idle" | "running"; model: string | null; createdAt: number | null;
  /** pi-host's "retrying since HH:MM: <error kind>" while this conversation's run has retried a transient error past 5 minutes. */
  retrying?: string;
  /** While this conversation's run waits for pi-pool, an account slot or its turn: since when (pi-host `pool-wait.ts`). Its job reads sleeping. */
  poolWaitSince?: number;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } }

export interface Message {
  role: "user" | "assistant" | "toolResult" | "system";
  content: string | ContentBlock[];
  timestamp?: number;
  provider?: string; model?: string; usage?: Usage; stopReason?: string; errorMessage?: string;
  toolCallId?: string; toolName?: string; isError?: boolean; details?: Record<string, unknown>;
}

export interface EntryRecord { id: number; conversationId: number; kind: string; model?: Message[]; data?: unknown; head?: number; byTaskId?: number }

export interface SubmissionRecord { id: number; conversationId: number; requestId?: string; type: string; status: string; entry?: number; answer?: number }

/** The agent events this server reads; pi-durable sends more, which pass through untyped. */
export type AgentEvent =
  | { type: "snapshot"; generation?: { message?: Message }; tools?: { toolCallId: string; toolName: string }[]; inbox?: unknown[] }
  | { type: "run_start" | "run_end"; inputs: number[] }
  | { type: "message_start"; message: Message }
  | { type: "message_update"; changes: ({ type: string; delta?: string; contentIndex: number; block?: ContentBlock } | { type: "message"; message: Message })[] }
  | { type: "message_end"; entry: EntryRecord }
  | { type: "entry_appended"; entry: EntryRecord }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; output?: { trimStart?: number; append?: string } | { set: string } }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; entry?: EntryRecord }
  | { type: "submission"; record: SubmissionRecord }
  | { type: "task_failed"; kind: string; message: string }
  | { type: "auto_retry_start"; attempt: number; at: number; errorMessage: string }
  | { type: "other"; [key: string]: unknown };

export type DurableEvent =
  | { type: "events"; conversation: number; events: AgentEvent[] }
  | { type: "conversation"; node: TreeNode }
  | { type: "status"; status: ThreadStatus; wakeAt?: number }
  | { type: "doc"; conversation: number; name: string; value: unknown }
  | { type: "closed"; reason: string };

/** One entry search found, as search.ts builds its hit from an index document. */
export interface SearchHit { thread: string; conversation: number; entryId: number; kind: string; author: string; at: number; snippet: string; text?: string }
export interface Ticket { session: string; tree: string; place: TurnPlace }
export interface Submitted {
  submission: number; requestId?: string; status: string; ticket?: Ticket | null;
  /** With `ownerTurn`: whether pi-pool marked the run as the owner's, and how many runs it put it ahead of. */
  owner?: { state: "marked" | "off" | "failed"; ahead?: number };
}

export interface SubmitInput {
  conversation?: number; text?: string; images?: { data: string; mimeType: string }[]; requestId?: string;
  whenBusy?: "steer" | "followUp" | "reject"; entry?: { kind: "agent.message"; data: { from: string; via?: string } };
  /** The owner's own input: pi-host marks the run with `pi-pool owner-turn`, so it starts at once. */
  ownerTurn?: boolean;
}

/**
 * pi-host's answer to a `whenBusy: "reject"` input while the conversation runs a turn or waits for its slot (pi-durable's `ConversationBusy`,
 * "Conversation 1 is busy"): nothing was written and nothing waits in the queue (packages/pi-host test/durable/busy-reject.test.ts).
 */
export const isBusy = (error: unknown): boolean => error instanceof Error && /\bConversation \d+ is busy\b/.test(error.message);

/** `thread` is the new thread's uuid: a create sent again with it answers the thread the first one made instead of making another. */
/** A job conversation's model, as `provider/id`, and thinking level after `setJob`. */
export interface JobModel { model: string | null; thinkingLevel: string | null }
export interface CreateOptions { thread?: string; name?: string; model?: string; thinkingLevel?: string; cwd?: string; box?: string }

export type Ping = ({ ok: true; version: string } | { ok: false; error: string }) & { boxes?: Record<string, { ok: true; version: string } | { ok: false; error: string }> };

/**
 * A call to a box the chat server has no live link to (`RelayHost`). It fails at once, so a delivery waits as "queued, <box> is offline"
 * instead of a retry loop, and goes when the box's link comes back.
 */
export class HostAway extends Error {
  constructor(readonly box: string, readonly since: number) {
    super(`${box} is offline`);
  }
}

export const isHostAway = (error: unknown): error is HostAway => error instanceof HostAway;

/**
 * One `durable_entries` page: `before` and `after` are exclusive entry ids. `lean` asks pi-host for the page form (packages/pi-host
 * src/durable/lean.ts), without image data and with tool output cut at 4000 characters; a pi-host from before 11-03 sends whole entries.
 */
export interface EntriesQuery { conversation?: number; before?: number; after?: number; limit?: number; lean?: boolean }

/**
 * One `durable_threads` answer to a cursor (packages/pi-host durable `listSince`): the rows changed since the cursor and the ids that left the
 * list, or every row with `full`. A pi-host from before 11-24 ignores the cursor and sends every row with no cursor, which reads as full.
 */
export interface ThreadPage { threads: DurableThread[]; removed: string[]; cursor: string | null; full: boolean }

/** A `durable_threads` answer to a call that sent `cursor`, as a `ThreadPage`. */
export function threadPageOf(data: unknown): ThreadPage {
  const answer = data as { threads: DurableThread[]; removed?: string[]; cursor?: string; full?: boolean };
  const cursor = typeof answer.cursor === "string" ? answer.cursor : null;
  return { threads: answer.threads, removed: answer.removed ?? [], cursor, full: cursor === null || answer.full !== false };
}

/** One prompt on the box's account pool outside any thread: pi-host's `durable_complete` (packages/pi-host src/durable/complete.ts). */
export interface CompleteRequest { prompt: string; system?: string; model?: string; maxTokens?: number; thinking?: string; timeoutMs?: number }
export interface CompleteAnswer { text: string; model: string; ms: number; usage?: { input: number; output: number; cost: number } }
/** How long a `durable_complete` call waits past the request's own timeout, which pi-host ends the model call at. */
export const completeCallMs = (request: CompleteRequest): number => (request.timeoutMs ?? 120_000) + 15_000;

export interface Host {
  readonly name: string;
  /** One model reply to one prompt; a host without a model pool leaves it out. */
  complete?(request: CompleteRequest): Promise<CompleteAnswer>;
  threads(opts?: { archived?: boolean }): Promise<DurableThread[]>;
  /** Every thread, archived ones too, as the rows changed since `cursor` (null for a first read); a host without it answers `threads()`. */
  threadPage?(cursor: string | null): Promise<ThreadPage>;
  /** `box` names the box to make the thread on, for a host over several boxes (`MultiHost`); a host with one box ignores it. */
  create(opts: CreateOptions): Promise<DurableThread>;
  submit(thread: string, input: SubmitInput): Promise<Submitted>;
  /** The conversation's run in pi-pool's turn queue now, or null when it has none. */
  ticket(thread: string, conversation?: number): Promise<Ticket | null>;
  abort(thread: string, conversation?: number): Promise<void>;
  /** Resolves once the submission is done or unanswered; `answer` is the entry that answered it. */
  wait(thread: string, submission: number): Promise<SubmissionRecord>;
  tree(thread: string): Promise<TreeNode[]>;
  /** Newest first with `before`, oldest first with `after`. */
  entries(thread: string, opts: EntriesQuery): Promise<{ entries: EntryRecord[]; more: boolean }>;
  watch(thread: string, opts: { conversation?: number; fromEntry?: number }, sink: (event: DurableEvent) => void): Promise<() => Promise<void>>;
  docGet(thread: string, name: string): Promise<unknown>;
  /**
   * `newerOnly`: pi-host keeps the doc it holds when that doc's `rev` is above `value.rev`, so a board put that lands late never replaces a
   * later board (packages/pi-host durable `docPut`). A pi-host from before it writes anyway.
   */
  docPut(thread: string, name: string, value: unknown, opts?: { newerOnly?: boolean }): Promise<void>;
  /** `cwd` moves the thread: pi-host runs its next request's tools, prompt and kernels there. */
  set(thread: string, patch: { name?: string; model?: string; thinkingLevel?: string; archived?: boolean; cwd?: string }): Promise<DurableThread>;
  /** Sets one job conversation's model or thinking level from its next request on; the thread's root and other jobs keep theirs. */
  setJob(thread: string, conversation: number, patch: { model?: string; thinkingLevel?: string }): Promise<JobModel>;
  /** True while the host answers; a host over several boxes adds each box's answer. */
  ping(): Promise<Ping>;
  close(): Promise<void>;
}
