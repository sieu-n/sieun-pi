/**
 * The systemd user units that run a durable thread's processes, which an archive stops (`DurableRlm.endThread`):
 * 1. the scope of each kernel relay, `pi-rlm-kernel-<first 8 of the thread id>-<time>-<4 hex>.scope` (pi-rlm `relayPaths`), which holds the kernel,
 *    its `bash()` handles and whatever a cell started in a session of its own;
 * 2. each transient service a kernel or `bash` call of the thread started with `systemd-run`, which carries the thread's owner tag
 *    `LC_PRIME_SESSION=<thread id>@<host>` (`owner-tag.ts`).
 * On 11-29 the archived test agent ag_blind-replies-1128184354mb kept symcov-pertest.service going, with 16 parallel `mix test` runs, and
 * us-metal02's load stood at 930 until someone stopped the unit by hand. A box with no systemd user manager, such as the Mac, has neither.
 *
 * The units are read from the files systemd keeps for the units `systemd-run` made, `$XDG_RUNTIME_DIR/systemd/transient/<unit>` (the
 * transient entry of the user unit search path in systemd.unit(5)), each with its `Description=` and `Environment=`. That read asks the
 * systemd user manager nothing. Until 11-30 each archive ran `systemctl --user show '*'`, for which the manager reads every property of
 * every active unit, 0.9 s of its one thread for 126 units on us-metal02, and it answers such reads before it runs queued start jobs. On
 * 11-29 the end of a blind run archived 37 threads at 16:54:24Z and 39 at 17:03:25Z, and the manager started no unit on the box for 40 s
 * and for 118 s: 22 kernel relays waited 11 to 81 s for their scope, and pi-rlm gave up on at least 6 sessions' kernels after 30 s. Twelve such
 * calls at once held three scopes asked for meanwhile 4.6 to 8.5 s, until all three started in the same 0.2 s.
 *
 * A job's units stop sooner, by the job tag `LC_PRIME_JOB=<thread id>:<job>/<job>/<conversation>` (`owner-tag.ts`), since a thread lives for
 * weeks: when the job finishes, which is when its `rlm.deliver` task reports it done and so never at a turn's end while a `bash()` handle,
 * a subagent or a `board.wake` of it is still out (`children.ts` `childEnded`), and when it or a job above it is removed with
 * `rlm.delete_subagent` (`jobUnitsOf`, `stopJobUnits`).
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** One transient unit: its name and the text of its unit file. */
export interface UnitFile { id: string; text: string }

const valuesOf = (text: string, key: string): string[] => text.split("\n").filter(line => line.startsWith(`${key}=`)).map(line => line.slice(key.length + 1));
const kernelScope = (id: string, thread: string): boolean => id.endsWith(".scope") && id.startsWith(`pi-rlm-kernel-${thread.slice(0, 8)}-`);
/**
 * Whether a kernel scope's command names a relay socket of the thread: `kernel-<thread>-<conversation>.sock` (pi-rlm `relayPaths`), or
 * `<thread>-<conversation>.sock` in the fence folder of a test agent's kernel (fence.ts). Until 12-03 only the first matched, so an archive
 * left a test agent's kernel scope running with whatever a cell started in a session of its own (p551).
 */
const namesSocket = (command: string, thread: string, conversation?: number): boolean =>
  new RegExp(`(?:/|kernel-)${thread}-${conversation ?? "\\d+"}\\.sock(?:\\s|$)`).test(command);

/**
 * The thread's units among `files`. A kernel scope is the thread's when its command names the thread's relay socket, since two threads may
 * share the first 8 characters of their ids. A service is the thread's when its environment carries the thread's owner tag. A standing
 * service has its unit file elsewhere, so it is never among them.
 */
export function unitsOf(files: readonly UnitFile[], thread: string): string[] {
  const tag = new RegExp(`(^|[\\s"])LC_PRIME_SESSION=${thread}@`);
  return files.filter(({ id, text }) => kernelScope(id, thread)
    ? valuesOf(text, "Description").some(command => namesSocket(command, thread))
    : id.endsWith(".service") && valuesOf(text, "Environment").some(value => tag.test(value))).map(file => file.id);
}

