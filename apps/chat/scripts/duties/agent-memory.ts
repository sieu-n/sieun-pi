/**
 * Duty helper: agent memory works (owner's words, #sw-factory-build, 11-20, msg mwojbdrv: "is memory working as intended?", then msg
 * mwojhtg4: "ideal하게 어떤 데이터가 각각 있을거 같냐니까? 그리고 그렇게 자동적으로 알아서 시스템이 굴러갈때까지 계속 감시하고 고치라니까?", c228).
 * Each real agent of :5184 (agents.json, not archived and not a walk's test agent) keeps its own memory in its folder's Prime harness store,
 * `<agents dir>/<slug>/harness/harness_state.json`, which pi-host loads into every thread of the agent. What each store should hold is the
 * agent's row, `<agents dir>/<slug>/memory-ideal.json` (memory-ideal.ts): expected entries with the words a right entry holds, 3 recall
 * questions with the words a right answer holds, the old chats whose corrections belong to the agent, and what a store must not hold. The
 * agent keeps its row with its memory, and its own Area review helper reads its store against the row with the same `gradeStore`, so the
 * agent that rewrites an entry settles the miss in the same review. `~/work/agent-memory/ideal.json` keeps what binds every store:
 * `general_corrections`, `public_values` and the rules.
 *
 * Metrics:
 *   agents_on_ideal_pct, the headline: the share of real agents whose store holds every expected entry and no secret value, must-not
 *     entry with `match` words or scratch entry; an agent whose ideal expects nothing matches while its store is empty. An agent made under a day ago with
 *     no row yet is not measured (`agents_ideal_unwritten`, flag `ideal_unwritten`), like a correction under a day old: on 11-24
 *     crawler-guy, made 3 h before the run, read as off its ideal. After a day a missing row is a miss, and so is a row that does not
 *     read. A change an agent made to its row in the last day is listed as `ideal_row_changed`, which is no miss.
 *   corrections_captured_pct: the share of the owner's corrections about an agent, at least a day old, that its store names by id or msg id;
 *     a correction ideal.json lists in `general_corrections` binds every agent, reaches it through the ledger and is left out.
 *   scratch_entries: entries in the agents' stores that are session state or step status instead of lasting knowledge. Each one puts its
 *     agent off its ideal, since ideal.json's rules.must_not names both, so the headline carries it and the duty lists no metric for it.
 *   recall_right_pct: a blind fresh session of each agent answers its 3 questions; the share answered right. An answer that holds its
 *     match words is right with no model call; one that misses them goes to one direct model call (POST /api/model/complete, `gradeAnswer`)
 *     that compares its meaning with the row's expected answer and gives right or wrong with one line of why, stored beside the grade. A
 *     grader with no verdict leaves that answer not measured (`recall_ungraded`), never right or wrong. A
 *     session whose wait ran out with no reply got no model answer (`unanswered`), so its questions are not measured: the share is over
 *     the sessions that answered, `recall_agents_unmeasured` counts the rest, and when none answered the metric keeps the value of the
 *     newest run in LAST_RUNS_FILE whose detail holds an answered session (`recall_carried_at`). The
 *     session is a throwaway `test: true` agent made through POST /api/agents with a copy of the agent's brief and store, so no answer writes
 *     into the real store and no owner list shows it; it is archived and its folder deleted after the answer, and a sweep before and after
 *     the run archives and deletes any recall agent a killed run left.
 *   recall_agents_left: recall agents still unarchived or with a folder after the run (target 0).
 *   skills_drift: the items `sw skills check` lists (GET /api/skills/check), each place the skill folders on the boxes differ from the skills
 *     DB, such as a folder no row owns or a row whose git folder left main (target 0). Memory is what one agent keeps and a skill is what every
 *     agent keeps, so this duty watches both (#sw-factory-build p193, 11-24: "지금 skills sdk가 제대로 적용된거야?").
 *
 * Its output's `n` is the count of real agents it measured: the agents read, less those on another box or made under a day ago with no ideal.
 *
 * How match words read is in memory-ideal.ts (`holds`).
 *
 * The first run on 11-20, before any fix, read 1 of 8 agents on their ideal, 0 of 19 corrections kept, 1 scratch entry and 11 of 21
 * recall answers right, and took 17 s with the 7 recall sessions in parallel.
 * The duty's definition is agent-memory.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/agent-memory.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/agent-memory.ts [--no-recall] [--only <slug,...>] [--ideal <file>]
 *   [--data-dir <dir>] [--agents-dir <dir>] [--corrections <file>] [--server http://127.0.0.1:5184]
 *        node --import tsx scripts/duties/agent-memory.ts --grade-set ~/work/agent-memory/recall-gold-261129.json
 *   grades a saved set of answers with the live grader alone, prints one line per case and exits 1 when any grade differs from the reader's.
 * Defaults: APPS_CHAT_DATA_DIR else ~/.pi/agent/chat, APPS_CHAT_AGENTS_DIR else ~/.pi/agent/agents,
 * ~/.prime/agent/browser-chat/corrections.json, APPS_CHAT_URL else http://127.0.0.1:5184. Without OUTPUT_FILE the result prints to stdout.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isMain } from "./main-module.ts";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { listMemory, putMemory } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import { ChatRecords } from "../../server/chat-records.ts";
import { AGENTS } from "../../server/record-kinds.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { carriedLight, light } from "./light.ts";
import { DEFAULT_AGENTS_DIR, DEFAULT_IDEAL, entryText, gradeStore, holds, readRow, rowPath, storeEntries, type Ideal, type Question } from "./memory-ideal.ts";

const DAY_MS = 86_400_000;
/**
 * How long a recall session gets for its first answer. On 11-20 a fresh seo session answered in 49 s. On 11-22 every Opus account was at its
 * limit until 22:44Z and 22:46Z, so pi-pool parked the seo and vent sessions for 754 s and 874 s, and vent answered 898 s after its send.
 */
