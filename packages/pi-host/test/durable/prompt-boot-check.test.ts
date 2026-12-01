/**
 * The prompt step of an install's boot check (`src/durable/prompt-boot-check.ts`, run by scripts/install-pi-host-box.mjs) builds a prompt
 * for every thread kind, so a change to the check's own calls fails here before it fails an install. On 12-01 origin/main threw a
 * ReferenceError in primePrompt for 100 s, and the boot check of that day, which asked only `durable_threads`, would have passed it; with
 * the prime-prompt.ts of that commit (387a8ec0a) this check exits 1 with "a chat thread's request sent the model no system prompt".
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "pi-host-prompt-boot-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const agentDir = join(dir, "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
const home = join(dir, "home");
mkdirSync(home);
const run = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "pi-host/src/durable/prompt-boot-check.ts", ...args],
  { cwd: join(import.meta.dirname, "../../.."), encoding: "utf8", env: { ...process.env, HOME: home, PI_OFFLINE: "1", PI_TELEMETRY: "0" } });

test("the prompt boot check builds a prompt for a chat, a work, a comm and a job thread and for a child job, as the install runs it", () => {
  const result = run(["--agent-dir", agentDir]);
  assert.equal(result.status, 0, result.stderr);
  const sizes = JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Record<string, number>;
  assert.deepEqual(Object.keys(sizes), ["chat", "work", "comm", "job", "child job"]);
  for (const [kind, size] of Object.entries(sizes)) assert.ok(size > 1000, `${kind}: ${size} characters`);
});

test("with no agent dir it exits 2 and builds nothing", () => {
  const result = run([]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage: prompt-boot-check\.ts --agent-dir <dir>/);
});
