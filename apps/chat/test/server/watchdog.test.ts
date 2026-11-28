/**
 * The watchdog of the apps/chat unit: server/handoff.ts startWatchdog and WatchdogSec in deploy/linux/sieun-pi-apps-chat.service. systemd
 * killed the server on a watchdog timeout at 21:08:11Z on 11-25 and at 18:12:58Z on 11-28, each time while the box had stopped its event
 * loop: on 11-28 the last answer went out 13.5 s before the kill, and pi-host's loop froze in the same second for 23.7 s with 21 ms on
 * CPU. The limit was 15 s, below the freezes the box makes, and a freeze the server came out of left no line saying how long it was.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/watchdog.test.ts
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { PING_MS, pingEveryMs, startWatchdog } from "../../server/handoff.ts";

const REPO = join(import.meta.dirname, "../../../..");
/** The longest time the box stopped a server's event loop: pi-host at 02:17:59Z on 11-28, host.log "loop stall 41950 ms" with 1,083 ms on CPU. */
const LONGEST_FREEZE_MS = 41_950;

const watchdogSec = (file: string): number => Number(/^WatchdogSec=(\d+)$/m.exec(readFileSync(join(REPO, file), "utf8"))?.[1]);

test("the unit's watchdog limit lets the longest freeze the box put on a server's loop pass", () => {
  const live = watchdogSec("deploy/linux/sieun-pi-apps-chat.service");
  assert.ok(live * 1000 - PING_MS > LONGEST_FREEZE_MS, `WatchdogSec=${live} less a ${PING_MS} ms ping is under the ${LONGEST_FREEZE_MS} ms freeze`);
  assert.equal(watchdogSec("apps/chat/scripts/handoff-rig/copy.service.template"), live, "the hand-over rig's copy unit has the live unit's limit");
});

test("the server pings every 3 s under the unit's limit, and at least five times in a shorter one", () => {
  assert.equal(pingEveryMs(60_000_000), 3000);
  assert.equal(pingEveryMs(15_000_000), 3000);
  assert.equal(pingEveryMs(5_000_000), 1000);
});

/** Blocks this thread without using CPU, as a loop the box stopped. */
const freeze = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

test("a stopped loop sends no ping, and the ping after it logs how late it ran and the loop's CPU time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apps-chat-watchdog-"));
  const pings = join(dir, "pings");
  // A stand-in for systemd-notify on the pinger's PATH: one line per ping, with its time in ms.
  writeFileSync(join(dir, "systemd-notify"), `#!/bin/sh\necho "$(date +%s%3N) $*" >> "${pings}"\n`);
  chmodSync(join(dir, "systemd-notify"), 0o755);
  const lines: string[] = [];
  const read = (): number[] => (existsSync(pings) ? readFileSync(pings, "utf8").trim().split("\n").filter(line => line.endsWith(" WATCHDOG=1")).map(line => Number(line.split(" ")[0])) : []);
  const stop = startWatchdog(line => lines.push(line), { PATH: `${dir}:${process.env.PATH}`, NOTIFY_SOCKET: join(dir, "notify"), WATCHDOG_USEC: "5000000" }, 500);
  try {
    assert.match(lines[0] ?? "", /^watchdog: pings every 1000 ms through pinger \d+; systemd's limit is 5000 ms$/);
    for (const end = Date.now() + 10_000; read().length < 2 && Date.now() < end;) await sleep(50);
    assert.ok(read().length >= 2, "the pinger pinged while the loop ran");
    const from = Date.now();
    freeze(3000);
    const until = Date.now();
    for (const end = Date.now() + 10_000; !read().some(at => at >= until) && Date.now() < end;) await sleep(50);
    const all = read();
    // A ping written right before the freeze may reach the stand-in a moment into it.
    assert.deepEqual(all.filter(at => at > from + 500 && at < until), [], "no ping went out while the loop was stopped");
    assert.ok(all.some(at => at >= until), "the pings went on after the freeze");
    const late = lines.map(line => /^watchdog: the loop ran this ping (\d+) ms late, (\d+) ms of the (\d+) ms since the last one on CPU; systemd's limit is 5000 ms$/.exec(line)).find(Boolean);
    assert.ok(late, `a line says how late the ping ran: ${JSON.stringify(lines)}`);
    assert.ok(Number(late[1]) >= 1500 && Number(late[1]) <= 3500, `late by about the freeze less a ping: ${late[1]} ms`);
    assert.ok(Number(late[2]) < 1000, `a loop that only waited used little CPU: ${late[2]} ms`);
  } finally {
    stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
