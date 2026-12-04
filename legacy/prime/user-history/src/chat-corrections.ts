import { join } from "node:path";
import { missing, readJsonFile, transactJsonFile, type JsonFile } from "./locked-json.ts";
import { refineCovers } from "./correction-refine.ts";
import { normal } from "./shared/brief-check.ts";
import { OWNER_BURST_GAP_MS } from "./shared/chat-feed.ts";

export const CORRECTION_TOOL = "correction_add";
export const CORRECTIONS_FILE = "corrections.json";
/** The chats clean-room.ts opened (an IdIndex), and the scratch ledger their correction_add writes to, so words the script sent never reach the real one. */
export const CLEAN_ROOM_CHATS_FILE = "clean-room-chats.json";
export const CLEAN_ROOM_CORRECTIONS_FILE = "corrections.clean-room.json";
export const ENFORCEMENTS = ["brief", "code", "test"] as const;
export const CORRECTION_STATUSES = ["active", "reopened", "retired"] as const;
export type Enforcement = typeof ENFORCEMENTS[number];
export type CorrectionStatus = typeof CORRECTION_STATUSES[number];

export interface ChatRef { id: string; name: string }
export interface CorrectionRepeat { at: string; chat: ChatRef; words: string }
export interface Correction {
  id: string;
  at: string;
  chat: ChatRef;
  /** The owner's message, verbatim. */
  words: string;
  /** The rule in one plain line, as every chat reads it. */
  rule: string;
  enforcedBy: Enforcement;
  /** The brief bullet, file, commit or test that enforces the rule. */
  ref: string;
  /** Each ref a later fix replaced, oldest first, so a fix it named still counts as landed (`fixRefs`). */
  pastRefs?: PastRef[];
  status: CorrectionStatus;
  /** Key words a later correction on the same thing shares. */
  theme: string[];
  repeats: CorrectionRepeat[];
  /** Each record a merge folded into this one, oldest first, with the status and enforcement it had then (`ledgerPrompt`). */
  mergedFrom?: MergedRecord[];
  /** The thread that owns this work: a step on its topics in any other chat is handed off to it (`handoffSteps`, the check-in's scope line). */
  handoff?: Handoff;
}
export type MergedRecord = Pick<Correction, "id" | "status" | "enforcedBy" | "ref">;
/** A ref a fix call replaced and when (`until`). On 10-22 at 09:41Z a fix set c18's ref to a prompt-note text and dropped 06aa1dfb, so d10 read its repeats as having no landed fix. */
export interface PastRef { ref: string; until: string }
/** Every ref an entry has had, current first, one per line: what d10 reads for the fixes that landed (repeat-split.ts `fixMarks`). */
export const fixRefs = (entry: Correction): string => [entry.ref, ...(entry.pastRefs ?? []).map(past => past.ref)].join("\n");
/** A thread (its name or id, as `waitTarget` resolves it) and the key words of the work that belongs to it. */
/** Where a handed-off job runs. */
export const ENVIRONMENTS = ["local", "staging", "prod"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
/**
 * The scope of a handoff. `with`: when set, a step flags only if its text also names one of these words, such as the services the rule names
 * (10-10, c36: 'CI health check' is not a local uptime check). `env`: when set, a step flags only if it, or the nearest item above it that
 * names an environment, names one of these (10-19, c36 covers the local environment, and Crawler VP's p146 prod health check is its own).
 */
export interface Handoff { to: string; topics: string[]; with?: string[]; env?: Environment[] }
export interface Ledger { corrections: Correction[] }

/** A new correction from the owner. */
/**
 * `notRepeatOf`: ids the calling chat says this is no repeat of. A call that names one is a new rule, never a theme match on another record:
 * on 11-23 Crawler VP's four calls with the owner's media words each named one id, and the match moved the repeat between c229 and c230,
 * the two records of theme "crawler egress", and left c229 reopened.
 */
export interface CorrectionInput { words: string; rule: string; theme: string[]; enforcedBy: Enforcement; ref: string; handoff?: Handoff; notRepeatOf?: string[] }
/** A fix that landed, a retired rule or a reworded rule: the entry's rule, theme, enforcement, ref, status or handoff change; an absent field stays as it is. */
export interface CorrectionFix { id: string; rule?: string; theme?: string[]; enforcedBy?: Enforcement; ref?: string; status?: CorrectionStatus; handoff?: Handoff }
/** A merge folds entry `id` into `into` as a repeat: the chat's call when a rule it filed as new was the same rule after all. */
/** `words`, when the call gives them, are the owner words the chat means entry `id` to hold; a merge of an entry with other words is refused. */
export type CorrectionCall = { kind: "add"; input: CorrectionInput } | { kind: "fix"; fix: CorrectionFix } | { kind: "merge"; id: string; into: string; words?: string };
export type CorrectionOutcome =
  | { kind: "added"; entry: Correction; closest?: Correction }
  | { kind: "repeat"; entry: Correction; repeat: CorrectionRepeat }
  | { kind: "known"; entry: Correction }
  | { kind: "fixed"; entry: Correction };

const STOP = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "in", "into", "is", "it", "its", "of", "on", "or", "the", "to", "with",
  "this", "that", "what", "when", "who", "how", "do", "does", "not", "no", "only", "must", "should", "never", "always", "every", "each", "chat", "owner"]);
const stem = (word: string): string => word.length > 4 && word.endsWith("ies") ? word.slice(0, -3) + "y"
  : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

/** The theme's key words: lowercase, stop words dropped, a plural folded to its singular, each once. */
export function themeTokens(theme: string | readonly string[]): string[] {
  const text = typeof theme === "string" ? theme : theme.join(" ");
  return [...new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => !STOP.has(word)).map(stem))];
}

/**
 * Words that name the surfaces every kind of rule touches, so sharing one says nothing about meaning. On 10-15 ops guy filed a rule about
 * where each decision goes on the board with theme "board", and the ledger reopened c61 (plain board titles). "post" marks every rule a
 * comm thread reads (`COMM_THEMES`), so two rules that share it need not be one rule.
 */
const GENERIC = new Set(["board", "plan", "title", "note", "step", "goal", "todo", "thread", "job", "rule", "agent", "ci", "repo", "code", "post"]);
const FILLER = new Set(["like", "use", "one", "you", "his", "him", "he", "they", "them", "their", "then", "than", "so", "but", "if", "all", "any", "also"]);
const keyWords = (words: readonly string[]): string[] => words.filter(word => !GENERIC.has(word));
const shared = (a: readonly string[], b: readonly string[]): number => { const other = new Set(b); return a.filter(word => other.has(word)).length; };

/**
 * Whether two themes name the same thing: past the generic words, they share at least two key words and at least half of the shorter theme.
 * A one-word theme matches nothing. Returns the shared count, 0 for no match.
 */
export function themeOverlap(a: readonly string[], b: readonly string[]): number {
  const [left, right] = [keyWords(a), keyWords(b)];
  const count = shared(left, right);
  return count >= 2 && count * 2 >= Math.min(left.length, right.length) ? count : 0;
}

/** The key words of a rule line: theme tokens past the generic and filler words and one-letter scraps. */
const ruleWords = (rule: string): string[] => keyWords(themeTokens(rule)).filter(word => word.length > 1 && !FILLER.has(word));
/** The key words a new rule line shares with an entry's rule and theme; a repeat shares at least two. */
export const ruleOverlap = (rule: string, entry: Correction): number => shared(ruleWords(rule), [...ruleWords(entry.rule), ...keyWords(entry.theme)]);

