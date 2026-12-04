/**
 * A Prime browser chat's own extension (legacy/prime/user-history/extension/index.ts, the user-history extension every Prime chat loads)
 * running in a durable thread's root conversation, through the adapter in `pi-extensions.ts`.
 *
 * pi-host loads the extension once, as a chat: the flags `chat` and `owner-thread` are set, so its `session_start` handler marks the session
 * a chat and registers what a Prime chat gets, in Prime's order: `search_history`, `chat_board`, `tell_owner`, `correction_add` and
 * `poteto_mode`. Each becomes a pi-durable tool with the name, description and parameters the extension registered. Their promptGuidelines
 * (the chat brief and the poteto-mode line) are already in the `guidance` section `prime-prompt.ts` builds with Prime's builder, so they
 * are not added again. Its context hook's turn wrappers run as a `beforeRequest` hook, with Prime's own functions.
 *
 * Where a tool's store differs in the new chat, its binding runs the same Prime functions against that store:
 *
 * | Tool | Runs | Store | Replay |
 * |---|---|---|---|
 * | `search_history` | the extension's execute | pi-history's socket, as in Prime | safe: it only reads |
 * | `chat_board` | Prime's ops parse, flags, `chatCheckIn`, `checkInLine`, `renderOpenPlan`, `boardRevLine`, `agentLines` | apps/chat's board, check-in and agents API for this thread (`chat-app.ts`), never the legacy `browser-chat/boards` | unsafe: a rerun would apply the ops twice |
 * | `tell_owner` | Prime's live guard (`liveGuard`: `tellTurn`, `tellOwner`, `askedTodos`) over the thread's messages | apps/chat's board for the asked todos, its For you list for other chats' asks; the message itself is the call's `text`, which apps/chat draws as the bubble | safe: nothing leaves the thread |
 * | `correction_add` | the extension's execute; a test agent's `ownCorrection` | the shared ledger Prime chats write (`AGENT_CHAT_SHARED_DIR`, else `<agentDir>/browser-chat`), or the chat host's corrections route, as Prime; a test agent's own copy (`own-ledger.ts`) | unsafe: a rerun could add the correction twice |
 * | `poteto_mode` | the extension's execute | none | safe |
 *
 * In a DM comm thread's root, a final answer with text on the owner's turn, with no post and no hand-over, queues Prime's note for his
 * unanswered message as the next input (`comm-reply.ts`), since the room shows only what a speaking call posts.
 *
 * Skipped, with the reason:
 * - The `[corrections]` block of the context hook (`deliverCorrections`): `prime-prompt.ts` sends the same `ledgerPrompt` text as its
 *   pinned `corrections` section, so it would be there twice.
 * - The first context hook (Prime's notice rewording for cancelled and parked rlm children, and the image fitter): a durable thread has no
 *   rlm child notices, and pi-durable's `read` already fits images to the model.
 * - `before_provider_request` (prompt capture, parent labels), `tool_call` and `tool_result` (ipython code rewrites, job registry, load-wait
 *   notes, moved-session block), `before_agent_start` and `session_compact`: they act on the `ipython` REPL, Prime's job registry, Prime
 *   session files or the legacy chat service, none of which a durable thread has. The pinned brief is the `guidance` section's pin.
 * - `job_reply`: the extension registers it only for a session whose parent is a Prime chat session file; a subagent's child conversation
 *   gets its guideline from `prime-prompt.ts`, and no chat tool.
 * - Commands (`what-did-i-say`, `agent-chat`): they open the legacy chat.
 * - The `[correction check]` line: the legacy chat server adds it to an owner message (chats.ts `correctionStep`), not the extension.
 */
