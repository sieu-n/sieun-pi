/**
 * Boards, For you, duties and check-ins, keyed by agent id (`ag_<slug>`), or by thread id for a root chat no agent holds yet; a thread id
 * of an agent's work thread or root job resolves to the agent. An agent's board is the `chat.board` document of its work thread's root
 * conversation in pi-host, changed through the board reducer copied from today's chat (web/src/lib/api/shared/chat-board.ts), because
 * pi-host's `chat_board` tool reads it there. Duties and the check-in clock live in a duties file per board (duties-db.ts), and their
 * helpers' files in the chat server's data dir under `agents/<agent id>/`.
 * A due duty or check-in starts a job filed under the agent, whose report reaches the work thread as an input from that job, and a due wake
 * reaches the thread that set it. Check-in jobs are server/check-in-job.ts, wakes server/wakes.ts.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { AgentSummary, BoardOp, BoardRow, BoardView, BoardWrite, ChatBoard, CheckInPatch, CheckInView, DutyAction, ForYouItem, PlanItem } from "../web/src/lib/api/types.ts";
import { applyBoardOp, BOARD_PREFIX, callRefs, emptyBoard, rewordedAsks, idsTop, needsGo, nextIds, parseBoard, parseBoardOps, stepGo } from "../web/src/lib/api/shared/chat-board.ts";
import { snoozed, waitingAsks } from "../web/src/lib/api/shared/snooze.ts";
import { newestAskFirst } from "../web/src/lib/api/shared/board-lists.ts";
import { boardDelta, boardKey, boardStep } from "../web/src/lib/api/shared/board-delta.ts";
import { CHECK_IN_DUTY_ID, KEPT_RUNS, due, morningTime, nextRun, nextRunAt, upsertDuty, worst, type Duty, type DutyRecords, type DutyRow, type DutyRun } from "../web/src/lib/api/shared/duty.ts";
import { cardRow, type DutyCardRow } from "../web/src/lib/api/shared/duty-card.ts";
import { clearHelper, dutyBrief, dutyJobName, helperRun, isDutyJobName, lightsMessage, relayed, runStamp, type HelperLaunch } from "./duty-run.ts";
import { fromOldFile, type OldDuty, type OldRun } from "./duty-convert.ts";
import type { ChatAgent } from "../web/src/lib/api/shared/types.ts";
import type { Agents } from "./agents.ts";
import { BOARD_PUSH_EVERY_MS, hostFolder, liveAppDir } from "./common-duties.ts";
import { AREA_READS_ENV } from "../scripts/duties/area-input.ts";
import { checkInDetail, checkInIdle, checkInJobBrief, checkInLights, checkInJobName, checkInPrecheck, checkInPrompt, datedName, planEveryMs, planHasOpenStep } from "./check-in-job.ts";
import { isHostAway, type DurableThread, type EntryRecord, type Host, type HostAway } from "./host/types.ts";
import { sentMessages, speaks } from "./timeline.ts";
import { readJson, type Store } from "./store.ts";
import type { BoardWriteStore } from "./board-writes-db.ts";
import type { DutyStore } from "./duties-db.ts";
import { retryWait, type Outbox } from "./outbox.ts";
import type { SearchSplit } from "./search-engine.ts";
import { yieldLoop, type Threads } from "./threads.ts";
import { StepOwners, type StuckShared } from "./step-owners.ts";
import { armWake, parseArm, startThreadWakes, wakeSession, wakeTarget, type BoxCheckRun, type ThreadWakeOptions, type Wake } from "./wakes.ts";
import type { WakeStore } from "./wakes-db.ts";
import type { AgentRecord } from "./agent-store.ts";
import type { LinkState } from "./host/relay-host.ts";
import { fenceBin, fenceCommand, fenceKeep, secretsReady, setupFence } from "../../../packages/pi-host/src/durable/fence.ts";
import { fenceNet } from "../../../packages/pi-host/src/durable/fence-net.ts";

// pi-host fence.ts runs net-init from this folder for a test agent's duty helper (`Boards.helperFence`).
fenceBin(resolve(import.meta.dirname, "../../../packages/pi-host/src/durable/fence-bin"));

/**
 * The files the Area review helper (common-duties.ts `areaReviewDuty`) loads, under the chat app folder its command names, with the two
 * package.json files that make them modules. A test agent away from sieun-pi finds the chat app's release folders absent in its fence (pi-host
 * fence.ts `Absent`, d60c6f1e1), so its Area review helper failed with "Cannot find module". Its helper's fence keeps these files alone,
 * read-only. area-review-fence.test.ts loads the helper in such a fence, so an import the helper gains fails there until it is listed here.
 */
export const AREA_REVIEW_FILES = [
  "package.json", "server/common-duties.ts", "server/usage-store.ts", "web/src/lib/api/shared/usage-range.ts",
  ...["area-input", "area-review", "job-models", "kernel-starts", "light", "main-module", "memory-ideal", "pool-429s", "public-emails", "role-holder", "unjudged-commands", "web-checks", "wiki-leftovers"].map(name => `scripts/duties/${name}.ts`),
  ...["package.json", "src/core/lock.ts", "src/core/memory-store.ts", "src/core/store.ts"].map(file => `../../packages/pi-harness/${file}`),
  // wiki-leftovers.ts maps a wiki path to disk with the engine's own mountRootOf (12-06, agent factory's c283 tidy job).
  "../wiki/package.json", "../wiki/src/lib/server/mount-root.ts",
];
fenceKeep(AREA_REVIEW_FILES.map(file => join(liveAppDir(), file)));

/**
 * The words after a test agent's helper fence that make its helper read the chat through this server at `chat`, as its fence shows no
 * chat.sqlite (scripts/duties/area-input.ts): on 12-03 chat.sqlite held a Langfuse secret key in a post.
 */
export const helperReads = (chat: string): string[] => ["/usr/bin/env", `${AREA_READS_ENV}=api`, `PI_HOST_CHAT_URL=${chat}`];

export const BOARD_DOC = "chat.board";

/**
 * The names of the jobs at work: each summary that works or has a pending wake (its `<thread>--<conversation>` in `waking`), and every summary
 * above it through `parent`. A job that is idle only because it waits on its own working subagents, or on a wake it or a subagent set, counts
 * as working: a duty brief once called such jobs "not working", and duty runs nearly started duplicate fix jobs (11-21, p155-fix on a check wake).
 * A job that worked when its box went away counts too, since its run has not ended.
 */
export function workingJobs(summaries: readonly AgentSummary[], waking: ReadonlySet<string>): Set<string> {
  const byId = new Map(summaries.map(a => [a.id, a]));
  const names = new Set<string>();
  const seen = new Set<string>();
  for (const summary of summaries) {
    if (summary.status !== "working" && summary.status !== "away" && !waking.has(wakeSession(summary.thread, summary.conversation))) continue;
    for (let at: AgentSummary | undefined = summary; at && !seen.has(at.id); at = at.parent ? byId.get(at.parent.id) : undefined) {
      seen.add(at.id);
      names.add(at.name);
    }
  }
  return names;
}

/**
 * `entries` before a send that still runs: a speaking call with no result in the newest entry that is not a tool result, as timeline.ts
 * `speakingCalls` reads an open call. A call with no result and later entries after it never ran, so it holds nothing back.
 */
export function settledEntries(entries: readonly EntryRecord[]): EntryRecord[] {
  const results = new Set(entries.flatMap(entry => entry.model?.[0]?.role === "toolResult" && entry.model[0].toolCallId ? [entry.model[0].toolCallId] : []));
  const last = entries.findLast(entry => entry.model?.[0]?.role !== "toolResult");
  const content = last?.model?.[0]?.role === "assistant" ? last.model[0].content : undefined;
  const open = Array.isArray(content) && content.some(block => speaks(block) && block.type === "toolCall" && !results.has(block.id));
  return open ? entries.filter(entry => entry.id < last!.id) : [...entries];
}

/**
 * The check-in is the common 3-hourly board push every agent has (c249, common-duties.ts): the owner, #sw-factory-build p234, "every 3 hour
 * push completing tasks in the TODO board". Prime's own chats keep their CHECK_IN_MS of 120 min (legacy/prime/user-history/src/checkin-settings.ts).
 */
const DEFAULT_CHECK_IN_MS = BOARD_PUSH_EVERY_MS;
/** Prime's CHECK_IN_RETRY_MS (chats.ts): a check-in whose job did not start tries again this soon, not a whole interval later. */
const CHECK_IN_RETRY_MS = 5 * 60_000;

/** A board's check-in setting, its last run, and the last check-in job it started, which a run skips behind while it works. */
interface CheckInState {
  everyMs: number; pausedUntil: number | "forever" | null; lastAt: number | null;
  /** `submission` is the job's first input and `reported` is set once its report went to the work thread (`reportCheckIn`). */
  job?: { id: string; name: string; submission?: number; reported?: true; archived?: true };
  /**
   * A check-in job that did not start yet, until a try lands (`runCheckIn`): `at` is the run whose request id its brief goes under, and
   * `job` the thread a failed try made, which the next try submits to instead of making another.
   */
  start?: { at: number; name: string; job?: { id: string } };
}
/**
 * A duty's helper at work, per duty id, from its launch until the save that records its run, so the next server process waits for it and
 * records the run after a restart (`resumeHelpers`). `job` is the duty job the run made, which a resumed run submits to again instead of
 * making a second one.
 */
export interface PendingHelper { at: number; trigger: DutyRun["trigger"]; launch: HelperLaunch; job?: { id: string; name: string }; rerunOf?: number }

/**
 * The `at` of the duty's newest run when that run could not reach its box (`DutyRun.away`) and the box's link has come up since: the runner
 * reruns the duty once for it. A rerun that finds the box away again is the newest run then, and waits for the next time the link comes up.
 * Until 12-05 nothing reran such a run: devops guy's d12 runs at 08:08 KST, the owner's Mac slept at all 8 runs from 11-28 to 12-04, and
 * its Mac light read "not measured" for a week, while 5180 designer's d1 read the Mac's numbers of 11-29 from then on.
 */
export function hostBackDue(runs: readonly DutyRun[], link: (box: string) => LinkState | undefined): number | undefined {
  const newest = runs.reduce<DutyRun | undefined>((last, run) => (!last || run.at > last.at ? run : last), undefined);
  if (!newest?.away) return undefined;
  const state = link(newest.away);
  return state?.state === "up" && state.since > newest.at ? newest.at : undefined;
}
/**
 * A board's duties file: its duties and their runs, the helpers at work, the run texts no job took yet and the check-in. `hidden` is when
 * the owner hid the board from All boards and the Board sidebar; it still opens by its link. `lastId` is the number of the highest duty id
 * the board ever gave, which a remove writes, so a new duty never takes a removed duty's id (`dutyIdFloor`).
 */
export interface DutyFile extends DutyRecords {
  pending?: Record<string, PendingHelper>; starts?: Record<string, DutyStart>; checkIn?: CheckInState;
  hidden?: number; lastId?: number;
}
/**
 * A run's text that no job took yet, per duty id, until a try lands (`startDutyJob`): pi-host refused the job's thread create or the
 * submit, as it does while it restarts for an install. `run` is the `at` of the run whose record names the job once the text landed, `job`
 * the thread it goes to, either one a failed try made or, with `steer`, the duty's last job that still works, and `retryAt` when the tick
 * tries again.
 */
export interface DutyStart { run: number; name: string; brief: string; cwd?: string; job?: { id: string; name: string }; steer?: true; failures: number; retryAt: number }

/** A duty's runs as its file keeps them: newest first, the newest `KEPT_RUNS`. */
const keepRuns = (runs: readonly DutyRun[]): DutyRun[] => [...runs].sort((a, b) => b.at - a.at).slice(0, KEPT_RUNS);

/** The wrapper an imported Prime duty's helper runs its command through, in the live release (`fromOldFile`). */
const LIGHTS_PATH = join(liveAppDir(), "scripts/duties/lights.mjs");

/** The highest duty id number a duties file names: in `lastId`, a duty, its runs or a helper at work. */
const dutyIdFloor = (file: DutyFile): number =>
  Math.max(file.lastId ?? 0, ...[...file.duties.map(duty => duty.id), ...Object.keys(file.runs ?? {}), ...Object.keys(file.pending ?? {})].map(id => Number(id.slice(1)) || 0));

/**
 * What a board change does to the two lists of every board: the chat's row in All boards and its asks in For you, or a null row and no
 * asks for a chat neither list shows, such as a walk's test agent. The page swaps them into its kept answers of GET /api/boards and GET
 * /api/for-you, so a board change needs no read of either: on 11-21 each change read both again, and his Board list waited 391 to 2,705 ms
 * behind 5 to 8 For you reads at a time (requests/2026-11-21.jsonl).
 */
