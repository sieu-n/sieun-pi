import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { jobLive, livePaths } from "./job-live.ts";
import { parseJobTag, piJobState, piRootJobState, type PiJobState } from "./pi-job.ts";
import { fileArchived } from "./session-file-end.ts";

/**
 * The d2 orphan reaper on us-metal02: it lists the processes whose owning Prime session ended over ENDED_FOR_MS ago and stops them. On 10-28 a
 * Mac job (01a183f7) started a headful Chrome driver on this box over ssh, and it ran 2 days after the job ended, polling staging and making
 * 2,320 Convex failures, until a home report job killed it at about 06:27Z on 10-31. The chat service's job end (job-leftovers.ts) stops strays
 * only when a job is deleted or archived, and only those whose env names its session, so a finished job or one that ran here over ssh kept them.
 *
 * A process's owner comes from its own env or from the process group it belongs to: RLM_SESSION_DIR (a box kernel's children and the systemd-run
 * units the sieun-rules shim starts), RLM_HARNESS_STATE_DIR, or LC_PRIME_SESSION, the session id a kernel sets so ssh sends it to this box with
 * the other LC_* variables (sshd here accepts LC_*). Chrome overwrites its environ with its title, so a Chrome takes the owner of the group it
 * runs in. A group is a transient systemd user service (one systemd-run unit) or else the tree under the topmost process below systemd --user,
 * pid 1 or an sshd. A group with no owner signal is listed and never signalled. Prime's own processes and everything under a live kernel, the
 * shared services (pm2 and the Convex watcher under it, Aside, cua-driver) and every process of a unit with a unit file (the chat services and
 * the Prime daemon) or of a Docker container scope are never in a group.
 *
 * A container's processes run under containerd-shim with no owner in their env, so a container is a group of its own, read from the label
 * ai.virev.owner that the sieun-rules docker shim (unit-env/docker) adds to each `docker run` and `docker create`. On 11-13 the ClickHouse rig
 * fh-ch-test still held 1.3 GiB, 3 days after the follower-history job 01a1c526 started it and 7 h after that job was deleted. A container with a
 * restart policy is a standing service, such as the auto-sns-agent compose stack or the slack-green runners, and is never in a group.
 *
 * A pi-host thread is the owner's chat and lives for weeks, so what a job of it started is judged by the job: a unit's, a detached process's
 * and a container's tags also name LC_PRIME_JOB, the jobs it was started in (`pi-job.ts`), and it stops once that job has ended over
 * ENDED_FOR_MS ago, while the thread lives on. On 11-30 the fixture server p466dd-fix0.service of a job of thread 72ba1ed2 had run 15 h,
 * held as its thread's. A process with no tag of its own that sits in a kernel's scope `pi-rlm-kernel-*.scope` takes that kernel's
 * conversation (`kernelScopes`): a `vite.mjs serve` with a cleared env ran 25.8 h in the scope of a job removed 10 h before. A pi-host
 * thread that is itself a job, started with rlm.create_session or by a duty, ends when it has no task and no wake left (`piRootJobState`),
 * since nothing archives it: `node /tmp/upg-test.mjs child` of the job thread c3ee453c listened on every address for 15.7 h after its run.
 */

/** How long an owner must have ended before its processes stop: the 1 h mac-management asked for on 10-31 after the 47811 driver ran 2 days. */
export const ENDED_FOR_MS = 3_600_000;
/** SIGTERM first, then SIGKILL after this long if the same process still runs (the owner's 10-15 ask, as job-leftovers.ts KILL_AFTER_MS). */
export const KILL_AFTER_MS = 10_000;
/**
 * How often the Komodo Procedure m02-orphan-reaper runs scripts/orphan-reap.ts: schedule "40 11-59/15 * * * *" in auto-sns-agent
 * apps/infra/komodo/stacks.json. A group stays up to this long past ENDED_FOR_MS before that reaper reaches it, so the d2 count leaves those out:
 * on 11-23 the 09:23Z d2 run counted mac-install51-01a20228.service, whose owner ended at 08:12Z, 1.5 min before the reaper's 09:26:40Z run.
 */
export const REAP_EVERY_MS = 900_000;

/** One process as `worker-footprint.py --owners` prints it. */
export interface ProcRow {
  pid: number; ppid: number; started: number | null; bytes: number | null; command: string;
  sessionDir: string | null; harnessSession: string | null; lcSession: string | null; sshFrom: string | null;
  prime: boolean; shared: boolean; cgroup: string | null; cwd: string | null;
  /** PRIME_OWNER_UNIT: the unit that started a transient unit no session owns, such as take-in.service for a land queue's convex-save-check runner. */
  ownerUnit?: string | null;
  /** LC_PRIME_JOB, the pi-host jobs a process was started in, and whether its env carries UNIT_OUTLIVES_JOB (`pi-job.ts`). */
  lcJob?: string | null;
  outlivesJob?: boolean;
}

/** The session a group's env names: `dir` is its RLM_SESSION_DIR when it ran on this box, `host` the box its kernel runs on. */
/**
 * `job` is set for what a pi-host thread's job started: the jobs its tag names, and whether it was started to outlive its own job.
 * `outlives` marks what a thread's root conversation started with UNIT_OUTLIVES_JOB, which stays until the thread is archived.
 */
export interface Owner { session: string; host: string; dir?: string; job?: { jobs: number[]; outlives: boolean }; outlives?: boolean }
/** The label of the pi-host job that started a container, and of one started to outlive it (pi-host unit-tag/docker). */
export const JOB_LABEL = "ai.virev.job";
export const OUTLIVES_LABEL = "ai.virev.outlives-job";
/** `container` names a Docker container group, which has no pids of its own to signal and stops with `docker stop`. */
export interface Group { key: string; unit?: string; container?: string; root: number; pids: number[]; bytes: number; started: number | null; command: string; owners: Owner[] }

/** "unreachable" is an owner on a host that did not answer, which a later run reads again; on 11-04 a Mac job's walk rig read as orphan_unknown for 3 d2 runs while the Mac slept. */
export type Verdict = { state: "live"; why: string } | { state: "ended"; at: number; why: string } | { state: "unknown"; why: string } | { state: "unreachable"; why: string };

