// Guards the owner's 10-18 split (msg mvdlv4yw): standing risks left the ops chat's plan (p45, p221) for a risk page that this duty counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FiringAlert } from "../src/alert-bridge.ts";
import { claudeUsableSql } from "../scripts/duties/cache-ratio.ts";
import { AIR_RUNNERS_QUERY, EXPLAINED_KILLS, SAMPLE_KEYS, airRunners, boxLights, OOM_KILLS_QUERY, OOM_LAST_QUERY, OOM_WINDOW_MS, cliproxyForwards, countRisks, oomSinceQuery, oomKills24h, parseAlertingSets, parseExplained, parseRisks, splitByRuleState, splitOomLines } from "../scripts/duties/vps-boxes.ts";

const alert = (uid: string, startsAt: string): FiringAlert =>
  ({ fingerprint: `${uid}-${startsAt}`, startsAt, alertname: uid, labels: { __alert_rule_uid__: uid }, summary: "", url: "" });

test("a risk counts once however many of its label sets fire, and a risk with no rule or an unknown uid is flagged", () => {
  const file = parseRisks({ risks: [
    { id: "disk", line: "us-metal01 root disk fills", owner: "metal", alertUids: ["metal-host-disk-fill-30d", "metal-host-disk-85"] },
    { id: "wire", line: "Claude wire through CLIProxy", owner: "cliproxy probe", alertUids: ["cliproxy-claude-wire"] },
    { id: "oom", line: "us-metal02 OOM kills", owner: "metal02-dev-oom", alertUids: [] },
    { id: "typo", line: "WAL archive failing", owner: "metal", alertUids: ["metal-backup-wal-faild"] },
  ] });
  const firing = [alert("metal-host-disk-fill-30d", "2026-10-18T07:45:00.000Z"), alert("metal-host-disk-fill-30d", "2026-10-17T07:45:00.000Z"), alert("other", "2026-10-18T00:00:00.000Z")];
  const result = countRisks(file, firing, new Set(["metal-host-disk-fill-30d", "metal-host-disk-85", "cliproxy-claude-wire"]), 0);
  assert.equal(result.firing, 1);
  assert.deepEqual(result.flagged.map(slice => slice.kind), ["firing", "unchecked", "gap"]);
  assert.match(result.flagged[0]!.excerpt, /owner metal\): metal-host-disk-fill-30d firing since 2026-10-17T07:45/);
});

// Guards 10-26: metal-host-disk-fill-30d fired on us-metal01's / and /ci, and the cold-disk risk read as firing with /hdd.raid10 at 7.6 TB free.
test("a risk's match narrows a shared rule to its own labels, and an alert without the label still counts", () => {
  const file = parseRisks({ risks: [
    { id: "cold", line: "us-metal01 cold disk fills", owner: "metal", alertUids: ["metal-host-disk-fill-30d", "metal-disk-raid-pd-failed"], match: { mountpoint: "/hdd\\.raid10" } },
  ] });
  const disk = (mountpoint: string): FiringAlert => ({ ...alert("metal-host-disk-fill-30d", "2026-10-26T15:18:00.000Z"), labels: { __alert_rule_uid__: "metal-host-disk-fill-30d", mountpoint } });
  const known = new Set(["metal-host-disk-fill-30d", "metal-disk-raid-pd-failed"]);
  assert.equal(countRisks(file, [disk("/"), disk("/ci")], known, 0).firing, 0);
  assert.equal(countRisks(file, [disk("/hdd.raid10")], known, 0).firing, 1);
  assert.equal(countRisks(file, [alert("metal-disk-raid-pd-failed", "2026-10-26T00:00:00.000Z")], known, 0).firing, 1);
});

