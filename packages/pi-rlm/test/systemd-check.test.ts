/**
 * `hasSystemdRun` in src/core/kernel.ts spawns `systemctl --user is-system-running` on pi-host's event loop. On 12-02 that spawn at every
 * kernel start was the top frame of 8 loop stalls, 6.8 s in all, so a yes is kept for the process and only a no is asked again.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hasSystemdRun } from "../src/core/kernel.ts";

test("the user manager check spawns systemctl once while it answers yes, and again after a no", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-rlm-systemd-"));
  const calls = join(dir, "calls");
  const answer = join(dir, "answer");
  const fake = join(dir, "systemctl");
  writeFileSync(fake, `#!/bin/sh\necho x >> ${JSON.stringify(calls)}\nexit $(cat ${JSON.stringify(answer)})\n`);
  chmodSync(fake, 0o755);
  const saved = { PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
  process.env.XDG_RUNTIME_DIR = dir;
  const count = (): number => readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  try {
    writeFileSync(answer, "4");
    assert.equal(await hasSystemdRun(), false);
    assert.equal(await hasSystemdRun(), false);
    assert.equal(count(), 2);
    writeFileSync(answer, "0");
    assert.equal(await hasSystemdRun(), true);
    assert.equal(await hasSystemdRun(), true);
    assert.equal(await hasSystemdRun(), true);
    assert.equal(count(), 3);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.XDG_RUNTIME_DIR === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = saved.XDG_RUNTIME_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
