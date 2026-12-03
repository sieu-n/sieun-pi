/**
 * The ops the agent relay answers on its own box: a wake's shell check, the box's info, reads and writes of agent folders, and the
 * instruction files a thread's cwd loads.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir, hostname, platform } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { instructionFiles } from "../../../apps/chat/server/agent-folder.ts";
import { memoryRequest, type MemoryAnswer, type MemoryRequest } from "../../../packages/pi-harness/src/core/memory-store.ts";
import { migrateMemory } from "../../../packages/pi-harness/src/core/store.ts";
import { removeEgressLog } from "../../../packages/pi-host/src/durable/fence-log.ts";
import { defaultProjects, SCRATCH_NAME, type BoxInfo, type InstructionsAnswer } from "./protocol.ts";

/** How much of a check's output comes back; the same tail as legacy wakes.ts CHECK_TAIL. */
const CHECK_TAIL = 1500;
const PATH_WITH_LOCAL = [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", process.env.PATH ?? ""].join(":");

export interface CheckAnswer { ok: boolean; code: number | null; output: string }

/** The job tags a check carries only when apps/chat names the job that set it (apps/chat wakes.ts `jobTags`), never from this process. */
const JOB_TAGS = ["LC_PRIME_JOB", "PI_HOST_CONVERSATION"];

/** The `tags` of a `check` request: the job tags with string values, and nothing else. */
export function checkTags(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => JOB_TAGS.includes(entry[0]) && typeof entry[1] === "string"));
}

/**
 * Runs a check wake's command with sh from home, tagged LC_PRIME_SESSION=<session>@<short host> and the job `tags` as legacy wakes.ts runCheck
 * does, and also gives its exit code (null when killed).
 */