// Guards p791 (11-08): metal-backup-ch-redis-age's redis sets read Recovering at value 0 from 20:48:30Z after the fix, Alertmanager still
// listed them active for keep_firing_for, and the 21:14Z run read risks_firing 1 and asked for a root-cause job of a fixed fault.
test("a risk whose rule sets only recover in the rule list does not count and keeps a recovering line with its owner", () => {
  const file = parseRisks({ risks: [
    { id: "backup", line: "Backups of ClickHouse and Redis go stale", owner: "metal box owner", alertUids: ["metal-backup-ch-redis-age"] },
    { id: "disk", line: "us-metal01 root disk fills", owner: "metal", alertUids: ["metal-host-disk-85"] },
  ] });
  const set = (uid: string, store: string, startsAt: string): FiringAlert =>
    ({ ...alert(uid, startsAt), labels: { __alert_rule_uid__: uid, alertname: uid, store, grafana_folder: "metal" } });
  const active = [set("metal-backup-ch-redis-age", "redis-staging", "2026-11-08T18:10:00.000Z"), set("metal-backup-ch-redis-age", "redis-prod", "2026-11-08T18:16:00.000Z"),
    set("metal-host-disk-85", "/", "2026-11-08T20:00:00.000Z")];
  const rules = { data: { groups: [{ rules: [
    { uid: "metal-backup-ch-redis-age", alerts: [
      { state: "Recovering", labels: { alertname: "metal-backup-ch-redis-age", store: "redis-staging", grafana_folder: "metal" } },
      { state: "Recovering", labels: { alertname: "metal-backup-ch-redis-age", store: "redis-prod", grafana_folder: "metal" } }] },
    { uid: "metal-host-disk-85", alerts: [{ state: "Alerting (NoData)", labels: { alertname: "metal-host-disk-85", store: "/", grafana_folder: "metal", empty: "" } }] },
  ] }] } };
  const { firing, recovering } = splitByRuleState(active, parseAlertingSets(rules));
  assert.deepEqual([firing.length, recovering.length], [1, 2]);
  const result = countRisks(file, firing, null, 0, recovering);
  assert.equal(result.firing, 1);
  assert.deepEqual(result.flagged.map(slice => [slice.kind, slice.excerpt]), [
    ["recovering", "Backups of ClickHouse and Redis go stale (owner metal box owner): metal-backup-ch-redis-age recovering, fired since 2026-11-08T18:10:00.000Z"],
    ["firing", "us-metal01 root disk fills (owner metal): metal-host-disk-85 firing since 2026-11-08T20:00:00.000Z"],
  ]);
  assert.equal(countRisks(file, active, null, 0).firing, 2);
});

// Guards p456 (10-19): us-metal02 had 40 OOM kills from 13:14Z to 16:52Z and no duty counted them, so the 24 h hold after the fixes had no owner.
test("oom_kills_24h sums both boxes, names each box with a kill and its last kill, flags a /proc/vmstat fallback, and fails when a box is missing", () => {
  const last = Date.parse("2026-10-19T16:52:00Z");
  const result = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 42, lastAt: last }], 0);
  assert.equal(result.kills, 42);
  assert.deepEqual(result.flagged.map(slice => slice.excerpt), ["us-metal02: 42 OOM kills outside heavy scopes in the last 24 h, the last kill of any kind at about 16:52Z on 10-19"]);
  const fallback = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 45, sinceBootAt: Date.parse("2026-10-14T20:47:00Z") }], 0);
  assert.match(fallback.flagged[0]!.excerpt, /us-metal02: 45 OOM kills outside heavy scopes in \/proc\/vmstat since its boot at 20:47Z on 10-14/);
  assert.deepEqual(oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 0 }], 0), { kills: 0, heavy: 0, explained: 0, flagged: [], windowMs: OOM_WINDOW_MS });
  assert.throws(() => oomKills24h([{ box: "us-metal01", kills: 0 }], 0), /no node_vmstat_oom_kill of us-metal02/);
});

// Guards the ops chat's 10-19 check-in: two 8G heavy scopes died at 17:26Z and 17:27Z with memory pressure full 0.00, so a kill a job's own
// MemoryMax caused counts apart as heavy_scope_kills, and oom_kills_24h counts only the kills outside heavy scopes.
test("a kill inside a heavy scope counts as heavy_scope_kills, one per kernel oom-kill line, and any other cgroup counts as outside", () => {
  const starts = [
    "Started run-p436970-i92146936.scope - [systemd-run] /usr/bin/choom -n 500 -- bash /home/sieun/scratch/connect-push-10-20/fullcheck.sh.",
    "Started run-p904848-i92945148.scope - [systemd-run] /usr/bin/choom -n 500 -- npx jest --ci.",
    "Started run-p1-i2.scope - [systemd-run] /usr/bin/node build.mjs.",
  ].join("\n");
  const app = "/user.slice/user-1001.slice/user@1001.service/app.slice";
  const line = (at: number, memcg: string) => `${at}.5 us-metal02 kernel: oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=user.slice,` +
    `mems_allowed=0-1,oom_memcg=${memcg},task_memcg=${memcg},task=node-MainThread,pid=3965704,uid=1001`;
  const kernel = [line(1792430774, `${app}/run-p436970-i92146936.scope`), `1792430774.6 us-metal02 kernel: Memory cgroup out of memory: Killed process 3965704`,
    line(1792430775, `${app}/run-p436970-i92146936.scope`), line(1792430861, `${app}/run-p904848-i92945148.scope`)].join("\n");
  assert.deepEqual(splitOomLines(kernel, starts), { heavy: 3, units: [] });
  const heavyOnly = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 3, ...splitOomLines(kernel, starts) }], 0);
  assert.equal(heavyOnly.kills, 0);
  assert.equal(heavyOnly.heavy, 3);
  assert.deepEqual(heavyOnly.flagged.map(slice => slice.kind), ["oom_heavy"]);
  const global = "1792430990.1 us-metal02 kernel: oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=/,mems_allowed=0-1,global_oom," +
    "task_memcg=/user.slice/user-1001.slice/user@1001.service/app.slice/prime-agent-daemon.service,task=node,pid=1,uid=1001";
  const mixed = splitOomLines([kernel, global, line(1792430991, `${app}/run-p1-i2.scope`)].join("\n"), starts);
  assert.deepEqual(mixed, { heavy: 3, units: ["prime-agent-daemon.service", "run-p1-i2.scope"], outsideAt: 1792430991000 });
  const outside = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 5, ...mixed }], 0);
  assert.equal(outside.kills, 2);
  assert.match(outside.flagged[0]!.excerpt, /^us-metal02: 2 OOM kills outside heavy scopes and 3 more inside heavy scopes in the last 24 h; the kernel log names prime-agent-daemon.service, run-p1-i2.scope$/);
  const service = "heavy-2060104-1794142102188876336.service";
  assert.deepEqual(splitOomLines(line(1792430999, `${app}/${service}`), `Started ${service} - [systemd-run] /usr/bin/choom -n 500 -- npx vitest run.`), { heavy: 1, units: [] });
});