export interface BoardLists { row: BoardRow | null; forYou: ForYouItem[] }

/**
 * Where the boards keep their records, in JSON files or chat.sqlite as APPS_CHAT_DB_KINDS says: the duties files, the board writes pi-host
 * has not taken and the wakes.
 */
export interface BoardsDb { duties: DutyStore; writes: BoardWriteStore; wakes: WakeStore }

export interface BoardEvents {
  /** `before` is the board kept before the change, null for a chat read for the first time. */
  board(chatId: string, board: ChatBoard, awaitingGo: string[], lists: BoardLists, before: ChatBoard | null): void;
  /** A chat's row in All boards after its duties file changed what the row shows, such as a check-in's next time or a duty's colour. */
  row(chatId: string, row: BoardRow): void;
  forYou(count: number): void;
  /** Open For you asks whose Remind me came due, which the page notifies about (notices.ts). */
  asksDue?(items: ForYouItem[], at: number): void;
  /** A chat's duty rows as their cards draw them, after a run starts or ends or a duty changes, so an open Duties card shows the new run without a reload. */
  duties(chatId: string, duties: DutyCardRow[]): void;
}

function walk(plan: readonly PlanItem[], visit: (item: PlanItem) => void): void {
  for (const item of plan) {
    visit(item);
    walk(item.children, visit);
  }
}

export function awaitingGo(board: ChatBoard | null): string[] {
  if (!board) return [];
  const out: string[] = [];
  walk(board.plan, item => {
    if (item.status !== "done" && item.status !== "dropped" && needsGo(item) && !stepGo(board, item)) out.push(item.id);
  });
  return out;
}

/** GET /steps' answer: the board's open steps, those nobody moves or holds, and the goals whose open steps are all such (`Boards.steps`). */
export type StepsView = { open: number; stuck: Pick<PlanItem, "id" | "text" | "status" | "job" | "waitFor" | "waitUntil">[]; gaps: Pick<PlanItem, "id" | "text">[] };

const BOARDS_CACHE = "boards";
const readFileSafe = (file: string): string => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

export class Boards {
  /** The boards kept, from pi-host, a doc event, a write, or the last run's file (`at` 0); a doc event or a write replaces one at once. */
  private readonly cache = new Map<string, { board: ChatBoard | null; at: number }>();
  /**
   * The chats whose kept board is pi-host's, read or written by this process. This server writes every board (`apply`, `importPrime`) and
   * pi-host's doc events bring the rest, so such a board is never read from pi-host again, and a write never waits on a read, which queues
   * behind pi-host's event loop as a put does (59 ms p50 and 379 ms p90 at box load 190 to 220 on 11-22, ~/work/p155-config).
   */
  private readonly loaded = new Set<string>();
  /** The one pi-host read in flight per chat, which every caller shares. */
  private readonly reading = new Map<string, Promise<ChatBoard | null>>();
  /**
   * Board writes answered but not yet in pi-host, by chat, kept in `db.writes` until their put lands (`putBoards`). A put waits behind
   * every command on pi-host's event loop: on 11-23 two of 100 walk writes waited 3,495 and 3,725 ms in the handler (p50 48.5 ms) while pi-host
   * reopened a session for a heartbeat and built 2,558 rows for an `agent_observe.list_agents()` (~/work/p231-slow-calls/p231-board-handler).
   */
  private readonly unput = new Map<string, ChatBoard>();
  /** The one put loop per chat, which writes its newest unput board until none is left. */
  private readonly putting = new Map<string, Promise<void>>();
  private putsStopped = false;
  /** Counts the For you count sends, so a count read before a later write never goes out after it. */
  private forYouSent = 0;
  private timer?: NodeJS.Timeout;
  /** Sends the For you count again when the soonest Remind me on an open todo comes due. */
  private snoozeTimer?: NodeJS.Timeout;
  /** Up to when the asks that came due were sent; a Remind me that falls due while the server is down sends none. */
  private dueSentTo = Date.now();
  private stopWakes?: () => void;
  /** Tells each chat what nobody owns on its board (server/step-owners.ts), on every tick. */
  readonly owners: StepOwners;

  /** This server's own base URL, which a duty job's brief names for the board. */
  selfUrl = "http://127.0.0.1:5184";
  /** The check of a thread's check wake when the thread runs on another box: that box's relay runs it. Undefined runs it here. */
  checkOn: (thread: string) => BoxCheckRun | undefined = () => undefined;
  /**
   * Settles once the box's link is up from a time later than `after`, the `since` of the HostAway the call got (RelayHost `upAfter`). A board
   * put that found its box away waits on it instead of a retry each 30 s: on 11-27 the put for ag_5180-designer failed 2,087 times while the
   * Mac was off the tailnet. Unset, the put retries on `retryWait`.
   */
  whenBoxUp?: (box: string, after: number) => Promise<void>;
  /** The link to a box this server relays to (MultiHost `link`), which `hostBackDue` reads; unset or undefined for a box it does not know. */
  boxLink?: (box: string) => LinkState | undefined;
  /** What a due wake's text becomes before it goes out, and what runs once it went out: Remind me's agent reminders (later-agents.ts). */
  wakeHooks?: Pick<ThreadWakeOptions, "expand" | "delivered">;
  /** The owner's post a message id names, as `<room>/p<n>`, read from thread `thread`'s rooms (app.ts); it throws for an id that names no post of his. */
  ownerPost?: (thread: string, message: string) => string;
  /** Where the owner's `[board]` line goes: the app's outbox, which keeps it on disk until pi-host takes it. */
  sends: Pick<Outbox, "submit"> = { submit: async (thread, input, after) => (await after, this.host.submit(thread, input)) };

  constructor(
    readonly host: Host,
    readonly store: Store,
    readonly threads: Threads,
    readonly agents: Agents,
    readonly db: BoardsDb,
    readonly events: BoardEvents,
    private readonly log: (line: string) => void = () => {},
  ) {
    // The boards of the last run, read again on first use, so For you and the sidebar count answer while pi-host starts.
    for (const [chat, board] of Object.entries(store.cache<Record<string, ChatBoard | null>>(BOARDS_CACHE, {}))) this.cache.set(chat, { board, at: 0 });
    // The writes the last process answered and had not put into pi-host yet; `start` puts them, and every read answers them meanwhile.
    for (const [chat, board] of db.writes.all()) {
      this.unput.set(chat, board);
      this.cache.set(chat, { board, at: Date.now() });
    }
    this.owners = new StepOwners(this, log);
  }

  /** Keeps a chat's board read or written now, and answers the one kept before it, which its board event's delta starts from. */
  private remember(chat: string, board: ChatBoard | null): ChatBoard | null {
    const before = this.cache.get(chat)?.board ?? null;
    const changed = JSON.stringify(before) !== JSON.stringify(board) || !this.cache.has(chat);
    this.cache.set(chat, { board, at: Date.now() });
    this.loaded.add(chat);
    if (changed) this.store.saveCache(BOARDS_CACHE, Object.fromEntries([...this.cache].map(([id, entry]) => [id, entry.board])));
    return before;
  }

  /** The board's key for an agent id, a DM room, or a thread id: the agent's id, else the root chat's thread id. */
  chatId(id: string): string {
    return this.agents.record(id)?.id ?? id;
  }

  /** The thread whose `chat.board` doc and inputs belong to a board key. */
  threadOf(chat: string): string {
    return this.agents.record(chat)?.workThread ?? chat;
  }

  nameOf(chat: string): string {
    return this.threads.agent(chat)?.name ?? this.agents.record(chat)?.name ?? this.threads.thread(chat)?.name ?? chat;
  }

  /**
   * The folder of a board's duties, their helpers' state and its check-in: `agents/<agent id>/`, or a root chat's `boards/<thread>/`. An agent
   * whose files the migration has not copied yet keeps reading and writing its old `boards/<thread>/` folder, so nothing it holds goes missing.
   */
  dir(chat: string): string {
    const record = this.agents.record(chat);
    if (!record) return join(this.store.dir, "boards", chat);
    const fresh = join(this.store.dir, "agents", record.id);
    const old = join(this.store.dir, "boards", record.workThread);
    return existsSync(fresh) || !existsSync(old) ? fresh : old;
  }

  /** The agents that are not archived, and the root chats no agent holds yet. */
  chats(): string[] {
    const agents = this.agents.list().filter(a => !(this.threads.thread(a.workThread)?.archived ?? a.archived)).map(a => a.id);
    return [...agents, ...this.agents.unrecorded(this.threads.threadsList()).map(t => t.id)];
  }

  async board(id: string): Promise<ChatBoard | null> {
    const chat = this.chatId(id);
    if (this.unput.has(chat)) return this.unput.get(chat)!;
    if (this.loaded.has(chat)) return this.cache.get(chat)?.board ?? null;
    return this.read(chat);
  }

  /**
   * The board kept for a list page, the last run's one with a read behind it until this process read it. A pi-host call waits behind every
   * command queued there, such as a search that takes seconds, so For you, the board index and the sidebar count wait on pi-host only for a
   * chat with no board kept at all.
   */
  private async known(chat: string): Promise<ChatBoard | null> {
    if (this.unput.has(chat)) return this.unput.get(chat)!;
    const cached = this.cache.get(chat);
    if (this.loaded.has(chat)) return cached?.board ?? null;
    if (!cached) return this.read(chat);
    void this.read(chat).catch(error => this.log(`board read for ${chat} failed: ${String(error)}`));
    return cached.board;
  }

  /**
   * The board kept of a chat or agent (`known`), for a page that shows the board's counts
   * beside other data. A read of it waits behind every command queued on pi-host's socket: 59 ms at p50 and 379 ms at p90 in a probe at box
   * load 190 to 220 on 11-22 (~/work/p155-config).
   */
  latest(id: string): Promise<ChatBoard | null> {
    return this.known(this.chatId(id));
  }

  private read(chat: string): Promise<ChatBoard | null> {
    let pending = this.reading.get(chat);
    if (!pending) {
      pending = this.fetchBoard(chat).finally(() => this.reading.delete(chat));
      this.reading.set(chat, pending);
    }
    return pending;
  }

  /** A failed read keeps the board kept before it and leaves the chat unread; a doc event or op that lands while the read runs wins over it. */
  private async fetchBoard(chat: string): Promise<ChatBoard | null> {
    const startedAt = Date.now();
    const result = await this.host.docGet(this.threadOf(chat), BOARD_DOC).then(value => ({ value }), () => null);
    const cached = this.cache.get(chat);
    if (cached && cached.at > startedAt) return cached.board;
    if (this.unput.has(chat)) return this.unput.get(chat)!;
    if (!result) return cached?.board ?? null;
    const board = result.value ? parseBoard(result.value) : null;
    const before = this.remember(chat, board);
    if (cached && JSON.stringify(cached.board) !== JSON.stringify(board)) {
      if (board) this.changed(chat, board, before);
      void this.forYouCount().then(count => this.events.forYou(count), () => undefined);
    }
    return board;
  }

  async view(id: string): Promise<BoardView> {
    const board = await this.board(id);
    return { board, awaitingGo: awaitingGo(board) };
  }

