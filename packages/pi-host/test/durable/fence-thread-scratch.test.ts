/**
 * A test agent's work thread reads the files its job writes in the job's own ~/scratch/<thread>-<conversation> folder, from a fence built
 * before the job made that folder, as a kernel started before the job's spawn is, and from its `read` tool, which runs in pi-host's own
 * process (`overlaid`). On 12-03 at 06:40Z the work thread of birch-iris-759 found its job's screenshot missing at the path the job's report
 * named, because each scope's fence bound only its own thread folder at the real path. It then rebuilt the PNG from the job's wiki page,
 * whose view is cut at 64 KiB, and the provider refused the cut image.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";
import { overlaid } from "../../src/durable/fence.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-thread-scratch-"));
const home = join(dir, "home");
mkdirSync(join(home, "scratch"), { recursive: true });
const agent = { agent: "ag_shot-walk", dir: join(home, ".pi", "agent", "agents", "shot-walk") };
const thread = "8ea7c77a-29d9-480c-9c2e-44657e7d6f4d";
const shot = join(home, "scratch", `${thread}-21`, "usage-calls-refunded.png");
const png = "89504e470d0a1a0a-whole-file-IEND";

after(() => rmSync(dir, { recursive: true, force: true }));

const sh = (argv: string[], script: string) => spawnSync(argv[0]!, [...argv.slice(1), "sh", "-c", script], { encoding: "utf8" });

test("a test agent's work thread reads the file its job wrote in the job's own ~/scratch folder", { skip: process.platform !== "linux" }, () => {
  // The work thread's fence first, as its kernel starts before the job is spawned, then the job's.
  const work = fenceOf(agent, { thread, conversation: 1 }, home, "linux", [], []);
  const workArgv = fenceArgv(work);
  const job = fenceOf(agent, { thread, conversation: 21 }, home, "linux", [], []);
  const wrote = sh(fenceArgv(job), `mkdir -p "$(dirname '${shot}')" && printf '%s' '${png}' > '${shot}' && echo wrote`);
  assert.match(wrote.stdout, /^wrote$/m, wrote.stdout + wrote.stderr);

  const kernel = sh(workArgv, `cat '${shot}'`);
  assert.equal(kernel.stdout, png, `the work thread's fence shows the job's file: ${kernel.stderr}`);
  const fresh = sh(fenceArgv(fenceOf(agent, { thread, conversation: 1 }, home, "linux", [], [])), `cat '${shot}'`);
  assert.equal(fresh.stdout, png, `a fence built after the job's write shows it too: ${fresh.stderr}`);
  const tool = overlaid(work, shot);
  assert.ok(existsSync(tool), `the read tool's path ${tool} holds the file`);
  assert.equal(readFileSync(tool, "utf8"), png);
});