/**
 * The entry a new rule repeats, any status: its theme matches (`themeOverlap`) and its rule line shares two key words with that entry's rule
 * and theme (`ruleOverlap`). Of those, the one sharing the most theme words, the newest on a tie.
 */
export function matchCorrection(ledger: Ledger, theme: readonly string[], rule: string): Correction | undefined {
  let best: Correction | undefined;
  let bestShared = 0;
  for (const entry of ledger.corrections) {
    const count = themeOverlap(theme, entry.theme);
    if (count > 0 && ruleOverlap(rule, entry) >= 2 && count >= bestShared) { best = entry; bestShared = count; }
  }
  return best;
}

/** The nearest entry a new rule did not repeat, for the chat to judge: the most shared theme words, generic ones too, then rule words. */
export function closestCorrection(ledger: Ledger, theme: readonly string[], rule: string, skip: ReadonlySet<string> = new Set()): Correction | undefined {
  let best: Correction | undefined;
  let bestScore: [number, number] = [0, 0];
  for (const entry of ledger.corrections) {
    if (skip.has(entry.id)) continue;
    const score: [number, number] = [shared(theme, entry.theme), ruleOverlap(rule, entry)];
    if (score[0] + score[1] > 0 && (score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] >= bestScore[1]))) { best = entry; bestScore = score; }
  }
  return best;
}

/** A text as `ownerSaid` compares it: straight quotes, no case, and sentence punctuation dropped, with one space per run of whitespace. */
const quoteForm = (text: string): string => normal(text).toLowerCase().replace(/[.,!?;:]+(?=\s|$)/g, "").replace(/\s+/g, " ").trim();
/**
 * Whether `words` is part of one owner message of the chat (`owner`, from `ownerTexts`), compared in `quoteForm`. A note in square brackets
 * is the chat's, such as "[screenshot of the duties panel: ...]" for an image the owner sent with c32's repeat: the words around it must each
 * be in that one message. An ellipsis is a cut the chat made, the same way: ops guy's c110 line of 10-18 quotes "a duty that checks these.
 * ... things like p240" from one longer owner message. Sentence punctuation does not count, since a chat that joins two of his lines adds a
 * period: c118's repeat in frontend bro on 10-19 reads "대충하는거 같잖아. use subagent" where he wrote "대충하는거 같잖아" and "use subagen" on
 * their own lines.
 */
export function ownerSaid(words: string, owner: readonly string[]): boolean {
  const pieces = words.split(/\[[^\]]*\]|\.\.\.|…/).map(piece => quoteForm(piece).replace(/^["'\s]+|["'\s]+$/g, "")).filter(Boolean);
  return pieces.length > 0 && owner.some(text => { const form = quoteForm(text); return pieces.every(piece => form.includes(piece)); });
}

const sameWords = (a: string, b: string): boolean => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
/** One past the highest id a record holds or took in by a merge: on 12-01 a merge removed c274, and the next add got c274 again. */
const nextId = (ledger: Ledger): string => `c${1 + Math.max(0, ...ledger.corrections.flatMap(ruleIds).map(correctionNumber))}`;

/**
 * Applies one call to the ledger in place. The same verbatim words again (a retried call, a second backfill) change nothing. A theme that
 * matches an entry records a repeat on it and reopens it; otherwise a new active entry.
 */
export function applyCorrection(ledger: Ledger, call: CorrectionCall, chat: ChatRef, at: string): CorrectionOutcome {
  if (call.kind === "merge") return mergeCorrection(ledger, call.id, call.into, call.words);
  if (call.kind === "fix") {
    const entry = resolveCorrection(ledger, call.fix.id);
    if (!entry) throw new Error(`No correction ${call.fix.id}`);
    if (call.fix.rule) entry.rule = call.fix.rule;
    if (call.fix.theme) entry.theme = call.fix.theme;
    if (call.fix.enforcedBy) entry.enforcedBy = call.fix.enforcedBy;
    if (call.fix.ref && call.fix.ref !== entry.ref) {
      if (entry.ref.trim()) entry.pastRefs = [...(entry.pastRefs ?? []), { ref: entry.ref, until: at }];
      entry.ref = call.fix.ref;
    }
    if (call.fix.status) entry.status = call.fix.status;
    if (call.fix.handoff) entry.handoff = call.fix.handoff;
    return { kind: "fixed", entry };
  }
  const { input } = call;
  const skip = new Set(input.notRepeatOf ?? []);
  // One owner message can repeat two corrections ("unslop ... where is the link?"): the same words count once per entry their theme matches.
  const recorded = (entry: Correction) => !skip.has(entry.id) && (sameWords(entry.words, input.words) || entry.repeats.some(repeat => sameWords(repeat.words, input.words)));
  // A retry that says "not a repeat of cN" takes back the repeat the first call put on cN, and cN with no repeat left is active again.
  for (const entry of ledger.corrections.filter(item => skip.has(item.id))) {
    const kept = entry.repeats.filter(repeat => !sameWords(repeat.words, input.words));
    if (kept.length === entry.repeats.length) continue;
    entry.repeats = kept;
    if (!kept.length && entry.status === "reopened") entry.status = "active";
  }
  const earlier = skip.size ? undefined : matchCorrection(ledger, input.theme, input.rule);
  const known = earlier ? (recorded(earlier) ? earlier : undefined) : ledger.corrections.find(recorded);
  if (known) return { kind: "known", entry: known };
  if (earlier) {
    const repeat = { at, chat, words: input.words };
    earlier.repeats.push(repeat);
    earlier.status = "reopened";
    if (input.handoff && !earlier.handoff) earlier.handoff = input.handoff;
    return { kind: "repeat", entry: earlier, repeat };
  }
  const entry: Correction = { id: nextId(ledger), at, chat, words: input.words, rule: input.rule, enforcedBy: input.enforcedBy, ref: input.ref,
    status: "active", theme: input.theme, repeats: [], ...(input.handoff ? { handoff: input.handoff } : {}) };
  const closest = closestCorrection(ledger, input.theme, input.rule, skip);
  ledger.corrections.push(entry);
  return { kind: "added", entry, ...(closest ? { closest } : {}) };
}

/**
 * Folds entry `id` into `into`: its words and repeats become repeats of `into`, which reopens, and `id` leaves the ledger. A call whose
 * `words` are not entry `id`'s is refused: on 10-19 at 14:48Z the AI harness chat guessed its new rule would be c133 and sent id c133,
 * mergeInto c110 and its owner's words in one call, but c133 was frontend bro's 13:13Z rule that a duty guards a whole system, which the
 * merge folded into c110 as a repeat the owner never gave, while his own words were lost.
 */
function mergeCorrection(ledger: Ledger, id: string, into: string, words?: string): CorrectionOutcome {
  const from = ledger.corrections.find(entry => entry.id === id);
  const target = resolveCorrection(ledger, into);
  if (!from) throw new Error(`No correction ${id}`);
  if (words !== undefined && !sameWords(from.words, words) && !from.repeats.some(repeat => sameWords(repeat.words, words))) {
    throw new Error(`${id} holds other words ("${from.words.replace(/\s+/g, " ").slice(0, 160)}"), so it was not merged. To record the owner's ` +
      `words as a repeat of ${into}, call ${CORRECTION_TOOL} with words, rule, theme and ref and no id; merge only an entry id a result gave you.`);
  }
  if (!target || target === from) throw new Error(`No other correction ${into} to merge ${id} into`);
  const repeat = { at: from.at, chat: from.chat, words: from.words };
  target.repeats.push(repeat, ...from.repeats);
  target.mergedFrom = [...(target.mergedFrom ?? []), { id: from.id, status: from.status, enforcedBy: from.enforcedBy, ref: from.ref }, ...(from.mergedFrom ?? [])];
  target.status = "reopened";
  ledger.corrections.splice(ledger.corrections.indexOf(from), 1);
  return { kind: "repeat", entry: target, repeat };
}

const text = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  return value.trim();
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], field: string): T => {
  if (typeof value !== "string" || !allowed.includes(value as T)) throw new Error(`${field} is one of ${allowed.join(", ")}`);
  return value as T;
};