/** What the reaper knows of one session from its host's roster, the wakes and its transcript. */
export interface SessionFacts {
  rosterStatus?: string | undefined; live?: string | null; topLevel: boolean; archived?: boolean | undefined;
  /** The transcript's mtime in ms, null when no transcript was found. */
  endedAt: number | null;
  /** Why a session above it is live, else null: a live parent may still use its child's rig. A top-level parent counts only while it runs or a wake or queued run waits. */
  parentLive?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Processes that serve the owner's own tools from outside any agent session. */
const PROTECTED_COMMAND = /(^|\/)convex( |$).*\bdev\b|chat-service-cli\.mjs|\.vscode-server\/|^sshd|^ssh: .*\[mux\]$|sieun-rules\/src\/send-check\.ts/;

/** The user unit a cgroup path ends in, if it lies under a user manager: `.../user@1001.service/app.slice/<unit>`. */
export function unitOf(cgroup: string | null): string | null {
  const match = /\/user@\d+\.service\/(?:[^/]+\.slice\/)*([^/]+\.(?:service|scope))$/.exec(cgroup ?? "");
  return match ? match[1]! : null;
}

/** A Docker container's cgroup, under any slice: Docker's cgroup-parent is dev.slice on us-metal02, and Komodo Stacks set others. A
 * container is judged as a whole by containerGroups, from its owner label, never process by process. */
const DOCKER_SCOPE = /\/docker-[0-9a-f]+\.scope$/;

const hasUnitFile = (unit: string, files: ReadonlySet<string>): boolean => files.has(unit) || files.has(unit.replace(/@[^.]*\./, "@."));

/**
 * The groups of processes that no Prime process, shared service or unit with a unit file holds. `unitFiles` are the names
 * `systemctl --user list-unit-files` prints; a service without one is a transient systemd-run unit and is one group.
 */
export function groupProcesses(rows: readonly ProcRow[], unitFiles: ReadonlySet<string>, hostOf: (address: string) => string, here: string, scopes: KernelScopes = new Map()): Group[] {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const service = (row: ProcRow): string | null => { const unit = unitOf(row.cgroup); return unit?.endsWith(".service") ? unit : null; };
  // An owner named komodo:<stack>/<service> is a Komodo-managed container, such as komodo:box-services/ci-cache, which has no unit file.
  const keptUnit = (unit: string | null | undefined): boolean =>
    !!unit && (unit.startsWith("komodo:") || (unit !== "prime-agent-daemon.service" && hasUnitFile(unit, unitFiles)));
  // A runner unit that take-in.service's timer run started belongs to take-in.service as much as its own processes do: from 18:06Z on 11-03
  // every d2 run listed one convex-save-check-land-object unit (6 processes, 5.3 GB) as an orphan of no owner.
  const kept = (row: ProcRow): boolean =>
    row.prime || row.shared || PROTECTED_COMMAND.test(row.command) || (row.cgroup ?? "").includes("/system.slice/") || DOCKER_SCOPE.test(row.cgroup ?? "")
    || keptUnit(service(row)) || keptUnit(row.ownerUnit);
  const boundary = (row: ProcRow | undefined): boolean => !row || row.pid <= 1 || /(^|\/)systemd --user/.test(row.command) || /^sshd/.test(row.command);
  /** The topmost process below a boundary, or null when the chain passes a Prime process, a shared service or a kept unit. */
  const rootOf = (row: ProcRow): number | null => {
    let current = row;
    for (let hops = 0; hops < 128; hops++) {
      if (kept(current)) return null;
      const parent = byPid.get(current.ppid);
      if (boundary(parent)) return current.pid;
      current = parent!;
    }
    return null;
  };
  const groups = new Map<string, Group>();
  for (const row of rows) {
    if (boundary(row)) continue;
    const root = rootOf(row);
    if (root === null) continue;
    const unit = service(row);
    const key = unit && unit !== "prime-agent-daemon.service" ? `unit:${unit}` : `tree:${root}`;
    const group = groups.get(key) ?? { key, ...unit && key.startsWith("unit:") ? { unit } : {}, root, pids: [], bytes: 0, started: null, command: "", owners: [] };
    group.pids.push(row.pid);
    group.bytes += row.bytes ?? 0;
    if (row.started !== null && (group.started === null || row.started < group.started)) { group.started = row.started; group.command = row.command; group.root = row.pid; }
    const owner = ownerOf(row, hostOf, here, scopes.get(unitOf(row.cgroup) ?? ""));
    if (owner && !group.owners.some(known => ownerKey(known) === ownerKey(owner))) group.owners.push(owner);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** The owner a process's env names: its RLM_SESSION_DIR, the session of RLM_HARNESS_STATE_DIR, or LC_PRIME_SESSION from the box its ssh came from. */
/**
 * A pi-host job's tag LC_PRIME_JOB adds the job to the thread the tag names. `scope` is the kernel whose scope the process sits in, if any:
 * it names the thread of a process with no tag, and the job of one whose tag names only the thread.
 */
export function ownerOf(row: ProcRow, hostOf: (address: string) => string, here: string, scope?: KernelScope): Owner | null {
  // A pi-host thread's kernel dir (`pi-host/durable/session-artifacts/<uuid>-<pid>`) names no Prime transcript, so its LC_PRIME_SESSION tag decides:
  // on 11-04 four convex-save-check runners of two live pi-host threads read as orphan_unknown through that dir.
  const prime = row.sessionDir !== null && row.sessionDir.includes("/session-artifacts/") && !row.sessionDir.includes("/pi-host/durable/");
  if (prime && row.sshFrom === null) return { session: sessionOfDir(row.sessionDir!) ?? "", host: here, dir: row.sessionDir! };
  if (row.harnessSession && UUID.test(row.harnessSession) && row.sshFrom === null) return { session: row.harnessSession, host: here };
  const tag = /^([0-9a-f-]{36})(?:@(.+))?$/.exec(row.lcSession ?? "");
  const scoped = scope && scope.conversation > 1 ? { thread: scope.thread, jobs: [scope.conversation] } : null;
  if (!tag || !UUID.test(tag[1]!)) return scope ? { session: scope.thread, host: here, ...scoped ? { job: { jobs: scoped.jobs, outlives: false } } : {} } : null;
  const named = parseJobTag(row.lcJob);
  const job = named?.thread === tag[1] ? named : scoped?.thread === tag[1] ? scoped : null;
  return { session: tag[1]!, host: tag[2] ? hostOf(tag[2]) : row.sshFrom ? hostOf(row.sshFrom) : here,
    ...job ? { job: { jobs: job.jobs, outlives: row.outlivesJob === true } } : row.outlivesJob ? { outlives: true } : {} };
}

/** A kernel's scope: the thread and the conversation its relay socket names. */
export interface KernelScope { thread: string; conversation: number }
export type KernelScopes = ReadonlyMap<string, KernelScope>;

/**
 * The pi-host kernel scopes on this box by unit name, from the files systemd keeps for transient units (`dir`), whose Description holds the
 * relay's command with `--socket .../kernel-<thread id>-<conversation>.sock` (pi-host thread-units.ts reads the same files).
 */
export async function kernelScopes(dir = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "transient")): Promise<Map<string, KernelScope>> {
  const scopes = new Map<string, KernelScope>();
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.startsWith("pi-rlm-kernel-") || !name.endsWith(".scope")) continue;
    const found = /^Description=.*kernel-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)\.sock/m.exec(await readFile(join(dir, name), "utf8").catch(() => ""));
    if (found) scopes.set(name, { thread: found[1]!, conversation: Number(found[2]) });
  }
  return scopes;
}

