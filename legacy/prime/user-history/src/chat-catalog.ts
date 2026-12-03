import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, unlinkSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { performance as loopPerformance } from "node:perf_hooks";
import { basename, dirname, join } from "node:path";
import { parseSkillBlock, type SessionSummary } from "prime-agent";
import { keptFirst, taskText } from "./first-task.ts";
import { FIRST_TASK_CHARS } from "./first-task-chars.ts";
import { DaemonClient, onPiHost } from "./daemon-sdk.ts";
import { fullListInWorker } from "./full-list.ts";
import { noteWork } from "./chat-latency.ts";
import type { ChatLabels } from "./chat-labels.ts";
import { keptChatAgents, queuedBelowIndex, stepSessions, withPoolBelow, withQueue, withRates, withSlotParks, withWaits, type SubagentSession } from "./chat-agents.ts";
import { RowOrder } from "./catalog-rows.ts";
import { hostExecFile } from "./spawn-host.ts";
import { type FileSlotPark, heldSlotParkReads, poolPark, readRowSlotPark, type SlotPark, takeSlotParkReads } from "./slot-park.ts";
import { type Cut, cutActivity, SessionCuts, type CutSource } from "./cut-end.ts";
import { planCounts } from "./shared/chat-board.ts";
import { unreadCount } from "./shared/chat-feed.ts";
import type { Chats } from "./chats.ts";
import type { ChatReadState } from "./chat-read-state.ts";
import type { OriginResolver, ThreadOrigin, ThreadOrigins } from "./thread-origin.ts";
import { type IndexChange, SessionIndex } from "./session-index.ts";
import { treeWakeIndex, type Wake } from "./wakes.ts";
import { mirrorPath, remotePath, type HostCatalogs } from "./host-catalogs.ts";
import { SessionPeer } from "./session-peer.ts";
import { sessionBornAt, UNLISTED_LIVE_MS } from "./shared/duty-fixes.ts";
import type { Host } from "./hosts.ts";
import type { ChatAgent, ChatBriefState, CheckInState, ChildAgent, QueuePlace, TokenRate, ChildPulse, ChildUsage, Pulse, RunWait, SessionPulse, SessionRow, SessionsEvent, ThreadLabels, ThreadMessage, ThreadSchedule, Workspace } from "./shared/types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The chats' agents a run saves in its data dir as it quiesces or stops (`Catalog.save`); the next start reads the file once and deletes it. */
export const AGENTS_FILE = "chat-agents.json";
type SavedAgents = { savedAt: string; chats: Record<string, readonly ChatAgent[]> };
/**
 * The agents in a saved file, which is deleted as it is read, so a run that ends without a stop (a crash) leaves none for the start after it,
 * and that start projects as before. Undefined for no file or one of another shape.
 */
function takeSavedAgents(path: string): ReadonlyMap<string, readonly ChatAgent[]> | undefined {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return undefined; }
  try { unlinkSync(path); } catch (error) { process.stderr.write(`catalog: deleting ${path}: ${error instanceof Error ? error.message : String(error)}\n`); }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (!isRecord(parsed) || !isRecord(parsed.chats)) return undefined;
  const chats = new Map<string, readonly ChatAgent[]>();
  for (const [id, agents] of Object.entries(parsed.chats)) if (Array.isArray(agents) && agents.every(isRecord)) chats.set(id, agents as unknown as ChatAgent[]);
  return chats;
}

/**
 * What a run read from session file heads (each file's origin, first task and title), saved beside AGENTS_FILE as it quiesces for the next start.
 * The first projection after a start read the head of every listed file: in the CPU profile of the run started at 03:31:39Z on 10-25 that was
 * 3.1 s of fileDecides and 1.4 s of firstTask on the main thread between 3.5 and 10.2 s after the start, in blocks of 256 rows, and at the
 * 06:17:13Z start an api/threads/<id>/agents read in that window took 2.2 s (d7 counted 06:17Z dirty). On a scratch serve on a copy of
 * browser-chat on 10-25 the saved heads (10.7 MB for 5,544 rows) cut the first projection's own code from 3.4 and 4.4 s to 0.42 s. Each value
 * is final once read, so the start takes them as they are, and the file stays until the next stop writes it again. Until 11-03 the start
 * deleted it, so a run that never saved left none: systemd killed the 18:57:45Z stop after 90 s, and the 18:59:16Z start spent 9.5 s in
 * fileOrigin and 4.0 s in scanFirst on the main thread against 60 to 93 ms and 150 to 290 ms at other starts that day, and its loop stalled 1.2 s.
 */
export const HEADS_FILE = "chat-heads.json";

/**
 * The session file tails a run read (`SessionCuts` and the slot-park readings), saved beside AGENTS_FILE as it quiesces for the next start. Each
 * start read the tail of every stopped job again, up to 4 MB each: in the CPU profile of the run started at 18:19:36Z on 10-28 that was 6.6 s
 * of readTail on the main thread between 6 and 25 s after the start, and an api/threads/<id>/older read in that window took 1.2 s. Each
 * reading carries the key it was read at (the daemon row's modified time and message count, or the file's size and mtime), so a file that
 * changed since is read again. The file stays until the next stop writes it again, as HEADS_FILE does, so a stop that systemd killed costs
 * only what changed since the last saved stop.
 */
export const TAILS_FILE = "chat-tails.json";
function takeSavedTails(path: string, cuts: SessionCuts): void {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return; }
  if (!isRecord(parsed)) return;
  cuts.take(parsed.cuts);
  takeSlotParkReads(parsed.parks);
}

/** The refusal for a session no box's rows place while another box has not listed yet (`Catalog.unplaced`). */
export const unplacedMessage = (id: string): string => `Session ${id.slice(0, 8)} is not on this box, and another box has not listed its sessions yet.`;
type SavedHeads = { savedAt: string; origins: Record<string, ThreadOrigin>; firsts: Record<string, string>; titles: Record<string, string> };
const strings = (value: unknown): [string, string][] => isRecord(value) ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string") : [];
function takeSavedHeads(path: string, origins: ThreadOrigins): void {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return; }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return; }
  if (!isRecord(parsed)) return;
  origins.take(strings(parsed.origins).filter((entry): entry is [string, ThreadOrigin] => entry[1] === "user" || entry[1] === "agent"));
  for (const [file, first] of strings(parsed.firsts)) if (!fileFirsts.has(file)) fileFirsts.set(file, first);
  for (const [file, title] of strings(parsed.titles)) if (!fileTitles.has(file)) fileTitles.set(file, title);
}
/** The heads of the files in `files` this process knows, in the saved shape. */
function heldHeads(files: ReadonlySet<string>, origins: ThreadOrigins): SavedHeads {
  const pick = <V>(map: ReadonlyMap<string, V>): Record<string, V> => Object.fromEntries([...map].filter(([file]) => files.has(file)));
  return { savedAt: new Date().toISOString(), origins: pick(origins.decisions()), firsts: pick(fileFirsts), titles: pick(fileTitles) };
}

const FIRST_MESSAGE_SCAN_BYTES = 4 * 1024 * 1024;
/** cron_list fans out to every worker; roster activity must not repeat that work. */
const SCHEDULE_REFRESH_MS = 30_000;

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
}

/** A session file's first user message as `scanFirst` reads it, from byte `from` on: the message, "" past FIRST_MESSAGE_SCAN_BYTES, or the byte
 * after the last whole line it read, where the next scan of the same file can start. */
type FirstScan = { first: string } | { first?: undefined; upTo: number };
const USER_MARK = Buffer.from('"user"');

