// Guards fable auditor's row B1 (12-02, ledger rule c281): src/alert-routes.ts held a keyword table of chat ids that routed a Grafana alert
// when owners.json matched no route or could not be read, and it still sent crawler alerts to the old Crawler VP Prime chat. It also typed
// devops guy's thread id for every escalation, watchdog line and uptime box line. Every target now comes from auto-sns-agent's
// ops/alert-relay/owners.json, its routes and its own `fallback`, and an owners.json that cannot be read routes nothing and says so in the
// bridge's status file. The ids below are test ids, so a typed id in the code cannot pass.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AlertBridge, ESCALATE_MS, parseAlerts, parseOwners, type OwnerMap } from "../src/alert-bridge.ts";
import { BridgeWatch, PollHealth, statusOf } from "../src/alert-bridge-health.ts";
import { UptimeWatch } from "../src/uptime-watch.ts";

const NOW = Date.parse("2026-12-02T08:00:00Z");
const FALLBACK = "01a0cc5e-0000-7000-8000-00000000f001";
const CRAWLER = "01a0cc5e-0000-7000-8000-00000000f002";
const PORTAL = "01a0cc5e-0000-7000-8000-00000000f003";
const OWNERS = parseOwners({ owners: { "on call": FALLBACK, "crawler keeper": CRAWLER, "portal keeper": PORTAL }, fallback: "on call", routes: [
  { name: "crawler", match: { owner: "^crawler$" }, owner: "crawler keeper" },
  { name: "portal network", match: { __alert_rule_uid__: "^api-portal-(customer|network)-" }, owner: "portal keeper" }] });

/** An alert whose words named the crawler in the old keyword table, and whose labels match no route of OWNERS. */
const census = (fingerprint = "cccc000000000001") => ({ fingerprint, startsAt: "2026-12-02T07:58:00.000Z", generatorURL: "",
  labels: { alertname: "crawler census lag", __alert_rule_uid__: "census-lag" }, annotations: { summary: "census lags" }, status: { state: "active" } });

async function bridgeWith(owners: () => Promise<OwnerMap>) {
  const sent: { session: string; text: string }[] = [];
  const logs: string[] = [];
  const routing: (string | null)[] = [];
  let now = NOW;
  const bridge = new AlertBridge({ file: join(await mkdtemp(join(tmpdir(), "alert-owners-")), "alert-bridge.json"), now: () => now, log: line => logs.push(line),
    alerts: async () => parseAlerts([census()]), owners, routing: error => routing.push(error), hasBoard: async () => true,
    deliver: async (session, text) => { sent.push({ session, text }); }, jobTurn: async () => ({ ran: false }) });
  return { bridge, sent, logs, routing, at: (ms: number) => { now = ms; } };
}

test("an alert no owners.json route matches goes to the file's fallback owner, never to a chat its words name", async () => {
  const f = await bridgeWith(async () => OWNERS);
  await f.bridge.tick();
  assert.deepEqual(f.sent.map(send => send.session), [FALLBACK]);
  assert.match(f.sent[0]!.text, /It escalates the fire to on call when no turn/);
});

test("a fire nobody works escalates to owners.json's fallback owner", async () => {
  const owners = parseOwners({ ...OWNERS, routes: [{ name: "census", match: { __alert_rule_uid__: "^census-" }, owner: "crawler keeper" }] });
  const f = await bridgeWith(async () => owners);
  await f.bridge.tick();
  assert.deepEqual(f.sent.map(send => send.session), [CRAWLER]);
  f.at(NOW + ESCALATE_MS);
  await f.bridge.tick();
  const escalations = f.sent.filter(send => send.text.startsWith("[alert-escalation]"));
  assert.deepEqual(escalations.map(send => send.session), [FALLBACK]);
  assert.match(escalations[0]!.text, /On crawler keeper, its thread has had no model turn/);
});

test("an owners.json that cannot be read routes nothing, logs one line, and the status file reads unrouted", async () => {
  let readable = false;
  const f = await bridgeWith(async () => {
    if (!readable) throw new Error("ops/alert-relay/owners.json is in neither /repo nor origin/main");
    return OWNERS;
  });
  for (const tick of [0, 1, 2]) { f.at(NOW + tick * 30_000); await f.bridge.tick(); }
  assert.equal(f.sent.length, 0, "no alert goes anywhere by a guess");
  assert.deepEqual(f.logs.filter(line => line.includes("owners.json")), ["alerts: ops/alert-relay/owners.json: ops/alert-relay/owners.json is in neither /repo nor origin/main; no alert is routed until it reads"]);
  assert.deepEqual(f.routing, Array(3).fill("ops/alert-relay/owners.json is in neither /repo nor origin/main"));

  const record = { configuredAt: NOW - 60_000, lastOk: NOW, lastError: null, firing: 1 };
  const status = statusOf(record, null, NOW, 30_000, null, f.routing.at(-1)!);
  assert.equal(status.health, "unrouted");
  assert.equal(status.owners_error, "ops/alert-relay/owners.json: ops/alert-relay/owners.json is in neither /repo nor origin/main");

  readable = true;
  f.at(NOW + 90_000);
  await f.bridge.tick();
  assert.deepEqual(f.sent.map(send => send.session), [FALLBACK]);
  assert.equal(f.routing.at(-1), null);
  assert.equal(statusOf(record, null, NOW, 30_000, null, null).health, "ok");
});

test("the bridge watchdog tells owners.json's fallback owner that the bridge is down", async () => {
  const health = new PollHealth(() => NOW);
  health.record = { configuredAt: NOW - 3_600_000, lastOk: NOW - 20 * 60_000, lastError: { at: NOW - 30_000, message: "HTTP 500", status: 500 }, firing: 3 };
  const sent: string[] = [];
  const dir = await mkdtemp(join(tmpdir(), "alert-owners-watch-"));
  const watch = new BridgeWatch({ health, statusFile: join(dir, "alert-bridge-status.json"), configFile: join(dir, "grafana-alerts.json"), now: () => NOW,
    wokeAt: async () => null, ops: async () => ({ chat: "on call", session: FALLBACK }), deliver: async session => { sent.push(session); }, alerting: () => {}, log: () => {} });
  await watch.tick();
  assert.deepEqual(sent, [FALLBACK]);
});

test("an uptime page goes to the owner owners.json routes the target's labels to and to the fallback owner", async () => {
  const sent: { session: string; text: string }[] = [];
  const dir = await mkdtemp(join(tmpdir(), "alert-owners-uptime-"));
  let now = Date.parse("2026-12-02T02:55:00Z");
  const watch = new UptimeWatch({ stateFile: join(dir, "uptime-watch.json"), overrideFile: join(dir, "uptime-targets.json"), log: () => {}, now: () => now,
    owners: async () => OWNERS, deliver: async (session, text) => { sent.push({ session, text }); },
    probe: async target => target.name === "api" ? "HTTP 502" : null });
  for (; now <= Date.parse("2026-12-02T03:00:30Z"); now += 30_000) await watch.tick();
  assert.deepEqual(sent.map(send => send.session), [PORTAL, FALLBACK]);
  assert.match(sent[0]!.text, /^\[uptime-down\] https:\/\/api\.virev\.ai\/openapi\.json/);
});