  /**
   * The owner's or an agent's board ops; each of the owner's also reaches the chat as a `[board]` line, as today. The answer carries each op's
   * summary line, which the chat's own `chat_board` call returns to it (packages/pi-host/src/durable/prime-chat.ts), as Prime's agent-board route does.
   * A caller that names the board it holds (`base`, `boardKey`) gets only what changed when that was the board before the ops (`BoardWrite`).
   */
  apply(id: string, raw: unknown, actor?: "owner" | "agent"): Promise<BoardView & { summaries: string[] }>;
  apply(id: string, raw: unknown, actor: "owner" | "agent", base: unknown, split?: SearchSplit): Promise<BoardWrite & { summaries: string[] }>;
  async apply(id: string, raw: unknown, actor: "owner" | "agent" = "owner", base?: unknown, split?: SearchSplit): Promise<BoardWrite & { summaries: string[] }> {
    const chat = this.chatId(id);
    const thread = this.threadOf(chat);
    // A step a job thread adds with no owner is that job's: on 11-26 and 11-27 gpt guy's Area review duty jobs added goals p11 and p17 with no
    // job, and d9 counted them stuck while their child jobs worked, until gpt guy named the duty threads on them by hand.
    const job = actor === "agent" ? this.jobThread(id, chat) : undefined;
    // An agent's op that names the owner's answer to an ask names a post of his, stored as `<room>/p<n>` (`ownerPost`); any other id is refused.
    const ops: BoardOp[] = parseBoardOps(raw).map(op => job && op.op === "plan_add" && !op.job?.trim() && !op.sessionId ? { ...op, job: job.name, sessionId: job.id } : op)
      .map(op => (op.op === "todo_remove" || op.op === "todo_update") && op.answered ? { ...op, answered: actor === "agent" ? this.ownerAnswer(id, op.answered) : op.answered } : op);
    const now = new Date().toISOString();
    let mark = performance.now();
    const read = await this.board(chat);
    if (split) split.read = performance.now() - mark;
    // Ops on a board this process never got from pi-host would replace it with the last run's copy or an empty one.
    if (!this.loaded.has(chat) && !this.unput.has(chat)) throw new Error(`pi-host did not answer the read of ${chat}'s board, so no op was applied; try again.`);
    // The board kept now, which a write that landed during the read already changed.
    const before = this.unput.get(chat) ?? (this.cache.has(chat) ? this.cache.get(chat)!.board : read);
    let board = before ?? emptyBoard(now);
    const summaries: string[] = [];
    const call = { reworded: rewordedAsks(board, ops) };
    // Each write keeps the highest ids the board has given (`lastIds`), as Prime's board store does, so a removed id never goes to a new item.
    // A step names its goal of the same call by the goal's ref (`callRefs`), since the board picks every id.
    const refs = callRefs();
    for (const named of ops) {
      const op = refs.op(named);
      const given = idsTop(board);
      const result = applyBoardOp(board, op, actor, now, nextIds(board), call);
      refs.keep(op, board, result.board);
      const top = idsTop(result.board);
      board = { ...result.board, lastIds: { p: Math.max(given.p, top.p), t: Math.max(given.t, top.t) } };
      summaries.push(result.summary);
    }
    // The write answers once it is stored on this server; pi-host gets it behind, in order (`putBoards`).
    const { put, kept } = this.keep(chat, board);
    this.changed(chat, board, this.remember(chat, board));
    this.sendForYou();
    // The chat's `[board]` line goes after the answer: no part of the answer waits on it, and a pi-host submit waits behind every command
    // queued there. On 11-20 to 11-23 the owner's board writes, which send it, ran p50 226 ms in the handler against 52 ms for the agents'
    // own writes, which do not (requests/*.jsonl, ~/work/p231-slow-calls).
    if (summaries.length && actor === "owner") {
      const images = ops.flatMap(op => op.op === "todo_update" && op.reply ? this.replyImages(op.reply) : []);
      // It follows the board into pi-host, so the turn it starts reads the board it names, and waits in the outbox while pi-host is away.
      void this.sends.submit(thread, {
        text: `${BOARD_PREFIX}${summaries.join("\n")}`, ...(images.length ? { images } : {}), whenBusy: "followUp", requestId: `board:${chat}:${board.rev}`,
        entry: { kind: "agent.message", data: { from: "owner", via: "board" } },
      }, put).catch(error => this.log(`board note to ${chat} failed: ${String(error)}`));
    }
    mark = performance.now();
    await kept;
    if (split) split.journal = performance.now() - mark;
    const step = before && typeof base === "string" && base === boardKey(before) ? boardStep(before, board) : null;
    return step ? { delta: boardDelta(base as string, board, [step]), awaitingGo: awaitingGo(board), summaries } : { board, awaitingGo: awaitingGo(board), summaries };
  }

  /** The owner's post an agent's `answered` names (`ownerPost`), or a refusal of the whole call. */
  private ownerAnswer(thread: string, message: string): string {
    if (!this.ownerPost) throw new Error("This server cannot read posts, so it cannot check the owner's answer an op names.");
    return this.ownerPost(thread, message);
  }

  /** The root job thread aliased to the agent whose board `chat` is, when `id` names one: not the work thread, a comm thread or the agent. */
  private jobThread(id: string, chat: string): { id: string; name: string } | undefined {
    const record = this.agents.record(chat);
    if (!record || !this.agents.jobThreads(record).includes(id)) return undefined;
    return { id, name: this.threads.thread(id)?.name || id };
  }

  private boardApi(thread: string): string {
    return `${this.selfUrl}/api/threads/${thread}/board`;
  }

  /**
   * The board's address at a job's own thread, which the brief of a check-in job or a duty job names: a step the job adds through it with
   * no owner is the job's from that write (`apply`), so the step has an owner while the job writes a brief, starts a session for it and
   * names that session on it. Until 11-30 both briefs named the work thread's address, which files a new step under nobody. At 01:08:05
   * KST that day agent factory's check-in job added p439 and p440, started a session for each and named it on its step at 01:08:48; the
   * work thread was told "Nobody owns these" at 01:08:13 and started a second job on each. On 11-29 its d7 duty job's p391 to p396 were
   * flagged 4 min after it added them. Undefined for a job no agent holds, whose own thread would name another board.
   */
  private ownBoardApi(chat: string, job: string): string | undefined {
    return this.jobThread(job, chat) ? this.boardApi(job) : undefined;
  }

  /**
   * Keeps a board in `db.writes` until pi-host has it, and starts its put: `kept` settles once the board is stored, and `put` once no board
   * of the chat waits for a put.
   */
  private keep(chat: string, board: ChatBoard): { kept: Promise<void>; put: Promise<void> } {
    this.unput.set(chat, board);
    const kept = this.db.writes.put(chat, board, this.unput);
    return { kept, put: this.putBoards(chat) };
  }

  /**
   * Puts a chat's newest unput board into pi-host until none is left, and settles then. Each put writes the whole board, so a board a later
   * write replaced before its put started is never sent. A failed put tries again (`retryWait`) and keeps the board in `db.writes`.
   */
  private putBoards(chat: string): Promise<void> {
    let running = this.putting.get(chat);
    if (!running) {
      running = this.putLoop(chat).finally(() => {
        this.putting.delete(chat);
        // A write that came between the loop's last look and here starts the loop again.
        if (this.unput.has(chat) && !this.putsStopped) void this.putBoards(chat);
      });
      this.putting.set(chat, running);
    }
    return running;
  }

