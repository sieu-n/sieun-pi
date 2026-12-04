import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { sendLogs, startSendLogCheck } from "../scripts/send-log-check.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "send-log-check-"));
after(() => rmSync(root, { recursive: true, force: true }));

/** An environment whose every send log sits under `dir`, so no case can reach a live one. */
function envIn(dir) {
  const env = { ...process.env, HOME: join(dir, "home"), AGENT_CHAT_DATA_DIR: join(dir, "data"), PRIME_AGENT_CODING_AGENT_DIR: join(dir, "agent") };
  for (const key of ["GLOBAL_RULES_SEND_LOG", "GLOBAL_RULES_LOG", "PI_CODING_AGENT_DIR", "GLOBAL_RULES_TEST_RUN"]) delete env[key];
  return env;
}

const recordScript = `import { recordSend } from ${JSON.stringify(join(repo, "packages/sieun-rules/src/send-log.ts"))};
recordSend({ decision: "refused", layer: "tool_call", chat: null, session: null, target: "mail -s hi bob@example.com", reason: "a fixture send", ownerOk: null });`;

const record = (env) => spawnSync(process.execPath, ["--input-type=module", "-e", recordScript], { env, encoding: "utf8" });

test("the logs watched are the one the environment writes and the live pi-host and Prime chat logs", () => {
  const dir = mkdtempSync(join(root, "logs-"));
  const env = envIn(dir);
  assert.deepEqual(sendLogs(env).sort(), [
    join(dir, "agent", "browser-chat", "sends.jsonl"), join(dir, "agent", "browser-chat-pi", "sends.jsonl"), join(dir, "data", "sends.jsonl"),
    join(dir, "home", ".prime", "agent", "browser-chat", "sends.jsonl"), join(dir, "home", ".prime", "agent", "browser-chat-pi", "sends.jsonl"),
  ].sort());
});

test("a line written under the run's id fails it; a real session's line in the same file does not", () => {
  const dir = mkdtempSync(join(root, "mixed-"));
  const env = envIn(dir);
  const log = join(dir, "data", "sends.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  appendFileSync(log, `${JSON.stringify({ decision: "refused", target: "from before the run" })}\n`);
  const check = startSendLogCheck({ env });
  assert.equal(record(check.env).status, 0);
  const real = JSON.stringify({ decision: "refused", layer: "kernel", chat: "a-real-chat", target: "curl -X POST https://api.resend.com/emails" });
  appendFileSync(log, `${real}\n`);
  const { leaked, other } = check.finish();
  assert.equal(leaked.length, 1);
  assert.equal(leaked[0].file, log);
  assert.equal(leaked[0].lines.length, 1);
  assert.equal(JSON.parse(leaked[0].lines[0]).testRun, check.id);
  assert.deepEqual(other, [{ file: log, lines: [real] }]);
});

test("a run that writes no line, or writes only into its own temp log, passes", () => {
  const dir = mkdtempSync(join(root, "clean-"));
  const env = envIn(dir);
  const check = startSendLogCheck({ env });
  assert.equal(record({ ...check.env, GLOBAL_RULES_SEND_LOG: join(dir, "own", "sends.jsonl") }).status, 0);
  assert.deepEqual(check.finish(), { leaked: [], other: [] });
  assert.match(readFileSync(join(dir, "own", "sends.jsonl"), "utf8"), /"testRun"/);
});

test("the command form exits 1 and names the file when its command leaks, and passes the command's status through when it does not", () => {
  const dir = mkdtempSync(join(root, "cli-"));
  const env = envIn(dir);
  const cli = (...command) => spawnSync(process.execPath, [join(repo, "scripts/send-log-check.mjs"), "--", ...command], { env, encoding: "utf8" });
  const leaking = cli(process.execPath, "--input-type=module", "-e", recordScript);
  assert.equal(leaking.status, 1);
  assert.match(leaking.stderr, new RegExp(`wrote 1 line\\(s\\) into ${join(dir, "data", "sends.jsonl").replaceAll("/", "\\/")}`));
  assert.match(leaking.stderr, /mail -s hi bob@example\.com/);
  assert.equal(cli(process.execPath, "-e", "process.exit(0)").status, 0);
  assert.equal(cli(process.execPath, "-e", "process.exit(3)").status, 3);
});
