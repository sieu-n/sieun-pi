#!/usr/bin/env node
/**
 * Runs a duty helper that writes `{ metrics: { key: number }, n?, ... }` and adds the `lights` the duty runner reads, one per threshold:
 *
 *   node lights.mjs 'slowest_api_p90_ms<=1000' 'search_p90_ms>=99.5' -- node scripts/duties/some-check.mjs
 *
 * The first threshold is the duty's headline, and with no threshold the list is empty. A light is green when the key's number is on target, red when it is off, and amber with the
 * value "not measured" when the output has no number for the key or its `n` for the key, or its one `n`, is 0 (light.ts).
 *
 * The command gets this process's env with two files swapped. OUTPUT_FILE is a file beside the real one; when the command exits 0, the real
 * OUTPUT_FILE gets what the command wrote plus `lights`, and without OUTPUT_FILE that prints to stdout. LAST_RUNS_FILE is a copy in the
 * same folder with each run as such a helper reads it (`metricsRun`): `{ at, trigger, ms, verdict, metrics: { key: { value, target, op,
 * met } }, detail, job, error }`, the values read from each run's detail file against these thresholds. Some helpers keep their own files
 * beside LAST_RUNS_FILE, so the copy stays in its folder.
 *
 * The command's exit code is this process's exit code. Exit 2 is a bad command line here, and exit 1 with a line on stderr a command that
 * exited 0 and wrote no JSON object.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { metricLights, metricsRun, parseThreshold } from "./light.ts";

const usage = "usage: node lights.mjs '<key><=|>=><number>' ... -- <command...>";
const fail = (code, line) => { process.stderr.write(`lights.mjs: ${line}\n`); process.exit(code); };

const split = process.argv.indexOf("--", 2);
const command = split < 0 ? [] : process.argv.slice(split + 1);
const thresholds = (split < 0 ? [] : process.argv.slice(2, split)).map(arg => parseThreshold(arg) ?? fail(2, `${JSON.stringify(arg)} is no threshold\n${usage}`));
if (!command.length) fail(2, usage);

const readJson = file => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; } };
const beside = file => file.replace(/(\.json)?$/, ".metrics.json");

const real = process.env.OUTPUT_FILE;
const scratch = real ? undefined : mkdtempSync(join(tmpdir(), "lights-"));
const output = real ? beside(real) : join(scratch, "output.json");
const env = { ...process.env, OUTPUT_FILE: output };
const made = [output];
const runs = process.env.LAST_RUNS_FILE ? readJson(process.env.LAST_RUNS_FILE) : undefined;
if (Array.isArray(runs)) {
  env.LAST_RUNS_FILE = beside(process.env.LAST_RUNS_FILE);
  writeFileSync(env.LAST_RUNS_FILE, JSON.stringify(runs.map(run => metricsRun(run, run.detail ? readJson(run.detail) : undefined, thresholds))), { mode: 0o600 });
  made.push(env.LAST_RUNS_FILE);
}
rmSync(output, { force: true });

const child = spawn(command[0], command.slice(1), { env, stdio: "inherit" });
const ended = await new Promise(resolve => {
  child.on("error", error => resolve({ code: 127, line: `${command[0]}: ${error.message}` }));
  child.on("exit", (code, signal) => resolve(code === null ? { code: 1, line: `${command[0]} ended on ${signal}` } : { code }));
});
const written = ended.code === 0 ? readJson(output) : undefined;
for (const file of made) rmSync(file, { force: true });
if (scratch) rmSync(scratch, { recursive: true, force: true });
if (ended.code !== 0) {
  if (ended.line) process.stderr.write(`lights.mjs: ${ended.line}\n`);
  process.exit(ended.code);
}
if (typeof written !== "object" || written === null || Array.isArray(written)) fail(1, `${command.join(" ")} exited 0 and wrote no JSON object to OUTPUT_FILE`);

const json = JSON.stringify({ ...written, lights: metricLights(written, thresholds) }, null, 1);
if (real) writeFileSync(real, json);
else process.stdout.write(`${json}\n`);
