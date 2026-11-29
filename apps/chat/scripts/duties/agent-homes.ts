/**
 * Duty helper: one light for the agents whose jobs build outside their home. An agent's home (GET /api/agents `home`) is the folder its
 * threads and jobs take their AGENTS.md, skills and rules from. Where it builds is read from the commits its jobs made in the last 24 h,
 * so a job that only reads another repo moves no count.
 *
 * Usage: [OUTPUT_FILE=<file>] node --import tsx scripts/duties/agent-homes.ts [--server http://127.0.0.1:5184] [--index <file>]
 *   [--agent <id>] [--project <folder>]...
 * `--agent` reads that one agent, a test or archived one too. `--project` adds a folder a commit may sit in, beside every agent's home
 * and the folders of GET /api/projects. The output is `{ lights, counts, flagged }`; without OUTPUT_FILE it prints to stdout.
 */
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import { realAgents } from "./real-agents.ts";

interface Agent { id: string; name: string; home?: string; thread?: string; archived?: boolean; test?: boolean }
interface Job { name: string; thread: string; conversation: number; agent?: { id: string } }
export interface Flag { kind: string; sig: string; item?: string; excerpt: string }

const DAY_MS = 86_400_000;
/**
 * A printed sha counts as the job's own commit when git dates the commit within 10 min of the tool result. Of 521 shas printed on 11-29,
 * the 10 a job printed again from a log it had written were 2.1 to 6.9 min old, and the 10 a job read from another transcript were 14.6
 * min to 34 days old.
 */
const OWN_COMMIT_MS = 10 * 60_000;

/** One commit a job of the agent made: the job's id and name, the sha as printed, and the folder whose repo holds it. */
export interface Build { job: string; name: string; sha: string; folder: string }
/**
 * What one agent's home is read against. `builds` is null when this box holds no thread of the agent, as for an agent on the Mac, and
 * `threadFolder` is the folder its work thread runs in when this box knows it.
 */
export interface HomeRead { agent: Agent; home: string; threadFolder?: string; builds: readonly Build[] | null; notPlaced?: number }

/**
 * The light and its items. An agent is red when more of its jobs committed in one other folder than in its home, or when its work thread
 * runs in another folder than its home. It is measured only by commits: an agent with none in the window is listed as not measured, and
 * the light is amber when no agent was measured.
 */
export function agentHomes(reads: readonly HomeRead[]): { light: Light; counts: Record<string, number>; flagged: Flag[] } {
  const flagged: Flag[] = [];
  const unmeasured: string[] = [];
  let measured = 0;
  for (const { agent, home, threadFolder, builds } of reads) {
    const jobs = new Map<string, Map<string, Build>>();
    for (const build of builds ?? []) {
      if (!jobs.has(build.folder)) jobs.set(build.folder, new Map());
      jobs.get(build.folder)!.set(build.job, build);
    }
    const inHome = jobs.get(home)?.size ?? 0;
    const [other] = [...jobs].filter(([folder]) => folder !== home).sort((a, b) => b[1].size - a[1].size);
    const built = other && other[1].size > inHome ? other : undefined;
    const moved = threadFolder !== undefined && threadFolder !== home;
    if (jobs.size || moved) measured += 1;
    else unmeasured.push(`${agent.name} (${builds === null ? "this box holds none of its threads" : "no commit"})`);
    if (!built && !moved) continue;
    const first = built && [...built[1].values()][0]!;
    const total = new Set((builds ?? []).map(build => build.job)).size;
    const why = [
      ...built ? [`of its jobs that committed in 24 h, ${built[1].size} of ${total} did so in ${built[0]}, such as ${first!.sha} by "${first!.name}", and ${inHome} in its home`] : [],
      ...moved ? [`its work thread runs in ${threadFolder}`] : [],
    ];
    flagged.push({ kind: "home_wrong", sig: `${agent.id}/home`, item: agent.id, excerpt: `${agent.name} (${agent.id}): its home is ${home}, the folder its threads and jobs load AGENTS.md and skills from, and ${why.join(", and ")}` });
  }
  const wrong = flagged.length;
  if (unmeasured.length) flagged.push({ kind: "home_not_measured", sig: "homes/not-measured", excerpt: `${unmeasured.length} agents had no commit by a job in 24 h, so their home is not measured: ${unmeasured.join(", ")}` });
  return {
    light: light("agents whose jobs build outside their home", wrong, "<=", 0, "", measured),
    counts: {
      agents_home_wrong: wrong, agents_home_measured: measured, agents_home_not_measured: unmeasured.length,
      commits_not_placed: reads.reduce((sum, read) => sum + (read.notPlaced ?? 0), 0),
    },
    flagged,
  };
}

