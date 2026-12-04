import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { wikiContentDir } from "../../src/chat-wiki.ts";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { counted, countLight, listCuratedPages, pageHeader } from "./wiki-skill-facts.ts";

/**
 * The Wiki tidiness duty's helper (`node --import tsx scripts/duties/wiki-tidiness.ts`), for the owner's #sw-factory-build p234 (msg mwwklmfk,
 * 2026-11-26), "messy as fuck" over a shot of the wiki sidebar with four dated "Root free space" pages, then "llm-wiki, agent file update &
 * stale 쳐내고", and his "slop slop slop slop blocks of text" on a curated page (#dev-api-portal p33).
 * It prints three lights (`tidinessLights`), each with the target 0 pages because he asked to clear stale pages out every day: the headline,
 * wiki pages to archive or rewrite, then its two parts. The duty's definition is wiki-tidiness.duty.json beside this file.
 * It reads the live pages under apps/ and domains/ on disk and counts two kinds of page a reader still sees there:
 *   retired_pages_shown: a page whose status is superseded, deprecated, archived or retired, or a one-off record (a title that carries a date,
 *     such as "Root free space 10-25", or kind incident or postmortem). `<wiki-children>` hides a retired page, but the sidebar tree
 *     (apps/wiki wiki-tree.ts `listed`) hides only a moved page's redirect stub, so every such page outside archive/ still shows there.
 *   pages_off_shape: a live page that reads as a wall of text by the prose lint (apps/wiki/src/lib/prose-lint.mjs, the rules of
 *     skills/wiki/references/writing.md): a paragraph over 3 sentences or 80 words, 100 words or more of prose before the first diagram or
 *     table, or any other lint error (`wallFindings`). The lint's own 2 sentences or 50 words flagged pages that read fine.
 *   A core page on agent factory's leftover list (LEFTOVERS_FILE, written by its d13 audit, c283) whose row is over LEFTOVER_GRACE_MS old
 *     counts as one-off too, under apps/, domains/ or projects/, because its writer's own Area review had a day to move it. Its flagged row
 *     names the writer. A list that is missing, does not parse or has an `at` over LEFTOVERS_MAX_AGE_MS old is a source error, so the
 *     lights read not measured: a 0 from no list is how undated studies and surveys passed before.
 * projects/ is otherwise left out, because a project page records a bounded initiative whose end state it keeps, and the lint's core rules cover only
 * apps/ and domains/. Other duties own the rest: the Wiki dream (wiki-dream.ts) counts links, dates, missing meta, unlisted pages and the
 * core-length warning past 800 words, so a long page counts here only for an error; d1 (wiki-skill-facts.ts) counts stale code facts; and
 * Agent factory's d7 (apps/chat agent-boards.ts `wikiClutter`) counts dated-path pages no curated page links, so a dated path alone is not read.
 * The headline pages_needing_fix is their sum, and a retired page is not judged for shape, so no page counts twice.
 * An input it cannot read counts in source_errors with a source_error row in `flagged`, and a lint that does not load writes 999999 for the
 * metrics it feeds. A light reads "not measured" in amber for a 999999, for a count over 0 pages (`n` names how many pages each metric
 * measured) and for a 0 from a run with a source error. Every count stays in `metrics` and `info`, and each flagged page in `flagged`.
 */

export const UNMEASURED = 999_999;
/** The statuses the wiki lint reads as retired (apps/wiki wiki-lint.ts RETIRED_STATUSES). */
const RETIRED = new Set(["superseded", "deprecated", "archived", "retired"]);
/** A title that names its day, such as "Root free space 10-25", "2026-10-25" or "Oct 25": a one-off record of that day. */
const DATED_TITLE = /\b(?:20\d\d-)?(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}\b/;
const ONE_OFF_KINDS = new Set(["incident", "postmortem"]);
/** Agent factory's d13 list of core wiki pages that are agent leftovers, `{ at, rows: [{ path, writer, kind, why, move_to, first_seen_leftover }] }`. */
export const LEFTOVERS_FILE = join(homedir(), ".pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json");
/** The writer's own Area review runs daily and moves its rows first, so d3 counts a row only after a day (agent factory's proposal, 12-05). */
export const LEFTOVER_GRACE_MS = 24 * 3_600_000;
/** d13 rewrites the list daily; 36 h leaves 12 h for a late run, as core-wiki.ts ROUND_MAX_AGE_H does. */
export const LEFTOVERS_MAX_AGE_MS = 36 * 3_600_000;
const LINT_URL = new URL("../../../../../apps/wiki/src/lib/prose-lint.mjs", import.meta.url).href;