export const OWNER_LABEL = "ai.virev.owner";

/** A running container as `docker inspect` prints it, with only the fields `containerGroups` reads. */
export interface InspectedContainer {
  Name: string; Path?: string; Args?: readonly string[] | null; State?: { Pid?: number; StartedAt?: string };
  Config?: { Image?: string; Labels?: Readonly<Record<string, string>> | null }; HostConfig?: { RestartPolicy?: { Name?: string } };
}

/** One group per running container that carries OWNER_LABEL and no restart policy; the label holds LC_PRIME_SESSION or an RLM_SESSION_DIR. */
export function containerGroups(containers: readonly InspectedContainer[], hostOf: (address: string) => string, here: string, bytesOf: (pid: number) => number = () => 0): Group[] {
  return containers.flatMap(container => {
    const label = container.Config?.Labels?.[OWNER_LABEL] ?? "";
    const restart = container.HostConfig?.RestartPolicy?.Name ?? "";
    if (!label || (restart !== "" && restart !== "no")) return [];
    const dir = label.startsWith("/");
    const owner = ownerOf({ pid: 0, ppid: 0, started: null, bytes: null, command: "", sessionDir: dir ? label : null, harnessSession: null, lcSession: dir ? null : label,
      sshFrom: null, prime: false, shared: false, cgroup: null, cwd: null,
      lcJob: container.Config?.Labels?.[JOB_LABEL] ?? null, outlivesJob: Boolean(container.Config?.Labels?.[OUTLIVES_LABEL]) }, hostOf, here);
    if (!owner) return [];
    const name = container.Name.replace(/^\//, "");
    const pid = container.State?.Pid ?? 0;
    const started = Date.parse(container.State?.StartedAt ?? "");
    return [{ key: `container:${name}`, container: name, root: pid, pids: [], bytes: pid ? bytesOf(pid) : 0, started: Number.isNaN(started) ? null : started / 1000,
      command: [container.Config?.Image ?? "", container.Path ?? "", ...container.Args ?? []].filter(Boolean).join(" "), owners: [owner] }];
  });
}

/** The hosts.json name of a box from its hostname (`LC_PRIME_SESSION`'s host) or its address (`SSH_CONNECTION`), else the text itself. */
export function hostMatcher(hosts: readonly { name: string; hostname: string; address: string }[]): (text: string) => string {
  const short = (name: string): string => name.split(".")[0]!.toLowerCase();
  return text => hosts.find(host => host.address === text || short(host.hostname) === short(text) || host.name.toLowerCase() === text.toLowerCase())?.name ?? text;
}

/** A root chat's dir is `session-artifacts/<uuid>`, whose name is its id; a job's dir `.../sub-<x>` gets its id from rlm-subagent.json, read later. */
export function sessionOfDir(dir: string): string | null {
  const name = basename(dir.replace(/\/+$/, ""));
  return UUID.test(name) ? name : null;
}

/** Whether a session's processes may stop: live while its roster says running or idle, a wake or queued run waits, it is an unarchived top-level chat, or a session above it is live. */
export function verdict(facts: SessionFacts): Verdict {
  if (facts.rosterStatus === "running" || facts.rosterStatus === "idle") return { state: "live", why: `its roster status is ${facts.rosterStatus}` };
  if (facts.live) return { state: "live", why: facts.live };
  if (facts.topLevel && !facts.archived) return { state: "live", why: "it is a top-level chat, which stays live until it is archived" };
  if (facts.parentLive) return { state: "live", why: facts.parentLive };
  if (facts.endedAt === null) return { state: "unknown", why: "no transcript of it was found" };
  return { state: "ended", at: facts.endedAt, why: facts.archived ? "it is archived" : "it is not resident and nothing waits to wake it" };
}

export interface Decision { stop: Group[]; held: { group: Group; why: string }[]; unknown: Group[] }

/**
 * Workers that serve only the process that started them: a vitest fork worker and Python's multiprocessing forkserver and resource tracker.
 * One at a group's root has lost that process, so nothing can reach it whoever its owner is. On 11-03 eleven forkserver groups of
 * crawler-v3's test_account_fill_db.py (5 to 12 h old, about 300 MB each) and four vitest fork workers (0.5 to 0.7 GB each) sat under
 * systemd --user, held because the chats their env named were still live.
 */
// worker-footprint.py cuts a command at 200 characters, before a vitest worker's forks.js, so the vitest form is the --require it starts with.
const PARENT_ONLY = /--require \S*node_modules\/vitest\/suppress-warnings\.cjs|from multiprocessing\.(forkserver|resource_tracker) import main/;

/**
 * Splits the groups: stop a parent-only worker that lost its parent (PARENT_ONLY) and is over ENDED_FOR_MS old, and a group when every owner it names ended over ENDED_FOR_MS ago, hold it when any owner is live or ended more recently
 * or when `unitHolds` names its unit (a live session recorded the unit with board.own; on 10-31 a child started check4-sampler.service and
 * ended, and its parent 01a1935d recorded the unit and still waited on a wake to use it),
 * hold it while an owner's host does not answer, and list a group with no owner or an owner with no transcript as unknown. Only a group whose root left its parent (now under systemd --user,
 * pid 1 or an sshd) or that is a transient unit is listed as unknown, so a terminal's own shell is no unknown orphan.
 */
export function decide(groups: readonly Group[], verdicts: ReadonlyMap<string, Verdict>, now: number, unitHolds: ReadonlyMap<string, string> = new Map()): Decision {
  const decision: Decision = { stop: [], held: [], unknown: [] };
  for (const group of groups) {
    const owned = group.unit ? unitHolds.get(group.unit) : undefined;
    if (owned) { decision.held.push({ group, why: owned }); continue; }
    if (PARENT_ONLY.test(group.command) && group.started !== null && now - group.started * 1000 >= ENDED_FOR_MS) { decision.stop.push(group); continue; }
    if (!group.owners.length) { decision.unknown.push(group); continue; }
    const read = group.owners.map(owner => ({ owner, verdict: verdicts.get(ownerKey(owner)) ?? { state: "unknown", why: "not read" } as Verdict }));
    const live = read.find(entry => entry.verdict.state === "live");
    if (live) { decision.held.push({ group, why: `${live.owner.session} on ${live.owner.host} is live: ${live.verdict.why}` }); continue; }
    if (read.some(entry => entry.verdict.state === "unknown")) { decision.unknown.push(group); continue; }
    const away = read.find(entry => entry.verdict.state === "unreachable");
    if (away) { decision.held.push({ group, why: `${away.owner.session} on ${away.owner.host} could not be read: ${away.verdict.why}` }); continue; }
    const endedAt = Math.max(...read.map(entry => (entry.verdict as { at: number }).at));
    if (now - endedAt < ENDED_FOR_MS) { decision.held.push({ group, why: `its owner ended at ${new Date(endedAt).toISOString()}, under 1 h ago` }); continue; }
    decision.stop.push(group);
  }
  return decision;
}

export const ownerKey = (owner: Owner): string => `${owner.host}/${owner.session}${owner.job ? `:${owner.job.jobs.join("/")}` : ""}${owner.job?.outlives || owner.outlives ? "+" : ""}`;

/** When a stopped group became due as decide() reads it: a parent-only worker ENDED_FOR_MS after its start, any other group ENDED_FOR_MS after its last owner ended. */
export function dueAt(group: Group, verdicts: ReadonlyMap<string, Verdict>): number | null {
  if (PARENT_ONLY.test(group.command) && group.started !== null) return group.started * 1000 + ENDED_FOR_MS;
  const ends = group.owners.map(owner => verdicts.get(ownerKey(owner))).flatMap(read => read?.state === "ended" ? [read.at] : []);
  return ends.length ? Math.max(...ends) + ENDED_FOR_MS : null;
}

/** Whether the 15 min reaper (REAP_EVERY_MS) should already have stopped a group the d2 run stops; a group with no due time counts. */
export const missedByReaper = (group: Group, verdicts: ReadonlyMap<string, Verdict>, now: number): boolean => {
  const due = dueAt(group, verdicts);
  return due === null || now - due >= REAP_EVERY_MS;
};

// ---- reads ----

function run(command: string, args: readonly string[], timeout = 60_000): Promise<string> {
  return new Promise((done, fail) => execFile(command, args, { maxBuffer: 256 << 20, timeout }, (error, stdout) => error ? fail(error) : done(stdout)));
}

const HELPER = new URL("./worker-footprint.py", import.meta.url).pathname;
export const readProcesses = async (): Promise<ProcRow[]> => (JSON.parse(await run("python3", [HELPER, "--owners"])) as { processes: ProcRow[] }).processes;

/** The memory of a container's cgroup, read through its init pid; 0 when either read fails. */
function cgroupBytes(pid: number): number {
  try {
    const path = readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find(line => line.startsWith("0::"))?.slice(3);
    return path ? Number(readFileSync(`/sys/fs/cgroup${path}/memory.current`, "utf8").trim()) || 0 : 0;
  } catch { return 0; }
}

/** The groups of the running containers with an owner label; none on a box with no docker. */
export async function readContainerGroups(hostOf: (address: string) => string, here: string): Promise<Group[]> {
  const ids = (await run("docker", ["ps", "-q", "--filter", `label=${OWNER_LABEL}`]).catch(() => "")).split("\n").filter(Boolean);
  if (!ids.length) return [];
  const listed = await run("docker", ["inspect", ...ids]).catch(() => "[]");
  return containerGroups(JSON.parse(listed) as InspectedContainer[], hostOf, here, cgroupBytes);
}

export async function readUnitFiles(): Promise<Set<string>> {
  const text = await run("systemctl", ["--user", "list-unit-files", "--type=service", "--no-legend", "--no-pager"]);
  return unitFileNames(text);
}

/** The unit files `systemctl --user list-unit-files` lists, without the transient units systemd-run made, which it lists too. */
export const unitFileNames = (text: string): Set<string> =>
  new Set(text.split("\n").map(line => line.trim().split(/\s+/)).filter(([name, state]) => name && state !== "transient").map(([name]) => name!));

interface RosterRow { sessionId?: string; rosterStatus?: string; lifecycle?: string; runtimeKind?: string }
const rosterOf = (text: string): Map<string, RosterRow> =>
  new Map(((JSON.parse(text) as { sessions?: RosterRow[] }).sessions ?? []).flatMap(row => row.sessionId ? [[row.sessionId, row] as const] : []));

const mtime = (file: string): Promise<number | null> => stat(file).then(info => info.mtimeMs, () => null);
const artifacts = (home: string): string => join(home, ".prime", "agent", "session-artifacts");

/** The session id and transcript of a box session dir: a root's `<uuid>` names itself, a job's rlm-subagent.json names its transcript. */
async function dirSession(dir: string, home: string): Promise<{ session: string; transcript: string; topLevel: boolean } | null> {
  const own = sessionOfDir(dir);
  if (own && dirname(dir) === artifacts(home)) return { session: own, transcript: join(home, ".prime", "agent", "sessions", `${own}.jsonl`), topLevel: true };
  const record = await readFile(join(dir, "rlm-subagent.json"), "utf8").then(text => JSON.parse(text) as { sessionFile?: unknown }, () => null);
  const file = typeof record?.sessionFile === "string" ? record.sessionFile : null;
  if (file) return { session: basename(file, ".jsonl"), transcript: file, topLevel: false };
  // A child's `<parent>/session-artifacts/<uuid>` dir holds its kernel state; its transcript lies in the parent's `sub-<x>` dir.
  if (!own || basename(dirname(dir)) !== "session-artifacts") return null;
  const parent = dirname(dirname(dir));
  for (const entry of await readdir(parent).catch(() => [] as string[])) {
    const transcript = join(parent, entry, `${own}.jsonl`);
    if (entry.startsWith("sub-") && await mtime(transcript) !== null) return { session: own, transcript, topLevel: false };
  }
  return null;
}

/** `list` prints a host's `prime-agent list --json` (the sessions its daemon holds), `remote` runs a shell command on another host. */
/** `piThread` reads a pi-host thread's row from its durable index, null when no thread has that id. */
/** `archived` reads whether a saved session file is archived (session-file-end.ts), null when it does not read. */
/** `piJob` reads whether the jobs of a pi-host thread still work (`pi-job.ts` `piJobState`), on this box or on `host`, null when the thread's file or a job's record is missing. */
export interface ReadContext { here: string; home: string; dataDir: string; now: number; list: (host: string) => Promise<string>; remote: (host: string, command: string) => Promise<string>;
  piThread: (id: string) => Promise<PiThread | null>; archived?: (file: string) => boolean | null;
  piJob?: (thread: string, jobs: readonly number[], outlives: boolean, host?: string) => Promise<PiJobState | null>;
  /** Whether a pi-host thread that is itself a job still works (`pi-job.ts` `piRootJobState`); null for any other thread. */
  piRootJob?: (thread: string) => Promise<PiJobState | null> }
export interface PiThread { archived: boolean; updatedAt: number }

/** The roster reads one d2 run shares: each host's resident sessions, whether a top-level session is archived, and whether a session is about to run. */
interface Reader {
  roster: (host: string) => Promise<Map<string, RosterRow>>;
  /** Null when the session's file did not read; `failure` then says why. */
  archived: (file: string) => boolean | null;
  failure: () => string | null;
  /** Why a session counts as live for the sessions below it: running, idle when it is a job, or a wake or queued run waits (job-live.ts). */
  liveAbove: (session: string, host: string, topLevel: boolean) => Promise<string | null>;
}

export function reader(context: ReadContext): Reader {
  const paths = livePaths(context.dataDir, context.home);
  const rosters = new Map<string, Promise<Map<string, RosterRow>>>();
  const roster = (host: string): Promise<Map<string, RosterRow>> => {
    if (!rosters.has(host)) rosters.set(host, context.list(host).then(rosterOf));
    return rosters.get(host)!;
  };
  // A top-level session no worker holds is archived when its file's last session_state says so, the same field the daemon's full list reads.
  // Until 11-14 this read `prime-agent list --all` each run, every 15 min: on 11-03 and 11-13 it (11,231 sessions, 97 MB) passed the Prime
  // CLI's fixed 30 s daemon timeout and failed the orphan read, and each one held the supervisor's one thread about 13 CPU-s.
  let failure: string | null = null;
  const readArchived = context.archived ?? fileArchived;
  const archived = (file: string): boolean | null => {
    const read = readArchived(file);
    if (read === null) failure ??= `${file} did not read`;
    return read;
  };
  // A top-level chat stays resident and idle long after its last turn, so only a running one holds its subagents' leftovers.
  const liveAbove = async (session: string, host: string, topLevel: boolean): Promise<string | null> => {
    const status = (await roster(host)).get(session)?.rosterStatus;
    if (status === "running" || (status === "idle" && !topLevel)) return `its roster status is ${status}`;
    return jobLive(paths, session, context.now);
  };
  return { roster, archived, failure: () => failure, liveAbove };
}

/** Whether a top-level session is archived, or a live reason when its file did not read: a missing read never stops a process. */
function archiveOf(transcript: string, read: Reader): Pick<SessionFacts, "archived" | "live"> {
  const archived = read.archived(transcript);
  return archived === null ? { live: `${transcript} did not read, so whether it is archived is unknown` } : { archived };
}

/** The verdict of every owner the groups name, with each owner's session id filled in from its dir. */
export async function readVerdicts(groups: Group[], context: ReadContext, read: Reader = reader(context)): Promise<Map<string, Verdict>> {
  const verdicts = new Map<string, Verdict>();
  for (const group of groups) for (const owner of group.owners) {
    let facts: SessionFacts | null = null;
    if (owner.dir) {
      const found = await dirSession(owner.dir, context.home);
      if (!found) { owner.session ||= basename(owner.dir); verdicts.set(ownerKey(owner), { state: "unknown", why: `${owner.dir} names no transcript` }); continue; }
      owner.session = found.session;
      if (verdicts.has(ownerKey(owner))) continue;
      facts = await boxFacts(found, owner.dir, context, read);
    } else {
      if (verdicts.has(ownerKey(owner))) continue;
      const job = await jobVerdict(owner, context);
      if (job) { verdicts.set(ownerKey(owner), job); continue; }
      try { facts = owner.host === context.here ? await boxFactsById(owner.session, context, read, owner.outlives === true) : await remoteFacts(owner, context, read); }
      catch (error) { verdicts.set(ownerKey(owner), { state: "unreachable", why: `${owner.host} did not answer: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}` }); continue; }
    }
    verdicts.set(ownerKey(owner), await settle(facts, owner.session, context));
  }
  return verdicts;
}

/**
 * The verdict of a unit a pi-host job started: ended with its archived thread, else as its jobs read (`pi-job.ts`). Null when the thread or a
 * job is not found or does not read, and the unit is then judged by its thread, which holds it. A job on another box, such as a Mac job's box
 * Chrome here, is read from its thread file there (`remotePiJob`), since its thread has no transcript: on 12-05 three box runners of two Mac
 * jobs removed 2 days before still ran here, each read as unknown, "no transcript of it was found".
 */
async function jobVerdict(owner: Owner, context: ReadContext): Promise<Verdict | null> {
  if (!owner.job || !context.piJob) return null;
  try {
    if (owner.host !== context.here) return await context.piJob(owner.session, owner.job.jobs, owner.job.outlives, owner.host);
    const thread = await context.piThread(owner.session);
    if (!thread) return null;
    if (thread.archived) return { state: "ended", at: thread.updatedAt, why: "its thread is archived" };
    return await context.piJob(owner.session, owner.job.jobs, owner.job.outlives);
  } catch { return null; }
}

const settle = async (facts: SessionFacts, session: string, context: ReadContext): Promise<Verdict> => {
  if (facts.rosterStatus !== "running" && facts.rosterStatus !== "idle" && !facts.live) facts.live = await jobLive(livePaths(context.dataDir, context.home), session, context.now);
  return verdict(facts);
};

/** The session dirs above a box session dir, nearest first: a job sits in `<parent>/sub-<x>` and a child may sit in `<parent>/session-artifacts/<uuid>`. */
export function ancestorDirs(dir: string, home: string): string[] {
  const root = artifacts(home);
  const dirs: string[] = [];
  for (let up = dirname(dir); up.startsWith(`${root}/`); up = dirname(up)) if (basename(up) !== "session-artifacts") dirs.push(up);
  return dirs;
}

async function boxFacts(found: { session: string; transcript: string; topLevel: boolean }, dir: string, context: ReadContext, read: Reader): Promise<SessionFacts> {
  const row = (await read.roster(context.here)).get(found.session);
  const archive = found.topLevel && !row ? archiveOf(found.transcript, read) : {};
  let parentLive: string | null = null;
  for (const up of ancestorDirs(dir, context.home)) {
    const parent = await dirSession(up, context.home);
    const why = parent ? await read.liveAbove(parent.session, context.here, parent.topLevel) : null;
    if (parent && why) { parentLive = `its parent ${parent.topLevel ? "chat" : "job"} ${parent.session} is live: ${why}`; break; }
  }
  return { rosterStatus: row?.rosterStatus, topLevel: found.topLevel, ...archive, endedAt: await mtime(found.transcript), parentLive };
}

/**
 * The units a live box session recorded with board.own (`owned.json` in its session dir, `units`), each with why it holds. The 10-31 d2 run
 * stopped check4-sampler.service, which the live chat 01a1935d had recorded while it waited on a wake to read it after the next promote.
 */
export async function readUnitHolds(groups: readonly Group[], context: ReadContext, read: Reader = reader(context)): Promise<Map<string, string>> {
  const holds = new Map<string, string>();
  const units = new Set(groups.flatMap(group => group.unit ? [group.unit] : []));
  if (!units.size) return holds;
  const piRoot = piArtifacts(context.home);
  for (const dir of [...await ownedDirs(artifacts(context.home)), ...await piOwnedDirs(piRoot)]) {
    const record = await readFile(join(dir, "owned.json"), "utf8").then(text => JSON.parse(text) as { units?: unknown }, () => null);
    const named = Array.isArray(record?.units) ? record.units.filter((unit): unit is string => typeof unit === "string" && units.has(unit) && !holds.has(unit)) : [];
    if (!named.length) continue;
    const pi = dirname(dir) === piRoot ? PI_DIR.exec(basename(dir)) : null;
    const thread = pi?.[1];
    const found = thread ? null : await dirSession(dir, context.home);
    const session = thread ?? found?.session;
    if (!session) continue;
    // A job of a pi-host thread that recorded the unit holds it only while the job works, since its thread is live for weeks.
    if (thread && Number(pi![2]) > 1 && (await context.piJob?.(thread, [Number(pi![2])], false).catch(() => null))?.state === "ended") continue;
    const state = await settle(found ? await boxFacts(found, dir, context, read) : await boxFactsById(session, context, read), session, context);
    if (state.state === "live") for (const unit of named) holds.set(unit, `${session} recorded ${unit} with board.own and is live: ${state.why}`);
  }
  return holds;
}

/** A pi-host thread's kernel dir, `<thread id>-<conversation>`; on 11-20 d2 listed p106-fx-new.service as orphan_unknown although the live thread 28350de8 had recorded it there. */
const PI_DIR = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-(\d+)$/;
const piArtifacts = (home: string): string => join(home, ".prime", "agent", "pi-host", "durable", "session-artifacts");
const piOwnedDirs = async (root: string): Promise<string[]> => (await Promise.all((await readdir(root).catch(() => [] as string[])).filter(name => PI_DIR.test(name))
  .map(name => stat(join(root, name, "owned.json")).then(() => join(root, name), () => null)))).filter((dir): dir is string => dir !== null).sort();

/** The box session dirs that hold an owned.json: each `<uuid>` under session-artifacts and, below it, its `sub-*` jobs and `session-artifacts/<uuid>` children. */
export async function ownedDirs(root: string): Promise<string[]> {
  const dirs: string[] = [];
  // Read in parallel: on 11-05 at load 300 the sequential walk of 8,900 session dirs took 28 s and held the d2 precheck at 100 s.
  const below = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some(entry => entry.name === "owned.json" && entry.isFile())) dirs.push(dir);
    await Promise.all(entries.filter(entry => entry.isDirectory() && (entry.name.startsWith("sub-") || UUID.test(entry.name) || entry.name === "session-artifacts"))
      .map(entry => below(join(dir, entry.name))));
  };
  await below(root);
  return dirs.sort();
}