/** A handoff argument or field: `to` a thread name or id, `topics` a list or a comma-separated string of key words or phrases. Throws on a bad one. */
export function parseHandoff(value: unknown): Handoff {
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const list = Array.isArray(record.topics) ? record.topics : typeof record.topics === "string" ? record.topics.split(",") : [];
  const topics = [...new Set(list.filter((topic): topic is string => typeof topic === "string").map(topic => topic.replace(/\s+/g, " ").trim()).filter(Boolean))];
  if (!topics.length) throw new Error("handoff.topics needs key words");
  const withList = Array.isArray(record.with) ? record.with : typeof record.with === "string" ? record.with.split(",") : [];
  const withWords = [...new Set(withList.filter((word): word is string => typeof word === "string").map(word => word.replace(/\s+/g, " ").trim()).filter(Boolean))];
  const envList = Array.isArray(record.env) ? record.env : typeof record.env === "string" ? record.env.split(",") : [];
  const env = [...new Set(envList.map(name => oneOf(typeof name === "string" ? name.trim() : name, ENVIRONMENTS, "handoff.env")))];
  return { to: text(record.to, "handoff.to"), topics, ...(withWords.length ? { with: withWords } : {}), ...(env.length ? { env } : {}) };
}

const correctionId = (value: unknown, field: string): string => {
  const id = text(value, field);
  if (!/^c\d+$/.test(id)) throw new Error(`${field} is a correction id like c3, not ${id}`);
  return id;
};
/**
 * The tool's arguments: `id` with `mergeInto` folds that entry into another as a repeat; `id` alone marks a fix (rule, theme, enforcedBy, ref,
 * status, handoff); else a new correction (words, rule, theme, ref, an optional enforcedBy that defaults to brief (c81), an optional handoff, and an
 * optional `notRepeatOf`, ids or a comma-separated string of them). A fix that names enforcedBy or ref and no status sets the entry active: the
 * fix landed.
 */
export function parseCorrectionCall(value: unknown): CorrectionCall {
  const input = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const handoff = input.handoff === undefined ? {} : { handoff: parseHandoff(input.handoff) };
  const themeOf = (): string[] => {
    const theme = themeTokens(Array.isArray(input.theme) ? input.theme.filter((word): word is string => typeof word === "string") : text(input.theme, "theme"));
    if (!theme.length) throw new Error("theme needs key words");
    return theme;
  };
  if (input.id !== undefined) {
    const id = correctionId(input.id, "id");
    if (input.mergeInto !== undefined) return { kind: "merge", id, into: correctionId(input.mergeInto, "mergeInto"), ...(input.words === undefined ? {} : { words: text(input.words, "words") }) };
    const landed = input.enforcedBy !== undefined || input.ref !== undefined;
    const status = input.status !== undefined ? oneOf(input.status, CORRECTION_STATUSES, "status") : landed ? "active" : undefined;
    if (!status && !landed && input.handoff === undefined && input.rule === undefined && input.theme === undefined) throw new Error("a fix gives rule, theme, enforcedBy, ref, status or handoff");
    return { kind: "fix", fix: { id, ...(status ? { status } : {}), ...(input.rule === undefined ? {} : { rule: text(input.rule, "rule").replace(/\s+/g, " ") }),
      ...(input.theme === undefined ? {} : { theme: themeOf() }), ...(input.enforcedBy === undefined ? {} : { enforcedBy: oneOf(input.enforcedBy, ENFORCEMENTS, "enforcedBy") }),
      ...(input.ref === undefined ? {} : { ref: text(input.ref, "ref") }), ...handoff } };
  }
  const theme = themeOf();
  const notRepeatOf = (Array.isArray(input.notRepeatOf) ? input.notRepeatOf : typeof input.notRepeatOf === "string" ? input.notRepeatOf.split(",").filter(id => id.trim()) : [])
    .map(id => correctionId(id, "notRepeatOf"));
  return { kind: "add", input: { words: text(input.words, "words"), rule: text(input.rule, "rule").replace(/\s+/g, " "), theme,
    enforcedBy: input.enforcedBy === undefined ? "brief" : oneOf(input.enforcedBy, ENFORCEMENTS, "enforcedBy"), ref: text(input.ref, "ref"), ...handoff,
    ...(notRepeatOf.length ? { notRepeatOf } : {}) } };
}

/**
 * What the tool tells the chat. A repeat asks for the smallest fix that makes agents follow the rule: a brief, skill or prompt line first, and
 * a code gate only when measured repeats show the text did not hold (c81, owner 10-15: "things like `enforced` here doesn't mean code-level
 * blocks").
 */
export const AUTO_REFINE = "When this turn ends the service refines the global harness on it with /refine, so do not call refine.run for it.";
/** The tool's answer; `refines` false for a ledger the service does not refine on, which leaves `AUTO_REFINE` out (pi-host prime-chat.ts `ownCorrection`). */
export function correctionResult(outcome: CorrectionOutcome, refines = true): string {
  const { entry } = outcome;
  const refine = refines ? `${AUTO_REFINE} ` : "";
  switch (outcome.kind) {
    case "added": return (`Recorded ${entry.id}: ${entry.rule} (enforced by ${entry.enforcedBy}: ${entry.ref}). Every chat reads it from its next model call. ` +
      (forComm(entry) ? "Every comm thread, the thread that posts in a room, reads it too. "
        : `A comm thread, the thread that posts in a room, does not: if the rule is about what agents write to the owner or when, call ${CORRECTION_TOOL} with id "${entry.id}" and its theme with the word post added. `) + refine +
      (outcome.closest ? `The closest earlier rule is ${outcome.closest.id} "${outcome.closest.rule}". If the owner repeated that rule, call ${CORRECTION_TOOL} ` +
        `with id "${entry.id}" and mergeInto "${outcome.closest.id}".` : "")).trimEnd();
    case "known": return `Already recorded as ${entry.id}: ${entry.rule}. Nothing changed.`;
    case "fixed": return `Updated ${entry.id}: enforced by ${entry.enforcedBy} (${entry.ref}), ${entry.status}` +
      `${entry.handoff ? `; steps on ${entry.handoff.topics.join(", ")}${entry.handoff.env ? ` in ${entry.handoff.env.join(" or ")}` : ""} go to ${entry.handoff.to}` : ""}` +
      `${forComm(entry) ? "; comm threads read it" : ""}.`;
    case "repeat": return `Repeat of ${entry.id} "${entry.rule}", first given ${entry.at.slice(0, 10)} in ${entry.chat.name || entry.chat.id}; ` +
      `the owner has now repeated it ${entry.repeats.length} time${entry.repeats.length === 1 ? "" : "s"}, so ${entry.id} is reopened. ${refine}` +
      `The earlier fix (${entry.enforcedBy}: ${entry.ref}) did not hold. Make the smallest change that gets agents to follow the rule: first a ` +
      `brief, skill or prompt line where agents read it before they act, and a code gate only when measured repeats show the text did not hold, ` +
      `with those repeats named in the fix (c81). When the fix lands call ${CORRECTION_TOOL} with id "${entry.id}", its enforcedBy and the ref. ` +
      `If the owner gave a different rule, call ${CORRECTION_TOOL} again with notRepeatOf "${entry.id}", which takes this repeat back and records a new rule.`;
  }
}

