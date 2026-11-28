/**
 * The units an archive stops for a thread (`thread-units.ts`): its kernels' scopes and the transient services that carry its owner tag, and
 * no unit of another thread or with a unit file.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseUnits, unitsOf } from "../../src/durable/thread-units.ts";

const THREAD = "3d7e5ee7-0000-4000-8000-000000000001";
const OTHER = "3d7e5ee7-0000-4000-8000-000000000002";
const relay = (thread: string, conversation: number) =>
  `[systemd-run] /venv/bin/python /release/packages/pi-rlm/relay/kernel_relay.py --socket /run/user/1001/pi-rlm/kernel-${thread}-${conversation}.sock -- /venv/bin/python -m rlm.repl`;
const block = (id: string, transient: boolean, description: string, environment: string) =>
  `Id=${id}\nTransient=${transient ? "yes" : "no"}\nDescription=${description}\nEnvironment=${environment}`;

const SHOWN = [
  block("pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", true, relay(THREAD, 1), ""),
  block("pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", true, relay(THREAD, 2179), ""),
  block("pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", true, relay(OTHER, 1), ""),
  block("symcov-pertest.service", true, "/usr/bin/sh -c mix test", `LC_PRIME_SESSION=${THREAD}@us-metal02 PATH=/usr/bin`),
  block("symcov-other.service", true, "/usr/bin/sh -c mix test", `PATH=/usr/bin LC_PRIME_SESSION=${OTHER}@us-metal02`),
  block("pi-host.service", false, "pi-host", `LC_PRIME_SESSION=${THREAD}@us-metal02`),
  block("untagged.service", true, "/usr/bin/sleep 600", ""),
].join("\n\n") + "\n";

test("a thread's units are its kernel scopes and the transient services that carry its tag on this box", () => {
  const rows = parseUnits(SHOWN);
  assert.equal(rows.length, 7);
  assert.deepEqual(unitsOf(rows, THREAD), ["pi-rlm-kernel-3d7e5ee7-mx0tmlz3.scope", "pi-rlm-kernel-3d7e5ee7-mx0tra9s.scope", "symcov-pertest.service"]);
  assert.deepEqual(unitsOf(rows, OTHER), ["pi-rlm-kernel-3d7e5ee7-mx0trrvd.scope", "symcov-other.service"]);
  assert.deepEqual(unitsOf(rows, "00000000-0000-4000-8000-000000000003"), []);
  assert.deepEqual(parseUnits(""), []);
});
