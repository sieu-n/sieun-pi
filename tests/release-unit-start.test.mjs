// A unit that systemd started before its installed unit file was written runs on settings the file no longer has, and a release restarts it
// (scripts/release-unit-start.mjs). On 11-28 the apps/chat unit kept WatchdogUSec=15s through a release whose unit file said WatchdogSec=60.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { owesRestart, writtenAfterStart } from "../scripts/release-unit-start.mjs";

test("a unit file written after the unit's start owes a restart, and one written before it or in its second does not", () => {
  // The apps/chat unit on 11-28: started at 18:13:14Z, unit file written at 22:15:16Z.
  assert.equal(writtenAfterStart(1795889594, 1795904116304), true);
  assert.equal(writtenAfterStart(1795904117, 1795904116304), false);
  assert.equal(writtenAfterStart(1795904116, 1795904116900), false);
});

test("a unit that is down or has no unit file owes no restart", () => {
  assert.equal(writtenAfterStart(0, 1795904116304), false);
  const dir = mkdtempSync(join(tmpdir(), "release-unit-start-"));
  try {
    assert.equal(owesRestart("no-such-unit-of-this-test.service", join(dir, "absent.service")), false);
    const file = join(dir, "no-such-unit-of-this-test.service");
    writeFileSync(file, "[Service]\n");
    utimesSync(file, new Date(), new Date());
    assert.equal(owesRestart("no-such-unit-of-this-test.service", file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
