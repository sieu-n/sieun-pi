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
 * Knowledge manager's d3 "Wiki tidiness" acts only on a row the writer left in place for a day, so the two never move one page.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix } from "node:path";

/** Facts on a leftover that still hold and sit on no current core page, with the core page that should hold them (core-wiki-reader.md). */
export interface KeepFacts { facts: string[]; page: string }
export interface LeftoverRow {
  path: string; writer: string; mover?: string; why?: string; move_to?: { where?: string; path?: string } | null; verdict?: string;
  keep_facts?: KeepFacts | null; told_at?: string | null;
}
/** The core pages that stand now, each with its last change in ms when the wiki gives it. A plain set of paths knows no change times. */
export type LiveCore = ReadonlySet<string> | ReadonlyMap<string, number | undefined>;

/**
 * Whether a row's facts still wait for their page: it names `keep_facts`, and that page does not stand in the core wiki or has not changed
 * since the row was told. The check reads the page's change time only, never its words. On 12-05 devops guy moved
 * domains/devops/komodo/docker-map.html and domains/devops/virevai-com-dns.html out whole, and the container map and the domain's DNS
 * records then sat on no core page (c283).
 */
export function factsOpen(row: Pick<LeftoverRow, "keep_facts" | "told_at">, live: LiveCore | undefined): boolean {
  const page = row.keep_facts?.page;
  if (!page || !row.keep_facts?.facts?.length) return false;
  const updated = live instanceof Map ? live.get(page) : undefined;
  return !(live?.has(page) && updated !== undefined && updated > (row.told_at ? Date.parse(row.told_at) : 0));
}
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

/** A current page with a part a reader judged a leftover, such as a dated review or one day's numbers (core-wiki.ts `leftover_part`). */
export interface LeftoverPart { path: string; leftover_part: string; mover?: string; why?: string }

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
 * The core pages that stand now: every page the wiki's find route lists under a core folder, less the short page a move leaves at the old
 * path, which carries `superseded_by` and no status (apps/wiki wiki-write.ts `redirectPage`). Undefined when the wiki does not answer.
 */
