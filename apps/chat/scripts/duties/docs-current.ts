/**
 * Duty helper: the sw factory wiki pages match the code they describe (owner, #sw-factory-build p223, 11-25, msg mww1x0do, c245: "keep
 * this (and all related docs, and all agents should be responsible for their llm-wiki docs btw)"). A page is current when its last_verified
 * is at or after the newest origin/main commit that touched its code, the `code` list in its <!--wiki--> meta: the repo files it describes,
 * such as "packages/pi-host/src/durable/room-tools.ts". A page with no list is counted apart and flagged with the files its text cites,
 * because a cited hub file such as apps/chat/server/app.ts changes many times a day: on 11-25 every page judged by its cited files read stale.
 *
 * It reads each page under domains/devops/sw-factory/ in the wiki's content folder (`contentRoot` of GET /wiki/api/agent/manifest), skips
 * archive/, evidence/ and assets/ and any page whose status is not current, and asks git in the sieun-pi checkout for the commits to each
 * page's code since its last_verified. A stale page's flag lists them all, because on 11-29 12 of 22 stale pages had 2 to 5 such commits and
 * the flag named only the newest. A page whose meta has moved_to or superseded_by is a stub left by a move and is skipped (c283).
 * When the page's `source_refs` name parts of a listed file ("sieun-pi:<file>::<name>", such as a function, route, table or setting), a
 * commit to that file counts only when it changes the code of one of those definitions, read as the wiki's own stale report reads a
 * `path::name` ref, so a commit that adds, changes or removes one counts. A listed file the page names no part of counts whole.
 * From 11-28 to 12-04, 59 of the 119 stale flags were cleared by a new date alone, most from commits to listed files outside every name the
 * page cites, such as scripts/release-apps-chat.mjs (11 date-only flags) and packages/pi-host/src/durable/rlm.ts (9). On a replay of those
 * days with the trimmed lists, the share of flags whose fix changed page text rose from 52% to 65%, and every flag whose fix changed text still fired within a day.
 * A page's Args table, a table whose head reads Tool and Args, must name each comm tool's args as the code defines them (`comm-tool-args.ts`,
 * run in the checkout), with `?` on the optional ones: on 11-25 the comm tools page left out search_messages' `where` and still read current.
 *
 * The duty's definition is docs-current.duty.json beside this file: its name, text and helper line. From apps/chat, this sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/docs-current.duty.json)}" http://127.0.0.1:5184/api/agents/ag_agent-factory/duties
 * Usage: OUTPUT_FILE=<file> node --import tsx scripts/duties/docs-current.ts [--server http://127.0.0.1:5184] [--repo /home/sieun/src/sieun-pi]
 * Without OUTPUT_FILE the result prints to stdout.
 */
import { execFileSync } from "node:child_process";
import { isMain } from "./main-module.ts";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";

export const SPACE = "domains/devops/sw-factory";
const SKIP = new Set(["archive", "evidence", "assets"]);
/** A repo path a page cites, such as `apps/chat/server/app.ts:42`; the line number is dropped. */
const CITED = /\b((?:apps|packages|scripts|skills|components|legacy|config)\/[\w.@/-]+\.(?:ts|mjs|js|svelte|md|json|py|sh|service))\b/g;

/** Each tool's args, by tool name, true for a required arg. */
export type ToolArgs = Record<string, Record<string, boolean>>;

export interface Page { path: string; lastVerified: number | undefined; code: string[]; declared: boolean; args?: ToolArgs; parts?: Record<string, string[]> }
/** A commit that changed the page's code; `parts` holds the cited names whose blocks it changed, absent when it counted a whole file. */
export interface Change { at: number; sha: string; subject: string; parts?: string[] }
export interface Flag { kind: string; sig: string; excerpt: string }

