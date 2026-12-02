// Guards d7's 19.1 s loop stall at 07:51Z on 12-02: hookd did not answer while the box used 66 GB of swap, and the chat forked the pi-pool CLI
// from its own process, whose spawn held the main thread 19.0 s. The CLI now forks from the spawn host (src/spawn-host.ts).
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { poolPart } from "../src/chat-pool.ts";
import { stopSpawnHost } from "../src/spawn-host.ts";

test("a pi-pool command that hookd does not answer forks from the spawn host, not from the chat's process", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "pool-cli-spawn-"));
  const bin = join(dir, "pi-pool");
  await writeFile(bin, "#!/bin/sh\necho \"$PPID $*\"\n");
  await chmod(bin, 0o755);
  const saved = { bin: process.env.PI_POOL_BIN, dir: process.env.PI_POOL_DIR };
  process.env.PI_POOL_BIN = bin;
  process.env.PI_POOL_DIR = dir;
  t.after(async () => {
    for (const [name, value] of [["PI_POOL_BIN", saved.bin], ["PI_POOL_DIR", saved.dir]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    stopSpawnHost();
    await rm(dir, { recursive: true, force: true });
  });
  const part = await poolPart(["queue", "--json"]);
  assert.equal(part.code, 0);
  const [parent, ...args] = part.out.trim().split(" ");
  assert.deepEqual(args, ["queue", "--json"]);
  assert.notEqual(parent, String(process.pid), "the CLI's parent is the spawn host");
});