const GIT_COMMIT = /(?<!\S)\[[^\]\n]+ ([0-9a-f]{7,40})\] /g;
const COMMIT_MJS = /Committed \d+ file\(s\) as ([0-9a-f]{7,40})\b/g;
const GIT_PUSH = /(?<!\S)To \S+\n((?:[ \t]+\S.*(?:\n|$))+)/g;
const PUSHED_TO = /\.\.\.?([0-9a-f]{7,40})\s/g;
/** The words the three kinds of line share, as a full-text query: `git commit` prints "N file(s) changed", and a push prints "To <url>". */
const COMMIT_WORDS = '"file s as" OR "file changed" OR "files changed" OR "to https github com" OR "to github com"';

/**
 * The shas of the commits a tool result says were made: the line `git commit` prints ("[main 1a2b3c4] message"), the line of
 * auto-sns-agent's commit.mjs ("Committed 2 file(s) as 1a2b3c4"), and the new tip of each ref under a push's "To <url>" line, which is
 * all a commit made with `git commit-tree` prints. A line may follow other words, as in a job's `print(exit_code, output)`.
 */
export function commitShas(text: string): string[] {
  const shas = [...text.matchAll(GIT_COMMIT), ...text.matchAll(COMMIT_MJS)].map(match => match[1]!);
  for (const push of text.matchAll(GIT_PUSH)) shas.push(...[...push[1]!.matchAll(PUSHED_TO)].map(match => match[1]!));
  return [...new Set(shas)];
}

/**
 * Each sha a tool result printed from `since` to `until`, with its thread, conversation and time, from the full-text table of pi-host's
 * index (packages/pi-host/src/durable/index-db.ts).
 */
export function printedCommits(indexFile: string, since: number, until: number): { thread: string; conversation: number; at: number; sha: string }[] {
  const db = new DatabaseSync(indexFile, { readOnly: true });
  try {
    const rows = db.prepare("SELECT thread, conversation, at, text FROM entries WHERE entries MATCH ? AND kind = 'pi.tool-result' AND at >= ? AND at < ?").all(COMMIT_WORDS, since, until) as { thread: string; conversation: number; at: number; text: string }[];
    return rows.flatMap(row => commitShas(row.text).map(sha => ({ thread: row.thread, conversation: Number(row.conversation), at: Number(row.at), sha })));
  } finally {
    db.close();
  }
}

/** The folder each of `threads` runs in, from the index's thread rows; a thread this box does not hold has none. */
export function threadFolders(indexFile: string, threads: readonly string[]): Map<string, string> {
  const db = new DatabaseSync(indexFile, { readOnly: true });
  try {
    const row = db.prepare("SELECT cwd FROM threads WHERE id = ?");
    return new Map(threads.flatMap(thread => { const found = row.get(thread) as { cwd: string } | undefined; return found ? [[thread, found.cwd] as const] : []; }));
  } finally {
    db.close();
  }
}

