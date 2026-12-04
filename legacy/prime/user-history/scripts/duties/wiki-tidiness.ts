import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { wikiContentDir } from "../../src/chat-wiki.ts";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { counted, countLight, listCuratedPages, pageHeader } from "./wiki-skill-facts.ts";
import { LEFTOVERS_FILE, parseLeftovers, type Leftover } from "./wiki-leftovers.ts";

/**
 * The Wiki tidiness duty's helper (`node --import tsx scripts/duties/wiki-tidiness.ts`), for the owner's #sw-factory-build p234 (msg mwwklmfk,
 * 2026-11-26), "messy as fuck" over a shot of the wiki sidebar with four dated "Root free space" pages, then "llm-wiki, agent file update &
 * stale 쳐내고", and his "slop slop slop slop blocks of text" on a curated page (#dev-api-portal p33).
 * It prints three lights (`tidinessLights`), each with the target 0 pages because he asked to clear stale pages out every day: the headline,
 * wiki pages to archive or rewrite, then its two parts. The duty's definition is wiki-tidiness.duty.json beside this file.
 * It reads the live pages under apps/, domains/, projects/ and experiments/ on disk (TIDY_SPACES) and counts two kinds of page there:
 *   retired_pages_shown: a page whose status is superseded, deprecated, archived or retired, under any of the four folders. `<wiki-children>`
 *     hides a retired page, but the sidebar tree (apps/wiki wiki-tree.ts `listed`) hides only a moved page's redirect stub, so every such page
 *     outside archive/ still shows there. Agent factory's first core wiki audit (12-05) found 4 superseded projects/ pages no duty counted.
 *   pages_off_shape: an apps/ or domains/ page that reads as a wall of text by the prose lint (apps/wiki/src/lib/prose-lint.mjs, the rules of
 *     skills/wiki/references/writing.md): a paragraph over 3 sentences or 80 words, 100 words or more of prose before the first diagram or
 *     table, or any other lint error (`wallFindings`). The lint's own 2 sentences or 50 words flagged pages that read fine. projects/ and
 *     experiments/ are left out, because a project or experiment page records a bounded piece of work, and the lint's core rules cover only
 *     apps/ and domains/.
 * It does not guess one-off pages from a dated title or a kind any more. Agent factory's d13 (apps/chat core-wiki.ts) reads every core page
 * and lists each agent leftover in LEFTOVERS_FILE (c283, owner 12-05, #dev-api-portal p101, mx9cf0s5: "make each Agent be responsible of
 * keeping the wiki clean"), each row with the one agent that moves it (`mover`). So the list counts in no light:
 *   A page whose row names another mover counts nowhere, not even for a retired status, because that agent's own Area review moves it
 *     (info leftovers_other_movers).
 *   A page whose row is under LEFTOVER_GRACE_MS old counts nowhere either, because the duty leaves it to its mover for that day (info
 *     leftovers_in_grace).
 *   A page whose row names OWN_AGENT and is over a day old gets a `leftover_page` row in `flagged`, which the duty job moves to the row's
 *     move_to; it counts in a light only for a retired status. Info counts the day-old rows of the whole list and of OWN_AGENT.
 *   A list that is missing, does not parse or has an `at` over LEFTOVERS_MAX_AGE_MS old is a source error, so the lights read not measured.
 * Other duties own the rest: the Wiki dream (wiki-dream.ts) counts links, dates, missing meta, unlisted pages and the core-length warning past
 * 800 words, so a long page counts here only for an error; d1 (wiki-skill-facts.ts) counts stale code facts; and Agent factory's d7
 * (apps/chat agent-boards.ts `wikiClutter`) counts dated-path pages no curated page links.
 * The headline pages_needing_fix is the sum of the two parts, and a retired page is not judged for shape, so no page counts twice.
 * An input it cannot read counts in source_errors with a source_error row in `flagged`, and a lint that does not load writes 999999 for the
 * metrics it feeds. A light reads "not measured" in amber for a 999999, for a count over 0 pages (`n` names how many pages each metric
 * measured) and for a 0 from a run with a source error. Every count stays in `metrics` and `info` (pages_read and the redirect_stubs it
 * skipped among them), and each flagged page in `flagged`.
 */

