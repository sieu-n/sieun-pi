import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// The cpu-burner rule (packages/sieun-rules/src/cpu-burner.ts) on the tool_call guard, in a folder that belongs to no repo. Until 12-05
// the rule lived only in auto-sns-agent's repo guard. These commands are only fed to the handlers, and nothing here runs them.
const root = realpathSync(mkdtempSync(join(tmpdir(), "global-rules-cpu-burner-")));
const saved = { log: process.env.GLOBAL_RULES_LOG, home: process.env.HOME };
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
process.env.HOME = root;
const guard = await import("../packages/sieun-rules/src/guard.ts");
const sendCheck = await import("../packages/sieun-rules/src/send-check.ts");
test.after(() => {
  for (const [key, name] of [["log", "GLOBAL_RULES_LOG"], ["home", "HOME"]]) {
    if (saved[key] === undefined) delete process.env[name];
    else process.env[name] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

const event = (toolName, text) => ({ type: "tool_call", toolCallId: "t", toolName, input: toolName === "bash" ? { command: text } : { code: text } });
const verdict = (toolName, text) => guard.onToolCall(event(toolName, text), { cwd: root });
const rules = (text) => guard.judgeShellText(text, root).filter((v) => v.rule === "cpu-burner").map((v) => v.command);
const script = (name, body) => {
  const file = join(root, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
};

// The 12-05 script, ~/scratch/<thread>/repro-pat.sh, as the sw factory thread wrote it.
const REPRO = `#!/bin/bash
tag=$1; n=$2; b=$3; c0=$4
pids=()
for i in $(seq 1 $n); do core=$((c0 + i - 1)); for j in $(seq 1 $b); do taskset -c $core timeout 1800 sh -c 'while :; do :; done' & pids+=($!); done; done
wait
`;

test("the 12-05 loops are refused when the command or the cell writes them", () => {
  for (const command of ["timeout 1800 sh -c 'while :; do :; done' &", "for j in $(seq 30); do taskset -c 76 timeout 1800 sh -c 'while :; do :; done' & done", "nohup bash -c 'while true; do true; done' &", "taskset -c 3 yes > /dev/null"]) {
    assert.equal(rules(command).length, 1, command);
    assert.equal(verdict("bash", command)?.block, true, command);
  }
  const cell = `script4 = f'''${REPRO}'''\nopen(S + '/repro-pat.sh', 'w').write(script4)\nh2 = bash(f'{S}/repro-pat.sh pinpat 4 30 76')`;
  assert.match(verdict("ipython", cell)?.reason ?? "", /global-rules cpu-burner refused/);
});

test("a busy loop inside a script file the command runs is refused", () => {
  const repro = script("repro-pat.sh", REPRO);
  for (const command of [
    `${repro} pinpat2 4 30 76 test/server/accounts.test.ts "pin and unpin"`,
    `timeout 1800 ${repro} pinpat2 4 30 76`,
    `nohup bash ${repro} pinpat2 4 30 76 > /dev/null 2>&1 &`,
    `cd ${root} && sh ./repro-pat.sh pinpat2`,
    `taskset -c 4 timeout -s KILL 60 ${repro} x`,
  ]) {
    assert.equal(verdict("bash", command)?.block, true, command);
    assert.match(rules(command).join(), /repro-pat\.sh .*: while :; do :; done/, command);
  }
  const outer = script("outer.sh", `#!/bin/sh\n${repro} x\n`);
  assert.equal(rules(outer).length, 1);
  script("burn.py", "import os\nwhile True: pass\n");
  assert.equal(rules(`timeout 600 python3 ${join(root, "burn.py")}`).length, 1);
  assert.match(verdict("ipython", `r = await bash("sh ${repro} x")`)?.reason ?? "", /global-rules cpu-burner refused/);
});

test("the kernel half refuses a script with a busy loop in any cwd", async () => {
  const repro = script("repro-pat.sh", REPRO);
  const result = await sendCheck.judgeKernelCheck({ kind: "shell", text: `${repro} pinpat2 4 30 76`, cwd: "/" });
  assert.equal(result.block, true);
  assert.match(result.reason, /global-rules cpu-burner refused/);
});

test("loops that wait, searches for the loop text, plain scripts and binaries pass", () => {
  const plain = script("plain.sh", '#!/bin/sh\nwhile [ -d "$1" ]; do sleep 60; done\necho ok\n');
  script("poll.py", "import time\nwhile True:\n    time.sleep(1)\n");
  writeFileSync(join(root, "binary"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0]));
  chmodSync(join(root, "binary"), 0o755);
  for (const command of [
    `sh -c 'while [ -d "$1" ]; do sleep 60; done' sh /tmp/x`,
    "while :; do uv run python -u contact_live.py; rc=$?; [ \"$rc\" = 175 ] || exit $rc; done",
    "ps -eo args | grep -c '^sh -c while :; do :; done'",
    "pgrep -f 'while :; do :; done' | wc -l",
    `${plain} /tmp/x`,
    `python3 ${join(root, "poll.py")}`,
    `${join(root, "binary")} --version`,
    "yes | head -3",
  ]) assert.deepEqual(rules(command), [], command);
});