// Guards p468 (10-20): p456 fixed the us-metal02 kills up to 16:52Z on 10-19, yet they held oom_kills_24h at 41 for a whole day and the duty
// asked for a new job each run, so the kills a fix step explains count apart as oom_kills_explained.
test("oom_kills_24h leaves out the kills up to the newest until a fix step explains, names that step, and counts a newer kill outside", () => {
  const explained = parseExplained([{ box: "us-metal02", until: "2026-10-19T10:00:00Z", step: "p400" },
    { box: "us-metal02", until: "2026-10-19T16:52:00Z", step: "p456" }]);
  const by = explained.get("us-metal02")!;
  assert.deepEqual(by, { box: "us-metal02", until: Date.parse("2026-10-19T16:52:00Z"), step: "p456" });
  assert.throws(() => parseExplained([{ box: "us-metal02", until: "soon", step: "p456" }]), /explainedKills 0 needs/);
  assert.equal(parseExplained([]).size, 0);
  const held = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 46, explained: 41, heavy: 5, by }], 0);
  assert.deepEqual([held.kills, held.heavy, held.explained], [0, 5, 41]);
  assert.deepEqual(held.flagged.map(slice => slice.excerpt), ["us-metal02: no OOM kill outside heavy scopes (5 inside) since 16:52Z on 10-19; p456 explains the 41 kills up to 16:52Z on 10-19"]);
  const newer = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 43, explained: 41, units: ["sf-bill-q.service"], by }], 0);
  assert.equal(newer.kills, 2);
  assert.equal(newer.flagged[0]!.kind, "oom");
  assert.match(newer.flagged[0]!.excerpt, /^us-metal02: 2 OOM kills outside heavy scopes since 16:52Z on 10-19; the kernel log names sf-bill-q.service; p456 explains the 41 kills/);
});

test("the checked-in explained kills parse with a step and a time for both boxes", () => {
  assert.deepEqual([...parseExplained(EXPLAINED_KILLS).keys()].sort(), ["us-metal01", "us-metal02"]);
});

// Guards d9's 09:30Z flag on 10-28: the 16:50 KST run read 1 kill on us-metal01, dated it to the run itself and gave no window, so d9 read d2 as
// off target with no live fix step. The kill was the global OOM at 02:31:24Z (a prod signer chromium) that an 80 GB agent_ro ClickHouse read
// caused, fixed by 3ebcc037b5, and a scrape gap from 02:28:03Z to 02:31:33Z hid it from changes() over 2 minutes.
test("oom_kills_24h reports its day window with a red count, and the us-metal01 kill p1054 explains leaves the count at 0", () => {
  const at = Date.parse("2026-10-28T07:50:22Z");
  const kill = Date.parse("2026-10-28T02:32:00Z");
  const red = oomKills24h([{ box: "us-metal01", kills: 1, lastAt: kill }, { box: "us-metal02", kills: 1, heavy: 1 }], at);
  assert.deepEqual([red.kills, red.lastEventAt, red.windowMs], [1, kill, 86_400_000]);
  const by = parseExplained([{ box: "us-metal01", until: "2026-10-28T02:31:24Z", step: "p1054 (3ebcc037b5)" }]).get("us-metal01")!;
  const fixed = oomKills24h([{ box: "us-metal01", kills: 1, explained: 1, lastAt: kill, by }, { box: "us-metal02", kills: 1, heavy: 1 }], at);
  assert.deepEqual([fixed.kills, fixed.explained, fixed.lastEventAt, fixed.windowMs], [0, 1, undefined, 86_400_000]);
  assert.equal(fixed.flagged[0]!.excerpt, "us-metal01: no OOM kill outside heavy scopes since 02:31Z on 10-28; p1054 (3ebcc037b5) explains the 1 kill up to 02:31Z on 10-28");
});

