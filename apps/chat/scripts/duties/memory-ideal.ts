/**
 * An agent's memory row and the store check both the agent and agent factory run against it.
 *
 * The row is `<agents dir>/<slug>/memory-ideal.json`, in the agent's own folder: the entries its store must hold (`expected`, each with
 * the words a right entry holds and an `example` of the fact), the questions a blind fresh session of it must answer (`questions`), what
 * the store must not hold (`must_not`) and a `changes` list. The agent keeps the row with its memory. From 11-26 to 11-28 the rows sat in
 * agent factory's ~/work/agent-memory/ideal.json, which no agent read, while every agent's daily Area review rewrote, merged and split its
 * entries: 16 of the 18 store misses d3 "Agent memory" flagged in those three days were an entry the agent had reworded or moved (9), a
 * fact that had changed (6) or a reason a rewrite dropped (1), and agent factory's d3 job fixed the row by hand each morning.
 *
 * Three callers grade a store with `gradeStore`, so they agree: d3's precheck (agent-memory.ts) for every agent, each agent's Area review
 * precheck (area-review.ts), which flags its own agent's misses to the review job, and this file as a command, which an agent runs after
 * it changes memory:
 *
 *   node <apps/chat>/scripts/duties/memory-ideal.ts --agent <slug or agent id> [--agents-dir <dir>] [--ideal <file>]
 *
 * It prints one line per miss with the two ways to settle it and exits 1, or prints that the store holds its row and exits 0. It runs
 * with plain node (type stripping) and imports only node: modules and repo files by relative path, like area-review.ts.
 *
 * A match word list is all-of, case-insensitive, and a word written "a|b" takes either form. A form starts at a word start, and a form of
 * up to 3 characters is a whole word, so "no" does not match "now"; a longer form may run on, so "revok" matches "revoked".
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { memoryDbPath } from "../../../../packages/pi-harness/src/core/memory-store.ts";
import { readState } from "../../../../packages/pi-harness/src/core/store.ts";
import { isMain } from "./main-module.ts";

export interface StoreEntry { id: string; kind: string; title: string; content: string; path?: string; created_at?: string }
export interface Expected { kind?: string; title: string; match: string[]; example?: string; source?: string }
export interface Question { q: string; answer?: string; match: string[] }
/** One line of a row's `changes`: what the agent changed in the row, why, and when. */
export interface RowChange { at: string; what: string; why: string }
export interface IdealRow { agent?: string; slug?: string; expected?: Expected[]; questions?: Question[]; chats?: string[]; must_not?: unknown[];
  /** Corrections from this agent's chats that bind every agent and so stay out of its store (the ledger digest carries them). */
  general_corrections?: string[]; changes?: RowChange[] }
/** A `public_values` row of ideal.json: a fixed dev-only credential committed in plaintext (`where`), which an entry may write out. */
export interface PublicValue { value: string; where: string }
/** ~/work/agent-memory/ideal.json, which keeps what binds every agent's store; the rows moved to the agents' folders on 11-29. */
export interface Ideal { general_corrections?: string[]; public_values?: PublicValue[] }

export const ROW_FILE = "memory-ideal.json";
export const rowPath = (agentsDir: string, slug: string): string => join(agentsDir, slug, ROW_FILE);
export const DEFAULT_AGENTS_DIR = (): string => resolve(process.env.APPS_CHAT_AGENTS_DIR ?? join(homedir(), ".pi/agent/agents"));
export const DEFAULT_IDEAL = (): string => join(homedir(), "work/agent-memory/ideal.json");

/** The longest form that must match as a whole word: on 11-20 seo's "no" matched inside "now". */
const SHORT_FORM = 3;
const wordChar = (char: string | undefined): boolean => !!char && /[a-z0-9_]/.test(char);

/** A form as a pattern: it starts at a word start, and a short form also ends at a word end. */
function formPattern(form: string): RegExp {
  const text = form.toLowerCase().replace(/\s+/g, " ").trim();
  const head = wordChar(text[0]) ? "(?<![a-z0-9_])" : "";
  const tail = text.length <= SHORT_FORM && wordChar(text.at(-1)) ? "(?![a-z0-9_])" : "";
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(head + escaped + tail);
}

/** All-of match: each word, or one of its `a|b` forms, appears in the text, case-insensitive. */
export function holds(text: string, words: readonly string[]): boolean {
  const hay = text.toLowerCase().replace(/\s+/g, " ");
  return words.every(word => word.split("|").some(form => formPattern(form).test(hay)));
}

