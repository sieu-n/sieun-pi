import { readFile, writeFile } from "node:fs/promises";
import { carriedLight } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { DutyRun, Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { parityLights } from "./demo-parity.ts";
import { boxPrecheck, MAC_HOST, macAway, macCommand, macSilent, macSsh } from "./mac-reach.ts";
import { isMain } from "./main-module.ts";

/**
 * The box side of the 5180 parity duty's helper (demo-parity.ts). 5180 and its checkout live on the owner's Mac, so this runs demo-parity.ts
 * from the Mac's sieun-pi checkout over `ssh mac` and writes what it printed. While Tailscale lists the Mac asleep it measures nothing: it
 * writes a `host_away` item and `awayLights`. The Mac slept at the duty's 06:05 KST run on 11-27, 11-28 and 11-29.
 */

/**
 * The lights of a run that could not reach the Mac: each of the duty's lights with the number of the newest of `lastRuns` that measured
 * it, amber with the day it was read, or amber "not measured" when none of them did.
 */
export function awayLights(lastRuns: readonly Pick<DutyRun, "at" | "lights">[]): Light[] {
  return parityLights({}).map(unread => {
    for (const run of lastRuns) {
      const read = run.lights.find(one => one.label === unread.label && one.color !== "amber");
      if (read) return carriedLight(read, run.at);
    }
    return unread;
  });
}

/** What mac-reach.ts ends a `host_away` item with for the Prime chat's runner. The sw factory runner starts no run when the Mac is back. */
const RERUN_LINE = "; the duty reruns once Tailscale reads it online";

/** The helper's output text: the Mac's own, or a `host_away` output with `awayLights` added and no word of a rerun. */
export function withAwayLights(text: string, lastRuns: readonly Pick<DutyRun, "at" | "lights">[]): string {
  let output: unknown;
  try { output = JSON.parse(text); } catch { return text; }
  if (typeof output !== "object" || output === null || "lights" in output) return text;
  return JSON.stringify({ lights: awayLights(lastRuns), ...output }).replaceAll(RERUN_LINE, "");
}

async function readLastRuns(): Promise<Pick<DutyRun, "at" | "lights">[]> {
  if (!process.env.LAST_RUNS_FILE) return [];
  const runs: unknown = JSON.parse(await readFile(process.env.LAST_RUNS_FILE, "utf8"));
  return Array.isArray(runs) ? runs.filter(run => Array.isArray(run?.lights)) : [];
}

if (isMain(import.meta.url)) {
  const what = "5180's pin lag and the parity walk are";
  const { code, text, stderr } = await boxPrecheck({ away: () => macAway(MAC_HOST, what, Date.now()), silent: () => macSilent(MAC_HOST, what, Date.now()),
    ssh: () => macSsh(macCommand("scripts/duties/demo-parity.ts")) });
  if (stderr) process.stderr.write(stderr);
  const output = code === 0 ? withAwayLights(text, await readLastRuns()) : text;
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, output);
  else process.stdout.write(output);
  process.exitCode = code;
}