function scanFirst(sessionFile: string, from: number): FirstScan | undefined {
  let fd: number;
  try { fd = openSync(sessionFile, "r"); } catch { return undefined; }
  try {
    const chunk = Buffer.alloc(64 * 1024);
    let carry = Buffer.alloc(0);
    // A file shorter than the byte the last read reached was rewritten (a repair), so it is read from its start again.
    let at = from <= fstatSync(fd).size ? from : 0;
    while (at - carry.length < FIRST_MESSAGE_SCAN_BYTES) {
      const read = readSync(fd, chunk, 0, chunk.length, at);
      if (read === 0) return { upTo: at - carry.length };
      at += read;
      const block = carry.length ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
      let start = 0;
      for (let newline = block.indexOf(0x0a); newline >= 0; start = newline + 1, newline = block.indexOf(0x0a, start)) {
        const line = block.subarray(start, newline);
        if (line.indexOf(USER_MARK) < 0) continue;
        try {
          const entry: unknown = JSON.parse(line.toString("utf8"));
          if (isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") return { first: userText(entry.message.content) };
        } catch { /* a line that is not JSON */ }
      }
      carry = Buffer.from(block.subarray(start));
    }
    return { first: "" };
  } finally { closeSync(fd); }
}

/**
 * The first user message stored in a session file. Undefined when the file is missing or has no user message yet; an empty string when none
 * appears in the first FIRST_MESSAGE_SCAN_BYTES.
 */
export function fileFirstMessage(sessionFile: string): string | undefined { return scanFirst(sessionFile, 0)?.first; }

function messageTitle(first: string): string {
  const skill = parseSkillBlock(first);
  const text = skill ? skill.userMessage ?? "" : /^\s*<(?:skill|system|instructions)(?:\s|>)/i.test(first) ? "" : first;
  return text.replace(/\s+/g, " ").trim().slice(0, 100);
}

/** What a session file's daemon row says about its writes: a new message or write changes it, so a read that found nothing waits for it to change. */
type FileRow = Pick<SessionSummary, "sessionFile"> & Partial<Pick<SessionSummary, "modified" | "messageCount" | "lastActivityAt">>;
const writeKey = (row: FileRow): string => `${row.modified ?? ""}|${row.messageCount ?? ""}|${row.lastActivityAt ?? ""}`;

/**
 * Session files that held no first user message when read, with the row's `writeKey` then and the byte the read reached, or null for one
 * scanned past FIRST_MESSAGE_SCAN_BYTES (it never gets one). Measured 10-13 on the live list: 498 of 1,372 rows, mostly subagent sessions,
 * were read again on every projection, about 560 MB and half of the service's main-thread time. Measured 10-18: a stat per such row on every
 * projection, and a failed open for each of the other box's rows with no local copy yet, still took 1.3 s of every 20 s of the service's main
 * thread, so a file is read again only once its row changes. A working session's row changes on every roster update, and until 10-19 each
 * change read its file from the start again (fileFirstMessage was 193 MB of the 3.4 GB a scratch serve allocated in 30 s), so a read goes on
 * from the byte the last one reached: a session file only grows at its end.
 */
const noFirst = new Map<string, { key: string; upTo: number } | null>();
function storedFirst(row: FileRow & { sessionFile: string }): string | undefined {
  const readAt = noFirst.get(row.sessionFile);
  if (readAt === null) return "";
  const key = writeKey(row);
  if (readAt?.key === key) return undefined;
  const scan = scanFirst(row.sessionFile, readAt?.upTo ?? 0);
  if (scan?.first) noFirst.delete(row.sessionFile);
  else noFirst.set(row.sessionFile, scan?.first === "" ? null : { key, upTo: scan && "upTo" in scan ? scan.upTo : 0 });
  return scan?.first;
}

/** Title text of each session file's first user message. A session file only grows at its end, so a found entry never changes. */
const fileTitles = new Map<string, string>();

/** The raw first user message of each session file, cut to 2000 characters, for derived display names. */
const fileFirsts = new Map<string, string>();
/** Session files with no task in the file or beside it, with the row's `writeKey` then: neither is read again until the row changes. */
const noTask = new Map<string, string>();
/**
 * The first task text of a session: a subagent's spawn prompt, else the stored first user message, else the daemon's `firstMessage`. Empty when
 * there is none yet. A subagent's prompt is read first: its file holds no user message, and on 10-18 scanning up to FIRST_MESSAGE_SCAN_BYTES of
 * each one for none took 40% of the first projection after a restart.
 */
export function firstTask(row: Pick<SessionSummary, "firstMessage"> & Partial<Pick<SessionSummary, "parentSessionId">> & FileRow): string {
  if (row.sessionFile) {
    const cached = fileFirsts.get(row.sessionFile);
    if (cached !== undefined) return cached;
    const key = writeKey(row);
    if (noTask.get(row.sessionFile) !== key) {
      const file = { ...row, sessionFile: row.sessionFile };
      const first = row.parentSessionId ? subagentPrompt(row.sessionFile) || storedFirst(file) : storedFirst(file) || subagentPrompt(row.sessionFile);
      if (first) { const cut = taskText(first).slice(0, FIRST_TASK_CHARS); fileFirsts.set(row.sessionFile, cut); noTask.delete(row.sessionFile); return cut; }
      noTask.set(row.sessionFile, key);
    }
  }
  return row.firstMessage === NO_MESSAGES ? "" : taskText(row.firstMessage ?? "");
}
/** The daemon's `firstMessage` for a session with no message yet: a placeholder, not a task. */
const NO_MESSAGES = "(no messages)";
/** A subagent's session file holds no user message: its task is the `prompt` of the rlm-subagent.json beside it. */
function subagentPrompt(sessionFile: string): string {
  try {
    const record: unknown = JSON.parse(readFileSync(join(dirname(sessionFile), "rlm-subagent.json"), "utf8"));
    return isRecord(record) && typeof record.prompt === "string" ? record.prompt : "";
  } catch { return ""; }
}

function storedTitle(row: FileRow): string | undefined {
  if (!row.sessionFile) return undefined;
  const cached = fileTitles.get(row.sessionFile);
  if (cached !== undefined) return cached;
  const first = storedFirst({ ...row, sessionFile: row.sessionFile });
  if (first === undefined) return undefined;
  const title = messageTitle(first);
  fileTitles.set(row.sessionFile, title);
  return title;
}

/**
 * A thread's title: the native session name, else the first user message stored in the session file, else the folder name. The daemon's
 * `firstMessage` is used only until the file has a user message: for a live thread it is the first user message still in memory, which after a
 * compaction or a resume is a later message, so a title built from it changes.
 */
export function sessionTitle(row: Pick<SessionSummary, "sessionName" | "firstMessage"> & FileRow & { cwd?: string }): string {
  const name = row.sessionName?.replace(/\s+/g, " ").trim();
  if (name) return name;
  const text = storedTitle(row) ?? messageTitle(row.firstMessage ?? "");
  return text || (row.cwd ? basename(row.cwd) : "") || "New chat";
}

/**
 * A row as the last projection built it, with what it was built from: the daemon's summary object (the copy keeps an unchanged row's object
 * across roster updates), the read marker, labels, schedule, subtree numbers, origin, box and the owner's archive. On 10-18 a scratch serve
 * on this box's 562 rows and the Mac's 3,123 spent 33.8 s of a 131 s profile in project(), most of it building the same 3,700 rows again for
 * each roster update that changed two of them.
 */
type KeptRow = { key: readonly unknown[]; row: SessionRow };
/** What a projection read for its rows besides the daemon rows (`Catalog.projectRows`). */
type RowInputs = {
  state: Awaited<ReturnType<ChatReadState["snapshot"]>> | null; labels: Awaited<ReturnType<ChatLabels["snapshot"]>> | null; chats: ReadonlySet<string> | null;
  checkIns: ReadonlyMap<string, CheckInState> | null; briefs: ReadonlyMap<string, ChatBriefState> | null; archivedByOwner: ReadonlySet<string> | null; originOf: OriginResolver;
};
/** Whether a kept row's key holds the entries of `fixed` and then those of `below`. */
function sameKey(left: readonly unknown[], fixed: readonly unknown[], below: readonly unknown[]): boolean {
  if (left.length !== fixed.length + below.length) return false;
  for (let at = 0; at < fixed.length; at++) if (left[at] !== fixed[at]) return false;
  for (let at = 0; at < below.length; at++) if (left[fixed.length + at] !== below[at]) return false;
  return true;
}
/** The fixed part of the key `project` builds for each row before it knows whether the row is kept: one array, written over for each row. */
const scratchKey: unknown[] = Array.from({ length: 13 });
/**
 * How long a projection or a frame's fan-out holds the main thread before it lets the loop run (`setImmediate`). On a scratch serve on a copy of
 * the live data dir with its chats on 10-20, a projection's own code was a median 73 to 85 ms in one piece and the loop's longest delay a minute
 * was 280 to 510 ms at box load 50; live under load the same work waited behind about 3.7 runnable threads per core and stalled 4.4 to 12.9 s.
 */
export const PROJECTION_SLICE_MS = 10;
/** Frames come at most once per this many projection wall times (`Catalog.frameGap`), so projections hold at most about a quarter of the main thread. */
export const PROJECTION_SHARE = 4;
/** Rows the projection builds between two looks at the clock: about 2 ms of them on that serve. */
const BREATHE_ROWS = 256;
const NO_ROWS: readonly SessionSummary[] = [];

/** Equal to `depth` levels: the same value, or arrays and plain objects of the same size whose items are equal one level down. It allocates nothing. */
function sameValue(left: unknown, right: unknown, depth: number): boolean {
  if (left === right) return true;
  if (depth === 0 || typeof left !== "object" || typeof right !== "object" || left === null || right === null || Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    const other = right as unknown[];
    if (left.length !== other.length) return false;
    for (let at = 0; at < left.length; at++) if (!sameValue(left[at], other[at], depth - 1)) return false;
    return true;
  }
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  let fields = 0;
  for (const field in a) { fields++; if (!Object.hasOwn(b, field) || !sameValue(a[field], b[field], depth - 1)) return false; }
  for (const _field in b) if (--fields < 0) return false;
  return fields === 0;
}

/**
 * A chat row as the last projection gave it out when it came out the same, else the new row with each agent that came out the same as that
 * projection's object (and the same list when every agent did). A chat row is built again on each projection, and so is each of its agents:
 * on 10-20 a scratch serve on a copy of the live data dir with its chats grew its old space 1.0 to 1.3 GB between two major GCs, whose pauses
 * were 0.4 to 0.6 s, and each feed wrote every new agent and row to JSON again. A kept object is never changed: the next projection builds its own.
 */
function keptChat(before: SessionRow | undefined, row: SessionRow): SessionRow {
  if (!before) return row;
  const was = before.agents;
  if (row.agents && was) {
    // Agents mostly keep their places, so the one at the same place is tried first and the map is built only for one that moved.
    let previous: Map<string, ChatAgent> | undefined;
    const agents = row.agents.map((agent, at) => {
      const old = was[at]?.key === agent.key ? was[at] : (previous ??= new Map(was.map(entry => [entry.key, entry]))).get(agent.key);
      return old && sameValue(old, agent, 3) ? old : agent;
    });
    row.agents = agents.length === was.length && agents.every((agent, at) => agent === was[at]) ? was : agents;
  }
  return sameValue(before, row, 4) ? before : row;
}
/**
 * Whether this box's daemon row is listed, kept per row object: a roster update replaces only the rows it changed, and asking the disk for every
 * saved row's file on each projection was 3.3 of 54 ms of a projection's own code on a bench over a copy of the live rows on 10-19. A file gone
 * while its row is unchanged leaves the sidebar with the row's next change or the next full list.
 */
const listedRows = new WeakMap<SessionSummary, boolean>();
/**
 * A saved session's slot-park reading (`readRowSlotPark`), kept per row object. Only a session's worker writes its file, and a resume gives the
 * row a worker, which the daemon sends as a new row object, so a saved row the catalog read before has the same file. On 11-04 the live chat's
 * 14 chats listed 3,065 agents, about 2,800 of them idle or done, and each of its 81 projections a minute stat'ed every such agent's file.
 */
const savedParks = new WeakMap<SessionSummary, FileSlotPark>();
async function rowSlotPark(row: SessionSummary): Promise<FileSlotPark> {
  if (row.activeSessionId !== undefined) return readRowSlotPark(row);
  const known = savedParks.get(row);
  if (known) return known;
  const read = await readRowSlotPark(row);
  savedParks.set(row, read);
  return read;
}
function listedHere(row: SessionSummary): boolean {
  let listed = listedRows.get(row);
  if (listed === undefined) { listed = isListed(row); listedRows.set(row, listed); }
  return listed;
}

export function isTopLevel(row: SessionSummary): boolean {
  return row.runtimeKind !== "subagent" && typeof row.rlmChildId !== "string" && !(typeof row.rlmDepth === "number" && row.rlmDepth > 0);
}

/** Empty unnamed drafts and saved rows whose file is gone (moved or deleted after the daemon scanned it) stay out of the sidebar. */
export function isListed(row: SessionSummary, fileExists: (path: string) => boolean = existsSync): boolean {
  if (row.activeSessionId !== undefined) return true;
  if (row.messageCount === 0 && !row.sessionName?.trim()) return false;
  return row.sessionFile !== undefined && fileExists(row.sessionFile);
}

/**
 * The status the terminal agents view shows: the daemon roster's `rosterStatus`, else the same formula the daemon uses
 * (`classifySessionRosterStatus`: not resident is inactive; `activity` "working" or `isSessionActive` is running; else idle).
 * This is the thread's own turn only; `isWorking` adds running subagents.
 */
export function nativeStatus(row: SessionSummary): "running" | "idle" | "inactive" {
  if (row.rosterStatus) return row.rosterStatus;
  if (row.activeSessionId === undefined) return "inactive";
  return row.activity === "working" || row.isSessionActive ? "running" : "idle";
}

/** Running subagent summaries by the session id of their parent. */
export function runningByParent(children: readonly SessionSummary[]): Map<string, SessionSummary[]> {
  const map = new Map<string, SessionSummary[]>();
  for (const row of children) {
    if (!row.parentSessionId || nativeStatus(row) !== "running") continue;
    const list = map.get(row.parentSessionId) ?? [];
    list.push(row);
    map.set(row.parentSessionId, list);
  }
  return map;
}

/** Latest activity of a session or of any running subagent below it. */
function latestActivity(row: SessionSummary, running: ReadonlyMap<string, SessionSummary[]>, seen = new Set<string>()): number {
  if (seen.has(row.sessionId)) return 0;
  seen.add(row.sessionId);
  const own = Date.parse(row.lastActivityAt ?? row.modified ?? "");
  return Math.max(Number.isFinite(own) ? own : 0, ...(running.get(row.sessionId) ?? []).map(child => latestActivity(child, running, seen)));
}

/** The running subagent rows below a session at any depth, the rows `sessionPulse` reads. */
function runningBelow(row: SessionSummary, running: ReadonlyMap<string, SessionSummary[]>): SessionSummary[] {
  const below: SessionSummary[] = [];
  const seen = new Set([row.sessionId]);
  const pending = [...(running.get(row.sessionId) ?? [])];
  for (let child = pending.pop(); child; child = pending.pop()) {
    if (seen.has(child.sessionId)) continue;
    seen.add(child.sessionId);
    below.push(child);
    pending.push(...(running.get(child.sessionId) ?? []));
  }
  return below;
}

/** Prime's own wait label on a daemon row (`waitingFor`, set while an extension holds the model call), which the pinned typings lack. */
function primeWait(row: SessionSummary): RunWait | undefined {
  const label = (row as SessionSummary & { waitingFor?: unknown }).waitingFor;
  return typeof label === "string" && label.trim() ? { kind: "prime", label: label.trim() } : undefined;
}

function pulseOf(row: SessionSummary, running: ReadonlyMap<string, SessionSummary[]>): Pulse {
  const at = latestActivity(row, running);
  const wait = primeWait(row);
  return { ...(wait ? { wait } : {}),
    streaming: row.isStreaming, tools: row.isRunningTools === true, bash: row.isBashRunning === true, children: row.hasRunningRlmChildren === true,
    ...(at > 0 ? { activityAt: new Date(at).toISOString() } : {}), ...(row.summary?.trim() ? { summary: row.summary.trim().slice(0, 400) } : {}),
    ...(row.taskState !== undefined ? { summaryCurrent: true } : {}),
    ...(row.lastHeardFromAt ? { silentSince: row.lastHeardFromAt } : {}), ...(row.statusLabel === "failed" || row.workerState === "failed" ? { failed: true } : {}),
  };
}

/** Freshness of a running thread and its running direct subagents, from the summaries the roster push already refreshed. */
export function sessionPulse(row: SessionSummary, running: ReadonlyMap<string, SessionSummary[]>): SessionPulse {
  const subagents: ChildPulse[] = (running.get(row.sessionId) ?? []).flatMap(child => child.rlmChildId ? [{ ...pulseOf(child, running), rlmChildId: child.rlmChildId, sessionId: child.sessionId }] : []);
  return { ...pulseOf(row, running), subagents };
}

/**
 * A working row's pulse with pi-pool's waits on it and on each running subagent's: the session's place in the turn queue (`places`), else the
 * time pi-pool gives its tree an account (`accounts`, epoch ms). Prime's own label (`primeWait`) stays where the daemon gave one, so Prime's
 * field wins and the pool stands in on a Prime without it. The same pulse when nothing waits.
 */
export function withPoolWaits(pulse: SessionPulse, session: string, places: ReadonlyMap<string, QueuePlace>, accounts: ReadonlyMap<string, number>): SessionPulse {
  const waitOf = (id: string): RunWait | undefined => {
    const place = places.get(id);
    if (place) return { kind: "turn", ...place };
    const until = accounts.get(id);
    return until === undefined ? undefined : { kind: "account", until };
  };
  const own = pulse.wait ? undefined : waitOf(session);
  let below = false;
  const subagents = pulse.subagents.map(child => {
    const wait = child.wait ? undefined : waitOf(child.sessionId);
    if (!wait) return child;
    below = true;
    return { ...child, wait };
  });
  if (!own && !below) return pulse;
  return { ...pulse, ...(own ? { wait: own } : {}), subagents };
}

/** A session pi-pool may hold for an account before its next model call: its tree's root session, as pi-pool keys trees, and its provider. */
export interface AccountAsk { session: string; tree: string; provider: string }

/**
 * A running daemon row that neither streams, runs a tool or a command, nor compacts: asleep in Prime's provider retry, which is where a run
 * waits when pi-pool refuses its call with "this session waits for its slot at".
 */
export const asleepInRun = (row: SessionSummary): boolean => row.activeSessionId !== undefined && nativeStatus(row) === "running" && !row.isStreaming &&
  row.isRunningTools !== true && row.isBashRunning !== true && !row.isCompacting;

/**
 * The daemon writes "Model request failed: ..." with task state "error" when a session settles idle on an assistant error, judged at its present
 * message count; a later message replaces the state, so the pair means the last turn failed. The wire type predates the "error" state.
 */
export function settledOnFailure(row: SessionSummary): boolean {
  return (row.taskState as string | undefined) === "error" && Boolean(row.summary?.trim());
}

const daemonSaysFailed = (row: SessionSummary): boolean => row.statusLabel === "failed" || row.workerState === "failed" || settledOnFailure(row);

/**
 * The session files of children that are not running, for `SessionCuts`: the daemon's rows carry no stop reason, and a job that was archived and
 * aborted settles idle with no failure, so the panel read it as done (10-16 00:19:57Z). A new message changes the key.
 */
export const cutSources = (children: readonly SessionSummary[]): CutSource[] => children.flatMap(row => {
  let source = cutSourceOf.get(row);
  if (source === undefined) {
    source = row.sessionFile && nativeStatus(row) !== "running" ? { file: row.sessionFile, key: `${row.modified ?? ""}|${row.messageCount}` } : null;
    cutSourceOf.set(row, source);
  }
  return source ? [source] : [];
});
/** Each daemon row object's `cutSources` entry, built once per row object as `rosterReads` is. */
const cutSourceOf = new WeakMap<SessionSummary, CutSource | null>();

/** Subagent summaries by parent session id, one per session id (the resident copy wins over a saved one). */
export function childrenByParent(children: readonly SessionSummary[]): Map<string, SessionSummary[]> {
  const byId = new Map<string, SessionSummary>();
  for (const row of children) {
    const existing = byId.get(row.sessionId);
    if (!existing || (existing.activeSessionId === undefined && row.activeSessionId !== undefined)) byId.set(row.sessionId, row);
  }
  const map = new Map<string, SessionSummary[]>();
  for (const row of byId.values()) {
    if (!row.parentSessionId) continue;
    const list = map.get(row.parentSessionId) ?? [];
    list.push(row);
    map.set(row.parentSessionId, list);
  }
  return map;
}

export interface Subtree { cost?: number; running: number; total: number }

/** The subtree of each row object with no subagent, built once: most rows have none, and every projection asks for each. */
const leafSubtrees = new WeakMap<SessionSummary, Subtree>();
/**
 * The terminal agents view's numbers for a thread's subagent tree: `recursiveCost` (own cost plus every subagent below it, live or saved, as
 * `computeRecursiveRollups` adds it), `runningSubagentCount` (running subagents at any depth) and `total`, every subagent the daemon still lists
 * below it.
 */
export function subtreeOf(row: SessionSummary, children: ReadonlyMap<string, SessionSummary[]>): Subtree {
  let cost = row.usage && Number.isFinite(row.usage.cost) ? row.usage.cost : undefined;
  // Most of the 3,700 rows have no subagent, and the catalog asks for each of them on every projection.
  if (!children.has(row.sessionId)) {
    let leaf = leafSubtrees.get(row);
    if (!leaf) { leaf = { ...(cost !== undefined ? { cost } : {}), running: 0, total: 0 }; leafSubtrees.set(row, leaf); }
    return leaf;
  }
  let running = 0;
  let total = 0;
  const seen = new Set<string>([row.sessionId]);
  const pending = [...(children.get(row.sessionId) ?? [])];
  for (let child = pending.pop(); child; child = pending.pop()) {
    if (seen.has(child.sessionId)) continue;
    seen.add(child.sessionId);
    total++;
    if (child.usage && Number.isFinite(child.usage.cost)) cost = (cost ?? 0) + child.usage.cost;
    if (nativeStatus(child) === "running") running++;
    pending.push(...(children.get(child.sessionId) ?? []));
  }
  return { ...(cost !== undefined ? { cost } : {}), running, total };
}

export interface RowExtras { labels?: ThreadLabels; schedule?: ThreadSchedule; pulse?: SessionPulse; subtree?: Subtree; chat?: boolean; origin?: ThreadOrigin; agents?: ChatAgent[]; checkIn?: CheckInState; brief?: ChatBriefState }

/** Running subagents below a session at any depth, the count the sidebar shows under a thread ("2 subagents"). */
export const runningSubagents = (row: SessionSummary, subtree?: Subtree): number => Math.max(subtree?.running ?? 0, row.hasRunningRlmChildren === true ? 1 : 0);

/**
 * A chat's direct subagent sessions as `chatAgents` takes them: the daemon status, the failure (a cut end in `cuts` counts), the first task text
 * for a derived display name, and the running and listed subagents below each one, from `tree` (sessions by parent id).
 */
export function subagentSessions(children: readonly SessionSummary[], tree: ReadonlyMap<string, SessionSummary[]> = new Map(), cuts?: SessionCuts): SubagentSession[] {
  return children.map((row): SubagentSession => {
    const running = nativeStatus(row) === "running";
    const daemonFailed = daemonSaysFailed(row);
    const cut = running ? null : cuts?.of(row.sessionFile) ?? null;
    const failed = daemonFailed || cut !== null;
    // A provider error reads as its cause from the transcript (`turnErrorCause`): the daemon's summary ends 200 characters into the provider's
    // prose, before pi-pool's account and retry time.
    const activity = running ? row.statusLabel ?? row.summary?.trim().slice(0, 200) : cut?.error ? cutActivity(cut)
      : daemonFailed ? row.summary?.trim().slice(0, 200) : cut ? cutActivity(cut) : undefined;
    const at = row.lastActivityAt ?? row.modified;
    const name = row.sessionName?.replace(/\s+/g, " ").trim();
    const first = firstTask(row);
    const subtree = subtreeOf(row, tree);
    const subagents = runningSubagents(row, subtree);
    const total = Math.max(subtree.total, subagents);
    return { sessionId: row.sessionId, ...(row.rlmChildId ? { childId: row.rlmChildId } : {}), ...(name ? { name } : {}), ...(first ? { first } : {}), running, failed,
      ...(activity ? { activity } : {}), ...(at ? { lastActivityAt: at } : {}), ...(subagents ? { subagentsRunning: subagents } : {}), ...(total ? { subagentsTotal: total } : {}) };
  });
}

/**
 * Each chat's direct subagents as the hub's attach lists them (`projectChild`), from the daemon's own rows, so Chats knows them while no attach
 * succeeds: an RLM child id, its session name, running, failed (`error`, also for a cut end in `cuts`) or done, whether it replied since its task,
 * and its last activity.
 */
export function rosterChildren(children: readonly SessionSummary[], cuts?: SessionCuts): Map<string, ChildAgent[]> {
  const byChat = new Map<string, ChildAgent[]>();
  for (const [parent, rows] of childrenByParent(children)) {
    const listed = rows.flatMap((row): ChildAgent[] => {
      if (!row.rlmChildId) return [];
      let read = rosterReads.get(row);
      if (!read) { read = { running: nativeStatus(row) === "running", failed: daemonSaysFailed(row) }; rosterReads.set(row, read); }
      const found = read.running ? null : cuts?.of(row.sessionFile) ?? null;
      const cut = read.failed && !found?.error ? null : found;
      if (read.agent === undefined || read.cut !== cut) { read.cut = cut; read.agent = rosterAgent(row, row.rlmChildId, read.running, read.failed, cut); }
      return [read.agent];
    });
    if (listed.length) byChat.set(parent, listed);
  }
  return byChat;
}

/**
 * What `rosterChildren` read of each daemon row object, and the agent it built with the cut it had then. A roster update replaces only the rows
 * it changed, so an unchanged row is not read again: on 10-19 a scratch serve at the live rate (13.3 roster updates a second) built every
 * subagent's agent on each update, 6.9 s of its 68 s of main-thread time in 300 s. Callers must not change the agents.
 */
const rosterReads = new WeakMap<SessionSummary, { running: boolean; failed: boolean; cut?: Cut | null; agent?: ChildAgent }>();

function rosterAgent(row: SessionSummary, id: string, running: boolean, failed: boolean, cut: Cut | null): ChildAgent {
  const name = row.sessionName?.replace(/\s+/g, " ").trim();
  const status = running ? "running" : failed || cut ? "error" : "done";
  // The session file's change counts as activity: a job between turns still gets its workers' reports (`liveJobs`).
  const at = Math.max(...[row.lastActivityAt, row.modified].map(value => Date.parse(value ?? "")).filter(Number.isFinite));
  return { id, label: name || id, ...(name ? { sessionName: name } : {}), sessionId: row.sessionId, ...(row.activeSessionId ? { activeSessionId: row.activeSessionId } : {}),
    status, ...(cut ? { error: cutActivity(cut) } : {}),
    ...(row.repliedSinceTask === undefined ? {} : { repliedSinceTask: row.repliedSinceTask }), ...(Number.isFinite(at) ? { lastActivityAt: at } : {}) };
}

/**
 * The folder whose `sub-*` folders are a session's spawned subagents: a subagent's own folder beside its session file, a top-level session's
 * `session-artifacts/<id>`. Undefined without a session file.
 */
export function subagentFolder(row: Pick<SessionSummary, "sessionId" | "sessionFile" | "parentSessionId">): string | undefined {
  if (!row.sessionFile) return undefined;
  const known = subagentFolders.get(row);
  if (known?.file === row.sessionFile && known.parent === row.parentSessionId && known.id === row.sessionId) return known.folder;
  const folder = row.parentSessionId ? dirname(row.sessionFile) : join(dirname(dirname(row.sessionFile)), "session-artifacts", row.sessionId);
  subagentFolders.set(row, { file: row.sessionFile, parent: row.parentSessionId, id: row.sessionId, folder });
  return folder;
}
/** `subagentFolder` per row object: each projection asks it for every chat's agents, and the path joins were 3.5% of a live projection on 11-04. */
const subagentFolders = new WeakMap<object, { file: string; parent: string | undefined; id: string; folder: string }>();

/** The session ids and active session ids of `rows`, and the ids of the rows with a worker. */
function ownIds(rows: readonly SessionSummary[]): { own: Set<string>; ownActive: Set<string> } {
  const own = new Set<string>();
  const ownActive = new Set<string>();
  for (const row of rows) {
    own.add(row.sessionId);
    if (row.activeSessionId === undefined) continue;
    own.add(row.activeSessionId);
    ownActive.add(row.sessionId);
    ownActive.add(row.activeSessionId);
  }
  return { own, ownActive };
}

/** How long a folder's spawned count is reused; the daemon tree covers subagents spawned since. */
export const SPAWNED_MS = 30_000;
/**
 * How many `sub-*` folders at any depth below `folder`, through `sub-*` folders only, hold an rlm-subagent.json, counted by a `find` that the spawn
 * host starts (spawn-host.ts) and that prints one byte per hit; 0 when the count fails. Until 11-08 the chat listed each of those folders with readdir, all at once:
 * a VP's tree holds 1,241 to 2,526 of them on us-metal02, each working agent's count ran every SPAWNED_MS, and the listings were the largest
 * caller of the chat's file reads in the 11:55Z profile (2 s of its main thread in 5 min). They queued in libuv's pool ahead of every other read,
 * whose threads spent 5.2 s in the run queue against 2 s running in 20 s at 12:20Z, and at 12:02Z on 11-08 a file read waited 2.8 s for a pool thread.
 */
function countSpawned(folder: string): Promise<number> {
  const below = `${folder.replace(/[\\*?[\]]/g, "\\$&")}/*/*`;
  return new Promise(resolve => {
    hostExecFile("find", [folder, "-mindepth", "1", "-type", "d", "!", "-name", "sub-*", "-prune", "-o", "-type", "f", "-name", "rlm-subagent.json",
      "-path", below, "-printf", "."], {}, (_error, stdout) => resolve(stdout.length));
  });
}
/**
 * Every subagent ever spawned below a folder at any depth, finished and deleted ones included: each `sub-*` folder holding an rlm-subagent.json.
 * The daemon drops a subagent from its list once rlm.delete_subagent removes it, but its folder stays. A count is read again in the background
 * once it is SPAWNED_MS old, and `onChange` runs when a read changes it, so a projection never waits for the folders: on 10-18 a scratch serve
 * at the live rate awaited a count for each of about 1,000 agents on every projection, and the reads of the counts that had expired held it.
 *
 * Only a running agent spawns, so an idle agent's count is read once after it settles and then kept until it runs again. On 11-03 the reads of
 * every agent's folders every SPAWNED_MS took a median 1.4 s of the chat's main thread a minute (4.8% of its busy time from 10:24 to 11:38Z), and
 * one burst of 1.6 s with the major GC after it held the event loop 1.1 s at 10:49:38Z.
 */
export class SpawnedCounts {
  private readonly counts = new Map<string, { at: number; count: number; settled: boolean }>();
  private readonly reading = new Set<string>();
  constructor(private readonly onChange: () => void) {}
  /** The last count of `folder`, 0 before its first read ends. `settled` says the agent is idle, so a count read while it was idle stays. */
  of(folder: string, now = Date.now(), settled = false): number {
    const known = this.counts.get(folder);
    const stale = !known || (now - known.at >= SPAWNED_MS && !(settled && known.settled));
    if (stale && !this.reading.has(folder)) {
      this.reading.add(folder);
      void countSpawned(folder).then(count => {
        this.reading.delete(folder);
        this.counts.set(folder, { at: now, count, settled });
        if (count !== (known?.count ?? 0)) this.onChange();
      });
    }
    return known?.count ?? 0;
  }
}

/** Working: the thread's own turn runs, or any subagent below it runs (`isSessionSummaryBusy` in the daemon counts both). */
export function isWorking(row: SessionSummary, subtree?: Subtree): boolean {
  if (row.activeSessionId === undefined) return false;
  return nativeStatus(row) === "running" || row.hasRunningRlmChildren === true || (subtree?.running ?? 0) > 0;
}

export function projectRow(row: SessionSummary, readMarker: number | undefined, baseline: number, extras: RowExtras = {}): SessionRow {
  const live = row.activeSessionId !== undefined;
  const lastActivity = Date.parse(row.lastActivityAt ?? row.modified ?? "");
  const finishedAt = Number.isFinite(lastActivity) ? lastActivity : 0;
  const status: SessionRow["status"] = !live ? "saved" : nativeStatus(row) === "running" ? "running" : "idle";
  const working = isWorking(row, extras.subtree);
  const subagentsRunning = runningSubagents(row, extras.subtree);
  const cost = extras.subtree ? extras.subtree.cost : row.usage && Number.isFinite(row.usage.cost) ? row.usage.cost : undefined;
  return {
    id: row.sessionId,
    ...(row.id !== row.sessionId ? { agent: row.id } : {}),
    name: sessionTitle(row),
    cwd: row.cwd,
    kind: live ? "live" : "saved",
    status,
    archived: row.lifecycle === "archived",
    ...(row.model ? { model: `${row.model.provider}/${row.model.id}` } : {}),
    ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : {}),
    ...(row.created ? { created: row.created } : {}),
    ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : row.modified ? { lastActivityAt: row.modified } : {}),
    messageCount: row.messageCount,
    working,
    subagentsRunning,
    unread: (extras.chat === true || !working) && row.messageCount > 0 && finishedAt > Math.max(baseline, readMarker ?? 0),
    ...(row.workerState ? { workerState: row.workerState } : {}),
    ...(row.statusLabel ? { statusLabel: row.statusLabel } : {}),
    ...(status !== "running" && settledOnFailure(row) ? { failure: row.summary!.trim().slice(0, 400) } : {}),
    tags: extras.labels?.tags ?? [],
    priority: extras.labels?.priority ?? 0,
    ...(cost !== undefined ? { cost } : {}),
    ...(working && extras.pulse ? { pulse: extras.pulse } : {}),
    ...(extras.schedule ? { schedule: extras.schedule } : {}),
    ...(extras.chat ? { chat: true, agents: extras.agents ?? [], ...(extras.checkIn ? { checkIn: extras.checkIn } : {}), ...(extras.brief ? { brief: extras.brief } : {}) } : {}),
    origin: extras.origin ?? "user",
  };
}