import type { Context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
  defineExtension, GenerationTask, hook, ROOT_CONVERSATION_ID, ToolTask, type ContextView, type ConversationId, type EntryRecord, type Extension, type Harness, type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { askedTodos, CHAT_BOARD_TOOL, type TellInput, type TellTurn, withMessageIds, withWakeNotes } from "../../../../legacy/prime/user-history/src/chat-guard.ts";
import { liveGuard } from "../../../../legacy/prime/user-history/src/chat-guard-live.ts";
import { agentLines } from "../../../../legacy/prime/user-history/src/chat-agents.ts";
import { chatCheckIn, checkInLine, parseChatCheckIn } from "../../../../legacy/prime/user-history/src/checkin-settings.ts";
import { planHasOpenStep } from "../../../../legacy/prime/user-history/src/checkin-steps.ts";
import { applyCorrection, CORRECTION_TOOL, correctionResult, parseCorrectionCall, parseLedger } from "../../../../legacy/prime/user-history/src/chat-corrections.ts";
import { PERSONA_TOOL } from "../../../../legacy/prime/user-history/src/chat-brief.ts";
import { boardRevLine, parseBoardOps, parseBoard, renderOpenPlan } from "../../../../legacy/prime/user-history/src/shared/chat-board.ts";
import { TELL_OWNER_TOOL } from "../../../../legacy/prime/user-history/src/shared/chat-feed.ts";
import { holdAskFlag } from "../../../../legacy/prime/user-history/src/shared/hold-ask.ts";
import { cautiousFlag } from "../../../../legacy/prime/user-history/src/shared/cautious-setting.ts";
import { laneHoldFlag } from "../../../../legacy/prime/user-history/src/shared/lane-hold.ts";
import { boardLimitFlag } from "../../../../legacy/prime/user-history/src/shared/reply-lint.ts";
import type { ChatBoard, PlanItem, ThreadMessage } from "../../../../legacy/prime/user-history/src/shared/types.ts";
import { SEARCH_HISTORY_TOOL } from "../../../pi-history/src/pi/index.ts";
import { threadAgent, type AgentRef } from "./agent-profile.ts";
import { COLD_MS, coldAt, leanHistory } from "./cache-shape.ts";
import { roundEndsTurn, TOLD, toldText } from "./turn-end.ts";
import { shipImages } from "./local-images.ts";
import { speak } from "./speak.ts";
import { ChatApp } from "./chat-app.ts";
import { CommHandedDoc } from "./comm.ts";
import { commPostRefusal, crammedResent, sourceResent, tableResent, turnAsked, turnAskedTable, turnStartedAt, type CommPostTurn } from "./comm-guard.ts";
import { unpostedReply, unpostedReplyRequest } from "./comm-reply.ts";
import { ROOM_LONG, ROOM_TELL_OWNER_DESCRIPTION, ROOM_TELL_OWNER_PARAMETERS, roomIdNote } from "./room-post.ts";
import { durableTool, loadPiExtension, piContext, type LoadedPiExtension, type PiSession, type PiTool, type PiToolResult } from "./pi-extensions.ts";
import { noteOpened } from "./shots-opened.ts";
import { ownLedger } from "./own-ledger.ts";

export const PRIME_CHAT_EXTENSION = "prime-chat";
/** The tools a durable chat thread offers from the extension, in the order a Prime chat's request lists them. */
export const PRIME_CHAT_TOOLS = [SEARCH_HISTORY_TOOL, CHAT_BOARD_TOOL, TELL_OWNER_TOOL, CORRECTION_TOOL, PERSONA_TOOL] as const;
/** The tools an agent speaks to people through: Prime's tell_owner, and send_message, which apps/chat draws the same way. */
export const SPEAKING_TOOLS: ReadonlySet<string> = new Set([TELL_OWNER_TOOL, "send_message"]);
/** tell_owner's answer when the message went out (chat-guard.ts TELL_OWNER_DONE). */
export { TELL_OWNER_TOOL };

/** Only the name, so a subagent's child conversation can drop the extension without importing it. */
export const PrimeChatName: Extension = defineExtension({ name: PRIME_CHAT_EXTENSION });

export interface PrimeChat {
  readonly loaded: LoadedPiExtension;
  readonly tools: readonly PiTool[];
  readonly agentDir: string;
  /** The data dir the extension was given: the shared one whose ledger correction_add writes. */
  readonly dataDir: string;
  readonly app: ChatApp;
}

export interface PrimeChatOptions {
  agentDir: string;
  /** Where correction_add writes: default AGENT_CHAT_SHARED_DIR, else AGENT_CHAT_DATA_DIR, else `<agentDir>/browser-chat`, the ledger Prime chats share. */
  dataDir?: string;
  app?: ChatApp;
  /** The extension's factory; default the user-history extension. */
  factory?: (pi: never) => unknown;
  log?: (line: string) => void;
}

/** The ledger's folder a durable chat shares with Prime's chats: the live chat's data dir, which pi-host's unit names AGENT_CHAT_SHARED_DIR. */
export function sharedChatDir(agentDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.AGENT_CHAT_SHARED_DIR || env.AGENT_CHAT_DATA_DIR || join(agentDir, "browser-chat");
}

/** Loads the user-history extension as a chat once per process, so every thread gets its tools as a Prime chat's session_start leaves them. */
export async function loadPrimeChat(options: PrimeChatOptions): Promise<PrimeChat> {
  const dataDir = options.dataDir ?? sharedChatDir(options.agentDir);
  const factory = options.factory ?? (await import("../../../../legacy/prime/user-history/extension/index.ts")).default;
  const loaded = await loadPiExtension(factory as (pi: never) => unknown, {
    flags: { chat: true, "owner-thread": true, "agent-chat-data-dir": dataDir },
    ...(options.log ? { log: options.log } : {}),
  });
  const session: PiSession = { id: "pi-host-durable-chat", cwd: options.agentDir, depth: 0, entries: () => [] };
  await loaded.emit("session_start", { type: "session_start", reason: "startup" }, piContext(session));
  const tools = PRIME_CHAT_TOOLS.flatMap(name => {
    const tool = loaded.tools.get(name);
    if (!tool) options.log?.(`prime chat: the extension registered no ${name}`);
    return tool ? [tool] : [];
  });
  return { loaded, tools, agentDir: options.agentDir, dataDir, app: options.app ?? new ChatApp() };
}

// ---------------------------------------------------------------------------------------------------------------------------
// A durable conversation as Prime's messages.

/**
 * Who an input is from, as Prime's chat reads it: the owner's text, a custom message (another sender's `agent_message`, or the custom type an
 * imported Prime message had), or neither, such as a compaction summary.
 */
type Origin = "owner" | { customType: string } | "other";

const AGENT_MESSAGE = "agent_message";
function originOf(entry: EntryRecord): Origin {
  if (entry.kind === "pi.user") return "owner";
  if (entry.kind === "agent.message") return (entry.data as { from?: unknown } | undefined)?.from === "owner" ? "owner" : { customType: AGENT_MESSAGE };
  const customType = (entry.data as { customType?: unknown } | undefined)?.customType;
  if (entry.kind === "prime.custom" && typeof customType === "string") return { customType };
  return "other";
}

const textOf = (content: unknown): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.flatMap(part => (part?.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n") : "";
const keyOf = (message: { timestamp?: unknown; content?: unknown }): string => `${String(message.timestamp)}\0${textOf(message.content).slice(0, 200)}`;

/** The origin of each user message of a context view, by its time and text. */
function origins(view: ContextView): Map<string, Origin> {
  const out = new Map<string, Origin>();
  view.entries.forEach((entry, index) => {
    for (const message of view.contributions[index] ?? []) if (message.role === "user") out.set(keyOf(message), originOf(entry));
  });
  return out;
}

const OTHER_ROLE = "pi-host-other";

/** A user message as Prime holds it: the owner's stays a user message, another sender's is a custom message, and a summary is neither. */
function toPrime<M extends { role: string }>(message: M, origin: Origin | undefined): M {
  if (message.role !== "user" || origin === undefined || origin === "owner") return message;
  return origin === "other" ? { ...message, role: OTHER_ROLE } : { ...message, role: "custom", customType: origin.customType };
}
function fromPrime(message: { role: string; customType?: unknown }): Message {
  if (message.role === "custom") {
    const { customType: _drop, ...rest } = message;
    return { ...rest, role: "user" } as Message;
  }
  return (message.role === OTHER_ROLE ? { ...message, role: "user" } : message) as Message;
}

/**
 * The line after an input the owner did not send, in a thread whose tool list has tell_owner. It names the four `why` values tell_owner's own
 * text defines and its guard asks for there. Prime's note (`WAKE_NOTE`, 119 words) was written for the Prime chat page, and two of its lines
 * are wrong in a room: "or a few words on what you changed", where the role text ends every turn with no text, and "His page shows only your
 * first sentence", a page no room has.
 *
 * In the 14 days to 20:30Z 11-29, 1,446 turns of 89 comm threads started with such an input. 166 of them called tell_owner, 273 of the 274 calls set
 * one of the four values with `about`, and 9 calls broke a rule of the note (an update, no why, news he had, work still going), each stopped
 * by the guard. 77% of those turns ended with text, against 73% of the owner's turns, which get no note. Counts:
 * `python3 ~/work/p467-wrappers/measure_comm.py`.
 */
export const ROOM_WAKE_NOTE = "[not from the owner: call tell_owner only with why done, answer, decision or blocker, and about set. End the turn with no text.]";

/**
 * An input stamped before this time keeps Prime's note until its thread's first cold request after it (`lapsedSince`), so a context that
 * was sent before this code ran keeps its bytes and its cached prefix while the cache is warm (c41). The notes are added at each request, so
 * a new text on stored inputs would make the next request of every warm thread write its context again from the first such input: 2.34 M
 * tokens and $19.43 over the 24 threads warm on us-metal02 at 00:46Z 11-30 (`python3 ~/work/p467-wrappers/cutover_cost.py`). A cold request
 * writes its whole prefix anyway, so it moves the old inputs to the room's note at no extra cost. Prime's note names base-prompt lines that a
 * comm thread's prompt no longer has, and 83 of the 89 comm roots got their first input before this time (d10, 12-04). An earlier input
 * also leaves with its context's next compaction. Delete this constant and the branch that reads it once no thread's context holds an input
 * from before it.
 */
export const ROOM_WAKE_NOTE_FROM = Date.UTC(2026, 10, 30, 3, 0);

/**
 * Whether a request at `now` over `messages` comes at or after a cold request (`coldAt`) made at `from` or later: this one is cold, or an
 * assistant message stamped at `from` or later followed the one before it by COLD_MS or more. The answer reads only the transcript and the
 * clock, so once a cold request has turned it true, every later request finds that request's assistant message and keeps it true.
 */
export function lapsedSince(messages: readonly Message[], now: number, from: number): boolean {
  if (now >= from && coldAt(messages, now)) return true;
  let last: number | undefined;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (last !== undefined && message.timestamp >= from && message.timestamp - last >= COLD_MS) return true;
    last = message.timestamp;
  }
  return false;
}

type Shaped = { role: string; content?: unknown; timestamp?: unknown };

/**
 * A wake's note in a durable thread. `plain` is the message before Prime's `withWakeNotes` and `noted` after it, which is the same object
 * unless the message is a wake. A wake from before `ROOM_WAKE_NOTE_FROM` keeps Prime's note until the thread's cache has lapsed since then
 * (`lapsed`). Any other wake gets `ROOM_WAKE_NOTE` when the thread can call tell_owner and no note when it cannot, such as a work thread's root.
 */
function wakeNote<M extends Shaped>(plain: M, noted: M, speaks: boolean, lapsed: boolean): M {
  if (noted === plain || (!lapsed && typeof plain.timestamp === "number" && plain.timestamp < ROOM_WAKE_NOTE_FROM)) return noted;
  if (!speaks) return plain;
  const note = { type: "text", text: ROOM_WAKE_NOTE };
  return { ...plain, content: typeof plain.content === "string" ? [{ type: "text", text: plain.content }, note] : [...plain.content as unknown[], note] };
}

/**
 * The model's view with the turn wrappers: `[message id: ...]` after each owner message (Prime's `withMessageIds`, with the id alone as a room
 * reads it, `roomIdNote`) and a `[not from the owner: ...]` note after each wake Prime's `withWakeNotes` finds (`wakeNote`), the order Prime's
 * context hook applies them in. Whether the thread can call tell_owner is read from the tool list the messages carry. Each note depends only on
 * its own message and that list, so the cached prefix holds. Without a view of the entries, every user message counts as the owner's.
 */
export function withTurnWrappers(messages: readonly Message[], view: ContextView | undefined, now: number = Date.now()): Message[] {
  const by = view ? origins(view) : new Map<string, Origin>();
  const shaped: Shaped[] = messages.map(message => toPrime(message, by.get(keyOf(message))));
  const owned: Shaped[] = withMessageIds(shaped) ?? shaped;
  const speaks = getCurrentTools(messages as never).some(tool => tool.name === TELL_OWNER_TOOL);
  const lapsed = lapsedSince(messages, now, ROOM_WAKE_NOTE_FROM);
  const woken = (withWakeNotes(owned) ?? owned).map((noted, index) => wakeNote(owned[index]!, noted, speaks, lapsed));
  return woken.map(fromPrime).map(roomIds);
}

/** A user message with each Prime message id note as a room's (`roomIdNote`). */
function roomIds(message: Message): Message {
  if (message.role !== "user" || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(part => part.type === "text" ? { ...part, text: roomIdNote(part.text) } : part) };
}

/**
 * A tell_owner result as Prime's guard reads it: a post that went out answers `told the owner` alone, as Prime's own tell_owner does, so
 * its scans for posts that went out (chat-guard.ts `tellTurn`) still find one whose answer names the post (`speak.ts`).
 */
function toldAsPrime<M extends Message>(message: M): M {
  if (message.role !== "toolResult" || message.toolName !== TELL_OWNER_TOOL || message.isError) return message;
  const said = message.content.map(part => (part.type === "text" ? part.text : "")).join("");
  return said !== TOLD && toldText(said) ? { ...message, content: [{ type: "text", text: TOLD }] } : message;
}

/** The conversation as Prime's session branch reads to tell_owner's guard, up to and with the assistant message that made `callId`. */
export function threadMessages(view: ContextView, callId?: string): ThreadMessage[] {
  const out: ThreadMessage[] = [];
  for (const [index, entry] of view.entries.entries()) {
    for (const message of view.contributions[index] ?? []) {
      if (message.role === "system") continue;
      const shaped: { role: string } = toPrime(toldAsPrime(message), message.role === "user" ? originOf(entry) : undefined);
      if (shaped.role === OTHER_ROLE) continue;
      out.push(shaped as unknown as ThreadMessage);
      if (callId && message.role === "assistant" && message.content.some(part => part.type === "toolCall" && part.id === callId)) return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------
// The extension of one thread.

export interface ChatThread {
  id: string;
  name: () => string;
  file: string;
  cwd: string;
  /** The thread's Harness once open; the hook and tell_owner read the conversation's entries through it. */
  harness: () => Harness | undefined;
  /** Queues an input on the root as the owner's follow-up, once per request id (`DurableThreads.submit`). */
  submit?: (text: string, requestId: string) => Promise<unknown>;
  /** The thread's `chat.board` document, read when the chat server does not answer. */
  boardDoc?: () => Promise<unknown>;
  log?: (line: string) => void;
}

async function contextOf(thread: ChatThread, conversation: ConversationId, context: Context): Promise<ContextView | undefined> {
  const harness = thread.harness();
  if (!harness) return undefined;
  return (await harness.conversation(conversation, context))?.context(context);
}

const text = (lines: readonly string[]): PiToolResult => ({ content: [{ type: "text", text: lines.join("\n") }] });

/** Every step's job field, for Prime's limit-claim flag, which leaves job names out of what reads as a claim. */
function jobNamesOf(board: ChatBoard | null): string[] {
  const names = new Set<string>();
  const walk = (items: readonly PlanItem[]) => { for (const item of items) { if (item.job?.trim()) names.add(item.job.trim()); walk(item.children); } };
  walk(board?.plan ?? []);
  return [...names];
}

/** chat_board as Prime's runs it (extension/index.ts `boardTool`), on apps/chat's board, check-in and agents for this thread. */
async function chatBoard(chat: PrimeChat, thread: ChatThread, params: unknown, signal: AbortSignal | undefined): Promise<PiToolResult> {
  const input = (params ?? {}) as { ops?: unknown; check_in?: unknown };
  const raw = input.ops ?? [];
  const writes = Array.isArray(raw) && raw.length > 0;
  const change = input.check_in === undefined ? undefined : parseChatCheckIn(input.check_in);
  // Prime's parse refuses a bad op before anything is written, with its own words.
  const ops = parseBoardOps(raw);
  const now = Date.now();
  let board: ChatBoard | null;
  let summaries: string[] = [];
  if (writes) {
    ({ board, summaries } = await chat.app.apply(thread.id, raw, signal));
    const flags = [boardLimitFlag(ops) && boardLimitFlag(ops, jobNamesOf(board)), laneHoldFlag(ops), holdAskFlag(ops), cautiousFlag(ops)].filter((flag): flag is string => flag !== null);
    summaries = [...summaries, ...flags];
  } else {
    board = await chat.app.board(thread.id, signal).catch(async error => {
      const doc = await thread.boardDoc?.().catch(() => null);
      if (doc === undefined) throw error;
      return doc ? parseBoard(doc) : null;
    });
  }
  const settings = chat.app.checkInSettings(signal);
  const changed = change ? [await chatCheckIn(settings, thread.id, change, now)] : [];
  const checkIn = await settings.get(thread.id).then(setting => checkInLine(setting, now, planHasOpenStep(board)), () => undefined);
  if (writes && board) return text([...changed, ...summaries, boardRevLine(board)]);
  const agents = agentLines(await chat.app.agents(thread.id, signal).catch(() => []), now);
  return text([...changed, renderOpenPlan(board, thread.id, checkIn), ...agents]);
}

/**
 * In a comm thread's root, the speaking call's text and its turn (`comm-guard.ts`). Undefined in any other thread or conversation, and when
 * the role, the turn or the hand-over cannot be read, so a read failure lets the post through as before.
 */
async function commTurn(chat: PrimeChat, thread: ChatThread, call: { id: string; arguments?: unknown }, conversation: ConversationId, context: Context): Promise<{ text: string; turn: CommPostTurn } | undefined> {
  const text = (call.arguments as { text?: unknown } | undefined)?.text;
  const harness = thread.harness();
  if (typeof text !== "string" || !harness || conversation !== ROOT_CONVERSATION_ID) return undefined;
  try {
    if ((await threadAgent(harness, context))?.role !== "comm") return undefined;
    const view = await contextOf(thread, conversation, context);
    if (!view) return undefined;
    const messages = threadMessages(view, call.id);
    const owner = (await liveGuard(chat.agentDir)).tellTurn(messages).owner;
    const handedAt = (await harness.snapshot(CommHandedDoc, ROOT_CONVERSATION_ID, context))?.at ?? 0;
    const startedAt = turnStartedAt(messages as never);
    const handed = handedAt > 0 && startedAt !== undefined && handedAt >= startedAt;
    return { text, turn: { owner, asked: turnAsked(messages as never), tableAsked: turnAskedTable(messages as never), tableResent: tableResent(messages as never, text), crammedResent: crammedResent(messages as never, text), sourceResent: sourceResent(messages as never, text), handed } };
  } catch {
    return undefined;
  }
}

/**
 * Notes an image file the root conversation read with the read tool in its agent's open log (`shots-opened.ts`), as `rlm.ts` notes one
 * that attach_image loaded. A read that fails notes nothing.
 */
export async function noteReadImage(thread: Pick<ChatThread, "id" | "cwd">, args: unknown, output: readonly { type: string }[] | undefined, agent: () => Promise<AgentRef | undefined>): Promise<void> {
  const path = (args as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string" || !(output ?? []).some(part => part.type === "image")) return;
  try {
    const ref = await agent();
    if (ref) noteOpened(ref.dir, { thread: thread.id, role: ref.role, paths: [resolve(thread.cwd, path.replace(/^~(?=\/)/, homedir()))] });
  } catch { /* no note for this read */ }
}

/**
 * In a DM comm thread's root, queues the note for a final answer the owner cannot see (`comm-reply.ts`) as the thread's next input. Nothing
 * in any other thread, room or conversation, in a thread that cannot submit, and when the turn or the hand-over cannot be read, so a read
 * failure ends the turn as before.
 */
async function queueUnpostedNote(thread: ChatThread, answer: { content: unknown }, api: { conversationId: ConversationId }, context: Context): Promise<void> {
  const harness = thread.harness();
  if (!harness || !thread.submit || api.conversationId !== ROOT_CONVERSATION_ID) return;
  try {
    const ref = await threadAgent(harness, context);
    if (ref?.role !== "comm" || !ref.room.startsWith("dm_")) return;
    const view = await contextOf(thread, api.conversationId, context);
    if (!view) return;
    const handedAt = (await harness.snapshot(CommHandedDoc, ROOT_CONVERSATION_ID, context))?.at ?? 0;
    const found = unpostedReply(threadMessages(view), answer, handedAt, SPEAKING_TOOLS);
    if (found) await thread.submit(found.note, unpostedReplyRequest(thread.id, found.ownerAt));
  } catch (error) {
    thread.log?.(`unposted reply check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** tell_owner as Prime's runs it (extension/index.ts), with the turn read from the thread and the asks from apps/chat's boards. */
async function tellOwner(chat: PrimeChat, thread: ChatThread, params: unknown, api: ToolExecutionApi, context: Context): Promise<PiToolResult> {
  const guard = await liveGuard(chat.agentDir);
  let turn: TellTurn = { owner: true, ownerIds: new Set() };
  try {
    const view = await contextOf(thread, api.conversationId, context);
    if (view) turn = guard.tellTurn(threadMessages(view, api.callId));
  } catch { /* read as an owner turn, so nothing is held */ }
  const asked = guard.askedTodos ?? askedTodos;
  if (!turn.owner) try {
    const why = (params as TellInput).why;
    const board = await chat.app.board(thread.id, context.abortSignal);
    if (board) turn = { ...turn, asked: asked(board.todos, turn.startedAt), plan: board.plan };
    if (why === "decision" || why === "blocker") turn = { ...turn, others: await chat.app.otherAsks((await threadAgent(api, context))?.agent ?? thread.id, context.abortSignal) };
  } catch { /* no board read, so no todo holds the message */ }
  // A room post's cap and note on length (`room-post.ts`), which a guard from before them leaves at a Prime chat's.
  const result = guard.tellOwner(params as TellInput, { ...turn, long: ROOM_LONG });
  if (result.kind === "refused") throw new Error(result.text);
  // An image the post embeds by path must show in the room, also from a thread on another box (`local-images.ts`).
  const blank = result.text === TOLD ? await shipImages(chat.app, thread.id, String((params as TellInput).text ?? ""), context.abortSignal) : undefined;
  if (blank) throw new Error(blank);
  // A post that goes out is posted now, after the read-before-send check, so the answer names it (`speak.ts`).
  const spoke = result.text === TOLD ? await speak(chat.app, thread.id, api.conversationId, api.callId, context.abortSignal) : undefined;
  if (spoke && "held" in spoke) throw new Error(spoke.held);
  // A c124 check that only advises on his own turn (chat-guard.ts `note`) puts its advice below the answer, which still reads as posted (`toldText`).
  const note = result.note ? `\n\n${result.note}` : "";
  return text([`${spoke ? `${TOLD}, posted as ${spoke.posted}.` : result.text}${note}`]);
}

/**
 * correction_add for a test agent: the record goes to the agent's own copy (`own-ledger.ts`), made at this first write if its fence has not
 * made it, and never to the owner's ledger or the file its driver named. Undefined for any other agent, whose call runs the extension's execute.
 */
async function ownCorrection(chat: PrimeChat, thread: ChatThread, params: unknown, api: ToolExecutionApi, context: Context): Promise<PiToolResult | undefined> {
  const agent = await threadAgent(api, context);
  if (!agent?.test) return undefined;
  const file = ownLedger(agent, join(chat.dataDir, "corrections.json"));
  const ledger = parseLedger(JSON.parse(readFileSync(file, "utf8")));
  const outcome = applyCorrection(ledger, parseCorrectionCall(params), { id: thread.id, name: thread.name().trim() }, new Date().toISOString());
  writeFileSync(file, JSON.stringify(ledger));
  // Nothing refines on this copy, so the answer leaves the service's refine out.
  return text([correctionResult(outcome, false)]);
}

const REPLAY: Record<string, "safe" | "unsafe"> = {
  [SEARCH_HISTORY_TOOL]: "safe", [CHAT_BOARD_TOOL]: "unsafe", [TELL_OWNER_TOOL]: "safe", [CORRECTION_TOOL]: "unsafe", [PERSONA_TOOL]: "safe",
};

/**
 * The extension's tools for one thread: the definitions it registered, each with its binding. tell_owner posts in an apps/chat room here, so
 * it gets the room's text (`room-post.ts`), which leaves how a post reads to the role text.
 */
export function primeChatTools(chat: PrimeChat, thread: ChatThread): ToolRegistration[] {
  const session = (): PiSession => ({ id: thread.id, name: thread.name(), file: thread.file, cwd: thread.cwd, depth: 0 });
  const roomTool = (tool: PiTool): PiTool => tool.name === TELL_OWNER_TOOL ? { ...tool, description: ROOM_TELL_OWNER_DESCRIPTION, parameters: ROOM_TELL_OWNER_PARAMETERS } : tool;
  return chat.tools.map(roomTool).map(tool => durableTool(tool, {
    replay: REPLAY[tool.name] ?? "unsafe",
    session,
    ...(tool.name === CHAT_BOARD_TOOL ? { execute: (params: unknown, _api: ToolExecutionApi, context: Context) => chatBoard(chat, thread, params, context.abortSignal) } : {}),
    ...(tool.name === TELL_OWNER_TOOL ? { execute: (params: unknown, api: ToolExecutionApi, context: Context) => tellOwner(chat, thread, params, api, context) } : {}),
    ...(tool.name === CORRECTION_TOOL ? {
      execute: async (params: unknown, api: ToolExecutionApi, context: Context) => await ownCorrection(chat, thread, params, api, context)
        ?? await tool.execute(api.callId, params, context.abortSignal, () => {}, piContext(session(), context.abortSignal)),
    } : {}),
  }));
}

/** The pi-durable extension a thread's root conversation selects: the chat's tools and the turn wrappers. */
export function primeChat(chat: PrimeChat, thread: ChatThread): Extension {
  return defineExtension({
    name: PRIME_CHAT_EXTENSION,
    tools: primeChatTools(chat, thread),
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (!SPEAKING_TOOLS.has(call.name)) return undefined;
        const comm = await commTurn(chat, thread, call, api.conversationId, context);
        const refused = comm && commPostRefusal(comm.text, comm.turn);
        return refused ? { block: refused } : undefined;
      },
      // A comm thread's post that went out in a round of posts and closing calls ends the turn with the round (`turn-end.ts`).
      afterTool: async (call, result, api, context) => {
        if (call.name === "read" && !result.isError && api.conversationId === ROOT_CONVERSATION_ID) await noteReadImage(thread, call.arguments, result.output, () => threadAgent(api, context));
        if (call.name !== TELL_OWNER_TOOL || result.isError || api.conversationId !== ROOT_CONVERSATION_ID) return undefined;
        if (!(result.output ?? []).some(part => part.type === "text" && toldText(part.text))) return undefined;
        if ((await threadAgent(api, context))?.role !== "comm") return undefined;
        const view = await contextOf(thread, api.conversationId, context).catch(() => undefined);
        return view && roundEndsTurn(view.messages, call.id) ? { ...result, control: { terminate: true } } : undefined;
      },
    }), hook(GenerationTask, {
      onYield: async (answer, api, context) => {
        await queueUnpostedNote(thread, answer, api, context);
        return undefined;
      },
      beforeRequest: async ({ messages }, api, context) => {
        if (api.conversationId !== ROOT_CONVERSATION_ID) return undefined;
        let view: ContextView | undefined;
        try {
          view = await contextOf(thread, api.conversationId, context);
        } catch (error) {
          thread.log?.(`turn wrappers read no entries: ${error instanceof Error ? error.message : String(error)}`);
        }
        const now = Date.now();
        const wrapped = withTurnWrappers(messages, view, now);
        // A comm thread's earlier turns lose what its next post never uses once the cache lapsed (`leanHistory`).
        return { messages: (await threadAgent(api, context))?.role === "comm" ? [...leanHistory(wrapped, now)] : wrapped };
      },
    })],
  });
}
