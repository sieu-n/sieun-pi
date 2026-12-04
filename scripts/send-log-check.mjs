#!/usr/bin/env node
/**
 * Fails a test run that wrote a line into a live send log (packages/sieun-rules/src/send-log.ts). On 12-04 five test files run inside a
 * pi-host job, extensions.test.ts and global-rules-native, -send-python, -send-shell and -send-test-inbox, wrote their fake refused sends
 * into ~/.prime/agent/browser-chat-pi/sends.jsonl, which board.sends() reads as the agents' real sends, and nobody saw it for weeks.
 *
 *   node scripts/send-log-check.mjs -- <command> [args]
 *
 * It notes the size of each send log the run could reach, runs the command with GLOBAL_RULES_TEST_RUN=<fresh id>, which recordSend and the
 * aside-browser skill copy into each line's testRun, and then reads only the bytes appended. A line with this id fails the run and is
 * printed with its file. A line without it came from a real session that sent during the run, or from a test that dropped the variable from
 * its child's environment; it is printed and fails nothing. scripts/check.mjs runs the same check around its own steps.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir } from "../packages/sieun-rules/src/paths.ts";
import { sendLogPath } from "../packages/sieun-rules/src/send-log.ts";

/** The send log `env` writes to, and the live ones of pi-host (browser-chat-pi) and the Prime chat (browser-chat) under the agent dir. */
export function sendLogs(env = process.env) {
  const dirs = new Set([agentDir(env), join(env.HOME || homedir(), ".prime", "agent")]);
  return [...new Set([sendLogPath(env), ...[...dirs].flatMap((dir) => [join(dir, "browser-chat-pi", "sends.jsonl"), join(dir, "browser-chat", "sends.jsonl")])])];
}

const sizeOf = (path) => { try { return statSync(path).size; } catch { return 0; } };

function appended(path, from) {
  const size = sizeOf(path);
  const start = size >= from ? from : 0;
  if (size === start) return [];
  const buffer = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try { readSync(fd, buffer, 0, buffer.length, start); } finally { closeSync(fd); }
  return buffer.toString("utf8").split("\n").filter((line) => line.trim());
}

/**
 * Notes the size of each of `logs` and returns the run's id, the environment to run the tests in and `finish`, which returns
 * { leaked: [{ file, lines }], other: [{ file, lines }] }: the lines appended since that carry the id, and those that do not.
 */
export function startSendLogCheck({ env = process.env, logs = sendLogs(env), id = randomUUID() } = {}) {
  const sizes = new Map(logs.map((path) => [path, sizeOf(path)]));
  const finish = () => {
    const leaked = [];
    const other = [];
    for (const [file, from] of sizes) {
      const lines = appended(file, from);
      const ours = lines.filter((line) => { try { return JSON.parse(line).testRun === id; } catch { return false; } });
      if (ours.length) leaked.push({ file, lines: ours });
      if (ours.length < lines.length) other.push({ file, lines: lines.filter((line) => !ours.includes(line)) });
    }
    return { leaked, other };
  };
  return { id, env: { ...env, GLOBAL_RULES_TEST_RUN: id }, finish };
}

/** The lines to print for a finished check: each leaked file with its lines, then each other appended line. Empty when nothing was appended. */
export function sendLogReport({ leaked, other }) {
  const out = [];
  for (const { file, lines } of leaked) out.push(`send log check: this test run wrote ${lines.length} line(s) into ${file}. Point the test's GLOBAL_RULES_SEND_LOG or AGENT_CHAT_DATA_DIR at its own temp folder, and remove these lines from the file:`, ...lines.map((line) => `  ${line}`));
  for (const { file, lines } of other) out.push(`send log check: ${lines.length} line(s) appended to ${file} during the run without this run's GLOBAL_RULES_TEST_RUN; a real session sent, or a test dropped the variable. Not counted:`, ...lines.map((line) => `  ${line}`));
  return out;
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && (resolve(process.argv[1]) === self || realpathSync(process.argv[1]) === self)) {
  const args = process.argv.slice(2);
  const command = args[0] === "--" ? args.slice(1) : args;
  if (!command.length) { console.error("usage: node scripts/send-log-check.mjs -- <command> [args]"); process.exit(2); }
  const check = startSendLogCheck();
  const run = spawnSync(command[0], command.slice(1), { env: check.env, stdio: "inherit" });
  if (run.error) console.error(`${command[0]} failed to start: ${run.error.message}`);
  const result = check.finish();
  for (const line of sendLogReport(result)) console.error(line);
  process.exit(result.leaked.length ? 1 : (run.status ?? 1));
}