export const UNMEASURED = 999_999;
/** The statuses the wiki lint reads as retired (apps/wiki wiki-lint.ts RETIRED_STATUSES). */
const RETIRED = new Set(["superseded", "deprecated", "archived", "retired"]);
/** The folders whose pages the helper reads; listCuratedPages reads the first three by default. */
export const TIDY_SPACES = ["apps", "domains", "projects", "experiments"] as const;
/** The agent this duty runs for: a leftover row whose `mover` is this agent is the duty job's to move. */
export const OWN_AGENT = "knowledge-manager-make-llm-wiki-info-and";
const LINT_URL = new URL("../../../../../apps/wiki/src/lib/prose-lint.mjs", import.meta.url).href;

export interface LintFinding { rule: string; severity: string; excerpt: string; line: number }
export type Lint = (html: string, opts: { path: string }) => { findings: LintFinding[] };
export type PageKind = "retired" | "leftover" | "off_shape";
export interface PageVerdict { page: string; kinds: PageKind[]; reasons: string[]; lintErrors: number; leftover?: Leftover }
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
const tidyScope = (path: string): boolean => /^(?:apps|domains|projects|experiments)\/.+\.html$/.test(path);

const leftoverReason = (row: Leftover): string =>
  `mover ${row.mover}, writer ${row.writer}: on agent factory's leftover list since ${row.firstSeen}${row.kind ? `, ${row.kind}` : ""}${row.why ? `, ${row.why}` : ""}${row.moveTo ? ` Its target is ${row.moveTo}.` : ""}`;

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

/**
 * What a page needs, or null when it is tidy or is no page a reader sees (a moved page's redirect stub). `leftover` is a day-old row of the
 * leftover list whose mover is OWN_AGENT; a page with one is not judged for shape, because the duty job moves it out.
 */
export function judgePage(path: string, html: string, lint: Lint, leftover?: Leftover): PageVerdict | null {
  const header = pageHeader(html);
  if (typeof header.moved_to === "string") return null;
  const status = String(header.status ?? "").toLowerCase();
  const kinds: PageKind[] = []; const reasons: string[] = [];
  if (RETIRED.has(status)) {
    kinds.push("retired");
    reasons.push(`status ${status}${typeof header.superseded_by === "string" ? ` (superseded_by ${header.superseded_by})` : ""}, still in the sidebar outside archive/`);
  }
  if (leftover) { kinds.push("leftover"); reasons.push(leftoverReason(leftover)); }
  let lintErrors = 0;
  if (inScope(path) && !kinds.length) {
    const walls = wallFindings(lint(html, { path }).findings);
    lintErrors = walls.length;
    if (walls.length) { kinds.push("off_shape"); reasons.push(...shapeReasons(walls)); }
  }
  return kinds.length ? { page: path, kinds, reasons, lintErrors, ...leftover ? { leftover } : {} } : null;
}

