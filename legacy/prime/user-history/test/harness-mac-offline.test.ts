// On 2026-12-01 at 19:35Z the owner's MacBook Pro was offline on Tailscale, and d5's precheck made one `ssh mac` a chat plus one for view
// events, each waiting out ConnectTimeout=20, about 14 in a row: 303 s against its 300 s limit. An offline Mac now costs no ssh, and an
// online Mac that fails one read costs that one read.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chatHistories, gatedMacReads, macNoData, type MacReads } from "../scripts/duties/harness-health.ts";

const CHATS = Array.from({ length: 13 }, (_, i) => `0000000${i.toString(16)}-aaaa`);
const SINCE = "2026-11-17T19:35:00.000Z";

/** Mac reads that count each ssh they would make, and fail each one with `failure` when it is set. */
function countingReads(failure?: string): { reads: MacReads; calls: string[] } {
  const calls: string[] = [];
  const reads: MacReads = {
    session: async chat => { calls.push(chat); if (failure) throw new Error(failure); return Buffer.alloc(0); },
    views: async since => { calls.push(`views ${since}`); if (failure) throw new Error(failure); return []; },
  };
  return { reads, calls };
}

/** One run's Mac reads as harness-health.ts main() makes them: the view events first, then each chat with no session file on this box. */
async function run(mac: MacReads): Promise<string[]> {
  const errors: string[] = [];
  await mac.views(SINCE).catch((error: unknown) => { errors.push(`views: ${error instanceof Error ? error.message : String(error)}`); });
  const history = chatHistories(mkdtempSync(join(tmpdir(), "harness-mac-offline-")), mac.session, errors);
  for (const chat of CHATS) assert.deepEqual(await history(chat), { owner: [], refines: [] });
  return errors;
}

test("a Mac that Tailscale lists offline gets no ssh, and the run flags two no-data items, not one a chat", async () => {
  const { reads, calls } = countingReads();
  const offline = "the Mac (100.66.173.18) is offline on Tailscale, last seen 2026-12-01T18:02:11Z (93 min ago), so no ssh was tried";
  const errors = await run(gatedMacReads(reads, offline));
  assert.deepEqual(calls, []);
  const flagged = macNoData(errors);
  assert.deepEqual(flagged.map(item => item.kind), ["unread_14d_mac", "repeat_corrections_mac"]);
  assert.match(flagged[0]!.excerpt, /offline on Tailscale, last seen 2026-12-01T18:02:11Z/);
  assert.match(flagged[1]!.excerpt, /^no data: 13 Mac chat reads failed or were skipped, so their repeats are left out: 0000000\d-aaaa: the Mac \(100\.66\.173\.18\) is offline/);
});

test("an online Mac whose first ssh fails costs that one read, and the later reads name the first failure", async () => {
  const { reads, calls } = countingReads("ssh mac: ssh: connect to host 100.66.173.18 port 22: Connection timed out");
  const errors = await run(gatedMacReads(reads, undefined));
  assert.deepEqual(calls, [`views ${SINCE}`]);
  assert.equal(errors.length, 14);
  assert.match(errors[1]!, /not read, because an earlier Mac read this run failed: ssh mac: ssh: connect to host/);
  assert.equal(macNoData(errors).length, 2);
});

test("a Mac that answers is read for every chat", async () => {
  const { reads, calls } = countingReads();
  const errors = await run(gatedMacReads(reads, undefined));
  assert.equal(calls.length, 14);
  assert.deepEqual(errors, []);
  assert.deepEqual(macNoData(errors), []);
});