/** The entries of a store, every kind; a store that is missing or does not parse is empty. */
export function storeEntries(file: string): StoreEntry[] {
  if (!existsSync(file) && !existsSync(memoryDbPath(dirname(file)))) return [];
  try {
    // readState adds the memory entries of memory.sqlite beside the file (pi-harness memory-store.ts).
    const state = readState(dirname(file), "local") as unknown as { entries?: Record<string, Record<string, Partial<StoreEntry>>> };
    return Object.entries(state.entries ?? {}).flatMap(([kind, entries]) => Object.entries(entries ?? {}).map(([id, entry]) => ({
      id, kind, title: String(entry.title ?? ""), content: String(entry.content ?? ""), ...(entry.path ? { path: String(entry.path) } : {}),
      ...(entry.created_at ? { created_at: String(entry.created_at) } : {}),
    })));
  } catch {
    return [];
  }
}

export const entryText = (entry: StoreEntry): string => `${entry.title}\n${entry.content}`;

/**
 * Whether an entry is session state or step status: a title or path that says so, or a body that lists the status of two or more plan
 * steps. search-product-misc's 11-20 entry "Session state: modern-web-guidance install cleanup, p14 fixes, p11 Prospect answer" is one.
 * A title reads as session state when it says "session state", or opens with a word such as Status or WIP used as a label (followed by a
 * colon, dash or bracket, or alone) or followed by a plan step. A lasting entry about the wip 👀 reaction ("WIP and done reactions are
 * prompt-level") is not one.
 */
