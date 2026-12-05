/**
 * A relay start that is slow or fails (`startRelay` in src/core/kernel.ts). On 11-29 17:03-17:05Z the systemd user manager on us-metal02
 * started no unit for 118 s; the start gave up after 30 s while its `systemd-run` still waited, and the next cell started a second relay
 * for the same socket.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { Kernel, newestDescendant, procWhere } from "../src/core/kernel.ts";
import { RUNTIME_SRC } from "../src/core/python.ts";
import { testPython } from "./helpers.ts";

let python = "";
before(async () => {
  python = await testPython();
});

function rig(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "pi-rlm-start-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const script = (file: string, body: string, shell = "/bin/sh"): string => {
    const path = join(bin, file);
    writeFileSync(path, `#!${shell}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "", PYTHONPATH: RUNTIME_SRC, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "" };
  const relay = { socket: join(dir, "k.sock"), logPath: join(dir, "relay.log"), wakeSession: "s1", unit: `pi-rlm-test-${process.pid}-${Date.now()}-${name}` };
  return { dir, script, relay, options: (py: string) => ({ python: py, cwd: dir, env, onHostRequest: async () => ({}) }) };
}

const systemd = process.platform === "linux" && Boolean(process.env.XDG_RUNTIME_DIR) && (() => {
  try {
    execFileSync("systemctl", ["--user", "is-system-running"], { stdio: "ignore" });
    return true;
  } catch (error) {
    return (error as { status?: number }).status === 1;
  }
})();
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a relay start slower than its target says what it waits on and still gives a kernel", { timeout: 120_000 }, async () => {
  const { dir, script, relay, options } = rig("slow");
  // The relay starts 2.5 s late; the kernel it starts through the same wrapper does not.
  const slow = script("slow-python", `case "$1" in *kernel_relay.py) sleep 2.5;; esac\nexec ${JSON.stringify(python)} "$@"`);
  const lines: string[] = [];
  try {
    const kernel = (await Kernel.relay(options(slow), { ...relay, startTargetMs: 1000, onSlowStart: line => lines.push(line) }, true))!;
    assert.equal((await kernel.ready).reattached, false);
    assert.equal((await kernel.execute("6 * 7")).result, "42");
    assert.ok(lines.length >= 2, `a line at each target passed: ${JSON.stringify(lines)}`);
    // At a busy moment the first line can still find systemd-run waiting for the scope.
    assert.match(lines[0]!, /^1 s without the kernel relay's socket .*k\.sock, past the 1 s target: (the relay process \(pid \d+\) has not opened it(, and .*)?; see .*relay\.log|systemd-run \(pid \d+\) waits for the systemd user manager to start .*)$/);
    await kernel.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relay whose starter ends without a socket fails at once with the end of its log", { timeout: 60_000 }, async () => {
  const { dir, script, relay, options } = rig("dead");
  const dead = script("dead-python", `echo "relay: no such venv" >&2\nexit 3`);
  const began = Date.now();
  try {
    await assert.rejects(Kernel.relay(options(dead), relay, true), /the kernel relay exited \(code 3, signal null\) before it opened .*k\.sock; .*relay\.log ends:\nrelay: no such venv/);
    assert.ok(Date.now() - began < 20_000, `the start failed in ${Date.now() - began} ms, long before the 30 s target`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a start whose systemd-run still waits for its scope names systemd-run and the unit, and an abort ends the starter", { skip: !systemd, timeout: 60_000 }, async () => {
  const { dir, script, relay, options } = rig("queued");
  // systemd-run as it was on 11-29: it asked for the scope and waits, and the relay it would become has not started. The wait is a
  // read of a pipe nobody writes, so the script has no child that would outlive it.
  const pipe = join(dir, "never");
  execFileSync("mkfifo", [pipe]);
  script("systemd-run", `read -r -t 600 _ <> ${JSON.stringify(pipe)}`, "/bin/bash");
  const lines: string[] = [];
  const abort = new AbortController();
  try {
    const start = Kernel.relay(options(python), { ...relay, startTargetMs: 1000, onSlowStart: line => { lines.push(line); if (lines.length === 2) abort.abort(); }, signal: abort.signal }, true);
    await assert.rejects(start, /the kernel relay start was ended before it opened .*k\.sock/);
    assert.equal(lines.length, 2);
    const pid = Number(/pid (\d+)/.exec(lines[1]!)?.[1]);
    assert.match(lines[1]!, new RegExp(`^2 s without .* past the 1 s target: systemd-run \\(pid ${pid}\\) waits for the systemd user manager to start ${relay.unit}\\.scope`));
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(alive(pid), false, "the starter is gone, so no relay comes up later on this socket");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A /proc of `pids`, each with its stat line, wchan and children, for `procWhere` and `newestDescendant`. */
function fakeProc(pids: Record<number, { comm: string; state: string; wchan: string; children?: number[] }>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-rlm-proc-"));
  for (const [pid, p] of Object.entries(pids)) {
    mkdirSync(join(root, pid, "task", pid), { recursive: true });
    writeFileSync(join(root, pid, "comm"), `${p.comm}\n`);
    writeFileSync(join(root, pid, "stat"), `${pid} (${p.comm} x) ${p.state} 1 ${pid} ${pid} 0 -1\n`);
    writeFileSync(join(root, pid, "wchan"), p.wchan);
    writeFileSync(join(root, pid, "task", pid, "children"), (p.children ?? []).join(" ") + (p.children?.length ? " " : ""));
  }
  return root;
}

test("a slow start names where the user manager and the far end of a relay's chain sleep", () => {
  const root = fakeProc({
    8987: { comm: "systemd", state: "D", wchan: "cgroup_kn_lock_live" },
    100: { comm: "run", state: "S", wchan: "do_wait", children: [101] },
    101: { comm: "init", state: "S", wchan: "do_wait", children: [102, 105] },
    102: { comm: "python3", state: "S", wchan: "do_wait" },
    105: { comm: "bwrap", state: "D", wchan: "rwsem_down_write_slowpath" },
    200: { comm: "python3", state: "R", wchan: "0" },
  });
  try {
    assert.equal(procWhere(8987, root), "D in cgroup_kn_lock_live");
    assert.equal(procWhere(200, root), "R on a CPU");
    assert.equal(procWhere(999, root), undefined);
    assert.deepEqual(newestDescendant(100, root), { pid: 105, comm: "bwrap" });
    assert.equal(newestDescendant(200, root), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