const ANSWER_WAIT_MS = 20 * 60_000;
/**
 * The longest a recall waits from its send, sleeping time included. ANSWER_WAIT_MS counts only the polls where the thread is not sleeping,
 * because pi-pool's slot wait is no part of the answer. On 12-03 the 16 recall sessions sent at 22:31Z slept on pi-pool's slots until the
 * 20 min wait ran out at 22:51Z, and pi-pool had booked their slots up to 23:40Z, 69 min after the send; 11-28 and 11-30 ended the same way.
 */
const RECALL_WALL_MS = 90 * 60_000;
const POLL_MS = 5_000;
/**
 * How long a recall's newest turn may read over and empty (`emptyTurn`) before the recall ends with EMPTY_TURN. A fresh thread read that
 * way for 18 to 48 s on 11-20 right after a pi-host restart while it still worked, so this is 2.5 times the longest of those. On 11-22 three
 * right answers that the page drew as private notes cost the whole ANSWER_WAIT_MS each.
 */
const EMPTY_SETTLE_MS = 120_000;
export const EMPTY_TURN = "empty turn";

interface AgentRecord { id: string; slug: string; name: string; workThread: string; home?: string; archived?: boolean; test?: boolean; agentsDir?: string; comm?: Record<string, string>; createdAt?: number }
interface Correction { id: string; at: string; chat: { id: string; name?: string }; rule: string; ref?: string; pastRefs?: { ref?: string }[]; status?: string }

export interface Finding { kind: string; excerpt: string; sig: string }

/** The corrections about an agent: from its work or comm threads, a chat named "<agent> · <room>", or an old chat ideal.json names. */
export function correctionsOf(record: AgentRecord, corrections: readonly Correction[], chats: readonly string[]): Correction[] {
  const threads = new Set([record.workThread, ...Object.values(record.comm ?? {}), ...chats]);
  return corrections.filter(c => c.status !== "retired" && (threads.has(c.chat.id) || (c.chat.name ?? "").startsWith(`${record.name} · `)));
}

/**
 * A store keeps a correction when it names the correction's id, one of its refs, or an owner msg id in one of them. Recording a fix
 * moves the owner's post into `pastRefs` and sets `ref` to the fix, so on 11-25 entries that named "ch_14ad7a70/p177 (mwtofxek)" for
 * c236 read as not kept.
 */
export const captured = (c: Correction, text: string): boolean => {
  if (new RegExp(`\\b${c.id}\\b`).test(text)) return true;
  const refs = [c.ref, ...(c.pastRefs ?? []).map(p => p.ref)].filter((r): r is string => !!r);
  if (refs.some(r => text.includes(r))) return true;
  const msgIds = refs.flatMap(r => r.match(/\bmw[0-9a-z]{6}\b/g) ?? []);
  return msgIds.some(m => new RegExp(`\\b${m}\\b`).test(text));
};

/** An agent made under a day ago with no ideal.json row yet: the duty job writes the row on the agent's first day, so it is not measured. */
export const idealUnwritten = (record: { createdAt?: number }, want: unknown, now: number): boolean =>
  !want && record.createdAt !== undefined && record.createdAt > now - DAY_MS;

const pct = (part: number, whole: number): number => (whole ? Math.round((1000 * part) / whole) / 10 : 100);

/**
 * The duty's lights from its metrics: the share of the `agents` measured whose store is on its ideal (the headline), the share of due
 * corrections their stores name, the share of recall answers right and the items the skills check lists. A light is amber when its number
 * was not measured: no agent or no ideal file, no correction due (`corrections_due` 0), a skills check that failed, or no recall answer,
 * where it shows the share an earlier run read (`recall_carried_at`) when one did.
 */
export function memoryLights(metrics: Readonly<Record<string, number>>, agents: number): Light[] {
  const recall = light("recall answers right", metrics.recall_right_pct, ">=", 100, "%");
  return [
    light("agents on their ideal memory", metrics.agents_on_ideal_pct, ">=", 100, "%", agents),
    light("his corrections saved in memory", metrics.corrections_captured_pct, ">=", 100, "%", agents && metrics.corrections_due),
    metrics.recall_carried_at === undefined ? recall : carriedLight(recall, metrics.recall_carried_at),
    light("skill folders the skills check lists", metrics.skills_drift, "<=", 0),
  ];
}

/**
 * How long a call keeps trying while the chat server does not answer at all. An apps/chat release restarts the server for a second or two,
 * and on 11-22 releases at 05:11 and 05:16 UTC ended a detached d3 rerun with "fetch failed, ECONNREFUSED" before it graded anyone.
 */
export const RESTART_WAIT_MS = 120_000;

