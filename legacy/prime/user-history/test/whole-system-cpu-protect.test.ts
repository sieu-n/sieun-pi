import assert from "node:assert/strict";
import { test } from "node:test";
import { cpuProtectSlice } from "../scripts/duties/whole-system.ts";

const now = Date.parse("2026-12-03T02:00:00Z");
const status = (fields: object) => JSON.stringify({ at: now / 1000 - 2, since: now / 1000 - 3600, refused_10min: 0, start_refused: 0, move_refused: 0,
  last_refusal: null, ...fields });

test("a fresh cpu-protect status with no refusal in 10 min gives no line", () => {
  assert.equal(cpuProtectSlice(status({ start_refused: 4 }), now), undefined);
});

test("a refused start of prime-agent-tools.scope, as from 11-26 to 12-03, names the count and the error", () => {
  const slice = cpuProtectSlice(status({ refused_10min: 300, start_refused: 300, last_refusal: { at: now / 1000 - 2, kind: "start",
    what: "prime-agent-tools.scope", error: "Call failed: Unit prime-agent-tools.scope was already loaded or has a fragment file." } }), now);
  assert.equal(slice?.kind, "cpu_protect");
  assert.match(slice!.excerpt, /300 scope starts or moves refused in the last 10 min/);
  assert.match(slice!.excerpt, /start prime-agent-tools\.scope: Call failed: Unit prime-agent-tools\.scope was already loaded/);
});

test("a missing or stale status file is a line, since only a running cpu-protect writes it", () => {
  assert.match(cpuProtectSlice(null, now)!.excerpt, /is missing/);
  assert.match(cpuProtectSlice(status({ at: now / 1000 - 600 }), now)!.excerpt, /last wrote .* 10 min ago/);
});
