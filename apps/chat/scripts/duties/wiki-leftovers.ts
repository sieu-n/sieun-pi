/**
 * The core wiki pages an agent wrote that agent factory's audit marks as leftovers, for that agent's Area review (area-review.ts). The
 * owner, c283 (#dev-api-portal p101, mx9cf0s5, 12-05): "make each Agent be responsible of keeping the wiki clean. the core wiki MUST be super
 * clean no agent-artifacts" and "make sure each agent has a duty setup to tidy up (“dreaming”) their relevant wiki files". His shot showed
 * apps/api-portal holding a survey, a design study and a question page next to its architecture pages.
 *
 * The core wiki is apps/, domains/, projects/ and experiments/. Agent factory's d13 reads every core page each day and writes its leftover
 * rows to LEFTOVERS_FILE as `{ at, rows }`, each row with the page's `path`, its `writer` (the agent's slug, or "agent", "prime" or
 * "unknown"), its `mover`, `why` and `move_to`. The mover is the writer when a live sw factory agent wrote the page, else the agent that owns
 * the page's folder, else "unassigned", which d13's own job moves: most leftovers came from old sessions that named no agent, and the owner
 * asked for each agent to tidy "their relevant wiki files". The review of an agent gets the rows it moves whose page still stands in the core wiki, read once from the wiki's find route
 * (`livePaths`), so a page the agent moved yesterday drops off before d13's next pass. An agent with no such row reads nothing extra.
 * A page the agent wrote that moved out of the core wiki since 12-04, by any job, comes back once as an item that asks only for the line
 * that made it write there, and the files others wrote in folders it owns come back in one item that asks for each folder's rule (`movedOutReview`).
 * Knowledge manager's d3 "Wiki tidiness" acts only on a row the writer left in place for a day, so the two never move one page.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";
import { mountRootOf, type WikiRoots } from "../../../wiki/src/lib/server/mount-root.ts";

/**
 * Facts on a leftover that still hold and sit on no current core page, with the core page that should hold them and the heading there, or
 * null for a new section (core-wiki-reader.md). `section_cut` says why merge dropped a section that a leftover part of that page cuts.
 */
export interface KeepFacts { facts: string[]; page: string; section?: string | null; section_cut?: string }
/** Where on its page a row's facts go, as the item says it: under the reader's section, or away from the section a part of that page cuts. */
export const factsPlace = (keep: KeepFacts): string =>
  keep.section?.trim() ? ` under its section "${keep.section.trim()}"` : keep.section_cut ? ` (not in the section d13 first named: ${keep.section_cut})` : "";
/**
 * One answer for one fact of a row's `keep_facts`, by its text. A d13 reader of the facts' page writes "found" (core-wiki.ts `mergeRound`).
 * The mover's report writes "dropped" with one line why, which d13's job records with `core-wiki.ts answer` (`answerFacts`). The mover's
 * own word that it placed a fact is no answer: on 12-06 Crawler guy's edit of apps/crawler-v3/identity-quota.html closed its target-10k row
 * while its fact stood on no page.
 */
export type FactAnswer = { fact: string; answer: "found"; page: string; at: string } | { fact: string; answer: "dropped"; why: string; by: string; at: string };
/** The answers a row's facts got, and when its last open fact got one (core-wiki.ts `mergeRound`). */
export interface FactsAnswered { facts_answers?: readonly FactAnswer[] | null; facts_closed_at?: string | null }
export interface LeftoverRow extends FactsAnswered {
  path: string; writer: string; mover?: string; why?: string; move_to?: { where?: string; path?: string } | null; verdict?: string;
  keep_facts?: KeepFacts | null; told_at?: string | null; cause_hint?: string | null;
  /** When d13's reader read the page, which is when its round was planned (core-wiki.ts `mergeRound`). */
  read_at?: string | null;
}
/** One revision of a core page from the wiki's changes feed: when, and by which agent, the author's name before its session in brackets. */
export interface Edit { at: number; by: string }
/** Each core page's revisions after a time, oldest first (`editsSince`). */
export type Edits = ReadonlyMap<string, readonly Edit[]>;
/**
 * The core pages that stand now, each with its last change in ms when the wiki gives it, and with `edits` the revisions that name their
 * author (`livePaths`). A plain set of paths knows no change times, and a map with no `edits` knows no authors.
 */
export type LiveCore = ReadonlySet<string> | (ReadonlyMap<string, number | undefined> & { readonly edits?: Edits });