/** How a job ended: its delivery reported it done, or `rlm.delete_subagent` removed it or a job above it. */
export type JobEnd = "finished" | "removed";

/** Whether a job tag `<thread>:<job>/<job>/<conversation>` names `conversation` of `thread`: as the starter itself (`own`), or as a job above it. */
function inJob(tag: string, thread: string, conversation: number): "own" | "above" | null {
  const found = new RegExp(`^${thread}:(?:\\d+/)*${conversation}(/[\\d/]+)?$`).exec(tag);
  return found ? found[1] === undefined ? "own" : "above" : null;
}

/** What a job's end stops of the things it started: all of them, except its own ones marked to outlive it when the job only finished. */
const endsWith = (at: "own" | "above" | null, outlives: boolean, end: JobEnd): boolean => at !== null && !(end === "finished" && at === "own" && outlives);

/**
 * The transient services among `files` that the job `conversation` of `thread` or a job under it started: the ones whose job tag names the
 * conversation anywhere in its chain. A unit started with `UNIT_OUTLIVES_JOB=<why>` stays when the job that started it finishes, and goes
 * when that job is removed or when a job above it finishes or is removed. `removed` are the conversations whose kernels were closed for
 * good, and their kernel scopes are among the units, with whatever a cell left running in them: on 11-30 a `vite.mjs serve` ran 25.8 h in
 * the scope of the job 72ba1ed2:363976, which `rlm.delete_subagent` had removed 10 h before.
 */
export function jobUnitsOf(files: readonly UnitFile[], thread: string, conversation: number, end: JobEnd, removed: readonly number[] = []): string[] {
  const tag = /(?:^|[\s"])LC_PRIME_JOB=([^\s"]+)/;
  const outlives = /(?:^|[\s"])UNIT_OUTLIVES_JOB=[^\s"]/;
  return files.filter(({ id, text }) => {
    if (kernelScope(id, thread)) return removed.some(gone => valuesOf(text, "Description").some(command => namesSocket(command, thread, gone)));
    if (!id.endsWith(".service")) return false;
    const environment = valuesOf(text, "Environment");
    const found = environment.map(value => tag.exec(value)?.[1]).find(Boolean);
    return endsWith(found ? inJob(found, thread, conversation) : null, environment.some(value => outlives.test(value)), end);
  }).map(file => file.id);
}

/** A running container as `docker inspect` prints it, with the fields read here. */
export interface Container { Name: string; Config?: { Labels?: Readonly<Record<string, string>> | null }; HostConfig?: { RestartPolicy?: { Name?: string } } }
/**
 * The labels the docker shims put on each `docker run` and `docker create` of a thread (`unit-tag/docker`, sieun-rules `unit-env/docker`):
 * the thread's owner tag, the job tag, and the mark of a container started with `UNIT_OUTLIVES_JOB=<why>`.
 */
export const OWNER_LABEL = "ai.virev.owner";
export const JOB_LABEL = "ai.virev.job";
export const OUTLIVES_LABEL = "ai.virev.outlives-job";

const named = (container: Container): string => container.Name.replace(/^\//, "");
/** A container with a restart policy is a standing service, as the d2 orphan reaper reads it, and no end stops it. */
const standing = (container: Container): boolean => !["", "no"].includes(container.HostConfig?.RestartPolicy?.Name ?? "");

/** The containers among `containers` that the job `conversation` of `thread` or a job under it started, by the rule of `jobUnitsOf`. */
export function jobContainersOf(containers: readonly Container[], thread: string, conversation: number, end: JobEnd): string[] {
  return containers.filter(container => {
    const labels = container.Config?.Labels ?? {};
    return !standing(container) && endsWith(inJob(labels[JOB_LABEL] ?? "", thread, conversation), Boolean(labels[OUTLIVES_LABEL]), end);
  }).map(named);
}

/** The containers among `containers` that any conversation of `thread` started. */
export function threadContainersOf(containers: readonly Container[], thread: string): string[] {
  return containers.filter(container => !standing(container) && (container.Config?.Labels?.[OWNER_LABEL] ?? "").startsWith(`${thread}@`)).map(named);
}

/** The transient unit files in `dir` that can be the thread's: the kernel scopes that carry the start of its id, and every service. */
export async function readUnitFiles(dir: string, thread: string): Promise<UnitFile[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return Promise.all(names.filter(name => name.endsWith(".service") || kernelScope(name, thread)).sort()
    .map(async id => ({ id, text: await readFile(join(dir, id), "utf8").catch(() => "") })));
}

function systemctl(args: readonly string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => execFile("systemctl", ["--user", ...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, output: stdout })));
}