export interface LintFinding { rule: string; severity: string; excerpt: string; line: number }
export type Lint = (html: string, opts: { path: string }) => { findings: LintFinding[] };
export type PageKind = "retired" | "one_off" | "off_shape";
export interface PageVerdict { page: string; kinds: PageKind[]; reasons: string[]; lintErrors: number; leftover?: Leftover }
export interface Leftover { path: string; writer: string; kind: string; why: string; moveTo: string | null; firstSeen: string }
export interface TidyDeps {
  content: string;
  listPages: () => Promise<string[]>;
  readText: (path: string) => Promise<string>;
  lint: () => Promise<Lint>;
  /** The leftover list's text; a missing file rejects. */
  readLeftovers: () => Promise<string>;
  now: number;
}

const clip = (text: string, max = 600): string => { const flat = text.replace(/\s+/g, " ").trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
export const inScope = (path: string): boolean => /^(?:apps|domains)\/.+\.html$/.test(path);
const leftoverScope = (path: string): boolean => /^(?:apps|domains|projects)\/.+\.html$/.test(path);

/** The rows of the leftover list over LEFTOVER_GRACE_MS old, by page path; it throws on a file that is not a fresh `{ at, rows: [...] }`. */
export function parseLeftovers(text: string, now: number): Map<string, Leftover> {
  const value = JSON.parse(text) as { at?: unknown; rows?: unknown } | null;
  const rows = value?.rows;
  if (!Array.isArray(rows)) throw new Error("no rows array");
  const at = typeof value?.at === "string" ? Date.parse(value.at) : NaN;
  if (!(now - at <= LEFTOVERS_MAX_AGE_MS)) throw new Error(`list written at ${String(value?.at)}, over ${LEFTOVERS_MAX_AGE_MS / 3_600_000} h ago`);
  const out = new Map<string, Leftover>();
  for (const row of rows as Record<string, unknown>[]) {
    if (typeof row?.path !== "string" || typeof row.first_seen_leftover !== "string") continue;
    if (row.verdict !== undefined && row.verdict !== "leftover") continue;
    const seen = Date.parse(row.first_seen_leftover);
    if (!(now - seen > LEFTOVER_GRACE_MS)) continue;
    const moveTo = row.move_to as { where?: unknown; path?: unknown } | null | undefined;
    out.set(row.path, {
      path: row.path, writer: typeof row.writer === "string" && row.writer ? row.writer : "unknown",
      kind: typeof row.kind === "string" ? row.kind : "", why: typeof row.why === "string" ? row.why : "",
      moveTo: typeof moveTo?.path === "string" && moveTo.path ? `${typeof moveTo.where === "string" ? `${moveTo.where} ` : ""}${moveTo.path}` : null, firstSeen: row.first_seen_leftover,
    });
  }
  return out;
}

const leftoverReason = (row: Leftover): string =>
  `writer ${row.writer}: on agent factory's leftover list since ${row.firstSeen}${row.kind ? `, ${row.kind}` : ""}${row.why ? `, ${row.why}` : ""}${row.moveTo ? ` Its target is ${row.moveTo}.` : ""}`;

/**
 * A doc-paragraph finding counts only past these lines, because the lint's own 2 sentences or 50 words flagged pages that read fine.
 * measured: on 11-26 routing.html, llm-wiki/prior-art.html, kick.html and clickhouse-layout.html read fine with 3-sentence paragraphs of 55 to 59 words.
 */
export const WALL_SENTENCES = 3;
/** measured: the fine 11-26 samples peaked at 59 words, and the walls (debug-a-stuck-thread, egress, campaigns/funnel) ran 4-sentence paragraphs. */
export const WALL_WORDS = 80;
/** measured: on 11-26 lead prose of 36 to 66 words before the first visual read fine; the walls had 150+ (schema-change-rules 449, workers 289). */
export const LEAD_WALL_WORDS = 100;

const paragraphSize = (finding: LintFinding): { sentences: number; words: number } => {
  const match = /^(\d+) sentences, (\d+) words/.exec(finding.excerpt);
  return { sentences: Number(match?.[1] ?? 0), words: Number(match?.[2] ?? 0) };
};
const leadWords = (finding: LintFinding): number => Number(/\((\d+) words\)/.exec(finding.excerpt)?.[1] ?? 0);

/**
 * The lint errors that make a page a wall of text: a doc-paragraph past WALL_SENTENCES or WALL_WORDS, a lead-visual with LEAD_WALL_WORDS or
 * more before the first visual, and every other error, such as line-ref-in-prose, which the owner's c248 backs.
 */
export function wallFindings(findings: readonly LintFinding[]): LintFinding[] {
  return findings.filter(finding => {
    if (finding.severity !== "error") return false;
    if (finding.rule === "doc-paragraph") { const size = paragraphSize(finding); return size.sentences > WALL_SENTENCES || size.words > WALL_WORDS; }
    if (finding.rule === "lead-visual") return leadWords(finding) >= LEAD_WALL_WORDS;
    return true;
  });
}

/** The shape reasons of a page's wall findings, one per rule; doc-paragraph names each paragraph's line, sentences and words. */
export function shapeReasons(findings: readonly LintFinding[]): string[] {
  const byRule = new Map<string, LintFinding[]>();
  for (const finding of wallFindings(findings)) byRule.set(finding.rule, [...byRule.get(finding.rule) ?? [], finding]);
  return [...byRule].map(([rule, list]) => {
    if (rule === "doc-paragraph") {
      const each = list.map(finding => { const size = paragraphSize(finding); return `L${finding.line} ${size.sentences} sentences ${size.words} words`; });
      return `${list.length} paragraph${list.length > 1 ? "s" : ""} over ${WALL_SENTENCES} sentences or ${WALL_WORDS} words: ${each.join(", ")} (doc-paragraph)`;
    }
    if (rule === "lead-visual") return `${list[0]!.excerpt} (lead-visual)`;
    return `${list.length} ${rule} error${list.length > 1 ? "s" : ""}: ${list[0]!.excerpt}`;
  });
}

/** What a page needs, or null when it is tidy or is no page a reader sees (a moved page's redirect stub). */
export function judgePage(path: string, html: string, lint: Lint, leftover?: Leftover): PageVerdict | null {
  const header = pageHeader(html);
  if (typeof header.moved_to === "string") return null;
  const status = String(header.status ?? "").toLowerCase();
  const title = typeof header.title === "string" ? header.title : "";
  const kinds: PageKind[] = []; const reasons: string[] = [];
  if (!inScope(path)) return leftover ? { page: path, kinds: ["one_off"], reasons: [leftoverReason(leftover)], lintErrors: 0, leftover } : null;
  if (RETIRED.has(status)) {
    kinds.push("retired");
    reasons.push(`status ${status}${typeof header.superseded_by === "string" ? ` (superseded_by ${header.superseded_by})` : ""}, still in the sidebar outside archive/`);
  }
  if (DATED_TITLE.test(title) || ONE_OFF_KINDS.has(String(header.kind))) {
    kinds.push("one_off");
    reasons.push(DATED_TITLE.test(title) ? `title "${title}" names a day, a one-off record` : `kind ${String(header.kind)}, a one-off record`);
  }
  if (leftover) {
    if (!kinds.includes("one_off")) kinds.push("one_off");
    reasons.push(leftoverReason(leftover));
  }
  let lintErrors = 0;
  if (!kinds.length) {
    const walls = wallFindings(lint(html, { path }).findings);
    lintErrors = walls.length;
    if (walls.length) { kinds.push("off_shape"); reasons.push(...shapeReasons(walls)); }
  }
  return kinds.length ? { page: path, kinds, reasons, lintErrors, ...leftover ? { leftover } : {} } : null;
}

/** Reads every live apps/ and domains/ page and builds the precheck output; `verdicts` keeps each flagged page with its kinds and reasons. */
export async function measureTidiness(deps: TidyDeps): Promise<PrecheckOutput & { lights: Light[]; info: Record<string, number>; n: Record<string, number>; verdicts: PageVerdict[] }> {
  const errors: FlaggedSlice[] = [];
  const fail = (source: string, error: unknown): undefined => {
    errors.push({ kind: "source_error", item: source, excerpt: clip(`${source}: ${error instanceof Error ? error.message : String(error)}`, 240) });
    return undefined;
  };
  const lint = await deps.lint().catch(error => fail("prose-lint.mjs", error));
  const leftoverText = await deps.readLeftovers().catch(error => fail("wiki-leftovers.json", error));
  const leftovers = (() => {
    if (leftoverText === undefined) return new Map<string, Leftover>();
    try { return parseLeftovers(leftoverText, deps.now); } catch (error) { fail("wiki-leftovers.json", error); return new Map<string, Leftover>(); }
  })();
  const paths = (await deps.listPages().catch(error => fail("wiki pages", error)))?.filter(path => inScope(path) || (leftoverScope(path) && leftovers.has(path)));
  const verdicts: PageVerdict[] = [];
  let read = 0, stubs = 0, lintErrors = 0, linted = 0;
  for (const path of lint && paths ? paths : []) {
    const html = await deps.readText(join(deps.content, path)).catch(error => fail(`read ${path}`, error));
    if (html === undefined) continue;
    read += 1;
    if (typeof pageHeader(html).moved_to === "string") { stubs += 1; continue; }
    const verdict = (() => { try { return judgePage(path, html, lint!, leftovers.get(path)); } catch (error) { return fail(`lint ${path}`, error) ?? null; } })();
    if (!verdict || verdict.kinds.includes("off_shape")) linted += 1;
    if (!verdict) continue;
    lintErrors += verdict.lintErrors;
    verdicts.push(verdict);
  }
  const measured = lint !== undefined && paths !== undefined;
  const retired = verdicts.filter(verdict => !verdict.kinds.includes("off_shape"));
  const offShape = verdicts.filter(verdict => verdict.kinds.includes("off_shape"));
  const metrics: Record<string, number> = {
    pages_needing_fix: measured ? verdicts.length : UNMEASURED,
    retired_pages_shown: measured ? retired.length : UNMEASURED,
    pages_off_shape: measured ? offShape.length : UNMEASURED,
    source_errors: errors.length,
  };
  const info: Record<string, number> = {
    pages_read: read, redirect_stubs: stubs, wall_errors: lintErrors,
    retired_status: verdicts.filter(verdict => verdict.kinds.includes("retired")).length,
    one_off: verdicts.filter(verdict => verdict.kinds.includes("one_off")).length,
    leftovers_left_a_day: verdicts.filter(verdict => verdict.leftover).length,
  };
  /** What each metric measured, so a met run on no input never reads green: lights.mjs shows a key with n 0 amber, not measured. */
  const live = read - stubs;
  const n: Record<string, number> = {
    pages_needing_fix: live, retired_pages_shown: live, pages_off_shape: linted, source_errors: 3 + (paths?.length ?? 0),
  };
  const ordered = [...retired.sort((a, b) => a.page.localeCompare(b.page)), ...offShape.sort((a, b) => b.lintErrors - a.lintErrors || a.page.localeCompare(b.page))];
  const flagged: FlaggedSlice[] = [...errors, ...ordered.map((verdict): FlaggedSlice => ({
    kind: verdict.kinds.includes("off_shape") ? "off_shape" : verdict.leftover ? "leftover_page" : "retired_page", item: verdict.page, handOff: true,
    sig: `${verdict.kinds.join("+")}:${verdict.reasons.join("|")}`, excerpt: clip(`${verdict.kinds.join(", ")}: ${verdict.reasons.join("; ")}`),
  }))];
  return { lights: tidinessLights(metrics, n), metrics, flagged, info, n, verdicts: ordered };
}

/** The duty's lights, the headline first: the pages to archive or rewrite, then the retired pages still shown and the walls of text. */
export function tidinessLights(metrics: Readonly<Record<string, number>>, n: Readonly<Record<string, number>>): Light[] {
  const read = (key: string): number | undefined => counted(metrics[key], metrics.source_errors === 0);
  return [
    countLight("wiki pages to archive or rewrite", read("pages_needing_fix"), "page", n.pages_needing_fix),
    countLight("retired or one-off pages still in the sidebar", read("retired_pages_shown"), "page", n.retired_pages_shown),
    countLight("pages that read as a wall of text", read("pages_off_shape"), "page", n.pages_off_shape),
  ];
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("wiki-tidiness: OUTPUT_FILE is not set\n"); process.exit(2); }
  const content = wikiContentDir();
  const { verdicts: _verdicts, ...result } = await measureTidiness({
    content, listPages: () => listCuratedPages(content), readText: path => readFile(path, "utf8"),
    lint: async () => ((await import(LINT_URL)) as { lintHtml: Lint }).lintHtml,
    readLeftovers: () => readFile(LEFTOVERS_FILE, "utf8"), now: Date.now(),
  });
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