export function scratchReason(entry: StoreEntry): string | null {
  if (/^session\b/i.test(entry.path ?? "")) return `path ${entry.path}`;
  const label = /^(status|progress|scratch|wip|todo|next steps?|handoff|hand-off)\b\s*(?:[:(\[\-\u2013]|$|.*\b[pt]\d{1,4}\b)/i;
  if (/\bsession state\b/i.test(entry.title) || label.test(entry.title.trim())) return "title reads as session state";
  const steps = entry.content.match(/\b[pt]\d{1,4}\b[^.\n]{0,60}\b(done|open|closed|in progress|blocked|left|pending|waiting|next)\b/gi) ?? [];
  return steps.length >= 2 ? `${steps.length} step-status lines` : null;
}

/**
 * A secret value in an entry: an API key or token shape, or a password, secret or key written out after a colon or equals sign. The digest
 * copies entries into prompts, so a store names where a secret lives and never holds its value (ideal.json rules.must_not). A value
 * ideal.json lists in public_values is committed in plaintext, such as auto-sns-agent's local-agent-key, and is no secret. Neither is
 * the name of an env variable, which says where the value lives: on 11-23 search-product-misc's "x-agent-secret = STAGING_AGENT_SECRET in
 * apps/search/.env.staging" and "X-API-Key = CRAWLER_API_KEY" read as two secrets written out. A Komodo variable reference is such a name
 * in double brackets: on 11-24 devops-guy's "/alerts?secret=[[PROD__OPS_GATEWAY_SECRET]]" read as a secret written out. A file path of
 * lowercase segments also says where the value lives: on 11-26 crawler-guy's "Staging crawler API key: apps/infra/.env's CRAWLER_API_KEY"
 * read as a secret written out.
 */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_+[A-Z0-9]+)+$/;
const FILE_PATH = /^(?:~\/|\.{1,2}\/|\/)?[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+\/?$/;
export function secretReason(entry: StoreEntry, publicValues: ReadonlySet<string> = new Set()): string | null {
  const text = entryText(entry);
  const token = text.match(/\b(sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abp]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]+)/);
  if (token) return `token ${token[0].slice(0, 6)}...`;
  const pair = text.match(/\b(password|passwd|secret|api[_ -]?key|token)\s*[:=]\s*["'`]?([^\s"'`]{8,})/i);
  const value = pair?.[2]!.replace(/[.,;:)\]]+$/, "").replace(/^\[\[/, "");
  return pair && !publicValues.has(value!) && !ENV_NAME.test(value!) && !FILE_PATH.test(value!) && !/^(<|\$|\{|process\.env|env\.|see\b|in\b)/i.test(pair[2]!) ? `${pair[1]} written out` : null;
}

/** The must-not items of ideal.json that a script can read: an object with `match` words; a prose item is for the duty job to read. */
export function mustNotHits(entries: readonly StoreEntry[], items: readonly unknown[], publicValues: ReadonlySet<string>): { entry: StoreEntry; rule: string }[] {
  const hits: { entry: StoreEntry; rule: string }[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null || !Array.isArray((item as { match?: unknown }).match)) continue;
    const words = (item as { match: unknown[] }).match.map(String);
    const rule = String((item as { title?: unknown; why?: unknown }).title ?? (item as { why?: unknown }).why ?? words.join(" + "));
    for (const entry of entries) if (holds(entryText(entry), words)) hits.push({ entry, rule });
  }
  for (const entry of entries) {
    const secret = secretReason(entry, publicValues);
    if (secret) hits.push({ entry, rule: `secret value: ${secret}` });
  }
  return hits;
}

/**
 * A store is on its ideal when its agent has a row, it holds every expected entry and it holds no must-not or scratch entry; a row that
 * expects nothing wants an empty store. ideal.json's rules.must_not names session scratch and step status, so a scratch entry is a miss here.
 */
export const onIdealStore = (want: { expected?: readonly unknown[] } | undefined, counts: { entries: number; missing: number; mustNot: number; scratch: number }): boolean =>
  !!want && !counts.mustNot && !counts.scratch && (want.expected?.length ? !counts.missing : !counts.entries);

/**
 * What is wrong with a row's own shape, one line each. An expected entry needs a title and match words, and its `example` must hold those
 * words, as each question's `answer` must hold its own: on 11-27 a new gpt-guy row matched on the metric key "corrections_unsaved" while
 * its example and the store said "unsaved owner corrections", and the row read as a miss its first morning.
 */
export function rowFaults(row: unknown): string[] {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return ["the row is not a JSON object"];
  const { expected, questions } = row as { expected?: unknown; questions?: unknown };
  const faults: string[] = [];
  const words = (match: unknown): string[] | null => Array.isArray(match) && match.length && match.every(word => typeof word === "string" && word.trim()) ? match as string[] : null;
  if (expected !== undefined && !Array.isArray(expected)) faults.push("`expected` is not a list");
  for (const [i, item] of (Array.isArray(expected) ? expected : []).entries()) {
    const exp = item as Partial<Expected> | null;
    const name = typeof exp?.title === "string" && exp.title.trim() ? `expected "${exp.title}"` : `expected entry ${i + 1}`;
    if (typeof exp?.title !== "string" || !exp.title.trim()) faults.push(`${name} has no title`);
    const match = words(exp?.match);
    if (!match) faults.push(`${name} has no match words`);
    else if (typeof exp?.example === "string" && !holds(`${exp.title ?? ""}\n${exp.example}`, match)) faults.push(`${name}: its example does not hold its own match words ${match.join(" + ")}`);
  }
  if (questions !== undefined && !Array.isArray(questions)) faults.push("`questions` is not a list");
  for (const [i, item] of (Array.isArray(questions) ? questions : []).entries()) {
    const question = item as Partial<Question> | null;
    const name = `question ${i + 1}`;
    if (typeof question?.q !== "string" || !question.q.trim()) faults.push(`${name} has no q`);
    const match = words(question?.match);
    if (!match) faults.push(`${name} has no match words`);
    else if (typeof question?.answer === "string" && !holds(question.answer, match)) faults.push(`${name}: its answer does not hold its own match words ${match.join(" + ")}`);
  }
  return faults;
}

/** An agent's row as its folder holds it: the row, nothing when the agent has no row file yet, or why the file does not read. */
export type RowRead = { row: IdealRow; changedAt: number } | { missing: true } | { error: string };
export function readRow(agentsDir: string, slug: string): RowRead {
  const file = rowPath(agentsDir, slug);
  if (!existsSync(file)) return { missing: true };
  let row: unknown;
  try { row = JSON.parse(readFileSync(file, "utf8")); } catch (error) { return { error: `${file} is not JSON: ${error instanceof Error ? error.message : String(error)}` }; }
  const faults = rowFaults(row);
  return faults.length ? { error: `${file}: ${faults.join("; ")}` } : { row: row as IdealRow, changedAt: statSync(file).mtimeMs };
}

/** A store read against its row: the expected entries no entry holds, the must-not and secret hits, the scratch entries, and the verdict. */
export interface StoreGrade { missing: Expected[]; forbidden: { entry: StoreEntry; rule: string }[]; scratch: { entry: StoreEntry; reason: string }[]; on: boolean }
export function gradeStore(entries: readonly StoreEntry[], row: IdealRow | undefined, publicValues: ReadonlySet<string> = new Set()): StoreGrade {
  const missing = (row?.expected ?? []).filter(exp => !entries.some(entry => (!exp.kind || exp.kind === entry.kind) && holds(entryText(entry), exp.match)));
  const forbidden = mustNotHits(entries, row?.must_not ?? [], publicValues);
  const scratch = entries.flatMap(entry => {
    const reason = scratchReason(entry);
    return reason ? [{ entry, reason }] : [];
  });
  return { missing, forbidden, scratch, on: onIdealStore(row, { entries: entries.length, missing: missing.length, mustNot: forbidden.length, scratch: scratch.length }) };
}

/**
 * What the agent does about each miss, one line each, in words for the agent itself. A missing expected entry has two ways out, and which
 * one is the agent's call, since only it knows whether it reworded the fact or the fact changed.
 */
export function settleLines(grade: StoreGrade, rowFile: string): string[] {
  return [
    ...grade.missing.map(exp => `No memory entry holds "${exp.title}": the check wants the words ${exp.match.join(" + ")} in one entry` +
      `${exp.example ? `, as in "${exp.example}"` : ""}. If the fact is still true, put it back into the one entry that covers it, with its reason and source, in words that hold those match words. ` +
      `If the fact changed, save the new fact to memory first, then change this expected entry in ${rowFile} (title, example and match words of the new fact) ` +
      "and add a line to the row's `changes` list with at, what and why, naming the source of the change."),
    ...grade.forbidden.map(hit => `The entry "${hit.entry.title}" holds what memory must not (${hit.rule}): keep where a secret lives, never its value, and move anything else that lasts into a proper entry, then delete or fix this one.`),
    ...grade.scratch.map(hit => `The entry "${hit.entry.title}" is session state (${hit.reason}): move any lasting fact into a proper entry, put step status on the board, and delete this one.`),
  ];
}

/** One agent's store checked against its own row, as the command and the Area review precheck read it. */
export type SelfCheck = { state: "no_row" } | { state: "row_error"; error: string } | { state: "checked"; grade: StoreGrade; lines: string[]; rowFile: string };
export function selfCheck(agentsDir: string, slug: string, publicValues: ReadonlySet<string> = new Set()): SelfCheck {
  const read = readRow(agentsDir, slug);
  if ("missing" in read) return { state: "no_row" };
  if ("error" in read) return { state: "row_error", error: read.error };
  const grade = gradeStore(storeEntries(join(agentsDir, slug, "harness", "harness_state.json")), read.row, publicValues);
  return { state: "checked", grade, lines: settleLines(grade, rowPath(agentsDir, slug)), rowFile: rowPath(agentsDir, slug) };
}

/** The values ideal.json lists as committed in plaintext; none when the file is missing or does not parse. */
export function publicValuesOf(idealFile: string): Set<string> {
  try {
    return new Set(((JSON.parse(readFileSync(idealFile, "utf8")) as Ideal).public_values ?? []).map(row => row.value));
  } catch {
    return new Set();
  }
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { agent: { type: "string" }, "agents-dir": { type: "string" }, ideal: { type: "string" } } });
  if (!values.agent) throw new Error("--agent <slug or agent id> names the agent whose memory this checks");
  const slug = values.agent.replace(/^ag_/, "");
  const agentsDir = values["agents-dir"] ? resolve(values["agents-dir"]) : DEFAULT_AGENTS_DIR();
  const check = selfCheck(agentsDir, slug, publicValuesOf(values.ideal ? resolve(values.ideal) : DEFAULT_IDEAL()));
  if (check.state === "no_row") {
    process.stdout.write(`${slug} has no memory row yet at ${rowPath(agentsDir, slug)}, so nothing is checked.\n`);
  } else if (check.state === "row_error") {
    process.stdout.write(`The memory row does not read, so the store counts as off its row: ${check.error}\n`);
    process.exitCode = 1;
  } else if (check.lines.length) {
    process.stdout.write(`${check.lines.length} to settle before you end:\n${check.lines.map((line, i) => `${i + 1}. ${line}`).join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${slug}'s memory holds every entry its row ${check.rowFile} expects and nothing it must not.\n`);
  }
}