/** Active and paused scheduled jobs per session, from the daemon `cron_list` reply. One schedule per session: active before paused, then the next run. */
export function parseSchedules(value: unknown): Map<string, ThreadSchedule> {
  const byId = new Map<string, ThreadSchedule>();
  const jobs = isRecord(value) && Array.isArray(value.jobs) ? value.jobs : [];
  for (const job of jobs) {
    if (!isRecord(job) || typeof job.sessionId !== "string" || (job.status !== "active" && job.status !== "paused")) continue;
    const schedule: ThreadSchedule = {
      kind: job.source === "heartbeat" || job.source === "rlm_heartbeat" ? "heartbeat" : "cron",
      status: job.status,
      expression: isRecord(job.schedule) && typeof job.schedule.expression === "string" ? job.schedule.expression : "",
      ...(typeof job.label === "string" && job.label ? { label: job.label } : {}),
      ...(typeof job.nextRunAt === "string" ? { nextRunAt: job.nextRunAt } : {}),
    };
    const current = byId.get(job.sessionId);
    const earlier = (left: ThreadSchedule, right: ThreadSchedule) => (left.nextRunAt ?? "~").localeCompare(right.nextRunAt ?? "~") < 0;
    if (!current || (schedule.status === "active" && current.status === "paused") || (schedule.status === current.status && earlier(schedule, current))) byId.set(job.sessionId, schedule);
  }
  return byId;
}

export function parseSummaries(value: unknown): SessionSummary[] {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error("Invalid daemon session catalog");
  return value.sessions.filter((row: unknown): row is SessionSummary => isRecord(row) && typeof row.sessionId === "string" && typeof row.cwd === "string")
    .map(keptFirst);
}

/**
 * `unreadCount` kept per messages array and read marker. The hub replaces a chat's array on each new message, and on 10-18 counting every unread
 * chat's feed again on each projection took 10% of it.
 */