/** Reads every live page under TIDY_SPACES and builds the precheck output; `verdicts` keeps each flagged page with its kinds and reasons. */
export async function measureTidiness(deps: TidyDeps): Promise<PrecheckOutput & { lights: Light[]; info: Record<string, number>; n: Record<string, number>; verdicts: PageVerdict[] }> {
  const errors: FlaggedSlice[] = [];
  const fail = (source: string, error: unknown): undefined => {
    errors.push({ kind: "source_error", item: source, excerpt: clip(`${source}: ${error instanceof Error ? error.message : String(error)}`, 240) });
    return undefined;
  };
  const lint = await deps.lint().catch(error => fail("prose-lint.mjs", error));
  const leftoverText = await deps.readLeftovers().catch(error => fail("wiki-leftovers.json", error));
  const [aged, listed] = (() => {
    const none = (): [Map<string, Leftover>, Map<string, Leftover>] => [new Map(), new Map()];
    if (leftoverText === undefined) return none();
    try { return [parseLeftovers(leftoverText, deps.now), parseLeftovers(leftoverText, deps.now, 0)]; } catch (error) { fail("wiki-leftovers.json", error); return none(); }
  })();
  const paths = (await deps.listPages().catch(error => fail("wiki pages", error)))?.filter(tidyScope);
  const verdicts: PageVerdict[] = [];
  let read = 0, stubs = 0, lintErrors = 0, linted = 0, inGrace = 0, otherMovers = 0;
  for (const path of lint && paths ? paths : []) {
    const html = await deps.readText(join(deps.content, path)).catch(error => fail(`read ${path}`, error));
    if (html === undefined) continue;
    read += 1;
    if (typeof pageHeader(html).moved_to === "string") { stubs += 1; continue; }
    const row = listed.get(path);
    if (row && row.mover !== OWN_AGENT) { otherMovers += 1; continue; }
    if (row && !aged.has(path)) { inGrace += 1; continue; }
    const verdict = (() => { try { return judgePage(path, html, lint!, row); } catch (error) { return fail(`lint ${path}`, error) ?? null; } })();
    if (inScope(path) && !row && (!verdict || verdict.kinds.includes("off_shape"))) linted += 1;
    if (!verdict) continue;
    lintErrors += verdict.lintErrors;
    verdicts.push(verdict);
  }
  const measured = lint !== undefined && paths !== undefined;
  const retired = verdicts.filter(verdict => verdict.kinds.includes("retired"));
  const offShape = verdicts.filter(verdict => verdict.kinds.includes("off_shape"));
  const moves = verdicts.filter(verdict => verdict.kinds.length === 1 && verdict.leftover);
  const metrics: Record<string, number> = {
    pages_needing_fix: measured ? retired.length + offShape.length : UNMEASURED,
    retired_pages_shown: measured ? retired.length : UNMEASURED,
    pages_off_shape: measured ? offShape.length : UNMEASURED,
    source_errors: errors.length,
  };
  const info: Record<string, number> = {
    pages_read: read, redirect_stubs: stubs, wall_errors: lintErrors,
    leftover_rows_left_a_day: aged.size,
    leftover_rows_left_a_day_own: [...aged.values()].filter(row => row.mover === OWN_AGENT).length,
    own_leftovers_flagged: verdicts.filter(verdict => verdict.leftover).length,
    leftovers_other_movers: otherMovers,
    leftovers_in_grace: inGrace,
  };
  /** What each metric measured, so a met run on no input never reads green: lights.mjs shows a key with n 0 amber, not measured. */
  const live = read - stubs;
  const n: Record<string, number> = {
    pages_needing_fix: live, retired_pages_shown: live, pages_off_shape: linted, source_errors: 3 + (paths?.length ?? 0),
  };
  const ordered = [
    ...retired.sort((a, b) => a.page.localeCompare(b.page)), ...moves.sort((a, b) => a.page.localeCompare(b.page)),
    ...offShape.sort((a, b) => b.lintErrors - a.lintErrors || a.page.localeCompare(b.page)),
  ];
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
    countLight("retired pages still in the sidebar", read("retired_pages_shown"), "page", n.retired_pages_shown),
    countLight("pages that read as a wall of text", read("pages_off_shape"), "page", n.pages_off_shape),
  ];
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("wiki-tidiness: OUTPUT_FILE is not set\n"); process.exit(2); }
  const content = wikiContentDir();
  const { verdicts: _verdicts, ...result } = await measureTidiness({
    content, listPages: () => listCuratedPages(content, TIDY_SPACES), readText: path => readFile(path, "utf8"),
    lint: async () => ((await import(LINT_URL)) as { lintHtml: Lint }).lintHtml,
    readLeftovers: () => readFile(LEFTOVERS_FILE, "utf8"), now: Date.now(),
  });
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
