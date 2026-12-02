// Guards 10-19 15:46Z to 15:52Z: after 5279cb39 the watchdog told ops guy "polling again" every 30 s, because a null alerting state (recovered)
// read like "not restored yet" to `??=`, so the main thread and the poll worker both read the old alert_since back from the status file.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BridgeWatch, PollHealth } from "../src/alert-bridge-health.ts";

test("the watchdog tells devops guy once that the bridge polls again, and not on every tick after", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-watch-once-"));
  const statusFile = join(dir, "alert-bridge-status.json");
  const now = Date.parse("2026-10-19T15:46:44Z");
  await writeFile(statusFile, JSON.stringify({ v: 1, alert_since: "2026-10-19T15:20:05.016Z", alert_sent_at: "2026-10-19T15:27:14.165Z" }));
  const health = new PollHealth(() => now);
  health.record = { configuredAt: now - 3_600_000, lastOk: now - 1000, lastError: null, firing: 47 };
  const sent: string[] = [];
  const handed: unknown[] = [];
  const watch = new BridgeWatch({ health, statusFile, configFile: join(dir, "grafana-alerts.json"), now: () => now, wokeAt: async () => null,
    deliver: async (_session, text) => { sent.push(text); }, ops: async () => ({ chat: "on call", session: "01a0cc5e-0000-7000-8000-00000000f001" }),
    alerting: alerting => { handed.push(alerting); }, log: () => {} });
  for (let tick = 0; tick < 4; tick++) await watch.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(handed.slice(-1), [null]);
});

test("11-16: a watchdog page for connect timeouts to obs.virev.ai says the token is not the cause and names the relay-only path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bridge-watch-path-"));
  const now = Date.parse("2026-11-16T07:16:00Z");
  const health = new PollHealth(() => now);
  const message = "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: obs.virev.ai:443, timeout: 10000ms))";
  health.record = { configuredAt: now - 3_600_000, lastOk: Date.parse("2026-11-16T07:10:48Z"), lastError: { at: now - 20_000, message, status: null }, firing: 44 };
  const sent: string[] = [];
  const watch = new BridgeWatch({ health, statusFile: join(dir, "alert-bridge-status.json"), configFile: join(dir, "grafana-alerts.json"), now: () => now,
    wokeAt: async () => null, metal01Path: async () => ({ kind: "relay", via: "DERP(lax)" }),
    deliver: async (_session, text) => { sent.push(text); }, ops: async () => ({ chat: "on call", session: "01a0cc5e-0000-7000-8000-00000000f001" }), alerting: () => {}, log: () => {} });
  await watch.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /never reached Grafana, so the token is not the cause\. us-metal01 answers over Tailscale only through DERP\(lax\)/);
  assert.doesNotMatch(sent[0]!, /the token in/);
});