/** The commits on the refs of `folder`'s repo made since `since`, each with its commit time in ms. A commit on no ref is not among them, and a folder that is no repo has none. */
export function recentCommits(folder: string, since: number): Map<string, number> {
  if (!existsSync(join(folder, ".git"))) return new Map();
  const git = spawnSync("git", ["-C", folder, "log", "--all", `--since=${Math.floor(since / 1000)}`, "--format=%H %ct"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (git.status !== 0) throw new Error(`git log in ${folder} exited ${git.status}: ${git.stderr.trim()}`);
  return new Map(git.stdout.split("\n").filter(Boolean).map(line => { const [sha, seconds] = line.split(" "); return [sha!, Number(seconds) * 1000] as const; }));
}

export const INDEX_FILE = join(homedir(), ".prime/agent/pi-host/durable/index.sqlite");

const real = (folder: string): string => (existsSync(folder) ? realpathSync(folder) : folder);

async function get<T>(server: string, path: string): Promise<T> {
  const res = await fetch(`${server}${path}`);
  if (!res.ok) throw new Error(`GET ${path} answered ${res.status}`);
  return await res.json() as T;
}

/**
 * Each agent's home with the commits its jobs made in the 24 h before `now`. A thread belongs to an agent when it is its work thread or
 * the thread of one of its jobs (GET /api/jobs). A commit sits in the agent's home when the home's repo holds it, else in the first
 * other folder that does: another agent's home, a folder of GET /api/projects or one of `projects`.
 */
export async function homeReads(opts: { server: string; indexFile?: string; agents: readonly Agent[]; projects?: readonly string[]; now: number }): Promise<HomeRead[]> {
  const { server, indexFile = INDEX_FILE, now } = opts;
  const agents = opts.agents.filter(agent => agent.home);
  const jobs = await get<Job[]>(server, "/api/jobs");
  const listed = (await get<{ projects: { path: string }[] }>(server, "/api/projects")).projects.map(project => project.path);
  const ownerOf = new Map(agents.flatMap(agent => [
    ...agent.thread ? [[agent.thread, agent] as const] : [],
    ...jobs.filter(job => job.agent?.id === agent.id).map(job => [job.thread, agent] as const),
  ]));
  const jobName = new Map(jobs.map(job => [`${job.thread}:${job.conversation}`, job.name]));
  const printed = printedCommits(indexFile, now - DAY_MS, now).filter(commit => ownerOf.has(commit.thread));
  const folders = [...new Set([...agents.map(agent => agent.home!), ...listed, ...opts.projects ?? []].map(real))];
  const commits = new Map(folders.map(folder => [folder, [...recentCommits(folder, now - DAY_MS - OWN_COMMIT_MS)]]));
  const own = (folder: string, commit: { sha: string; at: number }): boolean =>
    commits.get(folder)!.some(([sha, at]) => sha.startsWith(commit.sha) && Math.abs(commit.at - at) <= OWN_COMMIT_MS);
  const threads = threadFolders(indexFile, agents.flatMap(agent => agent.thread ?? []));
  return agents.map(agent => {
    const home = real(agent.home!);
    const builds = new Map<string, Build>();
    let notPlaced = 0;
    for (const commit of printed.filter(one => ownerOf.get(one.thread) === agent)) {
      const folder = [home, ...folders].find(one => own(one, commit));
      const key = `${commit.thread}:${commit.conversation}`;
      if (folder) builds.set(`${key}/${commit.sha}`, { job: key, name: jobName.get(key) ?? (commit.thread === agent.thread && commit.conversation === 1 ? `${agent.name}'s work thread` : key), sha: commit.sha, folder });
      else notPlaced += 1;
    }
    const thread = agent.thread ? threads.get(agent.thread) : undefined;
    return { agent, home, ...thread ? { threadFolder: real(thread) } : {}, builds: thread ? [...builds.values()] : null, notPlaced };
  });
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { server: { type: "string" }, index: { type: "string" }, agent: { type: "string" }, project: { type: "string", multiple: true } } });
  const server = values.server ?? process.env.APPS_CHAT_URL ?? "http://127.0.0.1:5184";
  const agents = values.agent
    ? (await get<Agent[]>(server, "/api/agents?test=1&archived=1")).filter(agent => agent.id === values.agent)
    : realAgents(await get<Agent[]>(server, "/api/agents"));
  if (values.agent && !agents.length) throw new Error(`--agent ${values.agent} is no agent of GET /api/agents?test=1&archived=1`);
  const homes = agentHomes(await homeReads({ server, ...values.index ? { indexFile: values.index } : {}, agents, projects: values.project ?? [], now: Date.now() }));
  const json = JSON.stringify({ lights: [homes.light], counts: homes.counts, flagged: homes.flagged }, null, 1);
  if (process.env.OUTPUT_FILE) writeFileSync(process.env.OUTPUT_FILE, json);
  else console.log(json);
}