/** A box session known only by id (RLM_HARNESS_STATE_DIR, or LC_PRIME_SESSION with no RLM_SESSION_DIR): a top-level chat or a job found in the full list. */
async function boxFactsById(session: string, context: ReadContext, read: Reader, outlives = false): Promise<SessionFacts> {
  const row = (await read.roster(context.here)).get(session);
  const top = join(context.home, ".prime", "agent", "sessions", `${session}.jsonl`);
  const topAt = await mtime(top);
  if (topAt !== null) return { rosterStatus: row?.rosterStatus, topLevel: true, ...row ? {} : archiveOf(top, read), endedAt: topAt };
  // A pi-host thread (LC_PRIME_SESSION from pi-host's rlm.ts) is the owner's chat like a top-level Prime chat: live until it is archived.
  const thread = await context.piThread(session);
  if (thread) {
    // A thread that is a job ends when its last task and wake are gone, unless what it started was marked to outlive it.
    const job = thread.archived || outlives ? null : await context.piRootJob?.(session).catch(() => null);
    return job?.state === "ended" ? { topLevel: false, endedAt: job.at } : { topLevel: true, archived: thread.archived, endedAt: thread.updatedAt };
  }
  return { rosterStatus: row?.rosterStatus, topLevel: false, endedAt: null };
}

