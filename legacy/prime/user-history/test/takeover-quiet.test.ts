// 12-06 01:27:40Z: release-60181a4 took the chat's port while its idle-unload sweep and its duty scan ran, about 40 of the 90 CPU profile
// samples of the take-over's 2 s, and the loop stalled 1,136 ms, 995 ms of it waiting for a CPU, with CI on 43 of 80 cores.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { Duties, type DutyHost } from "../src/chat-duty-run.ts";
import type { DutyStore } from "../src/chat-duty-store.ts";
import { everyOutsideTakeover, inTakeover, TAKEOVER_QUIET_MS, takingOver, tookOver } from "../src/takeover-quiet.ts";

test("a periodic sweep skips its turns from the take-over's start until a minute after the successor took the port", async t => {
  let runs = 0;
  const timer = everyOutsideTakeover(() => { runs++; }, 10);
  t.after(() => clearInterval(timer));
  takingOver();
  await sleep(60);
  assert.equal(runs, 0, "no turn while the take-over runs");
  tookOver();
  assert.equal(inTakeover(performance.now() + TAKEOVER_QUIET_MS - 1), true);
  await sleep(60);
  assert.equal(runs, 0, "no turn in the minute after the port");
  tookOver(performance.now() - TAKEOVER_QUIET_MS);
  await sleep(60);
  assert.ok(runs > 0, "turns again after the minute");
});

test("the duty scan's timer skips its turns inside the take-over", async t => {
  let scans = 0;
  const store = { chats: async () => { scans++; return []; }, runs: async () => [] } as unknown as DutyStore;
  takingOver();
  const jobs = { chat: async () => null, working: async () => false, retire: async () => {}, start: async () => null } as unknown as DutyHost["jobs"];
  const duties = new Duties(store, { isChat: async () => false, tickMs: 10, jobs });
  t.after(() => { duties.close(); tookOver(performance.now() - TAKEOVER_QUIET_MS); });
  await sleep(60);
  assert.equal(scans, 0);
  tookOver(performance.now() - TAKEOVER_QUIET_MS);
  await sleep(60);
  assert.ok(scans > 0);
});