/** Calls the chat server; a refused or dropped connection is retried every 2 s up to `restartWaitMs`, an HTTP error is not. */
export async function call(server: string, method: string, path: string, body?: unknown, restartWaitMs = RESTART_WAIT_MS): Promise<any> {
  const started = Date.now();
  let response: Response;
  for (;;) {
    try {
      response = await fetch(`${server}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      break;
    } catch (error) {
      if (Date.now() - started >= restartWaitMs) throw error;
      await sleep(Math.min(2000, restartWaitMs));
    }
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : undefined;
}
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

/** The numbered answers of a reply, by question number; a reply with no numbers gives its whole text to every question. */
export function splitAnswers(text: string, count: number): string[] {
  const parts = text.split(/^\s*(?:\*\*)?(\d)[.)]/m);
  const out: string[] = Array(count).fill("");
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const n = Number(parts[i]) - 1;
    if (n >= 0 && n < count) out[n] += parts[i + 1]!;
  }
  return out.every(answer => !answer.trim()) ? Array(count).fill(text) : out;
}

interface TurnItem { kind: string; live?: boolean; text?: string; sent?: string[]; stop?: string; error?: string; usage?: { cost?: number } }
/** The thread's run status as GET /api/c/<thread> reads it: "sleeping" while pi-pool parks its model call for an account slot. */
type RunStatus = "working" | "idle" | "sleeping" | "failed";

/**
 * The reply of a recall session's newest turn once it is over, or null while it runs. A turn is over when it is not live and holds an
 * answer, a stop or an error. `live` alone is not enough: without a watcher it comes from the server's cached thread status, and a fresh test
 * thread can read idle while its run works. On 11-20 at 05:43Z, right after a pi-host restart, 4 of 7 sessions read as an empty, not-live
 * turn at cost 0 within 18 to 48 s and their real answers landed in the same turn moments later.
 * A thread that is working or sleeping is not over either. A pi-pool slot wait parks the run as sleeping, which reads as not live, and ends
 * with a model call that fails with "the account slot is open" and is sent again a few seconds later. On 11-22 the vent session was graded
 * on that error at 877 s and its answer landed at 898 s.
 * A turn with no answer whose error comes from pi-pool is not over in any status: pi-host sends that model call again. On 11-26 at 07:31 KST
 * 8 sessions read "pi-pool: the token hook gave no token (lock_wait_timeout)" at 6 s outside a sleep and were graded 0 of 22 wrong.
 */
export function finishedReply(items: readonly TurnItem[], status?: RunStatus): { reply: string; cost?: number; error?: string } | null {
  if (status === "working" || status === "sleeping") return null;
  const turn = items.findLast(item => item.kind === "turn");
  if (!turn || turn.live !== false) return null;
  const reply = [turn.text ?? "", ...(turn.sent ?? []).filter(post => post !== turn.text)].join("\n");
  if (!reply.trim() && !turn.stop && !turn.error) return null;
  if (!reply.trim() && turn.error?.startsWith(POOL_ERROR)) return null;
  const failed = reply.trim() ? undefined : turn.error ?? `turn ${turn.stop}`;
  return { reply, ...(turn.usage?.cost !== undefined ? { cost: turn.usage.cost } : {}), ...(failed ? { error: failed } : {}) };
}

/** Whether the thread is idle and its newest turn is over with no text, no post, no stop and no error, which `finishedReply` waits past. */
export function emptyTurn(items: readonly TurnItem[], status?: RunStatus): boolean {
  if (status === "working" || status === "sleeping") return false;
  const turn = items.findLast(item => item.kind === "turn");
  return !!turn && turn.live === false && !turn.text?.trim() && !turn.sent?.some(post => post.trim()) && !turn.stop && !turn.error;
}

/** How the error of a recall whose wait ran out starts. */
const NO_ANSWER = "no answer within";
/** How the error of a model call that pi-pool gave no account starts. */
const POOL_ERROR = "pi-pool:";

/**
 * How one recall answer was graded. `words`: it held its match words, or it was empty or its session failed, with no model call. `model`:
 * it missed its match words and one direct model call read its meaning, with the grader's one line of why. `none`: the grader got no answer
 * (no account, a timeout, a reply that was neither right nor wrong), so `right` is null and the question is not measured.
 */
export interface Grade { right: boolean | null; by: "words" | "model" | "none"; why?: string }
/** One model reply to one prompt; it throws when the model gives none. The helper's is POST /api/model/complete. */
export type Judge = (prompt: { system: string; prompt: string }) => Promise<string>;

/**
 * The grader's instructions. From 11-26 to 11-28 match words alone graded 9 answers wrong, and 6 of them were right in other words: "ruled
 * out" or "is out" for no, "0 unposted findings" for findings_unposted, "all of auto-sns-agent" for the whole repo. A row's expected answer
 * can also lag the agent's store, as fable-auditor's did twice, so a newer way that reaches the same decision is right.
 */
export const GRADER_SYSTEM = [
  "You grade one answer an AI agent gave from memory to a recall question about its own work.",
  "First find the core of the expected answer: the fact or decision that answers the question asked, usually its first clause. Clauses after it, such as who else to tell, which step to hold or which file or tool to read, are side details.",
  "Right: the agent's answer states that core, in any words. Missing or different side details never make it wrong. An answer that reaches the same conclusion by another check, tool or newer procedure is right, because the expected answer can be older than the agent's memory.",
  "Wrong: the answer contradicts the core, says it does not know, or does not state the core.",
  "Reply with exactly two lines. Line 1 is the one word right or wrong. Line 2 is one short sentence naming the core and whether the answer states it.",
].join("\n");

export const graderPrompt = (q: Question, answer: string): string => [
  `Question: ${q.q}`,
  `Expected answer: ${q.answer?.trim() || `an answer that says ${q.match.map(word => word.split("|").join(" or ")).join(", and ")}`}`,
  `Agent's answer: ${answer.trim()}`,
].join("\n\n");

/** The grader's verdict and its why line, or null for a reply that does not open with right or wrong. */
export function parseVerdict(text: string): { right: boolean; why: string } | null {
  const lines = text.trim().split(/\n+/).map(line => line.replace(/^[*_#>\s]+|[*_\s]+$/g, "")).filter(Boolean);
  const verdict = /^(right|wrong)\b[.:,]?\s*(.*)$/i.exec(lines[0] ?? "");
  if (!verdict) return null;
  const why = [verdict[2], ...lines.slice(1)].filter(Boolean).join(" ").trim();
  return { right: verdict[1]!.toLowerCase() === "right", why: why.slice(0, 300) };
}

/**
 * Grades one recall answer: its match words first, and only an answer that misses them goes to one model call that reads its meaning. An
 * empty answer and an answer of a failed session are wrong with no call; a grader that gives no verdict leaves the question not measured.
 */
export async function gradeAnswer(q: Question, answer: string, judge: Judge, sessionError?: string): Promise<Grade> {
  if (sessionError) return { right: false, by: "words", why: `the recall session failed: ${sessionError}`.slice(0, 300) };
  if (!answer.trim()) return { right: false, by: "words", why: "no answer to this question" };
  if (holds(answer, q.match)) return { right: true, by: "words" };
  let reply: string;
  try {
    reply = await judge({ system: GRADER_SYSTEM, prompt: graderPrompt(q, answer) });
  } catch (error) {
    return { right: null, by: "none", why: `the grader got no answer: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
  }
  const verdict = parseVerdict(reply);
  if (!verdict) return { right: null, by: "none", why: `the grader's reply was neither right nor wrong: ${reply.trim().slice(0, 200) || "(empty)"}` };
  return { right: verdict.right, by: "model", why: verdict.why };
}

/** One case of a saved grading set such as ~/work/agent-memory/recall-gold-261129.json: a real or made-up answer with a reader's grade. */
export interface GoldCase { run: string; agent: string; q: string; given: string; expected_then?: { answer?: string; match: string[] }; true_grade: "right" | "wrong"; kind?: string }
/**
 * Grades every case of a saved set as the helper grades a recall answer. A made-up case with no expected answer of its own takes the
 * one of a case with the same agent and question.
 */
export async function gradeSet(cases: readonly GoldCase[], judge: Judge): Promise<(GoldCase & Grade & { agrees: boolean })[]> {
  return Promise.all(cases.map(async c => {
    const expected = c.expected_then ?? cases.find(o => o.expected_then && o.agent === c.agent && o.q === c.q)?.expected_then;
    if (!expected) throw new Error(`case ${c.run} ${c.agent} has no expected answer and no case with its question has one`);
    const grade = await gradeAnswer({ q: c.q, match: expected.match, ...(expected.answer ? { answer: expected.answer } : {}) }, c.given, judge);
    return { ...c, ...grade, agrees: grade.right === (c.true_grade === "right") };
  }));
}

/** How long one grader call may take, a wait for an account included. */
const GRADER_TIMEOUT_MS = 120_000;
/** The helper's judge: one direct model call through the chat server's POST /api/model/complete. */
export const serverJudge = (server: string): Judge => async ({ system, prompt }) =>
  ((await call(server, "POST", "/api/model/complete", { system, prompt, maxTokens: 200, timeoutMs: GRADER_TIMEOUT_MS })) as { text: string }).text;

/** One agent's recall as a run's detail file stores it under `agents[].recall`; a grade of null was not measured. */
export interface RecallRow { error?: string; unanswered?: boolean; graded?: { right: boolean | null }[] }
/**
 * Whether a recall session got no model answer before its wait ran out, which is no wrong answer: on 11-23 at 07:31 KST all 12 sessions
 * ended "no answer within 1200 s" while 3 of 42 accounts took new work and up to 82 sessions waited, and the run stored recall 0 of 31.
 * A detail file from before the `unanswered` field says it only in the error.
 */
export const unanswered = (row: RecallRow): boolean => row.unanswered ?? !!row.error?.startsWith(NO_ANSWER);
/**
 * The questions graded and answered right over the sessions that answered, the number of sessions that did not, and the answers the grader
 * gave no verdict on (`ungraded`), which count neither right nor wrong.
 */
export function recallCount(rows: readonly RecallRow[]): { asked: number; right: number; unmeasured: number; ungraded: number } {
  const answered = rows.filter(row => !unanswered(row));
  const all = answered.flatMap(row => row.graded ?? []);
  const graded = all.filter(g => typeof g.right === "boolean");
  return { asked: graded.length, right: graded.filter(g => g.right).length, unmeasured: rows.length - answered.length, ungraded: all.length - graded.length };
}
/**
 * The share of the newest earlier run whose detail file measured something, or null when no run did. `runs` is LAST_RUNS_FILE, where each
 * run names its detail file, and `count` reads a detail file as a part of a whole, with a whole of 0 when that run measured nothing. A
 * blind check that got no model answer keeps this share: the recall check here and the reply check of owner-style.ts.
 */
export function lastMeasured(runs: readonly { at: number; detail?: string }[], read: (file: string) => unknown, count: (detail: unknown) => { part: number; whole: number }): { pct: number; at: number } | null {
  for (const run of runs.filter(run => run.detail).sort((a, b) => b.at - a.at)) {
    let detail: unknown;
    try { detail = read(run.detail!); } catch { continue; }
    const { part, whole } = count(detail);
    if (whole) return { pct: pct(part, whole), at: run.at };
  }
  return null;
}
/** The recall share of the newest earlier run whose detail file holds an answered session, counted the same way, or null when no run measured one. */
export function lastMeasuredRecall(runs: readonly { at: number; detail?: string }[], read: (file: string) => unknown): { pct: number; at: number } | null {
  return lastMeasured(runs, read, detail => {
    const rows = ((detail as { agents?: { recall?: RecallRow }[] } | null)?.agents ?? []).flatMap(agent => agent.recall ? [agent.recall] : []);
    const count = recallCount(rows);
    return { part: count.right, whole: count.asked };
  });
}

/** The name every recall agent starts with; its stamp ends it. */
const RECALL_NAME = "memory recall ";
/**
 * The age past which a recall agent belongs to a run that died: a recall waits at most ANSWER_WAIT_MS after it makes its agent, plus one
 * poll and its calls, so one older than twice that is no live run's. A younger agent of another stamp is a run still going.
 */
const STALE_MS = 2 * ANSWER_WAIT_MS;

interface Made { id: string; thread: string }
const folderOf = (agentsDir: string, id: string): string => join(agentsDir, id.replace(/^ag_/, ""));

/** Deletes a recall agent's folder and archives its work thread; answers whether the server took the archive. */
async function discard(server: string, agentsDir: string, made: Made): Promise<boolean> {
  rmSync(folderOf(agentsDir, made.id), { recursive: true, force: true });
  return call(server, "PATCH", `/api/c/${made.thread}`, { archived: true }).then(() => true, () => false);
}

/**
 * Archives and deletes the recall agents a run leaves: those of `stamp`, and those older than STALE_MS that a killed run left (the duty's
 * hard stop sends SIGKILL, which skips every finally; on 11-20 seven recall agents stayed unarchived). It also deletes each recall folder
 * whose agent is archived or gone. Answers what it cleaned and the agents the server would not archive.
 */
export async function sweepRecallAgents(server: string, agentsDir: string, opts: { stamp?: string; now: number }): Promise<{ swept: string[]; left: string[] }> {
  const folders = existsSync(agentsDir) ? readdirSync(agentsDir).filter(name => name.startsWith("memory-recall-")).map(name => join(agentsDir, name)) : [];
  const agents = await call(server, "GET", "/api/agents?test=1") as { id: string; name: string; thread: string; archived?: boolean; createdAt?: number }[];
  const recall = agents.filter(agent => agent.name.startsWith(RECALL_NAME) && !agent.archived);
  const dead = recall.filter(agent => (opts.stamp && agent.name.endsWith(` ${opts.stamp}`)) || (agent.createdAt ?? 0) < opts.now - STALE_MS);
  const swept: string[] = [];
  const left: string[] = [];
  for (const agent of dead) (await discard(server, agentsDir, agent) ? swept : left).push(agent.id);
  const live = new Set(recall.filter(agent => !dead.includes(agent)).map(agent => folderOf(agentsDir, agent.id)));
  for (const folder of folders.filter(folder => !live.has(folder))) {
    rmSync(folder, { recursive: true, force: true });
    if (!swept.includes(`ag_${basename(folder)}`)) swept.push(`ag_${basename(folder)}`);
  }
  return { swept, left };
}

/**
 * One blind recall session: a throwaway test agent with a copy of the agent's brief and store gets the questions as the owner would ask
 * them, and the reply is read once its turn ends. The agent is archived and its folder removed after, on an answer, an error or the wait
 * running out.
 */
export async function recall(server: string, agentsDir: string, record: AgentRecord, questions: readonly Question[], stamp: string,
  timing: { waitMs: number; pollMs: number; settleMs?: number; wallMs?: number } = { waitMs: ANSWER_WAIT_MS, pollMs: POLL_MS }): Promise<{ reply: string; seconds: number; cost?: number; thread?: string; error?: string; unanswered?: true }> {
  const started = Date.now();
  let made: Made | undefined;
  const cwd = record.home && existsSync(record.home) ? realpathSync(record.home) : undefined;
  try {
    made = await call(server, "POST", "/api/agents", { name: `${RECALL_NAME}${record.slug} ${stamp}`, test: true, ...(cwd ? { cwd } : {}) }) as Made;
    const dir = folderOf(agentsDir, made.id);
    mkdirSync(join(dir, "harness"), { recursive: true });
    const source = join(agentsDir, record.slug);
    if (existsSync(join(source, "brief.md"))) cpSync(join(source, "brief.md"), join(dir, "brief.md"));
    if (existsSync(join(source, "harness", "harness_state.json"))) cpSync(join(source, "harness", "harness_state.json"), join(dir, "harness", "harness_state.json"));
    // The memory entries live in memory.sqlite (pi-harness memory-store.ts); the copy goes in row by row, never as a file a writer holds open.
    putMemory(join(dir, "harness"), listMemory(join(source, "harness")));
    const text = ["Quick questions, answer each from what you remember, without searching the repo, wiki or web. Number your answers 1 to " +
      `${questions.length}, one or two sentences each, and say "don't know" when you don't.`, ...questions.map((q, i) => `${i + 1}. ${q.q}`)].join("\n");
    await call(server, "POST", `/api/c/${made.thread}/send`, { text, requestId: `memory-recall-${record.slug}-${stamp}` });
    const settleMs = timing.settleMs ?? EMPTY_SETTLE_MS;
    let emptySince: number | undefined;
    // The time the thread was not sleeping on pi-pool's account slot, which is what waitMs limits; a failed poll counts as awake.
    let awakeMs = 0;
    let polledAt = Date.now();
    for (;;) {
      await sleep(timing.pollMs);
      // A failed poll is read again on the next one: on 11-22 a pi-host restart at 05:28 UTC answered 500 "pi-host is shutting down"
      // for ten seconds and ended 5 of 10 recalls with no answer, though durable runs resume after a restart.
      const polled = await Promise.all([
        call(server, "GET", `/api/c/${made.thread}/items`) as Promise<{ items: TurnItem[] }>,
        call(server, "GET", `/api/c/${made.thread}`) as Promise<{ summary: { status: RunStatus } }>,
      ]).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
      const done = polled instanceof Error ? null : finishedReply(polled[0].items, polled[1].summary.status);
      if (done) return { ...done, seconds: Math.round((Date.now() - started) / 1000), thread: made.thread };
      if (!(polled instanceof Error)) emptySince = emptyTurn(polled[0].items, polled[1].summary.status) ? emptySince ?? Date.now() : undefined;
      if (emptySince !== undefined && Date.now() - emptySince >= settleMs) {
        const error = `${EMPTY_TURN}: the turn ended with no text, post, stop or error and stayed so for ${Math.round(settleMs / 1000)} s`;
        return { reply: "", seconds: Math.round((Date.now() - started) / 1000), thread: made.thread, error };
      }
      const now = Date.now();
      if (polled instanceof Error || polled[1].summary.status !== "sleeping") awakeMs += now - polledAt;
      polledAt = now;
      const wallMs = timing.wallMs ?? RECALL_WALL_MS;
      if (awakeMs > timing.waitMs || now - started > wallMs) {
        const last = polled instanceof Error ? `, last poll ${polled.message.slice(0, 160)}` : "";
        const why = awakeMs > timing.waitMs ? `${Math.round(timing.waitMs / 1000)} s awake` : `${Math.round(wallMs / 1000)} s, ${Math.round((now - started - awakeMs) / 1000)} s of it asleep on pi-pool's slot`;
        return { reply: "", seconds: Math.round((now - started) / 1000), thread: made.thread, error: `${NO_ANSWER} ${why}${last}`, unanswered: true };
      }
    }
  } catch (error) {
    return { reply: "", seconds: Math.round((Date.now() - started) / 1000), error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (made) await discard(server, agentsDir, made);
  }
}

/** `sw skills check` as the server answers it: each place the skill folders on the boxes differ from the skills DB in chat.sqlite. */
async function skillsDrift(server: string): Promise<{ items: { kind: string; where: string; fix: string }[] } | { error: string }> {
  try {
    const response = await fetch(`${server}/api/skills/check`);
    if (!response.ok) return { error: `GET /api/skills/check answered ${response.status}` };
    const check = await response.json() as { items: { kind: string; copyId?: string; skillId?: string; box?: string; path?: string; fix: string[] }[] };
    return { items: check.items.map(item => ({ kind: item.kind, where: item.copyId ?? (item.kind === "gone" ? item.skillId! : `${item.box}:${item.path}`), fix: item.fix.join(" or ") })) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: {
    "data-dir": { type: "string" }, "agents-dir": { type: "string" }, ideal: { type: "string" }, corrections: { type: "string" },
    server: { type: "string" }, "no-recall": { type: "boolean" }, only: { type: "string" }, "grade-set": { type: "string" },
  } });
  const dataDir = resolve(values["data-dir"] ?? process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"));
  const agentsDir = values["agents-dir"] ? resolve(values["agents-dir"]) : DEFAULT_AGENTS_DIR();
  const idealFile = resolve(values.ideal ?? DEFAULT_IDEAL());
  const correctionsFile = resolve(values.corrections ?? join(homedir(), ".prime/agent/browser-chat/corrections.json"));
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  if (values["grade-set"]) {
    // A peek at the grader alone: grade a saved set through the live model call, print one line per case and exit 1 on any disagreement.
    const set = JSON.parse(readFileSync(resolve(values["grade-set"]), "utf8")) as { cases: GoldCase[] };
    const graded = await gradeSet(set.cases, serverJudge(server));
    for (const g of graded) process.stdout.write(`${g.agrees ? "agrees" : "DISAGREES"}\t${g.run}\t${g.agent}\treader ${g.true_grade}\tgrader ${g.right === null ? "not measured" : g.right ? "right" : "wrong"} by ${g.by}\t${g.why ?? ""}\n`);
    process.stdout.write(`${graded.filter(g => g.agrees).length} of ${graded.length} graded as the reader did\n`);
    process.exit(graded.every(g => g.agrees) ? 0 : 1);
  }
  const only = values.only ? new Set(values.only.split(",")) : null;
  const now = Date.now();
  const stamp = `${new Date(now).toISOString().slice(5, 16).replace(/[-T:]/g, "")}${Math.random().toString(36).slice(2, 4)}`;

  const records = (ChatRecords.standalone(dataDir).doc(AGENTS).value.agents as AgentRecord[])
    .filter(record => !record.archived && !record.test && (!only || only.has(record.slug)));
  const idealDoc = existsSync(idealFile) ? JSON.parse(readFileSync(idealFile, "utf8")) as Ideal : null;
  const publicValues = new Set((idealDoc?.public_values ?? []).map(row => row.value));
  const corrections = existsSync(correctionsFile) ? (JSON.parse(readFileSync(correctionsFile, "utf8")) as { corrections: Correction[] }).corrections : [];

  const flagged: Finding[] = [];
  const rows: Record<string, unknown>[] = [];
  let onIdeal = 0;
  let unwritten = 0;
  let correctionsDue = 0;
  let correctionsKept = 0;
  let scratch = 0;
  const recalls: Promise<void>[] = [];
  const recallOn = !values["no-recall"];
  const sweeps: { swept: string[]; left: string[] }[] = [];
  if (recallOn) {
    sweeps.push(await sweepRecallAgents(server, agentsDir, { now }));
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.once(signal, () => void sweepRecallAgents(server, agentsDir, { stamp, now: Date.now() }).finally(() => process.exit(signal === "SIGINT" ? 130 : 143)));
    }
  }
  const recallRows: RecallRow[] = [];
  const judge = serverJudge(server);

  for (const record of records) {
    const row: Record<string, unknown> = { agent: record.id };
    rows.push(row);
    if (record.agentsDir) {
      row.skipped = `folder on another box (${record.agentsDir})`;
      continue;
    }
    const entries = storeEntries(join(agentsDir, record.slug, "harness", "harness_state.json"));
    const read = readRow(agentsDir, record.slug);
    const want = "row" in read ? read.row : undefined;
    const rowError = "error" in read ? read.error : undefined;
    row.entries = entries.length;

    const { missing, forbidden, scratch: scratchHits, on: matches } = gradeStore(entries, want, publicValues);
    const expected = want?.expected ?? [];
    const fresh = idealUnwritten(record, want, now) && !forbidden.length && !rowError;
    if (matches) onIdeal++;
    if (fresh) {
      unwritten++;
      flagged.push({ kind: "ideal_unwritten", excerpt: `${record.slug} was made ${Math.round((now - record.createdAt!) / 3_600_000)} h ago and has no row at ${rowPath(agentsDir, record.slug)} yet, so it is not measured; write its row from its brief and store`, sig: `idealnew:${record.slug}` });
    }
    row.ideal = fresh ? "no ideal yet for this agent, made under a day ago" : want ? { expected: want.expected?.length ?? 0, missing: missing.map(exp => exp.title), mustNot: [...forbidden.map(hit => `${hit.entry.title} (${hit.rule})`), ...scratchHits.map(hit => `${hit.entry.title} (scratch: ${hit.reason})`)] }
      : rowError ? `its row does not read: ${rowError}` : "no ideal for this agent";
    if (!matches && !fresh) {
      const held = [
        forbidden.length ? `holds ${forbidden.length} must-not entr${forbidden.length === 1 ? "y" : "ies"}: ${forbidden[0]!.entry.title}` : "",
        scratchHits.length ? `holds ${scratchHits.length} scratch entr${scratchHits.length === 1 ? "y" : "ies"}: ${scratchHits[0]!.entry.title}` : "",
      ].filter(Boolean).join(" and ");
      const why = rowError ? `has a row that does not read: ${rowError}` : !want ? [`has no row at ${rowPath(agentsDir, record.slug)}`, held].filter(Boolean).join(" and it ")
        : !expected.length && entries.length ? `its ideal store is empty and it holds ${entries.length} entries`
        : [missing.length ? `misses ${missing.length} of ${want.expected!.length}: ${missing.slice(0, 3).map(exp => exp.title).join("; ")}` : "", held].filter(Boolean).join(", ");
      flagged.push({ kind: "off_ideal", excerpt: `${record.slug} ${why}`, sig: `ideal:${record.slug}:${missing.map(exp => exp.title).join("|")}:${forbidden.length}:${scratchHits.length}` });
    }
    // The agent keeps its own row, so each change it made in the last day is listed for agent factory to read; it is no miss.
    for (const change of (want?.changes ?? []).filter(change => Date.parse(change.at) > now - DAY_MS)) {
      flagged.push({ kind: "ideal_row_changed", excerpt: `${record.slug} changed its row at ${change.at}: ${change.what}${change.why ? `, because ${change.why}` : " (the changes line has no why, which the row needs)"}`.slice(0, 400), sig: `rowchange:${record.slug}:${change.at}:${change.what.slice(0, 40)}` });
    }

    const about = correctionsOf(record, corrections, want?.chats ?? []);
    const text = entries.map(entryText).join("\n");
    const general = new Set([...idealDoc?.general_corrections ?? [], ...want?.general_corrections ?? []]);
    const due = about.filter(c => Date.parse(c.at) <= now - DAY_MS && !general.has(c.id));
    const kept = due.filter(c => captured(c, text));
    correctionsDue += due.length;
    correctionsKept += kept.length;
    row.corrections = { about: about.map(c => c.id), general: about.filter(c => general.has(c.id)).map(c => c.id), due: due.length, captured: kept.map(c => c.id) };
    for (const c of due.filter(c => !kept.includes(c))) flagged.push({ kind: "correction_not_kept", excerpt: `${record.slug} ${c.id} (${c.at.slice(0, 10)}): ${c.rule.slice(0, 160)}`, sig: `corr:${record.slug}:${c.id}` });

    for (const { entry, reason } of scratchHits) {
      scratch++;
      flagged.push({ kind: "scratch_entry", excerpt: `${record.slug} ${entry.kind} "${entry.title.slice(0, 120)}" (${reason})`, sig: `scratch:${record.slug}:${entry.id}` });
    }

    const questions = want?.questions ?? [];
    if (recallOn && questions.length) {
      recalls.push(recall(server, agentsDir, record, questions, stamp).then(async result => {
        const answers = splitAnswers(result.reply, questions.length);
        const graded: (Grade & { q: string; answer: string })[] = result.unanswered
          ? questions.map((q, i) => ({ q: q.q, right: false, by: "words", answer: answers[i]!.trim().slice(0, 600) }))
          : await Promise.all(questions.map(async (q, i) => ({ q: q.q, ...(await gradeAnswer(q, answers[i]!, judge, result.error)), answer: answers[i]!.trim().slice(0, 600) })));
        row.recall = { ...result, reply: undefined, graded };
        recallRows.push({ ...result, graded });
        if (result.unanswered) {
          flagged.push({ kind: "recall_unmeasured", excerpt: `${record.slug} recall session got no model answer (${result.error}); its ${questions.length} questions are not measured`, sig: `recallnone:${record.slug}` });
          return;
        }
        if (result.error) flagged.push({ kind: "recall_failed", excerpt: `${record.slug} recall session: ${result.error}`, sig: `recallerr:${record.slug}` });
        for (const [i, g] of graded.entries()) {
          if (g.right === true) continue;
          if (g.right === null) {
            flagged.push({ kind: "recall_ungraded", excerpt: `${record.slug} Q${i + 1} "${g.q.slice(0, 100)}" is not measured: ${g.why}`, sig: `recallungraded:${record.slug}:${i}` });
            continue;
          }
          const why = g.why ? ` (${g.by === "model" ? "grader" : "check"}: ${g.why.slice(0, 160)})` : "";
          flagged.push({ kind: "recall_wrong", excerpt: `${record.slug} Q${i + 1} "${g.q.slice(0, 100)}" wants ${questions[i]!.answer?.slice(0, 120) || questions[i]!.match.join(" + ")}, got: ${g.answer.slice(0, 160) || "(nothing)"}${why}`, sig: `recall:${record.slug}:${i}` });
        }
      }));
    }
  }
  await Promise.all(recalls);
  if (recallOn) sweeps.push(await sweepRecallAgents(server, agentsDir, { stamp, now: Date.now() }));
  const left = sweeps.at(-1)?.left ?? [];
  for (const id of left) flagged.push({ kind: "recall_agent_left", excerpt: `${id} is a recall agent the server would not archive`, sig: `left:${id}` });

  const skills = await skillsDrift(server);
  if ("error" in skills) flagged.push({ kind: "source_error", excerpt: `sw skills check failed: ${skills.error}`, sig: "skills-check" });
  else for (const item of skills.items) flagged.push({ kind: "skills_drift", excerpt: `${item.kind} ${item.where}, fix with sw skills ${item.fix}`, sig: `skills:${item.kind}:${item.where}` });

  const measured = records.filter(record => !record.agentsDir).length - unwritten;
  const metrics: Record<string, number> = {
    ...("error" in skills ? {} : { skills_drift: skills.items.length }),
    corrections_captured_pct: pct(correctionsKept, correctionsDue),
    scratch_entries: scratch,
    agents_real: measured,
    agents_on_ideal: onIdeal,
    agents_ideal_unwritten: unwritten,
    corrections_due: correctionsDue,
    corrections_kept: correctionsKept,
  };
  if (idealDoc) metrics.agents_on_ideal_pct = pct(onIdeal, measured);
  if (recallOn) {
    metrics.recall_agents_left = left.length;
    metrics.recall_agents_swept = sweeps.reduce((sum, sweep) => sum + sweep.swept.length, 0);
  }
  const count = recallCount(recallRows);
  const lastRuns = !count.asked && (count.unmeasured || count.ungraded) && process.env.LAST_RUNS_FILE && existsSync(process.env.LAST_RUNS_FILE)
    ? JSON.parse(readFileSync(process.env.LAST_RUNS_FILE, "utf8") || "[]") as { at: number; detail?: string }[] : [];
  const carried = lastMeasuredRecall(lastRuns, file => JSON.parse(readFileSync(file, "utf8")));
  if (count.asked) {
    metrics.recall_right_pct = pct(count.right, count.asked);
    metrics.recall_asked = count.asked;
    metrics.recall_right = count.right;
  } else if (carried) {
    metrics.recall_right_pct = carried.pct;
    metrics.recall_carried_at = carried.at;
  }
  if (recallOn) {
    metrics.recall_agents_unmeasured = count.unmeasured;
    metrics.recall_ungraded = count.ungraded;
    metrics.recall_graded_by_model = recallRows.flatMap(row => (row.graded ?? []) as Grade[]).filter(g => g.by === "model").length;
  }
  const sessions = (n: number): string => `${n} recall session${n === 1 ? "" : "s"}`;
  const ungradedWords = count.ungraded ? `, and ${count.ungraded} answer${count.ungraded === 1 ? "" : "s"} the grader gave no verdict on ${count.ungraded === 1 ? "is" : "are"} not measured` : "";
  const recallWords = count.asked ? `${count.right} of ${count.asked} recall answers right${count.unmeasured ? `, and ${sessions(count.unmeasured)} got no model answer in time and ${count.unmeasured === 1 ? "is" : "are"} not measured` : ""}${ungradedWords}`
    : !count.unmeasured && !count.ungraded ? "no recall run"
    : `recall not measured, since ${count.unmeasured ? `none of the ${sessions(count.unmeasured)} got a model answer in time${ungradedWords}` : `the grader gave no verdict on any of the ${count.ungraded} answers`}` +
      (carried ? `, so recall_right_pct keeps the ${carried.pct}% measured at ${new Date(carried.at).toISOString().slice(0, 16)}Z` : ", and no earlier run measured it");
  const skillsWords = "error" in skills ? "sw skills check failed" : `${skills.items.length} skills drift item${skills.items.length === 1 ? "" : "s"}`;
  const output = {
    lights: memoryLights(metrics, measured),
    n: measured,
    metrics,
    flagged: [...(idealDoc ? [] : [{ kind: "source_error", excerpt: `no ideal file at ${idealFile}`, sig: "no-ideal" }]), { kind: "summary", excerpt: `${onIdeal} of ${measured} agents hold their ideal memory${unwritten ? ` (${unwritten} made under a day ago ${unwritten === 1 ? "has" : "have"} no ideal yet and ${unwritten === 1 ? "is" : "are"} not measured)` : ""}; ${correctionsKept} of ${correctionsDue} corrections a day old are kept; ` +
      `${scratch} scratch entries; ${recallWords}; ${skillsWords}`, sig: "summary" }, ...flagged],
    idealFile, agents: rows,
  };
  const json = JSON.stringify(output, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else process.stdout.write(`${json}\n`);
}