const unreadCounts = new WeakMap<readonly ThreadMessage[], { since: number; count: number }>();
function unreadOf(messages: readonly ThreadMessage[], since: number): number {
  const known = unreadCounts.get(messages);
  if (known?.since === since) return known.count;
  const count = unreadCount(messages, since);
  unreadCounts.set(messages, { since, count });
  return count;
}

/** How often the service logs its catalog projections' wall times (`projectionLine`). */
export const PROJECTION_LOG_MS = 60_000;
const rank = (sorted: readonly number[], share: number): number => sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
/**
 * One service.log line on the projections of the last PROJECTION_LOG_MS: their count and median, 90th percentile and longest wall time, so
 * the live number reads from the log without a profiler, which owner rule c106 keeps off the live service; the median and 90th percentile of
 * the time their own code ran (`own`, the wall time without the awaits); and the share of the window the main thread was busy (`busy`, 0 to
 * 1). Wall time far above own time is a projection waiting behind other work. Null when none ran.
 */
export function projectionLine(ms: readonly number[], windowMs = PROJECTION_LOG_MS, busy?: number, own: readonly number[] = []): string | null {
  if (!ms.length) return null;
  const sorted = [...ms].sort((left, right) => left - right);
  const ran = [...own].sort((left, right) => left - right);
  const round = (value: number) => Math.round(value);
  return `catalog: ${sorted.length} projections in ${round(windowMs / 1000)} s, median ${round(rank(sorted, 0.5))} ms, p90 ${round(rank(sorted, 0.9))} ms, max ${round(sorted.at(-1)!)} ms`
    + (ran.length ? `, own code median ${round(rank(ran, 0.5))} ms, p90 ${round(rank(ran, 0.9))} ms` : "")
    + (busy === undefined ? "" : `, main thread ${round(busy * 100)}% busy`);
}

/**
 * A reader of the main thread's busy share since its last call (0 to 1): the CPU time this thread ran (process.threadCpuUsage) over the wall
 * time between two calls. Until 10-29 the line read eventLoopUtilization, which the always-on run profile (src/run-profile.ts) holds near 0.6
 * to 0.86 with no work at all: its sampler wakes the loop every 1 ms. The live line read 76 to 82% busy every day from that profile's start on
 * 10-20 while the profiles' own samples had the main thread busy 36% (14:53 to 15:27Z on 10-28). A thread waiting for a core on a loaded box
 * counts as idle here; a projection's wall time against its own code shows that wait.
 */
export function mainThreadBusy(now: () => number = () => loopPerformance.now(), cpu: () => number = () => { const used = process.threadCpuUsage(); return (used.user + used.system) / 1000; }): () => number {
  let wall = now();
  let ran = cpu();
  return () => {
    const atWall = now();
    const atCpu = cpu();
    const share = atWall > wall ? Math.min(1, Math.max(0, (atCpu - ran) / (atWall - wall))) : 0;
    wall = atWall;
    ran = atCpu;
    return share;
  };
}

/** How often the rows go out again while an agent works or waits in a queue, so its pulse and its queue place stay current (`scheduleRates`). */
export const RATES_MS = 2000;
/**
 * How often the Agents card's rates are read again from prod otel: Prime's counters land there every 10 s (11-29, one session's points on
 * us-metal02 were 10 to 15 s apart), so a read every RATES_MS repeated the last one four times in five. Until 11-29 the chat read them every
 * RATES_MS for every chat's agents, 3,334 queries an hour, with or without a page showing a card.
 */
export const LIVE_RATE_MS = 10_000;

/**
 * Whether a session the rows lack may still be too new for them, so a lookup lists this box's roster again before it answers: one whose UUIDv7
 * id was made under UNLISTED_LIVE_MS ago, or whose id names no time. Until this box's copy answered a list this run, every lookup lists. An
 * older one is not on this box's roster, and the list costs the main thread a roster parse and an index of every row: at 11:57Z on 10-25 a
 * Mac chat's older page, with the Mac offline and its copy lacking the chat, took 1,044 ms on the live service, and 61 such reads on a
 * scratch serve with the live daemon's 5,720 rows spent 3.6 s of main thread, 83 to 1,491 ms each (median 100 ms).
 */
export function mayBeUnlisted(sessionId: string, now: number): boolean {
  const born = sessionBornAt(sessionId);
  return born === null || now - born < UNLISTED_LIVE_MS;
}

/** How long a refresh waits for a session list: the SDK's default request deadline, which every list used before p349. */
const LIST_WAIT_MS = 30000;
/** How long this box's link waits for its socket and for the daemon's hello. */
export const CATALOG_LINK_MS = 30_000;

