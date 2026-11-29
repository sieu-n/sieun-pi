/**
 * An agent's scripts for its Knowledge tab: the script files kept in its folder, the ones its brief names, and the ones its duties' helpers
 * run. Only files that exist on this box are listed, each once, by the first place that names it.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import type { AgentScript } from "../web/src/lib/api/types.ts";
import type { Duty } from "../web/src/lib/api/shared/duty.ts";

const SCRIPT_EXT = new Set([".py", ".mjs", ".cjs", ".js", ".ts", ".sh", ".bash", ".rb", ".go"]);
/** Folder parts that hold data, not tools: the harness stores, the jobs' workspaces, installed packages and dot folders. */
const SKIP_DIRS = /^(harness.*|jobs|node_modules|\..*)$/;
/** A path in prose: `~/`, `/`, `./` or a bare relative path, ending in a script extension. */
const PATH_IN_TEXT = /(?<![\w./~-])(~\/|\/|\.{1,2}\/)?[\w@.-]+(?:\/[\w@.-]+)*\.(?:py|mjs|cjs|js|ts|sh|bash|rb|go)(?![\w/-])/g;

export type ScriptInput = { folderDir: string | null; brief: string; cwd: string; home: string; duties: readonly Duty[] };

const isScript = (path: string): boolean => SCRIPT_EXT.has(extname(path));

function fileAt(path: string): { real: string; modifiedAt: number } | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? { real: realpathSync(path), modifiedAt: stat.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** Script files in the folder and its subfolders, less the data folders, in name order. */
function folderScripts(dir: string, depth = 0): string[] {
  let names: { name: string; dir: boolean; file: boolean }[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).map(entry => ({ name: entry.name, dir: entry.isDirectory(), file: entry.isFile() }));
  } catch {
    return [];
  }
  names.sort((a, b) => a.name.localeCompare(b.name));
  return names.flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.file) return isScript(entry.name) ? [path] : [];
    return entry.dir && depth < 3 && !SKIP_DIRS.test(entry.name) ? folderScripts(path, depth + 1) : [];
  });
}

/** Each script path the brief names, resolved from home (`~/`), as written (`/`), or from the agent's cwd. */
function briefScripts(brief: string, cwd: string, home: string): string[] {
  return [...brief.matchAll(PATH_IN_TEXT)].map(([text]) => (text.startsWith("~/") ? join(home, text.slice(2)) : isAbsolute(text) ? text : resolve(cwd, text)));
}

/**
 * The script files a helper's command line names, each resolved from the folder the line is in by then: the agent's home, or the folder of
 * a `cd <folder> &&` before it.
 */
export function helperScripts(helper: string, home: string): string[] {
  let cwd = home;
  const found: string[] = [];
  const words = helper.split(/\s+/).map(word => word.replace(/^['"]|['"]$/g, ""));
  words.forEach((word, at) => {
    if (words[at - 1] === "cd") cwd = resolve(cwd, word);
    else if (!word.startsWith("-") && isScript(word)) found.push(resolve(cwd, word));
  });
  return found;
}

export function agentScripts(input: ScriptInput): AgentScript[] {
  const found: [string, AgentScript["from"]][] = [
    ...(input.folderDir && existsSync(input.folderDir) ? folderScripts(input.folderDir) : []).map((path): [string, AgentScript["from"]] => [path, { kind: "folder" }]),
    ...briefScripts(input.brief, input.cwd, input.home).map((path): [string, AgentScript["from"]] => [path, { kind: "brief" }]),
    ...input.duties.flatMap(duty => helperScripts(duty.helper ?? "", input.cwd).map((path): [string, AgentScript["from"]] => [path, { kind: "duty", duty: duty.id, name: duty.name }])),
  ];
  const seen = new Set<string>();
  const out: AgentScript[] = [];
  for (const [path, from] of found) {
    const file = fileAt(path);
    if (!file || seen.has(file.real)) continue;
    seen.add(file.real);
    // A file in a release folder (`.../current` -> `release-<sha>`) carries the time the release was built, not when the script changed.
    out.push({ path, from, modifiedAt: /\/release-[^/]+\//.test(file.real) ? null : file.modifiedAt });
  }
  return out;
}