const ARG = /^([a-z_][a-z0-9_]*)(\?)?$/;
const cells = (row: string, tag: "th" | "td"): string[] => [...row.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g"))].map(cell => cell[1]!);
const codes = (cell: string): string[] => [...cell.matchAll(/<code>([^<]*)<\/code>/g)].map(code => code[1]!.trim());

/** The tools and args of the page's Args tables, the tables whose head starts with Tool and Args, or undefined with none. */
export function pageArgs(html: string): ToolArgs | undefined {
  let out: ToolArgs | undefined;
  for (const table of html.matchAll(/<table>([\s\S]*?)<\/table>/g)) {
    const [head, ...rows] = table[1]!.split(/<\/tr>/);
    const names = cells(head ?? "", "th").map(cell => cell.replace(/<[^>]+>/g, "").trim().toLowerCase());
    if (names[0] !== "tool" || names[1] !== "args") continue;
    for (const row of rows) {
      const [tool, args] = cells(row, "td");
      const name = tool && codes(tool)[0];
      if (!name || args === undefined) continue;
      out ??= {};
      out[name] = Object.fromEntries(codes(args).flatMap(code => {
        const arg = ARG.exec(code);
        return arg ? [[arg[1]!, !arg[2]]] : [];
      }));
    }
  }
  return out;
}

/** The names each listed file's parts go by, from `source_refs` entries "sieun-pi:<file>::<name>" whose file is in `code`. */
export function pageParts(refs: unknown, code: readonly string[]): Record<string, string[]> {
  const parts: Record<string, string[]> = {};
  if (!Array.isArray(refs)) return parts;
  for (const ref of refs) {
    const hit = typeof ref === "string" ? /^sieun-pi:([^:]+)::(.+)$/.exec(ref) : null;
    const name = hit?.[2]!.trim();
    if (!hit || !name || !code.includes(hit[1]!)) continue;
    (parts[hit[1]!] ??= []).includes(name) || parts[hit[1]!]!.push(name);
  }
  return parts;
}

/** How the wiki dates a `path::name` source ref (apps/wiki/src/lib/definitions.mjs): the code of that name's definition, comments cut,
 * or null when the file defines no such name. The duty reads a part the way wiki-stale.ts does, so both judge one ref the same way. */
type DefinitionCode = (text: string | null, name: string, file: string) => string | null;
const { definitionCode } = (await import(new URL("../../../wiki/src/lib/definitions.mjs", import.meta.url).href)) as { definitionCode: DefinitionCode };

/** The cited names of `file` whose definition's code differs between `before` and `after`, a null side being no file. */
export function partsTouched(names: readonly string[], file: string, before: string | null, after: string | null): string[] {
  return names.filter(name => definitionCode(before, name, file) !== definitionCode(after, name, file));
}

/** The page's meta and the code it describes, or undefined for a page the duty skips. `exists` says whether a cited path is a repo file. */
export function readPage(path: string, html: string, exists: (file: string) => boolean): Page | undefined {
  const head = /^<!--wiki\s*(\{[\s\S]*?\})\s*-->/.exec(html);
  let meta: { status?: string; last_verified?: string; code?: unknown; source_refs?: unknown; moved_to?: unknown; superseded_by?: unknown } = {};
  try {
    meta = head ? JSON.parse(head[1]!) : {};
  } catch {
    meta = {};
  }
  if ((meta.status && meta.status !== "current") || meta.moved_to || meta.superseded_by) return undefined;
  const at = meta.last_verified ? Date.parse(meta.last_verified) : NaN;
  const declared = Array.isArray(meta.code) && meta.code.every(item => typeof item === "string");
  const code = declared ? (meta.code as string[]) : [...new Set([...html.matchAll(CITED)].map(hit => hit[1]!))].filter(exists).sort();
  // `code` of a page with no list holds the files its text cites, for the flag only.
  const args = pageArgs(html);
  const parts = declared ? pageParts(meta.source_refs, code) : {};
  return { path, lastVerified: Number.isFinite(at) ? at : undefined, code, declared, ...(args ? { args } : {}), ...(Object.keys(parts).length ? { parts } : {}) };
}

/** Each way a page's Args row differs from the tool's args in the code. */
function argsFlags(page: Page, tools: ToolArgs): { flags: Flag[]; checked: number } {
  const flags: Flag[] = [];
  let checked = 0;
  for (const [tool, listed] of Object.entries(page.args ?? {})) {
    const code = tools[tool];
    if (!code) continue;
    checked += 1;
    const flag = (arg: string, what: string) =>
      flags.push({ kind: "args_mismatch", sig: `${page.path}#${tool}.${arg}`, excerpt: `The Args row for ${tool} on ${page.path} ${what}.` });
    for (const [arg, required] of Object.entries(code)) {
      if (!(arg in listed)) flag(arg, `leaves out \`${arg}\`, which the code defines`);
      else if (listed[arg] !== required) flag(arg, `marks \`${arg}\` ${listed[arg] ? "required" : "optional"}, and the code makes it ${required ? "required" : "optional"}`);
    }
    for (const arg of Object.keys(listed)) if (!(arg in code)) flag(arg, `names \`${arg}\`, which the code does not define`);
  }
  return { flags, checked };
}

const named = (change: Change, chars: number): string =>
  `${change.sha.slice(0, 8)} "${change.subject.slice(0, chars)}"${change.parts?.length ? ` (changes ${change.parts.join(", ")})` : ""}`;

/**
 * The helper's output for `pages`, each with the commits that touched its code, newest first. `tools` holds the comm tools' args from the
 * code, which each page's Args rows must match. `n` is the count of pages it read. The lights are the share of reference pages that are
 * current (the headline), the stale pages, the pages with no code list and the wrong tool args; one is amber when it had nothing to read.
 */
export function docsCurrent(pages: readonly { page: Page; changes: readonly Change[] }[], tools: ToolArgs = {}): { lights: Light[]; n: number; metrics: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  let mismatched = 0;
  let toolsChecked = 0;
  for (const { page } of pages) {
    const { flags, checked } = argsFlags(page, tools);
    flagged.push(...flags);
    mismatched += flags.length;
    toolsChecked += checked;
  }
  let stale = 0;
  let reference = 0;
  let referenceCurrent = 0;
  let noCode = 0;
  for (const { page, changes } of pages) {
    const isReference = page.path.startsWith(`${SPACE}/reference/`);
    if (isReference) reference += 1;
    if (!page.declared) {
      noCode += 1;
      if (isReference) reference -= 1;
      const cited = page.code.length ? `; its text cites ${page.code.slice(0, 6).join(", ")}${page.code.length > 6 ? ` and ${page.code.length - 6} more` : ""}` : "";
      flagged.push({ kind: "no_code", sig: page.path, excerpt: `${page.path} has no "code" list in its meta, so the duty cannot tell whether it is current${cited}` });
      continue;
    }
    const { lastVerified } = page;
    const [newest, ...earlier] = lastVerified === undefined ? changes : changes.filter(change => change.at > lastVerified);
    if (!newest) {
      if (isReference) referenceCurrent += 1;
      continue;
    }
    stale += 1;
    const verified = lastVerified === undefined ? "no last_verified" : `last_verified ${new Date(lastVerified).toISOString().slice(0, 16)}Z`;
    const head = `${named(newest, 100)} of ${new Date(newest.at).toISOString().slice(0, 16)}Z`;
    flagged.push({
      kind: "stale_page", sig: `${page.path}@${newest.sha}`,
      excerpt: earlier.length
        ? `${page.path} (${verified}) is older than ${earlier.length + 1} commits to its declared code, newest first: ${head}, ${earlier.map(change => named(change, 60)).join(", ")}`
        : `${page.path} (${verified}) is older than ${head}, which changed its declared code`,
    });
  }
  const referenceCurrentPct = reference ? Math.round((referenceCurrent / reference) * 1000) / 10 : 100;
  return {
    lights: [
      light("reference pages current", referenceCurrentPct, ">=", 100, "%", reference),
      light("stale pages", stale, "<=", 0, "", pages.length),
      light("pages with no code list", noCode, "<=", 0, "", pages.length),
      light("comm tool args wrong", mismatched, "<=", 0, "", toolsChecked),
    ],
    n: pages.length,
    metrics: {
      reference_current_pct: referenceCurrentPct,
      stale_pages: stale,
      pages_without_code: noCode,
      args_mismatch: mismatched,
      args_tools_checked: toolsChecked,
      reference_pages_checked: reference,
      pages_checked: pages.length,
    },
    flagged,
  };
}

/** Every page file of the space, as wiki paths. */
function pageFiles(root: string, dir = join(root, SPACE)): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : pageFiles(root, join(dir, entry.name));
    return entry.name.endsWith(".html") ? [relative(root, join(dir, entry.name))] : [];
  });
}