const ref = (value: unknown): ChatRef => {
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  return { id: typeof record.id === "string" ? record.id : "", name: typeof record.name === "string" ? record.name : "" };
};
/** The stored past refs, each kept only with a string ref and time. */
const pastRefsField = (value: unknown): { pastRefs?: PastRef[] } => {
  const list = Array.isArray(value) ? value.flatMap(item => typeof item === "object" && item !== null && typeof (item as PastRef).ref === "string" &&
    typeof (item as PastRef).until === "string" ? [{ ref: (item as PastRef).ref, until: (item as PastRef).until }] : []) : [];
  return list.length ? { pastRefs: list } : {};
};
/** The stored merged records, each kept only with an id, a status, an enforcement and a ref. */
const mergedFromField = (value: unknown): { mergedFrom?: MergedRecord[] } => {
  const list = Array.isArray(value) ? value.flatMap(item => {
    const record = typeof item === "object" && item !== null ? item as Record<string, unknown> : {};
    return typeof record.id === "string" && CORRECTION_STATUSES.includes(record.status as CorrectionStatus) && ENFORCEMENTS.includes(record.enforcedBy as Enforcement) &&
      typeof record.ref === "string" ? [{ id: record.id, status: record.status as CorrectionStatus, enforcedBy: record.enforcedBy as Enforcement, ref: record.ref }] : [];
  }) : [];
  return list.length ? { mergedFrom: list } : {};
};
/** A stored handoff, dropped (not the entry) when it is bad. */
const handoffField = (value: unknown): { handoff?: Handoff } => {
  if (value === undefined) return {};
  try { return { handoff: parseHandoff(value) }; } catch { return {}; }
};
/** Reads the file; an entry with a bad field is dropped rather than failing every chat's context. */
export function parseLedger(value: unknown): Ledger {
  const list = typeof value === "object" && value !== null && Array.isArray((value as { corrections?: unknown }).corrections)
    ? (value as { corrections: unknown[] }).corrections : [];
  const corrections: Correction[] = [];
  for (const item of list) {
    if (typeof item !== "object" || item === null) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== "string" || typeof entry.at !== "string" || typeof entry.words !== "string" || typeof entry.rule !== "string" ||
      !ENFORCEMENTS.includes(entry.enforcedBy as Enforcement) || !CORRECTION_STATUSES.includes(entry.status as CorrectionStatus)) continue;
    corrections.push({ id: entry.id, at: entry.at, chat: ref(entry.chat), words: entry.words, rule: entry.rule, enforcedBy: entry.enforcedBy as Enforcement,
      ref: typeof entry.ref === "string" ? entry.ref : "", ...pastRefsField(entry.pastRefs), status: entry.status as CorrectionStatus,
      theme: Array.isArray(entry.theme) ? entry.theme.filter((word): word is string => typeof word === "string") : [],
      repeats: Array.isArray(entry.repeats) ? entry.repeats.flatMap(repeat => typeof repeat === "object" && repeat !== null &&
        typeof (repeat as CorrectionRepeat).at === "string" && typeof (repeat as CorrectionRepeat).words === "string"
        ? [{ at: (repeat as CorrectionRepeat).at, chat: ref((repeat as CorrectionRepeat).chat), words: (repeat as CorrectionRepeat).words }] : []) : [],
      ...handoffField(entry.handoff), ...mergedFromField(entry.mergedFrom) });
  }
  return { corrections };
}

/** The ledger file under the chat service's data dir, written under the cross-process lock in locked-json. */
export class CorrectionLedger {
  private readonly file: JsonFile<Ledger>;
  constructor(dataDir: string, name: string = CORRECTIONS_FILE) { this.file = { path: join(dataDir, name), label: "Corrections ledger", parse: parseLedger, initial: () => ({ corrections: [] }) }; }
  get path(): string { return this.file.path; }
  /** The ledger; empty before the first correction. Writes replace the file by rename, so a read without the lock sees a whole ledger. */
  async read(): Promise<Ledger> {
    try { return await readJsonFile(this.file); }
    catch (error) { if (missing(error)) return { corrections: [] }; throw error; }
  }
  async apply(call: CorrectionCall, chat: ChatRef, at: string = new Date().toISOString()): Promise<CorrectionOutcome> {
    return (await transactJsonFile(this.file, ledger => applyCorrection(ledger, call, chat, at))).result;
  }
}

const lastAt = (entry: Correction): string => entry.repeats.at(-1)?.at ?? entry.at;
/** The rules in force: reopened first, then newest first. */
const liveRules = (ledger: Ledger): Correction[] => ledger.corrections.filter(entry => entry.status !== "retired")
  .sort((a, b) => Number(b.status === "reopened") - Number(a.status === "reopened") || lastAt(b).localeCompare(lastAt(a)));
/**
 * The first sentence of a rule. A stop inside a quote ends no sentence: c125's line was cut to `such as "Enter saves.` with its quote open.
 */
