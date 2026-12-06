/**
 * Duty helper for agent factory's d13 "Core wiki holds no agent leftovers" (owner, #dev-api-portal p101, 12-05, mx9cf0s5, c283: "the core
 * wiki MUST be super clean no agent-artifacts ... audit the whole core wiki every day"). The core wiki is the pages under apps/, domains/,
 * projects/ and experiments/. A reader subagent judges each page by reading it and writes one row; this file never judges a page by its words.
 *
 * The ledger is `<dir>/audit/rows.json`, `{ at, pages, round, rows }`, one row per live core file with the newest verdict a reader gave it.
 * Each day's duty job runs `plan`, starts one reader subagent per chunk file, then runs `merge` (runbook: core-wiki.md beside this file).
 *
 *   node --import tsx scripts/duties/core-wiki.ts                 the lights, read from the ledger and the live page list
 *   node --import tsx scripts/duties/core-wiki.ts plan            writes today's round folder with its chunk files
 *   node --import tsx scripts/duties/core-wiki.ts merge <round>   folds the round's rows into the ledger and the leftovers file, and judges every non-page file
 *   node --import tsx scripts/duties/core-wiki.ts files           judges only the non-page files again (`judgeFiles`) and writes both files
 *   node --import tsx scripts/duties/core-wiki.ts answer <path> <drops.json> [--by <mover>]   records the facts a mover's report dropped, with why (`answerFacts`)
 *
 * Options: --dir (default /home/sieun/work/c283-core-wiki), --server (default http://127.0.0.1:5184), --leftovers (the file each agent's
 * Area review reads, default /home/sieun/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json), --content (the wiki's content root, read
 * only, default the contentRoot of ~/.config/sieun-pi/wiki.json). Folder and page claims come from <dir>/owners/<agent>.json. Without OUTPUT_FILE the lights print.
 * The duty's definition is core-wiki.duty.json beside this file; a set sends it whole after a GET of the live duty.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { parseArgs } from "node:util";
import { KEPT_RUNS, type Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { diskPathIn, type Edit, editsSince, type FactAnswer, type FactsAnswered, factsOpen, type KeepFacts, newestOf, openFacts, SAME_BYTES, wikiRoots, withRevisions } from "./wiki-leftovers.ts";
import type { WikiRoots } from "../../../wiki/src/lib/server/mount-root.ts";
import { isMain } from "./main-module.ts";

export const ROOTS = ["apps", "domains", "projects", "experiments"] as const;
/** A full pass reads every core page once in this many days: 1,151 files over 7 days is about 165 a day, 14 readers of 12 pages. */
export const FULL_PASS_DAYS = 7;
/** A round older than this is a missed day: the duty runs daily, so 36 h leaves 12 h for a late run. */
export const ROUND_MAX_AGE_H = 36;
/** A leftover listed for its writer this long ago and still in the core wiki counts as not tidied: one Area review a day, two chances. */
export const TIDY_DAYS = 2;
export const CHUNK_PAGES = 12;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export type Verdict = "current" | "leftover";
export interface Row extends FactsAnswered {
  path: string; title: string | null; writer: string; writer_raw: string | null; last_change: string | null;
  verdict: Verdict; kind: string; why: string; move_to: { where: string; path: string } | null; cause_hint: string | null;
  read_at: string; first_seen_leftover: string | null; told_at: string | null;
  /** The agent that moves the page or fixes its leftover part (`moverOf`), "" when no agent owns its folder. */
  mover: string;
  /** On a current page, the part a reader judged a leftover, such as a dated review or a job's change log, named by its heading; its owner cuts it in place. */
  leftover_part: string | null;
  /** On a non-page file's row (`judgeFiles`), its size on disk. */
  bytes?: number;
  /** On a leftover, the facts on it that still hold and sit on no current core page, with the page that should hold them (core-wiki-reader.md). */
  keep_facts?: KeepFacts | null;
  /**
   * On a page first written within NEW_HOURS of its round's plan, the older current core page whose subject it covers, which a reader found
   * by reading both pages (core-wiki-reader.md); merge makes such a row a leftover of BESIDE_KIND whose facts go onto that page.
   */
  covered_by?: string | null;
  /** When the page was first written: its first revision, or its front matter `created` day when that is earlier (`createdAt`). */
  created_at?: string | null;
}
/** `files` holds the non-page files' rows (`judgeFiles`), apart from `rows`, which a round's readers write and `mergeRound` prunes to indexed pages. */
export interface Ledger {
  at: string; pages: number; rows: Row[]; files?: Row[]; files_at?: string;
  /** `facts_closed` names each row whose last open fact got its answer in this merge, with its answers, since a moved page's row then drops out. */
  round?: { at: string; dir: string; planned: number; read: number; missing: string[]; facts_closed?: { path: string; page: string; answers: readonly FactAnswer[] }[];
    /** `facts_restored` names each row whose open facts the ledger had lost since the last merge, put back from that merge's rows.json (`withFactsKept`). */
    facts_restored?: { path: string; facts: string[] }[] };
}
export interface LivePage { path: string; title: string | null; updated: number | undefined; stub: boolean; created?: string | null; superseded_by?: string | null }
/**
 * A page first written this long before a round's plan is new in that round, and its reader names `covered_by`. On 12-05, asked to record
 * how a revoked API key is refused, 3 of 3 fresh agents made a new apps/api-portal page beside platform/auth-keys.html (p596).
 */
export const NEW_HOURS = 24;
/** The kind and move_to `where` of a new page whose facts belong on an older page; the Area review's item says to supersede it to that page. */
export const BESIDE_KIND = "beside its owner";
export const SUPERSEDE_TO = "supersede to";

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/**
 * Who moves a leftover: the agent whose brief claims the page itself (`claimed`, from `pageClaimOf`); else the writer when it is a sw factory
 * agent; else the agent the round's reader named as the folder's owner from the agents' briefs and homes (`mover` on its row), when that is a
 * sw factory agent; else nobody (""), and agent factory's d13 job moves it.
 */
export function moverOf(writer: string, judged: string | undefined, agents: ReadonlySet<string>, claimed = ""): string {
  if (agents.has(claimed)) return claimed;
  if (agents.has(writer)) return writer;
  return judged && agents.has(judged) ? judged : "";
}

