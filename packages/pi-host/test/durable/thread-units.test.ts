/**
 * The units an archive stops for a thread (`thread-units.ts`): its kernels' scopes and the transient services that carry its owner tag, and
 * no unit of another thread or with a unit file. The list comes from systemd's transient unit files, and the systemd user manager is asked
 * only about the thread's own units: on 11-29 one `systemctl --user show '*'` per archived thread, 37 and 39 at once, kept the manager
 * from starting any unit on us-metal02 for 40 s and 118 s.
 */
import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readUnitFiles, stopThreadUnits, unitsOf, type UnitFile } from "../../src/durable/thread-units.ts";

const THREAD = "3d7e5ee7-0000-4000-8000-000000000001";
const OTHER = "3d7e5ee7-0000-4000-8000-000000000002";
const relay = (thread: string, conversation: number) =>
  `[systemd-run] /venv/bin/python /release/packages/pi-rlm/relay/kernel_relay.py --socket /run/user/1001/pi-rlm/kernel-${thread}-${conversation}.sock -- /venv/bin/python -m rlm.repl`;
// The files as systemd 259 writes them under /run/user/<uid>/systemd/transient for `systemd-run --user --scope` and `systemd-run --user`.
const HEAD = "# This is a transient unit file, created programmatically via the systemd API. Do not edit.\n[Unit]\n";
const scope = (description: string) => `${HEAD}Description=${description}\nCollectMode=inactive-or-failed\n`;
const service = (command: string, environment: string) =>
  `${HEAD}Description=[systemd-run] ${command}\nCollectMode=inactive-or-failed\n\n[Service]\nWorkingDirectory=/home/sieun\nEnvironment=${environment}\nExecStart=\nExecStart=${command}\n`;

const FILES: UnitFile[] = [
  { id: "app-com.google.Chrome-1921886.scope", text: scope("Chrome") },
  { id: "names-the-tag.service", text: service(`/usr/bin/echo LC_PRIME_SESSION=${THREAD}@us-metal02`, `"PATH=/usr/bin"`) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", text: scope(relay(THREAD, 1)) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", text: scope(relay(THREAD, 2179)) },
  { id: "pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", text: scope(relay(OTHER, 1)) },
  { id: "symcov-other.service", text: service("/usr/bin/sh -c mix test", `"PATH=/usr/bin" "LC_PRIME_SESSION=${OTHER}@us-metal02"`) },
  { id: "symcov-pertest.service", text: service("/usr/bin/sh -c mix test", `"LC_PRIME_SESSION=${THREAD}@us-metal02" "PATH=/usr/bin"`) },
  { id: "untagged.service", text: service("/usr/bin/sleep 600", `"PATH=/usr/bin"`) },
];
const OWN = ["pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", "pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", "symcov-pertest.service"];

function transientDir(): { root: string; dir: string } {
  const root = mkdtempSync(join(tmpdir(), "thread-units-"));
  const dir = join(root, "transient");
  mkdirSync(join(dir, "symcov-pertest.service.d"), { recursive: true });
  for (const file of FILES) writeFileSync(join(dir, file.id), file.text);
  return { root, dir };
}

test("a thread's units are its kernel scopes and the transient services that carry its tag on this box", () => {
  assert.deepEqual(unitsOf(FILES, THREAD), OWN);
  assert.deepEqual(unitsOf(FILES, OTHER), ["pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", "symcov-other.service"]);
  assert.deepEqual(unitsOf(FILES, "00000000-0000-4000-8000-000000000003"), []);
  assert.deepEqual(unitsOf([], THREAD), []);
});

test("the unit files read for a thread are every transient service and the kernel scopes that carry the start of its id", async () => {
  const { root, dir } = transientDir();
  try {
    const files = await readUnitFiles(dir, THREAD);
    assert.deepEqual(files, FILES.filter(file => file.id !== "app-com.google.Chrome-1921886.scope"));
    assert.deepEqual((await readUnitFiles(dir, "00000000-0000-4000-8000-000000000003")).map(file => file.id), FILES.filter(file => file.id.endsWith(".service")).map(file => file.id));
    assert.deepEqual(await readUnitFiles(join(root, "no-such-folder"), THREAD), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an archive asks the systemd user manager only about the thread's own units, and nothing for a thread that has none", { skip: process.platform !== "linux" }, async () => {
  const { root, dir } = transientDir();
  const calls = join(root, "calls");
  // A systemctl that writes down each call. It answers is-active as the manager does, one state per unit in the order asked.
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "systemctl"), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\n[ "$2" = is-active ] && printf 'active\\ninactive\\nactivating\\n'\nexit 0\n`);
  chmodSync(join(root, "bin", "systemctl"), 0o755);
  const before = { path: process.env.PATH, runtime: process.env.XDG_RUNTIME_DIR };
  process.env.PATH = `${join(root, "bin")}:${before.path ?? ""}`;
  process.env.XDG_RUNTIME_DIR = root;
  try {
    assert.deepEqual(await stopThreadUnits("00000000-0000-4000-8000-000000000003", dir), []);
    assert.equal(existsSync(calls), false, "a thread with no unit costs the manager no call");
    assert.deepEqual(await stopThreadUnits(THREAD, dir), [OWN[0], OWN[2]], "the scope whose kernel already ended is not active and is left out");
    assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`--user is-active -- ${OWN.join(" ")}`, `--user stop -- ${OWN[0]}`, `--user stop -- ${OWN[2]}`]);
  } finally {
    if (before.path === undefined) delete process.env.PATH; else process.env.PATH = before.path;
    if (before.runtime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = before.runtime;
    rmSync(root, { recursive: true, force: true });
  }
});
