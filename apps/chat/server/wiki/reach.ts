/**
 * What an agent's calls through /wiki reach, beside what the engine itself allows. Reads leave out the pages of every test agent's
 * `agents/<slug>/` folder but the caller's own (test-reach.ts `wikiHidden`), and a test agent writes only in its own folder. The owner's
 * own page in the browser reads every page. Each refusal reads as any agent's would and never says the caller is a test agent.
 *
 * On 12-02 a blind run's job ran `wiki.search("symphony")`, got the folders of two other live runs of its ask and read one's answer page,
 * and another job's report repeated the old 403, which named the caller "a test agent" (~/work/p467-prompt-slop/role-text/blind/
 * blind-results.md, "After 5bfd46d1f"). The same day a real agent's search for "symphony" listed 3 pages of a live test agent in its 39 rows.
 */
import type { App } from "../app.ts";
import { wikiHidden } from "../test-reach.ts";
import type { Caller } from "./identity.ts";

export type Hidden = (path: string) => boolean;

/**
 * What a caller's reads leave out: `listed`, the pages every search, list and graph row of its drops, and `named`, the pages a read that
 * names one answers as missing. Only a test agent gets a `named` other than none, so a real agent's job that grades a test agent's page
 * by its path still reads it. Undefined for the owner, whose page reads every page.
 */
export interface ReadFence { listed: Hidden; named: Hidden; listedBy: HiddenBy }

/**
 * A `Hidden` as data a worker thread can take (fenced-list.ts): the folders of these test agents (test-reach.ts `wikiHidden`), or every
 * content path outside the reach of the test agent `outside` (`ownReach`).
 */
export type HiddenBy = { testFolders: string[] } | { outside: string; spaces: string[] };

export function hiddenOf(by: HiddenBy): Hidden {
  return "testFolders" in by ? wikiHidden(by.testFolders.map(slug => ({ slug, test: true as const }))) : ownReach(by.outside, by.spaces).closed;
}

export function readFence(app: App, caller: Caller): ReadFence | undefined {
  if (caller.known === "owner") return undefined;
  const test = caller.known === true && caller.agent.test === true;
  const own = test ? caller.agent.slug : undefined;
  const listedBy = { testFolders: app.agents.list().filter(agent => agent.test && agent.slug !== own).map(agent => agent.slug) };
  const listed = hiddenOf(listedBy);
  return { listed, named: test ? listed : () => false, listedBy };
}

/**
 * What a test agent reads of the wiki, kept to an allow list: the curated pages (`CURATED`, and the home page) and its own `agents/<slug>/`
 * folder, which holds its notebook and every job folder its threads open (workspaces.ts). `closed` is every other content path, such as
 * another agent's folder, a session folder, the archive and @code, which every read answers as missing and every list leaves out.
 *
 * On 12-03 a test agent's job (thread 066be432, conversation 28) called /wiki/api/agent/grep with the globs agents/** and
 * sessions/2026/12/0x/** and got lines of real agents' working-memory.md, duty JSON and session pages. `readFence` hid only other test
 * agents' folders, and a call with no x-pi-conversation, such as its httpx.get, read as an unknown caller with no fence at all.
 */
export interface OwnReach { open: Hidden; closed: Hidden; closedBy: HiddenBy }

const CURATED = new Set(["apps", "domains", "projects", "experiments"]);

export function ownReach(slug: string, spaces: readonly string[]): OwnReach {
  const folder = `agents/${slug}`;
  const open = (path: string): boolean => {
    const clean = path.replace(/^\/+/, "");
    if (clean.split("/").includes("..")) return false;
    return clean === "index.html" || CURATED.has(clean.split("/")[0]!) || clean === folder || clean.startsWith(`${folder}/`);
  };
  const isContent = (path: string): boolean => {
    const clean = path.replace(/^\/+/, "");
    return clean === "index.html" || spaces.includes(clean.split("/")[0]!);
  };
  return { open, closed: path => isContent(path) && !open(path), closedBy: { outside: slug, spaces: [...spaces] } };
}

/**
 * What a test agent's read of each engine route gets, keyed by `engineRoute`: `pruned` answers with every row of a closed page left out and
 * a named closed page as missing, `closed` answers as a missing page. A route this table does not hold answers as `closed`, and
 * wiki-fence-reach.test.ts fails until each route of apps/wiki/src/routes and each agent API verb (params/agentVerb.ts) is in it.
 * The page views are closed because their layout carries the folder rail and the owner's favorites; a read of a content path that asks
 * for the page view gets its markdown (routes.ts `read`).
 */
