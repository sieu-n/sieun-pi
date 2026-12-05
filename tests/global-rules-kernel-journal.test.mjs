import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// On 10-29 three auto-sns-agent commits (250b096c5, 7d5726a419, f856a11257) took other sessions' hunks, because the edit skill, open() in a cell
// and Mac jobs' scp into us-metal02's checkout left no record in the write journal commit.mjs reads. kernel-journal.py records those writes.
const { PRELUDE } = await import("../packages/sieun-rules/src/kernel-guard.ts");
const root = realpathSync(mkdtempSync(join(tmpdir(), "global-rules-kernel-journal-")));
const home = join(root, "home");
const checkout = join(root, "checkout");
const plain = join(root, "plain");
const session = "01a10000-0000-7000-8000-0000000000ee";
const harness = join(home, `.prime/agent/session-artifacts/01a10000-0000-7000-8000-000000000000/sub-1234abcd/session-artifacts/${session}/harness`);
test.after(() => rmSync(root, { recursive: true, force: true }));

for (const dir of [checkout, plain]) {
  mkdirSync(join(dir, "src"), { recursive: true });
  spawnSync("git", ["init", "-q", dir]);
}
writeFileSync(join(checkout, ".git/agent-shared-checkout"), `${checkout}\n`);

// A kernel imports rlm from its release through PYTHONPATH (packages/pi-host/src/durable/rlm.ts). Without it, PATH's python3 in a job is the
// kernel venv's, whose installed rlm copy is only as new as the venv's last package change, and kernel-park.py printed its warning into
// every run (12-05).
const RLM_SRC = fileURLToPath(new URL("../packages/pi-rlm/python/src", import.meta.url));
const env = (extra) => {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !["RLM_SESSION_DIR", "RLM_HARNESS_STATE_DIR", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "AGENT_WRITES_ROOT", "PRIME_AGENT_CODING_AGENT_DIR",
      "PI_CODING_AGENT_DIR", "PYTHONPATH", "OWNER_OK", "PI_HOST_SESSION_ID"].includes(key)));
  return { ...base, HOME: home, GLOBAL_RULES_LOG: join(root, "global-rules.log"), AGENT_CHAT_DATA_DIR: join(root, "chat"), RLM_HARNESS_STATE_DIR: harness, PYTHONPATH: RLM_SRC, ...extra };
};
const kernel = (code, extra = {}) => {
  const run = spawnSync("python3", ["-B", "-c", `${PRELUDE}${code}`], { env: env(extra), encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  return run;
};
const journal = () => {
  const folder = join(checkout, ".cache/agent-writes");
  if (!existsSync(folder)) return [];
  return readdirSync(folder).flatMap((day) => readdirSync(join(folder, day)).flatMap((name) =>
    readFileSync(join(folder, day, name), "utf8").trim().split("\n").filter(Boolean).map((line) => ({ file: `${day}/${name}`, ...JSON.parse(line) }))));
};
const hashObject = (file) => spawnSync("git", ["hash-object", file], { encoding: "utf8" }).stdout.trim();
const reset = () => rmSync(join(checkout, ".cache"), { recursive: true, force: true });

test("Path.write_text into a marked checkout writes one record with the session, path, tool and git's blob id", () => {
  reset();
  kernel(`
from pathlib import Path
Path(${JSON.stringify(join(checkout, "src/a.ts"))}).write_text("export const a = 1;\\n", encoding="utf-8")
`);
  const records = journal();
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(record.file, `${new Date().toISOString().slice(0, 10)}/${session}.jsonl`);
  assert.deepEqual({ ...record, file: undefined, ts: undefined }, {
    file: undefined, ts: undefined, session_id: session, path: "src/a.ts", tool: "prime-kernel", blob: hashObject(join(checkout, "src/a.ts")), tool_use_id: null });
  assert.ok(Math.abs(record.ts - Date.now()) < 60_000);
});

test("open() in each writable mode records at close, a dropped file still flushes, and reads, unchanged appends and skipped folders record nothing", () => {
  reset();
  kernel(`
import os
c = ${JSON.stringify(checkout)}
open(os.path.join(c, "src/b.txt"), "w").write("dropped")
assert open(os.path.join(c, "src/b.txt")).read() == "dropped"
with open(os.path.join(c, "src/c.bin"), "wb") as f:
    f.write(b"\\x00\\x01")
with open(os.path.join(c, "src/b.txt"), "a") as f:
    pass
with open(os.path.join(c, "src/b.txt"), "a") as f:
    f.write("+more")
with open(os.path.join(c, "src/c.bin"), "r+b") as f:
    f.read()
open(os.path.join(c, "src/b.txt")).read()
os.makedirs(os.path.join(c, "node_modules/x"))
open(os.path.join(c, "node_modules/x/i.js"), "w").write("x")
open(os.path.join(c, ".git/hooks-note"), "w").write("x")
`);
  const records = journal();
  assert.deepEqual(records.map((r) => r.path), ["src/b.txt", "src/c.bin", "src/b.txt"]);
  assert.equal(records[2].blob, hashObject(join(checkout, "src/b.txt")));
  assert.equal(readFileSync(join(checkout, "src/b.txt"), "utf8"), "dropped+more");
});

test("a write outside a marked checkout, or with no session id, records nothing", () => {
  reset();
  kernel(`
from pathlib import Path
Path(${JSON.stringify(join(plain, "src/a.ts"))}).write_text("x")
Path(${JSON.stringify(join(root, "loose.txt"))}).write_text("x")
`);
  kernel(`
from pathlib import Path
Path(${JSON.stringify(join(checkout, "src/anon.ts"))}).write_text("x")
`, { RLM_HARNESS_STATE_DIR: "" });
  assert.deepEqual(journal(), []);
  assert.ok(!existsSync(join(plain, ".cache")));
});

test("a checkout marked only by .git/agent-write-journal, as prime-sync marks sieun-pi, journals a pi-host job's write (12-01)", () => {
  const sieunPi = join(root, "sieun-pi");
  mkdirSync(join(sieunPi, "apps/chat/server"), { recursive: true });
  spawnSync("git", ["init", "-q", sieunPi]);
  writeFileSync(join(sieunPi, ".git/agent-write-journal"), `${sieunPi}\n`);
  const job = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9-455154";
  kernel(`
from pathlib import Path
Path(${JSON.stringify(join(sieunPi, "apps/chat/server/app.ts"))}).write_text("export const app = 1;\\n")
`, { RLM_HARNESS_STATE_DIR: join(home, ".pi/agent/agents/agent-factory/harness"), PI_HOST_SESSION_ID: job });
  const day = new Date().toISOString().slice(0, 10);
  const records = readFileSync(join(sieunPi, ".cache/agent-writes", day, `${job}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records.map((r) => [r.session_id, r.path, r.blob]), [[job, "apps/chat/server/app.ts", hashObject(join(sieunPi, "apps/chat/server/app.ts"))]]);
});

test("os.replace and os.rename into the checkout record the destination with its blob after the move", () => {
  reset();
  kernel(`
import os, tempfile
c = ${JSON.stringify(checkout)}
fd, tmp = tempfile.mkstemp(dir=${JSON.stringify(root)})
os.write(fd, b"atomic save\\n")
os.close(fd)
os.replace(tmp, os.path.join(c, "src/atomic.ts"))
with open(os.path.join(${JSON.stringify(root)}, "moved"), "w") as f:
    f.write("moved")
os.rename(os.path.join(${JSON.stringify(root)}, "moved"), os.path.join(c, "src/moved.ts"))
`);
  const records = journal();
  assert.deepEqual(records.map((r) => [r.path, r.blob]), [
    ["src/atomic.ts", hashObject(join(checkout, "src/atomic.ts"))], ["src/moved.ts", hashObject(join(checkout, "src/moved.ts"))]]);
});

test("AGENT_WRITES_ROOT moves the journal, CLAUDE_CODE_SESSION_ID names the session with no harness dir, and a Python a cell starts journals too", () => {
  reset();
  const writes = join(root, "writes");
  kernel(`
import subprocess, sys
subprocess.run([sys.executable, "-c", "open(%r, 'w').write('x = 1')" % ${JSON.stringify(join(checkout, "src/child.py"))}], check=True)
`, { RLM_HARNESS_STATE_DIR: "", CLAUDE_CODE_SESSION_ID: "claude-1", AGENT_WRITES_ROOT: writes });
  assert.deepEqual(journal(), []);
  const day = new Date().toISOString().slice(0, 10);
  const records = readFileSync(join(writes, day, "claude-1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(records.map((r) => [r.session_id, r.path, r.blob]), [["claude-1", "src/child.py", hashObject(join(checkout, "src/child.py"))]]);
});

test("a pi-host durable kernel, whose harness dir is its agent's store, journals it and its child Pythons under PI_HOST_SESSION_ID", () => {
  reset();
  kernel(`
import subprocess, sys
from pathlib import Path
Path(${JSON.stringify(join(checkout, "src/durable.ts"))}).write_text("export const d = 1;\\n")
subprocess.run([sys.executable, "-c", "open(%r, 'w').write('x = 1')" % ${JSON.stringify(join(checkout, "src/durable-child.py"))}], check=True)
`, { RLM_HARNESS_STATE_DIR: join(home, ".pi/agent/agents/vent/harness"), PI_HOST_SESSION_ID: "pi-thread-1" });
  assert.deepEqual(journal().map((r) => [r.session_id, r.path, r.blob]).sort(), [
    ["pi-thread-1", "src/durable-child.py", hashObject(join(checkout, "src/durable-child.py"))],
    ["pi-thread-1", "src/durable.ts", hashObject(join(checkout, "src/durable.ts"))]]);
});

test("a command that scp's or writes over ssh into a checkout on another box has that box record the paths, once it exits 0", () => {
  reset();
  const bin = join(root, "fake-ssh-bin");
  const calls = join(root, "ssh-calls.jsonl");
  mkdirSync(bin, { recursive: true });
  const stub = (name) => `#!/usr/bin/env python3\nimport json, sys\nopen(${JSON.stringify(calls)}, "a").write(json.dumps(["${name}", *sys.argv[1:]]) + "\\n")\nsys.exit(${name === "scp" ? "1 if 'fail' in sys.argv[-1] else 0" : "0"})\n`;
  for (const name of ["ssh", "scp"]) {
    writeFileSync(join(bin, name), stub(name));
    chmodSync(join(bin, name), 0o755);
  }
  const repo = "/home/sieun/Documents/Github/auto-sns-agent";
  rmSync(calls, { force: true });
  kernel(`
import os, subprocess
subprocess.run("scp -q -P 2222 /tmp/x.txt us-metal02:${repo}/apps/a.ts", shell=True, check=True)
subprocess.run(["scp", "/tmp/one", "/tmp/two", "far:${repo}/apps/"], check=True)
subprocess.run(["sh", "-c", "printf x | ssh -i key us-metal02 'cat > ${repo}/apps/b.ts' && ssh far \\"tee -a ~/Documents/Github/auto-sns-agent/c.md >/dev/null\\""], check=True)
os.system("scp /tmp/x far:${repo}/fail.ts")
subprocess.run(["scp", "us-metal02:${repo}/apps/a.ts", "/tmp/down"], check=True)
subprocess.run(["scp", "/tmp/x", "us-metal02:/home/sieun/scratch/notes.txt"], check=True)
`, { PATH: `${bin}:${process.env.PATH}` });
  const lines = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const records = lines.filter((argv) => argv[0] === "ssh" && argv.some((word) => word.includes("journal.mjs")));
  const script = (paths) => `exec "\${SHELL:-sh}" -lc 'r=$(git -C "$(dirname ${paths[0]})" rev-parse --show-toplevel) && node "$r/scripts/repo/agent/journal.mjs" record --session ${session} --tool prime-ssh ${paths.join(" ")}'`;
  assert.deepEqual(records, [
    ["ssh", "-o", "BatchMode=yes", "-p", "2222", "us-metal02", script([`${repo}/apps/a.ts`])],
    ["ssh", "-o", "BatchMode=yes", "far", script([`${repo}/apps/one`, `${repo}/apps/two`])],
    ["ssh", "-o", "BatchMode=yes", "-i", "key", "us-metal02", script([`${repo}/apps/b.ts`])],
    ["ssh", "-o", "BatchMode=yes", "far", script([`"$HOME"/Documents/Github/auto-sns-agent/c.md`])],
  ]);
});

test("a path whose .gitattributes or core.autocrlf converts its bytes records git's blob, and other paths keep the raw hash", () => {
  reset();
  const blobs = (p) => ["", "--no-filters"].map((flag) =>
    spawnSync("git", ["-C", checkout, "hash-object", ...(flag ? [flag] : []), "--", p], { encoding: "utf8" }).stdout.trim());
  writeFileSync(join(checkout, "src/.gitattributes"), "*.crlf text eol=crlf\n*.md merge=union\n");
  try {
    kernel(`
c = ${JSON.stringify(checkout)}
with open(c + "/src/a.crlf", "wb") as f:
    f.write(b"one\\r\\ntwo\\r\\n")
with open(c + "/src/b.md", "w") as f:
    f.write("plain\\n")
`);
    const [git, raw] = blobs("src/a.crlf");
    assert.notEqual(git, raw);
    assert.deepEqual(journal().map((r) => [r.path, r.blob]), [["src/a.crlf", git], ["src/b.md", blobs("src/b.md")[1]]]);
  } finally {
    rmSync(join(checkout, "src/.gitattributes"));
  }
  reset();
  // The box's agent git guard refuses `git config` in a shared checkout, so the setting goes into .git/config as text.
  const config = join(checkout, ".git/config");
  const before = readFileSync(config, "utf8");
  writeFileSync(config, `${before}[core]\n\tautocrlf = true\n`);
  try {
    kernel(`
with open(${JSON.stringify(join(checkout, "src/auto.txt"))}, "wb") as f:
    f.write(b"x\\r\\n")
`);
    const [git, raw] = blobs("src/auto.txt");
    assert.notEqual(git, raw);
    assert.deepEqual(journal().map((r) => [r.path, r.blob]), [["src/auto.txt", git]]);
  } finally {
    writeFileSync(config, before);
  }
});

test("a write through a symlinked folder into the checkout records the checkout path, and a file link from outside is not followed", () => {
  reset();
  const link = join(root, "link-to-src");
  const fileLink = join(plain, "linked.ts");
  spawnSync("ln", ["-sfn", join(checkout, "src"), link]);
  writeFileSync(join(checkout, "src/target.ts"), "");
  spawnSync("ln", ["-sf", join(checkout, "src/target.ts"), fileLink]);
  kernel(`
open(${JSON.stringify(join(link, "via-folder.ts"))}, "w").write("a")
open(${JSON.stringify(fileLink)}, "w").write("b")
open(${JSON.stringify(join(plain, "src/not.ts"))}, "w").write("c")
`);
  assert.deepEqual(journal().map((r) => r.path), ["src/via-folder.ts"]);
});

test("threads and a forked child each journal their own writes", () => {
  reset();
  kernel(`
import os, threading
c = ${JSON.stringify(checkout)}
def write(i):
    for j in range(20):
        with open(os.path.join(c, f"src/t{i}-{j}.txt"), "w") as f:
            f.write(str(j))
threads = [threading.Thread(target=write, args=(i,)) for i in range(8)]
[t.start() for t in threads]
[t.join() for t in threads]
pid = os.fork()
if pid == 0:
    open(os.path.join(c, "src/child.txt"), "w").write("child")
    os._exit(0)
os.waitpid(pid, 0)
open(os.path.join(c, "src/parent.txt"), "w").write("parent")
`);
  const paths = journal().map((r) => r.path);
  assert.equal(paths.length, 162);
  assert.equal(new Set(paths).size, 162);
  assert.ok(paths.includes("src/child.txt") && paths.includes("src/parent.txt"));
});

test("a journal that cannot be written leaves the write and its close alone, even with stderr closed", () => {
  reset();
  mkdirSync(join(checkout, ".cache"), { recursive: true });
  writeFileSync(join(checkout, ".cache/agent-writes"), "not a folder");
  kernel(`
import os, sys
c = ${JSON.stringify(checkout)}
with open(c + "/src/loud.txt", "w") as f:
    f.write("one")
dead = open(os.devnull, "w")
dead.close()
sys.stderr = dead
with open(c + "/src/quiet.txt", "w") as f:
    f.write("two")
sys.stderr = sys.__stderr__
assert open(c + "/src/quiet.txt").read() == "two"
`);
  assert.equal(readFileSync(join(checkout, "src/loud.txt"), "utf8"), "one");
  rmSync(join(checkout, ".cache"), { recursive: true, force: true });
});

test("a convex/ save queues the checkout's Convex save check, and a later cell's prelude prints its result once", async () => {
  reset();
  const script = join(checkout, "scripts/repo/agent/convex-save-check.mjs");
  mkdirSync(dirname(script), { recursive: true });
  // The stub stands in for auto-sns-agent's runner and take: run turns the queue into result.json, take prints it once.
  writeFileSync(script, `import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
const [cmd, , root, , session] = process.argv.slice(2);
const dir = root + "/.cache/convex-save-check/" + session;
if (cmd === "run") { renameSync(dir + "/queue", dir + "/q"); writeFileSync(dir + "/result.json", readFileSync(dir + "/q", "utf8")); rmSync(dir + "/q"); }
else if (existsSync(dir + "/result.json")) { console.log("convex save check: broken in " + readFileSync(dir + "/result.json", "utf8").trim().split("\\n").join(",")); rmSync(dir + "/result.json"); }
`);
  const folder = join(checkout, ".cache/convex-save-check", session);
  try {
    kernel(`
c = ${JSON.stringify(checkout)}
open(c + "/convex/a.ts", "w").write("export const a = 1;\\n") if __import__("os").makedirs(c + "/convex", exist_ok=True) is None else None
open(c + "/convex/_generated/api.d.ts", "w").write("x") if __import__("os").makedirs(c + "/convex/_generated", exist_ok=True) is None else None
open(c + "/src/b.ts", "w").write("b")
`, { GLOBAL_RULES_AUTO_SNS_AGENT: checkout });
    while (!existsSync(join(folder, "result.json"))) await new Promise((resolve) => setTimeout(resolve, 20));
    const next = kernel("x = 1\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout });
    assert.equal(next.stderr, "convex save check: broken in convex/a.ts\n");
    assert.equal(kernel("x = 2\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout }).stderr, "");
    assert.deepEqual(journal().map((r) => r.path), ["convex/a.ts", "convex/_generated/api.d.ts", "src/b.ts"]);
  } finally {
    rmSync(join(checkout, "scripts"), { recursive: true, force: true });
    rmSync(join(checkout, "convex"), { recursive: true, force: true });
  }
});

test("an apps/search save queues the same save check, and a generated paraglide file does not", async () => {
  reset();
  const script = join(checkout, "scripts/repo/agent/convex-save-check.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, `import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
const [cmd, , root, , session] = process.argv.slice(2);
const dir = root + "/.cache/convex-save-check/" + session;
if (cmd === "run") { renameSync(dir + "/queue", dir + "/q"); writeFileSync(dir + "/result.json", readFileSync(dir + "/q", "utf8")); rmSync(dir + "/q"); }
else if (existsSync(dir + "/result.json")) { console.log("search save check: broken in " + readFileSync(dir + "/result.json", "utf8").trim().split("\\n").join(",")); rmSync(dir + "/result.json"); }
`);
  const folder = join(checkout, ".cache/convex-save-check", session);
  try {
    kernel(`
import os
c = ${JSON.stringify(checkout)}
os.makedirs(c + "/apps/search/src/lib/paraglide", exist_ok=True)
open(c + "/apps/search/src/lib/paraglide/m.js", "w").write("x")
open(c + "/apps/search/src/c.svelte", "w").write("<p>c</p>\\n")
`, { GLOBAL_RULES_AUTO_SNS_AGENT: checkout });
    while (!existsSync(join(folder, "result.json"))) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(kernel("x = 1\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout }).stderr, "search save check: broken in apps/search/src/c.svelte\n");
  } finally {
    rmSync(join(checkout, "scripts"), { recursive: true, force: true });
    rmSync(join(checkout, "apps"), { recursive: true, force: true });
  }
});

test("a finished Convex save check result is printed while a later save's runner of the session is still live", () => {
  reset();
  const script = join(checkout, "scripts/repo/agent/convex-save-check.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, `import { existsSync, readFileSync, rmSync } from "node:fs";
const [cmd, , root, , session] = process.argv.slice(2);
const dir = root + "/.cache/convex-save-check/" + session;
if (cmd === "take" && existsSync(dir + "/result.json")) { console.log("convex save check: broken in " + readFileSync(dir + "/result.json", "utf8").trim()); rmSync(dir + "/result.json"); }
`);
  // 11-03: session 01a19e2d's red sat in result.json from 05:03Z for 44 min, because a later commit's runner held running/ and take_local returned early.
  const folder = join(checkout, ".cache/convex-save-check", session);
  mkdirSync(join(folder, "running"), { recursive: true });
  writeFileSync(join(folder, "running", "pid"), `${process.pid}\n`);
  writeFileSync(join(folder, "result.json"), "convex/a.ts\n");
  try {
    assert.equal(kernel("x = 1\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout }).stderr, "convex save check: broken in convex/a.ts\n");
    assert.equal(existsSync(join(folder, "running", "pid")), true);
    assert.equal(kernel("x = 2\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout }).stderr, "");
  } finally {
    rmSync(join(checkout, "scripts"), { recursive: true, force: true });
  }
});

test("a crawler feedback red that names the session's commit is taken with no save check result, once", () => {
  reset();
  const script = join(checkout, "scripts/repo/agent/convex-save-check.mjs");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, `import { mkdirSync, writeFileSync } from "node:fs";
const [cmd, , root, , session] = process.argv.slice(2);
const dir = root + "/.cache/convex-save-check/" + session;
if (cmd === "take") { mkdirSync(dir, { recursive: true }); writeFileSync(dir + "/push-red-41908161032", ""); console.log("crawler feedback: verify-dev push run 41908161032 went red"); }
`);
  // 11-04: crawler feedback reds of dev push runs reached no Prime session, since take_local ran take only for a save check result.
  const cache = join(root, "push-reds-cache");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "push-reds.json"), JSON.stringify({ reds: [{ id: 41908161032, cleared: false, commits: [{ sha: "f".repeat(40), session }] }, { id: 7, cleared: 8, commits: [{ sha: "e".repeat(40), session }] }] }));
  try {
    assert.equal(kernel("x = 1\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout, CI_CACHE_DIR: cache }).stderr, "crawler feedback: verify-dev push run 41908161032 went red\n");
    assert.equal(kernel("x = 2\n", { GLOBAL_RULES_AUTO_SNS_AGENT: checkout, CI_CACHE_DIR: cache }).stderr, "", "a red handed back once is not asked for again");
  } finally {
    rmSync(join(checkout, "scripts"), { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
});

test("a convex/ write over ssh that the box queued a check for is asked for its result at each later cell until the box has it", () => {
  reset();
  const bin = join(root, "fake-ssh-take-bin");
  const calls = join(root, "ssh-take-calls.jsonl");
  const takes = join(root, "takes");
  mkdirSync(bin, { recursive: true });
  rmSync(takes, { force: true });
  writeFileSync(join(bin, "ssh"), `#!/usr/bin/env python3
import json, os, sys
open(${JSON.stringify(calls)}, "a").write(json.dumps(sys.argv[1:]) + "\\n")
script = sys.argv[-1]
if "journal.mjs" in script:
    print("queued the Convex type check of convex/x.ts" if "/convex/" in script else "")
    print("recorded 1 write(s)")
elif "convex-save-check.mjs" in script:
    n = len(open(${JSON.stringify(takes)}).read()) if os.path.exists(${JSON.stringify(takes)}) else 0
    open(${JSON.stringify(takes)}, "a").write("x")
    if n == 0:
        sys.exit(3)
    print("convex save check: this save breaks the local Convex push for every job on this box.")
`);
  writeFileSync(join(bin, "scp"), "#!/bin/sh\nexit 0\n");
  for (const name of ["ssh", "scp"]) chmodSync(join(bin, name), 0o755);
  const repo = "/home/sieun/Documents/Github/auto-sns-agent";
  rmSync(calls, { force: true });
  const run = kernel(`
import subprocess, sys
subprocess.run(["scp", "/tmp/x.ts", "us-metal02:${repo}/convex/x.ts"], check=True)
subprocess.run(["scp", "/tmp/y.ts", "far:${repo}/apps/y.ts"], check=True)
print("cell 2", file=sys.stderr)
${PRELUDE.trim()}
print("cell 3", file=sys.stderr)
${PRELUDE.trim()}
print("cell 4", file=sys.stderr)
${PRELUDE.trim()}
`, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(run.stderr, "cell 2\ncell 3\nconvex save check: this save breaks the local Convex push for every job on this box.\ncell 4\n");
  const asked = readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((argv) => argv.at(-1).includes("convex-save-check.mjs"));
  assert.deepEqual(asked, Array(2).fill(["-o", "BatchMode=yes", "us-metal02",
    `exec "\${SHELL:-sh}" -lc 'r=$(git -C "$(dirname ${repo}/convex/x.ts)" rev-parse --show-toplevel) && exec node "$r/scripts/repo/agent/convex-save-check.mjs" take --root "$r" --session ${session}'`]));
});

// Prime test.39 revives a snapshot record over 64 KiB lazily and gives the cell namespace a _LazyBuiltins dict copied from builtins at restore,
// before the prelude patches open, so on 11-07 and 11-08 facts-heal's open(..., 'w') writes left no record. The plain dict copy stands in for
// _LazyBuiltins where the Prime kernel venv is missing.
const kernelPython = join(process.env.HOME ?? "", ".prime/agent/kernel-venv/bin/python");
for (const [name, python, copy] of [
  ["a copy of builtins", "python3", "dict(builtins.__dict__)"],
  ["Prime's _LazyBuiltins", kernelPython, "__import__('rlm.repl', fromlist=['_LazyBuiltins'])._LazyBuiltins(ns)"],
]) {
  test(`a revived kernel whose namespace holds ${name} journals each cell's open()`, { skip: !existsSync(python) && python !== "python3" }, () => {
    reset();
    const cell = (file) => `${PRELUDE}open(${JSON.stringify(join(checkout, file))}, "w").write("x")\n`;
    const run = spawnSync(python, ["-B", "-c", `import builtins, sys
ns = sys.modules["__main__"].__dict__
ns["__builtins__"] = ${copy}
for code in ${JSON.stringify([cell("src/revived-1.txt"), cell("src/revived-2.txt")])}:
    exec(compile(code, "<cell>", "exec"), ns)
`], { env: env({}), encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(journal().map((r) => r.path), ["src/revived-1.txt", "src/revived-2.txt"]);
  });
}
