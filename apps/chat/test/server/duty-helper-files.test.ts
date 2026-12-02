/**
 * A helper's files: each launch keeps its own state copy, so a cleanup of one run that lands late leaves the STATE_FILE of the next run; a
 * wait reads a wrapper whose cmdline is empty as still running; a crash shows its error line; and a helper past its schedule gap is stopped.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/duty-helper-files.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { clearHelper, dutyBrief, helperRun, launchHelper, lightsMessage, runsScript, waitHelper, type HelperLaunch } from "../../server/duty-run.ts";
import type { Duty, DutyRun } from "../../web/src/lib/api/shared/duty.ts";

delete process.env.INVOCATION_ID;

const duty = (helper?: string): Duty => ({
  id: "d1", name: "Files", text: "Keep the files.", schedule: { kind: "every", minutes: 60 }, ...(helper ? { helper } : {}), status: "active", createdAt: 1, updatedAt: 1, runCount: 0,
});
const launchable = (helper: string) => ({ ...duty(), helper });

test("a late cleanup of one run's helper leaves the next run's STATE_FILE", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-files-"));
  try {
    // The helper waits 300 ms before it reads its STATE_FILE, the gap in which the last run's cleanup lands.
    const script = `const fs = require("fs"); setTimeout(() => { const seen = JSON.parse(fs.readFileSync(process.env.STATE_FILE, "utf8")); ` +
      `fs.writeFileSync(process.env.STATE_FILE, JSON.stringify({ runs: (seen.runs ?? 0) + 1 })); ` +
      `fs.writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [{ label: "runs", value: (seen.runs ?? 0) + 1, color: "green" }] })); }, 300);`;
    const helper = launchable(`node -e '${script}'`);
    const first = await launchHelper(helper, dir, dir, join(dir, "d1-261123-050000.json"), [], "files-1");
    assert.deepEqual(await waitHelper(helper, first), { lights: [{ label: "runs", value: 1, color: "green" }] });
    const second = await launchHelper(helper, dir, dir, join(dir, "d1-261123-050001.json"), [], "files-2");
    await clearHelper(first);
    assert.deepEqual(await waitHelper(helper, second), { lights: [{ label: "runs", value: 2, color: "green" }] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wrapper pid whose cmdline reads empty, as inside its execve, still runs, so the wait reads the exit file it writes later", async () => {
  assert.equal(runsScript(null, "/d/d1.sh"), false, "no such process");
  assert.equal(runsScript("/bin/sh\0/d/d1.sh\0", "/d/d1.sh"), true);
  assert.equal(runsScript("node\0server.js\0", "/d/d1.sh"), false, "a reused pid");
  assert.equal(runsScript("", "/d/d1.sh"), true, "inside its execve, or ended and not reaped yet");
  // A process with an empty cmdline that stays: a child perl never reaps. The holder is no dash script: dash catches SIGCHLD and reaps a
  // child that exits before its `exec sleep` with wait4(-1, WNOHANG), so under load the pid went away after the loop below saw it empty,
  // and this test failed in a parallel run at load 150.
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-exec-"));
  const holder = spawn("perl", ["-e", "$| = 1; my $pid = fork() // die; if (!$pid) { exit 0 } print \"$pid\\n\"; sleep 5"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const pid = Number(await new Promise<string>(done => holder.stdout!.once("data", chunk => done(String(chunk)))));
    while (readFileSync(`/proc/${pid}/cmdline`, "utf8") !== "") await new Promise(done => setTimeout(done, 10));
    const at = (name: string) => join(dir, name);
    const launch: HelperLaunch = { output: at("d1.json"), exit: at("d1.exit"), stderr: at("d1.stderr.log"), nextState: at("d1.next-state.json"),
      script: at("d1.sh"), env: at("d1.env"), startedAt: Date.now(), hardStopMs: 30_000, runner: { kind: "pid", pid } };
    setTimeout(() => {
      writeFileSync(launch.output, JSON.stringify({ lights: [{ label: "up", value: 1, color: "green" }] }));
      writeFileSync(launch.exit, "0\n");
    }, 300);
    assert.deepEqual(await waitHelper(duty(), launch), { lights: [{ label: "up", value: 1, color: "green" }] });
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a helper that crashes with a stack gives a run with its error line, and the error names the file with its whole stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-crash-"));
  try {
    const crash = join(dir, "crash.mjs");
    writeFileSync(crash, "function deep() { throw new TypeError('the board answered 502'); }\nfunction mid() { deep(); }\nmid();\n");
    const run = await helperRun({ duty: duty(`node ${crash}`), cwd: dir, dir, at: Date.now(), trigger: "hand", lastRuns: [], tag: "crash" });
    assert.deepEqual(run.lights, []);
    assert.match(run.error!, /^exit 1: TypeError: the board answered 502 \(all of stderr: /);
    assert.doesNotMatch(run.error!, /Node\.js v\d/);
    const stderr = readFileSync(/all of stderr: (.*)\)$/.exec(run.error!)![1]!, "utf8");
    assert.match(stderr, /at deep \(/);
    assert.match(stderr, /Node\.js v\d/);
    assert.ok(!existsSync(join(dir, "d1.state.json")), "a failed run keeps no state");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a helper still at work after its duty's schedule gap is stopped, and its run reads that", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-stop-"));
  try {
    const helper = launchable("sleep 30");
    const launch = await launchHelper(helper, dir, dir, join(dir, "d1-261123-050000.json"), [], "stop");
    await assert.rejects(waitHelper(helper, { ...launch, hardStopMs: 200 }), /^Error: stopped at its hard stop after 0 min/);
    assert.equal(launch.hardStopMs, 60 * 60_000, "the stop is the schedule's gap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the helper reads the duty's last runs in LAST_RUNS_FILE, in the state folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-runs-"));
  try {
    const last: DutyRun[] = [{ at: 5, trigger: "schedule", ms: 3, lights: [{ label: "up", value: 1, color: "green" }] }];
    const helper = `node -e 'const fs = require("fs"); const runs = JSON.parse(fs.readFileSync(process.env.LAST_RUNS_FILE, "utf8")); ` +
      `fs.writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [{ label: process.env.LAST_RUNS_FILE, value: runs[0].at, color: "amber" }] }))'`;
    const run = await helperRun({ duty: duty(helper), cwd: dir, dir, at: Date.now(), trigger: "schedule", lastRuns: last, tag: "runs" });
    assert.deepEqual(run.lights, [{ label: join(dir, "d1.last-runs.json"), value: 5, color: "amber" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the helper reads its agent in DUTY_AGENT, and a duty of no agent runs with none, also when the server's env has one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "duty-helper-agent-"));
  const before = process.env.DUTY_AGENT;
  try {
    const helper = `node -e 'require("fs").writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ lights: [{ label: "agent", value: process.env.DUTY_AGENT ?? "none", color: "green" }] }))'`;
    const mine = await helperRun({ duty: duty(helper), cwd: dir, dir, at: Date.now(), trigger: "hand", lastRuns: [], tag: "agent-1", agent: "ag_designer" });
    assert.deepEqual(mine.lights, [{ label: "agent", value: "ag_designer", color: "green" }]);
    process.env.DUTY_AGENT = "ag_server";
    const none = await helperRun({ duty: duty(helper), cwd: dir, dir, at: Date.now() + 1000, trigger: "hand", lastRuns: [], tag: "agent-2" });
    assert.deepEqual(none.lights, [{ label: "agent", value: "none", color: "green" }]);
  } finally {
    if (before === undefined) delete process.env.DUTY_AGENT;
    else process.env.DUTY_AGENT = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the brief is the duty's text, the run's lights and the two closing lines, and the message to a working job is the lights alone", () => {
  const run: DutyRun = { at: Date.parse("2026-11-30T06:30:00+09:00"), trigger: "schedule", ms: 40, detail: "/d/d1-261130-063000.json",
    lights: [{ label: "slowest api p90 ms", value: 1305, target: "at most 1000", color: "red" }, { label: "state", value: "up", color: "amber" }] };
  assert.equal(dutyBrief({ duty: duty("node speed.mjs"), agent: "agent factory", run, boardApi: "http://b/board" }), [
    "# The Files duty of agent factory",
    "Keep the files.",
    "## This run's lights (2026-11-30 06:30 KST)\n- red   slowest api p90 ms: 1305 (target at most 1000)\n- amber state: up\nThe helper's full output: /d/d1-261130-063000.json. The helper: node speed.mjs.",
    "You decide what this needs: find the cause of anything wrong and fix it, or end at once when nothing needs work. A light is the helper's reading, so check the real state. Your board is GET http://b/board.",
    "End with a report of at most 3 lines, sent with send_message; when nothing needs the agent, send nothing.",
  ].join("\n\n"));
  assert.equal(lightsMessage({ duty: duty("node speed.mjs"), run }),
    "The Files run of 06:30 KST read:\n- red   slowest api p90 ms: 1305 (target at most 1000)\n- amber state: up\nFull output: /d/d1-261130-063000.json.");
  const failed: DutyRun = { at: run.at, trigger: "hand", ms: 9, lights: [], error: "exit 2: Error: no source (all of stderr: /d/e.log)" };
  assert.equal(lightsMessage({ duty: duty("node speed.mjs"), run: failed }), "The Files run of 06:30 KST: the helper failed: exit 2: Error: no source (all of stderr: /d/e.log).");
  assert.equal(lightsMessage({ duty: duty(), run: { at: run.at, trigger: "schedule", ms: 0, lights: [] } }), "The Files run of 06:30 KST came due while you work. The duty has no helper, so it has no new lights.");
});
