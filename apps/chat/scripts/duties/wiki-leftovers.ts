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
 * A page the agent wrote that moved out of the core wiki since its last review, by any job, comes back once as an item that asks only for
 * the line that made it write there (`movedOutReview`).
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
export interface LeftoverRow {
  path: string; writer: string; mover?: string; why?: string; move_to?: { where?: string; path?: string } | null; verdict?: string;
  keep_facts?: KeepFacts | null; told_at?: string | null;
  /** When d13's reader read the page, which is when its round was planned (core-wiki.ts `mergeRound`). */
  read_at?: string | null;
}
/** The core pages that stand now, each with its last change in ms when the wiki gives it. A plain set of paths knows no change times. */
export type LiveCore = ReadonlySet<string> | ReadonlyMap<string, number | undefined>;

/**
 * Whether a row's facts still wait for their page: it names `keep_facts`, and that page does not stand in the core wiki or has not changed
 * since the row was told or read. The check reads the page's change time only, never its words. On 12-05 devops guy moved
 * domains/devops/komodo/docker-map.html and domains/devops/virevai-com-dns.html out whole, and the container map and the domain's DNS
 * records then sat on no core page (c283). A change after the read closes the row too, since the reader found the facts missing from the
 * page as it stood then: on 12-06 agent factory's review handed 4 such rows whose facts d13's own job had put on their pages after the read.
 */
export function factsOpen(row: Pick<LeftoverRow, "keep_facts" | "told_at" | "read_at">, live: LiveCore | undefined): boolean {
  const page = row.keep_facts?.page;
  if (!page || !row.keep_facts?.facts?.length) return false;
  const updated = live instanceof Map ? live.get(page) : undefined;
  // A row no review has handed over and no reader dated (both null) keeps its facts open, since its mover was never asked to put them anywhere.
  const since = Math.min(...[row.told_at, row.read_at].map(at => (at ? Date.parse(at) : NaN)).filter(Number.isFinite), Infinity);
  return !(live?.has(page) && updated !== undefined && updated > since);
}