// AI harness d9 read oom_kills_24h as a lagging window on 10-22 because the precheck gave no lastEventAt, so it could not tell a count of
// old kills from a fresh one. This checks the count is dated by its newest counted kill, and a count of 0 gives no date.
test("oom_kills_24h's lastEventAt is its newest counted kill: the journal's outside line, else otel's last kill, else this run", () => {
  const at = Date.parse("2026-10-22T08:00:00Z");
  const journal = Date.parse("2026-10-22T03:10:00Z");
  const otelKill = Date.parse("2026-10-22T05:40:00Z");
  const both = oomKills24h([{ box: "us-metal01", kills: 1, lastAt: otelKill }, { box: "us-metal02", kills: 3, heavy: 1, lastAt: at - 60_000, outsideAt: journal }], at);
  assert.equal(both.kills, 3);
  assert.equal(both.lastEventAt, otelKill);
  const procOnly = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 2, sinceBootAt: at - 86_400_000 }], at);
  assert.equal(procOnly.lastEventAt, at);
  const heavyOnly = oomKills24h([{ box: "us-metal01", kills: 0 }, { box: "us-metal02", kills: 2, heavy: 2, lastAt: otelKill }], at);
  assert.equal(heavyOnly.kills, 0);
  assert.equal(heavyOnly.lastEventAt, undefined);
  const explained = oomKills24h([{ box: "us-metal01", kills: 1, explained: 1, lastAt: otelKill, by: { box: "us-metal01", until: otelKill, step: "p490" } },
    { box: "us-metal02", kills: 0 }], at);
  assert.equal(explained.lastEventAt, undefined);
});

// Guards 11-25 21:07:48Z: an OTel staleness point (Flags 1, Value 0) on us-metal02 made 15 since-boot OOM kills read as 24 h kills.
test("every gauge read skips OTel staleness points", () => {
  for (const sql of [OOM_KILLS_QUERY, OOM_LAST_QUERY, oomSinceQuery("us-metal02", 3600), AIR_RUNNERS_QUERY, claudeUsableSql(0, 60_000)]) {
    assert.match(sql, /bitAnd\(Flags, 1\) = 0/);
  }
});

// Guards c249's sample size: agent factory's duty check flags a precheck whose output has no top-level n.
test("each light reads its sample size, and the runner read counts its series and fails with no row", () => {
  const metrics = { risks_firing: 0, air_runners_online: 8, oom_kills_24h: 0, orphan_processes: 2 };
  const n = { risks_firing: 14, air_runners_online: 9, oom_kills_24h: 0, orphan_processes: 61, cliproxy_forwards: 2 };
  assert.deepEqual(Object.keys(n).sort(), [...SAMPLE_KEYS].sort());
  assert.deepEqual(boxLights({ metrics, n, flagged: [] }).map(one => [one.label, one.value, one.color]), [
    ["infra risks with an alert firing", 0, "green"],
    ["M1 Air CI runners online", 8, "red"],
    ["OOM kills on the two metal boxes, 24 h", "not measured", "amber"],
    ["processes left by ended sessions on us-metal02", 2, "red"],
  ]);
  assert.equal(boxLights({ metrics: {}, n, flagged: [] }).every(one => one.color === "amber"), true);
  assert.match(AIR_RUNNERS_QUERY, /count\(\)\) AS series/);
  assert.deepEqual(airRunners({ value: 8, series: 9 }), { online: 8, series: 9 });
  assert.throws(() => airRunners(undefined), /no sample/);
});

// Guards 11-27: cu-clf-tunnel forwarded us-metal02's 127.0.0.1:18317 to prod CLIProxy, and a classifier spent about 1,340 ChatGPT credits in an hour past Vent.
test("a local ssh or socat forward to a prod or staging CLIProxy is flagged with its pid, and other forwards are not", () => {
  const ps = [
    "3099902 /usr/bin/ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 18317:10.81.0.19:8317 us-metal01",
    "4100 ssh -fN -L127.0.0.1:28317:staging-cliproxy:8317 us-metal01",
    "4200 socat TCP-LISTEN:18318,fork TCP:10.82.0.7:8317",
    "4300 /usr/bin/ssh -N -L 6793:127.0.0.1:6793 us-metal01",
    "4400 python clf/country_judge.py --model gpt-6.1-sol",
  ].join("\n");
  const lines = cliproxyForwards(ps, "us-metal02", 0);
  assert.deepEqual(lines.map(line => line.excerpt.split(":")[0]), ["us-metal02 pid 3099902", "us-metal02 pid 4100", "us-metal02 pid 4200"]);
  assert.ok(lines.every(line => line.kind === "cliproxy_forward"));
});
