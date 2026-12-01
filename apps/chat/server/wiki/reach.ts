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
export interface ReadFence { listed: Hidden; named: Hidden }

export function readFence(app: App, caller: Caller): ReadFence | undefined {
  if (caller.known === "owner") return undefined;
  const test = caller.known === true && caller.agent.test === true;
  const listed = wikiHidden(app.agents.list(), test ? caller.agent.slug : undefined);
  return { listed, named: test ? listed : () => false };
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

/** llms.txt and llms-full.txt without a hidden page's `- <path> - <title>` row or its `## <path>` section. */
export function prunedText(text: string, hidden: Hidden): string {
  const kept: string[] = [];
  let inHidden = false;
  for (const line of text.split("\n")) {
    const section = /^## (\S+)/.exec(line);
    if (section) inHidden = hidden(section[1]!);
    else if (/^#\s/.test(line)) inHidden = false;
    const row = /^- (\S+)/.exec(line);
    if (inHidden || (row && hidden(row[1]!))) continue;
    kept.push(line);
  }
  return kept.join("\n");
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