/** "devops-guy (6fad56ba-...:12)" is devops-guy, as core-wiki.ts `writerSlug` reads an author. */
export const authorSlug = (author: string | null | undefined): string => author?.trim().split(/\s+\(/)[0]?.trim() || "unknown";

/** When the row's facts were last asked for: the later of the review that handed it (`told_at`) and d13's read, or undefined when neither is set. */
const askedAt = (row: Pick<LeftoverRow, "told_at" | "read_at">): number | undefined => {
  const times = [row.told_at, row.read_at].map(at => (at ? Date.parse(at) : NaN)).filter(Number.isFinite);
  return times.length ? Math.max(...times) : undefined;
};

/** Whether a fact has its answer: a reader found it, or its mover dropped it with a reason. */
const answered = (fact: string, answers: readonly FactAnswer[] | null | undefined): boolean =>
  !!answers?.some(one => one.fact === fact && (one.answer === "found" || !!one.why?.trim()));

/** The facts of a row that wait for an answer (`FactAnswer`). */
export const openFacts = (row: Pick<LeftoverRow, "keep_facts" | "facts_answers">): string[] =>
  row.keep_facts?.page ? (row.keep_facts.facts ?? []).filter(fact => !answered(fact, row.facts_answers)) : [];

/**
 * Whether a row's facts still wait for their page: some fact has no answer, neither "found" by a d13 reader of that page nor "dropped" with
 * a reason in its mover's report. No edit closes one, by the mover or anyone else. Until 12-06 an edit by the mover after the row was handed
 * closed it, and Crawler guy's cut of a part of apps/crawler-v3/identity-quota.html closed its target-10k row with the fact on no page; before
 * that, any change closed it, and wiki-dream stamps closed 7 of 39 moved pages' rows.
 */
export const factsOpen = (row: Pick<LeftoverRow, "keep_facts" | "facts_answers">): boolean => openFacts(row).length > 0;

/** Whether a page changed after a row's read: its change time in `live` is later than `readAt`. A set of paths or no read time says no. */
export const changedSinceRead = (path: string, readAt: string | null | undefined, live: LiveCore | undefined): boolean => {
  const updated = live instanceof Map ? live.get(path) : undefined;
  return updated !== undefined && !!readAt && updated > Date.parse(readAt);
};

/** Whether `by` changed a page after `at`, read from the revisions of `live`. */
const editedBy = (path: string, by: string, at: string | null | undefined, live: LiveCore | undefined): boolean => {
  const since = at ? Date.parse(at) : NaN;
  const edits = live instanceof Map ? (live as { edits?: Edits }).edits?.get(path) : undefined;
  return Number.isFinite(since) && !!edits?.some(edit => edit.by === by && edit.at > since);
};
interface Flag { kind: string; sig: string; excerpt: string; color?: "red" }

export const CORE_FOLDERS = ["apps", "domains", "projects", "experiments"] as const;
/** Where d13 writes the leftover rows; LEFTOVERS_FILE overrides it for a test. */
export const leftoversFile = (): string =>
  process.env.LEFTOVERS_FILE ?? join(process.env.APPS_CHAT_DATA_DIR ?? join(homedir(), ".pi/agent/chat"), "agents/ag_agent-factory/wiki-leftovers.json");

/** The leftover rows of the file, or none when it is missing; a row with a verdict other than "leftover" is left out. */
export function readLeftovers(file = leftoversFile()): LeftoverRow[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { rows?: unknown } | unknown[];
  const rows = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { rows?: unknown }).rows) ? (parsed as { rows: unknown[] }).rows : [];
  return rows.filter((row): row is LeftoverRow => typeof (row as LeftoverRow)?.path === "string" && typeof (row as LeftoverRow)?.writer === "string" &&
    ((row as LeftoverRow).verdict ?? "leftover") === "leftover");
}

/** d13's leftover non-page files (core-wiki.ts `judgeFiles`): an image, a .jsonl or a script under a core folder that no current page names. */
export interface LeftoverFile { path: string; writer?: string; mover?: string; bytes?: number; move_to?: { where?: string; path?: string } | null }
/** A file row's move_to `where` when its target already holds a file with the same bytes, read on disk: the core copy is deleted, since a move answers 409. */
export const SAME_BYTES = "delete, the target holds the same bytes";

/** A current page with a part a reader judged a leftover, such as a dated review or one day's numbers (core-wiki.ts `leftover_part`). */
export interface LeftoverPart extends FactsAnswered {
  path: string; leftover_part: string; mover?: string; why?: string; keep_facts?: KeepFacts | null; read_at?: string | null;
  /** The page's first writer, which d13 names a row by, and the reader's sentence on what put the part there (core-wiki-reader.md). */
  writer?: string; cause_hint?: string | null;
}

/**
 * The current pages with a leftover part, from the file's `parts` list, or none when it is missing. Until 12-05 no review read the list:
 * CRM developer VP's apps/admin/index.html kept its leftover part through its review (c283).
 */
export function readLeftoverParts(file = leftoversFile()): LeftoverPart[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { parts?: unknown };
  return (Array.isArray(parsed?.parts) ? parsed.parts : []).filter((row): row is LeftoverPart =>
    typeof (row as LeftoverPart)?.path === "string" && typeof (row as LeftoverPart)?.leftover_part === "string" && !!(row as LeftoverPart).leftover_part.trim());
}

/** The leftover files of the file's `files` list, or none when the file or the list is missing. */
export function readLeftoverFiles(file = leftoversFile()): LeftoverFile[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { files?: unknown };
  return (Array.isArray(parsed?.files) ? parsed.files : []).filter((row): row is LeftoverFile => typeof (row as LeftoverFile)?.path === "string");
}

/**
 * Each core page's revisions that the wiki's changes feed lists after `since`, oldest first, with their authors. A page's front matter
 * `updated` is what its writer stamped, and an edit can leave it as it was: on 12-05 d13's own job cut the leftover part of
 * domains/devops/sw-factory/how-to/release.html at 21:27:47Z as version 55, and its `updated` still read 14:04:35Z. It throws when the feed
 * does not answer.
 */