export const FENCED_ROUTES: Record<string, "pruned" | "closed"> = {
  "": "closed",
  api: "closed",
  "api/git-status": "closed",
  "api/openapi-spec": "closed",
  "api/playground": "closed",
  "api/specs": "closed",
  edit: "closed",
  graph: "closed",
  health: "closed",
  lint: "closed",
  // Their "Indexed pages:" line counts every page of the wiki, and the page bodies of llms-full.txt hold lines of their own.
  "llms-full.txt": "closed",
  "llms.txt": "closed",
  page: "closed",
  playground: "closed",
  raw: "pruned",
  skills: "closed",
  specs: "closed",
  timeline: "closed",
  "api/agent/search": "pruned",
  "api/agent/grep": "pruned",
  "api/agent/find": "pruned",
  "api/agent/tree": "pruned",
  "api/agent/page": "pruned",
  "api/agent/backlinks": "pruned",
  "api/agent/recent": "pruned",
  "api/agent/history": "pruned",
  "api/agent/diff": "pruned",
  "api/agent/openapi": "pruned",
  "api/agent/graph": "closed",
  "api/agent/context-pack": "closed",
  "api/agent/verify": "closed",
  "api/agent/activity": "closed",
  "api/agent/changes": "closed",
  "api/agent/stale": "closed",
  "api/agent/supersede": "closed",
  "api/agent/move": "closed",
  "api/agent/restore": "closed",
  "api/agent/sessions": "closed",
  "api/agent/assets": "closed",
  "api/agent/gaps": "closed",
  "api/agent/watches": "closed",
  "api/agent/lint": "closed",
  "api/agent/health": "closed",
  "api/agent/manifest": "closed",
  "api/agent/favorites": "closed",
  "api/agent/skill-metrics": "closed",
};

/** The `FENCED_ROUTES` key of an engine path under /wiki/: `api/agent/<verb>`, `api/<name>`, or its first segment. */
export function engineRoute(rest: string): string {
  const [first = "", second = "", third = ""] = rest.split("/");
  if (first === "api" && second === "agent") return `api/agent/${third}`;
  return first === "api" && second ? `api/${second}` : first;
}

/** The fields of an engine row that name a page: `path` in most rows, `id` in a graph node or session, `source` and `target` in an edge. */
const PAGE_KEYS = ["path", "id", "source", "target", "pagePath"];

const namesHidden = (item: unknown, hidden: Hidden): boolean => {
  if (typeof item === "string") return hidden(item);
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  return PAGE_KEYS.some(key => typeof (item as Record<string, unknown>)[key] === "string" && hidden((item as Record<string, string>)[key]!));
};

/** An engine answer with every row, list entry and key that names a hidden page taken out, and each `count` beside a list lowered to match. */
export function pruned(value: unknown, hidden: Hidden): unknown {
  if (Array.isArray(value)) return value.filter(item => !namesHidden(item, hidden)).map(item => pruned(item, hidden));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  let removed = 0;
  for (const [key, item] of Object.entries(value)) {
    if (hidden(key)) continue;
    const kept = pruned(item, hidden);
    if (Array.isArray(item)) removed += item.length - (kept as unknown[]).length;
    out[key] = kept;
  }
  if (typeof out.count === "number") out.count -= removed;
  return out;
}

/** How many pages llms-full.txt gives a section, as apps/wiki `getLlmsText` does. */
export const LLMS_SECTIONS = 50;

/**
 * llms.txt or llms-full.txt for a fenced reader, cut at the engine's first `## <path>` section: its lines with every hidden page's
 * `- <path> - <title>` row left out, and the pages whose sections the reader gets, the first `LLMS_SECTIONS` rows it keeps under
 * "Recent pages:". The engine's sections are dropped, because a page body holds "# " and "## <path>" lines of its own, so nothing in the
 * text tells where a hidden page's body ends; routes.ts writes each kept page's section again from its raw file.
 */
export function llmsHead(text: string, hidden: Hidden): { lines: string[]; pages: string[] } {
  const all = text.split("\n");
  const cut = all.findIndex(line => line.startsWith("## "));
  const head = cut < 0 ? all : all.slice(0, cut);
  while (head.at(-1) === "") head.pop();
  const lines: string[] = [];
  const pages: string[] = [];
  let recent = false;
  for (const line of head) {
    const row = /^- (\S+)/.exec(line)?.[1];
    if (row && hidden(row)) continue;
    if (line === "Recent pages:") recent = true;
    else if (!row) recent = false;
    else if (recent && pages.length < LLMS_SECTIONS) pages.push(row);
    lines.push(line);
  }
  return { lines, pages };
}

/** The page an engine route names in its URL (`page/`, `raw/`, `edit/`) or in its `path` or `id` query, which a hidden page reads as missing. */
export function namedPage(rest: string, query: URLSearchParams): string[] {
  const inUrl = /^(?:page|raw|edit)\/(.+)$/.exec(rest)?.[1];
  return [inUrl, query.get("path"), query.get("id")].filter((path): path is string => typeof path === "string" && path !== "");
}

/**
 * Why a test agent may not make this write, or undefined when it may: a page in its own folder, an engine write on a session of its own
 * folder (`wiki.log` and `wiki.close` post to `api/agent/sessions/<folder>/<verb>`, which answered 403 until 12-02), and the check that
 * `wiki.publish` posts to `api/agent/verify`. From 11-21 to 11-25 blind test agents wrote 15 curated pages under
 * projects/symphony-orchestration/, and every one outlived the archive (knowledge manager d2, 11-28). A real agent's write takes no check.
 */
export function writeRefusal(caller: Caller, path: string): string | undefined {
  if (caller.known !== true || !caller.agent.test) return undefined;
  const own = `agents/${caller.agent.slug}/`;
  if (path.startsWith(own) || path.startsWith(`api/agent/sessions/${own}`) || path === "api/agent/verify") return undefined;
  return path.startsWith("api/agent/")
    ? `This agent may not make the wiki call /wiki/${path}; its pages go under ${own}.`
    : `This agent may not write ${path}; its pages go under ${own}.`;
}