function firstSentence(rule: string): string {
  for (const end of rule.matchAll(/(?<=[.!?])\s+(?=[A-Z`"])/g)) {
    const head = rule.slice(0, end.index);
    if ((head.match(/"/g) ?? []).length % 2 === 0) return head.trim();
  }
  return rule.trim();
}
/** A rule's line: its id and the first sentence of its rule. board.corrections("c12") reads the whole entry. */
const shortLine = (entry: Correction): string => `- ${entry.id} ${firstSentence(entry.rule)}`;
/**
 * The record a correction id names: its own, or the kept record a merge folded it into (`mergedFrom`). On 11-30 (p467) a planned merge of 58
 * records would have left 65 cites in the global rules file, chat-brief.ts, agent-profile.ts and 9 briefs pointing at no record.
 */
export const resolveCorrection = (ledger: Ledger, id: string): Correction | undefined =>
  ledger.corrections.find(entry => entry.id === id) ?? ledger.corrections.find(entry => (entry.mergedFrom ?? []).some(record => record.id === id));
/** The ids a record answers to: its own and each one a merge folded into it. */
const ruleIds = (entry: Pick<Correction, "id" | "mergedFrom">): string[] => [entry.id, ...(entry.mergedFrom ?? []).map(record => record.id)];
/** Whether a list of ids (`JOB_RULES`) names the record, by its own id or one folded into it. */
export const namesRule = (ids: ReadonlySet<string>, entry: Pick<Correction, "id" | "mergedFrom">): boolean => ruleIds(entry).some(id => ids.has(id));
/** The correction ids a brief names, like "(c47)": the rules it holds in full. */
export const briefCorrections = (lines: readonly string[]): ReadonlySet<string> => new Set(lines.join("\n").match(/\bc\d+\b/g) ?? []);
/** Code or a test holds the rule: it names one and no fix is pending. */
const landed = (entry: Pick<Correction, "enforcedBy" | "ref">): boolean => entry.enforcedBy !== "brief" && !/^pending\b/i.test(entry.ref);
export const READ_RULE = "Read one in full with board.corrections(\"c12\") in Python, or all with board.corrections().";

/**
 * A chat's rules, reopened first then newest: each one that neither its brief names nor landed code or a test holds, one short line each
 * (`shortLine`), with no count cut (owner 10-18: every arbitrary limit is a soft cap). A reopened rule always shows, and so does a rule
 * that took in a record this block would show: in p467's planned merge, c72 takes in c71 and c100, so without this a work thread would
 * lose 11 lines across 8 kept records that the brief names or code holds. The brief names a kept record also by an id a merge folded into
 * it (`namesRule`): a work thread's role text cites c234, which c207 took in. A retired folded record brings in nothing: on 12-04 (d10)
 * c31 showed in vent's work block only through c221, retired on 11-13, though its guidance line already cites c31. Null with none.
 */
export function ledgerPrompt(ledger: Ledger, brief: ReadonlySet<string>): string | null {
  const shows = (record: Pick<Correction, "id" | "status" | "enforcedBy" | "ref">, named: boolean): boolean => record.status === "reopened" || !(named || landed(record));
  const shown = liveRules(ledger).filter(entry => shows(entry, namesRule(brief, entry)) || (entry.mergedFrom ?? []).some(record => record.status !== "retired" && shows(record, brief.has(record.id))));
  if (!shown.length) return null;
  return [`[corrections] The owner's corrections in force, live from the ledger. ${READ_RULE}`, ...shown.map(shortLine)].join("\n");
}

/** A correction id's number, 262 for "c262", and the highest one a ledger holds: the mark a session's correction checkpoint keeps. */
export const correctionNumber = (id: string): number => Number(id.slice(1)) || 0;
export const ledgerTop = (ledger: Ledger): number => Math.max(0, ...ledger.corrections.map(entry => correctionNumber(entry.id)));
export const NEW_RULES_HEADER = "[corrections update] The owner recorded or reopened these corrections after this session's corrections block went in, and they bind like the rest of it.";
/**
 * The notice a running session gets: each rule filed after correction number `after`, and each rule reopened after `since` that no line in
 * `shown` named, oldest first, one short line each. A new rule shows when it is in force, no landed code or test holds it and, for a chat, its
 * brief does not name it. A job gets every such rule, since its block says every other correction holds in it too. Null with none.
 */
export function newRulesPrompt(ledger: Ledger, held: { after: number; since: string; shown: ReadonlySet<string> }, brief: ReadonlySet<string>): string | null {
  const rules = ledger.corrections.filter(entry => entry.status === "reopened" ? Date.parse(lastAt(entry)) > Date.parse(held.since) && !held.shown.has(entry.id)
    : entry.status !== "retired" && correctionNumber(entry.id) > held.after && !(namesRule(brief, entry) || landed(entry)))
    .sort((a, b) => correctionNumber(a.id) - correctionNumber(b.id));
  return rules.length ? [`${NEW_RULES_HEADER} ${READ_RULE}`, ...rules.map(shortLine)].join("\n") : null;
}

/**
 * The rules about work a comm thread hands to its work thread, so only a job reads them: no crawl without the paid proxy (c230), nothing on
 * the owner's Mac (c103), signing in yourself (c4, which holds c270), a wiki article by its own subagent (c20) and the model a spawn names
 * (c31). On 11-30 (p467) a job read the first two in no list. c4 joined on 12-01: of 28 jobs that reached a vendor sign-in from 11-17 to
 * 12-01, 9 asked the owner to sign in and 5 stopped at the prompt. c193 left the same day, because a job's fixed line (chat-brief.ts
 * `jobWorkLines`) states it with its id and sieun-rules `repo-copy.ts` refuses the copy. ~/work/p467-prompt-slop/job-rules-swap/REPORT.md
 * has the counts. c20 and c31 joined on 12-02 (d10), because a comm thread writes no wiki page and starts no job or subagent, and vent's and
 * devops guy's comm blocks still held both lines.
 */
export const WORK_RULES: ReadonlySet<string> = new Set(["c230", "c103", "c4", "c20", "c31"]);
/**
 * c37 and c79 in a job's block. "a post" read as any post, and a comm thread's every turn is a post to the owner (d10, 12-03), so it names
 * a post outside our rooms, as global rule 8 does.
 */
export const OUTSIDE_ACTION_RULE = "Before an outside action, such as an email, a ticket or support reply, a customer message or a post outside our rooms, " +
  "get the owner's ok on a For you todo (c37). Never ask a vendor's support for help, and never ask the owner to approve that (c79).";
/**
 * The rules a job reads as short lines: acting directly, never being the blocker, dropping cautious settings, the model and no model
 * fallback, writing, Convex, staging, finding the real cause (c257) and one checked path for a fact (c261). Outside sends (c37) and vendor
 * support (c79) left on 12-01 (p467), because `OUTSIDE_ACTION_RULE` states both with their ids in the first line of the block. c62 joined
 * on 11-09: on 11-08 the owner repeated it in ops guy after its job held the staging Convex move behind a prod promote, while JOB_RULES left
 * c62 out. c31 is the model rule again since the owner retired c221 on 2026-11-13. On 11-30 (p467) c49 left, since c214, c74 and c269
 * replaced it, and c257 and c261 joined, which a job read only in global rules 11 and 12. c47 left on 12-04 (d10): a job's block printed it
 * beside c72, and global rule 7 says both, so a job read the same rule three times. It also left the comm block, which keeps c72.
 */
export const JOB_RULES: ReadonlySet<string> = new Set(["c18", "c20", "c30", "c31", "c35", "c50", "c62", "c72", "c257", "c261", ...WORK_RULES]);
export function jobLedgerPrompt(ledger: Ledger | null, brief: string = ""): string {
  const lines = [chatWebRuleLine(brief), tokenCostRuleLine(brief), heavyComputeRuleLine(brief)].filter((line): line is string => line !== null);
  return [`[corrections] The owner's corrections that bind jobs, live from the ledger; every other correction holds in this job too. ${OUTSIDE_ACTION_RULE} ${READ_RULE}`,
    ...(ledger ? liveRules(ledger).filter(entry => namesRule(JOB_RULES, entry)).map(shortLine) : []), ...lines].join("\n");
}

/**
 * The theme words of a rule on what an agent writes to the owner or when: a rule in force that carries one is in every comm thread's block.
 * `correction_add` takes `post` for such a rule, and the ledger's older reply rules carry `reply`. Until 11-30 the block took a list of ids
 * kept here, so a new rule about posts reached no comm thread until someone edited that list: c268 (dm_fable-auditor p19, a post names no
 * check as if he knew it) was in 0 of 212 comm threads a day after he gave it, and c232, c233 and c234 never were.
 */
export const COMM_THEMES: ReadonlySet<string> = new Set(["post", "reply"]);
/**
 * Rules with a `COMM_THEMES` word that a comm thread does not act on: c210 says how the wip 👀 was built (the prompt asks for it, the server
 * sets none), and comm role step 8 already tells the thread to put 👀 on and take it off. d10 found it in vent's comm block on 12-02.
 * c50 and c257 repeat global rules 8 and 12, which a comm thread reads with both ids, and c261 is global rule 11, which a comm thread goes
 * without since 940b71e6a (d10, 12-02: in 6,772 comm messages c50 was named 0 times and c257 3 times). c207 left on 12-03 (d10): role steps
 * 3, 4 and 9 and the comm brief hold each of its clauses, the one-minute first reply, 👀 until the result, no relay and no plan opener, with
 * the words of c224 and c234, which it took in. c117, c232 and c280 left on 12-04 (d10): tell_owner's text, the comm brief and comm role
 * steps 11 and 13 hold each of them with its id or its clauses, so a comm thread read c117 five times. c35 left too: in the 14 days to
 * 12-04, 94 comm threads ran `call.mjs` or `convex-run` 0 times in 6,675 tool calls, since a comm thread runs no script
 * (~/work/d10-261204/room-comm-seo.md). A job and a work thread still read all four.
 */
export const COMM_SKIPS: ReadonlySet<string> = new Set(["c210", "c207", "c50", "c257", "c261", "c117", "c232", "c280", "c35"]);
/**
 * Whether a comm thread's block holds the rule's line: one of a job's rules other than `WORK_RULES`, or a rule with a `COMM_THEMES` word,
 * and in both cases none of `COMM_SKIPS` by its own id or a merged one.
 */
export const forComm = (entry: Pick<Correction, "id" | "theme" | "mergedFrom">): boolean => !namesRule(COMM_SKIPS, entry) &&
  (ruleIds(entry).some(id => JOB_RULES.has(id) && !WORK_RULES.has(id)) || entry.theme.some(word => COMM_THEMES.has(word)));
/**
 * The rules a sw factory comm thread reads as short lines: a job's rules plus the ones about how a reply to the owner reads and when it goes
 * out (`forComm`), since a comm thread writes in rooms and hands all other work to its work thread (pi-host `prime-prompt.ts` `commRoot`).
 * On 11-21 the chat's full block was 28k characters, about 10.5k tokens, and a pass over its 135 lines found 26 to 37 about rooms or
 * owner-facing posts.
 */
export function commLedgerPrompt(ledger: Ledger | null): string {
  // No OUTSIDE_ACTION_RULE: global rule 8, which a comm thread keeps (pi-host global-rules.ts), holds c37 and c79 with his words.
  return [`[corrections] The owner's corrections that bind your posts and hand-overs, live from the ledger; every other correction holds too. ${READ_RULE}`,
    ...(ledger ? liveRules(ledger).filter(forComm).map(shortLine) : [])].join("\n");
}

/** A brief that asks for what model calls cost: a cost, price or spend word near a model, token or LLM word. */
const COST_WORD = /\b(?:costs?|pric(?:e|es|ed|ing)|spend(?:s|ing)?|spent|budget|bill(?:s|ed|ing)?|usd|expenses?|dollars?|how much|run us)\b|\$\s?\d|비용|얼마|요금/iu;
const MODEL_WORD = /\b(?:tokens?|llms?|model calls?|gpt[- ]?\w*|claude|opus|sonnet|haiku|gemini|deepseek|jev|luna|openrouter|per 1M)\b|\/1M\b|토큰/iu;
/**
 * A brief that asks where model tokens go or how to cut them: "tokens" or a "token use" phrase, which a brief about an auth token does not say,
 * and a word for use, share, waste or a cut. On 10-22 the owner's "also is Check-in taking up alot of tokens?" and "토큰 비효율을 분석해서 ...
 * 50% 이상 줄일 수 있을 ... 감축안을 제안해" went to a job with no cost word in its ask.
 */
const MODEL_TOKENS = /\btokens\b|\btoken[- ](?:use|usage|counts?|costs?|spend\w*|waste|budget|share|efficiency|inefficiency|reduction|cuts?)\b|토큰/iu;
/** Tokens that are no model's: design tokens of a UI and credentials. */
const OTHER_TOKENS = /\b(?:design|css|colou?r|style|theme|spacing|auth|access|api|oauth|refresh|bearer|session|csrf|github|npm|bot|invite)\s+tokens?\b/giu;
const USE_WORD = /\b(?:use[sd]?|usage|spend\w*|shares?|wast\w*|cut\w*|reduc\w*|halve|trim\w*|shorten\w*|sav(?:e|es|ing|ings)|inefficien\w*|burn\w*|taking up|eat\w*|replay\w*)\b|비효율|줄|감축|절감|낭비/iu;
/** The brief itself says the shared instructions are priced as cache reads; a price list with a cache-read column does not. */
const NAMES_CACHE_READ = /(?:system prompt|instructions?|shared (?:prefix|part|prompt))(?:[^.\n]|\.\d){0,80}cache[- ]?read|cache[- ]?read(?:[^.\n]|\.\d){0,80}(?:system prompt|instructions?|shared (?:prefix|part|prompt))/i;
export const TOKEN_COST_RULE_LINE = "- c157 This job counts tokens or prices model calls, so keep fresh input, cache reads, cache writes and output as " +
  "separate columns, each with its own price. Price the shared system prompt and instructions, the part every call repeats, at each model's " +
  "cache-read rate, and fresh input only for each item's own text and images; put the shared part first and byte-identical in every call so the " +
  "cache hits, and confirm it with a measured cache-hit count. Never call a large cached volume waste, and never argue for shorter warm history " +
  "or prompts from a raw-token share; judge a cut by net cache-aware cost, counting new cache writes, summaries and lost cache reuse, and by " +
  "measured useful work.";
/**
 * The c157 line for a job's [corrections] block: TOKEN_COST_RULE_LINE when its brief asks what model calls cost, unless it itself says the shared
 * instructions are priced as cache reads, or asks where model tokens go or how to cut them, else null. The owner gave c157 on 10-22 ("check
 * what a Cached read is.") after a chat told him "99.7% of recorded tokens are input" to argue for shorter history; the job behind that ask had
 * no cost word in its brief. On 10-27 at 19:14:01Z he asked Crawler VP for the cost of classifying creators with DeepSeek Flash, Jev or GPT
 * luna. Its 19:14:31Z brief asked for "per-model prices ..., batch or cache discounts" with no word on the instructions, its own sketch priced
 * every input token as fresh, and at 19:14:49Z he wrote "note that system prompt (instruction) should be registered as Cache read".
 */
export function tokenCostRuleLine(brief: string): string | null {
  const tokenUse = MODEL_TOKENS.test(brief.replace(OTHER_TOKENS, "")) && USE_WORD.test(brief);
  const cost = COST_WORD.test(brief) && MODEL_WORD.test(brief) && !NAMES_CACHE_READ.test(brief);
  return tokenUse || cost ? TOKEN_COST_RULE_LINE : null;
}

/**
 * A brief that asks its job to train a model, run one on a box or run a benchmark, or that names the owner's MacBook as where compute runs.
 * "train" counts as a verb only, because "the crawler ops train" is a release. A GPU counts as the device a run uses ("on a GPU", "no GPU"),
 * because "--disable-gpu" and "a rented GPU" ask for no compute. "benchmark" counts as an ask to run one, because a published benchmark
 * number and the contact finder's "bench" are no compute either. Bare M1 and M2 stay out, because the M1 Air and M2 Air are boxes of ours.
 * Over the 7,244 job briefs of 11-17 to 12-01 the pattern before this one hit 230, of which 10 were such a job and 184 named only a release
 * train. This one hits 18, and 17 are such a job. ~/work/p467-prompt-slop/heavy-compute-pattern/REPORT.md has the hand read.
 */
const TRAINS_A_MODEL = String.raw`\bfine-?tun\w*|(?<!\b(?:ops|cut|cutover|release|promote|merge|crawler|the|same|this|that|old|new|next|a|his|its|my|your|our) |'s |[-_/.])\b(?:re)?train\b(?![-_.'/])` +
  String.raw`|\b(?:model|classifier) training\b|\b(?:run|runs|running) training\b|\btraining (?:run|runs|job|script|loop)\b` +
  String.raw`|\bdistillation\b|\bdistil(?:bert|roberta)\w*|\bdistil\w*(?= (?:\w+ ){0,3}(?:model|classifier|student|teacher)s?\b)|\bLoRA\b`;
const RUNS_A_MODEL = String.raw`\b(?:batch|local|model|run|runs|running) inference\b` +
  String.raw`|\b(?:run|runs|running|serve|serves)\b[^.\n]{0,40}?\b(?:embedding|open(?:-weight)?|generative|instruct|small) (?:\w+ )?models?\b` +
  String.raw`|\bllama[.-]?(?:cpp|server)\b|\bollama\b|\bvLLM\b|\bGGUF\b|\bMLX\b|\bonnxruntime\b|\b(?:sentence-)?transformers\b|\bfastembed\b|\bquantiz\w*` +
  String.raw`|\bscikit-learn\b|\bsklearn\b|\bxgboost\b|\blightgbm\b`;
const GPU_STACK = String.raw`\bMPS\b|\bCUDA\b|\bnvidia-smi\b|\b(?:py)?torch\b|(?:\b(?:on|with|use|using|has|have|no|its|his|the)|'s) (?:an? |the |no )?GPUs?\b(?!\/| process)`;
const RUNS_A_BENCHMARK = String.raw`\bbenchmark(?:ing|ed)\b|\bbenchmark (?:it|them|this|that|both|each|every|all|the|a|an|our|your)\b|\bbenchmarks? (?:run|runs)\b` +
  String.raw`|(?<!\b(?:not|never) )\b(?:run|runs|running|rerun|ran|start|write|build)\s+(?:(?:a|an|the|that|this|its|your|our|each|every|one|two|\d+|no|new|local)\s+)?(?:\w+\s+)?benchmarks?\b`;
const HIS_MACBOOK = String.raw`(?:MacBook|M-series|Apple silicon|M[1-4] (?:Max|Pro|Mac\w*|chip)|mbp)`;
const ON_HIS_MACBOOK = String.raw`\b(?:benchmark\w*|bench|models?|inference|compute|classifier|embeddings?|evals?|run (?:it|them|this|that))\b[^.!?\n]{0,60}?` +
  String.raw`\b(?:on|in|at|use|using|with|even) (?:his|the owner'?s|my|your|sieun'?s|an?|the)(?: \w+){0,2}? ${HIS_MACBOOK}\b` +
  String.raw`|\b${HIS_MACBOOK}\b[^.!?\n]{0,40}?\b(?:benchmark\w*|inference|compute)\b`;
const HEAVY_COMPUTE = new RegExp([TRAINS_A_MODEL, RUNS_A_MODEL, GPU_STACK, RUNS_A_BENCHMARK, ON_HIS_MACBOOK].join("|"), "iu");
export const HEAVY_COMPUTE_RULE_LINE = "- d1 This job trains, benchmarks or runs a model, so run that compute on us-metal02 (80 cores, 247 GB), never on " +
  "the owner's Mac over ssh or in a Mac kernel, also when this brief, its parent or the owner names his MacBook, MPS or its GPU. Give a MacBook " +
  "number from a published benchmark of its chip, marked as an estimate (c202). The owner made a usable Mac a duty on 10-09, and on 11-03 MPS " +
  "model runs a job started there over ssh held up to 30.8 GB of its 32 GB and made 43 minutes unusable.";
/**
 * The d1 line for a job's [corrections] block: HEAVY_COMPUTE_RULE_LINE when its brief trains, benchmarks or runs a model, else null. On 11-03
 * at 12:21Z Crawler VP's brief told its small model classify job to "train headless on the owner's MacBook Pro with PyTorch MPS through the Mac
 * host" when no box had an NVIDIA GPU, and the job's contract sent its subagents' runs there. From 12:38Z to 15:14Z their run_mps_bench.sh and
 * train.py held 10.4 to 30.8 GB of the Mac, swap-outs reached 35,511 a second and kernel_task 171% of a core, and d1 read all 43 of its day's
 * unusable minutes then.
 */
export function heavyComputeRuleLine(brief: string): string | null {
  return HEAVY_COMPUTE.test(brief) ? HEAVY_COMPUTE_RULE_LINE : null;
}

/**
 * A job gets no c48 line for UI work on an auto-sns-agent app. From 10-20 to 11-30 a brief that named 5180, 5174, virev-demo, apps/search or
 * $lib/ui with a word for screen work got UI_RULE_LINE, which told the job to read the frontend-implementation skill, use the 5180 page shapes
 * (c78) and take a shot beside the reference app, and for a few hours on 11-30 a second line (APP_UI_RULE_LINE, sieun-pi 051bb105d) covered
 * the API portal and landing pages. Both are gone, and the skill list is the one trigger: `config/settings.shared.json` lists the app repo's
 * virev-design and frontend-implementation skills in every session (623a2027b, 05053c9fb), and virev-design holds the design rules and the
 * page shapes since auto-sns-agent 8c21d9953e, so the line named a skill for rules that had moved. Blind jobs with only the list read the
 * skill and opened the style page before their plan 3 of 3 times, against 4 of 5 and 3 of 5 for jobs that held a line
 * (~/work/p453-frontend-skills-auto/runs/), and in a replay of 592 job briefs of 15 other agents the 5180 line went to 22, of which 15 were
 * no UI work (~/work/p443-ui-line/replay.mjs). The owner asked for the skills to load through their descriptions or one instruction file
 * (#1128-api-portal-v2-dev p75) and for few strong mechanisms (c258).
 */

/**
 * A brief about sieun-pi's chat web client (apps/chat/web, served on :5184 and :5185 in dev), which keeps its own shared parts in web/src/lib/ui.
 * A port counts bare or with a `/#` page route, and not as the start of a path such as `/api/` or `/wiki/`: every duty, check-in and job brief
 * names its board at http://127.0.0.1:5184/api/threads/..., and from 12-01 to 12-02 that sent this line to 37 of 66 root jobs (d10).
 */
const CHAT_WEB_SURFACE = /apps\/chat\/web|\bapps\/chat\b[^.\n]{0,40}\bweb\b|\bnew chat app\b|\bchat web client\b|:518[45](?!\d|\/(?!#))/i;
const CHAT_WEB_WORK = /\b(?:pages?|screens?|views?|layouts?|top ?bar|sidebars?|buttons?|menus?|pickers?|dialogs?|popovers?|tabs?|panels?|filters?|inputs?|toasts?|settings|components?|redesign\w*|restyl\w*|styling|polish\w*)\b/i;
const NAMES_CHAT_WEB_PARTS = /(?:web\/src\/|\$)lib\/ui\b|lib\/ui\/README/i;
export const CHAT_WEB_RULE_LINE = "- c78 This job reads as UI work on sieun-pi's chat web client (apps/chat/web), so take every button, menu, picker, " +
  "input, text area, tab, dialog, popover, toast and panel from apps/chat/web/src/lib/ui, whose README lists each part (the #/ui page shows them " +
  "all), and draw no look-alike of your own. When a part or a variant is missing, add it to lib/ui once with its README row and use it from " +
  "there. Name lib/ui in the brief of every builder you start. apps/chat test/server/web-shared-ui.test.ts fails on a page that draws its own " +
  "select, input, text area, menu, tabs or dialog.";
/**
 * The c78 line for a chat web client job's [corrections] block: CHAT_WEB_RULE_LINE when its brief is UI work on apps/chat/web and does not
 * name its lib/ui, else null. The c48 line that jobs got until 11-30 named only auto-sns-agent's apps, and from 10-27 the AI harness chat's jobs built the chat web
 * client's shell, Agents, Search, Board, Usage, Hosts and Settings pages with only lib/ui/README.md and the chat's own "(c78)" to hold the rule.
 */
export function chatWebRuleLine(brief: string): string | null {
  if (!CHAT_WEB_SURFACE.test(brief) || !CHAT_WEB_WORK.test(brief)) return null;
  return NAMES_CHAT_WEB_PARTS.test(brief) ? null : CHAT_WEB_RULE_LINE;
}

/** An owner message or a `/refine` command in a chat's session file, with its time in ms. */
export interface Timed { text: string; at: number }
/** What a chat's session file holds for the repeat count: the owner's words (`ownerTexts`) and each `/refine` the service ran in it. */
export interface ChatHistory { owner: readonly Timed[]; refines: readonly Timed[] }

/**
 * Every repeat in [since, until] the owner gave after the first correction was in force, oldest first, with its entry and the time of his
 * message (`said`): the repeat_corrections_7d count, which repeat-split.ts splits by when the entry's fix landed. A rule is in force from
 * the first `/refine` that names the entry's first words (`refineCovers`), which the
 * service runs in the entry's chat when the turn that recorded it ends, or from the entry's own time when no refine is on record (before c86,
 * 10-15). Three kinds of recorded repeat do not count.
 * 1. Words the owner never wrote in the repeat's chat (`ownerSaid`). Before correction_add checked the words (0da3d4a, 10-12 21:59Z), ops guy
 *    recorded its own notes as repeats: "(brief check, twice on 10-12) ..." on c59 and "(owner rule recalled by the release owner ...)" on c4.
 * 2. Words the owner wrote before the rule was in force, judged by his message's own time and not by when a chat filed it. On 10-18 the owner
 *    wrote "지금 자꾸 Mac에서 껐다켰다 하는 새끼 누구고 왜 그렇게 하는거야" (c103) at 05:16Z, then "Aside쓰면 깜빡이지를 않아 커서를 안가져가거든" at 05:21Z in the
 *    same turn, before the 05:22Z refine. ops guy filed his 09:10Z "stop being paranoid in plan" at 10:53Z as a repeat of c110, which he first
 *    gave at 10:43Z.
 * 3. A chase in the entry's own chat (`chase`): words he wrote there less than a day after the entry and before its first fix landed
 *    (`firstFix`, undefined while none has). He asked that a correction never come back "the next day" (10-09), so a same-day line in the chat
 *    that is still doing the work chases it. On 10-19 frontend bro recorded his 08:57Z ask to rebuild the campaign screens on 5180 as c124, and
 *    at 09:17Z he wrote "wheres the campaign app i requested?"; the fix b90f0cc4 landed on 10-20. A line in another chat, or a day or more
 *    later, still counts: c48's 10-19 17:16Z line in frontend bro came 7 days after he first gave it there, and c18's 13:51Z line came in
 *    frontend bro while c18 was first given in the AI harness chat.
 * 4. A second repeat of the entry in the same chat and the same burst of his messages (`OWNER_BURST_GAP_MS` after the one before it), since he
 *    gave the correction again once. On 10-27 frontend bro filed c78 at 17:09Z ("why is 5180 one broken? i said i want it to be like
 *    Inbox/Outreach template's sidebar?") and at 17:12Z ("make sure things that should be shared are only written once and shared at the code
 *    level"), and d10 read 15 repeats where he had said one again on 14 occasions. His 19:44Z line there, 2.5 h later, still counts.
 */
export interface CountedRepeat { entry: Correction; repeat: CorrectionRepeat; /** When the owner wrote it, in ms: his message's own time. */ said: number }
export async function repeatsBetween(ledger: Ledger, since: number, until: number, history: (chat: string) => Promise<ChatHistory>,
  firstFix: (entry: Correction) => Promise<number | undefined>): Promise<CountedRepeat[]> {
  const inWindow = ledger.corrections.flatMap(entry => entry.repeats.map(repeat => ({ entry, repeat })))
    .filter(({ repeat }) => { const at = Date.parse(repeat.at); return at >= since && at <= until; });
  const chats = new Map<string, ChatHistory>();
  for (const chat of new Set(inWindow.flatMap(({ entry, repeat }) => [repeat.chat.id, entry.chat.id]).filter(Boolean))) chats.set(chat, await history(chat));
  const inForce = (entry: Correction): number => {
    const refined = (chats.get(entry.chat.id)?.refines ?? []).filter(command => refineCovers(command.text, entry.id, entry.words)).map(command => command.at);
    return refined.length ? Math.min(...refined) : Date.parse(entry.at);
  };
  const fixed = new Map<Correction, number | undefined>();
  for (const entry of new Set(inWindow.filter(({ entry, repeat }) => repeat.chat.id === entry.chat.id).map(({ entry }) => entry))) fixed.set(entry, await firstFix(entry));
  const chase = (entry: Correction, repeat: CorrectionRepeat, said: number): boolean => repeat.chat.id === entry.chat.id &&
    said - Date.parse(entry.at) < CHASE_MS && said <= (fixed.get(entry) ?? Infinity);
  const counted = inWindow.flatMap(({ entry, repeat }) => {
    const said = (chats.get(repeat.chat.id)?.owner ?? []).filter(message => ownerSaid(repeat.words, [message.text]));
    const filed = said.filter(message => message.at <= Date.parse(repeat.at));
    const message = (filed.length ? filed : said).at(-1);
    return message !== undefined && message.at > inForce(entry) && !chase(entry, repeat, message.at) ? [{ entry, repeat, said: message.at }] : [];
  }).sort((a, b) => a.said - b.said);
  const previous = new Map<string, number>();
  return counted.filter(({ entry, repeat, said }) => {
    const key = `${entry.id} ${repeat.chat.id}`;
    const before = previous.get(key);
    previous.set(key, said);
    return before === undefined || said - before >= OWNER_BURST_GAP_MS;
  }).sort((a, b) => a.repeat.at.localeCompare(b.repeat.at));
}
/** How long after a correction a line in its own chat reads as a chase while no fix has landed: a day, the owner's "the next day" (10-09). */
export const CHASE_MS = 86_400_000;

/** A handoff in force: the correction that set it (not retired), the thread that owns the work, and its topics. */
export interface HandoffRule extends Handoff { correction: string }
/** The ids of the corrections in force (not retired), for steps a correction parks. */
export const activeCorrections = (ledger: Ledger): string[] => ledger.corrections.filter(entry => entry.status !== "retired").map(entry => entry.id);
export const handoffRules = (ledger: Ledger): HandoffRule[] =>
  ledger.corrections.flatMap(entry => entry.status !== "retired" && entry.handoff ? [{ correction: entry.id, ...entry.handoff }] : []);