export async function editsSince(server: string, since: number, get: typeof fetch = fetch): Promise<Map<string, Edit[]>> {
  const found = await Promise.all(CORE_FOLDERS.map(async folder => {
    const res = await get(`${server}/wiki/api/agent/changes?since=${encodeURIComponent(new Date(since).toISOString())}&path=${folder}/`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`changes ${folder} answered ${res.status}`);
    return ((await res.json()) as { changes?: { path?: string; ts?: string; author?: string | null }[] }).changes ?? [];
  }));
  const out = new Map<string, Edit[]>();
  for (const change of found.flat()) {
    const at = Date.parse(change.ts ?? "");
    if (change.path && Number.isFinite(at)) out.set(change.path, [...out.get(change.path) ?? [], { at, by: authorSlug(change.author) }]);
  }
  for (const list of out.values()) list.sort((x, y) => x.at - y.at);
  return out;
}

/** The newest revision time of each page in `edits`. */
export const newestOf = (edits: Edits): Map<string, number> => new Map([...edits].map(([path, list]) => [path, Math.max(...list.map(edit => edit.at))]));

/** The newest revision time of each core page that the wiki's changes feed lists after `since` (`editsSince`). */
export async function revisedSince(server: string, since: number, get: typeof fetch = fetch): Promise<Map<string, number>> {
  return newestOf(await editsSince(server, since, get));
}

/** Each page's change time: the later of its front matter `updated` and its newest revision (`revisedSince`). */
export const withRevisions = (updated: number | undefined, revised: number | undefined): number | undefined =>
  updated === undefined ? revised : revised === undefined ? updated : Math.max(updated, revised);

/**
 * The core pages that stand now: every page the wiki's find route lists under a core folder, less the short page a move leaves at the old
 * path, which carries `superseded_by` and no status (apps/wiki wiki-write.ts `redirectPage`). With `since`, each page's change time takes
 * its newest revision after `since` too, and `edits` holds those revisions with their authors (`editsSince`). Undefined when the wiki does
 * not answer.
 */