/** A session on another box: its roster there and its transcript's mtime there, a top-level chat's under sessions/ and a job's two levels under session-artifacts. */
async function remoteFacts(owner: Owner, context: ReadContext, { roster }: Reader): Promise<SessionFacts> {
  const row = (await roster(owner.host)).get(owner.session);
  const id = owner.session;
  // sh -c, because the Mac's login shell is zsh, whose nomatch error failed every lookup with a glob that matched nothing (11-02, d2's 22 orphan_unknown).
  const listing = await context.remote(owner.host, `sh -c 'cd ~/.prime/agent && for f in sessions/${id}.jsonl session-artifacts/*/sub-*/${id}.jsonl session-artifacts/*/sub-*/sub-*/${id}.jsonl; do [ -f "$f" ] && echo "$(stat -f %m "$f" 2>/dev/null || stat -c %Y "$f") $f"; done; true'`);
  const line = listing.split("\n").find(entry => entry.trim());
  const [seconds, file] = line ? line.trim().split(" ") : [];
  return { rosterStatus: row?.rosterStatus, topLevel: file?.startsWith("sessions/") ?? false, endedAt: seconds ? Number(seconds) * 1000 : null };
}

/** The new chat on this box, where a pi-host thread's kernel sets its board.wakes (pi-host chat-app.ts DEFAULT_CHAT_URL). */
const PI_CHAT_URL = process.env.PI_HOST_CHAT_URL || "http://127.0.0.1:5184";