/** Whether a page changed after a row's read: its change time in `live` is later than `readAt`. A set of paths or no read time says no. */
export const changedSinceRead = (path: string, readAt: string | null | undefined, live: LiveCore | undefined): boolean => {
  const updated = live instanceof Map ? live.get(path) : undefined;
  return updated !== undefined && !!readAt && updated > Date.parse(readAt);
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
export interface LeftoverFile { path: string; mover?: string; bytes?: number; move_to?: { where?: string; path?: string } | null }
/** A file row's move_to `where` when its target already holds a file with the same bytes, read on disk: the core copy is deleted, since a move answers 409. */
export const SAME_BYTES = "delete, the target holds the same bytes";

/** A current page with a part a reader judged a leftover, such as a dated review or one day's numbers (core-wiki.ts `leftover_part`). */
export interface LeftoverPart { path: string; leftover_part: string; mover?: string; why?: string; keep_facts?: KeepFacts | null; read_at?: string | null }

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
 * The newest revision time of each core page that the wiki's changes feed lists after `since`. A page's front matter `updated` is what its
 * writer stamped, and an edit can leave it as it was: on 12-05 d13's own job cut the leftover part of domains/devops/sw-factory/how-to/release.html
 * at 21:27:47Z as version 55, and its `updated` still read 14:04:35Z. It throws when the feed does not answer.
 */
export async function revisedSince(server: string, since: number, get: typeof fetch = fetch): Promise<Map<string, number>> {
  const found = await Promise.all(CORE_FOLDERS.map(async folder => {
    const res = await get(`${server}/wiki/api/agent/changes?since=${encodeURIComponent(new Date(since).toISOString())}&path=${folder}/`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`changes ${folder} answered ${res.status}`);
    return ((await res.json()) as { changes?: { path?: string; ts?: string }[] }).changes ?? [];
  }));
  const out = new Map<string, number>();
  for (const change of found.flat()) {
    const at = Date.parse(change.ts ?? "");
    if (change.path && Number.isFinite(at) && !(at <= (out.get(change.path) ?? -Infinity))) out.set(change.path, at);
  }
  return out;
}

/** Each page's change time: the later of its front matter `updated` and its newest revision (`revisedSince`). */
export const withRevisions = (updated: number | undefined, revised: number | undefined): number | undefined =>
  updated === undefined ? revised : revised === undefined ? updated : Math.max(updated, revised);

/**
 * The core pages that stand now: every page the wiki's find route lists under a core folder, less the short page a move leaves at the old
 * path, which carries `superseded_by` and no status (apps/wiki wiki-write.ts `redirectPage`). With `since`, each page's change time takes
 * its newest revision after `since` too (`revisedSince`). Undefined when the wiki does not answer.
 */
export async function livePaths(server: string, get: typeof fetch = fetch, since?: number): Promise<Map<string, number | undefined> | undefined> {
  try {
    const revised = since === undefined ? new Map<string, number>() : await revisedSince(server, since, get);
    const found = await Promise.all(CORE_FOLDERS.map(async folder => {
      const res = await get(`${server}/wiki/api/agent/find?glob=${encodeURIComponent(`${folder}/**`)}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`find ${folder} answered ${res.status}`);
      return ((await res.json()) as { results?: { path: string; status?: string | null; superseded_by?: string | null; updated?: string | null }[] }).results ?? [];
    }));
    return new Map(found.flat().filter(page => !(page.superseded_by && !page.status))
      .map(page => [page.path, withRevisions(page.updated && !Number.isNaN(Date.parse(page.updated)) ? Date.parse(page.updated) : undefined, revised.get(page.path))] as const));
  } catch {
    return undefined;
  }
}

/**
 * What to do with one leftover: fold it into the current page the audit names and then move it, or move it to the audit's target, else
 * to a page of the same name in the agent's own folder.
 */
function stepOf(row: LeftoverRow, slug: string, live: LiveCore | undefined): string {
  const keep = factsOpen(row, live) ? row.keep_facts! : undefined;
  // A reader lists every fact it found on no current page, also code facts the page named in passing, so the mover decides which to keep.
  const facts = keep ? `Put on ${keep.page}${factsPlace(keep)} first each of these facts that a reader of that page would miss, starting the page when it does not exist, ` +
    `and drop the rest with one line why in your report: ${keep.facts.join("; ")}. ` : "";
  if (keep && live && !live.has(row.path)) return `${facts}The page already left the core wiki, so these facts are all that is left to do.`;
  // An index page takes its folder's name, so it never lands on the notes folder's own index (Crawler guy's evidence/index.html, 12-05).
  const parts = row.path.split("/");
  const own = `agents/${slug}/notes/${parts.at(-1) === "index.html" && parts.length > 2 ? `${parts.at(-2)}.html` : parts.at(-1)}`;
  // A new page beside the older page that covers its subject (core-wiki.ts BESIDE_KIND) keeps its old path as a pointer to that page.
  if (/^supersede/i.test(row.move_to?.where ?? "") && row.move_to?.path) {
    return `Put each fact of it that ${row.move_to.path} lacks on that page as a section, also when that page is long, ` +
      `then supersede it to that page with POST /wiki/api/agent/supersede {path: "${row.path}", by: "${row.move_to.path}", author: "${slug}"}.`;
  }
  const fold = /^fold/i.test(row.move_to?.where ?? "") ? row.move_to?.path : undefined;
  const to = (fold ? undefined : row.move_to?.path) ?? own;
  // The move call takes every kind of file (apps/wiki wiki-write.ts `movePage`), and for a data file it repoints the pages that name it.
  const move = `move it to ${to}`;
  const rest = keep ? `Then ${move.replace(/^move it/, "move the rest")}.` : fold ? `Fold what is still true into ${fold}, then ${move}.` : `${move[0]!.toUpperCase()}${move.slice(1)}.`;
  return `${facts}${rest}`;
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
  `A page another session wrote in a folder you own has no such line of yours: move it and say so in your report. ` +
  `When an item names facts to keep, put on the page it names each fact a reader of that page would miss, drop the rest with one line why, then move the rest of the page; ` +
  `the item stays on your list until that page changes, or until your report answers it "none kept" with the reason. ` +
  // On 12-06 API portal parked 16 images its notes already held in notes/dupes/, since the delete then refused binary files.
  `Remove a file only with DELETE /wiki/api/agent/page?path=<path>&author=${slug}&summary=<one line why>, or wiki.delete(path, summary) in Python, ` +
  `which keeps its bytes in the trash with a revision; never remove it on disk and never park it in a notes folder.`;

/** Whether the agent moves the row: its mover, or for a row from before the mover field, its writer. */
export const movedBy = (row: LeftoverRow, agent: { id: string; slug: string }): boolean => [agent.slug, agent.id].includes(row.mover ?? row.writer);

/**
 * The review's part on leftovers: the `wiki_leftovers` count of pages and the `wiki_leftover_files` count of files and, when either is above
 * 0, one red `wiki_tidy` item that reaches the job's brief (duty.ts `parseRed`), one `wiki_leftover` item per page and one
 * `wiki_leftover_files` item per folder of files. `live` undefined means the wiki did not answer: every row counts, and the red item says
 * so. `fileStands` says whether a file is still on disk. An agent with no row gets no key and no item. `wiki_items_changed_since_read`
 * counts the parts and facts to keep left out because their page changed after d13 read it (`changedSinceRead`); it moves no light (c133).
 */
export function leftoverReview(agent: { id: string; slug: string }, rows: readonly LeftoverRow[], live: LiveCore | undefined, files: readonly LeftoverFile[] = [],
  fileStands: (path: string) => boolean = () => true, parts: readonly LeftoverPart[] = []): { metrics: Record<string, number>; flagged: Flag[]; tidyLines: string } {
  const mine = rows.filter(row => movedBy(row, agent));
  // A row whose facts wait for their page stays open after the page itself left the core wiki.
  const standing = live ? mine.filter(row => live.has(row.path) || factsOpen(row, live)) : mine;
  const myFiles = files.filter(file => [agent.slug, agent.id].includes(file.mover ?? "") && fileStands(file.path));
  // A part is the agent's to cut when its row names it as mover and its page still stands; with no live list every part counts.
  const partsStanding = parts.filter(part => [agent.slug, agent.id].includes(part.mover ?? "") && (!live || live.has(part.path)));
  // A part or a fact to keep whose page changed after d13 read it is not handed: the change may be its fix. On 12-06 agent factory's
  // review handed 21 parts that d13's own job had cut 2 to 6 minutes after the read. d13 reads the changed page again in its next round.
  const myParts = partsStanding.filter(part => !changedSinceRead(part.path, part.read_at, live));
  const factsDone = mine.filter(row => factsOpen({ ...row, read_at: null }, live) && !factsOpen(row, live)).length;
  const skipped = partsStanding.length - myParts.length + factsDone;
  const skippedMetric: Record<string, number> = skipped ? { wiki_items_changed_since_read: skipped } : {};
  if (!mine.length && !myFiles.length && !myParts.length) return { metrics: skippedMetric, flagged: [], tidyLines: "" };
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
    metrics: { ...mine.length ? { wiki_leftovers: standing.length } : {}, ...myFiles.length ? { wiki_leftover_files: myFiles.length } : {}, ...myParts.length ? { wiki_leftover_parts: myParts.length } : {}, ...skippedMetric },
    tidyLines: total ? TIDY_LINES(agent.slug) + (myFiles.length ? FILE_LINE : "") : "",
    flagged: total ? [
      {
        kind: "wiki_tidy", color: "red" as const, sig: `${agent.id}:wiki_tidy`,
        excerpt: `${what.replace(/^(\d+) /, "$1 core wiki ")} you wrote or own ${total === 1 ? "is a leftover" : "are leftovers"} by agent factory's audit` +
          `${live || !standing.length ? "" : " (the wiki did not answer, so some may be moved already)"}: tidy each as the area_review item says; ${named} name them.`,
      },
      ...standing.map((row): Flag => ({
        kind: "wiki_leftover", sig: `${agent.id}:leftover:${row.path}`,
        excerpt: `${row.path}${row.why ? `: ${row.why.replace(/\.$/, "")}` : ""} (${[agent.slug, agent.id].includes(row.writer) ? "you wrote it" : `${row.writer} wrote it in a folder you own`}). ${stepOf(row, agent.slug, live)}`,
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
      ...myParts.map((part): Flag => ({
        kind: "wiki_leftover_part", sig: `${agent.id}:leftover_part:${part.path}`,
        excerpt: `${part.path} is current, but its part "${part.leftover_part.slice(0, 120)}" is a leftover${part.why ? ` (${part.why.replace(/\.$/, "")})` : ""}. ` +
          `Cut that part from the page in place, and keep what of it a reader of the page would miss. ` +
          // On 12-06 Crawler guy's part subagents cut only the quoted span and left session-log links and commit rows of the same kind on 5 pages.
          `Cut every other part of the same kind on the page too, such as session-log links, commit rows, and dated or live counts, not only the quoted span.` +
          (part.keep_facts?.facts?.length ? ` First put on ${part.keep_facts.page}${factsPlace(part.keep_facts)} each of these facts from it that a reader of that page would miss, starting the page when it does not exist: ${part.keep_facts.facts.join("; ")}.` : ""),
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
 * `writerSlug`): "api-portal (6fad56ba-...:283916)" is api-portal. Undefined when the wiki does not answer.
 */
export async function firstWriter(server: string, path: string, get: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const res = await get(`${server}/wiki/api/agent/history?path=${encodeURIComponent(path)}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return undefined;
    const revs = ((await res.json()) as { revisions?: { version: number; author?: string }[] }).revisions ?? [];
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

/**
 * The core wiki pages the agent wrote that moved into an agent's folder since its last Area review run, each as one red
 * `wiki_moved_cause` item that asks only for the cause, and their count as `wiki_moved_causes`. On 12-05 knowledge manager and API portal
 * moved their leftovers in jobs of their own before their review, which hands only pages that still stand, so no brief or memory line
 * changed. A page the last run handed as a wiki_leftover is left out, since that item already asked for the cause. d13's merge drops a
 * moved row, so the moves come from the wiki's changes feed, and a page's writer from d13's row when the leftovers file still has it, else
 * from the page's first revision. A page another session wrote gives no item. A feed that does not answer leaves the count out, with one item.
 */
export async function movedOutReview(agent: { id: string; slug: string }, server: string, rows: readonly LeftoverRow[], now: number,
  source: { lastRuns: readonly { at: number; detail?: string }[]; read: (file: string) => unknown; get?: typeof fetch }): Promise<{ metrics: Record<string, number>; flagged: Flag[] }> {
  const last = [...source.lastRuns].sort((a, b) => b.at - a.at)[0];
  const moves = await coreMovesSince(server, last?.at ?? now - 86_400_000, source.get);
  if (!moves) return { metrics: {}, flagged: [{ kind: "source_error", sig: `${agent.id}:wiki_moved_causes`, excerpt: "the wiki's changes feed did not answer, so pages moved out of the core wiki since the last review were not read" }] };
  const handed = handedPages(last, source.read);
  const rowOf = new Map(rows.map(row => [row.path, row]));
  const firstMoves = new Map<string, CoreMove>();
  for (const move of [...moves].sort((a, b) => a.at - b.at)) if (!firstMoves.has(move.path) && !handed.has(move.path)) firstMoves.set(move.path, move);
  const mine: (CoreMove & { why?: string })[] = [];
  for (const move of firstMoves.values()) {
    const row = rowOf.get(move.path);
    const writer = row?.writer ?? await firstWriter(server, move.path, source.get);
    if (writer && [agent.slug, agent.id].includes(writer)) mine.push({ ...move, ...row?.why ? { why: row.why } : {} });
  }
  return {
    metrics: mine.length ? { wiki_moved_causes: mine.length } : {},
    flagged: mine.map((move): Flag => ({
      kind: "wiki_moved_cause", color: "red", sig: `${agent.id}:moved_cause:${move.path}`,
      // The reason goes last and cut, since the red row a duty brief shows is cut at its end (duty.ts `parseRed`).
      excerpt: `You wrote ${move.path} in the core wiki, and it moved to ${move.to} on ${new Date(move.at).toISOString().slice(0, 10)}, so nothing is left to move. ` +
        `Find the line in your brief, memory or skill that made you write it there and fix it, so your next job puts such a page in your own folder agents/${agent.slug}/.` +
        (move.why ? ` Agent factory's audit said: ${move.why.slice(0, 200)}` : ""),
    })),
  };
}