/** "api-portal (6fad56ba-...:283916)" is api-portal; a bare name such as "wiki-dream" stays; no author is unknown. */
export const writerSlug = (author: string | null | undefined): string => author?.trim().split(/\s+\(/)[0]?.trim() || "unknown";

/** The pages a reader sees: a moved page's redirect stub keeps old links working and is no page to judge. */
const seen = (live: readonly LivePage[]): LivePage[] => live.filter(page => !page.stub);

export interface Measured { lights: Light[]; metrics: Record<string, number>; n: Record<string, number>; flagged: { kind: string; item: string; excerpt: string }[]; info: Record<string, number | string> }

/**
 * The three lights. All three read "not measured" (amber, never green) when there is no ledger, when its round is over ROUND_MAX_AGE_H
 * old, or when the live page list could not be read, because a count from no fresh reading says nothing.
 */
export function coreLights(ledger: Ledger | undefined, live: readonly LivePage[] | undefined, now: number, disk?: readonly DiskFile[]): Measured {
  const labels = ["leftovers in the core wiki", `leftovers listed for their writer over ${TIDY_DAYS} days ago, still there`, `core pages with no verdict newer than their last change and ${FULL_PASS_DAYS} days`];
  const age = ledger ? (now - ms(ledger.round?.at ?? ledger.at)) / HOUR : NaN;
  const why = !ledger ? "no round yet" : !live ? "the live page list did not load" : !(age <= ROUND_MAX_AGE_H) ? `newest round is ${Math.round(age)} h old` : "";
  if (why) {
    return { lights: labels.map(label => ({ label, value: `not measured, ${why}`, target: "at most 0", color: "amber" as const })), metrics: {}, n: {}, flagged: [], info: { not_measured: why } };
  }
  const pages = seen(live!);
  const livePaths = new Set(pages.map(page => page.path));
  const byPath = new Map(ledger!.rows.map(row => [row.path, row]));
  const leftovers = ledger!.rows.filter(row => row.verdict === "leftover" && keptFor(row, livePaths));
  // told_at is when the mover's Area review first handed the row over (`withToldAt`). Null means no review has handed it yet, such as a
  // row with no mover or one the merge wrote after that day's review, so the row is not counted here.
  const old = leftovers.filter(row => row.told_at !== null && now - ms(row.told_at) > TIDY_DAYS * DAY);
  // A moved page whose facts wait for their page counts inside this light as its own kind (c133), so the card does not read it as a stray page.
  const factsOnly = leftovers.filter(row => !livePaths.has(row.path));
  // A new page beside the older page that covers its subject counts inside this light as its own kind too, until it is superseded to that page.
  const supersededTo = new Map(live!.map(page => [page.path, page.superseded_by ?? null]));
  const beside = leftovers.filter(row => row.covered_by && livePaths.has(row.path) && supersededTo.get(row.path) !== row.covered_by);
  const unread = pages.filter(page => {
    const row = byPath.get(page.path);
    const read = ms(row?.read_at);
    return !row || !(read >= (page.updated ?? 0)) || now - read > FULL_PASS_DAYS * DAY;
  });
  // Non-page files count inside the leftovers and no-verdict lights (c133: no fourth light). With no file rows or no disk list, both lights
  // say the files are not measured, and a light that would read green reads amber instead.
  const filesAge = (now - ms(ledger!.files_at)) / HOUR;
  const fileWhy = !ledger!.files ? "no file round yet" : !(filesAge <= ROUND_MAX_AGE_H) ? `files last judged ${Math.round(filesAge)} h ago` : !disk ? "the core folders did not list" : "";
  const onDisk = fileWhy ? [] : nonPageFiles(disk!, live!);
  const fileRows = new Map((ledger!.files ?? []).map(row => [row.path, row]));
  const fileLeft = onDisk.flatMap(file => { const row = fileRows.get(file.path); return row?.verdict === "leftover" ? [{ ...row, bytes: file.bytes }] : []; });
  const fileUnread = onDisk.filter(file => { const row = fileRows.get(file.path); return !row || !(ms(row.read_at) >= file.mtime); });
  const metrics = { leftovers: leftovers.length + fileLeft.length, leftovers_not_tidied: old.length, pages_without_verdict: unread.length + fileUnread.length, facts_to_keep: factsOnly.length, new_pages_beside_owner: beside.length };
  const n = { leftovers: pages.length + onDisk.length, leftovers_not_tidied: leftovers.length || pages.length, pages_without_verdict: pages.length + onDisk.length };
  const byWriter = new Map<string, number>();
  const who = (row: Row): string => row.mover || "no owner";
  for (const row of [...leftovers, ...fileLeft]) byWriter.set(who(row), (byWriter.get(who(row)) ?? 0) + 1);
  const writers = [...byWriter].sort((a, b) => b[1] - a[1]).map(([writer, count]) => `${writer} ${count}`).join(", ");
  const first = light(labels[0]!, metrics.leftovers, "<=", 0, "", n.leftovers);
  const third = light(labels[2]!, metrics.pages_without_verdict, "<=", 0, "", n.pages_without_verdict);
  const filesPart = (one: Light, value: Light["value"]): Light => fileWhy
    ? { ...one, value: `${value}; files not measured, ${fileWhy}`, color: one.color === "green" ? "amber" : one.color }
    : { ...one, value };
  const fileGroups = new Map<string, { count: number; bytes: number; first: string }>();
  for (const row of fileLeft) { const one = fileGroups.get(who(row)) ?? { count: 0, bytes: 0, first: row.path }; one.count += 1; one.bytes += row.bytes ?? 0; fileGroups.set(who(row), one); }
  return {
    lights: [
      filesPart(first, metrics.leftovers ? `${metrics.leftovers}: ${writers}${factsOnly.length ? `; ${factsOnly.length} of them are facts to keep from pages already moved` : ""}` +
        `${beside.length ? `; ${beside.length} of them are new pages whose facts belong on an older page` : ""}` : first.value),
      light(labels[1]!, metrics.leftovers_not_tidied, "<=", 0, "", n.leftovers_not_tidied),
      filesPart(third, third.value),
    ],
    metrics, n,
    flagged: [
      ...leftovers.map(row => beside.includes(row)
        ? { kind: "beside_owner", item: row.path, excerpt: `${row.mover || "no owner"}: ${row.why} Put its facts on ${row.covered_by} as a section, then supersede it to that page.` }
        : { kind: factsOnly.includes(row) ? "facts_to_keep" : "leftover", item: row.path, excerpt: `${row.mover || "no owner"}: ${row.kind}, ${row.why}${factsOpen(row) ? ` Put ${openFacts(row).length} facts on ${row.keep_facts!.page} first.` : ""} Move to ${row.move_to?.where ?? "?"} ${row.move_to?.path ?? ""}`.trim() }),
      ...[...fileGroups].map(([mover, one]) => ({ kind: "leftover_files", item: mover, excerpt: `${one.count} files no current page names, ${Math.round(one.bytes / 1e5) / 10} MB, such as ${one.first}` })),
      ...unread.slice(0, 50).map(page => ({ kind: "no_verdict", item: page.path, excerpt: byPath.has(page.path) ? "changed or older than the full pass since its last read" : "never read" })),
      ...fileUnread.slice(0, 20).map(file => ({ kind: "no_verdict", item: file.path, excerpt: fileRows.has(file.path) ? "a file changed since its last judging" : "a file never judged" })),
    ],
    info: { round_at: ledger!.round?.at ?? ledger!.at, round_age_h: Math.round(age * 10) / 10, live_pages: pages.length, stubs: live!.length - pages.length,
      pages_with_leftover_part: ledger!.rows.filter(row => row.verdict === "current" && row.leftover_part && livePaths.has(row.path)).length,
      ...fileWhy ? { files_not_measured: fileWhy } : { files: onDisk.length, leftover_files: fileLeft.length, leftover_file_bytes: fileLeft.reduce((sum, row) => sum + (row.bytes ?? 0), 0),
        files_at: ledger!.files_at ?? "" } },
  };
}

/**
 * Today's read list: every live page with no row or changed since its row was read, and every live page that should hold a row's facts
 * with no answer (`factsToCheck`), then the pages read longest ago until the share of one FULL_PASS_DAYS-th of the core wiki is filled,
 * so the oldest verdict is at most FULL_PASS_DAYS old.
 */
export function planPaths(ledger: Ledger | undefined, live: readonly LivePage[]): string[] {
  const pages = seen(live);
  const byPath = new Map((ledger?.rows ?? []).map(row => [row.path, row]));
  const checks = factsToCheck(ledger);
  const due = pages.filter(page => { const row = byPath.get(page.path); return !row || !(ms(row.read_at) >= (page.updated ?? 0)) || checks.has(page.path); }).map(page => page.path);
  const share = Math.ceil(pages.length / FULL_PASS_DAYS);
  const dueSet = new Set(due);
  const oldest = pages.filter(page => !dueSet.has(page.path)).sort((a, b) => ms(byPath.get(a.path)?.read_at) - ms(byPath.get(b.path)?.read_at) || a.path.localeCompare(b.path));
  return [...due, ...oldest.slice(0, Math.max(0, share - due.length)).map(page => page.path)].sort();
}

/** The folder unit of a path: apps/<app>, domains/<domain>, projects/<project> or experiments/<experiment>. */
export const unitOf = (path: string): string => { const parts = path.split("/"); return parts.length > 2 ? parts.slice(0, 2).join("/") : `${parts[0]}/(root)`; };
const isPage = (path: string): boolean => /\.(?:html|md)$/.test(path);

/** The chunks of a read list: one unit's pages in path order, at most CHUNK_PAGES pages a chunk; a data file joins its nearest page's chunk. */
export function chunkPaths(paths: readonly string[]): { unit: string; pages: string[]; data: string[] }[] {
  const chunks: { unit: string; pages: string[]; data: string[] }[] = [];
  for (const path of [...paths].filter(isPage).sort()) {
    const unit = unitOf(path), last = chunks.at(-1);
    if (last && last.unit === unit && last.pages.length < CHUNK_PAGES) last.pages.push(path);
    else chunks.push({ unit, pages: [path], data: [] });
  }
  const shared = (a: string, b: string): number => { const x = a.split("/"), y = b.split("/"); let i = 0; while (i < x.length - 1 && i < y.length - 1 && x[i] === y[i]) i += 1; return i; };
  for (const path of paths.filter(path => !isPage(path))) {
    let best = chunks.find(chunk => chunk.unit === unitOf(path)), score = -1;
    for (const chunk of chunks) for (const page of chunk.pages) { const s = shared(page, path); if (s > score) { score = s; best = chunk; } }
    if (best) best.data.push(path);
    else chunks.push({ unit: unitOf(path), pages: [], data: [path] });
  }
  return chunks;
}

/** A reader's answer for one fact its chunk file's `check_facts` named, copied as written (core-wiki-reader.md). */
export interface FactCheck { for: string; fact: string; found: boolean }
export interface ReadRow { facts_check?: FactCheck[] | null; path: string; title?: string | null; writer?: string; verdict?: string; kind?: string; why?: string; move_to?: Row["move_to"]; cause_hint?: string | null; last_change?: string | null; writer_raw?: string | null; mover?: string; leftover_part?: string | null; keep_facts?: KeepFacts | null; covered_by?: string | null }

/**
 * A leftover with facts to keep (`keep_facts`) stays listed after its page left the core wiki while a fact has no answer (`factsOpen`): a
 * d13 reader found it on its page, or its mover dropped it with a reason. On 12-06 a close on any change to that page pruned contact
 * finder's platform-reveal-mechanisms row from the ledger after a wiki-dream edit, with its 4 facts on no core page.
 */
const keptFor = (row: Row, livePaths: ReadonlySet<string>): boolean => livePaths.has(row.path) || (row.verdict === "leftover" && factsOpen(row));

/**
 * The facts each page's reader checks, by page: every row's facts with no answer yet (`openFacts`), with the row's path. On 12-06 no reader
 * ever read a target page for its facts, so only an edit could close a row, and Crawler guy's edit closed one with its fact on no page.
 */
export function factsToCheck(ledger: Ledger | undefined): Map<string, { for: string; facts: string[] }[]> {
  const out = new Map<string, { for: string; facts: string[] }[]>();
  for (const row of ledger?.rows ?? []) {
    const facts = openFacts(row);
    if (facts.length) out.set(row.keep_facts!.page, [...out.get(row.keep_facts!.page) ?? [], { for: row.path, facts }]);
  }
  return out;
}

const fold = (text: string): string => text.toLowerCase().replace(/[\s"'“”‘’]+/g, " ").trim();
/**
 * Each row whose `keep_facts` names a section that a leftover part of its target page holds, with that section dropped and the reason in
 * `section_cut`: the facts still wait for the page, under another section. On 12-06 a row told Crawler guy to put three table names under
 * "Tables the study wrote" on apps/crawler-v3/identity-quota.html, and that page's part row told it to cut the section, so the facts were
 * never placed. The check reads the part's text for the section's heading, from rows of any round.
 */
export function sectionsNotCut(rows: readonly Row[]): Row[] {
  const parts = new Map(rows.filter(row => row.verdict === "current" && row.leftover_part).map(row => [row.path, row.leftover_part!]));
  return rows.map(row => {
    const keep = row.keep_facts, section = keep?.section?.trim(), part = keep ? parts.get(keep.page) : undefined;
    if (!keep || !section || !part || !fold(part).includes(fold(section))) return row;
    return { ...row, keep_facts: { ...keep, section: null, section_cut: `${keep.page}'s leftover part ("${part}") cuts the section "${section}", so these facts go under a section that stays` } };
  });
}

/**
 * The ledger after a round: each row a reader wrote replaces the old one, a row whose page left the core wiki (moved, archived, deleted)
 * drops out, and a leftover keeps the day it was first seen and first listed for its writer. `missing` names planned paths no reader wrote.
 * `fresh` maps each page the plan found new (NEW_HOURS) to its created time; such a page's `covered_by` holds when it names another current
 * core page that is not newer, and the row then becomes a leftover of BESIDE_KIND that its writer supersedes to that page.
 * `readAt` is the round's plan time, which each read row takes as its read_at: a reader reads the page after the plan, so a change after the
 * plan may be newer than what it read, and the next plan reads that page again. Until 12-06 read_at was the merge time, so a page changed
 * between a reader's read and the merge kept the old verdict and its leftover part as if read after the change. A facts section that a part
 * of its target page cuts is dropped (`sectionsNotCut`).
 */
export function mergeRound(old: Ledger | undefined, read: readonly ReadRow[], planned: readonly string[], live: readonly LivePage[], at: string, dir: string,
  agents: ReadonlySet<string> = new Set(), claims: readonly Claim[] = [], fresh: Readonly<Record<string, string>> = {}, readAt: string = at): Ledger {
  const pages = seen(live);
  const livePaths = new Set(pages.map(page => page.path));
  const supersededTo = new Map(pages.map(page => [page.path, page.superseded_by ?? null]));
  // The older page must have stood before the new one: a page absent from `fresh` is older than the window, and one in it must be older still.
  const owner = (one: ReadRow): string | null => {
    const by = one.covered_by?.trim(), created = fresh[one.path];
    if (!by || !created || by === one.path || !CORE_PATH.test(by) || !livePaths.has(by) || supersededTo.get(one.path) === by) return null;
    return fresh[by] !== undefined && !(ms(fresh[by]) < ms(created)) ? null : by;
  };
  const rows = new Map((old?.rows ?? []).map(row => [row.path, row]));
  const got = new Set<string>();
  for (const one of read) {
    if (!one?.path || (one.verdict !== "current" && one.verdict !== "leftover")) continue;
    got.add(one.path);
    const before = rows.get(one.path);
    const coveredBy = owner(one);
    const leftover = one.verdict === "leftover" || !!coveredBy;
    const wasLeftover = before?.verdict === "leftover";
    const writer = writerSlug(one.writer_raw ?? one.writer ?? before?.writer_raw);
    const keep = factsAfterRead(before, (leftover || one.leftover_part?.trim()) && one.keep_facts?.page && one.keep_facts.facts?.length ? one.keep_facts : null,
      !!(leftover || one.leftover_part?.trim()));
    // A fact the reader lists again keeps its answer, a "found" one only while it names the same page.
    const answers = keep ? (before?.facts_answers ?? []).filter(one => keep.facts.includes(one.fact) && (one.answer === "dropped" || one.page === keep.page)) : [];
    rows.set(one.path, {
      path: one.path, title: one.title ?? before?.title ?? null,
      writer, writer_raw: one.writer_raw ?? one.writer ?? before?.writer_raw ?? null,
      last_change: one.last_change ?? before?.last_change ?? null, verdict: leftover ? "leftover" : "current", kind: coveredBy ? BESIDE_KIND : one.kind ?? "", why: one.why ?? "",
      move_to: coveredBy ? { where: SUPERSEDE_TO, path: coveredBy } : leftover ? one.move_to ?? null : null, cause_hint: leftover || one.leftover_part?.trim() ? one.cause_hint ?? null : null, read_at: readAt,
      first_seen_leftover: leftover ? (wasLeftover ? before!.first_seen_leftover : at) : null,
      told_at: leftover && wasLeftover ? before!.told_at ?? null : null,
      leftover_part: leftover ? null : one.leftover_part?.trim() || null,
      covered_by: coveredBy, created_at: fresh[one.path] ?? before?.created_at ?? null,
      // A current page's leftover part can hold facts no other page has too, so its row keeps them for the part's item.
      keep_facts: keep, facts_answers: answers.length ? answers : null, facts_closed_at: keep && before?.facts_closed_at && !factsOpen({ keep_facts: keep, facts_answers: answers }) ? before.facts_closed_at : null,
      // The writer of a page beside its owner moves its facts, since the guide line it missed is in its own brief or skill.
      mover: coveredBy && agents.has(writer) ? writer : leftover || one.leftover_part?.trim() ? moverOf(writer, one.mover, agents, pageClaimOf(one.path, claims, agents)) : "",
    });
  }
  const closed = foundFacts(rows, read, readAt, at);
  const kept = sectionsNotCut([...rows.values()]).filter(row => keptFor(row, livePaths)).sort((a, b) => a.path.localeCompare(b.path));
  return { at, pages: pages.length, round: { at, dir, planned: planned.length, read: got.size, missing: planned.filter(path => !got.has(path)), facts_closed: closed }, rows: kept,
    ...(old?.files ? { files: old.files, files_at: old.files_at } : {}) };
}

/**
 * The facts to keep after a reader read the row's page again: the reader's facts, plus each fact of the row before it that had no answer and
 * that the reader did not list again, since only a reader's find or a mover's drop closes a fact (`answerFacts`). On 12-06 (agent factory's
 * d13 job) six rows lost every open fact and none had an answer. `applies` is false when the page is now current with no leftover part.
 */
export function factsAfterRead(before: Row | undefined, read: KeepFacts | null, applies: boolean): KeepFacts | null {
  const lost = applies && before ? openFacts(before).filter(fact => !read?.facts.includes(fact)) : [];
  if (!lost.length) return read;
  return read ? { ...read, facts: [...read.facts, ...lost] } : { ...before!.keep_facts!, facts: lost };
}

/**
 * The ledger with every open fact back that the last merge wrote (`written`, its round's rows.json) and the ledger lost since with no answer,
 * and the rows it put back. A merge, `answer` and `files` never drop a fact, so a fact gone between two merges was cut by hand: on 12-06 at
 * 06:29 and 06:35 KST agent factory's d13 job set `keep_facts` to null on six rows whose facts it had placed, before any reader found them.
 * A row the ledger lost whole comes back too, while its facts are open.
 */
export function withFactsKept(old: Ledger | undefined, written: Ledger | undefined): { ledger: Ledger | undefined; restored: { path: string; facts: string[] }[] } {
  if (!old || !written) return { ledger: old, restored: [] };
  const rows = new Map(old.rows.map(row => [row.path, row]));
  const restored: { path: string; facts: string[] }[] = [];
  for (const was of written.rows) {
    if (!was.keep_facts?.facts?.length) continue;
    const now = rows.get(was.path);
    const answers = now ? now.facts_answers : was.facts_answers;
    const lost = openFacts({ keep_facts: was.keep_facts, facts_answers: answers }).filter(fact => !now?.keep_facts?.facts?.includes(fact));
    if (!lost.length) continue;
    const keep = now?.keep_facts?.facts?.length ? { ...now.keep_facts, facts: [...now.keep_facts.facts, ...lost] } : { ...was.keep_facts, facts: lost };
    rows.set(was.path, { ...(now ?? was), keep_facts: keep, facts_answers: answers ?? null, facts_closed_at: null });
    restored.push({ path: was.path, facts: lost });
  }
  return { ledger: restored.length ? { ...old, rows: [...rows.values()] } : old, restored };
}

/**
 * Each "found" a reader of a row's facts page wrote (`FactCheck`) goes onto that row as an answer, read at `readAt`, the round's plan time.
 * Only the reader of the page the row names counts, and only for a fact the row lists word for word. A row whose last open fact got its
 * answer, here or by its mover's drop since the last merge (`answerFacts`), takes `facts_closed_at`, and the list names each one.
 */
function foundFacts(rows: Map<string, Row>, read: readonly ReadRow[], readAt: string, at: string): NonNullable<NonNullable<Ledger["round"]>["facts_closed"]> {
  for (const one of read) {
    for (const check of one?.facts_check ?? []) {
      const row = rows.get(check?.for);
      if (!check?.found || !row || row.keep_facts?.page !== one.path || !openFacts(row).includes(check.fact)) continue;
      rows.set(row.path, { ...row, facts_answers: [...row.facts_answers ?? [], { fact: check.fact, answer: "found", page: one.path, at: readAt }] });
    }
  }
  const closed: NonNullable<NonNullable<Ledger["round"]>["facts_closed"]> = [];
  for (const row of rows.values()) {
    if (!row.keep_facts?.facts?.length || factsOpen(row) || row.facts_closed_at) continue;
    rows.set(row.path, { ...row, facts_closed_at: at });
    closed.push({ path: row.path, page: row.keep_facts.page, answers: row.facts_answers ?? [] });
  }
  return closed;
}

/**
 * The ledger with a mover's answer that it dropped facts of the row at `path`, each fact named by its number in `keep_facts` (from 1) or
 * its text, each with one line why, recorded by d13's job from the mover's report (core-wiki.md). A fact it placed waits for a reader of
 * its page, so "found" is no answer here. It throws on a row with no such fact or an answer with no reason.
 */
export function answerFacts(ledger: Ledger, path: string, drops: readonly { fact: number | string; why: string }[], by: string, at: string): Ledger {
  const row = ledger.rows.find(one => one.path === path);
  if (!row?.keep_facts?.facts?.length) throw new Error(`${path} has no facts to keep in the ledger`);
  const answers = drops.map((drop): FactAnswer => {
    const fact = typeof drop.fact === "number" ? row.keep_facts!.facts[drop.fact - 1] : row.keep_facts!.facts.find(one => one === drop.fact);
    if (fact === undefined) throw new Error(`${path} lists no fact ${JSON.stringify(drop.fact)}`);
    if (!drop.why?.trim()) throw new Error(`the drop of ${path}'s fact ${JSON.stringify(drop.fact)} gives no reason`);
    return { fact, answer: "dropped", why: drop.why.trim(), by, at };
  });
  const next = { ...row, facts_answers: [...(row.facts_answers ?? []).filter(one => !answers.some(drop => drop.fact === one.fact)), ...answers] };
  return { ...ledger, rows: ledger.rows.map(one => (one === row ? next : one)) };
}

/**
 * Non-page files: every file under a core folder that the wiki's index does not list, such as an image, a .jsonl, a .csv, a script or an
 * experiment's .json (c283, board p582). It is judged by a fact, never by its name. It is in use when a current page names its path (an
 * href, a src, a srcset, a url() or a path or glob in its text, read from the page's folder or from the content root), names a folder that holds
 * it below the folder unit, or when it sits under an experiment folder whose nearest page is current, as that page's own run data. Any
 * other file is a leftover, and a .pyc or a file under __pycache__ always is. A page with no verdict yet counts as current here, so a new
 * page's screenshots read in use until a reader judges the page.
 */
export interface DiskFile { path: string; bytes: number; mtime: number }
/** A page whose text names files: in the core wiki now, or moved out of it (`moved`, read at `to`). `to` is where a leftover page goes. */
export interface SourcePage { path: string; text: string; verdict: Verdict | "moved"; mover: string; to: string | null }
/** What an agent's brief claims: a wiki folder, or one page the brief names (written by the d13 job from the briefs, core-wiki.md). */
export type Claim = { folder: string; agent: string } | { page: string; agent: string };

/** The agent whose brief names this exact path as its page, else "". */
export const pageClaimOf = (path: string, claims: readonly Claim[], agents: ReadonlySet<string>): string =>
  claims.find(claim => "page" in claim && claim.page === path && agents.has(claim.agent))?.agent ?? "";

/** The owner by brief: a claim on the path itself wins, else the agent that claims the longest folder holding it, else "". */
export function claimOf(path: string, claims: readonly Claim[], agents: ReadonlySet<string>): string {
  const folders = claims.flatMap(claim => "folder" in claim && path.startsWith(`${claim.folder}/`) && agents.has(claim.agent) ? [claim] : []);
  return pageClaimOf(path, claims, agents) || ([...folders].sort((a, b) => b.folder.length - a.folder.length)[0]?.agent ?? "");
}

/** Every claim in `<dir>/owners/<agent>.json`, `{agent, claims: [{folder} | {page}]}`. */
export function readClaims(dir: string): Claim[] {
  return readdirSync(join(dir, "owners")).filter(name => name.endsWith(".json")).flatMap(name => {
    const one = readJson<{ agent?: string; claims?: { folder?: string; page?: string }[] }>(join(dir, "owners", name));
    if (!one || Array.isArray(one) || !one.agent) return [];
    const agent = one.agent;
    return (one.claims ?? []).flatMap((claim): Claim[] => claim.page ? [{ page: claim.page, agent }] : claim.folder ? [{ folder: claim.folder.replace(/\/+$/, ""), agent }] : []);
  });
}

const CORE_PATH = /^(?:apps|domains|projects|experiments)\//;
const CODE_FILE = /\.(?:py|mjs|js|ts|sh|sql|ipynb)$/i;
const ATTR = /\b(?:href|src|data-src|poster|data)\s*=\s*["']([^"']+)["']|\bsrcset\s*=\s*["']([^"']+)["']|url\(\s*["']?([^"')\s]+)/gi;
const TOKEN = /[A-Za-z0-9_.@%~:/+*-]+/g;

/** The content paths a page's text may name: each candidate read from the page's folder and, when it starts at a core folder, from the root; a folder keeps its closing slash. */
export function refsOf(page: string, text: string): Set<string> {
  const raw = new Set<string>();
  for (const m of text.matchAll(ATTR)) {
    if (m[1]) raw.add(m[1]);
    if (m[3]) raw.add(m[3]);
    for (const part of m[2]?.split(",") ?? []) raw.add(part.trim().split(/\s+/)[0] ?? "");
  }
  // A <wiki-children> tag lists child pages, so its folder names no file; a token of dots and slashes, such as `cd ../..`, names nothing.
  const prose = text.replace(/<wiki-children\b[^>]*>/gi, " ");
  for (const [token] of prose.matchAll(TOKEN)) if (!/^[./]+$/.test(token) && (token.includes("/") || /\.[A-Za-z0-9]{1,6}$/.test(token))) raw.add(token);
  const out = new Set<string>();
  const dir = posix.dirname(page);
  for (const one of raw) {
    let ref = one.split(/[?#]/)[0]!.replace(/^wiki:/, "/");
    try { ref = decodeURIComponent(ref); } catch { /* a stray % stays as written */ }
    ref = ref.replace(/^.*?\bcontent\/(?=(?:apps|domains|projects|experiments)\/)/, "/").replace(/^https?:\/\/[^/]+(?=\/wiki\/)/, "").replace(/^\/(?:wiki\/)?raw\//, "/").replace(/^\/wiki\//, "/").replace(/^@code\/.*/, "");
    if (!ref || /^[a-z]+:/i.test(ref)) continue;
    const found = ref.startsWith("/") ? [ref.slice(1)] : CORE_PATH.test(ref) ? [ref, posix.join(dir, ref)] : [posix.join(dir, ref)];
    // A folder counts only as written with its closing slash, such as `experiments/runs/email-finder/`, because prose such as "every page
    // under domains/devops/sw-factory" names no file.
    const folder = ref.endsWith("/");
    for (const path of found) {
      const clean = posix.normalize(path).replace(/\/+$/, "");
      if (clean && !clean.startsWith("..") && clean !== ".") out.add(folder ? `${clean}/` : clean);
    }
  }
  return out;
}

const parentDirs = (path: string): string[] => { const parts = path.split("/"); return parts.slice(1, -1).map((_, i) => parts.slice(0, i + 2).join("/")).reverse(); };

/** Where a leftover file goes: beside the page it belongs to, keeping its place under that page's folder, else its mover's notes, else archive/. */
function fileMoveTo(path: string, owner: SourcePage | undefined, mover: string): { where: string; path: string } {
  if (/\.pyc$|(?:^|\/)__pycache__\//.test(path)) return { where: "archive, a build leftover", path: `archive/${path}` };
  const rel = owner?.to ? posix.relative(posix.dirname(owner.path), path) : "..";
  if (owner?.to && !rel.startsWith("..")) return { where: `beside ${owner.to}`, path: posix.join(posix.dirname(owner.to), rel) };
  return mover ? { where: "writer folder", path: `agents/${mover}/notes/${path.split("/").slice(2).join("/")}` } : { where: "archive", path: `archive/${path}` };
}

/**
 * One row per non-page file. `old` keeps a leftover's first-seen and told days. The mover is the mover of the page the file belongs to (the
 * page that names it or whose run data it is), else the agent whose brief claims it (`claimOf`), else "".
 * `sameBytes(path, target)` says whether the target already holds a file with the core file's bytes; such a row's move_to says SAME_BYTES,
 * because the move call answers 409 "<to> exists": on 12-05 two png under domains/devops/sw-factory/design/assets/ had copies in
 * agents/agent-factory/notes/assets/.
 */
export function judgeFiles(files: readonly DiskFile[], pages: readonly SourcePage[], claims: readonly Claim[], agents: ReadonlySet<string>, old: readonly Row[] | undefined, at: string,
  code: ReadonlyMap<string, string> = new Map(), readCode: (path: string) => string | undefined = () => undefined,
  sameBytes: (path: string, target: string) => boolean = () => false): Row[] {
  const rows = judgeOnce(files, pages, claims, agents, old, at, code, new Map());
  // Imports join scripts both ways. A script that an in-use script imports stays, such as run_ablation.py's `import visual_enrichment_runs`,
  // which a duty runs daily. A script that imports an in-use script of its own folder unit stays too, such as a test of an in-use module:
  // apps/api-portal/platform/generate-api-endpoints.test.mjs tests the endpoint page generator beside it (API portal, 12-05).
  const imported = new Map<string, string>();
  const verdict = new Map(rows.map(row => [row.path, row.verdict]));
  const inUse = (path: string): boolean => verdict.get(path) === "current" || imported.has(path);
  const scripts = rows.filter(row => CODE_FILE.test(row.path)).map(row => ({ path: row.path, imports: importsOf(row.path, readCode(row.path) ?? "") }));
  for (let changed = true; changed;) {
    changed = false;
    for (const { path, imports } of scripts) {
      if (inUse(path)) {
        for (const one of imports) if (!imported.has(one) && verdict.get(one) === "leftover") { imported.set(one, `${path} imports it.`); changed = true; }
        continue;
      }
      const unit = path.split("/").slice(0, 2).join("/");
      const target = imports.find(one => one.startsWith(`${unit}/`) && inUse(one));
      if (target) { imported.set(path, `It imports ${target}, which is in use.`); changed = true; }
    }
  }
  return (imported.size ? judgeOnce(files, pages, claims, agents, old, at, code, imported) : rows)
    .map(row => row.move_to && sameBytes(row.path, row.move_to.path) ? { ...row, move_to: { where: SAME_BYTES, path: row.move_to.path } } : row);
}

/** The files a script imports: a Python `import x` or `from x import` from its folder or one above it, or a relative JavaScript import. */
export function importsOf(path: string, text: string): string[] {
  const dir = posix.dirname(path);
  const out: string[] = [];
  // A script often puts its parent folder on sys.path, so a Python module may sit in any folder up to the folder unit.
  const dirs = [dir, ...parentDirs(dir + "/x")].filter((one, i, all) => all.indexOf(one) === i && one.split("/").length >= 2);
  for (const m of text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) for (const one of dirs) out.push(posix.join(one, `${(m[1] ?? m[2])!.split(".")[0]}.py`));
  for (const m of text.matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) out.push(posix.join(dir, m[1]!));
  return out;
}

function judgeOnce(files: readonly DiskFile[], pages: readonly SourcePage[], claims: readonly Claim[], agents: ReadonlySet<string>, old: readonly Row[] | undefined, at: string,
  code: ReadonlyMap<string, string>, imported: ReadonlyMap<string, string>): Row[] {
  const named = new Map<string, SourcePage[]>();
  for (const page of pages) for (const ref of refsOf(page.path, page.text)) { const list = named.get(ref); if (list) list.push(page); else named.set(ref, [page]); }
  // A glob in a page, such as "the queries (`q*.sql`) are in this folder", names each file it matches within one folder.
  const globs = [...named].filter(([ref]) => ref.includes("*") && ref.split("/").length >= 3)
    .map(([ref, list]) => ({ re: new RegExp(`^${ref.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`), list }));
  const inCore = new Map<string, SourcePage[]>();
  for (const page of pages) if (page.verdict !== "moved" && /\.(?:html|md)$/.test(page.path)) { const dir = posix.dirname(page.path); const list = inCore.get(dir); if (list) list.push(page); else inCore.set(dir, [page]); }
  const before = new Map((old ?? []).map(row => [row.path, row]));
  return [...files].sort((a, b) => a.path.localeCompare(b.path)).map(file => {
    const dirs = parentDirs(file.path);
    const naming = [...named.get(file.path) ?? [], ...dirs.filter(dir => dir.split("/").length >= 3).flatMap(dir => named.get(`${dir}/`) ?? []),
      ...globs.filter(glob => glob.re.test(file.path)).flatMap(glob => glob.list)];
    // Run data is what a run wrote; a script or query stays only when something names it, since one-off scripts for other work sat there too.
    const runDir = file.path.startsWith("experiments/") && !CODE_FILE.test(file.path) ? dirs.find(dir => dir.split("/").length >= 2 && inCore.has(dir)) : undefined;
    const runPages = runDir ? inCore.get(runDir)! : [];
    const codePath = [file.path, ...dirs].find(path => code.has(path));
    const shown = naming.find(page => page.verdict === "current");
    const runPage = runPages.find(page => page.verdict === "current");
    const build = /\.pyc$|(?:^|\/)__pycache__\//.test(file.path);
    const importer = imported.get(file.path);
    const leftover = build || (!shown && !runPage && !codePath && !importer);
    const owner = leftover ? naming.find(page => page.verdict === "leftover") ?? naming.find(page => page.verdict === "moved") ?? runPages[0] : undefined;
    const mover = leftover ? (owner && agents.has(owner.mover) ? owner.mover : claimOf(file.path, claims, agents)) : "";
    const was = before.get(file.path);
    const ext = posix.extname(file.path).slice(1).toLowerCase();
    const why = build ? "A compiled Python file is a build leftover." : shown ? `${shown.path} names it.` : runPage ? `Run data of ${runPage.path}.`
      : codePath ? `Code reads ${codePath}: ${code.get(codePath)}.` : importer ? importer
      : owner ? `Only ${owner.path}, ${owner.verdict === "moved" ? `moved to ${owner.to}` : "a leftover page"}, names it.` : "No current page names it.";
    return {
      path: file.path, title: null, writer: "unknown", writer_raw: null, last_change: new Date(file.mtime).toISOString(), verdict: leftover ? "leftover" : "current",
      kind: `${ext || "no extension"} file`, why, move_to: leftover ? fileMoveTo(file.path, owner, mover) : null, cause_hint: null, read_at: at,
      first_seen_leftover: leftover ? (was?.verdict === "leftover" ? was.first_seen_leftover : at) : null,
      told_at: leftover && was?.verdict === "leftover" ? was.told_at ?? null : null,
      mover, leftover_part: null, bytes: file.bytes,
    } satisfies Row;
  });
}

/** One listed run of an agent's Area review: its start, and the sigs of the leftover items its output flagged, with the agent id cut off. */
export interface ReviewRun { mover: string; at: number; handed: ReadonlySet<string> }
/** The kinds of item by which a review hands a row over (wiki-leftovers.ts `leftoverReview`). */
export const HANDED_KINDS: ReadonlySet<string> = new Set(["wiki_leftover", "wiki_leftover_files", "wiki_leftover_part"]);

/**
 * Each leftover row's told_at: the start of the first run of its mover's Area review whose output handed the row over, at or after the row
 * became a leftover (its first_seen_leftover, or its read for a leftover part), else null. A page goes by its path, a part by its page and a
 * file by its folder, as the review's sigs name them. On 12-05 the merge wrote search product's 55 png rows at 22:12:40Z, 12 s after its
 * review read the file, and they aged a day early with told_at set at the merge. A told_at older than every listed run stays when the
 * list is full, because the run that handed it fell off the server's KEPT_RUNS.
 */
export function withToldAt(ledger: Ledger, runs: readonly ReviewRun[]): Ledger {
  const byMover = new Map<string, ReviewRun[]>();
  for (const run of [...runs].sort((a, b) => a.at - b.at)) byMover.set(run.mover, [...byMover.get(run.mover) ?? [], run]);
  const tell = (row: Row, sig: string): Row => {
    const list = byMover.get(row.mover) ?? [];
    const since = ms(row.first_seen_leftover ?? row.read_at);
    if (list.length >= KEPT_RUNS && row.told_at && ms(row.told_at) < list[0]!.at) return row;
    const first = list.find(run => run.at >= since && run.handed.has(sig));
    return { ...row, told_at: first ? new Date(first.at).toISOString() : null };
  };
  return {
    ...ledger,
    rows: ledger.rows.map(row => row.verdict === "leftover" ? tell(row, `leftover:${row.path}`) : row.leftover_part ? tell(row, `leftover_part:${row.path}`) : row),
    ...ledger.files ? { files: ledger.files.map(row => row.verdict === "leftover" ? tell(row, `leftover_files:${posix.dirname(row.path)}`) : row) } : {},
  };
}

/** Every file under the four core folders, by exact path; a symlink is no file of the wiki. */
export function walkCore(contentRoot: string): DiskFile[] {
  const out: DiskFile[] = [];
  const walk = (rel: string): void => {
    for (const entry of readdirSync(join(contentRoot, rel), { withFileTypes: true })) {
      const path = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) { const st = statSync(join(contentRoot, path)); out.push({ path, bytes: st.size, mtime: st.mtimeMs }); }
    }
  };
  for (const root of ROOTS) walk(root);
  return out;
}

/**
 * Whether a target wiki path holds a file with the same bytes as a core file, both mapped to disk through the wiki's mounts (`diskPathIn`);
 * a missing target or a folder is not.
 */
export const sameBytesIn = (roots: WikiRoots) => (path: string, target: string): boolean => {
  const disk = diskPathIn(roots);
  try {
    const [a, b] = [disk(path), disk(target)];
    return statSync(b).isFile() && statSync(b).size === statSync(a).size && readFileSync(b).equals(readFileSync(a));
  } catch {
    return false;
  }
};

const CODE_READ = /content(?: root>)?\/((?:apps|domains|projects|experiments)\/[A-Za-z0-9_./-]*)/g;

/**
 * The core paths code reads, each with the repo that names it: a path after `content/` or `<content root>/` in a tracked file, such as the
 * wiki engine's run store `content/experiments/runs/<component>/` or a duty's `~/.pi/wiki/content/experiments/email-finder/harness/bench.py`.
 * A folder counts from the folder unit down; a bare core root such as `content/apps/` names no file.
 */
export function codeReads(lines: string, repo: string, into = new Map<string, string>()): Map<string, string> {
  for (const m of lines.matchAll(CODE_READ)) {
    const path = posix.normalize(m[1]!).replace(/[./]+$/, "");
    const known = into.get(path);
    if (path.split("/").length >= 2 && !known?.split(", ").includes(repo)) into.set(path, known ? `${known}, ${repo}` : repo);
  }
  return into;
}

/** The lines of a repo's tracked files at HEAD that match `pattern`; git grep exits 1 when nothing matches, which is no error. */
export function gitGrep(repo: string, pattern: string): string {
  try {
    return execFileSync("git", ["-C", repo, "grep", "-I", "-h", "-o", "-E", pattern, "HEAD"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch (error) {
    if ((error as { status?: number }).status === 1) return "";
    throw error;
  }
}

/** The non-page files: what is on disk under the core folders less every path the wiki's index lists, redirect stubs included. */
export const nonPageFiles = (disk: readonly DiskFile[], live: readonly LivePage[]): DiskFile[] => { const indexed = new Set(live.map(page => page.path)); return disk.filter(file => !indexed.has(file.path)); };

/** The leftovers file each agent's Area review reads: page rows, current pages with a leftover part, and leftover files apart. */
export const leftoversOf = (ledger: Ledger) => ({ at: ledger.at, rows: ledger.rows.filter(row => row.verdict === "leftover"),
  parts: ledger.rows.filter(row => row.verdict === "current" && row.leftover_part), files: (ledger.files ?? []).filter(row => row.verdict === "leftover"), files_at: ledger.files_at ?? null });

/** Leftovers per writer and per mover, for the post to the owner and each agent's tidy. */
export const byAgent = (ledger: Ledger, key: "writer" | "mover"): Record<string, { leftovers: number; files: number }> => {
  const out: Record<string, { leftovers: number; files: number }> = {};
  for (const row of ledger.rows) { const one = (out[row[key]] ??= { leftovers: 0, files: 0 }); one.files += 1; if (row.verdict === "leftover") one.leftovers += 1; }
  return out;
};

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return JSON.parse((await res.text()).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " "));
}

/**
 * How far back page change times are read from the wiki's revisions: the oldest read or told time in the ledger, but at most FULL_PASS_DAYS,
 * since a verdict older than that is read again anyway. No ledger reads FULL_PASS_DAYS back.
 */
export function changesSince(ledger: Ledger | undefined, now: number): number {
  const times = (ledger?.rows ?? []).flatMap(row => [row.read_at, row.told_at]).map(ms).filter(Number.isFinite);
  return Math.max(now - FULL_PASS_DAYS * DAY, times.length ? Math.min(...times) : -Infinity);
}

/**
 * Every file under the four core folders, with a stub mark from the page head of each page that names superseded_by. With `since`, a page's
 * `updated` is the later of its front matter `updated` and its newest revision after `since` (wiki-leftovers.ts `editsSince`), because an
 * edit can leave the front matter as it was: on 12-05 domains/devops/sw-factory/how-to/release.html read 14:04:35Z after a 21:27:47Z edit.
 */
export async function livePages(server: string, since?: number): Promise<LivePage[]> {
  const edits = since === undefined ? new Map<string, Edit[]>() : await editsSince(server, since);
  const revised = newestOf(edits);
  const out: LivePage[] = [];
  for (const root of ROOTS) {
    const found = await getJson(`${server}/wiki/api/agent/find?glob=${root}/**`) as { results: { path: string; title?: string; updated?: string; created?: string | null; superseded_by?: string | null }[] };
    for (const hit of found.results) {
      let stub = false;
      if (hit.superseded_by) {
        const head = (await (await fetch(`${server}/wiki/raw/${hit.path}`, { signal: AbortSignal.timeout(60_000) })).text()).slice(0, 2000).split("-->")[0] ?? "";
        stub = head.includes('"moved_to"');
      }
      out.push({ path: hit.path, title: hit.title ?? null, updated: withRevisions(hit.updated ? Date.parse(hit.updated) || undefined : undefined, revised.get(hit.path)), stub, created: hit.created ?? null, superseded_by: hit.superseded_by ?? null });
    }
  }
  return out;
}

const readJson = <T>(file: string): T | undefined => { try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return undefined; } };
const writeAtomic = (file: string, data: unknown): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 1) + "\n"); renameSync(`${file}.tmp`, file); };

/** The sw factory agents, from GET /api/agents, which answers a list; an archived agent runs no tidy. */
async function agentList(server: string): Promise<{ id: string; slug: string; name: string }[]> {
  const got = await getJson(`${server}/api/agents`) as { id: string; name?: string; archived?: boolean }[] | { agents?: { id: string; name?: string; archived?: boolean }[] };
  return (Array.isArray(got) ? got : got.agents ?? []).filter(agent => !agent.archived).map(agent => ({ id: agent.id, slug: agent.id.replace(/^ag_/, ""), name: agent.name ?? "" }));
}

/**
 * The first revision's author, or "unknown (...)" when the page's front matter `created` day is before that revision's day: such a page was
 * first written straight to disk, and its first revision is a later edit by someone else (apps/crawler-v3/fallback-audit-c165.html, created
 * 2026-10-22, version 1 a fact fix by knowledge manager on 2026-11-20). writerSlug reads the "unknown (...)" form as "unknown".
 */
export function firstWriter(first: { author?: string; ts?: string } | undefined, created: string | null | undefined): string | null {
  const day = first?.ts?.slice(0, 10);
  const createdDay = /^\d{4}-\d{2}-\d{2}/.exec(created ?? "")?.[0];
  if (createdDay && day && createdDay < day) return `unknown (created ${createdDay}, before its first revision on ${day} by ${first?.author ?? "no author"})`;
  return first?.author ?? null;
}

/**
 * When a page was first written: its first revision's time, or its front matter `created` day when that day is before the first revision's
 * day, as `firstWriter` reads such a page. The history call plan already makes for the writer gives it, so a new page costs no extra call.
 */
export function createdAt(first: { ts?: string } | undefined, created: string | null | undefined): string | null {
  const day = first?.ts?.slice(0, 10);
  const createdDay = /^\d{4}-\d{2}-\d{2}/.exec(created ?? "")?.[0];
  if (createdDay && (!day || createdDay < day)) return `${createdDay}T00:00:00.000Z`;
  return first?.ts ?? null;
}

async function history(server: string, path: string, created: string | null | undefined): Promise<{ writer_raw: string | null; first_summary: string | null; last_change: string | null; revisions: number; created_at: string | null }> {
  try {
    const got = await getJson(`${server}/wiki/api/agent/history?path=${encodeURIComponent(path)}`) as { revisions?: { version: number; author?: string; ts?: string; summary?: string }[] };
    const revs = [...got.revisions ?? []].sort((a, b) => a.version - b.version);
    return { writer_raw: firstWriter(revs[0], created), first_summary: revs[0]?.summary?.slice(0, 200) ?? null, last_change: revs.at(-1)?.ts ?? null, revisions: revs.length, created_at: createdAt(revs[0], created) };
  } catch {
    return { writer_raw: null, first_summary: null, last_change: null, revisions: 0, created_at: null };
  }
}

if (isMain(import.meta.url)) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: "string" }, server: { type: "string" }, leftovers: { type: "string" }, content: { type: "string" }, by: { type: "string" } } });
  const dir = values.dir ?? "/home/sieun/work/c283-core-wiki";
  const server = values.server ?? "http://127.0.0.1:5184";
  const leftoversFile = values.leftovers ?? "/home/sieun/.pi/agent/chat/agents/ag_agent-factory/wiki-leftovers.json";
  const ledgerFile = join(dir, "audit", "rows.json");
  const ledger = readJson<Ledger>(ledgerFile);
  const wikiConfig = readJson<{ contentRoot?: string; repos?: Record<string, string> }>(join(homedir(), ".config/sieun-pi/wiki.json"));
  const contentRoot = values.content ?? wikiConfig?.contentRoot ?? join(homedir(), ".pi/wiki/content");
  const roots: WikiRoots = { contentRoot, mounts: wikiRoots()?.mounts ?? {} };
  // The repos whose tracked files may read a core file.
  const repos = Object.values(wikiConfig?.repos ?? {});
  const [mode, roundArg] = positionals;
  /** The ledger with every non-page file judged again from today's disk list and the pages' text, and the leftovers file written from it. */
  const withFiles = async (base: Ledger, live: LivePage[], agents: ReadonlySet<string>): Promise<Ledger> => {
    const at = new Date().toISOString();
    const rowOf = new Map(base.rows.map(row => [row.path, row]));
    const pages: SourcePage[] = live.filter(page => !page.stub).map(page => ({ path: page.path, text: readFileSync(join(contentRoot, page.path), "utf8"),
      verdict: rowOf.get(page.path)?.verdict ?? "current", mover: rowOf.get(page.path)?.mover ?? "", to: rowOf.get(page.path)?.move_to?.path?.endsWith(".html") ? rowOf.get(page.path)!.move_to!.path : null }));
    for (const stub of live.filter(page => page.stub)) {
      const to = /"moved_to"\s*:\s*"([^"]+)"/.exec(readFileSync(join(contentRoot, stub.path), "utf8").slice(0, 2000))?.[1];
      if (!to || CORE_PATH.test(to)) continue;
      const res = await fetch(`${server}/wiki/raw/${to}`, { signal: AbortSignal.timeout(60_000) });
      if (res.ok) pages.push({ path: stub.path, text: await res.text(), verdict: "moved", mover: /^agents\/([^/]+)\//.exec(to)?.[1] ?? "", to });
    }
    const claims = readClaims(dir);
    const code = new Map<string, string>();
    for (const repo of repos) codeReads(gitGrep(repo, "content( root>)?/(apps|domains|projects|experiments)/[A-Za-z0-9_./-]*"), posix.basename(repo), code);
    const readCode = (path: string): string | undefined => { try { return readFileSync(join(contentRoot, path), "utf8"); } catch { return undefined; } };
    return { ...base, files: judgeFiles(nonPageFiles(walkCore(contentRoot), live), pages, claims, agents, base.files, at, code, readCode, sameBytesIn(roots)), files_at: at };
  };
  /** Every listed run of each agent's Area review with the rows its output handed over (`withToldAt`); a run whose output is gone hands none. */
  const reviewRuns = async (list: readonly { id: string; slug: string }[]): Promise<ReviewRun[]> => (await Promise.all(list.map(async agent => {
    const got = await getJson(`${server}/api/agents/${encodeURIComponent(agent.id)}/duties`) as { duties?: { duty?: { name?: string }; runs?: { at: number; detail?: string }[] }[] };
    const prefix = `${agent.id}:`;
    return (got.duties?.find(one => one.duty?.name?.trim().toLowerCase() === "area review")?.runs ?? []).map((run): ReviewRun => {
      const output = run.detail ? readJson<{ flagged?: { kind?: string; sig?: string }[] }>(run.detail) : undefined;
      const handed = new Set((output?.flagged ?? []).flatMap(flag => HANDED_KINDS.has(flag.kind ?? "") && flag.sig?.startsWith(prefix) ? [flag.sig.slice(prefix.length)] : []));
      return { mover: agent.slug, at: run.at, handed };
    });
  }))).flat();
  const since = changesSince(ledger, Date.now());
  if (mode === "plan") {
    const live = await livePages(server, since);
    const paths = planPaths(ledger, live);
    const agents = (await agentList(server)).map(agent => ({ ...agent, brief: `agents/${agent.slug}/brief.md` }));
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "");
    const round = join(dir, "rounds", stamp);
    const metaOf = new Map(live.map(page => [page.path, page]));
    const checks = factsToCheck(ledger);
    const chunks = chunkPaths(paths);
    const at = new Date().toISOString();
    // A page first written within NEW_HOURS gets `new: true`, and its reader names `covered_by`; plan.json keeps their created times for merge.
    const fresh: Record<string, string> = {};
    for (const [i, chunk] of chunks.entries()) {
      const id = String(i).padStart(3, "0");
      const rowOf = async (path: string) => {
        const one = { path, title: metaOf.get(path)?.title ?? null, ...(await history(server, path, metaOf.get(path)?.created)) };
        const isNew = isPage(path) && Date.parse(at) - ms(one.created_at) <= NEW_HOURS * HOUR;
        if (isNew) fresh[path] = one.created_at!;
        // A page that should hold a row's open facts names them, and its reader answers each found or missing (core-wiki-reader.md).
        return { ...one, new: isNew, ...checks.has(path) ? { check_facts: checks.get(path)! } : {} };
      };
      writeAtomic(join(round, "chunks", `${id}.json`), { chunk: id, unit: chunk.unit, agents, pages: await Promise.all(chunk.pages.map(rowOf)), data_files: await Promise.all(chunk.data.map(rowOf)) });
    }
    writeAtomic(join(round, "plan.json"), { at, planned: paths, chunks: chunks.length, new_pages: fresh });
    process.stdout.write(`${round}\n${chunks.length} chunks, ${paths.length} files, ${Object.keys(fresh).length} new pages\n`);
  } else if (mode === "merge") {
    if (!roundArg) { process.stderr.write("core-wiki: merge needs the round folder\n"); process.exit(2); }
    const plan = readJson<{ at: string; planned: string[]; new_pages?: Record<string, string> }>(join(roundArg, "plan.json"));
    if (!plan) { process.stderr.write(`core-wiki: no plan.json in ${roundArg}\n`); process.exit(2); }
    const rowsDir = join(roundArg, "rows");
    const read = readdirSync(rowsDir).filter(name => name.endsWith(".json")).flatMap(name => readJson<{ rows?: ReadRow[] }>(join(rowsDir, name))?.rows ?? []);
    const list = await agentList(server);
    const agents = new Set(list.map(agent => agent.slug));
    if (!agents.size) { process.stderr.write("core-wiki: the agent list came back empty\n"); process.exit(1); }
    const live = await livePages(server, since);
    const kept = withFactsKept(ledger, ledger?.round?.dir ? readJson<Ledger>(join(ledger.round.dir, "rows.json")) : undefined);
    const merged = mergeRound(kept.ledger, read, plan.planned, live, new Date().toISOString(), roundArg, agents, readClaims(dir), plan.new_pages ?? {}, plan.at);
    const next = withToldAt(await withFiles({ ...merged, round: { ...merged.round!, facts_restored: kept.restored } }, live, agents), await reviewRuns(list));
    writeAtomic(join(roundArg, "rows.json"), next);
    writeAtomic(ledgerFile, next);
    writeAtomic(join(dir, "audit", "by-agent.json"), { at: next.at, writers: byAgent(next, "writer"), movers: byAgent(next, "mover") });
    writeAtomic(leftoversFile, leftoversOf(next));
    process.stdout.write(`${next.rows.length} rows, ${next.rows.filter(row => row.verdict === "leftover").length} leftovers, ${next.rows.filter(row => row.covered_by).length} of them new pages beside an older page, ${next.round!.missing.length} planned paths with no row\n`);
    process.stdout.write(`${next.files!.length} files, ${next.files!.filter(row => row.verdict === "leftover").length} leftover files\n`);
    if (next.round!.missing.length) process.stdout.write(`${next.round!.missing.join("\n")}\n`);
    for (const one of next.round!.facts_closed ?? []) process.stdout.write(`facts closed: ${one.path} (${one.answers.map(answer => answer.answer).join(", ")})\n`);
    for (const one of kept.restored) process.stdout.write(`facts restored: ${one.path} lost ${one.facts.length} open facts since the last merge with no answer\n`);
  } else if (mode === "answer") {
    // `answer <path> <drops.json>`: a mover's report dropped facts of a row, each `{fact: <number from 1 or text>, why}`, with --by naming the mover.
    const dropsFile = positionals[2];
    if (!ledger || !roundArg || !dropsFile) { process.stderr.write("core-wiki: answer needs the ledger, the row's path and a drops file\n"); process.exit(2); }
    const row = ledger.rows.find(one => one.path === roundArg);
    const next = answerFacts(ledger, roundArg, readJson<{ fact: number | string; why: string }[]>(dropsFile) ?? [], values.by ?? row?.mover ?? "", new Date().toISOString());
    writeAtomic(ledgerFile, next);
    writeAtomic(leftoversFile, leftoversOf(next));
    const after = next.rows.find(one => one.path === roundArg)!;
    process.stdout.write(`${roundArg}: ${openFacts(after).length} of ${after.keep_facts!.facts.length} facts still wait for an answer\n`);
  } else if (mode === "files") {
    if (!ledger) { process.stderr.write(`core-wiki: no ledger at ${ledgerFile}\n`); process.exit(2); }
    const list = await agentList(server);
    const agents = new Set(list.map(agent => agent.slug));
    if (!agents.size) { process.stderr.write("core-wiki: the agent list came back empty\n"); process.exit(1); }
    const next = withToldAt(await withFiles(ledger, await livePages(server, since), agents), await reviewRuns(list));
    writeAtomic(ledgerFile, next);
    writeAtomic(leftoversFile, leftoversOf(next));
    process.stdout.write(`${next.files!.length} files, ${next.files!.filter(row => row.verdict === "leftover").length} leftover files\n`);
  } else {
    let live: LivePage[] | undefined;
    try { live = await livePages(server, since); } catch { live = undefined; }
    let disk: DiskFile[] | undefined;
    try { disk = walkCore(contentRoot); } catch { disk = undefined; }
    const json = JSON.stringify(coreLights(ledger, live, Date.now(), disk), null, 1) + "\n";
    if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
    else process.stdout.write(json);
  }
}
