/**
 * light.ts builds one light of a duty helper, and lights.mjs wraps a helper that prints only `{ metrics }`: it runs the command, adds one
 * light per threshold to what the command wrote, hands the command the duty's last runs in the shape it reads, and exits as it exits.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { light, metricLights, metricsRun, parseThreshold, thresholdArg } from "../../scripts/duties/light.ts";
import { parseLights, type DutyRun } from "../../web/src/lib/api/shared/duty.ts";

const LIGHTS = join(import.meta.dirname, "../../scripts/duties/lights.mjs");

/** A helper in the `{ metrics }` form: it writes HELPER_OUTPUT to OUTPUT_FILE with what it read from LAST_RUNS_FILE, then exits HELPER_EXIT. */
const HELPER = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const runs = process.env.LAST_RUNS_FILE && existsSync(process.env.LAST_RUNS_FILE) ? JSON.parse(readFileSync(process.env.LAST_RUNS_FILE, "utf8")) : null;
if (process.env.HELPER_OUTPUT) writeFileSync(process.env.OUTPUT_FILE, JSON.stringify({ ...JSON.parse(process.env.HELPER_OUTPUT), read: { runs, runsFile: process.env.LAST_RUNS_FILE, outputFile: process.env.OUTPUT_FILE, state: process.env.STATE_FILE } }));
process.exit(Number(process.env.HELPER_EXIT ?? 0));
`;

function rig(): { dir: string; helper: string; output: string; run(thresholds: string[], env: Record<string, string>): { status: number | null; stderr: string; stdout: string } } {
  const dir = mkdtempSync(join(tmpdir(), "lights-test-"));
  const helper = join(dir, "helper.mjs");
  const output = join(dir, "d1-261130-063000.json");
  writeFileSync(helper, HELPER);
  return {
    dir, helper, output,
    run(thresholds, env) {
      const { OUTPUT_FILE: _output, LAST_RUNS_FILE: _runs, STATE_FILE: _state, ...own } = process.env;
      const result = spawnSync(process.execPath, [LIGHTS, ...thresholds, "--", process.execPath, helper], { env: { ...own, ...env }, encoding: "utf8" });
      return { status: result.status, stderr: result.stderr, stdout: result.stdout };
    },
  };
}

test("a light is green on target, red off it, and amber when nothing was measured", () => {
  assert.deepEqual(light("thread open p90", 142, "<=", 200, " ms"), { label: "thread open p90", value: "142 ms", target: "at most 200 ms", color: "green" });
  assert.deepEqual(light("slowest api p90", 1305, "<=", 1000, " ms"), { label: "slowest api p90", value: "1,305 ms", target: "at most 1,000 ms", color: "red" });
  assert.deepEqual(light("notes shared", 99.4, ">=", 99.5, "%"), { label: "notes shared", value: "99.4%", target: "at least 99.5%", color: "red" });
  assert.deepEqual(light("failed sends", 0, "<=", 0), { label: "failed sends", value: 0, target: "at most 0", color: "green" });
  assert.deepEqual(light("recall right", 100, ">=", 90, "%", 0), { label: "recall right", value: "not measured", target: "at least 90%", color: "amber" });
  for (const none of [undefined, null, Number.NaN, "12"]) assert.equal(light("x", none, "<=", 0).color, "amber");
});

test("a threshold reads back from its command line form", () => {
  for (const threshold of [{ key: "slowest_api_p90_ms", op: "<=", target: 1000 }, { key: "valid_pct", op: ">=", target: 99.5 }, { key: "drift", op: ">=", target: -3 }] as const) {
    assert.deepEqual(parseThreshold(thresholdArg(threshold)), threshold);
  }
  for (const bad of ["slowest<1000", "Slow<=1", "slow<=fast", "<=3", "slow<="]) assert.equal(parseThreshold(bad), null, bad);
});

test("lights.mjs adds one light per threshold, in order, and keeps what the helper wrote", () => {
  const { dir, output, run } = rig();
  const helperOutput = { metrics: { slow_ms: 5, valid_pct: 99, asked_wrong: 0, text: "x" }, n: { asked_wrong: 0, slow_ms: 12 }, flagged: [{ kind: "slow", excerpt: "one slow call" }] };
  const result = run(["slow_ms<=10", "valid_pct>=99.5", "asked_wrong<=0", "text<=1", "gone<=0"], { OUTPUT_FILE: output, HELPER_OUTPUT: JSON.stringify(helperOutput) });
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(written.lights, [
    { label: "slow ms", value: 5, target: "at most 10", color: "green" },
    { label: "valid pct", value: 99, target: "at least 99.5", color: "red" },
    { label: "asked wrong", value: "not measured", target: "at most 0", color: "amber" },
    { label: "text", value: "not measured", target: "at most 1", color: "amber" },
    { label: "gone", value: "not measured", target: "at most 0", color: "amber" },
  ]);
  assert.deepEqual(parseLights(written), written.lights);
  assert.deepEqual({ metrics: written.metrics, n: written.n, flagged: written.flagged }, helperOutput);
  assert.notEqual(written.read.outputFile, output);
  assert.deepEqual(readdirSync(dir).sort(), ["d1-261130-063000.json", "helper.mjs"]);
  rmSync(dir, { recursive: true });
});

test("an output whose one n is 0 measured nothing, so every light is amber", () => {
  const { dir, output, run } = rig();
  const result = run(["wrong_pct<=5", "asked>=1"], { OUTPUT_FILE: output, HELPER_OUTPUT: JSON.stringify({ metrics: { wrong_pct: 0, asked: 0 }, n: 0 }) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).lights.map((one: { color: string; value: unknown }) => [one.color, one.value]), [["amber", "not measured"], ["amber", "not measured"]]);
  rmSync(dir, { recursive: true });
});

test("lights.mjs exits with the helper's exit code and writes no output for a helper that failed", () => {
  const { dir, output, run } = rig();
  const result = run(["slow_ms<=10"], { OUTPUT_FILE: output, HELPER_OUTPUT: JSON.stringify({ metrics: { slow_ms: 5 } }), HELPER_EXIT: "3" });
  assert.equal(result.status, 3);
  assert.equal(existsSync(output), false);
  assert.deepEqual(readdirSync(dir), ["helper.mjs"]);
  rmSync(dir, { recursive: true });
});

test("a helper that exits 0 and writes nothing fails with exit 1 and a line that names it", () => {
  const { dir, output, run } = rig();
  const result = run(["slow_ms<=10"], { OUTPUT_FILE: output });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exited 0 and wrote no JSON object to OUTPUT_FILE/);
  assert.equal(existsSync(output), false);
  rmSync(dir, { recursive: true });
});

test("a bad command line exits 2 before any command runs", () => {
  const { dir, output, run } = rig();
  assert.equal(run(["slow_ms<10"], { OUTPUT_FILE: output }).status, 2);
  assert.equal(spawnSync(process.execPath, [LIGHTS, "slow_ms<=10"], { encoding: "utf8" }).status, 2);
  assert.equal(spawnSync(process.execPath, [LIGHTS, "slow_ms<=10", "--"], { encoding: "utf8" }).status, 2);
  rmSync(dir, { recursive: true });
});

test("with no threshold the helper's output gets an empty lights list", () => {
  const { dir, output, run } = rig();
  const result = run([], { OUTPUT_FILE: output, HELPER_OUTPUT: JSON.stringify({ metrics: { slow_ms: 50 } }) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).lights, []);
  rmSync(dir, { recursive: true });
});

test("without OUTPUT_FILE the output with its lights prints to stdout", () => {
  const { dir, run } = rig();
  const result = run(["slow_ms<=10"], { HELPER_OUTPUT: JSON.stringify({ metrics: { slow_ms: 50 } }) });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).lights, [{ label: "slow ms", value: 50, target: "at most 10", color: "red" }]);
  rmSync(dir, { recursive: true });
});

test("the helper reads the duty's last runs as value, target and verdict per run, from a copy beside LAST_RUNS_FILE", () => {
  const { dir, output, run } = rig();
  const detail = (name: string, content: unknown): string => { const file = join(dir, name); writeFileSync(file, JSON.stringify(content)); return file; };
  const job = { id: "t1", name: "Portal stays up duty 261129-063000", submission: 7, reported: true };
  const runs: DutyRun[] = [
    { at: 300, trigger: "hand", ms: 9, lights: [], detail: detail("d1-c.json", { metrics: { slow_ms: 30, valid_pct: 100, other: 4 }, lights: [] }), job, sent: true },
    { at: 200, trigger: "schedule", ms: 8, lights: [], detail: detail("d1-b.json", { metrics: { slow_ms: 4, valid_pct: 100 } }) },
    { at: 100, trigger: "schedule", ms: 7, lights: [], error: "exit 1: boom" },
    { at: 50, trigger: "schedule", ms: 6, lights: [], detail: join(dir, "pruned.json") },
  ];
  const lastRuns = join(dir, "d1.last-runs.json");
  writeFileSync(lastRuns, JSON.stringify(runs));
  const result = run(["slow_ms<=10", "valid_pct>=99.5"], { OUTPUT_FILE: output, LAST_RUNS_FILE: lastRuns, STATE_FILE: join(dir, "state.json"), HELPER_OUTPUT: JSON.stringify({ metrics: { slow_ms: 1, valid_pct: 100 } }) });
  assert.equal(result.status, 0, result.stderr);
  const { read } = JSON.parse(readFileSync(output, "utf8"));
  assert.deepEqual(read.runs, [
    { at: 300, trigger: "owner", ms: 9, verdict: "missed", metrics: { slow_ms: { value: 30, target: 10, op: "<=", met: false }, valid_pct: { value: 100, target: 99.5, op: ">=", met: true } }, detail: runs[0]!.detail, job: { id: "t1", name: job.name } },
    { at: 200, trigger: "schedule", ms: 8, verdict: "met", metrics: { slow_ms: { value: 4, target: 10, op: "<=", met: true }, valid_pct: { value: 100, target: 99.5, op: ">=", met: true } }, detail: runs[1]!.detail },
    { at: 100, trigger: "schedule", ms: 7, verdict: "error", metrics: {}, error: "exit 1: boom" },
    { at: 50, trigger: "schedule", ms: 6, verdict: "error", metrics: {}, detail: runs[3]!.detail },
  ]);
  assert.deepEqual(read.runs[0], metricsRun(runs[0]!, { metrics: { slow_ms: 30, valid_pct: 100 } }, [parseThreshold("slow_ms<=10")!, parseThreshold("valid_pct>=99.5")!]));
  assert.equal(read.runsFile, join(dir, "d1.last-runs.metrics.json"));
  assert.equal(read.state, join(dir, "state.json"));
  assert.equal(existsSync(read.runsFile), false);
  assert.deepEqual(JSON.parse(readFileSync(lastRuns, "utf8")), runs);
  assert.deepEqual(metricLights({ metrics: { slow_ms: 1 } }, [parseThreshold("slow_ms<=10")!]), [{ label: "slow ms", value: 1, target: "at most 10", color: "green" }]);
  rmSync(dir, { recursive: true });
});
