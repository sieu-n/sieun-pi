/**
 * The systemd user units that run a durable thread's processes, which an archive stops (`DurableRlm.endThread`):
 * 1. the scope of each kernel relay, `pi-rlm-kernel-<first 8 of the thread id>-<time>.scope` (pi-rlm `relayPaths`), which holds the kernel,
 *    its `bash()` handles and whatever a cell started in a session of its own;
 * 2. each transient service a kernel or `bash` call of the thread started with `systemd-run`, which carries the thread's owner tag
 *    `LC_PRIME_SESSION=<thread id>@<host>` (`owner-tag.ts`).
 * On 11-29 the archived test agent ag_blind-replies-1128184354mb kept symcov-pertest.service going, with 16 parallel `mix test` runs, and
 * us-metal02's load stood at 930 until someone stopped the unit by hand. A box with no systemd user manager, such as the Mac, has neither.
 */
import { execFile } from "node:child_process";

export interface UnitRow { id: string; transient: boolean; description: string; environment: string }

/** The blocks `systemctl show -p Id -p Transient -p Description -p Environment` prints, one per unit. */
export function parseUnits(text: string): UnitRow[] {
  return text.split(/\n\s*\n/).flatMap(block => {
    const fields = new Map(block.split("\n").flatMap(line => {
      const at = line.indexOf("=");
      return at > 0 ? [[line.slice(0, at), line.slice(at + 1)] as const] : [];
    }));
    const id = fields.get("Id");
    return id ? [{ id, transient: fields.get("Transient") === "yes", description: fields.get("Description") ?? "", environment: fields.get("Environment") ?? "" }] : [];
  });
}

/**
 * The thread's units among `rows`. A kernel scope is the thread's when its command names the thread's relay socket, since two threads may
 * share the first 8 characters of their ids. A unit with a unit file is a standing service and is never the thread's.
 */
export function unitsOf(rows: readonly UnitRow[], thread: string): string[] {
  const tag = new RegExp(`(^|\\s)LC_PRIME_SESSION=${thread}@`);
  return rows.filter(row => row.transient && (row.id.endsWith(".scope")
    ? row.id.startsWith(`pi-rlm-kernel-${thread.slice(0, 8)}-`) && row.description.includes(`kernel-${thread}-`)
    : tag.test(row.environment))).map(row => row.id);
}

function systemctl(args: readonly string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise(resolve => execFile("systemctl", ["--user", ...args], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, output: stdout })));
}

/** Stops the thread's kernel scopes and tagged transient services on this box, and returns the ones it stopped. */
export async function stopThreadUnits(thread: string): Promise<string[]> {
  if (process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR) return [];
  const listed = await systemctl(["show", "--type=service,scope", "--state=active,activating", "-p", "Id", "-p", "Transient", "-p", "Description", "-p", "Environment", "*"]);
  const stopped: string[] = [];
  for (const unit of unitsOf(parseUnits(listed.output), thread)) if ((await systemctl(["stop", "--", unit])).ok) stopped.push(unit);
  return stopped;
}
