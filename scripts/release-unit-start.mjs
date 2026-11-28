/**
 * Whether systemd started a unit before its installed unit file was last written. systemd takes WatchdogSec= and Environment= when it starts
 * a service, and a reload's hand-over keeps the ones of that start. On 11-28 a --no-restart release wrote the apps/chat unit file with
 * WatchdogSec=60 at 22:15:16Z, the next release found the installed file equal to its own and reloaded, and `systemctl show` still read
 * WatchdogUSec=15s from the unit's start at 18:13:14Z.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";

/** systemctl gives the start in whole seconds, so a file written in the second of the start counts as read by it. */
export const writtenAfterStart = (startedSec, writtenMs) => startedSec > 0 && Math.floor(writtenMs / 1000) > startedSec;

/** The unix second systemd last brought the user unit up, or 0 when it is down. A reload does not move it. */
export function startedSecOf(unit) {
  const shown = spawnSync("systemctl", ["--user", "show", "--timestamp=unix", "-p", "ActiveEnterTimestamp", "--value", unit], { encoding: "utf8" }).stdout ?? "";
  return Number(/^@(\d+)/.exec(shown.trim())?.[1] ?? 0);
}

export function owesRestart(unit, file) {
  let writtenMs = 0;
  try { writtenMs = statSync(file).mtimeMs; } catch { return false; }
  return writtenAfterStart(startedSecOf(unit), writtenMs);
}