/** The promise's result, or a rejection after `ms` for this caller only; the promise itself keeps running. */
function waitFor<T>(promise: Promise<T>, ms: number, box: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for the session list of ${box}; the list keeps running and the copy takes it when it answers.`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

export class Catalog {
  readonly client: DaemonClient;
  /** Output rates by session id, from prod otel once the backend wires it; the default answers with none. */
  ratesSource: (sessionIds: readonly string[]) => Promise<Record<string, TokenRate>> = async () => ({});
  /** The sessions the Mac-wide turn queue holds (`queueReader`), once the backend wires the pool; the default answers with none. It never rejects. */
  queueSource: () => Promise<ReadonlyMap<string, QueuePlace>> = async () => new Map();
  /**
   * The sessions of `asks` that pi-pool holds for an account, with the time its tree gets one (epoch ms), once the backend wires the pool
   * (`treeAccountWaits`); the default answers with none. It answers at once from the readings it has.
   */
  accountWaitSource: (asks: readonly AccountAsk[], now: number) => ReadonlyMap<string, number> = () => new Map();
  /** The board.wakes the service still owes (`pendingWakes`), for the wait each job row shows (`withWaits`). */
  wakesSource: (now: number) => Promise<readonly Wake[]> = async () => [];
  /** Stores a chat's step owners' session ids on its board (`stepSessions`), once the backend wires the board store; it never rejects. The default stores none. */
  linkSessions: (chatId: string, links: ReadonlyMap<string, { job: string; sessionId: string }>) => Promise<void> = async () => {};
  private rates: { key: string; at: number; value: Record<string, TokenRate> } | undefined;
  /** The ids of the chats or job sessions whose Agents card a page shows now, with how many pages show each (`wantRates`). */
  private readonly ratesWanted = new Map<string, number>();
  private ratesTimer: ReturnType<typeof setTimeout> | undefined;
  private summaries = new Map<string, SessionSummary>();
  private childSummaries: SessionSummary[] = [];
  /**
   * Each subagent session id's row, the resident copy over a saved one, else the first listed. On 10-18 a filter of every child row per chat
   * agent on each projection took 12% of its time.
   */
  private childById = new Map<string, SessionSummary>();
  private readonly cutListeners = new Set<(cut: Cut) => void>();
  /** Children's cut ends (`SessionCuts`), read after each list; each cut that came or moved goes to `onCut`'s listeners. */
  readonly cuts = new SessionCuts(cut => { for (const listener of this.cutListeners) listener(cut); });
  /** Runs `listener` for each job cut a read of the children's transcripts finds new. */
  onCut(listener: (cut: Cut) => void): void { this.cutListeners.add(listener); }
  private cutsReading = false;
  private schedules = new Map<string, ThreadSchedule>();
  private observedDaemonVersion: { version: string | undefined } | undefined;
  private daemonVersionListener: (version: string | undefined) => void = () => {};
  private supervisorGeneration: string | undefined;
  private readonly supervisorListeners = new Set<() => void>();
  /** Runs `listener` when a connect meets a new supervisor (`daemon_hello.supervisorGeneration` changed): a Prime update or a daemon restart, which cut the turns it stopped. */
  onSupervisorChange(listener: () => void): void { this.supervisorListeners.add(listener); }
  private readonly rowListeners = new Set<() => void>();
  /** Runs `listener` after each change of this box's daemon rows (`daemonRows`), which the copy lays into one call per 150 ms. */
  onDaemonRows(listener: () => void): () => void {
    this.rowListeners.add(listener);
    return () => { this.rowListeners.delete(listener); };
  }
  /** A backend can connect before SDK sync is attached. Replay that hello as well as later reconnects. */
  set onDaemonVersion(listener: (version: string | undefined) => void) {
    this.daemonVersionListener = listener;
    if (this.observedDaemonVersion) listener(this.observedDaemonVersion.version);
  }
  private readonly listeners = new Set<(event: SessionsEvent) => void>();
  private daemon: "up" | "down" = "down";
  private lastError: string | undefined;
  /** This box's sessions, kept the way every other box's are (`SessionPeer`): the roster stream keeps them current, and no page waits on a list. */
  private readonly peer: SessionPeer;
  private readonly heldLifecycle = new Map<string, "archived" | "active">();
  /** Each agent folder's spawned count; a count that a background read changed sends the rows again. */
  private readonly spawned = new SpawnedCounts(() => { if (!this.closed) void this.emit(); });
  /** The chat rows the last projection gave out, by session id (`keptChat`). */
  private keptChats = new Map<string, SessionRow>();
  /** The rows the row stage built, by session id, that the next one may reuse (`KeptRow`). */
  private keptRows = new Map<string, KeptRow>();
  /** The listed rows in the sidebar's order, kept across projections; the row stage puts the rows it builds again (`projectRows`). */
  private readonly order = new RowOrder();
  /** The session ids whose row the next row stage builds again (`rowsToVisit`), and whether it builds every row. */
  private pending = new Set<string>();
  private pendingAll = true;
  /** Rows the last row stage looked at: those marked changed and the chats, every row only when it built them all. */
  rowsWalked = 0;
  /** False makes every row stage look at every row, as a projection did before the row stage kept its order (tests compare the two). */
  incremental = true;
  /** The listed rows with a pulse, which pi-pool's waits go on (`withPoolWaits`). */
  private readonly pulsed = new Set<string>();
  /** The row stages, one after another. */
  private rowStage: Promise<void> = Promise.resolve();
  /** What the last row stage read besides the daemon rows, to tell which rows an input changed for (`rowsToVisit`). */
  private readAts = new Map<string, number | undefined>();
  private labelsKept = new Map<string, ThreadLabels>();
  private scheduleKept = new Map<string, ThreadSchedule>();
  private seen: { baseline: number | undefined; schedules: ReadonlyMap<string, ThreadSchedule> | undefined; chats: ReadonlySet<string>; archived: ReadonlySet<string>;
    own: ReadonlySet<string>; tests: ReadonlySet<string> } = { baseline: undefined, schedules: undefined, chats: new Set(), archived: new Set(), own: new Set(), tests: new Set() };
  /** Each daemon row object the last index read, of every box, to tell which rows the next one changed (`markIndexed`). */
  private indexedRows = new Set<SessionSummary>();
  /** The subagent rows by parent, running ones and all, built once per index. */
  private childMaps: { from: readonly SessionSummary[]; running: Map<string, SessionSummary[]>; children: Map<string, SessionSummary[]> } | undefined;
  private schedulesRefreshing: Promise<void> | undefined;
  private schedulesTimer: ReturnType<typeof setTimeout> | undefined;
  /** Wall ms of each projection since the last `projectionLine`, and the ms of each that its own code ran. */
  private projectionMs: number[] = [];
  private projectionOwnMs: number[] = [];
  private readonly busy = mainThreadBusy();
  private readonly projectionTimer = setInterval(() => {
    const line = projectionLine(this.projectionMs, PROJECTION_LOG_MS, this.busy(), this.projectionOwnMs);
    this.projectionMs = [];
    this.projectionOwnMs = [];
    if (line) process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  }, PROJECTION_LOG_MS).unref();
  private closed = false;
  /** Each full list of this box runs in a worker thread (src/full-list.ts); the live serve sets it, and a test that fakes `client` leaves it off. */
  listsInWorker = false;

  constructor(private readonly socketPath: string, private readonly readState: ChatReadState, private readonly labels: ChatLabels, private readonly chats: Pick<Chats, "ids" | "checkIns" | "links"> & Partial<Pick<Chats, "briefs" | "archivedIds" | "roster">>,
    private readonly origins: ThreadOrigins, private readonly hosts: HostCatalogs | null = null, copyFile: string | null = null, private readonly agentsFile: string | null = null) {
    this.client = new DaemonClient(socketPath);
    this.saved = agentsFile ? takeSavedAgents(agentsFile) : undefined;
    if (agentsFile) takeSavedHeads(join(dirname(agentsFile), HEADS_FILE), origins);
    if (agentsFile) takeSavedTails(join(dirname(agentsFile), TAILS_FILE), this.cuts);
    // Roster updates were up to 116 a minute (10-12); this box's lay into one frame per 150 ms, the wait its roster refresh had before.
    // The link waits 30 s for the socket and the hello, as daemon-list.ts does for d9. With 1.5 s waits, service.log on us-metal02 held 374 calls
    // to this box's daemon that failed on the hello by 10-27, the link's own syncs and the service commands that went through it, while probes got
    // the supervisor's hello after 3 to 7 s (~/work/prime-under-load/LOGS.md).
    this.peer = new SessionPeer({ name: hosts?.selfName ?? "this box", client: this.client, file: copyFile, deadlines: { socketMs: CATALOG_LINK_MS, helloMs: CATALOG_LINK_MS }, changeMs: 150,
      fullList: () => this.listsInWorker && !onPiHost ? fullListInWorker(socketPath, { socketMs: CATALOG_LINK_MS, helloMs: CATALOG_LINK_MS }) : null,
      reconnectMs: 2000, log: line => process.stderr.write(`catalog: ${line}\n`), onChange: () => this.peerChanged(),
      onHello: hello => {
        this.observedDaemonVersion = { version: hello.appVersion };
        this.daemonVersionListener(hello.appVersion);
        const generation = hello.supervisorGeneration;
        if (generation && this.supervisorGeneration && generation !== this.supervisorGeneration) for (const listener of this.supervisorListeners) listener();
        if (generation) this.supervisorGeneration = generation;
      } });
    if (hosts) {
      // Another box's list or reachability changed: its rows go into the next frame with this box's copy.
      hosts.onChange = () => { if (this.peer.listed && !this.closed) void this.apply().catch(() => {}); };
      hosts.start();
    }
    const copied = () => { this.copiesLoaded = true; };
    void Promise.all([this.peer.loaded(), hosts?.loaded()]).then(copied, copied);
    this.client.onMessage(message => {
      if (message.type === "heartbeats_changed") this.scheduleSchedulesRefresh();
    });
    this.client.onClose(() => {
      clearTimeout(this.schedulesTimer);
      this.schedulesTimer = undefined;
    });
  }

  /**
   * This box's copy or link changed. A link that closes and comes back within the copy's reconnect shows no banner; one whose connect failed
   * shows a banner that names this box, over the rows it last had.
   */
  private peerChanged(): void {
    if (this.closed) return;
    if (this.peer.state === "down") this.setDaemon("down", this.unreachable(this.peer.error));
    if (this.peer.state === "up") { this.setDaemon("up"); this.scheduleSchedulesRefresh(0); }
    if (!this.peer.listed) return;
    void this.apply().catch(() => {});
    for (const listener of this.rowListeners) listener();
  }

  private unreachable(cause: string | undefined): string {
    return `The Prime Agent daemon on ${this.peer.name} is not reachable.${cause ? " " + cause : ""}`;
  }

  private setDaemon(state: "up" | "down", error?: string): void {
    const changed = this.daemon !== state || this.lastError !== error;
    this.daemon = state;
    this.lastError = error;
    if (changed && state === "down") void this.emit();
  }

  /** A link to this box's daemon subscribed to its roster; the copy connects again on its own after a failure. */
  async connect(): Promise<void> {
    if (this.closed) throw new Error("Chat catalog is closed");
    try { await this.peer.connect(); } catch (error) {
      const message = this.unreachable(error instanceof Error ? error.message : String(error));
      this.setDaemon("down", message);
      throw new Error(message);
    }
  }

  /** Schedules are a separate native projection: a slow worker never gates session delivery. */
  private scheduleSchedulesRefresh(delay = SCHEDULE_REFRESH_MS): void {
    if (this.closed || this.schedulesTimer || !this.peer.subscribed) return;
    this.schedulesTimer = setTimeout(() => {
      this.schedulesTimer = undefined;
      void this.refreshSchedules();
    }, delay);
    this.schedulesTimer.unref();
  }

  /** Each session's active or paused scheduled job as the daemon lists it now, for a stop that must not cancel one (`dutyJobHost.schedules`). */
  async schedulesNow(): Promise<ReadonlyMap<string, ThreadSchedule>> {
    const jobs = await this.client.request({ type: "cron_list" }, undefined, { recoverable: false });
    if (!jobs.success) throw new Error(jobs.error);
    return parseSchedules(jobs.data);
  }

  private async refreshSchedules(): Promise<void> {
    if (this.schedulesRefreshing) return this.schedulesRefreshing;
    this.schedulesRefreshing = (async () => {
      try {
        const jobs = await this.client.request({ type: "cron_list" }, undefined, { recoverable: false });
        if (!jobs.success) throw new Error(jobs.error);
        if (this.closed || !this.peer.subscribed) return;
        this.schedules = parseSchedules(jobs.data);
        await this.emit();
      } catch (error) {
        if (!this.closed) process.stderr.write(`catalog schedules: ${error instanceof Error ? error.message : String(error)}\n`);
      } finally {
        this.schedulesRefreshing = undefined;
        this.scheduleSchedulesRefresh();
      }
    })();
    return this.schedulesRefreshing;
  }

  /**
   * Brings this box's copy up to date (`SessionPeer.sync`: a roster list over the copy, a full list only when there is no copy) and lays it into
   * the rows. Until 10-18 a refresh ran a full list and waited for its frame to go out too, and a wait past 30 s set the whole page's daemon
   * state down: 7 of 9 "Timed out after 30000ms" lines from 04:22Z to 06:20Z were such waits, while this box's full list never took over 5.8 s.
   * A wait past LIST_WAIT_MS now rejects for its caller only, and the sync keeps running.
   */
  async refresh(): Promise<void> {
    await waitFor(this.peer.sync(() => this.connect()), LIST_WAIT_MS, this.peer.name);
    this.inputs++;
    await this.indexInSlices(this.peer.list());
    void this.emit().catch(() => {});
  }

  /**
   * A copy changed: the rows are indexed again once, when a reader next needs them (`settle`), and at the latest after emitGapMs. Until 10-19
   * each change indexed all rows at once: this box's copy changes every 150 ms at the live roster rate, and a projection runs at most every
   * emitGapMs, so on a scratch serve on a copy of the live data dir (`steady-profile.md`) the index ran about twice per projection and was 31 s
   * of 124 s of main-thread time from minute 3 on.
   */
  private async apply(): Promise<void> {
    if (this.closed) return;
    this.inputs++;
    this.changes++;
    if (!this.stale) {
      this.stale = true;
      this.staleTimer = setTimeout(() => { this.staleTimer = undefined; this.settle(); }, this.emitGapMs);
      this.staleTimer.unref();
    }
    await this.emit();
  }

  /** True while a copy changed since the last `index`; every reader of the indexed rows calls `settle` first. */
  private stale = false;
  private staleTimer: ReturnType<typeof setTimeout> | undefined;
  private settle(): void {
    if (!this.stale) return;
    this.stale = false;
    clearTimeout(this.staleTimer);
    this.staleTimer = undefined;
    if (!this.closed && this.peer.listed) this.index(this.peer.list());
  }

  /** The rows of this box's copy and the other boxes' copies, as the catalog reads them. */
  private index(rows: readonly SessionSummary[]): void {
    noteWork("catalog index");
    if (this.incrementalIndex && this.sessionIndex.ready) {
      const change = this.sessionIndex.update(this.segments(rows));
      if (change) this.commitIndex(change);
      else this.indexRuns++;
      return;
    }
    const steps = this.indexSteps(rows);
    while (!steps.next().done);
  }

  /**
   * `index` that gives the loop a turn every PROJECTION_SLICE_MS, for the refresh at start and after a list, which reads every row of every box
   * at once. At 01:15:54Z on 11-04, 5 s after release-3750cce started, that first index held the main thread 1.05 s in one run with CI on 42 of
   * 80 cores, and d7 read a 1.49 s loop stall for 01:16Z. A reader that needs the rows meanwhile indexes them itself (`settle`), and then this
   * run commits nothing, since that index read rows at least as new.
   */
  private async indexInSlices(rows: readonly SessionSummary[]): Promise<void> {
    const steps = this.indexSteps(rows);
    const run = this.indexRuns;
    const changes = this.changes;
    // A reader meanwhile reads no rows older than this list: it indexes them itself (`settle`).
    const wasStale = this.stale;
    this.stale = true;
    let slice = performance.now();
    for (let step = steps.next(true); !step.done; step = steps.next(run === this.indexRuns)) {
      if (performance.now() - slice < PROJECTION_SLICE_MS) continue;
      await new Promise<void>(resolve => { setImmediate(resolve); });
      slice = performance.now();
    }
    // Rows that changed while this ran stay for the next reader's index.
    if (run + 1 === this.indexRuns && changes === this.changes && !wasStale) this.stale = false;
  }
  /** How many indexes committed, so a sliced one that another overtook drops its own (`indexInSlices`). */
  private indexRuns = 0;
  /** How many copy changes `apply` heard of, so a sliced index knows whether rows changed while it ran. */
  private changes = 0;

  /**
   * The index as steps: it yields between rows and commits at its end, unless the caller passes false to the step that would commit. Every
   * BREATHE_ROWS rows is one step, so a sliced run reads the clock at most once per that many rows.
   */
  private *indexSteps(rows: readonly SessionSummary[]): Generator<void, void, boolean | undefined> {
    const build = yield* this.sessionIndex.build(this.segments(rows));
    const applied = yield;
    if (applied === false) return;
    this.commitIndex(this.sessionIndex.adopt(build));
  }

  /** This box's rows, then the other boxes' rows, each as its copy lists them. */
  private segments(rows: readonly SessionSummary[]): readonly (readonly SessionSummary[])[] {
    return this.hosts ? [rows, this.hosts.rows()] : [rows];
  }

  /** Takes in what an index changed: the next row stage's marks, this box's ids, and the subagents handed on when one changed. */
  private commitIndex(change: IndexChange): void {
    this.indexRuns++;
    this.markIndexed(change);
    ({ own: this.own, ownActive: this.ownActive } = this.ownNow());
    this.summaries = this.sessionIndex.summaries;
    this.childById = this.sessionIndex.childById;
    this.indexedRows = this.sessionIndex.rows;
    if (!change.childrenChanged) return;
    const children = this.childSummaries = this.sessionIndex.children;
    const roster = rosterChildren(children, this.cuts);
    void Promise.resolve().then(() => this.chats.roster?.(roster)).catch(() => {});
    void this.readCuts();
  }

  /** The rows every index reads (`SessionIndex`); `incrementalIndex` false builds it whole each time, as a test's reference does. */
  private readonly sessionIndex = new SessionIndex(isTopLevel, row => {
    if (this.duplicates.has(row.sessionId)) return;
    this.duplicates.add(row.sessionId);
    process.stderr.write(`catalog: session ${row.sessionId.slice(0, 8)} runs on this box and on ${this.hosts?.hostOf(row.sessionId)?.name ?? "another box"}; the list shows this box's\n`);
  });
  incrementalIndex = true;
  /** How many rows the last index looked at past the identity check (`SessionIndex.visited`). */
  get rowsIndexed(): number { return this.sessionIndex.visited; }

  /**
   * Marks for the next row stage (`pending`) the session of each daemon row object, of any box, that this index reads and the last did not, or
   * the last read and this one does not: a changed, new or gone row. A subagent row marks each session above it, by its parent in this index
   * and in the last, since their subtrees and pulses read it.
   */
  private markIndexed(change: IndexChange): void {
    if (this.pendingAll) return;
    const now = this.childById;
    const mark = (row: SessionSummary) => {
      if (isTopLevel(row)) { this.pending.add(row.sessionId); return; }
      const seen = new Set<string>();
      for (const parentOf of [(id: string) => now.get(id), change.wasChild]) {
        for (let parent = row.parentSessionId; parent && !seen.has(parent); parent = parentOf(parent)?.parentSessionId) {
          seen.add(parent);
          if (!now.has(parent) && !change.wasChild(parent)) this.pending.add(parent);
        }
      }
    };
    for (const row of change.added) mark(row);
    for (const row of change.removed) mark(row);
  }

  /** Reads the cut ends of children that changed since the last read, one pass at a time, and hands the roster on again when one moved. */
  private async readCuts(): Promise<void> {
    if (this.cutsReading) return;
    this.cutsReading = true;
    try {
      let changed = false;
      for (let read: SessionSummary[] | undefined; read !== this.childSummaries && !this.closed;) {
        read = this.childSummaries;
        if (await this.cuts.update(cutSources(read))) changed = true;
      }
      if (!changed || this.closed) return;
      await this.chats.roster?.(rosterChildren(this.childSummaries, this.cuts));
      await this.emit();
    } catch (error) {
      if (!this.closed) process.stderr.write(`catalog: cut ends: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally { this.cutsReading = false; }
  }

  private async project(): Promise<{ rows: SessionRow[]; tags: SessionsEvent["tags"] }> {
    noteWork("catalog projection");
    // The time this projection's own code holds the main thread: its wall time without the awaits (`projectionLine`).
    let own = 0;
    let ran = performance.now();
    const wait = async <T>(promise: Promise<T>): Promise<T> => {
      own += performance.now() - ran;
      try { return await promise; } finally { ran = performance.now(); }
    };
    // The loop gets a turn once this projection's code ran PROJECTION_SLICE_MS since the last one (`breathe`).
    let slice = performance.now();
    const breathe = async (): Promise<void> => {
      if (performance.now() - slice < PROJECTION_SLICE_MS) return;
      await wait(new Promise<void>(resolve => { setImmediate(resolve); }));
      slice = performance.now();
    };
    const [state, labels, chats, checkIns, briefs, archivedByOwner] = await wait(Promise.all([this.readState.snapshot().catch(() => null), this.labels.snapshot().catch(() => null),
      this.chats.ids().catch(() => null), this.chats.checkIns().catch(() => null), this.chats.briefs?.().catch(() => null) ?? null, this.chats.archivedIds?.().catch(() => null) ?? null]));
    // The reads the chat loop below needs start now and run while the rows are built: one after another, each waited behind whatever else the
    // main thread ran, and on 10-19 live projections waited about as long as their own code ran (wall p90 100 to 133 ms, own code p90 58 to 66 ms).
    const startedAt = Date.now();
    const linksOf = new Map([...chats ?? []].map(id => [id, this.chats.links(id, this.title(id) ?? undefined).catch(() => null)] as const));
    const queuedRead = this.queueSource();
    const wakesRead = this.wakesSource(startedAt).catch(() => []);
    const originOf = await wait(this.origins.resolver(chats ?? new Set()));
    // One projection's row stage at a time: each takes the rows marked changed since the last one (`projectRows`).
    const stage = this.rowStage.then(() => this.projectRows({ state, labels, chats, checkIns, briefs, archivedByOwner, originOf }));
    this.rowStage = stage.then(() => {}, () => {});
    const { running, children, ownMs } = await wait(stage);
    own += ownMs;
    const rows = this.order.rows();
    // The places are read now: another projection's row stage may change the order while this one waits on a chat's links below.
    const chatRows = [...chats ?? []].map(id => this.order.indexOf(id)).filter(at => at >= 0).sort((left, right) => left - right).map(at => ({ at, row: rows[at]! }));
    const pulsed = [...this.pulsed].map(id => this.order.indexOf(id)).filter(at => at >= 0);
    const now = Date.now();
    for (const { row } of chatRows) {
      await breathe();
      const links = await wait(linksOf.get(row.id) ?? this.chats.links(row.id, row.name).catch(() => null));
      row.agents = keptChatAgents({ self: { id: row.id, name: row.name }, children: links?.children ?? [], childSessions: subagentSessions(children.get(row.id) ?? [], children, this.cuts),
        board: links?.board ?? null, roots: links?.roots ?? [], messages: links?.messages ?? [], rows: this.order, now });
      const sessions = stepSessions(links?.board ?? null, row.agents);
      if (sessions.size) void this.linkSessions(row.id, sessions);
      if (links?.board?.plan.length) row.plan = planCounts(links.board.plan);
      const forYou = links?.board?.todos.filter(todo => !todo.done).length ?? 0;
      if (forYou) row.forYou = forYou;
      if (row.unread && links?.messages.length) {
        const count = unreadOf(links.messages, Math.max(state?.baseline ?? 0, state?.sessions[row.id]?.timestamp ?? 0));
        if (count) row.unreadCount = count;
        else row.unread = false;
      }
    }
    const shown = chatRows.filter(({ row }) => this.ratesWanted.has(row.id) || row.agents?.some(agent => agent.sessionId && this.ratesWanted.has(agent.sessionId)));
    const rates = this.ratesFor(shown.flatMap(({ row }) => (row.agents ?? []).flatMap(agent => agent.sessionId ? [agent.sessionId] : [])), now);
    const queued = await wait(queuedRead);
    const wakes = await wait(wakesRead);
    // A run that waits in pi-pool's turn queue or for an account emits nothing, so its pulse says why instead of reading stalled. A chat row
    // is built for this projection alone; another row may be the last projection's object, so it is copied.
    const accounts = this.accountWaitSource(this.accountAsks(), now);
    let waiting = false;
    for (const at of pulsed) {
      const row = rows[at]!;
      if (!row.pulse) continue;
      const pulse = withPoolWaits(row.pulse, row.id, queued, accounts);
      if (pulse.wait || pulse.subagents.some(child => child.wait)) waiting = true;
      if (pulse === row.pulse) continue;
      if (row.chat) row.pulse = pulse;
      else rows[at] = { ...row, pulse };
    }
    // Both waits below an agent are read walking up from each wake and queued session, once for every chat (`treeWakeIndex`).
    const above = (session: string) => this.childById.get(session)?.parentSessionId;
    const wakesIn = treeWakeIndex(wakes, above);
    const queuedBelow = queuedBelowIndex(queued, above);
    for (const { row } of chatRows) {
      await breathe();
      row.agents = withPoolBelow(withWaits(withQueue(withRates(row.agents ?? [], rates), queued), wakesIn), queuedBelow);
    }
    // Each park read stats its file in-line before its first await, and each spawned count below reads a folder in-line, so the loop gets a turn
    // between agents in both passes: at 21:56:20Z on 11-03, with CI on 51 of 80 cores, these passes and a major GC held the main thread 1.3 s.
    const pool = { queued, working: new Set<string>() };
    const parkReads: Promise<(readonly [string, SlotPark])[]>[] = [];
    for (const agent of chatRows.flatMap(({ row }) => row.agents ?? [])) {
      await breathe();
      parkReads.push(this.slotPark(agent, pool, now));
    }
    const parks = new Map((await wait(Promise.all(parkReads))).flat());
    for (const { row } of chatRows) row.agents = withSlotParks(row.agents ?? [], parks);
    await breathe();
    for (const { row } of chatRows) {
      const agents = row.agents ?? [];
      for (let at = 0; at < agents.length; at++) {
        await breathe();
        const agent = agents[at]!;
        const session = agent.sessionId ? this.find(agent.sessionId) : undefined;
        const folder = session ? subagentFolder(session) : undefined;
        const spawned = folder ? this.spawned.of(folder, now, agent.state === "idle") : 0;
        // An agent can be the last projection's object (`keptChatAgents`), which a frame gave out, so it gets a copy.
        if (spawned > (agent.subagentsTotal ?? 0)) agents[at] = { ...agent, subagentsTotal: spawned };
      }
    }
    // A chat row that came out as the last projection built it is that projection's object again (`keptChat`).
    const keptChats = new Map<string, SessionRow>();
    for (const { at, row } of chatRows) {
      await breathe();
      const kept = keptChat(this.keptChats.get(row.id), row);
      rows[at] = kept;
      keptChats.set(row.id, kept);
    }
    this.keptChats = keptChats;
    // A queued agent's place moves as the queue drains, so the rows go out again while one waits too.
    this.scheduleRates(waiting || chatRows.some(({ row }) => row.agents?.some(agent => agent.state === "working" || agent.queued !== undefined)));
    this.projectionOwnMs.push(own + performance.now() - ran);
    return { rows, tags: labels?.tags ?? [] };
  }

  /**
   * The rows of the daemon rows marked changed since the last row stage, and of each row an input changed for (`rowsToVisit`), built again into
   * `order`; every other row stays as that order holds it. It reads the rows and their subagents as the catalog indexed them last (`settle`).
   * Until 11-04 each projection walked every listed row (4,500 on the live chat that day) to check its key, sort it and index it for the chats'
   * agents, about a third of its 210 ms of own code, while a roster update changed a few rows. `ownMs` is the time its own code ran.
   */
  private async projectRows(input: RowInputs): Promise<{ running: Map<string, SessionSummary[]>; children: Map<string, SessionSummary[]>; ownMs: number }> {
    let own = 0;
    let ran = performance.now();
    let slice = ran;
    this.settle();
    const summaries = this.summaries;
    if (this.childMaps?.from !== this.childSummaries) {
      this.childMaps = { from: this.childSummaries, running: runningByParent(this.childSummaries), children: childrenByParent(this.childSummaries) };
    }
    const { running, children } = this.childMaps;
    const { full, ids } = this.rowsToVisit(input, summaries);
    const selfName = this.hosts?.selfName ?? null;
    const baseline = input.state?.baseline ?? 0;
    const firstOf = (row: SessionRow): string => firstTask(summaries.get(row.id) ?? {});
    let walked = 0;
    this.order.begin(full);
    if (full) this.pulsed.clear();
    // A row whose session file head is not read yet costs about 0.8 ms (HEADS_FILE), so this loop looks at the clock on every row: 256 such rows
    // between two looks held the main thread about 200 ms after each start.
    for (const id of ids) {
      if (performance.now() - slice >= PROJECTION_SLICE_MS) {
        own += performance.now() - ran;
        await new Promise<void>(resolve => { setImmediate(resolve); });
        ran = slice = performance.now();
      }
      walked++;
      const row = summaries.get(id);
      const remote = row ? this.hostOf(id) : null;
      // Another box's saved session is listed by its daemon's word: its file is on that box's disk, not this one.
      if (!row || !(remote ? isListed(row, () => true) : listedHere(row)) || this.spares.has(id)) {
        this.keptRows.delete(id);
        this.order.remove(id);
        this.pulsed.delete(id);
        continue;
      }
      const host = remote ?? selfName;
      const schedule = this.scheduleKept.get(id);
      const labelsFor = this.labelsKept.get(id);
      const subtree = subtreeOf(row, children);
      const chat = input.chats?.has(id) === true;
      const working = isWorking(row, subtree);
      const origin = input.originOf(row);
      const archived = input.archivedByOwner?.has(id) === true;
      // A working row's pulse reads the rows of its running subagents at any depth, so they are part of its key.
      const readAt = this.readAts.get(id);
      const fixed = scratchKey;
      fixed[0] = row; fixed[1] = readAt; fixed[2] = baseline; fixed[3] = labelsFor; fixed[4] = schedule; fixed[5] = subtree.cost; fixed[6] = subtree.running;
      fixed[7] = subtree.total; fixed[8] = origin; fixed[9] = host; fixed[10] = archived; fixed[11] = this.heldLifecycle.get(id); fixed[12] = working;
      const below = working ? runningBelow(row, running) : NO_ROWS;
      const before = this.keptRows.get(id);
      // A chat row gets its agents and counts written onto it, so it is built again.
      if (!chat && before && sameKey(before.key, fixed, below)) { this.order.put(id, before.row, firstOf); continue; }
      const key = [...fixed, ...below];
      const checkIn = input.checkIns?.get(id);
      const brief = input.briefs?.get(id);
      const held = this.heldLifecycle.get(id);
      const projected = this.applyHeld(row, projectRow(row, readAt, baseline, {
        ...(labelsFor ? { labels: labelsFor } : {}), ...(schedule ? { schedule } : {}), subtree, origin,
        ...(chat ? { chat: true, ...(checkIn ? { checkIn } : {}), ...(brief ? { brief } : {}) } : {}),
        ...(working ? { pulse: sessionPulse(row, running) } : {}) }));
      if (host) projected.host = host;
      // A chat in the index that the owner did not archive stays listed when its daemon lists it archived, since only the daemon wrote that, as the
      // idle unload's kill does. This box cannot write another box's file, so on 10-28 the Mac chat frontend bro kept the archived state the
      // 17:11Z unload wrote, the 17:14Z release dropped the hold that covered it, and the 17:20Z Mac list hid it from the sidebar for 42 min.
      if (chat && !archived && held !== "archived") projected.archived = false;
      // A chat the owner archived stays out of the sidebar when an agent message resumes its session; only his unarchive brings it back.
      if (archived) projected.archived = true;
      if (chat) this.keptRows.delete(id);
      else this.keptRows.set(id, { key, row: projected });
      this.order.put(id, projected, firstOf);
      if (projected.pulse) this.pulsed.add(id);
      else this.pulsed.delete(id);
    }
    this.order.end();
    this.rowsWalked = walked;
    return { running, children, ownMs: own + performance.now() - ran };
  }

  /**
   * The session ids the row stage builds again: those `pending` collected (a daemon row or a subagent below it that changed, `markIndexed`, and
   * the catalog's own changes such as `holdLifecycle`), each chat, and each row whose read marker, labels, schedule, chat or archive mark, or
   * origin rule changed since the last stage; every row on the first stage and when the read baseline moves (`full`). It keeps what it compared
   * for the next stage.
   */
  private rowsToVisit(input: RowInputs, summaries: ReadonlyMap<string, SessionSummary>): { full: boolean; ids: Iterable<string> } {
    const ids = this.pending;
    this.pending = new Set();
    const full = this.pendingAll || !this.incremental || (input.state?.baseline ?? 0) !== this.seen.baseline;
    this.pendingAll = false;
    const mark = (id: string) => { ids.add(id); };
    const readAts = new Map<string, number | undefined>();
    for (const [id, marker] of Object.entries(input.state?.sessions ?? {})) readAts.set(id, marker?.timestamp);
    for (const [id, at] of readAts) if (this.readAts.get(id) !== at || !this.readAts.has(id)) mark(id);
    for (const id of this.readAts.keys()) if (!readAts.has(id)) mark(id);
    this.readAts = readAts;
    // The labels file is parsed again for each projection, so a thread's labels count as changed only when they read differently.
    const threads = input.labels?.threads ?? {};
    const labelsKept = new Map<string, ThreadLabels>();
    for (const id of Object.keys(threads)) {
      const now = threads[id]!;
      const was = this.labelsKept.get(id);
      if (this.labelsKept.has(id) && sameValue(was, now, 2)) labelsKept.set(id, was!);
      else { labelsKept.set(id, now); mark(id); }
    }
    for (const id of this.labelsKept.keys()) if (!labelsKept.has(id)) mark(id);
    this.labelsKept = labelsKept;
    if (this.seen.schedules !== this.schedules) {
      const scheduleKept = new Map<string, ThreadSchedule>();
      for (const [id, now] of this.schedules) {
        const was = this.scheduleKept.get(id);
        if (was !== undefined && sameValue(was, now, 1)) scheduleKept.set(id, was);
        else { scheduleKept.set(id, now); mark(id); }
      }
      for (const id of this.scheduleKept.keys()) if (!scheduleKept.has(id)) mark(id);
      this.scheduleKept = scheduleKept;
    }
    const sets = { chats: input.chats ?? new Set<string>(), archived: input.archivedByOwner ?? new Set<string>(), own: input.originOf.own, tests: input.originOf.tests };
    for (const name of ["chats", "archived", "own", "tests"] as const) {
      const was = this.seen[name];
      const now = sets[name];
      if (was === now) continue;
      for (const id of now) if (!was.has(id)) mark(id);
      for (const id of was) if (!now.has(id)) mark(id);
    }
    this.seen = { baseline: input.state?.baseline ?? 0, schedules: this.schedules, ...sets };
    if (full) return { full, ids: new Set([...summaries.keys(), ...this.order.ids(), ...this.keptRows.keys()]) };
    for (const id of sets.chats) ids.add(id);
    return { full, ids };
  }

  /**
   * Output rates per session from prod otel (src/usage/otel.ts sessionRates) for the agents of the chats whose Agents card a page shows, asked
   * at most once per LIVE_RATE_MS for the same ids; nothing when no source is wired or no card shows. A projection never waits for the answer:
   * it takes the last answer and asks again in the background, and an answer that differs from the last one sends a new frame. On 10-18 a
   * scratch serve at the live rate waited about 225 ms for the usage worker on every fourth projection, and those waits were the projections'
   * whole 90th percentile (300 ms against 60 ms median).
   */
  private ratesFor(sessionIds: string[], now: number): Record<string, TokenRate> {
    const ids = [...new Set(sessionIds)].sort();
    const key = ids.join(",");
    const known = this.rates;
    if (!this.ratesReading && !(known && known.key === key && now - known.at < LIVE_RATE_MS)) {
      const reading = this.ratesReading = (ids.length ? this.ratesSource(ids).catch(() => ({})) : Promise.resolve({}))
        .then(value => {
          const changed = JSON.stringify(value) !== JSON.stringify(known?.value ?? {});
          this.rates = { key, at: now, value };
          if (changed && !this.closed) void this.emit();
        }).finally(() => { if (this.ratesReading === reading) this.ratesReading = undefined; });
    }
    return known?.value ?? {};
  }

  /**
   * A page shows the Agents card of `id`, a chat or a job session of one (client BoardPanel.svelte), until the returned function runs. Only
   * these chats' agents get rates, so prod otel is asked nothing while no page shows a card.
   */
  wantRates(id: string): () => void {
    this.ratesWanted.set(id, (this.ratesWanted.get(id) ?? 0) + 1);
    void this.emit();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.ratesWanted.get(id) ?? 1) - 1;
      if (left > 0) this.ratesWanted.set(id, left);
      else this.ratesWanted.delete(id);
    };
  }
  private ratesReading: Promise<void> | undefined;

  /** While an agent of a chat works, the rows go out again every RATES_MS; the timer stops once nothing works. */
  private scheduleRates(working: boolean): void {
    if (!working || this.ratesTimer || this.closed || this.listeners.size === 0) return;
    this.ratesTimer = setTimeout(() => { this.ratesTimer = undefined; void this.emit(); }, RATES_MS);
    this.ratesTimer.unref();
  }

  /**
   * The rows now. A call while a projection runs on the same inputs takes that projection's rows instead of building its own: on 10-18 a scratch
   * serve of this box's chats got 22 to 98 rows() calls per 30 s, from duty, check-in and archive code looking up one row each, and every call
   * built all 3,700 rows and every chat's agents beside the frames' own projections. A change to the daemon rows or a notify() starts a new one.
   */
  async rows(): Promise<SessionRow[]> {
    const running = this.running;
    if (running && running.inputs === this.inputs) return (await running.result).rows;
    if (this.lastFrame?.inputs === this.inputs && Date.now() - this.lastFrame.at < this.frameGap()) return [...this.lastFrame.rows];
    // A frame that waits out emitGapMs starts after this call's change, so its rows serve the call too.
    const waiting = this.emitRun;
    if (waiting && !waiting.started && this.listeners.size) {
      const asked = this.inputs;
      await waiting.promise.catch(() => {});
      if (this.lastFrame && this.lastFrame.inputs >= asked) return [...this.lastFrame.rows];
    }
    return (await this.tracked()).rows;
  }
  /**
   * The rows of the last frame and the inputs it began on. Until 10-20 a rows() call between frames built its own projection: on a scratch serve
   * on a copy of the live data dir with its chats, 140 to 220 projections ran a minute while frames went out at most every emitGapMs (120).
   */
  private lastFrame: { inputs: number; rows: SessionRow[]; at: number } | undefined;
  /** Bumped by each change the catalog hears of (new daemon rows, and every emit: notify, schedules, cut ends, rates), so rows() never takes a projection that began before one. */
  private inputs = 0;
  private running: { inputs: number; result: ReturnType<Catalog["project"]> } | undefined;
  /** The rows of the last projection that ended, whoever asked for it (a frame or a `rows` call), and the inputs it began on (`heldAgents`). */
  private latest: { inputs: number; rows: SessionRow[] } | undefined;
  /**
   * The chats' agents the last run saved at its stop (`AGENTS_FILE`), which `heldAgents` gives until this run's first projection on the disk
   * copies of every box ends.
   */
  private saved: ReadonlyMap<string, readonly ChatAgent[]> | undefined;
  /**
   * Whether the disk copies of this box and every other box are loaded (`SessionPeer.loaded`), so a projection begun since holds every chat's
   * row. At the 07:25:34Z start on 10-26 a projection began on no rows, its 0 rows replaced the saved agents, and three agents reads at
   * 07:25:35Z projected for 2.06 s each ("the last projection of 0 rows lacks its row").
   */
  private copiesLoaded = false;
  private tracked(): ReturnType<Catalog["project"]> {
    const started = performance.now();
    const run = { inputs: this.inputs, result: this.project(), full: this.copiesLoaded && this.peer.listed };
    void run.result.then(({ rows }) => {
      this.lastProjectionMs = performance.now() - started;
      this.projectionMs.push(this.lastProjectionMs);
      if (run.full && (!this.latest || this.latest.inputs <= run.inputs)) { this.latest = { inputs: run.inputs, rows }; this.saved = undefined; }
    }, () => {});
    this.running = run;
    void run.result.finally(() => { if (this.running === run) this.running = undefined; }).catch(() => {});
    return run.result;
  }

  async event(): Promise<SessionsEvent> {
    const { rows, tags } = await this.tracked();
    return { type: "sessions", sessions: rows, tags, daemon: this.daemon, ...(this.lastError && this.daemon === "down" ? { error: this.lastError } : {}) };
  }

  private emitRun: { started: boolean; promise: Promise<void> } | undefined;
  private emitNext: Promise<void> | undefined;
  private emittedAt = 0;
  /** The last frame sent, which a new subscriber gets at once. */
  private lastEvent: SessionsEvent | undefined;
  /**
   * The least time between two frame projections, from a sweep on 10-18. Scratch serve on a copy of browser-chat, fake daemons at the live
   * rate (13.3 roster updates a second), one held page, 120 s each: a window of 0, 100, 150, 250, 500 and 1000 ms made 4.9, 4.6, 4.9, 4.0,
   * 2.05 and 1.08 frames a second, and the main thread was 29.1, 29.1, 28.4, 24.6, 16.5 and 13.5% busy. A projection took about 200 ms
   * there, so a window under that changes nothing. 500 ms keeps most of the cut and halves the sidebar's lag against 1 s. The first change
   * after a quiet window goes out at once.
   */
  emitGapMs = 500;
  /** The wall time of the last projection that ended, in ms (`frameGap`). */
  private lastProjectionMs = 0;
  /**
   * The least time between two frames: emitGapMs, or PROJECTION_SHARE times the last projection's wall time when that is longer, so frames
   * hold at most about 1 / PROJECTION_SHARE of the main thread however many rows there are. With 6,900 rows on 10-27 a projection took 150 to
   * 200 ms, roster updates came 5.5 times a second (331 in 60 s, each changing a field), frames went out at the 500 ms floor, 114 a minute,
   * and in the 18:07Z to 18:55Z CPU profile projections were 520 s of the main thread's 1,259 busy s (41%) while the service log read it
   * 81 to 84% busy and reads took 1.4 to 4.2 s.
   */
  private frameGap(): number { return Math.max(this.emitGapMs, PROJECTION_SHARE * this.lastProjectionMs); }
  /**
   * One projection at a time, at most one per `emitGapMs`: an emit asked for while one waits joins it, and one asked for while one runs waits
   * for it, and every such ask shares one run after it, so each caller still gets a frame built after its change. On 10-18 the service's main
   * thread was about 95% busy and project() took half of it, and frames went out in bursts of 4 identical lists within 140 ms from projections
   * that overlapped.
   */
  private emit(): Promise<void> {
    this.inputs++;
    const running = this.emitRun;
    if (running && !running.started) return running.promise;
    if (running) {
      this.emitNext ??= running.promise.catch(() => {}).then(() => { this.emitNext = undefined; return this.emit(); });
      return this.emitNext;
    }
    const wait = this.emittedAt + this.frameGap() - Date.now();
    const run = { started: false, promise: Promise.resolve() };
    const start = (): Promise<void> => { run.started = true; return this.emitOnce(); };
    run.promise = (wait > 0 ? new Promise<void>(resolve => { setTimeout(resolve, wait).unref(); }).then(start) : start())
      .finally(() => { if (this.emitRun === run) this.emitRun = undefined; });
    this.emitRun = run;
    return run.promise;
  }

  /**
   * Frames wait for the copy's first rows: a schedule reply or a notify that lands before them would report "up" with no rows. A "down" frame
   * goes out only with its cause, so a service start shows no banner before its first connect.
   */
  private async emitOnce(): Promise<void> {
    if (this.listeners.size === 0 || (this.daemon === "up" && !this.peer.listed) || (this.daemon === "down" && !this.lastError)) return;
    this.emittedAt = Date.now();
    const inputs = this.inputs;
    const event = await this.event();
    this.lastEvent = event;
    this.lastFrame = { inputs, rows: event.sessions, at: Date.now() };
    // Each listener diffs and sends the frame on its own socket; the loop gets a turn between them once they ran PROJECTION_SLICE_MS.
    let slice = performance.now();
    for (const listener of [...this.listeners]) {
      if (performance.now() - slice >= PROJECTION_SLICE_MS) { await new Promise<void>(resolve => { setImmediate(resolve); }); slice = performance.now(); }
      if (this.listeners.has(listener)) listener(event);
    }
  }

  notify(): Promise<void> { return this.emit(); }

  /**
   * The rows of the last frame while a listener holds the feed, so that every change the catalog hears of sends a new frame within emitGapMs and
   * one projection; null with no listener or before the first frame. A read of one row takes these instead of building every row and every
   * chat's agents again: on 10-18 the chat_board tool's api/threads/<id>/agents read started its own projection on each call, since the inputs
   * change 13.3 times a second, and it answered in 1.0 to 3.5 s 34 times between 15:13Z and 17:03Z while projections ran a p90 of 0.7 to 2.7 s.
   */
  framedRows(): readonly SessionRow[] | null {
    return this.listeners.size && this.lastEvent ? this.lastEvent.sessions : null;
  }

  /**
   * A chat's agents with no wait for a projection: the last frame's while a listener holds the feed, else the last projection's, with a new one
   * started behind the answer when the catalog heard of a change since, else, until this run's first projection ends, what the last run saved
   * at its stop. Undefined for a chat none of them holds, which the caller projects. The api/threads/<id>/agents read waited for a projection
   * of its own with no page open: on a scratch serve on a copy of browser-chat on 10-24 its first read after the start took 14.0 s (5.1 s for
   * the daemon's first list, 5.4 s for the first projection) and each later one 62 to 180 ms; live, the first projection after each of the 9
   * starts on 10-24 from 15:20Z took 7.1 to 8.6 s, and the 3 reads over 1 s in 2 days (2.8 to 7.6 s) all came in a minute after a start.
   */
  heldAgents(id: string): readonly ChatAgent[] | undefined {
    const framed = this.framedRows();
    if (framed) return framed.find(row => row.id === id)?.agents;
    const latest = this.latest;
    if (!latest) return this.saved?.get(id);
    if (latest.inputs !== this.inputs && !this.running) void this.rows().catch(() => {});
    return latest.rows.find(row => row.id === id)?.agents;
  }

  /**
   * Which rows `heldAgents` read for a chat it found no agents for, for the agents read's line when it projects instead. At 06:42Z on 10-26,
   * 54 s after the 06:41:36Z start, the read of chat 01a17670 projected for 2.9 s, and nothing said whether the frame, the last projection or
   * the saved agents lacked it.
   */
  heldSource(id: string): string {
    const framed = this.framedRows();
    const holds = (rows: readonly SessionRow[]) => rows.some(row => row.id === id) ? "holds its row with no agents" : "lacks its row";
    if (framed) return `the last frame of ${framed.length} rows ${holds(framed)}`;
    if (this.latest) return `the last projection of ${this.latest.rows.length} rows ${holds(this.latest.rows)}`;
    return this.saved ? `the agents the last run saved for ${this.saved.size} chats lack it` : "no frame, projection or saved agents yet";
  }

  /** Writes each chat's agents of the last projection to `agentsFile`, for the next run's `heldAgents` before its first projection. */
  private async saveAgents(): Promise<void> {
    const rows = this.latest?.rows;
    if (!this.agentsFile || !rows) return;
    const chats = Object.fromEntries(rows.flatMap(row => row.chat ? [[row.id, row.agents ?? []] as const] : []));
    const temp = `${this.agentsFile}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ savedAt: new Date().toISOString(), chats } satisfies SavedAgents), { mode: 0o600 });
    await rename(temp, this.agentsFile);
  }

  /** Writes the heads of the listed session files to HEADS_FILE beside `agentsFile`, for the next run's first projection. */
  private async saveHeads(): Promise<void> {
    if (!this.agentsFile) return;
    const files = new Set([...this.summaries.values()].flatMap(row => row.sessionFile ? [row.sessionFile] : []));
    const path = join(dirname(this.agentsFile), HEADS_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(heldHeads(files, this.origins)), { mode: 0o600 });
    await rename(temp, path);
  }

  /** Writes the session file tails this run read to TAILS_FILE beside `agentsFile`, for the next start's cut and slot-park reads. */
  private async saveTails(): Promise<void> {
    if (!this.agentsFile) return;
    const path = join(dirname(this.agentsFile), TAILS_FILE);
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ savedAt: new Date().toISOString(), cuts: this.cuts.held(), parks: heldSlotParkReads() }), { mode: 0o600 });
    await rename(temp, path);
  }

  /** Like `subscribe`, without the refresh a page load asks for: a page's agents feed starts on each chat it opens or unfolds. */
  watch(listener: (event: SessionsEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.lastEvent) listener(this.lastEvent);
    else void this.event().then(listener, () => {});
    return () => { this.listeners.delete(listener); };
  }

  subscribe(listener: (event: SessionsEvent) => void): () => void {
    this.listeners.add(listener);
    // A page load gets the list as it was at the last frame at once, and the fresh one when the refresh's projection lands.
    if (this.lastEvent) listener(this.lastEvent);
    void this.refresh().catch(async () => { listener(await this.event()); });
    return () => { this.listeners.delete(listener); };
  }

  /** A top-level thread, else a subagent session, so a child transcript opens read the same way as its parent. */
  async summary(sessionId: string): Promise<SessionSummary | undefined> {
    let summary = this.find(sessionId);
    if (!summary && (!this.peer.synced || mayBeUnlisted(sessionId, Date.now()))) { await this.refresh(); summary = this.find(sessionId); }
    // Until every other box listed once, a session this box lacks may run there: the service start's adopt would forget a chat on the Mac.
    if (!summary && await this.unplaced(sessionId)) throw new Error(unplacedMessage(sessionId));
    summary ??= this.find(sessionId);
    // Another box's session file is read here from its local copy, so the copy is brought up to date for whoever asked (check-ins, briefs, history).
    if (summary && this.hosts && this.hostOf(sessionId)) await this.localFile(summary).catch(error => {
      process.stderr.write(`catalog: copy of ${sessionId.slice(0, 8)} from ${this.hostOf(sessionId)}: ${error instanceof Error ? error.message : String(error)}\n`);
    });
    if (!summary || this.heldLifecycle.get(sessionId) !== "archived") return summary;
    const { activeSessionId: _activeSessionId, ...saved } = summary;
    return { ...saved, lifecycle: "archived" };
  }

  /** A session's title from what the catalog holds now, with no refresh; null when it is not listed. */
  title(sessionId: string): string | null {
    const row = this.find(sessionId);
    return row ? sessionTitle(row) : null;
  }

  /** True once every other box of hosts.json listed its sessions, and always without hosts.json. */
  hostsListed(): boolean { return this.hosts?.allListed() ?? true; }

  /** True once every other box of hosts.json answered a list in this run, so an id none lists is on none; always without hosts.json. */
  hostsSynced(): boolean { return this.hosts?.allSynced() ?? true; }

  /** The other boxes' rows, live ones only from a box whose daemon answers now; empty without hosts.json. */
  remoteRows(): readonly SessionSummary[] { return this.hosts?.rows() ?? []; }
  /** Each other host with its rows, for the watch line's per-host numbers. */
  remoteHosts(): { host: Host; rows: readonly SessionSummary[] }[] { return this.hosts?.hostRows() ?? []; }
  /** This box's name in hosts.json; null without the file or when this box is not in it. */
  selfHostName(): string | null { return this.hosts?.self?.name ?? null; }

  /** The daemon's rows from the last list as it sent them, live roster rows laid over; empty before the first full list. */
  daemonRows(): readonly SessionSummary[] {
    return this.peer.listed ? this.peer.list() : [];
  }

  /** This box's daemon rows with a worker (`SessionPeer.liveRows`), without a pass over every saved row; empty before the first full list. */
  daemonLiveRows(): readonly SessionSummary[] {
    return this.peer.listed ? this.peer.liveRows() : [];
  }

  /** The local running rows asleep before their next model call (`asleepInRun`), each with its tree's root session and its provider. */
  private accountAsks(): AccountAsk[] {
    const asks: AccountAsk[] = [];
    // Only a row with a worker can be asleep in its run, and only this box's rows count, so it reads this box's live rows, the indexed ones
    // in the index's order (top-level rows, then subagents), instead of every row of every box.
    this.settle();
    const live = this.peer.listed ? this.peer.liveRows() : [];
    const top = live.filter(row => isTopLevel(row) && this.summaries.get(row.sessionId) === row);
    for (const row of [...top, ...live.filter(row => !isTopLevel(row) && this.indexedRows.has(row))]) {
      const provider = row.model?.provider;
      if (!provider || !asleepInRun(row) || this.hostOf(row.sessionId) !== null) continue;
      let top = row;
      const seen = new Set([row.sessionId]);
      for (let up = this.find(top.parentSessionId ?? ""); up && !seen.has(up.sessionId); up = this.find(up.parentSessionId ?? "")) { seen.add(up.sessionId); top = up; }
      asks.push({ session: row.sessionId, tree: top.sessionId, provider });
    }
    return asks;
  }

  /**
   * The agent's wait for a pi-pool slot when it is not at work, by session id: Prime's own park on its row, else its file (`readRowSlotPark`;
   * a file is read again only when it changed), against the queue places this projection read.
   */
  private async slotPark(agent: ChatAgent, pool: { queued: ReadonlyMap<string, QueuePlace>; working: Set<string> }, now: number): Promise<(readonly [string, SlotPark])[]> {
    const row = agent.sessionId && agent.state !== "working" ? this.find(agent.sessionId) : undefined;
    const park = row ? poolPark((await rowSlotPark(row).catch((): FileSlotPark => ({ complete: true }))).park, agent.sessionId!, now, pool) : null;
    return park ? [[agent.sessionId!, park] as const] : [];
  }

  private find(sessionId: string): SessionSummary | undefined {
    this.settle();
    return this.summaries.get(sessionId) ?? this.childById.get(sessionId);
  }

  /** The last activity of each session the daemon lists below `sessionId` at any depth, in epoch ms, NaN for one with none. */
  childActivity(sessionId: string): number[] {
    this.settle();
    const children = childrenByParent(this.childSummaries);
    const times: number[] = [];
    const seen = new Set([sessionId]);
    const pending = [...(children.get(sessionId) ?? [])];
    for (let child = pending.pop(); child; child = pending.pop()) {
      if (seen.has(child.sessionId)) continue;
      seen.add(child.sessionId);
      times.push(Date.parse(child.lastActivityAt ?? ""));
      pending.push(...(children.get(child.sessionId) ?? []));
    }
    return times;
  }

  /** The session and every session the daemon lists below it at any depth, as the catalog holds them now; empty when it is not listed. */
  tree(sessionId: string): SessionSummary[] {
    const root = this.find(sessionId);
    if (!root) return [];
    const children = childrenByParent(this.childSummaries);
    const rows = [root];
    const seen = new Set([sessionId]);
    for (let at = 0; at < rows.length; at++) {
      for (const child of children.get(rows[at]!.sessionId) ?? []) {
        if (seen.has(child.sessionId)) continue;
        seen.add(child.sessionId);
        rows.push(child);
      }
    }
    return rows;
  }

  /** Native usage cost of each subagent under a parent session, from the daemon summaries of non-top-level sessions. */
  childUsage(parentSessionId: string): ChildUsage[] {
    this.settle();
    return this.childSummaries.filter(row => row.parentSessionId === parentSessionId).map(row => ({ sessionId: row.sessionId,
      ...(row.rlmChildId ? { rlmChildId: row.rlmChildId } : {}), ...(row.sessionName ? { sessionName: row.sessionName } : {}),
      ...(row.usage && Number.isFinite(row.usage.cost) ? { cost: row.usage.cost } : {}) }));
  }

  /** Changes the row of a session this server changed itself, such as a saved session's new name, in the copy of the box that lists it. */
  patchRow(sessionId: string, fields: Partial<SessionSummary>): void {
    if (!this.hosts?.patch(sessionId, fields) && !this.peer.patch(sessionId, fields)) return;
    if (this.peer.listed) void this.apply().catch(() => {});
  }

  /** This box's session ids and active session ids from its last list, and the ones of them with a worker now. */
  private own: ReadonlySet<string> = new Set<string>();
  private ownActive: ReadonlySet<string> = new Set<string>();
  /** Sessions already logged as running on two boxes. */
  private readonly duplicates = new Set<string>();
  /** The box of each session id and active session id this server started on another box, until that box's list names it (`place`). */
  private readonly placed = new Map<string, string>();

  /**
   * Sends the commands for a session this server just started on another box to that box before its list names the session. On 10-19 three
   * new Mac threads in a row answered 502 "Unknown active session" and lost their first message: the prompt right after the create went to
   * this box's daemon, because the Mac's roster had not listed the session yet.
   */
  place(host: string, ...ids: string[]): void { for (const id of ids) { this.placed.set(id, host); this.pending.add(id); } this.inputs++; }
  /** A spare session made for a new thread the owner is still writing (ThreadHub.prewarm) stays out of the sidebar until his send takes it. */
  spare(sessionId: string, on: boolean): void { if (on) this.spares.add(sessionId); else this.spares.delete(sessionId); this.pending.add(sessionId); this.inputs++; }
  private readonly spares = new Set<string>();

  /**
   * The hosts.json box whose daemon runs `id` (a session id or active session id); null for this box and when there is no hosts.json. A session
   * this box lists too is this box's unless only the other box has a worker for it.
   */
  hostOf(id: string): string | null {
    const host = this.hosts?.hostOf(id);
    if (!host) return this.placed.get(id) ?? null;
    this.placed.delete(id);
    const { own, ownActive } = this.ownNow();
    if (!own.has(id)) return host.name;
    return !ownActive.has(id) && this.hosts!.isActive(id) ? host.name : null;
  }

  /**
   * This box's session ids and active session ids as its copy holds them now, kept per copy `idsVersion`, so `hostOf` reads them without indexing
   * every row. Until 10-27 each hostOf call after a copy change ran `settle`, a full index of every box's rows with the roster hand-on: the
   * daemon sent 331 roster updates in 60 s, the outbox, wake and unload paths asked hostOf between them, and in the 18:07Z to 18:55Z CPU
   * profile those settles held the main thread 108.5 s of 2,849 s, with the projections' own index on top.
   */
  private ownNow(): { own: ReadonlySet<string>; ownActive: ReadonlySet<string> } {
    if (!this.peer.listed) return { own: this.own, ownActive: this.ownActive };
    if (this.ownAt?.version !== this.peer.idsVersion) this.ownAt = { version: this.peer.idsVersion, ...ownIds(this.peer.list()) };
    return this.ownAt;
  }
  private ownAt: { version: number; own: Set<string>; ownActive: Set<string> } | undefined;

  /** The path the session's own daemon knows its file by: another box's path for a row whose file the catalog names by its local copy. */
  daemonPath(summary: Pick<SessionSummary, "sessionId" | "sessionFile">): string | undefined {
    const host = this.hostOf(summary.sessionId);
    return host && summary.sessionFile ? remotePath({ name: host }, summary.sessionFile) : summary.sessionFile;
  }

  /** The client of the daemon that runs `id`: another box's through its bridge socket, else this box's. It may still be connecting. */
  clientFor(id: string): DaemonClient {
    const host = this.hostOf(id);
    return (host && this.hosts?.client(host)) || this.client;
  }

  /** The hosts.json entry of another box; undefined for this box and for a name hosts.json does not list. */
  hostEntry(name: string): Host | undefined { return this.hosts?.registry.hosts.find(candidate => candidate.name === name); }

  /** True for a hosts.json box other than this one, whose folders and files are on its own disk. */
  isOtherHost(name: string | null | undefined): boolean { return !!name && !!this.hosts?.client(name); }

  /** The hello this service last read from the named box's daemon (this box's when the name is null or its own), without connecting. */
  helloOf(name: string | null): DaemonClient["hello"] {
    return (name && name !== this.hosts?.selfName ? this.hosts?.client(name) : this.client)?.hello;
  }

  /** Whether the named box's daemon link is up now (this box's when the name is null or its own). */
  reachable(name: string | null): boolean {
    if (!name || name === this.hosts?.selfName) return this.daemon === "up";
    return this.hosts?.status().some(host => host.name === name && host.up) === true;
  }

  /** A connected client for the named box, this box's when the name is absent or its own; it throws for a name hosts.json does not list. */
  async hostClient(name?: string | null): Promise<DaemonClient> {
    if (!name || name === this.hosts?.selfName) { await this.connect(); return this.client; }
    const client = await this.hosts?.ready(name);
    if (!client) throw new Error(`There is no host ${name} in hosts.json.`);
    return client;
  }

  /**
   * A connected client of the daemon that runs `id`. Until every other box listed once, an id this box does not list may be another box's, so
   * it throws rather than send it here: at 04:22Z on 10-18 the box service's first wake tick ran 2 s before the Mac's list and dropped 3 Mac
   * jobs' wakes as "no such session".
   */
  async daemonFor(id: string): Promise<DaemonClient> {
    if (await this.unplaced(id)) throw new Error(unplacedMessage(id));
    return this.hostClient(this.hostOf(id));
  }

  /**
   * `unplaced` with no daemon list, for a read that must not wait on one (the agents read in chat-server.ts). It is false until this box's copy
   * has listed, from its disk copy or a list, since only then do its rows say a session is not here: a scratch serve with no copy and no page
   * open lists nothing until a read refreshes, and read this box's own chat 01a1164b as unplaced for 40 s.
   */
  async unplacedNow(id: string): Promise<boolean> {
    await this.peer.loaded();
    return this.peer.listed && await this.unplaced(id);
  }

  /**
   * True while `id` is not this box's and some other box has not listed yet, so it may run there. It first waits for the disk copies of the
   * last run: at 06:57:21Z on 10-18 a restart read the Mac's 3,060-row copy 2 s after its start, and a chat list at 06:57:22.8Z still found
   * the Mac unlisted. Before the copies each restart refused every Mac session for the 8 to 43 s the Mac's full list took (11 restarts from
   * 05:41 to 06:53Z; the first wake tick after the 06:15:41Z one refused 16 wakes). A session the copies lack stays unplaced until every box
   * answered a list this run: on 10-18 each restart's adopt forgot Mac chat 01a11ba8, which the Mac's copy held, because the copy was read
   * during this wait and the row was never looked up again, and a copy up to 30 min old may lack a newer chat.
   */
  private async unplaced(id: string): Promise<boolean> {
    this.settle();
    if (!this.hosts || this.hosts.allSynced() || this.own.has(id)) return false;
    await Promise.all([this.peer.loaded(), this.hosts.loaded()]);
    this.settle();
    return !this.hosts.allSynced() && !this.own.has(id) && !this.hosts.hostOf(id);
  }

  /** The socket a new DaemonClient opens for the named box: its bridge socket, else this box's daemon socket. */
  socketPathFor(name?: string | null): string {
    return name && this.hosts && name !== this.hosts.selfName ? this.hosts.socketPath(name) : this.socketPath;
  }

  /** A path on this disk that holds the session's file: the file itself, or for another box's session a copy kept current through its relay. */
  async localFile(summary: Pick<SessionSummary, "sessionId" | "sessionFile">): Promise<string | undefined> {
    if (!summary.sessionFile) return undefined;
    const name = this.hostOf(summary.sessionId);
    const host = name ? this.hostEntry(name) : undefined;
    return host ? await this.hosts!.mirror(host, remotePath(host, summary.sessionFile)) : summary.sessionFile;
  }

  /**
   * The copy this box already holds of another box's session file and its size, read without asking that box; undefined for a session on this
   * box or one with no copy yet. A session file only grows, so a page before a place inside the copy reads the same from it. On 10-22 the
   * owner's Show earlier on a Mac chat took 1.6 to 2.4 s in the seconds after each chat release, waiting on the relay behind the restart's
   * opens, against about 20 ms to read the page from the copy.
   */
  heldCopy(summary: Pick<SessionSummary, "sessionId" | "sessionFile">): { file: string; size: number } | undefined {
    const name = summary.sessionFile ? this.hostOf(summary.sessionId) : null;
    const host = name ? this.hostEntry(name) : undefined;
    if (!host || !summary.sessionFile) return undefined;
    const file = mirrorPath(host, remotePath(host, summary.sessionFile));
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    return size > 0 ? { file, size } : undefined;
  }

  /**
   * The row shows this lifecycle until the daemon list agrees (archived: listed as archived with no active session). The daemon scan can lag
   * behind the session file, and the terminal agents view hides a deactivated row the same way until it does.
   */
  holdLifecycle(sessionId: string, lifecycle: "archived" | "active"): void { this.heldLifecycle.set(sessionId, lifecycle); this.pending.add(sessionId); this.inputs++; }

  private applyHeld(row: SessionSummary, projected: SessionRow): SessionRow {
    const held = this.heldLifecycle.get(row.sessionId);
    if (!held) return projected;
    const agrees = held === "archived" ? row.lifecycle === "archived" && row.activeSessionId === undefined : row.lifecycle !== "archived";
    if (agrees) { this.heldLifecycle.delete(row.sessionId); this.pending.add(row.sessionId); return projected; }
    if (held === "active") return { ...projected, archived: false };
    const { pulse: _pulse, ...rest } = projected;
    return { ...rest, archived: true, kind: "saved", status: "saved", working: false, subagentsRunning: 0, unread: false };
  }

  /** This box's hosts.json name; null without hosts.json. */
  selfHost(): string | null { return this.hosts?.selfName ?? null; }

  /** Each box's folders, its 30 most recently used, so New chat offers a box only the folders on its own disk. */
  async workspaces(): Promise<Workspace[]> {
    this.settle();
    if (this.summaries.size === 0) await this.refresh().catch(() => {});
    const byFolder = new Map<string, Workspace>();
    for (const row of this.summaries.values()) {
      const at = row.lastActivityAt ?? row.modified ?? row.created;
      const host = this.hostOf(row.sessionId) ?? this.selfHost();
      const key = `${host ?? ""}\0${row.cwd}`;
      const entry = byFolder.get(key) ?? { cwd: row.cwd, host, count: 0 };
      entry.count++;
      if (at && (!entry.lastUsedAt || at > entry.lastUsedAt)) entry.lastUsedAt = at;
      byFolder.set(key, entry);
    }
    const perHost = new Map<string | null, number>();
    return [...byFolder.values()].sort((left, right) => (right.lastUsedAt ?? "").localeCompare(left.lastUsedAt ?? ""))
      .filter(entry => { const shown = perHost.get(entry.host) ?? 0; perHost.set(entry.host, shown + 1); return shown < 30; });
  }

  private stateSaved = false;
  /**
   * Saves the chats' agents, the session heads and the session tails for the next start, once; `close` saves them when nothing did before. A
   * chat backend saves them as it quiesces (chat-backend.ts), before a hand-over's fence refuses every write under the agent dir: saved at the
   * stop, none landed after a hand-over from 11-08 on, chat-heads.json stayed at its Nov 8 copy, and the start of the 16:26:16Z successor on 11-19
   * spent 11.2 s in readTail and about 3.5 s in fileDecides, firstTask and scanFirst on its main thread reading again what those files held.
   */
  async save(): Promise<void> {
    if (this.stateSaved) return;
    this.stateSaved = true;
    await this.saveAgents().catch(error => { process.stderr.write(`catalog: saving the chats' agents: ${error instanceof Error ? error.message : String(error)}\n`); });
    await this.saveHeads().catch(error => { process.stderr.write(`catalog: saving the session heads: ${error instanceof Error ? error.message : String(error)}\n`); });
    await this.saveTails().catch(error => { process.stderr.write(`catalog: saving the session tails: ${error instanceof Error ? error.message : String(error)}\n`); });
  }

  async close(): Promise<void> {
    const first = !this.closed;
    this.closed = true;
    if (first) await this.save();
    clearInterval(this.projectionTimer);
    this.peer.close();
    clearTimeout(this.schedulesTimer);
    clearTimeout(this.ratesTimer);
    clearTimeout(this.staleTimer);
    this.listeners.clear();
    this.client.close();
    this.hosts?.close();
  }
}
