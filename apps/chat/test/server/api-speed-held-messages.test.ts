/**
 * The speed duty's red row for an agent message the server still keeps an hour after its box came up and stayed up (api-speed.ts
 * heldTooLong, p615), and its not-measured row when GET /api/agent-messages did not read. No light changes.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/api-speed-held-messages.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { apiSpeed, heldTooLong, type HeldMessage } from "../../scripts/duties/api-speed.ts";

const now = Date.UTC(2026, 11, 6, 12, 0);
const min = 60_000;
const held = (requestId: string, at: number, link: { away: true } | { upSince: number }): HeldMessage =>
  ({ requestId, from: "fable", to: "designer-thread", name: "5180 designer", box: "mac", at, away: "away" in link, ...("upSince" in link ? { upSince: link.upSince } : {}) });

test("a message is held too long only when its box has been up for an hour since the later of the send and the box's up", () => {
  const rows = [
    held("away", now - 300 * min, { away: true }),
    held("up-long", now - 300 * min, { upSince: now - 61 * min }),
    held("up-short", now - 300 * min, { upSince: now - 59 * min }),
    held("sent-late", now - 30 * min, { upSince: now - 300 * min }),
  ];
  assert.deepEqual(heldTooLong(rows, now).map(m => m.requestId), ["up-long"]);
});

test("the duty gives each such message a red row and a failed read a not-measured row, with the same four lights", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-speed-held-"));
  try {
    const out = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], undefined, [held("agentmsg:x", now - 120 * min, { upSince: now - 90 * min })]);
    const row = out.flagged.find(f => f.kind === "agent_message_held");
    assert.equal(row && "color" in row ? row.color : undefined, "red");
    assert.match(row?.excerpt ?? "", /from fable to 5180 designer \(designer-thread\) on mac, kept since .* still waits 90 min after mac came up/);
    assert.equal(out.lights.length, 4);
    const unread = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], undefined, null);
    assert.equal(unread.flagged.find(f => f.kind === "held_messages_not_measured")?.sig, "agent_message_held");
    const none = apiSpeed(dir, now, 24 * 3600_000, [], [], undefined, [], undefined, []);
    assert.equal(none.flagged.filter(f => f.kind.includes("held")).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