  private async putLoop(chat: string): Promise<void> {
    for (let failures = 0; ;) {
      const board = this.unput.get(chat);
      if (!board || this.putsStopped) return;
      const began = performance.now();
      try {
        // newerOnly: a put of an older board that lands late, such as one still at work when this process stopped, never replaces a later one.
        await this.host.docPut(this.threadOf(chat), BOARD_DOC, board, { newerOnly: true });
      } catch (error) {
        if (this.putsStopped) return;
        if (isHostAway(error) && this.whenBoxUp) {
          this.log(`board put for ${chat} waits for ${error.box}, offline since ${new Date(error.since).toISOString()}`);
          await this.untilBoxUp(error);
          continue;
        }
        failures += 1;
        const wait = retryWait(failures);
        this.log(`board put for ${chat} failed ${failures} times, retry in ${wait} ms: ${String(error)}`);
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, wait);
          this.stopping.signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
        continue;
      }
      // After the stop, the kept boards are the next process's, which puts them again; this process writes no more to them.
      if (this.putsStopped) return;
      failures = 0;
      const ms = Math.round(performance.now() - began);
      // Over 1 s is 20 times the 48.5 ms p50 of 11-23's writes, which is worth a line in the log.
      if (ms > 1_000) this.log(`board put for ${chat} took ${ms} ms in pi-host`);
      if (this.unput.get(chat) === board) {
        this.unput.delete(chat);
        void this.db.writes.remove(chat, this.unput);
      }
    }
  }

  /** Sends the For you count after a write without holding its answer; a count read before a later write's is dropped. */
  private sendForYou(): void {
    const sent = ++this.forYouSent;
    void this.forYouCount().then(count => {
      if (sent === this.forYouSent) this.events.forYou(count);
    }, error => this.log(`For you count failed: ${String(error)}`));
  }

  /** The images the owner attached to an answer, as `![name](/api/uploads/<file>)` in its text, so the chat sees them with the `[board]` line. */
  private replyImages(reply: string): { data: string; mimeType: string }[] {
    const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
    return [...reply.matchAll(/\(\/api\/uploads\/([\w.-]+)\)/g)].flatMap(([, name]) => {
      const mimeType = MIME[name!.split(".").at(-1)!.toLowerCase()];
      if (!mimeType) return [];
      try {
        return [{ data: readFileSync(this.store.imagePath(name!)).toString("base64"), mimeType }];
      } catch {
        return [];
      }
    });
  }

  /** A doc event from pi-host: the thread wrote its board. */
  docChanged(thread: string, value: unknown): void {
    const chat = this.chatId(thread);
    // A write not yet in pi-host is newer than any doc event before its put.
    if (this.unput.has(chat)) return;
    const board = value ? parseBoard(value) : null;
    const before = this.remember(chat, board);
    if (board) this.changed(chat, board, before);
  }

  /** The chats All boards and For you list; a walk's test agent has no place in either, nor in the For you badge. */
  private listed(): string[] {
    return this.chats().filter(chat => !this.agents.store.isTest(chat));
  }

  /**
   * Sends a board's change with its row and its asks, as GET /api/boards and GET /api/for-you would show them now, and the board kept before
   * it (`remember`), from which a page that holds that board gets only what changed.
   */
  private changed(chat: string, board: ChatBoard, before: ChatBoard | null): void {
    const row = this.listed().includes(chat) ? this.rowOf(chat, board) : null;
    if (row) this.sentRows.set(chat, JSON.stringify(row));
    this.events.board(chat, board, awaitingGo(board), row ? { row, forYou: this.asksOf(chat, board) } : { row: null, forYou: [] }, before);
  }

  private asksOf(chat: string, board: ChatBoard): ForYouItem[] {
    const steps = new Map<string, PlanItem>();
    walk(board.plan, item => steps.set(item.id, item));
    return board.todos.map(todo => {
      const step = todo.step ? steps.get(todo.step) : undefined;
      return { chatId: chat, chatName: this.nameOf(chat), todo, ...(step ? { step: { id: step.id, text: step.text, status: step.status } } : {}) };
    });
  }

  async forYou(): Promise<ForYouItem[]> {
    const chats = this.listed();
    const boards = await Promise.all(chats.map(chat => this.known(chat)));
    return chats.flatMap((chat, i) => (boards[i] ? this.asksOf(chat, boards[i]) : [])).sort(newestAskFirst);
  }

  /**
   * Open todos that no Remind me hides. The soonest reminder `snoozeDue` has not sent yet arms the timer, so a count read after its time but
   * before its timer ran still sends its notices and its row.
   */
  async forYouCount(now = Date.now()): Promise<number> {
    const items = await this.forYou();
    const due = items.filter(item => snoozed(item.todo, this.dueSentTo)).map(item => Date.parse(item.todo.remindAt!));
    clearTimeout(this.snoozeTimer);
    if (due.length) {
      // setTimeout takes at most 2^31-1 ms (about 24.8 days); a later reminder re-arms when this one fires.
      this.snoozeTimer = setTimeout(() => void this.snoozeDue().catch(() => undefined), Math.min(Math.max(Math.min(...due) - now + 50, 0), 2 ** 31 - 1));
      this.snoozeTimer.unref?.();
    }
    return waitingAsks(items.map(item => item.todo), now);
  }

  /** The soonest Remind me came due: the asks back on For you go out as notices, and the count again. */
  private async snoozeDue(now = Date.now()): Promise<void> {
    const since = this.dueSentTo;
    this.dueSentTo = now;
    const due = (await this.forYou()).filter(item => {
      const at = item.todo.remindAt ? Date.parse(item.todo.remindAt) : NaN;
      return !item.todo.done && at > since && at <= now;
    });
    if (due.length) this.events.asksDue?.(due, now);
    // Each board row counts the asks that came due again, as the badge does.
    for (const chat of new Set(due.map(item => item.chatId))) this.rowChanged(chat);
    this.events.forYou(await this.forYouCount(now));
  }

  async index(): Promise<BoardRow[]> {
    const chats = this.listed();
    const boards = await Promise.all(chats.map(chat => this.known(chat)));
    return chats.flatMap((chat, i) => (boards[i] ? [this.rowOf(chat, boards[i])] : []));
  }

  private rowOf(chat: string, board: ChatBoard): BoardRow {
    let done = 0;
    let total = 0;
    walk(board.plan, item => {
      if (item.status === "dropped") return;
      total += 1;
      if (item.status === "done") done += 1;
    });
    const checkIn = this.checkIn(chat);
    return {
      chatId: chat, chatName: this.nameOf(chat), rev: board.rev, progress: { done, total },
      openAsks: waitingAsks(board.todos, Date.now()), needsGo: awaitingGo(board).length,
      checkIn: { nextAt: checkIn.nextAt, paused: checkIn.paused },
      duties: this.duties(chat).map(d => ({ id: d.duty.id, name: d.duty.name, nextAt: d.nextAt, color: d.runs[0] ? worst(d.runs[0].lights) : null })),
      ...(this.peek(chat)?.hidden ? { hidden: true } : {}),
    };
  }

  /** Hides a board from All boards and the Board sidebar, or shows it again; open boards read the change from the board event. */
  async setHidden(id: string, hidden: boolean): Promise<{ hidden: boolean }> {
    const chat = this.chatId(id);
    const file = this.file(chat);
    if (hidden) file.hidden = Date.now();
    else delete file.hidden;
    await this.save(chat, file);
    const board = await this.known(chat);
    if (board) this.changed(chat, board, board);
    return { hidden };
  }

  /**
   * Brings a Prime chat's board, duties, their runs and its check-in interval into a moved thread, from Prime's chat data dir (read only):
   * `boards/<prime id>.json` becomes the thread's `chat.board`, `duties/<prime id>.json` and `.runs.jsonl` become its duties file, and
   * `check-in-settings.json` gives the interval. `durable_import` moves the transcript; this moves the rest. Running it again replaces the board
   * and the duties, and keeps the runs this server recorded since, merged with the imported ones by their start time.
   */
  async importPrime(id: string, primeId: string, primeDir: string): Promise<{ board: boolean; duties: number; runs: number; checkInMs: number | null }> {
    if (!/^[0-9a-f-]{36}$/.test(primeId)) throw new Error(`A Prime chat id is a session uuid, got ${primeId}.`);
    const chat = this.chatId(id);
    if (!this.threads.thread(this.threadOf(chat))) await this.threads.refresh();
    if (!this.threads.thread(this.threadOf(chat))) throw new Error(`No thread ${id}.`);
    const boardFile = join(primeDir, "boards", `${primeId}.json`);
    const imported = existsSync(boardFile) ? parseBoard(JSON.parse(readFileSync(boardFile, "utf8"))) : null;
    const current = imported ? await this.board(chat) : null;
    if (imported && !this.loaded.has(chat) && !this.unput.has(chat)) throw new Error(`pi-host did not answer the read of ${chat}'s board, so nothing was imported; try again.`);
    // Its rev goes above the board it replaces, which the put's newerOnly would keep otherwise.
    const board = imported && { ...imported, rev: Math.max(imported.rev, (current?.rev ?? -1) + 1) };
    if (board) {
      // Through the same journal and put loop as a write, so a put of an older board still waiting never lands over it.
      await this.keep(chat, board).kept;
      this.changed(chat, board, this.remember(chat, board));
      this.events.forYou(await this.forYouCount());
    }
    const prime = readJson<{ duties?: OldDuty[]; checkIn?: { lastRunAt?: number } }>(join(primeDir, "duties", `${primeId}.json`), {});
    const runs: Record<string, OldRun[]> = {};
    const runsFile = join(primeDir, "duties", `${primeId}.runs.jsonl`);
    if (existsSync(runsFile)) {
      for (const line of readFileSync(runsFile, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const run = JSON.parse(line) as OldRun & { duty: string };
          (runs[run.duty] ??= []).push(run);
        } catch {
          continue;
        }
      }
    }
    const everyMs = readJson<Record<string, { everyMs?: number }>>(join(primeDir, "check-in-settings.json"), {})[primeId]?.everyMs ?? null;
    // A Prime chat's duties and runs are in Prime's form, which `fromOldFile` writes as this server's.
    const moved = fromOldFile({ duties: prime.duties ?? [], runs }, { lightsPath: LIGHTS_PATH });
    const file = this.file(chat);
    const kept = file.runs ?? {};
    file.duties = moved.duties;
    file.runs = {};
    for (const id of [...file.duties.map(duty => duty.id), CHECK_IN_DUTY_ID]) {
      const merged = new Map([...(moved.runs[id] ?? []), ...(kept[id] ?? [])].map(run => [run.at, run] as const));
      if (merged.size) file.runs[id] = keepRuns([...merged.values()]);
    }
    file.checkIn = { everyMs: everyMs ?? file.checkIn?.everyMs ?? DEFAULT_CHECK_IN_MS, pausedUntil: null, lastAt: prime.checkIn?.lastRunAt ?? null };
    this.save(chat, file);
    // Each duty's helper state (`<duty>.state.json`) carries what the last run saw, so the next run reads changes since then.
    const stateDir = join(this.dir(chat), "duties");
    mkdirSync(stateDir, { recursive: true });
    for (const duty of file.duties) {
      const from = join(primeDir, "duties", primeId, `${duty.id}.state.json`);
      if (existsSync(from)) copyFileSync(from, join(stateDir, `${duty.id}.state.json`));
    }
    return { board: board !== null, duties: file.duties.length, runs: Object.values(file.runs).reduce((sum, list) => sum + list.length, 0), checkInMs: everyMs };
  }

  // Duties and check-ins

  /** The file of a board's duties, their runs and its check-in, or with the kind in chat.sqlite its export for the week after the move. */
  dutiesPath(id: string): string {
    return join(this.dir(this.chatId(id)), "duties.json");
  }
  /** The duties file's key in `db.duties`: its path in the data dir. */
  private dutiesKey(chat: string): string {
    return relative(this.store.dir, this.dutiesPath(chat));
  }
  /** A board's duties, their runs and its check-in, as a copy to change and save. */
  dutyFile(id: string): DutyFile {
    return this.file(this.chatId(id));
  }
  /** Stores a board's duties file; the promise settles once it is stored. */
  saveDuties(id: string, file: DutyFile): Promise<void> {
    return this.save(this.chatId(id), file);
  }
  /**
   * A board's duties, their runs and its check-in as kept, for a read that changes nothing. `dutyFile` copies the whole file: for agent
   * factory's, with 9 duties' runs, that copy took 4 ms of each config read on 11-29 (~/work/p383-config/summary.md).
   */
  dutiesKept(id: string): DutyFile | undefined {
    return this.peek(this.chatId(id));
  }
  /** A copy of the chat's duties file, for a caller that changes it and saves it. */
  private file(chat: string): DutyFile {
    return this.db.duties.get(this.dutiesKey(chat));
  }
  /** The chat's duties file as kept, or an empty one, for a caller that only reads it: no copy, where `file` copies up to 255 KB. */
  private kept(chat: string): Readonly<DutyFile> {
    return this.peek(chat) ?? { duties: [], runs: {} };
  }
  /** The names of the jobs at work now (`workingJobs`), from one list of every summary. */
  private workingNow(): Set<string> {
    return workingJobs(this.threads.allSummaries(), new Set(this.pendingWakes().map(wake => wake.session)));
  }
  /** The duties file as kept, for a read that changes nothing. */
  private peek(chat: string): DutyFile | undefined {
    return this.db.duties.peek(this.dutiesKey(chat));
  }
  private save(chat: string, file: DutyFile): Promise<void> {
    const done = this.db.duties.save(this.dutiesKey(chat), file);
    this.rowChanged(chat);
    this.dutiesChanged(chat);
    return done;
  }

  /** Each chat's duty rows as the page last got them from an event, so a change that alters no row sends nothing. */
  private readonly sentDuties = new Map<string, string>();

  /**
   * Sends a chat's duty rows when they differ from the rows sent last. Every write of the duties file and each run's start and end come
   * here, so the page's kept answer stays the server's and the next open of the Duties tab changes nothing. The rows are the page's own
   * (`cardRow`, the answer of its `?view=card` read), so a change to a field no card draws sends nothing.
   */
  private dutiesChanged(chat: string): void {
    const duties = this.duties(chat).map(cardRow);
    const text = JSON.stringify(duties);
    if ((this.sentDuties.get(chat) ?? "[]") === text) return;
    this.sentDuties.set(chat, text);
    this.events.duties(chat, duties);
  }

  /** Each listed chat's row as the page last got it from an event, so a save that changes nothing it shows sends nothing. */
  private readonly sentRows = new Map<string, string>();

  private rowChanged(chat: string): void {
    const board = this.cache.get(chat)?.board;
    if (!board || !this.listed().includes(chat)) return;
    const row = this.rowOf(chat, board);
    const text = JSON.stringify(row);
    if (this.sentRows.get(chat) === text) return;
    this.sentRows.set(chat, text);
    this.events.row(chat, row);
  }

  /**
   * The jobs of an agent: the conversations inside its work thread, and its root job threads. A caller that reads many agents at once
   * hands in `summaries`, one `allSummaries()` list for all of them: on 11-29, with 7,328 summaries on the box, one list took the loop
   * 5 to 10 ms, GET /steps built 34 of them for the 17 agents it compares and held the loop 300 to 450 ms a call, and a duty helper
   * asks /steps for all 17 agents at once (~/work/p155-sweep/rig-split.md).
   */
  chatAgents(id: string, summaries: readonly AgentSummary[] = this.threads.allSummaries()): ChatAgent[] {
    const chat = this.chatId(id);
    const thread = this.threadOf(chat);
    return summaries.filter(a => a.kind === "job" && ((a.thread === thread && a.conversation !== 1) || a.parent?.id === chat)).map(a => ({
      key: `thread:${a.id}`, sessionId: a.id, name: a.name, job: a.name, sender: a.name, link: a.thread === thread ? "subagent" as const : "root" as const,
      state: a.status === "working" ? "working" as const : a.status === "failed" ? "failed" as const : "idle" as const,
      ...(a.preview ? { activity: a.preview } : {}), lastActivityAt: new Date(a.updatedAt).toISOString(), steps: [],
    }));
  }

  /**
   * The agent's home folder on this box, where its duty helpers and duty jobs run: its work thread's folder, or for an agent of another box
   * this box's copy of that folder (`hostFolder`), since a helper's unit and a duty job's thread are made on this box.
   */
  private homeOf(chat: string): string | undefined {
    const home = this.threads.thread(this.threadOf(chat))?.cwd;
    return home ? hostFolder(home) : undefined;
  }

  /** A chat's duties with every run kept and every field, for a script or an agent; a page reads them through `cardRow` (GET .../duties?view=card). */
  duties(id: string): DutyRow[] {
    const chat = this.chatId(id);
    const file = this.peek(chat) ?? { duties: [], runs: {} };
    return file.duties.map(duty => ({
      // The Prime chat's alert bridge reads a duty's fault call from its row, as the command and the folder it runs in (`Duty.firingCall`).
      duty: duty.firingCall ? { ...duty, faultCall: { command: duty.firingCall, cwd: this.homeOf(chat) ?? process.cwd() } } : duty,
      nextAt: nextRunAt(duty), running: this.dutyRuns.has(`${chat}/${duty.id}`), runs: keepRuns(file.runs[duty.id] ?? []),
    }));
  }

  /** One duty as stored: the object a `set` takes back. */
  duty(id: string, dutyId: string): Duty | undefined {
    return this.peek(this.chatId(id))?.duties.find(duty => duty.id === dutyId);
  }

  /** Whether an id names an agent, a thread or a root chat this server knows, so a duty is never filed under a typo. */
  has(id: string): boolean {
    const chat = this.chatId(id);
    return this.agents.record(chat) !== undefined || this.threads.thread(chat) !== undefined;
  }

  /** The owner's buttons and the agent's API: set, remove, pause, resume, schedule and run, which starts a run now as a scheduled one runs. */
  async dutyAction(id: string, action: DutyAction): Promise<{ duties: DutyRow[]; result?: string }> {
    if (action.action === "set" || action.action === "remove") {
      const out = action.action === "set" ? this.setDuty(id, action.duty) : this.removeDuty(id, action.duty);
      await this.db.duties.written();
      return out;
    }
    const chat = this.chatId(id);
    const file = this.file(chat);
    const duty = file.duties.find(d => d.id === action.duty);
    if (!duty) throw new Error(`No duty ${action.duty} on this board.`);
    if (action.action === "run") void this.runDuty(chat, duty, "hand");
    else {
      if (action.action === "pause") duty.status = "paused";
      else if (action.action === "resume") duty.status = "active";
      else if (action.action === "schedule") duty.schedule = action.schedule;
      duty.updatedAt = Date.now();
      await this.save(chat, file);
    }
    return { duties: this.duties(chat) };
  }

  /**
   * Adds a duty, or updates the duty the definition names by id or by name and keeps its id, runs and run state (`upsertDuty`). With no
   * `schedule`, a new duty runs daily at a free morning minute among the daily times of every board here (`morningTime`). `result` is
   * "added d3", "updated d1" or "unchanged d1".
   */
  private setDuty(id: string, definition: unknown, now = Date.now()): { duties: DutyRow[]; result: string } {
    const chat = this.chatId(id);
    const taken = new Set(this.chats().flatMap(other => (this.peek(other)?.duties ?? []).flatMap(duty => duty.schedule.kind === "daily" ? [duty.schedule.at] : [])));
    const file = this.file(chat);
    const result = upsertDuty(file.duties, definition, now, morningTime(taken), dutyIdFloor(file));
    if (!result.startsWith("unchanged")) this.save(chat, file);
    return { duties: this.duties(chat), result };
  }

  /** Deletes a duty for good: its definition, its runs and its helper's state and outputs. */
  private removeDuty(id: string, dutyId: string): { duties: DutyRow[]; result: string } {
    const chat = this.chatId(id);
    const file = this.file(chat);
    const at = file.duties.findIndex(duty => duty.id === dutyId);
    if (at < 0) return { duties: this.duties(chat), result: `no duty ${dutyId}` };
    file.lastId = dutyIdFloor(file);
    file.duties.splice(at, 1);
    delete file.runs[dutyId];
    delete file.pending?.[dutyId];
    delete file.starts?.[dutyId];
    this.save(chat, file);
    const stateDir = join(this.dir(chat), "duties");
    let names: string[] = [];
    try { names = readdirSync(stateDir); } catch { names = []; }
    for (const name of names) if (name.startsWith(`${dutyId}.`) || name.startsWith(`${dutyId}-`)) rmSync(join(stateDir, name), { force: true });
    return { duties: this.duties(chat), result: `removed ${dutyId}` };
  }

  private readonly dutyRuns = new Map<string, Promise<void>>();
  /** Aborted when this server stops, which ends each helper wait without a record (`resumeHelpers`). */
  private stopping = new AbortController();
  /** Duty jobs whose first turn this process still waits on (`relaySends`), so a thread list read before their submit cannot read them as ended. */
  private readonly waiting = new Set<string>();
  /** Duty and check-in jobs whose sends `relaySends` reads now, so a tick starts one read per job. */
  private readonly relaying = new Set<string>();
  /** The entry of each job's root conversation that `relaySends` read up to; after a restart it reads from the start, and request ids keep each send to one input. */
  private readonly relayedTo = new Map<string, number>();

  /**
   * Whether a duty's or check-in's job still works: it or a subagent under it works or waits on a wake (`workingJobs`), this server still waits
   * on its first turn, or pi-host reads it running or sleeping. A job pi-pool holds for an account slot sleeps and is missing from `working`,
   * and after a restart `waiting` no longer holds it.
   */
  /**
   * Whether any conversation of a job's thread got a model answer at or after `since`: an assistant message or a tool result in its newest
   * entries. A failed call (stopReason "error") is no answer: on 12-02 fable auditor's d1 job held only pi-pool token errors from 00:41 KST
   * and waited 3 h for an account slot, and its 03:41 run still went to it. A read that fails counts as a call, so the run sends its lights as
   * before.
   */
  private async calledSince(job: string, since: number): Promise<boolean> {
    try {
      for (const node of await this.host.tree(job)) {
        const page = await this.host.entries(job, { conversation: node.id, limit: 20 });
        if (page.entries.some(entry => entry.model?.some(m => (m.role === "toolResult" || (m.role === "assistant" && m.stopReason !== "error")) && (m.timestamp ?? 0) >= since))) return true;
      }
      return false;
    } catch (error) {
      this.log(`duty job ${job}: its model calls were not read, so it counts as working: ${String(error)}`);
      return true;
    }
  }

  /** Stops every conversation of a duty job that got no model turn, so its queued inputs and waits end with it. A failure is logged. */
  private async endStalled(chat: string, job: string): Promise<void> {
    try {
      const nodes = await this.host.tree(job);
      await Promise.all(nodes.map(node => this.host.abort(job, node.id === 1 ? undefined : node.id)));
      this.log(`duty ${chat.slice(0, 8)}: ended ${job}, which got no model turn since the run before`);
    } catch (error) {
      this.log(`duty ${chat.slice(0, 8)}: ending ${job} failed: ${String(error)}`);
    }
  }

  private jobBusy(job: { id: string; name: string }, working: ReadonlySet<string>): boolean {
    const status = this.threads.thread(job.id)?.status;
    return working.has(job.name) || this.waiting.has(job.id) || status === "running" || status === "sleeping";
  }

  /** One duty run (`runDutyOnce`). A second start while one runs shares it. */
  private runDuty(chat: string, duty: Pick<Duty, "id">, trigger: DutyRun["trigger"], resume?: PendingHelper, rerunOf?: number): Promise<void> {
    const key = `${chat}/${duty.id}`;
    const going = this.dutyRuns.get(key);
    if (going) return going;
    const run = this.runDutyOnce(chat, duty.id, trigger, resume, rerunOf ?? resume?.rerunOf)
      .catch(error => this.log(this.stopping.signal.aborted ? `duty ${key}: the next server process records its run` : `duty ${key} failed: ${String(error)}`)).finally(() => {
      this.dutyRuns.delete(key);
      this.dutiesChanged(chat);
    });
    this.dutyRuns.set(key, run);
    this.dutiesChanged(chat);
    return run;
  }

  /** Writes a duty's helper at work, or with null clears it, into `file`, which the caller saves. */
  private static pend(file: DutyFile, dutyId: string, entry: PendingHelper | null): DutyFile {
    const pending = { ...file.pending };
    if (entry) pending[dutyId] = entry;
    else delete pending[dutyId];
    if (Object.keys(pending).length) file.pending = pending;
    else delete file.pending;
    return file;
  }

  /**
   * One run: the helper's lights (`helperRun`), saved as the run, and then one job of the agent with the duty's text and the lights
   * (`dutyBrief`). When the duty's last job still works, that job gets the lights as one message and no second job starts. Every run does
   * one of the two, whatever the lights read: the job decides what they need. With `resume` this is the rest of a run whose helper a
   * stopped server process launched: no new helper, the same time and trigger.
   */
  private async runDutyOnce(chat: string, dutyId: string, trigger: DutyRun["trigger"], resume?: PendingHelper, rerunOf?: number): Promise<void> {
    const before = this.file(chat);
    const duty = before.duties.find(d => d.id === dutyId);
    if (!duty) {
      if (resume) this.save(chat, Boards.pend(before, dutyId, null));
      return;
    }
    const at = resume?.at ?? Date.now();
    if (!resume) {
      duty.lastRunAt = at;
      duty.runCount += 1;
      this.save(chat, before);
    }
    // The helper and the duty job run in the agent's home, so the job reads the AGENTS.md chain of the repo it fixes.
    const home = this.homeOf(chat);
    const agent = this.agents.record(chat);
    const dutiesDir = join(this.dir(chat), "duties");
    const record = await helperRun({
      duty, cwd: home ?? process.cwd(), dir: dutiesDir, at, trigger, lastRuns: (before.runs[dutyId] ?? []).slice(0, 10), ...(agent ? { agent: agent.id } : {}),
      ...(agent?.test ? { wrap: () => this.helperFence(agent, home ?? process.cwd(), dutiesDir) } : {}),
      tag: `${chat.slice(0, 8)}-${duty.id}-${runStamp(at)}`, signal: this.stopping.signal, ...(resume ? { resume: resume.launch } : {}),
      launched: launch => this.save(chat, Boards.pend(this.file(chat), dutyId, { at, trigger, launch, ...(rerunOf !== undefined ? { rerunOf } : {}) })),
    });
    if (rerunOf !== undefined) record.rerunOf = rerunOf;
    const kept = this.file(chat);
    const lastJob = keepRuns(kept.runs[dutyId] ?? []).find(run => run.job)?.job;
    // A run resumed after a stop that came after its job's thread was made submits to that job, and the request id lands the brief once.
    const made = resume?.job;
    const held = lastJob && !made && this.jobBusy(lastJob, this.workingNow()) ? lastJob : undefined;
    // A job that made no model call since the newest run that reached it is stuck, such as one asleep for a model seat: the run starts a
    // fresh job and ends it. Until 12-01 each run sent its lights to such a job, and 7 of agent factory's duties queued 38 h behind jobs that
    // waited for a Fable 5.2 seat since 11-29 (p483).
    const reached = held && keepRuns(kept.runs[dutyId] ?? []).find(run => run.job?.id === held.id)?.at;
    const stalled = held && reached !== undefined && !(await this.calledSince(held.id, reached)) ? { id: held.id, name: held.name, at: reached } : undefined;
    const busy = stalled ? undefined : held;
    // A text of this run that a failed try already kept goes out again as it is.
    const again = kept.starts?.[dutyId]?.run === at ? kept.starts[dutyId] : undefined;
    const start: DutyStart = again ?? (busy
      ? { run: at, name: busy.name, brief: lightsMessage({ duty, run: record }), job: { id: busy.id, name: busy.name }, steer: true, failures: 0, retryAt: 0 }
      : { run: at, name: dutyJobName(duty, at), brief: dutyBrief({ duty, agent: this.nameOf(chat), run: record, boardApi: this.boardApi(this.threadOf(chat)), ...(stalled ? { stalled } : {}) }),
        ...(home ? { cwd: home } : {}), ...(made ? { job: made } : {}), failures: 0, retryAt: 0 });
    // A rerun that finds the box away again has nothing new for a job, so it records its run alone and waits for the next time the box is up.
    const job = rerunOf !== undefined && record.away ? undefined : await this.startDutyJob(chat, duty, start);
    if (job) this.named(chat, duty, record, job);
    if (job && stalled) await this.endStalled(chat, stalled.id);
    const after = this.file(chat);
    // A newer run replaces an older run's text that no job took: the newer lights go out instead.
    if (after.starts?.[dutyId] && after.starts[dutyId].run !== at) Boards.keepStart(after, dutyId, null);
    after.runs[dutyId] = keepRuns([record, ...(after.runs[dutyId] ?? [])]);
    const launch = after.pending?.[dutyId]?.at === at ? after.pending[dutyId].launch : undefined;
    this.save(chat, launch ? Boards.pend(after, dutyId, null) : after);
    if (launch) void clearHelper(launch).catch(error => this.log(`duty ${chat.slice(0, 8)}: clearing its helper's files failed: ${String(error)}`));
    this.log(`duty ${chat.slice(0, 8)}/${duty.id}: ${record.error !== undefined ? `the helper failed: ${record.error}` : `${record.lights.length} lights, worst ${worst(record.lights) ?? "none"}`}` +
      `${record.job ? `, ${record.sent ? "sent to" : "job"} ${record.job.name}` : ""}`);
  }

  /** Names the job a run's text reached on the run: the job it started, whose report it then waits for, or the working job it sent its lights to. */
  private named(chat: string, duty: Duty, record: DutyRun, job: { id: string; name: string; submission: number; steer: boolean }): void {
    if (job.steer) {
      record.job = { id: job.id, name: job.name };
      record.sent = true;
      return;
    }
    record.job = { id: job.id, name: job.name, submission: job.submission };
    void this.reportDutyJob(chat, duty, job.id, job.submission);
  }

  /**
   * The board's open steps read by the owner's rule (#sw-factory-build p205, msg mwtu5kfz: "all board items should be either user-bottlenecked
   * or actively being worked on"), counted as the check-in counts them (`checkInPrecheck` over d9's rule in `StepOwners.stuck`). `stuck` lists
   * every open step nobody moves or holds, and `gaps` the open goals short of their target whose open steps are all stuck.
   */
  steps(id: string): Promise<StepsView> {
    const chat = this.chatId(id);
    return new Promise((resolve, reject) => {
      this.stepsAsked.push({ chat, resolve, reject });
      void this.answerSteps();
    });
  }

  /** The GET /steps calls that wait for their answer, and whether a pass over them runs (`answerSteps`). */
  private readonly stepsAsked: { chat: string; resolve: (view: StepsView) => void; reject: (error: unknown) => void }[] = [];
  private stepsAnswering = false;

  /**
   * Answers the waiting GET /steps calls, all that wait at the start of a pass from one read of what they share, taken after the last of
   * them came, and each in its own turn of the loop. Until 11-29 each call read every summary, every conversation and every chat's rows by
   * itself, and the agent boards helper asks all 17 boards at once: those calls ran back to back in one hold of the loop, since turns
   * handed out with setImmediate to calls that run side by side all fall in the same pass of the loop (~/work/p155-sweep/rig-split.md).
   */
  private async answerSteps(): Promise<void> {
    if (this.stepsAnswering) return;
    this.stepsAnswering = true;
    try {
      while (this.stepsAsked.length) {
        await yieldLoop();
        const asked = this.stepsAsked.splice(0);
        let shared: { summaries: AgentSummary[]; working: Set<string>; read: StuckShared } | undefined;
        try {
          const summaries = this.threads.allSummaries();
          const working = workingJobs(summaries, new Set(this.pendingWakes().map(wake => wake.session)));
          shared = { summaries, working, read: await this.owners.shared(Date.now()) };
        } catch (error) {
          for (const call of asked) call.reject(error);
        }
        for (const call of shared ? asked : []) {
          await yieldLoop();
          try {
            call.resolve(await this.stepsOf(call.chat, shared!));
          } catch (error) {
            call.reject(error);
          }
        }
      }
    } finally {
      this.stepsAnswering = false;
    }
  }

  private async stepsOf(chat: string, shared: { summaries: AgentSummary[]; working: Set<string>; read: StuckShared }): Promise<StepsView> {
    const unmoved = new Set((await this.owners.stuck(chat, shared.read.now, shared.summaries, shared.read)).map(item => item.id));
    const precheck = checkInPrecheck(await this.board(chat), this.chatAgents(chat, shared.summaries), shared.working, unmoved);
    return {
      open: precheck.open,
      stuck: precheck.stuck.map(item => ({ id: item.id, text: item.text, status: item.status, ...(item.job ? { job: item.job } : {}),
        ...(item.waitFor ? { waitFor: item.waitFor } : {}), ...(item.waitUntil ? { waitUntil: item.waitUntil } : {}) })),
      gaps: precheck.goals.filter(view => view.gap).map(view => ({ id: view.goal.id, text: view.goal.text })),
    };
  }

  /** Writes a run's text that no job took yet, or with null clears it, into `file`, which the caller saves. */
  private static keepStart(file: DutyFile, dutyId: string, entry: DutyStart | null): DutyFile {
    const starts = { ...file.starts };
    if (entry) starts[dutyId] = entry;
    else delete starts[dutyId];
    if (Object.keys(starts).length) file.starts = starts;
    else delete file.starts;
    return file;
  }

  /**
   * Gets a run's text to its job: makes the duty job and submits the brief, or submits to `start.job`, the job an earlier try made or, with
   * `steer`, the duty's last job that still works. A try that fails keeps the start in `starts`, and the tick tries again after `retryWait`
   * (`retryDutyStart`) with the same request id, so a submit that did land lands once. On 11-23 at 19:07:55Z the fable auditor's sweep job
   * got "pi-host is shutting down" during a pi-host install, and its job thread kept 0 inputs until the next sweep 3 h later.
   */
  private async startDutyJob(chat: string, duty: Pick<Duty, "id">, start: DutyStart): Promise<{ id: string; name: string; submission: number; steer: boolean } | undefined> {
    let job = start.job;
    try {
      if (!job) {
        // It names no model, so it runs the host's job default (pi-host models.ts `jobDefaults`), whatever its agent's work thread runs (p483).
        const made = await this.threads.create({ name: start.name, ...(start.cwd ? { cwd: start.cwd } : {}) }, made => {
          this.store.state.threads[made.id] = { kind: "job", parent: chat };
          this.store.saveState([made.id]);
          this.agents.alias(made.id, chat);
          const file = this.file(chat);
          const pending = file.pending?.[duty.id];
          if (pending?.at === start.run) this.save(chat, Boards.pend(file, duty.id, { ...pending, job: { id: made.id, name: start.name } }));
        });
        job = { id: made.id, name: start.name };
        await this.threads.refresh().catch(() => undefined);
      }
      // The brief was written before its job's thread was made, with the work thread's board in it (`runDutyOnce`); the job gets its own.
      const own = this.ownBoardApi(chat, job.id);
      const text = own ? start.brief.replaceAll(this.boardApi(this.threadOf(chat)), own) : start.brief;
      const submitted = await this.host.submit(job.id, {
        text, ...(start.steer ? { whenBusy: "steer" as const } : {}), requestId: `duty:${chat}:${duty.id}:${start.run}`, entry: { kind: "agent.message", data: { from: chat, via: `duty ${duty.id}` } },
      });
      const file = this.file(chat);
      if (file.starts?.[duty.id]?.run === start.run) this.save(chat, Boards.keepStart(file, duty.id, null));
      return { id: job.id, name: job.name, submission: submitted.submission, steer: start.steer === true };
    } catch (error) {
      const failures = start.failures + 1;
      const wait = retryWait(failures);
      this.save(chat, Boards.keepStart(this.file(chat), duty.id, { ...start, ...(job ? { job } : {}), failures, retryAt: Date.now() + wait }));
      this.log(`duty ${chat}/${duty.id}: its run's text did not reach ${start.steer ? `its job ${start.name}` : "a new job"} (try ${failures}), it tries again in ${wait} ms: ${String(error)}`);
      return undefined;
    }
  }

  /**
   * Tries again to get a run's text to its job (`startDutyJob`) and names the job on its run. It goes as the duty's run (`dutyRuns`), so no
   * run of the duty starts beside it.
   */
  private retryDutyStart(chat: string, dutyId: string): Promise<void> {
    const key = `${chat}/${dutyId}`;
    const going = this.dutyRuns.get(key);
    if (going) return going;
    const run = (async () => {
      const file = this.file(chat);
      const duty = file.duties.find(d => d.id === dutyId);
      const start = file.starts?.[dutyId];
      if (!start) return;
      if (!duty) {
        this.save(chat, Boards.keepStart(file, dutyId, null));
        return;
      }
      const job = await this.startDutyJob(chat, duty, start);
      if (!job) return;
      const after = this.file(chat);
      const record = after.runs[dutyId]?.find(entry => entry.at === start.run);
      if (record) {
        this.named(chat, duty, record, job);
        this.save(chat, after);
      }
      this.log(`duty ${chat.slice(0, 8)}/${dutyId}: its run's text reached ${job.name} on try ${start.failures + 1}`);
    })().catch(error => this.log(`duty ${key}: sending its run's text again failed: ${String(error)}`)).finally(() => {
      this.dutyRuns.delete(key);
      this.dutiesChanged(chat);
    });
    this.dutyRuns.set(key, run);
    this.dutiesChanged(chat);
    return run;
  }

  /** Passes what the duty job sent with send_message to the chat (`relaySends`), and marks the run's job `reported` once the job ended. */
  private async reportDutyJob(chat: string, duty: Pick<Duty, "id">, job: string, submission: number): Promise<void> {
    if (this.relaying.has(job)) return;
    this.relaying.add(job);
    try {
      if (!(await this.relaySends(chat, job, submission, `duty ${duty.id}`, "duty-report"))) return;
      const file = this.file(chat);
      const run = file.runs[duty.id]?.find(entry => entry.job?.id === job && entry.job.submission === submission);
      if (run?.job && !run.job.reported) {
        run.job.reported = true;
        this.save(chat, file);
      }
    } catch (error) {
      this.log(`duty ${chat}/${duty.id}: its job's report did not reach the chat: ${String(error)}`);
    } finally {
      this.relaying.delete(job);
    }
  }

  /**
   * Passes each message a duty or check-in job sent with send_message, in any of its turns, to the work thread as one `[<tag>]` input, and
   * says whether the job has ended with every send passed. Its final text stays in the job. Until 12-02 only the first turn's text went:
   * in 14 days 146 of 719 duty inputs were a "waiting on subagents" line whose later report reached nobody, and 182 an "I sent nothing" text
   * (~/work/d10-261202b/work-fable-auditor.md). The tick calls it again until the job ended, and the request id per call makes a send that
   * a restart of this server passes again land once: on 11-22 the fable auditor's first sweep report was lost across two releases.
   */
  private async relaySends(chat: string, job: string, submission: number, tag: string, key: string): Promise<boolean> {
    this.waiting.add(job);
    try {
      await this.host.wait(job, submission);
    } finally {
      this.waiting.delete(job);
    }
    await this.threads.poll();
    // Read before the entries, so an ended job's every send is among them.
    const ended = this.threads.thread(job)?.status === "failed" || (await this.jobEnded(job));
    const read: EntryRecord[] = [];
    for (let after = this.relayedTo.get(job) ?? 0; ;) {
      const page = await this.host.entries(job, { conversation: 1, after, limit: 200, lean: true });
      read.push(...page.entries);
      if (!page.more || !page.entries.length) break;
      after = page.entries.at(-1)!.id;
    }
    const done = settledEntries(read);
    for (const sent of sentMessages(done)) {
      if (!relayed(sent.text)) continue;
      await this.host.submit(this.threadOf(chat), {
        text: `[${tag}] ${sent.text}`, whenBusy: "followUp", requestId: `${key}:${job}:${sent.id}`, entry: { kind: "agent.message", data: { from: job, via: tag } },
      });
    }
    if (done.length) this.relayedTo.set(job, done.at(-1)!.id);
    const all = ended && done.length === read.length;
    if (all) this.relayedTo.delete(job);
    return all;
  }

  /**
   * Whether a duty or check-in job has ended: its thread is listed and idle with no wake set on it, in pi-host or in this server's wakes, and every
   * conversation of its tree is idle, read from pi-host now.
   */
  private async jobEnded(job: string): Promise<boolean> {
    const row = this.threads.thread(job);
    if (!row || row.status !== "idle" || row.wakeAt !== undefined || this.waiting.has(job)) return false;
    if (this.pendingWakes().some(wake => wakeTarget(wake.session).thread === job)) return false;
    const nodes = await this.host.tree(job).catch(() => null);
    return nodes !== null && nodes.every(node => node.status === "idle");
  }

  /**
   * Waits again for each helper a stopped server process launched and records its run as that process would have, before the first tick, so
   * a tick or a hand run shares the wait instead of starting a second helper of the duty.
   */
  private resumeHelpers(): void {
    for (const chat of this.chats()) {
      for (const [dutyId, entry] of Object.entries(this.kept(chat).pending ?? {})) {
        this.log(`duty ${chat.slice(0, 8)}/${dutyId}: waiting again for its helper from ${new Date(entry.at).toISOString()}`);
        void this.runDuty(chat, { id: dutyId }, entry.trigger, entry);
      }
    }
  }

  /**
   * A board's check-in setting: the one its file holds, else every 2 hours from the agent's or root chat's start (Prime's CHECK_IN_MS). A
   * walk's test agent gets no check-in until one is set for it.
   */
  private checkInState(chat: string, file: Readonly<DutyFile> = this.kept(chat)): CheckInState | null {
    if (file.checkIn) return file.checkIn;
    return this.agents.store.isTest(chat) ? null : { everyMs: DEFAULT_CHECK_IN_MS, pausedUntil: null, lastAt: null };
  }

  /**
   * The check-in as it runs, in Prime's shape (shared/types.ts `CheckInState`): while the board has no open step it runs daily (Prime's
   * `planCheckIn`), `everyMs` reads that daily interval and `planEveryMs` the setting. The board is the last one read, and a board never read
   * counts as open, as Prime counts a chat it has no plan for.
   */
  checkIn(id: string): CheckInView {
    const chat = this.chatId(id);
    const state = this.checkInState(chat);
    if (!state) return { everyMs: DEFAULT_CHECK_IN_MS, paused: false, pausedUntil: null, nextAt: null, lastAt: null };
    const now = Date.now();
    const paused = state.pausedUntil === "forever" || (typeof state.pausedUntil === "number" && state.pausedUntil > now);
    const cached = this.cache.get(chat);
    const everyMs = planEveryMs(state.everyMs, cached ? planHasOpenStep(cached.board) : true);
    const base = state.lastAt ?? this.agents.record(chat)?.createdAt ?? this.threads.thread(this.threadOf(chat))?.createdAt ?? now;
    const runs = this.peek(chat)?.runs[CHECK_IN_DUTY_ID];
    return {
      everyMs, ...(everyMs !== state.everyMs ? { planEveryMs: state.everyMs } : {}), paused, pausedUntil: paused ? state.pausedUntil : null,
      nextAt: paused ? (state.pausedUntil === "forever" ? null : Math.max(state.pausedUntil as number, base + everyMs)) : base + everyMs, lastAt: state.lastAt,
      ...(state.job ? { job: { id: state.job.id, name: state.job.name } } : {}), ...(runs?.length ? { runs } : {}),
    };
  }

  setCheckIn(id: string, patch: CheckInPatch): CheckInView {
    const chat = this.chatId(id);
    const file = this.file(chat);
    const state: CheckInState = file.checkIn ?? { everyMs: DEFAULT_CHECK_IN_MS, pausedUntil: null, lastAt: null };
    if (patch.everyMs !== undefined) {
      if (!Number.isFinite(patch.everyMs) || patch.everyMs < 60_000) throw new Error("A check-in runs at most once a minute.");
      state.everyMs = Math.round(patch.everyMs);
    }
    if (patch.pause !== undefined) {
      const now = Date.now();
      if (patch.pause === null) state.pausedUntil = null;
      else if (patch.pause === "forever") state.pausedUntil = "forever";
      else if (patch.pause === "1h") state.pausedUntil = now + 3600_000;
      else if (patch.pause === "tomorrow") state.pausedUntil = nextRun({ kind: "daily", at: "09:00" }, now);
      else if (typeof patch.pause === "object" && Number.isFinite(patch.pause.until) && patch.pause.until > now) state.pausedUntil = Math.round(patch.pause.until);
      else throw new Error('pause is "1h", "tomorrow", "forever", { until: <ms ahead of now> } or null.');
    }
    file.checkIn = state;
    this.save(chat, file);
    return this.checkIn(chat);
  }

  /**
   * Adds a check-in run to the board's runs under `checkin`, newest first, kept as each duty's are (`keepRuns`): every run, behind a job
   * that still works, idle, started or failed to start, so a late or missing check-in reads apart from a quiet one.
   */
  private static checkInRun(file: DutyFile, run: DutyRun): DutyFile {
    file.runs = { ...file.runs, [CHECK_IN_DUTY_ID]: keepRuns([run, ...(file.runs?.[CHECK_IN_DUTY_ID] ?? [])]) };
    return file;
  }

  /** The check-in run going per board (`runCheckIn`), so a tick while one starts its job starts no second. */
  private readonly checkIns = new Map<string, Promise<void>>();

  /**
   * One check-in, as Prime's chat runs it (chat-duty-run.ts `Duties.checkIn`): no job while the last check-in job still works, none when
   * nothing is due (`checkInIdle`), else one check-in job filed under the agent as `runDutyOnce` files a duty job, with Prime's brief
   * (server/check-in-job.ts) and the run's detail file beside the duties. A job that did not start is kept in `start` and tried again under
   * its first run's name and request id, on the thread a failed try made: until 11-23 each try made a new thread and left the last one empty.
   */
  private async runCheckIn(chat: string, at: number): Promise<void> {
    const began = Date.now();
    const { job: last, start: kept } = this.file(chat).checkIn ?? {};
    const working = workingJobs(this.threads.allSummaries(), new Set(this.pendingWakes().map(wake => wake.session)));
    if (last && this.jobBusy(last, working)) {
      // A run behind the last check-in job that still works has no lights and names that job.
      this.save(chat, Boards.checkInRun(this.file(chat), { at, trigger: "schedule", ms: 0, lights: [], job: { id: last.id, name: last.name } }));
      this.log(`check-in ${chat.slice(0, 8)}: skipped, the last check-in job ${last.name} still works`);
      return;
    }
    const board = await this.board(chat);
    const record = this.agents.record(chat);
    // The check-in job runs on this box, so it is pointed at the brief this box holds: the agent's own, or for an agent of another box
    // this box's copy of its folder (folder-copy.ts). It counts only when the file holds text.
    const briefFile = record ? join(this.agents.folderDirOn(record), "brief.md") : undefined;
    const brief = briefFile && readFileSafe(briefFile).trim() ? briefFile : undefined;
    const precheck = checkInPrecheck(board, this.chatAgents(chat), working, new Set((await this.owners.stuck(chat)).map(item => item.id)));
    const lights = checkInLights(precheck);
    const runOf = (extra: Partial<DutyRun> = {}): DutyRun => ({ at, trigger: "schedule", ms: Date.now() - began, lights, ...extra });
    if (checkInIdle(precheck, { brief })) {
      this.save(chat, Boards.checkInRun(this.file(chat), runOf()));
      this.log(`check-in ${chat.slice(0, 8)}: nothing due, no job`);
      return;
    }
    const taken = new Set(this.threads.threadsList().map(thread => thread.name));
    const first = checkInJobName(this.nameOf(chat), at);
    const name = kept?.name ?? (taken.has(first) ? datedName(first, at) : first);
    const run = kept?.at ?? at;
    const dir = join(this.dir(chat), "check-ins");
    mkdirSync(dir, { recursive: true });
    const detail = join(dir, `checkin-${runStamp(at)}.md`);
    writeFileSync(detail, checkInDetail(precheck, at), { mode: 0o600 });
    const thread = this.threadOf(chat);
    const work = this.threads.thread(thread);
    let job = kept?.job;
    let submitted: { submission: number };
    try {
      if (!job) {
        // On the host's job default, as a duty job (`startDutyJob`).
        job = await this.threads.create({ name, ...(work?.cwd ? { cwd: work.cwd } : {}) }, made => {
          this.store.state.threads[made.id] = { kind: "job", parent: chat };
          this.store.saveState([made.id]);
          this.agents.alias(made.id, chat);
        });
        await this.threads.refresh().catch(() => undefined);
      }
      // The brief names the board at the job's own thread, so a step the job adds is its own from that write (`apply`, `ownBoardApi`).
      const own = this.ownBoardApi(chat, job.id);
      const text = checkInJobBrief({
        agent: this.nameOf(chat), workThread: thread, job: name, at, prompt: checkInPrompt(precheck, { brief }), detail,
        boardApi: own ?? this.boardApi(thread), steerApi: `${this.selfUrl}/api/threads/${thread}/job-steer`, itemsApi: `${this.selfUrl}/api/c/${thread}/items`,
        ...(own ? { jobsBoardApi: this.boardApi(thread) } : {}),
      });
      submitted = await this.host.submit(job.id, { text, requestId: `checkin:${chat}:${run}`, entry: { kind: "agent.message", data: { from: chat, via: "check-in" } } });
    } catch (error) {
      // As Prime's chat does, a job that did not start is tried again in CHECK_IN_RETRY_MS (slack green guy 10-12: "daemon client closed").
      const failed = this.file(chat);
      if (failed.checkIn) {
        failed.checkIn.start = { at: run, name, ...(job ? { job: { id: job.id } } : {}) };
        failed.checkIn.lastAt = at - this.checkIn(chat).everyMs + CHECK_IN_RETRY_MS;
      }
      this.save(chat, Boards.checkInRun(failed, runOf({ detail, error: `the check-in job did not start, so it tries again in 5 min: ${String(error)}` })));
      throw new Error(`the check-in job did not start, so it tries again in 5 min: ${String(error)}`);
    }
    const file = this.file(chat);
    delete file.checkIn?.start;
    if (file.checkIn) file.checkIn.job = { id: job.id, name, submission: submitted.submission };
    else file.checkIn = { everyMs: DEFAULT_CHECK_IN_MS, pausedUntil: null, lastAt: at, job: { id: job.id, name, submission: submitted.submission } };
    this.save(chat, Boards.checkInRun(file, runOf({ detail, job: { id: job.id, name, submission: submitted.submission } })));
    this.log(`check-in ${chat.slice(0, 8)}: started ${name}`);
    void this.reportCheckIn(chat, { id: job.id, submission: submitted.submission });
  }

  /**
   * Posts what the check-in job sent with send_message to the work thread as `[check-in]` inputs (`relaySends`). Its final answer stays in
   * the job, as a Prime check-in job reports only through agent_message: on 11-22 the fable auditor's job ended on "Nothing changed", and
   * posting that answer cost the work thread a turn that said "Nothing to change on the board".
   */
  private async reportCheckIn(chat: string, job: { id: string; submission: number }): Promise<void> {
    if (this.relaying.has(job.id)) return;
    this.relaying.add(job.id);
    try {
      for (;;) {
        try {
          await this.sendCheckInReport(chat, job);
          return;
        } catch (error) {
          // A job on a box that is away reports once its link is back, instead of a failed try on each 30 s tick (2 a minute for ag_5180-designer on 11-27).
          if (!isHostAway(error) || !this.whenBoxUp || this.stopping.signal.aborted) throw error;
          this.log(`check-in ${chat.slice(0, 8)}: its job's report waits for ${error.box}, offline since ${new Date(error.since).toISOString()}`);
          if (!(await this.untilBoxUp(error))) return;
        }
      }
    } catch (error) {
      this.log(`check-in ${chat.slice(0, 8)}: its job's report did not reach the work thread: ${String(error)}`);
    } finally {
      this.relaying.delete(job.id);
    }
  }

  /** Settles true once the box's link is up after the call failed (`whenBoxUp`), or false when this server stops first. */
  private untilBoxUp(away: HostAway): Promise<boolean> {
    const signal = this.stopping.signal;
    return new Promise<boolean>(resolve => {
      const stop = (): void => resolve(false);
      signal.addEventListener("abort", stop, { once: true });
      void this.whenBoxUp!(away.box, away.since).then(() => (signal.removeEventListener("abort", stop), resolve(true)));
    });
  }

  private async sendCheckInReport(chat: string, job: { id: string; submission: number }): Promise<void> {
    if (!(await this.relaySends(chat, job.id, job.submission, "check-in", "checkin-report"))) return;
    const file = this.file(chat);
    if (file.checkIn?.job?.id === job.id) {
      file.checkIn.job.reported = true;
      this.save(chat, file);
    }
  }

  /** The jobs whose archive is going now (`archiveCheckIn`, `archiveFailedJobs`), so a tick starts each once. */
  private readonly archiving = new Set<string>();

  /** Each chat's root jobs whose thread failed and is still listed. A job from before its chat had an agent record names the work thread as its parent. */
  private failedJobs(): Map<string, DurableThread[]> {
    const failed = new Map<string, DurableThread[]>();
    for (const row of this.threads.threadsList()) {
      if (row.status !== "failed" || row.archived) continue;
      const meta = this.threads.meta(row.id);
      if (meta.kind !== "job" || !meta.parent) continue;
      const chat = this.chatId(meta.parent);
      failed.set(chat, [...(failed.get(chat) ?? []), row]);
    }
    return failed;
  }

  /**
   * Archives a duty's failed jobs once a later run of the duty started a job, so the Jobs list and Settings > Hosts > Failed keep a failed
   * duty job only while it is the duty's newest. A job is the duty's by a run that names it or by its name (`isDutyJobName`), since its
   * run leaves the kept runs. On 11-29 Failed still listed 30 duty jobs of seo, vent, chrome extension and mcp that failed on pi-pool
   * token errors from 11-10 to 11-16.
   */
  private async archiveFailedJobs(chat: string, duty: Duty, runs: readonly DutyRun[], failed: readonly DurableThread[]): Promise<void> {
    const later = keepRuns(runs).find(run => run.job && !run.sent);
    if (!later) return;
    const named = new Set(runs.flatMap(run => run.job ? [run.job.id] : []));
    for (const row of failed) {
      if (row.id === later.job!.id || row.createdAt >= later.at || this.archiving.has(row.id) || !(named.has(row.id) || isDutyJobName(duty, row.name))) continue;
      this.archiving.add(row.id);
      try {
        this.threads.put(await this.host.set(row.id, { archived: true }));
        this.log(`duty ${chat.slice(0, 8)}/${duty.id}: archived its failed job ${row.name}, since a later run started ${later.job!.name}`);
      } catch (error) {
        this.log(`duty ${chat.slice(0, 8)}/${duty.id}: archiving its failed job ${row.name} failed: ${String(error)}`);
      } finally {
        this.archiving.delete(row.id);
      }
    }
  }

  /**
   * Archives a check-in job that reported and has ended (`jobEnded`), so the
   * agent's Jobs list keeps only the check-in at work. Its own `rlm.create_session` jobs are threads of their own and stay.
   */
  private async archiveCheckIn(chat: string, job: string): Promise<void> {
    if (this.archiving.has(job)) return;
    this.archiving.add(job);
    try {
      // A check-in job that failed stays listed, so the Jobs list and the fable sweep's job_failed item still show it.
      if (this.threads.thread(job)?.status === "failed" || !(await this.jobEnded(job).catch(() => false))) return;
      this.threads.put(await this.host.set(job, { archived: true }));
      const file = this.file(chat);
      if (file.checkIn?.job?.id === job) {
        file.checkIn.job.archived = true;
        this.save(chat, file);
      }
    } catch (error) {
      this.log(`check-in ${chat.slice(0, 8)}: archiving ${job} failed: ${String(error)}`);
    } finally {
      this.archiving.delete(job);
    }
  }

  /**
   * Delivers a message to a job of the agent, by its name or session id, as an input from `from` (Prime's `Chats.steerJob`, which a check-in job
   * calls through scripts/job-steer.ts). A job inside the work thread is out of reach of another thread's `agent_message`, so the check-in job
   * steers through this. A job that is working takes it as a steer, and an idle one as a new turn.
   */
  async steerJob(id: string, input: { job?: unknown; text?: unknown; from?: unknown }): Promise<{ job: string; submission: number }> {
    if (typeof input.job !== "string" || !input.job.trim() || typeof input.text !== "string" || !input.text.trim()) throw new Error("A job steer is { job: <name or session id>, text }.");
    const chat = this.chatId(id);
    const thread = this.threadOf(chat);
    const wanted = input.job.trim();
    const all = this.threads.allSummaries({ archived: false });
    // The agent's root jobs, such as its duty and check-in jobs, and every conversation inside one or inside the work thread: on 11-22 the
    // agent factory check-in could not chase the subagents of a duty job, which this list missed.
    const roots = new Set(all.filter(a => a.kind === "job" && a.conversation === 1 && a.parent?.id === chat).map(a => a.thread));
    const jobs = all.filter(a => a.kind === "job" && (a.parent?.id === chat || (a.conversation !== 1 && (a.thread === thread || roots.has(a.thread)))));
    const target = jobs.find(a => a.name === wanted) ?? jobs.find(a => a.id === wanted || (a.conversation === 1 && a.thread === wanted));
    if (!target) throw new Error(`No job ${wanted} of ${this.nameOf(chat)}; its jobs are ${jobs.map(a => a.name).join(", ") || "none"}.`);
    const from = typeof input.from === "string" && input.from.trim() ? input.from.trim() : chat;
    const submitted = await this.host.submit(target.thread, {
      ...(target.conversation !== 1 ? { conversation: target.conversation } : {}), text: input.text, whenBusy: "steer",
      requestId: `steer:${target.id}:${Date.now()}`, entry: { kind: "agent.message", data: { from, via: "job-steer" } },
    });
    return { job: target.name, submission: submitted.submission };
  }

  // The clock: due check-ins, duties and wakes

  start(everyMs = 30_000): void {
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    this.putsStopped = false;
    for (const chat of this.unput.keys()) void this.putBoards(chat);
    this.resumeHelpers();
    this.timer = setInterval(() => void this.tick().catch(error => this.log(`board tick failed: ${String(error)}`)), everyMs);
    this.stopWakes = startThreadWakes({
      wakes: this.db.wakes, host: this.host, log: this.log, checkOn: thread => this.checkOn(thread), ...this.wakeHooks,
      archived: thread => this.threads.thread(thread)?.archived === true,
    });
  }
  stop(): void {
    // A helper at work runs on outside this process, and its wait ends here with its pending entry kept for the next server process.
    this.stopping.abort();
    this.putsStopped = true;
    clearInterval(this.timer);
    clearTimeout(this.snoozeTimer);
    this.stopWakes?.();
  }

  /**
   * One pass of the clock: each board's due check-in and due duties, a run's text that no job took yet, and a duty job's report that a
   * restart of this server cut off. It reads each duties file as kept, with no copy: with 17 agents, about 120 duties and files of up to
   * 255 KB, a pass that copied the file per duty held the server's loop 2.6 to 3.3 s on 11-29 (~/work/p155-sweep/rig-split.md).
   *
   * The loop gets a turn after each chat, so a call that arrives in a pass waits for one chat's work: as one block the pass held the loop
   * 304 to 488 ms, 18 times between 23:07Z and 23:23Z on 11-28 (`late` on the server's request lines). A pass that finds the server
   * stopped after a turn ends there, since the next server process runs what is due.
   */
  async tick(now = Date.now()): Promise<void> {
    const failedJobs = this.failedJobs();
    for (const chat of this.chats()) {
      const file = this.kept(chat);
      const failed = failedJobs.get(chat);
      const state = this.checkInState(chat, file);
      const last = state?.job;
      // A check-in job that has not ended passes its new sends; one a restart of this server cut off goes under the same request id, so it lands once.
      if (last?.submission !== undefined && !last.reported && !this.relaying.has(last.id)) void this.reportCheckIn(chat, { id: last.id, submission: last.submission });
      if (last?.reported && !last.archived) void this.archiveCheckIn(chat, last.id);
      if (state && !this.checkIns.has(chat)) {
        // The last board read sets the interval (`checkIn`); a board never read is read now, so one with no open step waits a day.
        if (!this.cache.has(chat)) await this.known(chat).catch(() => null);
        const view = this.checkIn(chat);
        if (view.nextAt !== null && view.nextAt <= now) {
          this.save(chat, { ...file, checkIn: { ...state, lastAt: now } });
          const run = this.runCheckIn(chat, now).catch(error => this.log(`check-in ${chat}: ${String(error)}`)).finally(() => this.checkIns.delete(chat));
          this.checkIns.set(chat, run);
        }
      }
      // Each due duty runs on its own; runDuty writes the duties file itself, so the tick does not wait for a helper.
      for (const duty of file.duties) {
        const runs = file.runs[duty.id] ?? [];
        const start = file.starts?.[duty.id];
        if (start && start.retryAt <= now) void this.retryDutyStart(chat, duty.id);
        // The newest job a run started passes its new sends until it ended, each under the same request id as before a restart, so it lands once.
        const started = keepRuns(runs).find(run => run.job && !run.sent)?.job;
        if (started?.submission !== undefined && !started.reported && !this.relaying.has(started.id) && this.threads.thread(started.id)) {
          void this.reportDutyJob(chat, duty, started.id, started.submission);
        }
        if (failed) void this.archiveFailedJobs(chat, duty, runs, failed);
        if (due(duty, now)) void this.runDuty(chat, duty, "schedule");
        else if (duty.status === "active" && this.boxLink && !this.dutyRuns.has(`${chat}/${duty.id}`)) {
          const missed = hostBackDue(runs, this.boxLink);
          if (missed !== undefined) {
            this.log(`duty ${chat.slice(0, 8)}/${duty.id}: ${runs.find(run => run.at === missed)!.away} is back, rerunning the run of ${new Date(missed).toISOString()}`);
            void this.runDuty(chat, duty, "schedule", undefined, missed);
          }
        }
      }
      await yieldLoop();
      if (this.stopped) return;
    }
    void this.owners.tick(now).catch(error => this.log(`owners tick failed: ${String(error)}`));
    await this.dropArchivedTests();
  }

  /** True once `stop` ran and until the next `start`: a pass or a notice in progress ends at its next turn. */
  get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  /**
   * Removes what the data dir keeps for each archived test agent: its duties file, which holds the paused Area review every new agent gets
   * (app.ts `commonDuties`), and the folder beside it. Nothing removed them before 11-29, when 480 of the 508 folders under `agents/` and
   * 440 of the 541 duties files belonged to archived test agents. It runs on each pass, so a file a late turn wrote again goes too.
   */
  private async dropArchivedTests(): Promise<void> {
    let read = 0;
    for (const record of this.agents.list()) {
      if (!record.test || !record.archived) continue;
      // Each record costs two file checks (`dir`), and the box held 480 archived test agents on 11-29, so the loop gets a turn every 50.
      if (++read % 50 === 0) {
        await yieldLoop();
        if (this.stopped) return;
      }
      const key = this.dutiesKey(record.id);
      if (this.db.duties.peek(key) === undefined) continue;
      void this.db.duties.remove(key).catch(error => this.log(`duties of test agent ${record.id} were not removed: ${String(error)}`));
      rmSync(dirname(join(this.store.dir, key)), { recursive: true, force: true });
    }
  }

  /**
   * Whether a work thread's own conversation runs a turn. pi-host reads a thread as running while any job conversation in it runs, and on
   * 10-29 that kept agent factory's work thread, with two jobs live all day, from its first check-in for an hour after its turn ended.
   */
  rootRunning(thread: string): boolean {
    const root = this.threads.tree(thread).find(node => node.id === 1);
    return root ? root.status === "running" : this.threads.thread(thread)?.status === "running";
  }

  /** The wakes the ticker still owes at `now` (`owedWakes`), as the step owners read them. */
  owedWakes(now: number): Promise<Wake[]> {
    return this.db.wakes.owed(now);
  }

  /**
   * Sets a wake for a thread's conversation, as the board skill's `board.wake(...)` asks for it from a durable thread's kernel: a run, a time
   * or a check (server/wakes.ts). The same file id twice writes one file, so a retried request sets one wake. The wake goes back to the thread
   * that armed it. Until 11-20 a job thread aliased to an agent had its wakes set on the agent's work thread, where its conversation is missing,
   * so the 22 job wakes set there from 10-29 to 11-19 failed on every tick and their jobs slept until someone messaged them.
   */
  /** The chat server's own port, which a test agent's fenced duty helper reaches through its chat proxy. */
  helperChatPort = 5184;

  /**
   * The fence a test agent's duty helper runs under, the one pi-host gives its kernels (pi-host fence.ts): a helper is a command the agent
   * may set itself, and this server runs it outside pi-host. Its network reaches this server only as the agent (fence-guard.ts).
   */
  private async helperFence(agent: AgentRecord, cwd: string, dir: string): Promise<string[]> {
    // Its checkouts' secret files, walked off this server's loop (pi-host fence.ts `secretsReady`).
    await secretsReady();
    const fence = setupFence({ agent: agent.id, dir: this.agents.folderDirOn(agent), ...agent.overlays ? { overlays: agent.overlays } : {}, ...agent.corrections ? { corrections: agent.corrections } : {}, ...agent.harnessGlobal ? { harnessGlobal: agent.harnessGlobal } : {} }, { cwd, sessionDir: dir });
    const reads = helperReads(`http://127.0.0.1:${this.helperChatPort}`);
    if (process.platform !== "linux") return [...fenceCommand(fence), ...reads];
    return [...fenceCommand({ ...fence, net: await fenceNet(agent.id, this.helperChatPort, "apps-chat", process.platform, agent.refuseHosts) }), ...reads];
  }

  async addWake(id: string, body: Record<string, unknown>): Promise<ReturnType<typeof armWake>> {
    const thread = this.wakeThread(id);
    if (!this.threads.thread(thread)) await this.threads.refresh().catch(() => undefined);
    if (!this.threads.thread(thread)) throw new Error(`No thread ${thread}.`);
    // A check runs its command here, outside the test agent's fence (pi-host test-fence.ts), so a test agent's thread sets no check wake.
    if (this.agents.store.isTest(thread) && parseArm(thread, body, Date.now()).wake.on.kind === "check") {
      throw new Error(`This agent's thread sets no check wake. Set a time wake, board.wake(at=...), and look then.`);
    }
    return armWake(this.db.wakes, thread, body);
  }

  /**
   * The wakes set on a thread's conversation that have not gone out yet, each with its id, which pi-host reads to keep a child running until
   * they do and a thread reads to name the one it cancels (`dropWake`).
   */
  wakes(id: string, conversation: number): (Wake & { id: string })[] {
    const session = wakeSession(this.wakeThread(id), conversation);
    return this.db.wakes.list().filter(({ wake }) => wake.session === session).map(entry => ({ id: entry.id, ...entry.wake }));
  }

  /**
   * Deletes one wake of this thread that has not gone out, by its id, on any conversation, the work thread's too. A wake is a chat.sqlite
   * row, so deleting its file in the wakes folder, which agents did before the move, cancels nothing. Answers whether one went.
   */
  dropWake(id: string, wakeId: string): boolean {
    const thread = this.wakeThread(id);
    if (!this.db.wakes.list().some(entry => entry.id === wakeId && wakeTarget(entry.wake.session).thread === thread)) return false;
    void this.db.wakes.remove(wakeId);
    this.log(`wakes: dropped ${wakeId}, cancelled by request`);
    return true;
  }

  /**
   * Deletes the wakes set on a thread's conversation that have not gone out, which pi-host asks for when a job is removed, so a removed job's
   * check stops running and its wake never reaches it. Returns how many went.
   */
  dropWakes(id: string, conversation: number): number {
    const session = wakeSession(this.wakeThread(id), conversation);
    const dropped = this.db.wakes.list().filter(({ wake }) => wake.session === session);
    for (const { id } of dropped) void this.db.wakes.remove(id);
    if (dropped.length) this.log(`wakes: dropped ${dropped.length} of ${session}, a removed job`);
    return dropped.length;
  }

  /** The wakes not gone out yet on any conversation of these threads, as an agent's Threads tab lists them. */
  wakesOn(threads: ReadonlySet<string>): Wake[] {
    return this.pendingWakes().filter(wake => threads.has(wakeTarget(wake.session).thread));
  }

  /** Every wake that has not gone out yet. */
  private pendingWakes(): Wake[] {
    return this.db.wakes.list().map(({ wake }) => wake);
  }

  /** The thread a wake request names: a thread id as it is, and an agent id as the agent's work thread. */
  private wakeThread(id: string): string {
    return id.startsWith("ag_") ? this.threadOf(id) : id;
  }
}
