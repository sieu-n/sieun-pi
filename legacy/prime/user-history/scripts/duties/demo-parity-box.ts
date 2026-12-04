import { readFile, writeFile } from "node:fs/promises";
import { carriedLight } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { DutyRun, Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { git, type Item, parityLights, pinLag } from "./demo-parity.ts";
import { boxPrecheck, MAC_HOST, macAway, macCommand, macSilent, macSsh } from "./mac-reach.ts";
import { isMain } from "./main-module.ts";

/**
 * The box side of the 5180 parity duty's helper (demo-parity.ts). 5180 and its checkout live on the owner's Mac, so this runs demo-parity.ts
 * from the Mac's sieun-pi checkout over `ssh mac` and writes what it printed. While Tailscale lists the Mac asleep it measures nothing: it
 * writes a `host_away` item and `awayLights`. The Mac slept at the duty's 06:05 KST run on 11-27, 11-28 and 11-29.
 * The pin light needs no Mac: `boxPinLag` reads the PIN committed on GitHub's dev/sieun-mac in us-metal02's checkout, which fetches it
 * with staging. From 11-30 to 12-05 the Mac slept at every run and the pin light showed 11-29's 34.8 h while the pin had moved on 12-04.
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

/** The pin light's reading on us-metal02: the PIN committed on origin/dev/sieun-mac against origin/staging, with a note that 5180 was not asked. */
export async function boxPinLag(now: number): Promise<{ metrics: Record<string, number>; flagged: Item[] }> {
  const pin = await git("show", "origin/dev/sieun-mac:apps/virev-demo/PIN");
  const lag = await pinLag(pin, now, "us-metal02's");
  return { metrics: lag.metrics, flagged: [{ at: now, kind: "pin_from_branch", excerpt: `the Mac is away, so the hours behind staging read the PIN ` +
    `${pin.slice(0, 10)} committed on origin/dev/sieun-mac, not the pin 5180 serves` }, ...lag.flagged] };
}

/** What mac-reach.ts ends a `host_away` item with for the Prime chat's runner. The sw factory runner starts no run when the Mac is back. */
const RERUN_LINE = "; the duty reruns once Tailscale reads it online";

/**
 * The helper's output text: the Mac's own, or a `host_away` output with `awayLights` added and no word of a rerun. `pin` is the box's own
 * pin lag reading (`boxPinLag`), which replaces the carried pin light and joins the metrics and flagged items.
 */
export function withAwayLights(text: string, lastRuns: readonly Pick<DutyRun, "at" | "lights">[],
  pin?: { metrics: Record<string, number>; flagged: Item[] }): string {
  let output: unknown;
  try { output = JSON.parse(text); } catch { return text; }
  if (typeof output !== "object" || output === null || "lights" in output) return text;
  const carried = awayLights(lastRuns);
  const lights = pin ? [...carried.slice(0, 2), parityLights({ pin_behind_h: pin.metrics.pin_behind_h })[2]!] : carried;
  const flagged = [...("flagged" in output && Array.isArray(output.flagged) ? output.flagged : []), ...(pin?.flagged ?? [])];
  return JSON.stringify({ lights, ...output, metrics: { ...("metrics" in output ? output.metrics as object : {}), ...pin?.metrics }, flagged })
    .replaceAll(RERUN_LINE, "");
}

async function readLastRuns(): Promise<Pick<DutyRun, "at" | "lights">[]> {
  if (!process.env.LAST_RUNS_FILE) return [];
  const runs: unknown = JSON.parse(await readFile(process.env.LAST_RUNS_FILE, "utf8"));
  return Array.isArray(runs) ? runs.filter(run => Array.isArray(run?.lights)) : [];
}

if (isMain(import.meta.url)) {
  const what = "5180's parity walk is";
  const { code, text, stderr } = await boxPrecheck({ away: () => macAway(MAC_HOST, what, Date.now()), silent: () => macSilent(MAC_HOST, what, Date.now()),
    ssh: () => macSsh(macCommand("scripts/duties/demo-parity.ts")) });
  if (stderr) process.stderr.write(stderr);
  const output = code === 0 ? withAwayLights(text, await readLastRuns(), await boxPinLag(Date.now())) : text;
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, output);
  else process.stdout.write(output);
  process.exitCode = code;
}
