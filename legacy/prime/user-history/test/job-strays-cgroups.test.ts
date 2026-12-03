// On 12-02 at 07Z five calls of the job-leftovers sweep's `worker-footprint.py --session` passed their 30 s kill in a box-wide stall and stopped
// nothing, and on 12-03 at load 400 to 520 each call took 7 to 30 s: it read the environment of every process on the box. The strays of a gone
// job are found in the cgroups agent commands run in, and the lines printed before a kill still count.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { strayLines } from "../src/job-leftovers.ts";

const HELPER = new URL("../src/worker-footprint.py", import.meta.url).pathname;
const OWN = existsSync("/proc/self/cgroup") ? "/sys/fs/cgroup" + readFileSync("/proc/self/cgroup", "utf8").trim().split("::").pop() : "";

test("--session reads the environment of only the agents' cgroups and their ancestors, and prints a detached stray there as it finds it",
  { skip: process.platform !== "linux" || !existsSync(`${OWN}/cgroup.procs`) }, t => {
    // Each run's session is its own, so a parallel run's stray in the same cgroup is not this run's.
    const session = `01a239cf-0000-7000-8000-${randomBytes(6).toString("hex")}`;
    const state = `/home/x/.prime/agent/session-artifacts/01a1164b-4a2d-742d-b27a-82f086ed0200/sub-1/${session}/harness`;
    // setsid leaves the sleep under the user's init, in this test's cgroup, as a job's nohup'd helper is left in its kernel's.
    const stray = Number(execFileSync("setsid", ["sh", "-c", "sleep 300 >/dev/null 2>&1 & echo $!"],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", RLM_HARNESS_STATE_DIR: state }, encoding: "utf8" }).trim());
    t.after(() => { try { process.kill(stray, "SIGKILL"); } catch { /* gone */ } });
    // The allowed pids are taken when the helper reads the cgroup: on 12-03 a release run's short-lived test processes left the cgroup before a
    // read after the helper's, and 7 environment reads of then-members counted as outside.
    const script = `
import builtins, io, json, os, runpy, sys
real_open, environ, allowed = builtins.open, set(), set()
def climb(pid):
    while pid > 1 and pid not in allowed:
        allowed.add(pid)
        try:
            with real_open(f"/proc/{pid}/stat") as file:
                pid = int(file.read().rsplit(")", 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            break
climb(os.getpid())
def traced(path, *args, **kwargs):
    name = str(path)
    if name.startswith("/proc/") and name.endswith("/environ"):
        environ.add(int(name.split("/")[2]))
    if name.endswith("/cgroup.procs"):
        with real_open(path) as file:
            text = file.read()
        for pid in map(int, text.split()):
            climb(pid)
        return io.StringIO(text)
    return real_open(path, *args, **kwargs)
builtins.open = traced
sys.argv = [sys.argv[1], "--session", sys.argv[2]]
try:
    runpy.run_path(sys.argv[0], run_name="__main__")
except SystemExit:
    pass
builtins.open = real_open
print(json.dumps({"outside": sorted(environ - allowed), "read": len(environ)}))
`;
    const out = execFileSync("/usr/bin/python3", ["-B", "-c", script, HELPER, session], { env: { ...process.env, FOOTPRINT_AGENT_CGROUPS: OWN }, encoding: "utf8" });
    const lines = out.trim().split("\n").map(line => JSON.parse(line) as { stray?: { pid: number }; strays?: { pid: number }[]; outside?: number[]; read?: number });
    assert.deepEqual(lines.filter(line => line.stray).map(line => line.stray!.pid), [stray], "the stray goes out on its own line first");
    assert.deepEqual(lines.find(line => line.strays)?.strays?.map(entry => entry.pid), [stray]);
    const trace = lines.find(line => line.outside)!;
    assert.deepEqual(trace.outside, [], `the environment of no process outside the agents' cgroups is read (${trace.read} read)`);
  });

test("the strays printed before a kill are stopped, a closing line wins, and a call killed before it printed one fails", () => {
  const killed = Object.assign(new Error("Command failed: worker-footprint.py --session"), { killed: true, signal: "SIGTERM" });
  const one = { pid: 4242, bytes: 1 << 20, started: 1796276000, command: "sleep 300" };
  assert.deepEqual(strayLines(`${JSON.stringify({ stray: one })}\n{"stray": {"pid": 43`, killed), [one]);
  assert.deepEqual(strayLines(`${JSON.stringify({ stray: one })}\n${JSON.stringify({ strays: [one, { ...one, pid: 4343 }], cpu_s: 0.2 })}\n`, null).map(entry => entry.pid), [4242, 4343]);
  assert.throws(() => strayLines("", killed), /Command failed/);
  assert.deepEqual(strayLines(JSON.stringify({ strays: [], cpu_s: 0.1 }), null), []);
});
