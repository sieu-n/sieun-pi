/**
 * d2's orphan reaper on its own schedule (Komodo Procedure m02-orphan-reaper, every 15 min, auto-sns-agent apps/infra/box/compose.sieun-pi.yml): it stops the processes whose owning Prime session ended over
 * ENDED_FOR_MS ago, as the daily VPS and dev boxes run does (scripts/duties/vps-boxes.ts). On 11-03 at 11:40Z five box Chrome runners whose Mac
 * jobs had ended 1 to 10.6 h before still held 2.2 GB on us-metal02, because the daily d2 run had last read the box at 22:52Z the day before.
 *
 * Each run then archives the pi-host job threads that ended over a day ago (src/pi-job-archive.ts), which nothing archived before: on
 * 12-01 at 09:02Z a dry run counted 725 of the box's 3,258 unarchived threads, 656 of them duty and check-in runs, idle 37 to 823 h.
 * `--dry-archive` counts them and archives none.
 */
import { loadHosts, selfHost } from "../src/hosts.ts";
import { defaultContext, describe, hostMatcher, liveStopSource, readOrphans, stopGroups } from "../src/orphan-reaper.ts";
import { archiveEndedJobThreads, liveJobThreadSource } from "../src/pi-job-archive.ts";

const registry = await loadHosts();
const here = selfHost(registry)?.name;
if (here !== "us-metal02") {
  process.stderr.write(`orphan-reap: runs only on us-metal02, the box the VPS and dev boxes duty owns, not on ${here ?? "an unknown host"}\n`);
  process.exit(2);
}
const at = Date.now();
const { rows, reading } = await readOrphans(defaultContext(here, at), hostMatcher(registry.hosts));
if (reading.listFailure) process.stdout.write(`${reading.listFailure}, so each top-level session not in the roster was held as live\n`);
for (const group of reading.stop) process.stdout.write(`stop ${describe(group, at, reading.verdicts)}\n`);
for (const group of reading.unknown) process.stdout.write(`unknown ${describe(group, at, reading.verdicts)}; listed, not stopped\n`);
if (reading.stop.length) {
  const stopped = await stopGroups(reading.stop, rows, liveStopSource);
  process.stdout.write(`sent SIGTERM to ${stopped.signalled.length} orphan processes and SIGKILL to the ${stopped.killed.length} still running 10 s later${stopped.containers.length ? `, and stopped the containers ${stopped.containers.join(", ")}` : ""}\n`);
}
// After the stops, so a slow or failing chat never holds a process's stop back.
const jobs = await archiveEndedJobThreads(liveJobThreadSource(), Date.now(), { dry: process.argv.includes("--dry-archive") }).catch(error => {
  process.stdout.write(`the ended job threads were not read: ${error instanceof Error ? error.message : String(error)}\n`);
  return null;
});
if (jobs?.ended.length) process.stdout.write(`${jobs.ended.length} pi-host job threads ended over 24 h ago; archived ${jobs.archived.length}${jobs.failed.length ? `, and ${jobs.failed.length} did not archive: ${jobs.failed.slice(0, 5).map(entry => `${entry.id} (${entry.why})`).join("; ")}` : ""}\n`);
