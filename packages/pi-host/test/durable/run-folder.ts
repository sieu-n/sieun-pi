/**
 * Import this in a test file that starts a fenced agent's units, so a run cut before its `after()` cleanup, by SIGKILL, a timeout or the
 * end of a release test stage, leaves no unit and no temp folder. On Linux with a systemd user manager it:
 * 1. makes this process's run folder in the temp folder and points TMPDIR at it, so the test's mkdtemp folders land inside it;
 * 2. starts a service that waits for this process to end and then removes the run folder;
 * 3. binds pi-host's network holder scopes, its broker's units (`unit-bind.ts`) and pi-rlm's kernel relay scopes to that service, so
 *    systemd stops them when it ends.
 * On 12-03 two runs of test-fence.test.ts were cut before their cleanup and left 8 holder scopes and two 320 MB folders in /tmp for 29
 * hours, since a holder ends only once its agent's folder is gone, and a kernel relay with no client lives 24 hours (p551).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bindRelaysTo } from "../../../pi-rlm/src/core/kernel.ts";
import { bindUnitsTo } from "../../src/durable/unit-bind.ts";

function start(): string | undefined {
  if (process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR) return undefined;
  const folder = mkdtempSync(join(tmpdir(), "pi-host-run-"));
  const unit = `pi-host-run-${process.pid}-${basename(folder).slice(-6)}.service`;
  const started = spawnSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${unit}`, `--property=ExecStopPost=/bin/rm -rf "${folder}"`,
    "tail", `--pid=${process.pid}`, "-f", "/dev/null"], { encoding: "utf8" });
  if (started.status !== 0) {
    rmSync(folder, { recursive: true, force: true });
    process.stderr.write(`run-folder: no service removes this run's folders after a cut run: ${(started.stderr || started.error?.message || "").trim()}\n`);
    return undefined;
  }
  process.env.TMPDIR = folder;
  bindUnitsTo(unit);
  bindRelaysTo(unit);
  return folder;
}

/** This process's run folder, which a service removes once the process ends, or undefined where none could start. */
export const RUN_FOLDER = start();
