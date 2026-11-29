/**
 * Project folders: the checkouts an agent can run in. A thread's cwd picks the AGENTS.md chain, skills and rules Prime's prompt loads
 * (packages/pi-host/src/durable/prime-prompt.ts), so a thread in the home folder runs with no project's rules. The list is `Config.projects`,
 * kept to the folders that exist on this box. The maker of a new agent names its folder: the API refuses a real agent with none, and only
 * a server with `Config.projectDefault`, the fixture, falls back to the first. The Create agent dialog starts on the folder most real
 * agents of the box run in (`usualProject`, `App.projects`), which the owner sees and can change.
 */
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, relative, resolve } from "node:path";
import type { ProjectList } from "../web/src/lib/api/types.ts";
import type { Config } from "./config.ts";

/** A cwd the server will not give a thread; the HTTP layer answers it with 400. */
export class CwdRefused extends Error {}

const isFolder = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

/** True for the home folder and every folder above it, where no project's AGENTS.md applies. */
export function isNoProject(cwd: string, home: string): boolean {
  const up = relative(resolve(cwd), resolve(home));
  return up === "" || (!up.startsWith("..") && !isAbsolute(up));
}

export function projectList(config: Pick<Config, "projects" | "home" | "projectDefault">): ProjectList {
  const projects = [...new Set(config.projects.map(path => resolve(path)))]
    .filter(path => isFolder(path) && !isNoProject(path, config.home))
    .map(path => ({ path, name: basename(path) }));
  return { projects, default: config.projectDefault === "first" ? projects[0]?.path ?? null : null, home: resolve(config.home) };
}

/**
 * The folder of `folders` that most of `homes`, the homes of a box's real agents, name: what the Create agent dialog starts on, so the
 * owner's name-then-Create makes an agent where nearly all of them work. A tie goes to the folder listed first; none when no agent runs in
 * a listed folder.
 */
export function usualProject(folders: readonly string[], homes: readonly string[]): string | undefined {
  const count = (folder: string) => homes.filter(home => home === folder).length;
  return folders.reduce<string | undefined>((best, folder) => (count(folder) > (best === undefined ? 0 : count(best)) ? folder : best), undefined);
}

/** The refusal of a new thread whose maker named no folder, with the folders `listed` on its box. */
const unnamed = (listed: readonly string[]): CwdRefused =>
  new CwdRefused(`Name the project folder in cwd: the checkout of the repo the agent works on${listed.length ? `, such as ${listed.join(" or ")}` : ""}. A new agent gets no default folder, because its folder picks the AGENTS.md, skills and rules it reads.`);

/** The cwd a new or moved thread gets: the given folder once it passes the checks. With none given it refuses; `App.createAgent` decides who gets a default. */
export function projectCwd(config: Pick<Config, "projects" | "home" | "projectDefault">, cwd: string | undefined): string {
  if (cwd === undefined || cwd.trim() === "") throw unnamed(projectList(config).projects.map(p => p.path));
  if (!isAbsolute(cwd)) throw new CwdRefused(`A project folder is an absolute path, got ${JSON.stringify(cwd)}.`);
  const path = resolve(cwd);
  if (isNoProject(path, config.home)) {
    throw new CwdRefused(`A project folder is needed: ${path} is ${path === resolve(config.home) ? "the home folder" : "above the home folder"}, where no project's AGENTS.md, skills or rules load. Pick a checkout such as ${projectList(config).projects[0]?.path ?? "a repo folder"}.`);
  }
  if (!isFolder(path)) throw new CwdRefused(`A project folder must exist on this box, and ${path} does not.`);
  return path;
}

/**
 * The cwd a new thread gets on another box, from what its relay said in `hello` (`BoxInfo`): the given folder when it is absolute, below the
 * box's home and one of its project checkouts or inside one. With none given it refuses, as `projectCwd` does. This server cannot look at
 * that box's disk, so the checkouts its relay listed are the folders that exist there.
 */
export function boxCwd(info: { box: string; home: string; projects: string[] }, cwd: string | undefined): string {
  if (cwd === undefined || cwd.trim() === "") throw unnamed(info.projects);
  if (!isAbsolute(cwd)) throw new CwdRefused(`A project folder is an absolute path, got ${JSON.stringify(cwd)}.`);
  const path = resolve(cwd);
  if (isNoProject(path, info.home)) throw new CwdRefused(`A project folder is needed: ${path} is the home folder of ${info.box} or above it, where no project's AGENTS.md, skills or rules load.`);
  if (!info.projects.some(project => path === project || path.startsWith(`${project}/`))) {
    throw new CwdRefused(`A project folder on ${info.box} is one of its checkouts (${info.projects.join(", ") || "none"}) or a folder inside one, and ${path} is not.`);
  }
  return path;
}