const git = (repo: string, args: string[]): string => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 << 20 });
/** A file's text at `rev:path`, or null when that commit has no such file. */
const blob = (repo: string, spec: string): string | null => {
  try {
    return execFileSync("git", ["-C", repo, "show", spec], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
};

/**
 * The commits on `ref` that changed the page's code, newest first: each one committed at or after `since` (and at or before `until`), or only
 * the newest with no `since`. A commit to a file the page names parts of counts only when it changes one of their blocks.
 */
export function codeChanges(repo: string, page: Pick<Page, "code" | "parts">, since: number | undefined, until?: number, ref = "origin/main"): Change[] {
  if (!page.code.length) return [];
  const range = [since === undefined ? "-1" : `--since=${Math.floor(since / 1000)}`, ...(until === undefined ? [] : [`--until=${Math.floor(until / 1000)}`])];
  const log = git(repo, ["log", ...range, "--format=%x01%ct%x09%H%x09%s", "--name-only", ref, "--", ...page.code]);
  return log.split("\x01").slice(1).flatMap(entry => {
    const [head, ...files] = entry.trim().split("\n");
    const [at, sha, ...subject] = head!.split("\t");
    const change: Change = { at: Number(at) * 1000, sha: sha!, subject: subject.join("\t") };
    if (since === undefined) return [change];
    const touched = new Set<string>();
    for (const file of files.filter(Boolean)) {
      const names = page.parts?.[file];
      if (!names?.length) return [change];
      partsTouched(names, file, blob(repo, `${sha}^:${file}`), blob(repo, `${sha}:${file}`)).forEach(name => touched.add(name));
    }
    return touched.size ? [{ ...change, parts: [...touched] }] : [];
  });
}

/** The comm tools' args as the checkout's code defines them, from `comm-tool-args.ts` run there with the checkout's node_modules. */
export function codeToolArgs(repo: string, env: NodeJS.ProcessEnv = process.env): ToolArgs {
  const script = join(repo, "apps/chat/scripts/duties/comm-tool-args.ts");
  return JSON.parse(execFileSync("node", ["--import", "tsx", script], { cwd: join(repo, "packages/pi-host"), env, encoding: "utf8" })) as ToolArgs;
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { server: { type: "string" }, repo: { type: "string" } } });
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const repo = values.repo ?? process.env.SIEUN_PI_REPO ?? join(process.env.HOME ?? "", "src/sieun-pi");
  const manifest = await (await fetch(`${server}/wiki/api/agent/manifest`)).json() as { contentRoot: string };
  const exists = (file: string) => existsSync(join(repo, file));
  const pages = pageFiles(manifest.contentRoot).flatMap(path => readPage(path, readFileSync(join(manifest.contentRoot, path), "utf8"), exists) ?? []);
  const json = JSON.stringify(docsCurrent(pages.map(page => ({ page, changes: page.declared ? codeChanges(repo, page, page.lastVerified) : [] })), codeToolArgs(repo)), null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else console.log(json);
}
