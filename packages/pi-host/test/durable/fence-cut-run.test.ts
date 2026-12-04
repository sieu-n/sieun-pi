/**
 * A fence test run cut before its cleanup leaves no unit and no temp folder (run-folder.ts, unit-bind.ts, p551). On 12-03 two runs of
 * test-fence.test.ts were cut before their `after()` and left 8 network holder scopes and two 320 MB folders in /tmp for 29 hours.
 * 1. A child runs test-fence.test.ts's first test with TMPDIR set to a folder of this test.
 * 2. Once a network holder scope and a kernel relay scope of the child's run are up, this test kills the child with SIGKILL.
 * 3. Within 30 s no process names the folder, in its command line or its environment, and the folder is empty.
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

/** The units of the processes whose command line or environment names `folder`, as `systemctl --user` names them. */
function unitsNaming(folder: string): Set<string> {
  const units = new Set<string>();
  for (const pid of readdirSync("/proc").filter(name => /^\d+$/.test(name) && Number(name) !== process.pid)) {
    try {
      const named = [`/proc/${pid}/cmdline`, `/proc/${pid}/environ`].some(file => readFileSync(file).includes(folder));
      const unit = /\/([^/]+\.(?:scope|service))\s*$/.exec(readFileSync(`/proc/${pid}/cgroup`, "utf8"))?.[1];
      if (named) units.add(unit ?? `pid ${pid}`);
    } catch {
      // Gone, or not ours.
    }
  }
  return units;
}

/** The files in `folder` but tsx's compile cache, tsx-<uid>, which tsx keeps in the temp folder across runs by design. */
const leftIn = (folder: string): string[] => readdirSync(folder).filter(name => !/^tsx-\d+$/.test(name));

const until = async <T>(what: string, check: () => T | undefined, ms: number): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const got = check();
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`no ${what} in ${ms / 1000} s`);
    await new Promise(done => setTimeout(done, 250));
  }
};

test("a fence test run killed midway leaves no scope and no temp folder", { skip: process.platform !== "linux" || !process.env.XDG_RUNTIME_DIR }, async () => {
  const folder = mkdtempSync(join(tmpdir(), "pi-host-cut-run-"));
  const imports = process.execArgv.flatMap((arg, i, all) => arg === "--import" ? [arg, all[i + 1]!] : arg.startsWith("--import=") ? [arg] : []);
  const child = spawn(process.execPath, [...imports, "--test", "--test-force-exit", "--test-isolation=none", "--test-name-pattern=cannot write or commit in a real checkout",
    join(import.meta.dirname, "test-fence.test.ts")], { env: { ...process.env, TMPDIR: folder }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const exited = new Promise<void>(done => child.once("exit", () => done()));
  try {
    await until("holder and kernel scopes of the child's run", () => {
      const units = [...unitsNaming(folder)];
      return units.some(unit => unit.startsWith("net-")) && units.some(unit => unit.startsWith("pi-rlm-kernel-")) ? units : undefined;
    }, 600_000).catch(error => { throw new Error(`${error.message}; the child wrote:\n${output.slice(-3000)}`); });
    child.kill("SIGKILL");
    await exited;
    const found = await until("clean end", () => {
      const units = unitsNaming(folder);
      const files = leftIn(folder);
      return units.size || files.length ? undefined : { units, files };
    }, 30_000).catch(() => ({ units: unitsNaming(folder), files: leftIn(folder) }));
    assert.deepEqual({ units: [...found.units], files: found.files }, { units: [], files: [] });
  } finally {
    child.kill("SIGKILL");
    // A red run stops what it left, each unit by its name.
    for (const unit of unitsNaming(folder)) if (!unit.startsWith("pid ")) spawnSync("systemctl", ["--user", "stop", unit]);
    rmSync(folder, { recursive: true, force: true });
  }
});
