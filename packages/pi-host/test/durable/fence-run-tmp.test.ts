/**
 * pi-host's run folder (fence.ts `fenceDir`, XDG_RUNTIME_DIR/pi-host-fence) can sit under /tmp, as it does in a chat release's checks
 * (scripts/release-apps-chat.mjs `checkEnv` puts XDG_RUNTIME_DIR at /tmp/x<pid>/r). A test agent's /tmp is its own folder, with each /tmp
 * entry that holds its home shown again read-only, so on 12-03 bwrap could not make the whoami file there and every such fence failed with
 * "Read-only file system" (area-review-fence.test.ts in release-d096a49). The fence now mounts an empty run folder, as /run's tmpfs does.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fenceBin, fenceCommand, fenceOf, secretsReady, whoami } from "../../src/durable/fence.ts";

fenceBin(resolve(import.meta.dirname, "../../src/durable/fence-bin"));

const linux = process.platform === "linux" && existsSync("/usr/bin/bwrap");
const root = mkdtempSync("/tmp/frt-");
const saved = process.env.XDG_RUNTIME_DIR;
after(() => {
  if (saved === undefined) delete process.env.XDG_RUNTIME_DIR;
  else process.env.XDG_RUNTIME_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

test("a fence starts when pi-host's run folder and the agent's home share a /tmp entry", { skip: !linux && "bwrap runs on Linux only" }, async () => {
  await secretsReady();
  process.env.XDG_RUNTIME_DIR = join(root, "r");
  mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(root, "home-"));
  const fence = fenceOf({ agent: "ag_runtmp", dir: mkdtempSync(join(root, "agent-")) }, { cwd: home, sessionDir: mkdtempSync(join(root, "duties-")) });
  assert.ok(fence.tmp?.shown.includes(root), "the agent's home under /tmp shows its /tmp entry read-only");
  const argv = fenceCommand(fence);
  const run = spawnSync(argv[0]!, [...argv.slice(1), "/bin/cat", whoami()], { cwd: home, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "ag_runtmp");
});
