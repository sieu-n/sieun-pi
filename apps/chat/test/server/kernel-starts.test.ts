/**
 * The kernel start counts of agent factory's Area review (scripts/duties/kernel-starts.ts), read from pi-host's log lines as
 * packages/pi-host src/durable/rlm.ts writes them.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { kernelStartReview, parseKernelStarts, readKernelStarts } from "../../scripts/duties/kernel-starts.ts";

const NOW = Date.parse("2026-11-30T17:10:00.000Z");
const DAY_MS = 86_400_000;
const JOB = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64-131497";
const COMM = "de251780-3a3c-5632-a199-e2cbb0744351-1";
const WAITS = (seconds: number) =>
  `${seconds} s without the kernel relay's socket /run/user/1001/pi-rlm/kernel-${JOB}.sock, past the 30 s target: systemd-run (pid 1980352) waits for the systemd user manager to start pi-rlm-kernel-76b58e4d-mx239fjq.scope; \`systemctl --user list-jobs\` shows what is queued`;
const LOG = [
  `2026-11-29T17:04:30.000Z pi-host rlm: ${JOB}: kernel start failed after 31 s: an older day's line`,
  `2026-11-30T17:03:25.348Z pi-host durable: 839d1606-96cb-4e78-a3a2-ea1a5dfcc2dc archived: aborted its runs`,
  `2026-11-30T17:04:28.500Z pi-host rlm: ${JOB}: kernel start slow: ${WAITS(30)}`,
  `2026-11-30T17:04:58.500Z pi-host rlm: ${JOB}: kernel start slow: ${WAITS(60)}`,
  `2026-11-30T17:05:08.600Z pi-host rlm: ${COMM}: kernel start failed after 2 s: the kernel relay exited (code 1, signal null) before it opened /run/user/1001/pi-rlm/kernel-${COMM}.sock; relay.log ends:`,
  `2026-11-30T17:05:10.909Z pi-host rlm: ${JOB}: freeing the idle kernel`,
  "",
].join("\n");

test("the log's failed and slow kernel start lines of the window are counted, a slow start once per session", () => {
  const starts = parseKernelStarts(LOG, NOW - DAY_MS);
  assert.deepEqual(starts.failed.map(line => [new Date(line.at).toISOString(), line.session]), [["2026-11-30T17:05:08.600Z", COMM]]);
  assert.match(starts.failed[0]!.text, /^failed after 2 s: the kernel relay exited \(code 1, signal null\) before it opened/);
  assert.deepEqual(starts.slow.map(line => line.session), [JOB, JOB]);
  const review = kernelStartReview("ag_agent-factory", starts, "node kernel-starts.ts");
  assert.deepEqual(review.metrics, { kernel_starts_failed_24h: 1, kernel_starts_slow_24h: 1 });
  assert.deepEqual(review.flagged.map(flag => [flag.kind, flag.sig]), [["kernel_starts_failed", "ag_agent-factory:kernel_starts_failed"], ["kernel_starts_slow", "ag_agent-factory:kernel_starts_slow"]]);
  assert.match(review.flagged[0]!.excerpt, /^1 Python kernel start failed on this box in the last 24 h, .* In full: 2026-11-30T17:05:08\.600Z de251780-3a3c-5632-a199-e2cbb0744351-1: failed after 2 s: .* `node kernel-starts\.ts` prints every line\.$/);
  assert.match(review.flagged[1]!.excerpt, /^1 session waited over 30 s for a Python kernel .* systemd-run \(pid 1980352\) waits for the systemd user manager to start pi-rlm-kernel-76b58e4d-mx239fjq\.scope/);
});

test("a day with no such line reads 0 and 0 with no item, and a box without pi-host's log reads not measured", () => {
  const dir = mkdtempSync(join(tmpdir(), "kernel-starts-"));
  try {
    const log = join(dir, "host.log");
    writeFileSync(log, LOG);
    const quiet = readKernelStarts(NOW + 2 * DAY_MS, log);
    assert.deepEqual(kernelStartReview("ag_agent-factory", quiet), { metrics: { kernel_starts_failed_24h: 0, kernel_starts_slow_24h: 0 }, flagged: [] });
    assert.equal(readKernelStarts(NOW, log).failed.length, 1);
    const none = kernelStartReview("ag_agent-factory", readKernelStarts(NOW, join(dir, "no-such.log")));
    assert.deepEqual(none.metrics, {});
    assert.deepEqual(none.flagged.map(flag => flag.kind), ["source_error"]);
    assert.match(none.flagged[0]!.excerpt, /were not measured: pi-host's log .*no-such\.log is not on this box$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