/**
 * Stops the thread's kernel scopes and tagged transient services on this box, and returns the ones it stopped. A unit whose file is still
 * there after its last process ended, as a kernel scope's is for a moment after its kernel was killed, is not active and is left out.
 */
export async function stopThreadUnits(thread: string, dir = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "transient")): Promise<string[]> {
  if (process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR) return [];
  return stopActive(unitsOf(await readUnitFiles(dir, thread), thread));
}

/**
 * Stops the transient services a job and the jobs under it started on this box, and the kernel scopes of the `removed` conversations
 * (`jobUnitsOf`), and returns the ones it stopped.
 */
export async function stopJobUnits(thread: string, conversation: number, end: JobEnd, removed: readonly number[] = [], dir = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "transient")): Promise<string[]> {
  if (process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR) return [];
  return stopActive(jobUnitsOf(await readUnitFiles(dir, thread), thread, conversation, end, removed));
}

function docker(args: readonly string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => execFile("docker", [...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, output: stdout })));
}

/** The running containers that carry an owner label, as `docker inspect` prints them; none on a box with no docker. */
async function labelledContainers(): Promise<Container[]> {
  const ids = (await docker(["ps", "-q", "--filter", `label=${OWNER_LABEL}`])).output.split("\n").filter(Boolean);
  if (!ids.length) return [];
  const listed = await docker(["inspect", ...ids]);
  try { return listed.ok ? JSON.parse(listed.output) as Container[] : []; } catch { return []; }
}

/** Runs `docker stop` on each container of `pick`, all at once, and returns the ones it stopped. A stop keeps the container's volumes and bind mounts. */
async function stopContainers(pick: (containers: readonly Container[]) => string[]): Promise<string[]> {
  const names = pick(await labelledContainers());
  const stopped = await Promise.all(names.map(async name => (await docker(["stop", name])).ok ? name : null));
  return stopped.filter((name): name is string => name !== null);
}

/** Stops the containers a job and the jobs under it started on this box (`jobContainersOf`), and returns the ones it stopped. */
export const stopJobContainers = (thread: string, conversation: number, end: JobEnd): Promise<string[]> =>
  stopContainers(containers => jobContainersOf(containers, thread, conversation, end));

/** Stops the containers the thread's conversations started on this box, for an archive, and returns the ones it stopped. */
export const stopThreadContainers = (thread: string): Promise<string[]> => stopContainers(containers => threadContainersOf(containers, thread));

/** Stops the units among `units` that run, with one `is-active` call for all of them and one `stop` per running unit. */
async function stopActive(units: readonly string[]): Promise<string[]> {
  if (!units.length) return [];
  const states = (await systemctl(["is-active", "--", ...units])).output.trimEnd().split("\n");
  // A manager that gave no state per unit, as "Transport endpoint is not connected" under load did on 12-05, gets a stop for every unit,
  // since a stop of an ended unit does nothing. Before, such an archive stopped nothing and said nothing, and left a kernel scope running.
  const read = states.length === units.length;
  const stopped: string[] = [];
  const failed: string[] = [];
  for (const [at, unit] of units.entries()) {
    if (read && !/^activ(e|ating)$/.test(states[at]!.trim())) continue;
    if ((await systemctl(["stop", "--", unit])).ok) stopped.push(unit);
    else failed.push(unit);
  }
  if (failed.length) throw new Error(`systemctl --user stop failed for ${failed.join(", ")}${read ? "" : " after is-active gave no state per unit"}; stopped ${stopped.length}`);
  return stopped;
}
