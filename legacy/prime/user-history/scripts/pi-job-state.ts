/**
 * Prints `piJobState` (src/pi-job.ts) of a job of a pi-host thread on this box as one JSON line, for the d2 orphan reaper on another box
 * (orphan-reaper.ts `remotePiJob`): `node scripts/pi-job-state.ts <thread id> <job>/<job> <outlives 0 or 1>`. It prints null when the
 * thread's file or a job's record is missing.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { parseJobTag, piJobState } from "../src/pi-job.ts";

const [thread, jobs, outlives] = process.argv.slice(2);
const tag = parseJobTag(`${thread}:${jobs}`);
if (!tag || (outlives !== "0" && outlives !== "1")) {
  process.stderr.write("usage: node scripts/pi-job-state.ts <thread id> <job>/<job> <outlives 0 or 1>\n");
  process.exit(2);
}
const file = join(homedir(), ".prime", "agent", "pi-host", "durable", "threads", `${tag.thread}.sqlite`);
process.stdout.write(`${JSON.stringify(piJobState(file, tag.jobs, outlives === "1"))}\n`);
