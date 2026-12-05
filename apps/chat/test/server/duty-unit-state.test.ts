/**
 * A wait on a helper in a systemd unit reads whether the unit still runs with no child process: each child_process spawn forks the 1 GB
 * server on its loop, and over the 24 h to 01:30Z 12-05 the `systemctl show` of each poll held the loop 12.7 s, up to 725 ms at once. The
 * wait still reads the unit as running while it is active and while it is deactivating, and as ended once it is gone or never started.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/duty-unit-state.test.ts
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchHelper, waitHelper, type HelperLaunch } from "../../server/duty-run.ts";
import type { Duty } from "../../web/src/lib/api/shared/duty.ts";

const userManager = (() => {
  try {
    execFileSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = userManager ? false : "needs a systemd user manager";

const duty: Duty = { id: "d1", name: "Units", text: "Read the unit.", schedule: { kind: "every", minutes: 60 }, status: "active", createdAt: 1, updatedAt: 1, runCount: 0 };

/** The child processes this process starts while `work` runs. */
async function spawnsDuring<T>(work: () => Promise<T>): Promise<{ value: T; spawns: number }> {
  let spawns = 0;
  const seen = () => { spawns++; };
  subscribe("child_process", seen);
  try {
    return { value: await work(), spawns };
  } finally {
    unsubscribe("child_process", seen);
  }
}

const launchOf = (dir: string, unit: string): HelperLaunch => ({
  output: join(dir, "d1.json"), exit: join(dir, "d1.exit"), stderr: join(dir, "d1.stderr.log"), nextState: join(dir, "d1.next-state.json"),
  script: join(dir, "d1.sh"), env: join(dir, "d1.env"), startedAt: Date.now(), hardStopMs: 600_000, runner: { kind: "unit", unit },
});

test("a helper in a unit is waited for with no child process, and its lights are read", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-unit-state-"));
  const invocation = process.env.INVOCATION_ID;
  process.env.INVOCATION_ID = "duty-unit-state-test";
  try {
    const launch = await launchHelper({ ...duty, helper: `sleep 1.5; printf '{"lights":[{"label":"up","value":1,"color":"green"}]}' > "$OUTPUT_FILE"` },
      dir, dir, join(dir, "d1-261205-013000.json"), [], `unit-state-${process.pid}`);
    assert.equal(launch.runner.kind, "unit");
    // A wait that reads the exit file first ends with no poll of the unit; the helper's 1.5 s makes the wait poll it about 10 times.
    const { value, spawns } = await spawnsDuring(() => waitHelper(duty, launch));
    assert.deepEqual(value, { lights: [{ label: "up", value: 1, color: "green" }] });
    assert.equal(spawns, 0, `the wait started ${spawns} child processes`);
  } finally {
    if (invocation === undefined) delete process.env.INVOCATION_ID; else process.env.INVOCATION_ID = invocation;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a unit that is deactivating still runs, and one that ended or never started has ended", { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-unit-state-"));
  const unit = `duty-unit-state-stop-${process.pid}`;
  try {
    // The unit's processes ignore SIGTERM, so at its 1 s RuntimeMaxSec the unit sits in deactivating until the 2 s stop timeout kills them.
    execFileSync("systemd-run", ["--user", `--unit=${unit}`, "--collect", "--quiet", "-p", "RuntimeMaxSec=1", "-p", "TimeoutStopSec=2",
      "/bin/sh", "-c", `trap "" TERM; sleep 30`]);
    const started = Date.now();
    let deactivatingAt = 0;
    const watch = setInterval(() => {
      if (!deactivatingAt && execFileSync("systemctl", ["--user", "show", "-p", "ActiveState", "--value", unit], { encoding: "utf8" }).trim() === "deactivating") deactivatingAt = Date.now() - started;
    }, 100);
    let result: unknown;
    try {
      result = await waitHelper(duty, launchOf(dir, unit)).catch((error: Error) => error.message);
    } finally {
      clearInterval(watch);
    }
    const tookMs = Date.now() - started;
    assert.match(String(result), /^it ended with no exit code/);
    assert.ok(deactivatingAt > 0, "the unit was seen deactivating");
    assert.ok(tookMs >= deactivatingAt + 500, `the wait ended ${tookMs} ms in, while the unit went deactivating at ${deactivatingAt} ms`);

    const never = await spawnsDuring(() => waitHelper(duty, launchOf(dir, `duty-unit-state-never-${process.pid}`)).catch((error: Error) => error.message));
    assert.match(String(never.value), /^it ended with no exit code/);
    assert.equal(never.spawns, 0, `the wait on a unit that never started started ${never.spawns} child processes`);
  } finally {
    try { execFileSync("systemctl", ["--user", "stop", `${unit}.service`], { stdio: "ignore" }); } catch { /* it ended */ }
    rmSync(dir, { recursive: true, force: true });
  }
});
