/**
 * A test agent's fence leaves out a secret file of its kept list that is gone since the walk (fence.ts `fenceOf`), since bwrap cannot make
 * its mount point under the read-only home and the kernel then fails to start.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-gone-secret.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as fence from "../../src/durable/fence.ts";

test("a fence leaves out a secret file of the kept list that is gone, so bwrap can start", async () => {
  // At 15:04Z 12-02 two kernel starts failed with "bwrap: Can't mkdir parents for .../convex/.env-var-QJuK5f/.env.staging: Read-only file
  // system": env-var.mjs's mkdtemp folder held a .env file when the walk ran and was gone when the kept list was served.
  const home2 = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-fence-gone-")));
  try {
    const app = join(home2, "src", "app");
    const temp = join(app, "convex", ".env-var-QJuK5f");
    mkdirSync(temp, { recursive: true });
    writeFileSync(join(app, ".env"), "SECRET=1\n");
    writeFileSync(join(temp, ".env.staging"), "SECRET=2\n");
    await fence.secretsReady(home2);
    const agent = { agent: "ag_fence-gone", dir: join(home2, "agent") };
    assert.ok(fence.fenceOf(agent, { cwd: app }, home2, "linux").hidden.includes(join(temp, ".env.staging")));
    rmSync(temp, { recursive: true, force: true });
    const hidden = fence.fenceOf(agent, { cwd: app }, home2, "linux").hidden;
    assert.ok(!hidden.includes(join(temp, ".env.staging")), "a gone file is no mount point bwrap can make");
    assert.ok(hidden.includes(join(app, ".env")));
  } finally {
    rmSync(home2, { recursive: true, force: true });
  }
});
