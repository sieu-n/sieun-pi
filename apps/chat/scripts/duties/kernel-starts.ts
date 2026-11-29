/**
 * The Python kernel starts of the last 24 h that failed or ran slow on this box, for agent factory's Area review (area-review.ts
 * `OWN_CHECKS`), from pi-host's log (packages/pi-host src/durable/rlm.ts writes both lines):
 *   kernel_starts_failed_24h: the "<session>: kernel start failed after <n> s: <reason>" lines, each an ipython call that got an error and no
 *     kernel. The target is 0.
 *   kernel_starts_slow_24h: the sessions with a "<session>: kernel start slow: <what it waits on>" line, a start that passed pi-rlm's 30 s
 *     target (packages/pi-rlm src/core/kernel.ts `RELAY_START_TARGET_MS`) and went on. The target is 0.
 *
 * On 11-29 at 16:54Z and 17:03Z at least 6 sessions on us-metal02 got "the kernel relay did not open ... within 30 s", and one was a blind
 * test agent whose run was void. No number counted them: two jobs' reports named it. The cause was 37 and 39 `systemctl --user show '*'`
 * calls at once from pi-host's archive of a blind run's agents, which kept the systemd user manager from starting any unit for 40 s and
 * 118 s (packages/pi-host src/durable/thread-units.ts).
 *
 * Usage: node <apps/chat>/scripts/duties/kernel-starts.ts [--log <host.log>] [--hours 24]
 * It prints both counts with every line behind them. It runs with plain node (type stripping) and imports only node: modules and files
 * beside it, as area-review.ts does.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { isMain } from "./main-module.ts";

/** One line of pi-host's log about a kernel start: the session `<thread id>-<conversation>`, and the reason or what the start waited on. */
export interface StartLine { at: number; session: string; text: string }
/** The lines of the window, or why the log could not be read. */
export interface KernelStarts { failed: StartLine[]; slow: StartLine[]; notMeasured?: string }
interface Flag { kind: string; sig: string; excerpt: string }

const DAY_MS = 86_400_000;
const HOST_LOG = (): string => join(homedir(), ".prime/agent/pi-host/host.log");
const LINE = /^(\S+) pi-host rlm: (\S+): kernel start (failed after \d+ s|slow): (.*)$/;
/** How many lines an item quotes; the item names the command that prints the rest. */
const QUOTED = 3;
const cut = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/** The failed and slow kernel start lines of `text`, pi-host's log, from `since` on. */
export function parseKernelStarts(text: string, since: number): KernelStarts {
  const failed: StartLine[] = [];
  const slow: StartLine[] = [];
  for (const line of text.split("\n")) {
    const [, stamp, session, kind, rest] = LINE.exec(line) ?? [];
    const at = stamp ? Date.parse(stamp) : NaN;
    if (!session || !kind || rest === undefined || !(at >= since)) continue;
    (kind === "slow" ? slow : failed).push({ at, session, text: kind === "slow" ? rest : `${kind}: ${rest}` });
  }
  return { failed, slow };
}

/** Reads pi-host's log on this box. A log that is not there gives a reason and no count, so the review reads the keys as not measured. */
export function readKernelStarts(now = Date.now(), log = HOST_LOG(), windowMs = DAY_MS): KernelStarts {
  if (!existsSync(log)) return { failed: [], slow: [], notMeasured: `pi-host's log ${log} is not on this box` };
  return parseKernelStarts(readFileSync(log, "utf8"), now - windowMs);
}

/** What the kernel starts add to an Area review: both counts, and one item per count above 0 with its first lines. */
export function kernelStartReview(agentId: string, starts: KernelStarts, command = `node ${join(homedir(), ".local/share/sieun-pi-apps-chat/current/apps/chat/scripts/duties/kernel-starts.ts")}`): { metrics: Record<string, number>; flagged: Flag[] } {
  if (starts.notMeasured) return { metrics: {}, flagged: [{ kind: "source_error", sig: `${agentId}:kernel_starts:not_measured`, excerpt: `kernel_starts_failed_24h and kernel_starts_slow_24h were not measured: ${starts.notMeasured}` }] };
  const slowSessions = [...new Set(starts.slow.map(line => line.session))];
  const quote = (lines: readonly StartLine[]): string => lines.slice(0, QUOTED).map(line => `${new Date(line.at).toISOString()} ${line.session}: ${cut(line.text, 260)}`).join("; ");
  const flagged: Flag[] = [];
  if (starts.failed.length) {
    flagged.push({
      kind: "kernel_starts_failed", sig: `${agentId}:kernel_starts_failed`,
      excerpt: `${starts.failed.length} Python kernel start${starts.failed.length === 1 ? "" : "s"} failed on this box in the last 24 h, each an ipython call that got an error and no kernel. ` +
        `${starts.failed.length > QUOTED ? `The first ${QUOTED}` : "In full"}: ${quote(starts.failed)}. Find what each start waited on at that minute and fix that cause today. \`${command}\` prints every line.`,
    });
  }
  if (slowSessions.length) {
    flagged.push({
      kind: "kernel_starts_slow", sig: `${agentId}:kernel_starts_slow`,
      excerpt: `${slowSessions.length} session${slowSessions.length === 1 ? "" : "s"} waited over 30 s for a Python kernel on this box in the last 24 h. ` +
        `${starts.slow.length > QUOTED ? `The first ${QUOTED} lines` : "In full"}: ${quote(starts.slow)}. Each line names what the start waited on; find what held that at the minute. \`${command}\` prints every line.`,
    });
  }
  return { metrics: { kernel_starts_failed_24h: starts.failed.length, kernel_starts_slow_24h: slowSessions.length }, flagged };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { log: { type: "string" }, hours: { type: "string" } } });
  const starts = readKernelStarts(Date.now(), values.log ?? HOST_LOG(), Number(values.hours ?? 24) * 3_600_000);
  process.stdout.write(`${JSON.stringify({ ...kernelStartReview("cli", starts), ...starts }, null, 1)}\n`);
}