export async function livePaths(server: string, get: typeof fetch = fetch, since?: number): Promise<(Map<string, number | undefined> & { edits: Edits }) | undefined> {
  try {
    const edits = since === undefined ? new Map<string, Edit[]>() : await editsSince(server, since, get);
    const revised = newestOf(edits);
    const found = await Promise.all(CORE_FOLDERS.map(async folder => {
      const res = await get(`${server}/wiki/api/agent/find?glob=${encodeURIComponent(`${folder}/**`)}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`find ${folder} answered ${res.status}`);
      return ((await res.json()) as { results?: { path: string; status?: string | null; superseded_by?: string | null; updated?: string | null }[] }).results ?? [];
    }));
    return Object.assign(new Map(found.flat().filter(page => !(page.superseded_by && !page.status))
      .map(page => [page.path, withRevisions(page.updated && !Number.isNaN(Date.parse(page.updated)) ? Date.parse(page.updated) : undefined, revised.get(page.path))] as const)), { edits });
  } catch {
    return undefined;
  }
}

/** The sentence an item carries when its page changed after d13 read it: the change may be its fix, so the agent reads the page first. */
export const READ_FIRST = (page: string, skip: string): string =>
  `${page} changed after agent factory's audit read it, so read it first and skip ${skip}. `;

/** Whether a page in `live` changed after `at` in ms. A set of paths or no time says no. */
const changedAfter = (path: string, at: number | undefined, live: LiveCore | undefined): boolean => {
  const updated = live instanceof Map ? live.get(path) : undefined;
  return updated !== undefined && at !== undefined && updated > at;
};

/**
 * What to do with one leftover: fold it into the current page the audit names and then move it, or move it to the audit's target, else
 * to a page of the same name in the agent's own folder. `readFirst` is true when the item opens with READ_FIRST.
 */
function stepOf(row: LeftoverRow, slug: string, live: LiveCore | undefined): { step: string; readFirst: boolean } {
  const keep = factsOpen(row) ? { ...row.keep_facts!, facts: openFacts(row) } : undefined;
  // A page the agent changed after the read may hold no leftover any more, as search product's creator-payouts/index.html after its own cut
  // on 12-04 at 22:15Z, and facts whose page changed after the read may stand there already. Both are still handed (12-06).
  const pageNote = live?.has(row.path) && editedBy(row.path, slug, row.read_at, live) ? `You changed ${row.path} after agent factory's audit read it, so read it first and skip this item when it holds no leftover any more. ` : "";
  const factsNote = keep && changedAfter(keep.page, askedAt(row), live) ? READ_FIRST(keep.page, "each fact below that already stands there") : "";
  const done = (step: string) => ({ step: `${pageNote}${factsNote}${step}`, readFirst: !!(pageNote || factsNote) });
  // A reader lists every fact it found on no current page, also code facts the page named in passing, so the mover decides which to keep.
  const facts = keep ? `Put on ${keep.page}${factsPlace(keep)} first each of these facts that a reader of that page would miss, starting the page when it does not exist, ` +
    `and drop the rest with one line why in your report: ${keep.facts.join("; ")}. ` : "";
  // The cause step follows this text in the item (`causeStep`): on 12-06 knowledge manager's item for apps/crawler-v3/fallback-audit-c165.html
  // ended here with "these facts are all that is left to do", and no item asked what made it publish the audit in apps/crawler-v3.
  if (keep && live && !live.has(row.path)) return done(`${facts}The page already left the core wiki.`);
  // An index page takes its folder's name, so it never lands on the notes folder's own index (Crawler guy's evidence/index.html, 12-05).
  const parts = row.path.split("/");
  const own = `agents/${slug}/notes/${parts.at(-1) === "index.html" && parts.length > 2 ? `${parts.at(-2)}.html` : parts.at(-1)}`;
  // A new page beside the older page that covers its subject (core-wiki.ts BESIDE_KIND) keeps its old path as a pointer to that page.
  if (/^supersede/i.test(row.move_to?.where ?? "") && row.move_to?.path) {
    return done(`Put each fact of it that ${row.move_to.path} lacks on that page as a section, also when that page is long, ` +
      `then supersede it to that page with POST /wiki/api/agent/supersede {path: "${row.path}", by: "${row.move_to.path}", author: "${slug}"}.`);
  }
  const fold = /^fold/i.test(row.move_to?.where ?? "") ? row.move_to?.path : undefined;
  const to = (fold ? undefined : row.move_to?.path) ?? own;
  // The move call takes every kind of file (apps/wiki wiki-write.ts `movePage`), and for a data file it repoints the pages that name it.
  const move = `move it to ${to}`;
  const rest = keep ? `Then ${move.replace(/^move it/, "move the rest")}.` : fold ? `Fold what is still true into ${fold}, then ${move}.` : `${move[0]!.toUpperCase()}${move.slice(1)}.`;
  return done(`${facts}${rest}`);
}

/** The line on files, which the tidy carries when the agent has a leftover file: an image or a data file moves with the same call. */
export const FILE_LINE =
  ` Move each file a wiki_leftover_files item names to its move_to with the same call: it keeps its bytes and repoints every current page that names it, ` +
  `and a 409 names a page that shows it in a form the move cannot repoint, such as a CSS url(), so fix that page and move again. ` +
  `An item that says its target holds the same bytes, or a file with nothing in it to keep, asks for that delete instead of a move, since the move answers 409 when its target exists. ` +
  `A delete that answers 409 lists in \`pages\` each current page that still names the file, so point each at the kept copy first and delete again.`;

/** The two lines on the tidy, which the review's area_review item carries only when the agent has a leftover. */
export const TIDY_LINES = (slug: string): string =>
  ` Tidy your core wiki pages: read each wiki_leftover page, move a one-off study, survey, answer or report to your own folder agents/${slug}/ ` +
  `with POST /wiki/api/agent/move {path, to, author: "${slug}"}, which moves a data file too (a page's old path keeps a redirect, and a data file's links are repointed), and fold what is still true into the current page of that app or domain. ` +
  `For a page you wrote, find the line in your brief, memory or skill that made you write it in the core wiki and fix it, so your next job puts such a page in your own folder. ` +
  `For a page another session wrote in a folder you own, find the rule for that folder in your brief, memory or skill that let it land there, or add one, as its item says. ` +
  `When an item names facts to keep, put on the page it names each fact a reader of that page would miss, drop the rest with one line why, then move the rest of the page; ` +
  `the item stays on your list until agent factory's audit reads each placed fact on that page, so your edit alone closes nothing, and your report names each fact you drop with one line why. ` +
  // On 12-06 API portal parked 16 images its notes already held in notes/dupes/, since the delete then refused binary files.
  `Remove a file only with DELETE /wiki/api/agent/page?path=<path>&author=${slug}&summary=<one line why>, or wiki.delete(path, summary) in Python, ` +
  `which keeps its bytes in the trash with a revision; never remove it on disk and never park it in a notes folder.`;

/** Whether the agent moves the row: its mover, or for a row from before the mover field, its writer. */
export const movedBy = (row: LeftoverRow, agent: { id: string; slug: string }): boolean => [agent.slug, agent.id].includes(row.mover ?? row.writer);

/** Whether the agent wrote a row's page, by the writer d13 or the page's first revision names. */
const wroteIt = (writer: string | undefined, agent: { id: string; slug: string }): boolean => !!writer && [agent.slug, agent.id].includes(writer);

/**
 * The step that ends an item on a page or part the agent tidies: find and fix the line that put it in the core wiki, with the reader's
 * `cause_hint`. For a page the agent wrote, the line is in its own brief, memory or skill. For one another session or an unknown writer put
 * in a folder the agent owns, it is that folder's rule. On 12-06 contact finder's brief still told it to keep projects/contact-engine-cascade/
 * current, the line its row's cause_hint named, and no item asked, since another session wrote the page; agent factory cut 21 dated parts
 * and kept the 2 memory entries that asked for such counts, since a part's item asked only for the cut.
 */
export function causeStep(agent: { id: string; slug: string }, writer: string | undefined, path: string, hint: string | null | undefined, what: "page" | "part"): string {
  const found = hint?.trim() ? ` Agent factory's audit found: ${hint.trim().replace(/\.$/, "").slice(0, 300)}.` : "";
  if (wroteIt(writer, agent)) {
    return ` Then find the line in your brief, memory or skill that made you write ${what === "part" ? "this part on the page" : "it in the core wiki"} and fix it, ` +
      `so your next job keeps such text in your own folder agents/${agent.slug}/${what === "part" ? "; when the page's history shows another writer added the part, name it in your report" : ""}.${found}`;
  }
  return ` You did not write ${what === "part" ? "this page" : "it"}, so find the rule for ${posix.dirname(path)}/, a folder you own, in your brief, memory or skill that let ` +
    `${what === "part" ? "such a part" : "it"} land there, or add one, and fix it; say in your report when no line of yours could stop it.${found}`;
}

/**
 * The review's part on leftovers: the `wiki_leftovers` count of pages and the `wiki_leftover_files` count of files and, when either is above
 * 0, one red `wiki_tidy` item that reaches the job's brief (duty.ts `parseRed`), one `wiki_leftover` item per page and one
 * `wiki_leftover_files` item per folder of files. `live` undefined means the wiki did not answer: every row counts, and the red item says
 * so. `fileStands` says whether a file is still on disk. An agent with no row gets no key and no item. `wiki_items_changed_since_read`
 * counts the items handed with a note to read the page first, because their page changed after d13 read it (READ_FIRST); it moves no light (c133).
 */
export function leftoverReview(agent: { id: string; slug: string }, rows: readonly LeftoverRow[], live: LiveCore | undefined, files: readonly LeftoverFile[] = [],
  fileStands: (path: string) => boolean = () => true, parts: readonly LeftoverPart[] = []): { metrics: Record<string, number>; flagged: Flag[]; tidyLines: string } {
  const mine = rows.filter(row => movedBy(row, agent));
  // A row whose facts wait for their page stays open after the page itself left the core wiki.
  const standing = live ? mine.filter(row => live.has(row.path) || factsOpen(row)) : mine;
  const myFiles = files.filter(file => [agent.slug, agent.id].includes(file.mover ?? "") && fileStands(file.path));
  // A part is the agent's to cut when its row names it as mover and its page still stands; with no live list every part counts.
  const partsStanding = parts.filter(part => [agent.slug, agent.id].includes(part.mover ?? "") && (!live || live.has(part.path)));
  // A part whose page changed after d13 read it is still handed, with a note to read the page first: the change may be its fix, or only a
  // stamp. On 12-06 a skip on any change hid vent's apps/vent/walkthrough.html part behind a wiki-dream stamp, and about 10 of devops guy's
  // 17 skipped parts still stood; the same day 21 parts handed to agent factory had been cut by d13's own job minutes after the read.
  const myParts = partsStanding.map(part => ({ part, changed: changedSinceRead(part.path, part.read_at, live),
    factsChanged: factsOpen(part) && changedSinceRead(part.keep_facts!.page, part.read_at, live) }));
  const steps = new Map(standing.map(row => [row.path, stepOf(row, agent.slug, live)]));
  const readFirst = [...steps.values()].filter(step => step.readFirst).length + myParts.filter(one => one.changed || one.factsChanged).length;
  const readFirstMetric: Record<string, number> = readFirst ? { wiki_items_changed_since_read: readFirst } : {};
  if (!mine.length && !myFiles.length && !myParts.length) return { metrics: {}, flagged: [], tidyLines: "" };
  const total = standing.length + myFiles.length + myParts.length;
  const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
  const what = [standing.length ? count(standing.length, "page") : "", myFiles.length ? count(myFiles.length, "file") : "", myParts.length ? count(myParts.length, "part") : ""]
    .filter(Boolean).join(" and ");
  const named = [standing.length ? "the wiki_leftover items" : "", myFiles.length ? "the wiki_leftover_files items" : "", myParts.length ? "the wiki_leftover_part items" : ""]
    .filter(Boolean).join(" and ");
  const folders = new Map<string, LeftoverFile[]>();
  for (const file of myFiles) {
    const key = `${posix.dirname(file.path)}\n${file.move_to?.path ? posix.dirname(file.move_to.path) : `agents/${agent.slug}/notes`}${file.move_to?.where === SAME_BYTES ? "\ndelete" : ""}`;
    folders.set(key, [...folders.get(key) ?? [], file]);
  }
  return {
    metrics: { ...mine.length ? { wiki_leftovers: standing.length } : {}, ...myFiles.length ? { wiki_leftover_files: myFiles.length } : {}, ...myParts.length ? { wiki_leftover_parts: myParts.length } : {}, ...readFirstMetric },
    tidyLines: total ? TIDY_LINES(agent.slug) + (myFiles.length ? FILE_LINE : "") : "",
    flagged: total ? [
      {
        kind: "wiki_tidy", color: "red" as const, sig: `${agent.id}:wiki_tidy`,
        excerpt: `${what.replace(/^(\d+) /, "$1 core wiki ")} you wrote or own ${total === 1 ? "is a leftover" : "are leftovers"} by agent factory's audit` +
          `${live || !standing.length ? "" : " (the wiki did not answer, so some may be moved already)"}: tidy each as the area_review item says; ${named} name them.`,
      },
      ...standing.map((row): Flag => ({
        kind: "wiki_leftover", sig: `${agent.id}:leftover:${row.path}`,
        excerpt: `${row.path}${row.why ? `: ${row.why.replace(/\.$/, "")}` : ""} (${[agent.slug, agent.id].includes(row.writer) ? "you wrote it" : `${row.writer} wrote it in a folder you own`}). ${steps.get(row.path)!.step}` +
          causeStep(agent, row.writer, row.path, row.cause_hint, "page"),
      })),
      ...[...folders].map(([key, list]): Flag => {
        const [from, to, del] = key.split("\n") as [string, string, string?];
        const head = `${from}/: ${count(list.length, "file")} no current page names (${Math.round(list.reduce((sum, file) => sum + (file.bytes ?? 0), 0) / 1e5) / 10} MB), such as ${posix.basename(list[0]!.path)}. `;
        return del ? {
          kind: "wiki_leftover_files", sig: `${agent.id}:leftover_files:${from}:delete`,
          excerpt: `${head}${to}/ already holds each under the same name with the same bytes, so do not move them: point each current page that names one at its copy, ` +
            `then delete it with DELETE /wiki/api/agent/page?path=<path>&author=${agent.slug}&summary=<one line why>, or wiki.delete(path, summary); ` +
            `a 409 lists in \`pages\` each page that still names it. The files list of ${leftoversFile()} has each path and its copy as move_to.`,
        } : {
          kind: "wiki_leftover_files", sig: `${agent.id}:leftover_files:${from}`,
          excerpt: `${head}Move each to ${to}/ under the same name with POST /wiki/api/agent/move {path, to, author: "${agent.slug}"}; the files list of ${leftoversFile()} has each path and its move_to.`,
        };
      }),
      // The whole part goes into the item: on 12-06 a cut at 120 characters left out the second span of mcp's apps/search/mcp-endpoints.html part.
      ...myParts.map(({ part, changed, factsChanged }): Flag => ({
        kind: "wiki_leftover_part", sig: `${agent.id}:leftover_part:${part.path}`,
        excerpt: `${part.path} is current, but its part "${part.leftover_part}" is a leftover${part.why ? ` (${part.why.replace(/\.$/, "")})` : ""}. ` +
          (changed ? READ_FIRST(part.path, "this item when the part is gone") : "") +
          `Cut that part from the page in place, and keep what of it a reader of the page would miss. ` +
          // On 12-06 Crawler guy's part subagents cut only the quoted span and left session-log links and commit rows of the same kind on 5 pages.
          `Cut every other part of the same kind on the page too, such as session-log links, commit rows, and dated or live counts, not only the quoted span.` +
          (factsOpen(part) ? ` ${factsChanged ? READ_FIRST(part.keep_facts!.page, "each fact below that already stands there") : ""}First put on ${part.keep_facts!.page}${factsPlace(part.keep_facts!)} each of these facts from it that a reader of that page would miss, starting the page when it does not exist: ${openFacts(part).join("; ")}.` : "") +
          causeStep(agent, part.writer, part.path, part.cause_hint, "part"),
      })),
    ] : [],
  };
}

/** The wiki engine's content root and mounts from its config file, ~/.config/sieun-pi/wiki.json; undefined when the file or its content root is missing. */
export function wikiRoots(config = join(homedir(), ".config/sieun-pi/wiki.json")): WikiRoots | undefined {
  const expand = (dir: unknown): string | null => typeof dir === "string" && dir ? dir.replace(/^~(?=$|\/)/, homedir()) : null;
  try {
    const json = JSON.parse(readFileSync(config, "utf8")) as { contentRoot?: unknown; mounts?: unknown };
    const contentRoot = expand(json.contentRoot);
    if (!contentRoot) return undefined;
    const mounts = Object.fromEntries(Object.entries(json.mounts && typeof json.mounts === "object" ? json.mounts : {})
      .flatMap(([name, dir]) => { const full = expand(dir); return full ? [[name, full]] : []; }));
    return { contentRoot, mounts };
  } catch {
    return undefined;
  }
}

/**
 * The file on disk of a wiki path, mapped the way the engine maps it (mount-root.ts `mountRootOf`), so `agents/<slug>/...` is read under the
 * agent's home (~/.pi/agent/agents/<slug>/) and not under the content root. On 12-06 API portal's tidy moved 16 images that its notes already
 * held byte for byte, because d13 looked for the copy under the content root and missed it.
 */
export const diskPathIn = (roots: WikiRoots) => (path: string): string => {
  const { root, relative } = mountRootOf(roots, path);
  return join(root, relative);
};

/** Whether a file still stands in the wiki (`wikiRoots`, `diskPathIn`); with no content root every file counts. */
export function fileOnDisk(config = join(homedir(), ".config/sieun-pi/wiki.json")): (path: string) => boolean {
  const roots = wikiRoots(config);
  if (!roots || !existsSync(roots.contentRoot)) return () => true;
  const disk = diskPathIn(roots);
  return (path: string) => existsSync(disk(path));
}

/** How long a leftover must have stood on an agent's list before d7 counts it as left: one Area review cycle, less a few hours of drift. */
export const KEPT_AFTER_MS = 20 * 3_600_000;

/**
 * The leftover pages an agent's Area review handed it and did not tidy, for agent factory's d7 (agent-boards.ts): the wiki_leftover pages
 * of its newest review run that its run from KEPT_AFTER_MS or more earlier listed too. The newest run reads the wiki again, so a page
 * in both stood through a whole review. `read` gives a run's output file, or undefined when it is gone.
 */
export function leftoversKept(runs: readonly { at: number; detail?: string }[], read: (file: string) => unknown): string[] {
  const pages = (run: { detail?: string } | undefined): Set<string> => handedPages(run, read);
  const [newest, ...older] = [...runs].sort((a, b) => b.at - a.at);
  if (!newest) return [];
  const before = pages(older.find(run => newest.at - run.at >= KEPT_AFTER_MS));
  return [...pages(newest)].filter(page => before.has(page));
}

/** The wiki_leftover pages a review run's output handed its agent, read from the run's detail file; none when the file is gone. */
export function handedPages(run: { detail?: string } | undefined, read: (file: string) => unknown): Set<string> {
  const output = run?.detail ? read(run.detail) as { flagged?: { kind?: string; sig?: string }[] } | undefined : undefined;
  return new Set((output?.flagged ?? []).filter(flag => flag.kind === "wiki_leftover" && typeof flag.sig === "string")
    .map(flag => flag.sig!.slice(flag.sig!.indexOf(":leftover:") + ":leftover:".length)));
}

/** A core page or file that moved into an agent's folder, from the wiki's changes feed: its old path, where it went and when. */
export interface CoreMove { path: string; to: string; at: number }

/**
 * The moves after `since` of a page or file under a core folder into agents/, from GET /wiki/api/agent/changes, whose move revision at the
 * old path has the summary "moved to <new path>" (apps/wiki wiki-write.ts `movePage`). A move to archive/ retires a page that was right
 * where it stood, such as a built proposal, so it is no move of a leftover. Undefined when the wiki does not answer.
 */
export async function coreMovesSince(server: string, since: number, get: typeof fetch = fetch): Promise<CoreMove[] | undefined> {
  try {
    const found = await Promise.all(CORE_FOLDERS.map(async folder => {
      const res = await get(`${server}/wiki/api/agent/changes?since=${encodeURIComponent(new Date(since).toISOString())}&path=${folder}/`, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`changes ${folder} answered ${res.status}`);
      return ((await res.json()) as { changes?: { path?: string; ts?: string; summary?: string | null }[] }).changes ?? [];
    }));
    return found.flat().flatMap(change => {
      const to = /^moved to (agents\/\S+)/.exec(change.summary ?? "")?.[1];
      const at = Date.parse(change.ts ?? "");
      return to && change.path && at > since ? [{ path: change.path, to, at }] : [];
    });
  } catch {
    return undefined;
  }
}

/**
 * Who wrote a core page first, by the author of its first revision, the rule d13 names a row's writer by (core-wiki.ts `history` and
 * `writerSlug`): "api-portal (6fad56ba-...:283916)" is api-portal. A move's revision ("moved to ..." or "moved from ...") names who moved
 * the file, not who wrote it: on 12-06 apps/llm-wiki/assets/api-first-access.svg had one revision, knowledge manager's own move, and its
 * review said "You wrote" it. Undefined when the wiki does not answer or only moves are left.
 */
export async function firstWriter(server: string, path: string, get: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const res = await get(`${server}/wiki/api/agent/history?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return undefined;
    const revs = (((await res.json()) as { revisions?: { version: number; author?: string; summary?: string | null }[] }).revisions ?? [])
      .filter(rev => !/^moved (?:to|from) /.test(rev.summary ?? ""));
    const first = revs.reduce<typeof revs[number] | undefined>((low, rev) => (!low || rev.version < low.version ? rev : low), undefined);
    return first?.author?.trim().split(/\s+\(/)[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The duty's runs before this one, from LAST_RUNS_FILE, which duty-run.ts `launchHelper` writes before the helper starts; none without it. */
export function lastRunsFromEnv(file = process.env.LAST_RUNS_FILE): { at: number; detail?: string }[] {
  if (!file || !existsSync(file)) return [];
  const runs = JSON.parse(readFileSync(file, "utf8") || "[]") as unknown;
  return Array.isArray(runs) ? runs.filter((run): run is { at: number; detail?: string } => typeof (run as { at?: unknown })?.at === "number") : [];
}

/** When d13's first audit began to move core leftovers out (c283, 12-04). A move from then on waits for its cause until a review asks it. */
export const MOVES_SINCE = Date.parse("2026-12-04T00:00:00Z");
/** How many runs the chat keeps of a duty (duty.ts KEPT_RUNS), written here since the helper's fence holds only the files boards.ts lists. */
const KEPT_RUNS = 20;

/** Writers d13 names that are no agent (core-wiki-reader.md), said in an item as a session that named none. */
const NO_AGENT = new Set(["", "agent", "prime", "codex", "unknown"]);
const writerName = (writer: string | undefined): string => (!writer || NO_AGENT.has(writer) ? "a session that named no agent" : writer);

/** Each wiki_moved_cause item an earlier run handed, by sig, with the time of the newest run that handed it; a run whose output is gone asks nothing. */
function causesAsked(runs: readonly { at: number; detail?: string }[], read: (file: string) => unknown): Map<string, number> {
  const asked = new Map<string, number>();
  for (const run of runs) {
    const output = run.detail ? read(run.detail) as { flagged?: { kind?: string; sig?: string }[] } | undefined : undefined;
    for (const flag of output?.flagged ?? []) {
      if (flag.kind === "wiki_moved_cause" && flag.sig && !(run.at <= (asked.get(flag.sig) ?? -Infinity))) asked.set(flag.sig, run.at);
    }
  }
  return asked;
}

/**
 * The core wiki pages and files that moved into an agent's folder since MOVES_SINCE and whose cause no earlier run asked, as red
 * `wiki_moved_cause` items, and their count as `wiki_moved_causes`. A page the agent wrote gets one item that asks for the line in its brief,
 * memory or skill that made it write there, with the audit's cause_hint when its row still stands. Files and pages another session or an
 * unknown writer put in a folder the agent owns, which the agent moved into its own folder, share one item that asks for each folder's
 * rule, and a later move of such a file brings that item back. On 12-06 agent factory never got an item for
 * domains/devops/env-and-secrets/railway-breach.html, which it wrote and the first audit moved on 12-04, since the reading started at its
 * last review; Crawler guy got 50 items that said "You wrote" for files whose writer is unknown, because the first revision it read was its
 * own move. d13's merge drops a moved row, so the moves come from the wiki's
 * changes feed, and a writer from d13's page or file row when the leftovers file still has it, else from the page's first revision. A
 * page this run hands as a wiki_leftover (`handedNow`) is left out, since that item ends with the same ask. Once the chat keeps no older
 * run, a move before its oldest kept run is left out, since a run that fell off asked it. A feed that does not answer leaves the count out,
 * with one item.
 */
export async function movedOutReview(agent: { id: string; slug: string }, server: string, rows: readonly LeftoverRow[], now: number,
  source: { lastRuns: readonly { at: number; detail?: string }[]; read: (file: string) => unknown; get?: typeof fetch; handedNow?: ReadonlySet<string> }): Promise<{ metrics: Record<string, number>; flagged: Flag[] }> {
  const runs = [...source.lastRuns].filter(run => run.at < now).sort((a, b) => b.at - a.at);
  const since = Math.max(MOVES_SINCE, runs.length >= KEPT_RUNS ? runs.at(-1)!.at : -Infinity);
  const moves = await coreMovesSince(server, since, source.get);
  if (!moves) return { metrics: {}, flagged: [{ kind: "source_error", sig: `${agent.id}:wiki_moved_causes`, excerpt: "the wiki's changes feed did not answer, so pages moved out of the core wiki since 12-04 were not read" }] };
  const asked = causesAsked(runs, source.read);
  const rowOf = new Map(rows.map(row => [row.path, row]));
  const firstMoves = new Map<string, CoreMove>();
  for (const move of [...moves].sort((a, b) => a.at - b.at)) if (!firstMoves.has(move.path) && !source.handedNow?.has(move.path)) firstMoves.set(move.path, move);
  // A page whose cause was asked gives no item, and one that went to another agent's folder is this agent's only when it wrote it.
  const open = [...firstMoves.values()].filter(move => !asked.has(`${agent.id}:moved_cause:${move.path}`) || move.to.startsWith(`agents/${agent.slug}/`));
  // The history reads go 8 at a time: on 12-06 a review read about 300 moved paths since 12-04, 12 s one after another.
  const writers = new Map<string, string | undefined>();
  const unread = open.filter(move => !rowOf.has(move.path));
  for (let i = 0; i < unread.length; i += 8) {
    await Promise.all(unread.slice(i, i + 8).map(async move => writers.set(move.path, await firstWriter(server, move.path, source.get))));
  }
  const mine: (CoreMove & { why?: string; hint?: string | null })[] = [];
  const others: (CoreMove & { writer?: string })[] = [];
  const othersAsked = asked.get(`${agent.id}:moved_folders`) ?? -Infinity;
  for (const move of open) {
    const row = rowOf.get(move.path);
    const writer = row ? row.writer : writers.get(move.path);
    if (wroteIt(writer, agent)) {
      if (!asked.has(`${agent.id}:moved_cause:${move.path}`)) mine.push({ ...move, ...row?.why ? { why: row.why } : {}, hint: row?.cause_hint ?? null });
    } else if (move.to.startsWith(`agents/${agent.slug}/`) && move.at > othersAsked) others.push({ ...move, ...writer ? { writer } : {} });
  }
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const dirs = new Map<string, number>();
  for (const move of others) dirs.set(posix.dirname(move.path), (dirs.get(posix.dirname(move.path)) ?? 0) + 1);
  const [dir] = [...dirs.keys()];
  const one = others.length === 1, it = one ? "it" : "them";
  const flagged: Flag[] = [
    ...mine.map((move): Flag => ({
      kind: "wiki_moved_cause", color: "red", sig: `${agent.id}:moved_cause:${move.path}`,
      // The reasons go last and cut, since the red row a duty brief shows is cut at its end (duty.ts `parseRed`).
      excerpt: `You wrote ${move.path} in the core wiki, and it moved to ${move.to} on ${day(move.at)}, so nothing is left to move. ` +
        `Find the line in your brief, memory or skill that made you write it there and fix it, so your next job puts such a page in your own folder agents/${agent.slug}/.` +
        (move.hint?.trim() ? ` Agent factory's audit found: ${move.hint.trim().slice(0, 200)}` : "") + (move.why ? ` Agent factory's audit said: ${move.why.slice(0, 200)}` : ""),
    })),
    // One item for all of them, since Crawler guy's 12-06 review would have read 16 folders, most holding one file.
    ...others.length ? [{
      kind: "wiki_moved_cause", color: "red" as const, sig: `${agent.id}:moved_folders`,
      excerpt: (one ? `A file in a folder you own, ${dir}/, moved to ${others[0]!.to} on ${day(others[0]!.at)}`
        : dirs.size === 1 ? `${others.length} files in a folder you own, ${dir}/, moved to agents/${agent.slug}/ since ${day(others[0]!.at)}`
        : `${others.length} files in ${dirs.size} folders you own moved to agents/${agent.slug}/ since ${day(others[0]!.at)}`) +
        `, and you did not write ${it}. Find the rule for ${dirs.size === 1 ? `${dir}/` : "each folder"} in your brief, memory or skill that let ${it} land there, or add one, ` +
        `and fix it, so the next writer keeps such files in its own folder; say in your report when no line of yours could stop it.` +
        (dirs.size > 1 ? ` Folders: ${[...dirs].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, n]) => `${name}/ ${n}`).join(", ")}.` : "") +
        ` Written by ${[...new Set(others.map(move => writerName(move.writer)))].join(", ")}.`,
    }] : [],
  ];
  return { metrics: flagged.length ? { wiki_moved_causes: flagged.length } : {}, flagged };
}