export async function livePaths(server: string, get: typeof fetch = fetch): Promise<Map<string, number | undefined> | undefined> {
  try {
    const found = await Promise.all(CORE_FOLDERS.map(async folder => {
      const res = await get(`${server}/wiki/api/agent/find?glob=${encodeURIComponent(`${folder}/**`)}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`find ${folder} answered ${res.status}`);
      return ((await res.json()) as { results?: { path: string; status?: string | null; superseded_by?: string | null; updated?: string | null }[] }).results ?? [];
    }));
    return new Map(found.flat().filter(page => !(page.superseded_by && !page.status))
      .map(page => [page.path, page.updated && !Number.isNaN(Date.parse(page.updated)) ? Date.parse(page.updated) : undefined] as const));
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
  const facts = keep ? `Put on ${keep.page} first each of these facts that a reader of that page would miss, starting the page when it does not exist, ` +
    `and drop the rest with one line why in your report: ${keep.facts.join("; ")}. ` : "";
  if (keep && live && !live.has(row.path)) return `${facts}The page already left the core wiki, so these facts are all that is left to do.`;
  // An index page takes its folder's name, so it never lands on the notes folder's own index (Crawler guy's evidence/index.html, 12-05).
  const parts = row.path.split("/");
  const own = `agents/${slug}/notes/${parts.at(-1) === "index.html" && parts.length > 2 ? `${parts.at(-2)}.html` : parts.at(-1)}`;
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
  `and a 409 names a page that shows it in a form the move cannot repoint, such as a CSS url(), so fix that page and move again.`;

/** The two lines on the tidy, which the review's area_review item carries only when the agent has a leftover. */
export const TIDY_LINES = (slug: string): string =>
  ` Tidy your core wiki pages: read each wiki_leftover page, move a one-off study, survey, answer or report to your own folder agents/${slug}/ ` +
  `with POST /wiki/api/agent/move {path, to, author: "${slug}"}, which moves a data file too (a page's old path keeps a redirect, and a data file's links are repointed), and fold what is still true into the current page of that app or domain. ` +
  `For a page you wrote, find the line in your brief, memory or skill that made you write it in the core wiki and fix it, so your next job puts such a page in your own folder. ` +
  `A page another session wrote in a folder you own has no such line of yours: move it and say so in your report. ` +
  `When an item names facts to keep, put on the page it names each fact a reader of that page would miss, drop the rest with one line why, then move the rest of the page; ` +
  `the item stays on your list until that page changes, or until your report answers it "none kept" with the reason.`;

/** Whether the agent moves the row: its mover, or for a row from before the mover field, its writer. */
export const movedBy = (row: LeftoverRow, agent: { id: string; slug: string }): boolean => [agent.slug, agent.id].includes(row.mover ?? row.writer);

/**
 * The review's part on leftovers: the `wiki_leftovers` count of pages and the `wiki_leftover_files` count of files and, when either is above
 * 0, one red `wiki_tidy` item that reaches the job's brief (duty.ts `parseRed`), one `wiki_leftover` item per page and one
 * `wiki_leftover_files` item per folder of files. `live` undefined means the wiki did not answer: every row counts, and the red item says
 * so. `fileStands` says whether a file is still on disk. An agent with no row gets no key and no item.
 */
export function leftoverReview(agent: { id: string; slug: string }, rows: readonly LeftoverRow[], live: LiveCore | undefined, files: readonly LeftoverFile[] = [],
  fileStands: (path: string) => boolean = () => true, parts: readonly LeftoverPart[] = []): { metrics: Record<string, number>; flagged: Flag[]; tidyLines: string } {
  const mine = rows.filter(row => movedBy(row, agent));
  // A row whose facts wait for their page stays open after the page itself left the core wiki.
  const standing = live ? mine.filter(row => live.has(row.path) || factsOpen(row, live)) : mine;
  const myFiles = files.filter(file => [agent.slug, agent.id].includes(file.mover ?? "") && fileStands(file.path));
  // A part is the agent's to cut when its row names it as mover and its page still stands; with no live list every part counts.
  const myParts = parts.filter(part => [agent.slug, agent.id].includes(part.mover ?? "") && (!live || live.has(part.path)));
  if (!mine.length && !myFiles.length && !myParts.length) return { metrics: {}, flagged: [], tidyLines: "" };
  const total = standing.length + myFiles.length + myParts.length;
  const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
  const what = [standing.length ? count(standing.length, "page") : "", myFiles.length ? count(myFiles.length, "file") : "", myParts.length ? count(myParts.length, "part") : ""]
    .filter(Boolean).join(" and ");
  const named = [standing.length ? "the wiki_leftover items" : "", myFiles.length ? "the wiki_leftover_files items" : "", myParts.length ? "the wiki_leftover_part items" : ""]
    .filter(Boolean).join(" and ");
  const folders = new Map<string, LeftoverFile[]>();
  for (const file of myFiles) {
    const key = `${posix.dirname(file.path)}\n${file.move_to?.path ? posix.dirname(file.move_to.path) : `agents/${agent.slug}/notes`}`;
    folders.set(key, [...folders.get(key) ?? [], file]);
  }
  return {
    metrics: { ...mine.length ? { wiki_leftovers: standing.length } : {}, ...myFiles.length ? { wiki_leftover_files: myFiles.length } : {}, ...myParts.length ? { wiki_leftover_parts: myParts.length } : {} },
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
        const [from, to] = key.split("\n") as [string, string];
        return {
          kind: "wiki_leftover_files", sig: `${agent.id}:leftover_files:${from}`,
          excerpt: `${from}/: ${count(list.length, "file")} no current page names (${Math.round(list.reduce((sum, file) => sum + (file.bytes ?? 0), 0) / 1e5) / 10} MB), such as ${posix.basename(list[0]!.path)}. ` +
            `Move each to ${to}/ under the same name with POST /wiki/api/agent/move {path, to, author: "${agent.slug}"}; the files list of ${leftoversFile()} has each path and its move_to.`,
        };
      }),
      ...myParts.map((part): Flag => ({
        kind: "wiki_leftover_part", sig: `${agent.id}:leftover_part:${part.path}`,
        excerpt: `${part.path} is current, but its part "${part.leftover_part.slice(0, 120)}" is a leftover${part.why ? ` (${part.why.replace(/\.$/, "")})` : ""}. ` +
          `Cut that part from the page in place, and keep what of it a reader of the page would miss.`,
      })),
    ] : [],
  };
}

/** Whether a file still stands in the wiki's content root, read from ~/.config/sieun-pi/wiki.json; with no content root every file counts. */
export function fileOnDisk(config = join(homedir(), ".config/sieun-pi/wiki.json")): (path: string) => boolean {
  try {
    const root = (JSON.parse(readFileSync(config, "utf8")) as { contentRoot?: string }).contentRoot;
    return root && existsSync(root) ? (path: string) => existsSync(join(root, path)) : () => true;
  } catch {
    return () => true;
  }
}

/** How long a leftover must have stood on an agent's list before d7 counts it as left: one Area review cycle, less a few hours of drift. */
export const KEPT_AFTER_MS = 20 * 3_600_000;

/**
 * The leftover pages an agent's Area review handed it and did not tidy, for agent factory's d7 (agent-boards.ts): the wiki_leftover pages
 * of its newest review run that its run from KEPT_AFTER_MS or more earlier listed too. The newest run reads the wiki again, so a page
 * in both stood through a whole review. `read` gives a run's output file, or undefined when it is gone.
 */
export function leftoversKept(runs: readonly { at: number; detail?: string }[], read: (file: string) => unknown): string[] {
  const pages = (run: { detail?: string } | undefined): Set<string> => {
    const output = run?.detail ? read(run.detail) as { flagged?: { kind?: string; sig?: string }[] } | undefined : undefined;
    return new Set((output?.flagged ?? []).filter(flag => flag.kind === "wiki_leftover" && typeof flag.sig === "string")
      .map(flag => flag.sig!.slice(flag.sig!.indexOf(":leftover:") + ":leftover:".length)));
  };
  const [newest, ...older] = [...runs].sort((a, b) => b.at - a.at);
  if (!newest) return [];
  const before = pages(older.find(run => newest.at - run.at >= KEPT_AFTER_MS));
  return [...pages(newest)].filter(page => before.has(page));
}
