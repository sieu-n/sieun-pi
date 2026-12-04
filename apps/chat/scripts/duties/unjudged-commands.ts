/**
 * Commands that ran with no auto-sns-agent repo rule judging them in the last 24 h, for agent factory's Area review (area-review.ts
 * `OWN_CHECKS`): the lines sieun-rules' unjudged.ts `recordUnjudged` writes, one per command, when the repo guard did not load.
 *   unjudged_commands_24h: the lines of the last 24 h in this box's log and in the Mac's, which is read over ssh as server/skills-review.ts
 *     reaches the Mac. The target is 0. A count above 0 is one flagged item with the count by box and layer and the first error.
 * The guard fails open (c108), so before p572 such a command showed only as a stderr line in the session that ran it: from 16:59Z on 12-04
 * auto-sns-agent 021ce73e0b made the guard import a file its loaded copy lacked, and every kernel git command ran unjudged.
 * A log that is not there reads 0, since the writer makes it at the first event. This box's log that cannot be read leaves the metric out
 * with an item that names the reason. A Mac that does not answer adds an item, and with no line counted on this box the metric is left out,
 * so the light reads not measured and never 0 for a box it did not read; with lines here it counts them, a floor, and stays red.
 *
 * Usage: node <apps/chat>/scripts/duties/unjudged-commands.ts [--hours 24] [--no-mac]
 * It runs with plain node (type stripping) and imports only node: modules and files beside it, as area-review.ts does.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";

/** One line as unjudged.ts writes it. */
export interface UnjudgedLine { ts: string; box: string; layer: string; session: string | null; cwd: string; command: string; error: string }
/** One box's lines of the window, or why its log could not be read. */
export type BoxRead = { box: string; lines: UnjudgedLine[] } | { box: string; notRead: string };
interface Flag { kind: string; sig: string; excerpt: string }

const DAY_MS = 86_400_000;
/** The same file as unjudged.ts `unjudgedLogPath` on a box whose guard runs with no test variables. */
export const LOG_RELATIVE = ".prime/agent/logs/repo-guard-unjudged.jsonl";
const MAC = "mac";
/** ssh options of server/skills-review.ts, so a Mac that sleeps fails in 10 s instead of holding the review. */
const SSH = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const LABEL = "commands that ran with no repo guard, 24 h";

/** The lines of `text` at or after `since`; a line that does not parse is skipped. */
export function linesSince(text: string, since: number): UnjudgedLine[] {
  const out: UnjudgedLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const line = JSON.parse(raw) as UnjudgedLine;
      if (Date.parse(line.ts) >= since) out.push(line);
    } catch {
      // A torn line from a writer that crashed.
    }
  }
  return out;
}

/** This box's log: GLOBAL_RULES_UNJUDGED_LOG as the writer reads it, else ~/.prime/agent/logs/repo-guard-unjudged.jsonl. */
export function readLocal(since: number, path = process.env.GLOBAL_RULES_UNJUDGED_LOG || join(homedir(), LOG_RELATIVE), box = hostname().split(".")[0]!): BoxRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { box, lines: [] };
    return { box, notRead: `${path} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { box, lines: linesSince(text, since) };
}

/** The Mac's log over ssh; a file that is not there reads empty. */
export async function readMac(since: number): Promise<BoxRead> {
  const script = `f="$HOME/${LOG_RELATIVE}"; if [ -e "$f" ]; then tail -c 4000000 "$f"; fi`;
  return await new Promise(done => execFile("ssh", [...SSH, MAC, script], { encoding: "utf8", maxBuffer: 1 << 23, timeout: 30_000 }, (error, stdout, stderr) => {
    if (error) done({ box: MAC, notRead: `ssh ${MAC} failed: ${(stderr.trim().split("\n").at(-1) || error.message).slice(0, 200)}` });
    else done({ box: MAC, lines: linesSince(stdout, since) });
  }));
}

export async function readUnjudged(now = Date.now(), windowMs = DAY_MS, mac = true): Promise<BoxRead[]> {
  const since = now - windowMs;
  return [readLocal(since), ...mac ? [await readMac(since)] : []];
}

/**
 * What the count adds to an Area review: its metric, its light, and one item when it is above 0. The first read is this box's, whose failure
 * leaves the metric out, so the light reads not measured. A Mac read that failed adds an item, and the light reads not measured unless
 * this box's lines already make it red.
 */
export function unjudgedReview(agentId: string, reads: readonly BoxRead[]): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const [local] = reads;
  const flagged: Flag[] = reads.flatMap(read => "notRead" in read
    ? [{ kind: "source_error", sig: `${agentId}:unjudged_commands:${read.box}`, excerpt: `unjudged_commands_24h did not read ${read.box}'s log: ${read.notRead}` }]
    : []);
  if (!local || "notRead" in local) return { metrics: {}, flagged, lights: [light(LABEL, undefined, "<=", 0)] };
  const lines = reads.flatMap(read => "lines" in read ? read.lines : []);
  if (!lines.length && reads.some(read => "notRead" in read)) return { metrics: {}, flagged, lights: [light(LABEL, undefined, "<=", 0)] };
  if (lines.length) {
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(`${line.box} ${line.layer}`, (counts.get(`${line.box} ${line.layer}`) ?? 0) + 1);
    const split = [...counts].map(([where, count]) => `${count} on ${where.replace(" ", " at the ")} layer`).join(", ");
    const first = lines.reduce((a, b) => (a.ts <= b.ts ? a : b));
    flagged.push({
      kind: "unjudged_commands", sig: `${agentId}:unjudged_commands`,
      excerpt: `${lines.length} command${lines.length === 1 ? "" : "s"} in the last 24 h ran with no auto-sns-agent repo rule judging them, because the repo guard did not load (${split}). ` +
        `The first, at ${first.ts} on ${first.box}, failed with: ${first.error}. Fix sieun-rules' loader (packages/sieun-rules/src/auto-sns-agent.ts) or the guard file it cannot load; each line is in ~/${LOG_RELATIVE} on its box.`,
    });
  }
  return { metrics: { unjudged_commands_24h: lines.length }, flagged, lights: [light(LABEL, lines.length, "<=", 0)] };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { hours: { type: "string" }, "no-mac": { type: "boolean" } } });
  const reads = await readUnjudged(Date.now(), Number(values.hours ?? 24) * 3_600_000, !values["no-mac"]);
  process.stdout.write(`${JSON.stringify({ ...unjudgedReview("cli", reads), reads }, null, 1)}\n`);
}