/**
 * Why a pi-host job whose tasks are all over is still live: a board.wake that the chat has not sent waits for it or for a job above it,
 * so its next run is to come, or the chat did not say. pi-host holds such a job's delivery open, so this read only matters for a job
 * whose delivery was lost or closed early, as three were on 11-30 at 10:52Z when the chat timed out on pi-host's own wake reads. Null
 * when the chat answers that no wake waits.
 */
async function wakeHeld(thread: string, jobs: readonly number[]): Promise<PiJobState | null> {
  for (const job of jobs) {
    try {
      const response = await fetch(`${PI_CHAT_URL}/api/threads/${thread}/wakes?conversation=${job}`, { signal: AbortSignal.timeout(15_000) });
      const body = response.ok ? await response.json() as { wakes?: unknown } : null;
      if (!body || !Array.isArray(body.wakes)) return { state: "live", why: `the chat did not say whether a board.wake waits for job ${job} (HTTP ${response.status})` };
      if (body.wakes.length) return { state: "live", why: `a board.wake waits for job ${job}` };
    } catch (error) {
      return { state: "live", why: `the chat did not say whether a board.wake waits for job ${job}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return null;
}

/** A thread's row in pi-host's durable index (packages/pi-host/src/durable/index-db.ts), read only; null with no index or no such thread. */
export function piThreadRow(file: string, id: string): PiThread | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT archived, updated_at FROM threads WHERE id = ?").get(id) as { archived: number; updated_at: number } | undefined;
    return row ? { archived: Number(row.archived) === 1, updatedAt: Number(row.updated_at) } : null;
  } finally { db.close(); }
}

// ---- stop ----

export interface StopSource {
  starts: () => Promise<ReadonlyMap<number, number | null>>; kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => void; wait: (ms: number) => Promise<void>;
  /** `docker stop`, which keeps the container's volumes and bind mounts; whether it stopped. */
  stopContainer: (name: string) => Promise<boolean>;
}

/**
 * Stops each container group with `docker stop`, then sends SIGTERM to every process of the groups that still runs with the start time the
 * scan read, then SIGKILL to the ones that still do after KILL_AFTER_MS.
 */
export async function stopGroups(groups: readonly Group[], rows: readonly ProcRow[], source: StopSource): Promise<{ signalled: number[]; killed: number[]; containers: string[] }> {
  const containers: string[] = [];
  for (const group of groups) if (group.container && await source.stopContainer(group.container)) containers.push(group.container);
  const startOf = new Map(rows.map(row => [row.pid, row.started]));
  const same = (starts: ReadonlyMap<number, number | null>, pid: number): boolean => starts.has(pid) && starts.get(pid) !== null && starts.get(pid) === startOf.get(pid);
  const signal = (pids: readonly number[], name: "SIGTERM" | "SIGKILL"): number[] => pids.filter(pid => {
    try { source.kill(pid, name); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
  });
  const before = await source.starts();
  const signalled = signal(groups.flatMap(group => group.pids).filter(pid => same(before, pid)), "SIGTERM");
  if (!signalled.length) return { signalled, killed: [], containers };
  await source.wait(KILL_AFTER_MS);
  const after = await source.starts();
  return { signalled, killed: signal(signalled.filter(pid => same(after, pid)), "SIGKILL"), containers };
}

export const liveStopSource: StopSource = {
  starts: async () => new Map((await readProcesses()).map(row => [row.pid, row.started])),
  kill: (pid, signal) => process.kill(pid, signal),
  wait: ms => new Promise(done => setTimeout(done, ms)),
  stopContainer: name => run("docker", ["stop", name]).then(() => true, () => false),
};

// ---- the d2 reading ----

/**
 * `listFailure` names the first top-level session file whose archive state did not read; the run held each such session as live.
 * orphan_processes counts the processes of the stop groups the 15 min reaper missed (missedByReaper), and orphan_due those it had not reached yet.
 */
export interface Reading { orphan_processes: number; orphan_due: number; orphan_unknown: number; stop: Group[]; held: { group: Group; why: string }[]; unknown: Group[]; verdicts: Map<string, Verdict>;
  listFailure: string | null; groups: number }

const age = (group: Group, now: number): string => group.started === null ? "?" : `${((now / 1000 - group.started) / 3600).toFixed(1)} h`;
const mb = (bytes: number): string => `${Math.round(bytes / 1048576)} MB`;
/** A group's line; an owner whose verdict is unknown carries its why, because the 11-04 10:17 d2 run listed a live Mac job's walk server as orphan_unknown with no cause to read. */
export function describe(group: Group, now: number, verdicts?: ReadonlyMap<string, Verdict>): string {
  const owners = group.owners.map(owner => { const read = verdicts?.get(ownerKey(owner)); return `${owner.session}${owner.job ? ` job ${owner.job.jobs.join("/")}` : ""} on ${owner.host}${read?.state === "ended" ? ` ended ${new Date(read.at).toISOString().slice(5, 16)}Z` : read?.state === "unknown" || read?.state === "unreachable" ? ` unread (${read.why})` : ""}`; });
  return `${group.container ? `container ${group.container}:` : `${group.unit ?? `pid ${group.root}`}: ${group.pids.length} processes,`} ${mb(group.bytes)}, ${age(group, now)}, ${group.command.slice(0, 120)}${owners.length ? `; owner ${owners.join(", ")}` : "; no owner signal"}`;
}

/**
 * Whether a group's root left its parent: it is a transient unit, or it now sits under pid 1 or systemd --user. Chrome double-forks its
 * chrome_crashpad_handler to pid 1 by design, so a handler that a live Chrome names with --crashpad-handler-pid stays with that Chrome. On 11-04
 * two handlers of a Mac job's live aside box on us-metal02 read as orphan_unknown while the Mac did not answer.
 */
export function leftParent(group: Group, rows: readonly ProcRow[]): boolean {
  if (group.unit !== undefined || group.container !== undefined) return true;
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const ppid = byPid.get(group.root)?.ppid ?? 0;
  if (ppid !== 1 && !/(^|\/)systemd --user/.test(byPid.get(ppid)?.command ?? "")) return false;
  return !heldHandler(group.root, rows, byPid);
}

/** A crashpad handler a live Chrome names, or the self-monitor (--no-periodic-tasks) such a handler started in the same second. */
function heldHandler(pid: number, rows: readonly ProcRow[], byPid: ReadonlyMap<number, ProcRow>): boolean {
  const named = (handler: number): boolean => rows.some(row => row.pid !== handler && row.command.split(/\s+/).includes(`--crashpad-handler-pid=${handler}`));
  if (named(pid)) return true;
  const self = byPid.get(pid);
  if (!self || !/chrome_crashpad_handler .*--no-periodic-tasks/.test(self.command) || self.started === null) return false;
  return rows.some(row => row.pid !== pid && row.command.includes("chrome_crashpad_handler") && row.started !== null && Math.abs(row.started - self.started!) <= 1 && named(row.pid));
}

export async function readOrphans(context: ReadContext, hostOf: (address: string) => string): Promise<{ rows: ProcRow[]; reading: Reading }> {
  const [rows, unitFiles, scopes] = await Promise.all([readProcesses(), readUnitFiles(), kernelScopes()]);
  const groups = [...groupProcesses(rows, unitFiles, hostOf, context.here, scopes), ...await readContainerGroups(hostOf, context.here)];
  const owned = groups.filter(group => group.owners.length);
  const read = reader(context);
  const [verdicts, holds] = await Promise.all([readVerdicts(owned, context, read), readUnitHolds(groups, context, read)]);
  const decision = decide(groups, verdicts, context.now, holds);
  const unknown = decision.unknown.filter(group => leftParent(group, rows));
  const pids = (groups: readonly Group[]): number => groups.reduce((sum, group) => sum + group.pids.length, 0);
  const missed = decision.stop.filter(group => missedByReaper(group, verdicts, context.now));
  return { rows, reading: { orphan_processes: pids(missed), orphan_due: pids(decision.stop) - pids(missed), orphan_unknown: pids(unknown),
    stop: decision.stop, held: decision.held, unknown, verdicts, listFailure: read.failure(), groups: groups.length } };
}

/**
 * `piJobState` of a job whose thread lives on another box, run there by `scripts/pi-job-state.ts` from that box's user-history extension.
 * The login shell finds node, which is on no non-login PATH on the Mac. Null when the script printed null; a failed run throws.
 */
export async function remotePiJob(remote: (command: string) => Promise<string>, thread: string, jobs: readonly number[], outlives: boolean): Promise<PiJobState | null> {
  const tag = parseJobTag(`${thread}:${jobs.join("/")}`);
  if (!tag) throw new Error(`not a job tag: ${thread}:${jobs.join("/")}`);
  const out = await remote(`"$SHELL" -lc 'node ~/.prime/agent/extensions/user-history/scripts/pi-job-state.ts ${tag.thread} ${tag.jobs.join("/")} ${outlives ? 1 : 0}'`);
  const state = JSON.parse(out.trim().split("\n").at(-1) ?? "") as PiJobState | null;
  if (state !== null && state.state !== "live" && state.state !== "ended") throw new Error(`pi-job-state.ts printed ${out.slice(0, 200)}`);
  return state;
}

/** The box's own Prime is `prime-agent` on PATH; another box's wrapper is not on its ssh PATH, so it runs by its install path there. */
export const defaultContext = (here: string, now: number): ReadContext => {
  const remote = (host: string, command: string): Promise<string> => run("ssh", ["-o", "BatchMode=yes", host, command]);
  return { here, home: homedir(), dataDir: join(homedir(), ".prime", "agent", "browser-chat"), now, remote, piThread: async id => piThreadRow(join(homedir(), ".prime", "agent", "pi-host", "durable", "index.sqlite"), id),
    piJob: async (thread, jobs, outlives, host = here) => {
      const state = host === here ? piJobState(join(homedir(), ".prime", "agent", "pi-host", "durable", "threads", `${thread}.sqlite`), jobs, outlives)
        : await remotePiJob(command => remote(host, command), thread, jobs, outlives);
      return state?.state === "ended" && !/was removed/.test(state.why) ? await wakeHeld(thread, jobs) ?? state : state;
    },
    piRootJob: async thread => {
      const state = piRootJobState(join(homedir(), ".prime", "agent", "pi-host", "durable", "threads", `${thread}.sqlite`));
      return state?.state === "ended" ? await wakeHeld(thread, [1]) ?? state : state;
    },
    list: host => host === here ? run("prime-agent", ["list", "--json"]) : remote(host, "~/.local/share/prime-agent/bin/prime-agent list --json") };
};