export function runCheck(command: string, timeoutMs: number, session?: string, tags: Record<string, string> = {}): Promise<CheckAnswer> {
  return new Promise(resolve => {
    const own = Object.fromEntries(Object.entries(process.env).filter(([key]) => !JOB_TAGS.includes(key)));
    const env = { ...own, PATH: PATH_WITH_LOCAL, ...session ? { LC_PRIME_SESSION: `${session}@${hostname().split(".")[0]}` } : {}, ...tags };
    execFile("sh", ["-c", command], { cwd: homedir(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`.slice(-CHECK_TAIL);
      const code = !error ? 0 : typeof error.code === "number" ? error.code : null;
      // A silent failing check printed Node's "Command failed: sh -c <command>", repeating the command in 300 of 374 deadline wakes (d10, 12-02).
      resolve({ ok: !error, code, output: error && !output.trim() ? (code === null ? error.message : `exit ${code}`) : output });
    });
  });
}

export function boxInfo(box: string, home: string, agentsDir: string): BoxInfo {
  return { box, platform: platform(), home, projects: defaultProjects(home).filter(path => existsSync(path)), agentsDir };
}

const expand = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/**
 * The real path `asked` names when it lies under agentsDir, else an Error. A path that does not exist yet resolves through its nearest existing
 * parent, so a write may make new folders inside an agent folder but a symlink cannot lead out of agentsDir.
 */
async function underAgents(asked: unknown, agentsDir: string): Promise<string> {
  if (typeof asked !== "string" || !isAbsolute(expand(asked))) throw new Error("path must be absolute or start with ~/");
  const base = await realpath(agentsDir).catch(() => agentsDir);
  let probe = expand(asked);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = join(await realpath(probe), ...rest);
      if (real === base || real.startsWith(base + sep)) return real;
      break;
    } catch {
      if (dirname(probe) === probe) break;
      rest.unshift(basename(probe));
      probe = dirname(probe);
    }
  }
  throw new Error(`path is outside ${agentsDir}`);
}

export type FileGet = { exists: false } | { exists: true; text: string; size: number; modifiedAt: number };

export async function fileGet(args: Record<string, unknown>, agentsDir: string): Promise<FileGet> {
  const path = await underAgents(args.path, agentsDir);
  const info = await stat(path).catch(() => null);
  if (!info) return { exists: false };
  if (!info.isFile()) throw new Error(`${path} is not a file`);
  return { exists: true, text: await readFile(path, "utf8"), size: info.size, modifiedAt: info.mtimeMs };
}

/** Writes `text` (or `content`) to the file atomically, making its folders, or removes it on `delete: true`. */
export async function filePut(args: Record<string, unknown>, agentsDir: string): Promise<Record<string, never>> {
  const path = await underAgents(args.path, agentsDir);
  if (args.delete === true) {
    await rm(path, { force: true });
    return {};
  }
  const text = typeof args.text === "string" ? args.text : args.content;
  if (typeof text !== "string") throw new Error("file_put needs text, or delete: true");
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, path);
  return {};
}

/**
 * Removes a whole agent folder, a direct child of agentsDir, with what is in it; answers whether it was there. The chat server asks it only for
 * an archived test agent's folder (folder-copy.ts `dropSpent`), since archiving a test agent on this box left its folder here (p521, 12-02).
 * With `scratch` it removes that one folder of ~/scratch instead, by its exact name (`SCRATCH_NAME`): the archived test agent's work or comm
 * thread's own scratch folder, which its archive left on the Mac on 12-02 (c273). With `egress`, an agent id, it removes that agent's
 * egress log file (pi-host fence-log.ts `removeEgressLog`).
 */
export async function folderRemove(args: Record<string, unknown>, agentsDir: string): Promise<{ removed: boolean }> {
  if (args.egress !== undefined) return { removed: removeEgressLog(String(args.egress)) };
  if (args.scratch !== undefined) {
    // Destructive on shared state: one ~/scratch folder named <thread uuid>-<conversation>, never a pattern, ~/scratch itself or a deeper path.
    if (typeof args.scratch !== "string" || !SCRATCH_NAME.test(args.scratch)) throw new Error("folder_remove scratch takes one <thread>-<conversation> name");
    const dir = join(homedir(), "scratch", args.scratch);
    const there = existsSync(dir);
    await rm(dir, { recursive: true, force: true });
    return { removed: there };
  }
  const path = await underAgents(args.path, agentsDir);
  // Destructive on shared state: only one agent's own folder, never agentsDir itself or a path deeper or outside it.
  if (dirname(path) !== await realpath(agentsDir).catch(() => agentsDir)) throw new Error(`folder_remove takes one agent folder directly under ${agentsDir}`);
  const there = existsSync(path);
  await rm(path, { recursive: true, force: true });
  return { removed: there };
}

/**
 * One request on an agent's memory store (`memory.sqlite` in `dir`, an agent's `harness` folder), which the chat server's Agents tab sends
 * because a store of tens of thousands of entries is read by page and search, not as one file (pi-harness `memory-store.ts`).
 */
export async function memoryOp(args: Record<string, unknown>, agentsDir: string): Promise<MemoryAnswer> {
  const dir = await underAgents(args.dir, agentsDir);
  const request = args.request as MemoryRequest | undefined;
  if (!request || typeof request !== "object" || typeof request.action !== "string") throw new Error("memory needs a request with an action");
  // This relay runs from the same release as the box's pi-host, which reads memory.sqlite, so entries an older writer left in the file move now.
  await migrateMemory(dir);
  return memoryRequest(dir, request);
}

/** The AGENTS.md chain for `cwd` on this box and Prime's global AGENTS.md in `<home>/.prime/agent`, the agent dir pi-host runs with here. */
export function instructions(args: Record<string, unknown>, home: string): InstructionsAnswer {
  if (typeof args.cwd !== "string" || !isAbsolute(args.cwd)) throw new Error("instructions needs an absolute cwd");
  return { cwdExists: existsSync(args.cwd), files: instructionFiles(args.cwd, join(home, ".prime", "agent")) };
}
