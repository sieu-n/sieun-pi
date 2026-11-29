/**
 * The systemd user units that run a durable thread's processes, which an archive stops (`DurableRlm.endThread`):
 * 1. the scope of each kernel relay, `pi-rlm-kernel-<first 8 of the thread id>-<time>.scope` (pi-rlm `relayPaths`), which holds the kernel,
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
 */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** One transient unit: its name and the text of its unit file. */
export interface UnitFile { id: string; text: string }

const valuesOf = (text: string, key: string): string[] => text.split("\n").filter(line => line.startsWith(`${key}=`)).map(line => line.slice(key.length + 1));
const kernelScope = (id: string, thread: string): boolean => id.endsWith(".scope") && id.startsWith(`pi-rlm-kernel-${thread.slice(0, 8)}-`);

/**
 * The thread's units among `files`. A kernel scope is the thread's when its command names the thread's relay socket, since two threads may
 * share the first 8 characters of their ids. A service is the thread's when its environment carries the thread's owner tag. A standing
 * service has its unit file elsewhere, so it is never among them.
 */
export function unitsOf(files: readonly UnitFile[], thread: string): string[] {
  const tag = new RegExp(`(^|[\\s"])LC_PRIME_SESSION=${thread}@`);
  return files.filter(({ id, text }) => kernelScope(id, thread)
    ? valuesOf(text, "Description").some(command => command.includes(`kernel-${thread}-`))
    : id.endsWith(".service") && valuesOf(text, "Environment").some(value => tag.test(value))).map(file => file.id);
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
  const units = unitsOf(await readUnitFiles(dir, thread), thread);
  if (!units.length) return [];
  const states = (await systemctl(["is-active", "--", ...units])).output.split("\n");
  const stopped: string[] = [];
  for (const [at, unit] of units.entries()) if (/^activ(e|ating)$/.test(states[at]?.trim() ?? "") && (await systemctl(["stop", "--", unit])).ok) stopped.push(unit);
  return stopped;
}
