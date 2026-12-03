// Guards the d3 false repeat of 10-18: audit 13533 (10-16 05:08Z) raised census rates, said "no box stop since 00:40Z", and read as an F2 repeat 48 h later.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { type DutyRunRecord, judge, parseDutyInput } from "../src/shared/chat-duties.ts";
import { metricStreaks } from "../src/shared/duty-streak.ts";
import { type AuditRow, type Deploy, type Fault, type HandData, type RefState, auditSql, classifyConfig, classifyEvent, groupEvents, designOnProd, gitDeclaredCaps, gitReleaseHolds, markDeclared, parseControlDefaults, groupAudit, handExecs, experimentExecs, filedAfter, isSessionProcess, nextState, startedByTest, hostWriters, oneOffs, parseBox, parseRegistry, releaseAt, report, withFillActors, WRITES, HOST_WRITES } from "../scripts/duties/hand-fixes.ts";

const DIR = join(import.meta.dirname, "..", "scripts", "duties");
const AT = Date.parse("2026-10-16T05:08:27Z");
const REASON = "Climb for p71: 160 gave 5,400-5,850 census ok/min (03:15-04:45Z) against 4,550-4,900 at 128, TikTok Shop -2%, engage -5%, writer lag under line, " +
  "no box stop since 00:40Z. cc 160 -> 192, new 13500 -> 16000; judged at about 05:40Z on all lanes' good results per hour. Go 2026-10-16 05:08Z.";
const rows = (ts: number): AuditRow[] => [13533, 13534].map((id, index) => ({ id, ts, actor: "api-key", source: "ops-api", reason: REASON,
  key: index ? "instagram_census.new_per_minute" : "instagram_census.crawl_concurrency" }));
const registry = async () => parseRegistry(JSON.parse(await readFile(join(DIR, "hand-fixes.faults.json"), "utf8")));
const refs = (): Map<string, RefState> => new Map([["01a115e2-9544-7204-b8db-8ce4d5319048/p173", { kind: "step", status: "done" }],
  ["01a115e2-9544-7204-b8db-8ce4d5319048/p170", { kind: "step", status: "doing" }]]);
// Prod ran a8f85b420699 from 10-15 10:24:30Z, and it holds F2's box stop commit 98c14dbd1a (checked with gitReleaseHolds on 10-18).
const data = async (now: number, prod: AuditRow[]): Promise<HandData> => ({ now, registry: await registry(), refs: refs(), audit: { prod, staging: [] }, events: {}, errors: [],
  deploys: [{ at: Date.parse("2026-10-15T10:24:30Z"), release: "a8f85b420699" }], held: new Map([["a8f85b420699", new Set(["commit:98c14dbd1a"])]]) });
const metrics = async (now: number) => parseDutyInput(JSON.parse(await readFile(join(DIR, "hand-fixes.duty.json"), "utf8")), "d", now).metrics;

test("audit 13533 is a census cap step of F31, since a guard named in the prose does not beat the keys", async () => {
  const [fix] = groupAudit("prod", rows(AT));
  const verdict = classifyConfig(fix!, await registry());
  assert.equal(verdict.kind === "fault" && verdict.fault.id, "F31");
  const now = AT + 3_600_000;
  const output = report(await data(now, rows(AT)), await metrics(now));
  assert.equal(output.metrics.repeats_after_design, 0);
});

test("a guard's own tagged write from a session still counts as an F2 repeat, and the supervised box stop unit does not", async () => {
  const reg = await registry();
  const guard = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["pause.instagram_census"], text: "watch_proxy abort: transport 12% of 626 attempts" }, reg);
  assert.equal(guard.kind === "fault" && guard.fault.id, "F2");
  const watch = classifyConfig({ actor: "tiktok-shop-thread", writer: "ops-script", keys: ["pause.tiktok_shop"], text: "TikTok Shop prod watch --act: writer lag 1239" }, reg);
  assert.equal(watch.kind === "fault" && watch.fault.id, "F2");
  const unit = classifyConfig({ actor: "metal", writer: "metal-box-stop-loop", keys: ["pause.instagram_census"], text: "metal box stop: prod io pressure full avg300 9.85% >= 8" }, reg);
  assert.equal(unit.kind, "automatic");
  const now = AT + 3_600_000;
  const tagged = rows(AT).map(row => ({ ...row, reason: "watch_proxy abort: transport 12% of 626 attempts" }));
  assert.equal(report(await data(now, tagged), await metrics(now)).metrics.repeats_after_design, 1);
});

test("the 24 h metrics leave out a 48 h old fix and say so, and the read reaches 24 h back past the last run's mark", async () => {
  const now = AT + 48 * 3_600_000;
  const tagged = rows(AT).map(row => ({ ...row, reason: "watch_proxy abort: transport 12% of 626 attempts" }));
  const output = report(await data(now, tagged), await metrics(now));
  assert.equal(output.metrics.repeats_after_design, 0);
  assert.match(output.flagged!.find(slice => slice.kind === "hand_fixes")!.excerpt, /1 older changes since the last run are outside the 24 h metrics/);
  assert.match(auditSql(14021, now), /\(id > 14021 or ts >= to_timestamp\(\d+\)\) order by id$/);
});

// Prospect feature bro's d3 on 11-24: verify runs at 08:23Z, 08:24Z and 08:38Z read repeats_after_design 4, all four F31 writes of 00:06Z to
// 05:01Z, and the 08:38Z run's job brief asked for a new root-cause job because p379 "did not move it".
test("the 24 h counts give their window and newest fix, so three runs with no new repeat read as aging out, not stuck", async () => {
  const tagged = rows(AT).map(row => ({ ...row, reason: "watch_proxy abort: transport 12% of 626 attempts" }));
  const first = AT + 3_600_000;
  const output = report(await data(first, tagged), await metrics(first));
  assert.equal(output.metrics.repeats_after_design, 1);
  assert.equal(output.lastEventAt?.repeats_after_design, AT);
  assert.equal(output.windowMs?.repeats_after_design, 24 * 3_600_000);
  const fix = { step: "p379", job: "d3 GeoNode sizing as committed defaults", live: true };
  const runs: DutyRunRecord[] = [];
  for (const at of [first, first + 60_000, first + 15 * 60_000]) {
    const judged = judge(await metrics(at), report(await data(at, tagged), await metrics(at)));
    runs.unshift({ duty: "d3", at, slot: at, trigger: "verify", ms: 1, verdict: judged.verdict, metrics: judged.metrics, summary: judged.summary,
      fixes: { repeats_after_design: fix } } as DutyRunRecord);
  }
  const streak = metricStreaks(runs).find(entry => entry.key === "repeats_after_design")!;
  assert.equal(streak.misses, 3);
  assert.equal(streak.quietSince, AT);
  assert.equal(streak.stuck, false);
});

// Guards d3 p146: audits 13970, 13971 and 13994 (10-17 and 10-18) had no fault for 3 runs, and an undesigned write was gone by the next run.
const hand = (id: number, ts: number, key: string, reason: string): AuditRow => ({ id, ts, actor: "api-key", source: "ops-api", key, reason });

test("the canary and doc_id hand writes of 10-17 and 10-18 are F15 and F16, and a writer's named fault wins over the keys", async () => {
  const reg = await registry();
  const fault = (keys: string[], text: string) => { const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys, text }, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; };
  assert.equal(fault(["engage.canary_pct"], "check-in 22:45Z 10-17 (owner rule: always ~10% canary): raise the live canary cohort"), "F15");
  assert.equal(fault(["engage.canary_offset"], "d1 kill-cause job 03:2xZ 10-18: the 2,000-a-day canary killed 5"), "F15");
  assert.equal(fault(["doc_ids.refresh_enabled", "doc_id_profile_posts"], "watchlist last fixes: doc_id_profile_posts 28834890909485062"), "F16");
  assert.equal(fault(["pause.crawl"], "F16: the refresher wrote a dead id, so the crawl waits"), "F16");
  assert.equal(fault(["engage.canary_pct"], "F99: a fault nobody listed"), "undesigned");
  assert.equal(fault(["supply_hold.enabled"], "Crawler ops 06:0xZ (c72): supply hold root cause"), "F18");
  assert.equal(fault(["media.video_concurrency"], "instagram ingest backlog job, 07:40Z: step 16->48"), "F19");
  assert.equal(classifyConfig({ actor: "canary-roster", keys: ["engage.canary_roster"], text: "roster refill" }, reg).kind, "automatic");
});

// Guards the d3 reds of 10-18 16:4xZ: audits 14089, 14107, 14217, 14221 and 14235 read as 5 undesigned writes and 3 faults without a job.
test("the 10-18 throttle steps are F1, the deep backfill stop is F21, and the owner's dated pause.enrich order is exempt", async () => {
  const reg = await registry();
  const fault = (keys: string[], text: string) => { const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys, text }, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; };
  assert.equal(fault(["throttle.crawl_per_minute.instagram", "throttle.deep_crawl_per_minute.tiktok"], "c100 (owner 10-18 02:14Z: push GeoNode to 150 MB/s) supersedes the 09-11 spend pause"), "F1");
  assert.equal(fault(["deep_backfill.enabled"], "p625 stopgap (alerts-b-feeder, crawler prod alerts job, parent go): prod 43490e7e9f sweep_deep_backfill fills crawl_profile"), "F21");
  assert.equal(fault(["pause.enrich", "pause.enrich.owner", "pause.enrich.expires_at"], "pause.enrich owner decided: the owner's order of 2026-10-13: 'can we not enrich for now?' (For you todo t32)"), "exempt");
  assert.equal(fault(["pause.enrich"], "pause.enrich: the owner's order, as I read it"), "F42");
});

// Guards the d3 read of 10-27 01:30Z: three owner answers on For you todos (audits 16761, 16768, 16777) read as F14 and F1 repeats.
test("a write that cites the owner's answer on a todo is exempt, and a capacity raise that only names F1 stays F1", async () => {
  const reg = await registry();
  const fault = (keys: string[], text: string) => { const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys, text }, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; };
  assert.equal(fault(["media.mirror_kinds"], "media.fetch intake job (01a1769e): owner ruling on todo t61 at about 12:45Z 10-26, 'Keep only their links, like Instagram posts', relayed by Crawler VP."), "exempt");
  assert.equal(fault(["instagram_census.crawl_concurrency"], "Owner's fixed census cap (todo t67, c170): crawl_concurrency 64 per process."), "exempt");
  assert.equal(fault(["instagram_census.weekly_min_followers"], "p944/p683, owner rule on t65 (10-26): \"1k+ every month, 10K+ every week\""), "exempt");
  assert.equal(fault(["meta_ads.walker_sessions"], "F1: 7ddecf3eb live in p1014 (21:58Z): +20% sessions toward 25.7k advertiser walks an hour"), "F1");
  assert.equal(fault(["instagram_census.crawl_concurrency"], "raise census, the owner wants more reads"), "F31");
});

test("a hand write no fault covers is filed and counts as a fault without a job until the registry lists one for its key", async () => {
  const now = AT + 3_600_000;
  const first = await data(now, [hand(20001, AT, "lane.new_knob", "raise the new knob")]);
  const base = report({ ...first, audit: { prod: [], staging: [] } }, await metrics(now)).metrics.faults_without_job!;
  const one = report(first, await metrics(now));
  assert.equal(one.metrics.undesigned_hand_fixes, 1);
  assert.equal(one.metrics.faults_without_job, base + 1);
  const state = nextState({}, first);
  assert.deepEqual(state.filed!.map(entry => entry.keys), [["lane.new_knob"]]);
  const later = now + 3_600_000;
  const second = { ...await data(later, [hand(20002, AT + 7_200_000, "lane.new_knob", "again")]), filed: state.filed ?? [] };
  const two = report(second, await metrics(later));
  assert.equal(two.metrics.undesigned_hand_fixes, 0);
  assert.equal(two.metrics.faults_without_job, base + 1);
  assert.equal(nextState(state, second).filed!.length, 1);
  const listed = { ...second, registry: { ...second.registry!, faults: [...second.registry!.faults, { id: "F99", title: "new knob", designs: ["p1"], owner: "t", match: { config_key_prefixes: ["lane."] } }] } };
  assert.deepEqual(nextState(state, listed).filed, []);
  assert.equal(report(listed, await metrics(later)).metrics.faults_without_job, base + 1);
  const exempted = { ...second, registry: { ...second.registry!, exempt: { ...second.registry!.exempt, config_reason_regex: "^raise the new knob$" } } };
  assert.deepEqual(nextState(state, exempted).filed, []);
});

// Guards d3 p145: the 05:21Z run of 10-18 counted 13 execs in virev-prod-crawler-worker; 12 were /tmp lane scripts (F17) and 1 the declared B2 inventory unit.
test("the prod B2 inventory exec is its declared unit, and the hand-run lane writers and crawlers are F17", async () => {
  const reg = await registry();
  const exec = (command: string) => ({ container: "virev-prod-crawler-worker", service: "crawler-worker", running: true, command });
  const script = (name: string) => exec(`sh -c dotenvx-start.sh /app/apps/crawler-v3/.venv/bin/python /tmp/${name}.py >> /tmp/${name}.1.log 2>&1`);
  const inventory = exec('sh -c cd /app/apps/crawler-v3 && exec nice -n 10 dotenvx run -q -f "$DOTENV_FILE" -- .venv/bin/python -c "$0" "$@" ' +
    '#!/usr/bin/env python3\n"""Daily B2 version inventory for ONE bucket, with a per-part checkpoint so a run resumes.');
  const lanes = ["cw_extra_writer", "mw_extra_writer", "tts_extra_crawler"].map(script);
  assert.deepEqual(handExecs([inventory, ...lanes], reg.exempt.box_exec_regex), lanes);
  const f17 = reg.faults.find(fault => fault.id === "F17")!;
  assert.ok(lanes.every(lane => new RegExp(f17.match.box_exec_regex!).test(lane.command)));
  assert.ok(f17.designs.includes("01a11bd7-072f-7591-ad1d-f123c276cde5/p145"));
});

// The d3 read at 01:10Z on 10-21: the crawler prod read-backs' ro.py counted as 2 writers because it names /ops/controls, though it only
// sends GET there and POSTs Grafana ds/query reads. The lines below are ro.py's own.
test("a script that only reads /ops/controls is not a writer; a POST, PUT or PATCH there is", () => {
  const ro = [
    '"""Crawler controls go through GET /ops/controls on the crawler API."""',
    "def http(method, url, headers, body=None):",
    "    req = urllib.request.Request(url, data=data, method=method,",
    '    status, res = http("POST", GRAFANA, {"authorization": f"Bearer {secret(\'GRAFANA_AGENT_TOKEN\')}"},',
    '                       {"queries": [{"refId": "A", **query}], "from": str(now - 3600_000), "to": str(now)})',
    "def ops(env, method, path, body=None, tier=None):",
    '    return http(method, f"{host}/ops{path}", headers, body)',
    '    status, d = ops(env, "GET", "/controls")',
    '        raise SystemExit(f"/ops/controls {env}: HTTP {status}")',
  ].join("\n");
  assert.equal(WRITES.test(ro), false);
  assert.equal(HOST_WRITES.test(ro), false);
  for (const write of [
    'r = requests.post(f"{API}/ops/controls", headers=H, json={"values": {"proxy.connect_racers": v}, "reason": why}, timeout=60)',
    'r = httpx.patch(\n    f"{API}/ops/config", json=body)',
    "curl -s -X POST -H @key https://crawler.virev.ai/ops/controls -d @body.json",
    'status, d = ops(env, "POST", "/controls", {"values": v})',
    'urllib.request.Request(f"{API}/ops/controls", data=b, method="PUT")',
  ]) assert.equal(WRITES.test(`${ro}\n${write}`), true, write);
});

// The d3 read at 14:40Z on 10-20: a read-only stdin script with arguments counted as the one hand writer left.
test("a stdin script with arguments is a session tool, not a hand-run exec", () => {
  const exec = (command: string) => ({ container: "virev-prod-crawler-worker", service: "crawler-worker", running: true, command, lasted: true });
  const reads = [exec("dotenvx-start.sh .venv/bin/python - 2026-10-20T14:06:00+00:00/2026-10-20T14:14:00+00:00"), exec("dotenvx-start.sh .venv/bin/python -"),
    exec("bash -s"), exec("/bin/sh -s x")];
  const writer = exec("sh -c dotenvx-start.sh /app/apps/crawler-v3/.venv/bin/python /tmp/mw_extra_writer.py >> /tmp/mw_extra_writer.1.log 2>&1");
  const flagged = exec("/app/apps/crawler-v3/.venv/bin/python -m src.run.run tiktok-shop-writer");
  assert.deepEqual(handExecs([...reads, writer, flagged]), [writer, flagged]);
});

// Guards the d3 run after promote 12 on 10-18: the CI reds job's gate script copy read as 3 session writers, and an exited container as a hand-run one.
test("a CI gate or test script in a session folder and an exited container are not hand-run processes", () => {
  const session = "/home/sieun/Documents/Github/auto-sns-agent/apps/llm-wiki/content/sessions/2026/10/18";
  assert.equal(isSessionProcess(`bash ${session}/2110-verify-dev-39124241540-reds/data/metal/tree/apps/infra/metal/gates/ci-multirev-forward-tests.sh`), false);
  assert.equal(isSessionProcess(`python3 ${session}/0900-x/data/test_controls.py`), false);
  assert.equal(isSessionProcess(`node ${session}/0900-x/data/watch.test.mjs`), false);
  assert.equal(isSessionProcess(`python3 ${session}/0900-x/data/watch_proxy.py --act`), true);
  // 21:04Z on 10-18 the census guard read as 2 writers, its python and the /usr/bin/sh -c that started it.
  assert.equal(isSessionProcess(`/usr/bin/sh -c python ${session}/1934-x/data/profile_guard.py x.log > x.out 2>&1`), false);
  // 13:10Z on 10-20 three prod writers under ~/work ran as systemd-run units and read as 0.
  assert.equal(isSessionProcess("/home/sieun/.prime/agent/kernel-venv/bin/python /home/sieun/work/geonode-port-drop/racers_guard.py /home/sieun/work/geonode-port-drop/racers_guard.log"), true);
  assert.equal(isSessionProcess("python3 /home/sieun/scratch/01a1/rig/watch.py"), true);
  assert.equal(isSessionProcess("/usr/bin/sh -c python /home/sieun/work/census-canary/hold_renew.py x.log > x.out 2>&1"), false);
  const left = oneOffs([{ name: "posts-backfill-handrun", status: "exited", service: "" }, { name: "virev-prod-remote-gw", status: "running", service: "" },
    { name: "virev-prod-crawler-worker", status: "running", service: "crawler-worker" }], Date.parse("2026-10-18T16:00:00Z"));
  assert.deepEqual(left.map(container => container.name), ["virev-prod-remote-gw"]);
});

// The d3 run at 16:17Z on 10-18: every deploy left virev-prod-copy-oneoff stopped and its owner restarted it by hand. The d3 run at 01:30Z
// on 11-05 counted two follow_release lane-drop one-offs past their expires_at that converge keeps, while no one-off came back after a reboot.
test("a one-off counts unless it has a restart policy, follows the release or is before its expires_at, and its tier's boot relaunch is enabled", () => {
  const now = Date.parse("2026-10-18T16:17:55Z");
  const box = (boot: string) => parseBox([
    `B\tprod\t${boot}`,
    "B\tstaging\tdisabled|script",
    "C\tvirev-prod-copy-oneoff\trunning|||true|1792348746|on-failure",
    "C\tvirev-prod-old-oneoff\trunning|||true|1792340000|on-failure",
    "C\tvirev-prod-lane-drop-oneoff\trunning|||true|1792340000|on-failure|virev-prod,|||true",
    "C\tvirev-prod-norestart-oneoff\trunning|||true|1792348746|no",
    "C\tvirev-staging-copy-oneoff\trunning|||true|1792348746|on-failure",
    "C\tposts-backfill-handrun\trunning|||||no",
    "C\tvirev-prod-remote-gw\trunning|remote-gw||||unless-stopped",
  ].join("\n")).containers;
  const containers = box("enabled|script");
  assert.deepEqual(containers[0], { name: "virev-prod-copy-oneoff", status: "running", service: "", oneoff: { expiresAt: 1792348746, restart: "on-failure", followRelease: false, bootRelaunch: true } });
  assert.deepEqual(oneOffs(containers, now).map(container => container.name),
    ["virev-prod-old-oneoff", "virev-prod-norestart-oneoff", "virev-staging-copy-oneoff", "posts-backfill-handrun"]);
  assert.deepEqual(oneOffs(box("enabled|"), now).map(container => container.name),
    ["virev-prod-copy-oneoff", "virev-prod-old-oneoff", "virev-prod-lane-drop-oneoff", "virev-prod-norestart-oneoff", "virev-staging-copy-oneoff", "posts-backfill-handrun"]);
});

// The d3 run at 17:2xZ on 10-18 read 18 while us-metal01 also ran 7 loops that ssh sessions had left behind, which the docker exec read never
// saw: the census, Meta Ads and TikTok Shop watchers that start the /tmp writers again after a restart, and two Meta Ads walk UPDATE loops.
test("a box process an ssh session left behind counts when its script writes, and a read-only probe does not", () => {
  const line = (pid: number, command: string, text: string) => `H\t${pid}\t${Buffer.from(JSON.stringify({ command, text })).toString("base64")}`;
  const { hosts } = parseBox([
    line(433386, "/bin/bash /root/meta-ads-ops/defer_future_windows_loop.sh", "psql -c \"UPDATE meta_ads_walks SET next_run_at = now()\""),
    line(3577784, "/bin/bash /root/census-writer-ops/census_writers_watch.sh", "docker exec -d -w /app virev-prod-crawler-worker sh -c python /tmp/cw_extra_writer.py"),
    line(1589822, "bash /root/ig-census-bio-seed-20261018.sh", "urllib.request.Request(\"http://127.0.0.1:8787/ops/census/instagram/seed\")"),
    line(1636679, "bash apiprobe.sh 60", "curl -s http://127.0.0.1:8787/health"),
  ].join("\n"));
  assert.equal(hosts.length, 4);
  assert.deepEqual(hostWriters(hosts).map(host => host.pid), [433386, 3577784, 1589822]);
  // 10-19 17:28Z: the staging deploy that CI runs as virev-deploy-staging is the deploy path, not a hand loop.
  const deploy = parseBox(line(2789780, `/usr/bin/bash /srv/staging/releases/${"0".repeat(40)}/apps/infra/metal/deploy.sh staging x`, "docker exec -d x; pkill y")).hosts;
  assert.deepEqual(hostWriters(deploy), []);
  // 11-21: a research-api service deploy runs the live release's deploy.sh under /srv/staging/current.
  const service = parseBox(line(533634, "/usr/bin/bash /srv/staging/current/apps/infra/metal/deploy.sh staging --research research=ghcr.io/x@sha256:y", "docker exec -d x; pkill y")).hosts;
  assert.deepEqual(hostWriters(service), []);
});

// Guards the d3 run of 10-18 17:18Z: F18 had no done_at, so its done step p146 dated the design from the start and audit 14032 (06:04Z, off
// "until land 38 is on prod") read as a repeat, though e0d09f5a42 reached prod only at 12:31:13Z in 43490e7e9f (promote 12).
const F18_REFS = (): Map<string, RefState> => new Map([["01a11bd7-072f-7591-ad1d-f123c276cde5/p146", { kind: "step", status: "done" }],
  ["01a115e2-9544-7204-b8db-8ce4d5319048/p700", { kind: "step", status: "done" }], ["commit:e0d09f5a42", { kind: "git", exists: true }], ["commit:0123456789", { kind: "git", exists: true }]]);
const DEPLOYS: Deploy[] = [{ at: Date.parse("2026-10-15T10:24:30Z"), release: "a8f85b420699" }, { at: Date.parse("2026-10-18T12:31:13Z"), release: "43490e7e9f94" }];
const SUPPLY = [hand(14032, Date.parse("2026-10-18T06:04:20Z"), "supply_hold.enabled", "Crawler ops 06:0xZ (c72): Off until land 38 is on prod."),
  hand(14098, Date.parse("2026-10-18T12:33:34Z"), "supply_hold.enabled", "Crawler ops 12:3xZ: land 38 on prod since 12:31:13Z. supply_hold.enabled false -> true.")];
const f18 = async (change: Partial<Fault>, extra: Partial<HandData> = {}): Promise<HandData> => {
  const reg = await registry();
  const undated = ({ done_at: _, ...fault }: Fault): Fault => fault;
  const faults = reg.faults.map(fault => fault.id === "F18" ? { ...undated(fault), ...change } : fault);
  return { now: Date.parse("2026-10-18T17:18:11Z"), registry: { ...reg, faults }, refs: F18_REFS(), audit: { prod: SUPPLY, staging: [] }, events: {}, errors: [], ...extra };
};
const HELD = new Map([["a8f85b420699", new Set<string>()], ["43490e7e9f94", new Set(["commit:e0d09f5a42"])]]);

test("a commit design ships when prod first runs a release that holds it: audit 14032 before it is no repeat, audit 14098 after it is one", async () => {
  const data = await f18({ designs: ["01a11bd7-072f-7591-ad1d-f123c276cde5/p146", "commit:e0d09f5a42"] }, { deploys: DEPLOYS, held: HELD });
  const output = report(data, await metrics(data.now));
  assert.equal(output.metrics.repeats_after_design, 1);
  assert.deepEqual(output.flagged!.filter(slice => slice.kind === "repeat").map(slice => /audit (\d+)/.exec(slice.excerpt)![1]), ["14098"]);
  const fault = data.registry!.faults.find(item => item.id === "F18")!;
  assert.equal(designOnProd(fault, SUPPLY[0]!.ts, DEPLOYS, HELD), "not_live");
  assert.equal(designOnProd(fault, SUPPLY[1]!.ts, DEPLOYS, HELD), "live");
  const restore = classifyConfig({ actor: "rate-controller", writer: "hold-expiry", keys: ["supply_hold.enabled"], text: "guard off ended: supply_hold.enabled" }, data.registry!);
  assert.equal(restore.kind, "automatic");
});

test("a design commit that no prod release holds yet makes no repeat and is flagged as not on prod", async () => {
  const data = await f18({ designs: ["01a11bd7-072f-7591-ad1d-f123c276cde5/p146", "commit:e0d09f5a42", "commit:0123456789"] }, { deploys: DEPLOYS, held: HELD });
  const output = report(data, await metrics(data.now));
  assert.equal(output.metrics.repeats_after_design, 0);
  const line = output.flagged!.find(slice => slice.kind === "design_not_on_prod")!.excerpt;
  assert.match(line, /F18 commit:0123456789(;|$)/, "names only the commit the release lacks, so a long design list leaves room for the next fault (11-26, F15)");
});

test("with no deploy read a commit design falls back to done_at, and with no done_at either repeats_after_design is a miss", async () => {
  const designs = ["01a11bd7-072f-7591-ad1d-f123c276cde5/p146", "commit:e0d09f5a42"];
  const blind = await f18({ designs });
  const missed = report(blind, await metrics(blind.now));
  assert.ok(missed.metrics.repeats_after_design! > 0 && missed.flagged!.some(slice => slice.kind === "unmeasured"));
  assert.match(missed.flagged!.find(slice => slice.kind === "source_error")!.excerpt, /^prod deploys: F18 /);
  const dated = await f18({ designs, done_at: "2026-10-18T12:31:13Z" });
  assert.equal(report(dated, await metrics(dated.now)).metrics.repeats_after_design, 1);
});

test("the box read lists each ok prod deploy from deploy.log, and a release holds a commit below any commit with the tree of one in its history, or one a held Replayed-From or Crawler-Cut-Pick trailer names", async () => {
  const { deploys } = parseBox(["D\t2026-10-15T10:24:30Z\ta8f85b420699", "D\t2026-10-18T12:31:13Z\t43490e7e9f94", "D\tnot-a-time\tabc"].join("\n"));
  assert.deepEqual(deploys, DEPLOYS);
  assert.equal(releaseAt(DEPLOYS, Date.parse("2026-10-18T12:31:12Z"))!.release, "a8f85b420699");
  const object = "0b".repeat(20), picked = "c1".repeat(20), pinned = "9a".repeat(20), other = "d2".repeat(20);
  // Prod's line is lands and crawler cuts: land 38 has the tree of the dev tip `pin`, as land 38 (43490e7e9f) had d2119eae32's. Cut p2034
  // (b3a40bbe11) sits on a cut and a land, so it holds what that land's dev tip holds. F2's 98c14dbd1a sits on dev/release-pin-16, which no later
  // dev tip descends from, and land 37 has that pin's tree.
  const graph: Record<string, { parents: string[]; tree: string; body?: string }> = {
    land37: { parents: [], tree: "T37" }, land38: { parents: ["land37"], tree: "T38" },
    cut1: { parents: ["land38"], tree: "TC1", body: `crawler cut\n\nCrawler-Cut-Pick: ${picked}\n` }, cut2: { parents: ["cut1"], tree: "TC2" },
    e0d09f5a42: { parents: [], tree: "TE" }, replay: { parents: ["e0d09f5a42"], tree: "TR", body: `fix: x\n\nReplayed-From: ${object}\n` },
    pin: { parents: ["replay"], tree: "T38" }, [pinned]: { parents: [], tree: "TP" }, pin16: { parents: [pinned], tree: "T37" },
    [other]: { parents: [], tree: "TX" },
  };
  const below = (heads: string[]) => { const seen = new Set<string>(); const walk = (sha: string): void => { if (!seen.has(sha)) { seen.add(sha); graph[sha]!.parents.forEach(walk); } }; heads.forEach(walk); return [...seen]; };
  const calls: string[] = [];
  const git = async (args: string[]): Promise<string> => {
    calls.push(args.join(" "));
    const [command, first] = args;
    if (command === "rev-parse") return `${args[2]!.split("^")[0]}\n`;
    if (command === "rev-list") return `${below(args.slice(1)).join("\n")}\n`;
    if (command === "log" && first === "--all" && args[2] === "--format=%H %T") return Object.entries(graph).map(([sha, node]) => `${sha} ${node.tree}\n`).join("");
    if (command === "log" && first === "--all") return Object.entries(graph).filter(([, node]) => node.body).map(([sha, node]) => `\0${sha}\n${node.body}`).join("");
    if (command === "log" && first === "--format=%T") return below([args[2]!]).map(sha => `${graph[sha]!.tree}\n`).join("");
    if (command === "log" && first === "--format=%B") return below([args[2]!]).map(sha => graph[sha]!.body ?? "\n").join("");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
  const holds = gitReleaseHolds(git);
  assert.equal(await holds("land38", "e0d09f5a42"), true);
  assert.equal(await holds("land38", object), true);
  assert.equal(await holds("land38", pinned), true);
  assert.equal(await holds("land38", picked), false);
  assert.equal(await holds("land38", other), false);
  assert.equal(await holds("cut2", "e0d09f5a42"), true);
  assert.equal(await holds("cut2", object), true);
  assert.equal(await holds("cut2", picked), true);
  assert.equal(await holds("cut2", pinned), true);
  assert.equal(await holds("cut2", other), false);
  // A few git calls per release and per run: a rev-list and a message log per pinned tip were 53 s of a 90 s run on 11-24.
  const before = calls.length;
  assert.equal(await holds("land38", other), false);
  assert.equal(calls.length, before);
  assert.equal(calls.filter(call => call.startsWith("log --all")).length, 2);
});

// Guards the d3 read of 10-19 15:35Z: the Crawler VP closed F1's p170 at 15:15Z, and repeats_after_design read 588, every F1 row of the day
// before it, 544 of them the prod lane rate controller's own writes.
const P170 = "01a115e2-9544-7204-b8db-8ce4d5319048/p170";
const CLOSED = Date.parse("2026-10-19T15:15:00Z");
const controller = (id: number, ts: number): AuditRow => ({ id, ts, actor: "rate-controller", source: "rate-controller", key: "tiktok_shop.crawl_concurrency",
  reason: "tiktok_shop climb: tiktok_shop.crawl_concurrency 320 -> 384" });

test("the lane rate controller's writes are F1's design at work, not hand fixes", async () => {
  assert.equal(classifyConfig(groupAudit("prod", [controller(14850, CLOSED + 60_000)])[0]!, await registry()).kind, "automatic");
});

// The crawler API's control trial sweep (auto-sns-agent df6e089e6) steps an A/B by itself, so its arm writes are design, not hand fixes.
test("a control trial's arm writes by the API's trial sweep are automatic", async () => {
  const arm: AuditRow = { id: 18900, ts: Date.parse("2026-10-31T03:00:00Z"), actor: "control-trial", source: "control-trial", key: "proxy.census_answer_cap_ms",
    reason: "control trial block 2 of 4: proxy.census_answer_cap_ms=4000; cap A/B (by d2 job)" };
  assert.equal(classifyConfig(groupAudit("prod", [arm])[0]!, await registry()).kind, "automatic");
  // Its start is one operator decision, like a named A/B: staging audit 17729 on 10-31 was filed as a fault without a job.
  const start: AuditRow = { ...arm, id: 17729, actor: "api-key", key: "control.trials", reason: "control trial start, block 1 of 2: proxy.census_answer_cap_ms=7000; d3 p277 staging check" };
  assert.equal(classifyConfig(groupAudit("staging", [start])[0]!, await registry()).kind, "exempt");
  assert.equal(classifyConfig({ actor: "", keys: ["control.trials"], text: "control trial stopped: proxy.census_answer_cap_ms back to its tier default; done" }, await registry()).kind, "exempt");
});

// Staging audit 17801 on 10-31 raised enrich.llm_daily_limit by hand and filed a fault without a job until F35 listed it (design 5336ca115).
test("a hand write of enrich.llm_daily_limit is fault F35", async () => {
  const raise: AuditRow = { id: 17801, ts: Date.parse("2026-10-31T05:01:00Z"), actor: "api-key", source: "ops-api", key: "enrich.llm_daily_limit",
    reason: "Crawler ops / enrich quota job: staging enrichment spends bought Codex credits" };
  const verdict = classifyConfig(groupAudit("staging", [raise])[0]!, await registry());
  assert.equal(verdict.kind === "fault" ? verdict.fault.id : verdict.kind, "F35");
});

// On 11-03 d3 read deploy.sh's own pause.sync migration hold (staging audit 19456) as a hand fix, and the box owner's hand holds matched no fault (prod 20926).
test("deploy.sh's migration hold of pause.sync is the deploy path, and a hand hold or write-off of it is fault F36", async () => {
  const hold: AuditRow = { id: 19456, ts: Date.parse("2026-11-02T19:25:35Z"), actor: "api-key", source: "ops-api", key: "pause.sync",
    reason: "deploy.sh de2e1167ff04: the projection holds while the migration 0244_media_probe_contract -> 0247_ig_content_pinned_recent runs" };
  assert.equal(classifyConfig(groupAudit("staging", [hold])[0]!, await registry()).kind, "exempt");
  const byHand: AuditRow = { ...hold, id: 20926, reason: "metal box owner: clear instagram_content lock holders for the 0242-0244 migrate (promote retry)" };
  const verdict = classifyConfig(groupAudit("prod", [byHand])[0]!, await registry());
  assert.equal(verdict.kind === "fault" ? verdict.fault.id : verdict.kind, "F36");
});

// On 11-17 d3 read 9 hand box binds (prod audit 37892 and on, actor engage_box_bind) as undesigned hand fixes with no fault.
test("a hand bind of engage accounts to a box address is fault F38, and the box keeper's bind is the product's own", async () => {
  const bind: AuditRow = { id: 37892, ts: Date.parse("2026-11-16T05:09:00Z"), actor: "engage_box_bind", source: "ops-cli", key: "proxy_endpoints.box",
    reason: "p35 collabs from the box" };
  const verdict = classifyConfig(groupAudit("prod", [bind])[0]!, await registry());
  assert.equal(verdict.kind === "fault" ? verdict.fault.id : verdict.kind, "F38");
  const kept = classifyConfig(groupAudit("prod", [{ ...bind, actor: "box-keeper", source: "engage-session-renewal", reason: "box keeper: 64.34.205.244 held 7 of engage.box_accounts_per_address 8" }])[0]!, await registry());
  assert.equal(kept.kind, "automatic");
});

// On 11-20 d3 read 5 hand writes under 3 keys as undesigned (Prospect feature bro p362 and p363).
test("the batch rules switch is F39, a hand rebind off a refused exit is F40, and the box keeper's per-address count is an operator cap", async () => {
  const reg = await registry();
  const at = Date.parse("2026-11-19T15:50:00Z");
  const batch: AuditRow = { id: 41769, ts: at, actor: "api-key", source: "ops-api", key: "enrich.column_batch_rules",
    reason: "p1179: one Jev call per creator for all of a campaign's profile rules; jev-batch-replay matched batched answers to one-rule answers" };
  const first: AuditRow = { id: 42070, ts: at, actor: "api-key", source: "ops-api", key: "engage.box_bind_first",
    reason: "Bind prod engage 206 (@caiyiting8674), the chrome extension d1 DM sender, to a box address" };
  const count: AuditRow = { id: 42159, ts: at, actor: "api-key", source: "ops-api", key: "engage.box_accounts_per_address",
    reason: "Launch VP 11-20: hold 8 per address until a per-address measurement shows L21 does not hold for box addresses" };
  const id = (row: AuditRow) => { const verdict = classifyConfig(groupAudit("prod", [row])[0]!, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; };
  assert.deepEqual([id(batch), id(first), id(count)], ["F39", "F40", "exempt"]);
});

// F1 as it stood on 10-19, designed by p170 alone, before later designs (p235, p246 and their commits) joined it.
const asOf1019 = async () => { const reg = await registry(); return { ...reg, faults: reg.faults.map(fault => fault.id === "F1" ? { ...fault, designs: [P170] } : fault) }; };

test("a closed step-only fault with no done_at counts no hand fix from before the run that first read its steps done", async () => {
  const reg = await asOf1019();
  const undated = { ...reg, faults: reg.faults.map(({ done_at: _, ...fault }) => fault) };
  const closed = new Map([...refs(), [P170, { kind: "step", status: "done" } as RefState]]);
  const before = hand(14858, CLOSED - 3_600_000, "instagram_census.history_per_minute", "Load-shed test, step 1 of 3");
  const first = { ...(await data(CLOSED + 600_000, [before])), registry: undated, refs: closed };
  assert.equal(report(first, await metrics(first.now)).metrics.repeats_after_design, 0);
  const seen = nextState({}, first).doneSeen!;
  assert.equal(seen.F1, first.now);
  const later = hand(14867, first.now + 600_000, "instagram_census.history_per_minute", "Load-shed test, step 3 of 3");
  const second = { ...first, now: first.now + 1_200_000, audit: { prod: [before, later], staging: [] }, doneSeen: seen };
  assert.equal(report(second, await metrics(second.now)).metrics.repeats_after_design, 1);
});

test("F1 is dated by p170's close, so only the hand writes after 15:15Z on 10-19 are repeats", async () => {
  const closed = new Map([...refs(), [P170, { kind: "step", status: "done" } as RefState]]);
  const now = CLOSED + 1_800_000;
  const prod = [hand(14858, CLOSED - 600_000, "instagram_census.history_per_minute", "Load-shed test, step 1 of 3"),
    hand(14867, CLOSED + 900_000, "instagram_census.history_per_minute", "Load-shed test, step 3 of 3"), controller(14870, CLOSED + 1_000_000)];
  assert.equal(report({ ...(await data(now, prod)), registry: await asOf1019(), refs: closed }, await metrics(now)).metrics.repeats_after_design, 1);
});

// 10-19 15:59Z: tblspc-bench, p438-sig-new and p438-sig-head ran on the default bridge, where no prod or staging store resolves, and
// counted as 3 hand-run containers plus 1 psql exec. A container on virev-prod still counts.
test("a container or exec on no prod or staging network is not a hand-run writer", () => {
  const { containers, execs } = parseBox([
    "C\ttblspc-bench\trunning|||||no|bridge,",
    "C\tvirev-prod-tiktok-signer-hand-1\trunning|||||unless-stopped|virev-prod,",
    "C\told-read\trunning|||||no",
    `E\ttblspc-bench\t${JSON.stringify({ Running: true, ProcessConfig: { entrypoint: "psql", arguments: ["-c", "alter table t"] } })}`,
  ].join("\n"));
  assert.deepEqual(oneOffs(containers, Date.parse("2026-10-19T16:00:00Z")).map(container => container.name), ["virev-prod-tiktok-signer-hand-1", "old-read"]);
  assert.deepEqual(handExecs(execs), []);
});

test("a --rm helper of komodo-periphery's own image is Komodo's call, while a --rm container of another image still counts (d3 11-23)", () => {
  const { containers } = parseBox([
    "C\tkomodo-periphery\trunning|periphery||||unless-stopped|bridge,|ghcr.io/moghtech/komodo-periphery:2.3.4|2026-11-22T00:00:00Z||sha256:fb4b|false",
    "C\thardcore_saha\trunning||||||host,|sha256:fb4b|2026-11-23T06:51:57Z||sha256:fb4b|true",
    "C\thand_run\trunning||||||virev-prod,|ghcr.io/x/crawler@sha256:aa|2026-11-23T06:51:57Z||sha256:cc|true",
  ].join("\n"));
  assert.deepEqual(oneOffs(containers, Date.parse("2026-11-23T07:00:00Z")).map(container => container.name), ["hand_run"]);
});

test("an obs hook's ansible runner counts only while a Komodo helper runs (d3 11-28 18:45Z, thirsty_mcnulty)", () => {
  const runner = "ghcr.io/astral-sh/uv:0.9.30-python3.12-bookworm-slim@sha256:e5b6";
  const periphery = "C\tkomodo-periphery\trunning|periphery||||unless-stopped|bridge,|ghcr.io/moghtech/komodo-periphery:2.3.4|2026-11-22T00:00:00Z||sha256:fb4b|false";
  const helper = "C\tmagical_hopper\trunning||||||host,|sha256:fb4b|2026-11-28T18:44:30Z||sha256:fb4b|true";
  const uv = `C\tthirsty_mcnulty\trunning||||||host,|${runner}|2026-11-28T18:45:04Z||sha256:e5b6|true`;
  const now = Date.parse("2026-11-28T18:45:27Z");
  const names = (lines: string[]) => oneOffs(parseBox(lines.join("\n")).containers, now, runner).map(container => container.name);
  assert.deepEqual(names([periphery, helper, uv]), []);
  assert.deepEqual(names([periphery, uv]), ["thirsty_mcnulty"]);
});

// 10-19 19:50Z: a one-shot read-only ClickHouse query run through docker exec in crawler-api counted as a hand writer. An exec counts only
// when it still runs at the read's second sample; a read with no second sample counts every running exec, as before.
test("an exec gone by the second sample is not a hand-run writer; one that lasts is", () => {
  const exec = (id: string, script: string) => `E\tvirev-prod-crawler-api\t${JSON.stringify({ ID: id, Running: true, ProcessConfig: { entrypoint: "python", arguments: [script] } })}`;
  const lines = ["C\tvirev-prod-crawler-api\trunning|crawler-api|e1 e2 ||||virev-prod,", exec("e1", "/tmp/er_er_57ced8.py"), exec("e2", "/tmp/cw_extra_writer.py")];
  assert.deepEqual(handExecs(parseBox([...lines, "R\tvirev-prod-crawler-api\te2 "].join("\n")).execs).map(item => item.command), ["python /tmp/cw_extra_writer.py"]);
  assert.equal(handExecs(parseBox(lines.join("\n")).execs).length, 2);
});

// Guards the d3 run of 10-19 16:19Z: staging audit 14348 emptied the staging hand rows so the tier defaults applied, and read as an F1 repeat.
test("a change that only empties hand rows hands the keys back to their defaults, and an emptied pause row still counts", async () => {
  const reg = await registry();
  const reason = "p111 (crawler prod read-backs): empty the staging hand rows so the staging tier defaults (settings.py _STAGING_CONTROL_DEFAULTS) apply";
  const row = (id: number, key: string, cleared: boolean): AuditRow => ({ id, ts: AT, actor: "api-key", source: "ops-api", reason, key, cleared });
  const emptied = groupAudit("staging", [row(14348, "instagram_census.new_per_minute", true), row(14355, "tiktok_shop.product_per_minute", true)]);
  assert.equal(emptied.length, 1);
  assert.equal(classifyConfig(emptied[0]!, reg).kind, "exempt");
  const mixed = groupAudit("staging", [row(14348, "instagram_census.new_per_minute", true), row(14349, "tiktok_shop.product_per_minute", false)]);
  assert.equal(classifyConfig(mixed[0]!, reg).kind, "fault");
  const unpause = groupAudit("prod", [row(14400, "pause.instagram_census", true)]);
  assert.equal(classifyConfig(unpause[0]!, reg).kind, "fault");
  assert.match(auditSql(undefined, AT), /case when coalesce\(new_value, ''\) = '' then 1 else 0 end as cleared/);
});

test("a session script a test started is no hand writer", () => {
  const unit = "/usr/bin/bash /home/sieun/scratch/ci-build/lead3/apps/infra/metal/deploy-unit.sh prod 0123456789abcdef0123456789abcdef01234567 crawler=ghcr.io/example/crawler-v3@sha256:aa";
  const table = new Map([
    [10, { ppid: 1, command: "timeout 600 bash apps/infra/metal/tests/deploy-unit-stubs.sh" }],
    [11, { ppid: 10, command: "bash apps/infra/metal/tests/deploy-unit-stubs.sh" }],
    [12, { ppid: 11, command: unit }],
    [20, { ppid: 1, command: "bash" }],
    [21, { ppid: 20, command: unit }],
  ]);
  assert.equal(isSessionProcess(unit), true);
  assert.equal(startedByTest(12, table), true);
  assert.equal(startedByTest(21, table), false);
});

// The d3 reads at 01:30Z on 10-24 and 10-25: a crawler d2 job's staging A/B through docker exec in virev-staging-crawler-api was the one
// hand-run process both days, 10-24 /tmp/d2cap/ab.py and 10-25 /tmp/d2tls/tls_ab.py (fixture: its text read from us-metal01 at 02:30Z).
// Such an exec writes only a local file, so it reads as an experiment; an unread script, a prod container or a store write still counts.
test("a staging A/B exec whose script writes no store is an experiment; unread, prod or writing ones count", async () => {
  const tlsAb = await readFile(join(import.meta.dirname, "fixtures", "d2tls-tls_ab-1025.py"), "utf8");
  const tls = "dotenvx-start.sh .venv/bin/python /tmp/d2tls/tls_ab.py 3600 32 /tmp/d2tls/ab.json 8400 12,6";
  const cap = "dotenvx-start.sh .venv/bin/python /tmp/d2cap/ab.py 17 540 60 128";
  const capText = '"""Staging capacity A/B: census crawl() at two concurrencies, results to a local JSON."""\nfrom src.platforms.instagram.census import crawl\njson.dump(rows, open(out, "w"))';
  const box = (container: string, nets: string, execs: { id: string; command: string; text?: string }[]) => parseBox([
    `C\t${container}\trunning|crawler-api|${execs.map(exec => exec.id).join(" ")} ||||${nets}`,
    ...execs.map(exec => `E\t${container}\t${JSON.stringify({ ID: exec.id, Running: true, Pid: 4242, ProcessConfig: { entrypoint: exec.command.split(" ")[0], arguments: exec.command.split(" ").slice(1) } })}`),
    ...execs.filter(exec => exec.text !== undefined).map(exec => `X\t${container}\t${Buffer.from(JSON.stringify({ id: exec.id, text: exec.text })).toString("base64")}`),
    `R\t${container}\t${execs.map(exec => exec.id).join(" ")}`,
  ].join("\n")).execs;
  const staging = box("virev-staging-crawler-api", "virev-staging,", [{ id: "t", command: tls, text: tlsAb }, { id: "c", command: cap, text: capText }]);
  assert.equal(staging[0]!.text, tlsAb);
  assert.deepEqual(handExecs(staging), []);
  assert.deepEqual(experimentExecs(staging).map(exec => exec.id), ["t", "c"]);
  assert.deepEqual(handExecs(box("virev-staging-crawler-api", "virev-staging,", [{ id: "u", command: cap }])).map(exec => exec.id), ["u"]);
  assert.deepEqual(handExecs(box("virev-prod-crawler-api", "virev-prod,", [{ id: "p", command: tls, text: tlsAb }])).map(exec => exec.id), ["p"]);
  for (const write of ["producer = AIOKafkaProducer(bootstrap_servers=BROKERS)", "await writer.run()", "await r.xadd('census', row)",
    "requests.post(f'{API}/ops/controls', json=body)", "cur.execute('INSERT INTO census_jobs VALUES (%s)', row)", "session.commit()"])
    assert.deepEqual(handExecs(box("virev-staging-crawler-api", "virev-staging,", [{ id: "w", command: cap, text: `${capText}\n${write}` }])).map(exec => exec.id), ["w"], write);
  const flagged = report({ now: AT, audit: {}, events: {}, errors: [], mac: [], box: { containers: [], execs: staging } }, await metrics(AT));
  assert.equal(flagged.metrics.hand_run_processes, 0);
  assert.equal((flagged.flagged ?? []).filter(item => item.kind === "box_experiment").length, 2);
});

test("a write to the c170 cap meta_ads.walker_sessions_max is exempt, while a write to meta_ads.walker_sessions still counts as F1", async () => {
  const reg = await registry();
  const write = (id: number, key: string): AuditRow => ({ id, ts: AT, actor: "api-key", source: "ops-api", key, reason: "Meta Ads walker cap 360 from measured good reads" });
  const [cap] = groupAudit("prod", [write(16886, "meta_ads.walker_sessions_max")]);
  assert.equal(classifyConfig(cap!, reg).kind, "exempt");
  const [lane] = groupAudit("prod", [write(16887, "meta_ads.walker_sessions")]);
  const verdict = classifyConfig(lane!, reg);
  assert.equal(verdict.kind === "fault" && verdict.fault.id, "F1");
  const [both] = groupAudit("prod", [write(16888, "meta_ads.walker_sessions_max"), write(16889, "meta_ads.walker_sessions")]);
  const mixed = classifyConfig(both!, reg);
  assert.equal(mixed.kind === "fault" && mixed.fault.id, "F1");
});

test("a lane ceiling write (lanes.max_processes.<role>) is a c170 cap and exempt, and a filed fault for it clears", async () => {
  const reg = await registry();
  const write = (id: number, key: string, reason: string): AuditRow => ({ id, ts: AT, actor: "metal", source: "metal-owner", key, reason });
  const [meta] = groupAudit("prod", [write(16879, "lanes.max_processes.meta-ads-writer", "prod PG at 610/600 connections; measured 12 writers carry about 62 pages/s at 93 ms")]);
  assert.equal(classifyConfig(meta!, reg).kind, "exempt");
  const [census] = groupAudit("prod", [write(16881, "lanes.max_processes.instagram-census-writer", "prod PG still full after meta-ads-writer 12")]);
  assert.equal(classifyConfig(census!, reg).kind, "exempt");
  const filed = filedAfter([{ keys: ["lanes.max_processes.instagram-census-writer"], at: AT, text: "prod PG still full", line: "prod" }], [], reg);
  assert.deepEqual(filed, []);
});


// Prod audit 16839 (10-27 07:58Z) set history_years from the owner's answer "3 years" on the Crawler VP's todo t74 and read as an F1 repeat.
test("a write that cites the owner's todo answer as 'owner t74' is exempt", async () => {
  const reg = await registry();
  const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["instagram_census.history_years"],
    text: "p684, owner t74 (10-27 ~07:50Z) and msg mvqdjz7e: the once-only history walk goes 3 years back or 1,000 posts" }, reg);
  assert.equal(verdict.kind, "exempt");
});

// Prod audit 43478 and staging 25391 (11-20) wrote the owner's t112 proxy stop and read as undesigned hand fixes.
test("a write that says the owner did something on a todo is exempt", async () => {
  const reg = await registry();
  const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["proxy.provider_stopped_by_owner", "proxy.provider_stopped_by_owner.owner", "proxy.provider_stopped_by_owner.expires_at"],
    text: "c230: the owner stopped all crawling on t112 (2026-11-20) until he picks a new proxy; GeoNode account 86360ddcefdc lapsed 11-09" }, reg);
  assert.equal(verdict.kind, "exempt");
});

const SETTINGS = `from src.control.tuning import CENSUS_CRAWL_SLOTS_MAX
_WORKER_TASKS: int = 40
_STAGING_CONTROL_DEFAULTS: tuple[tuple[str, int], ...] = (
    ("instagram_census.crawl_concurrency", 8),
)
_PROD_CONTROL_DEFAULTS: tuple[tuple[str, int], ...] = (
    # measured: a reading
    ("instagram_census.new_per_minute", 142_400),
    ("instagram_census.crawl_concurrency", CENSUS_CRAWL_SLOTS_MAX),
    ("crawl.concurrency.tiktok", _WORKER_TASKS),
    ("pause.media", False),
)
`;

test("a tier's control defaults resolve int literals and the constants settings.py or control/tuning.py set", () => {
  const prod = parseControlDefaults(SETTINGS, "CENSUS_CRAWL_SLOTS_MAX = 80\n", "prod");
  assert.deepEqual([...prod], [["instagram_census.new_per_minute", 142_400], ["instagram_census.crawl_concurrency", 80], ["crawl.concurrency.tiktok", 40]]);
  assert.deepEqual([...parseControlDefaults(SETTINGS, "", "staging")], [["instagram_census.crawl_concurrency", 8]]);
});

// Prod audits 16834-16936 stepped census slots 80-64-32-48-32-48 by hand in 23 h for box load (F31, design 01a11bd7/p246).
test("a declared cap write counts only when its value differs from the default committed before it on a dev branch", async () => {
  const reg = await registry();
  const commits: Record<string, string> = { "refs/heads/dev/sieun": "a1", "refs/remotes/origin/dev/sieun-mac": "b2" };
  const files: Record<string, string> = {
    "a1:apps/crawler-v3/src/settings.py": SETTINGS, "a1:apps/crawler-v3/src/control/tuning.py": "CENSUS_CRAWL_SLOTS_MAX = 80\n",
    "b2:apps/crawler-v3/src/settings.py": SETTINGS, "b2:apps/crawler-v3/src/control/tuning.py": "CENSUS_CRAWL_SLOTS_MAX = 48\n" };
  // Each ref's history, newest first: z9 lands after every write, so no write reads it.
  const logs: string[] = [];
  const git = async (args: string[]) => {
    if (args[0] === "log") {
      logs.push(args[2]!);
      const sha = commits[args[2]!]; if (!sha) throw new Error(`fatal: bad revision '${args[2]}'`);
      return `z9 ${AT / 1000 + 86_400}\n${sha} ${AT / 1000 - 60}\n`;
    }
    return files[args[1]!] ?? "";
  };
  const write = (id: number, value: string): AuditRow => ({ id, ts: AT + id * 120_000, actor: "api-key", source: "ops-api", key: "instagram_census.crawl_concurrency",
    reason: "p1023 fixed census cap step", value });
  const data: HandData = { now: AT, audit: { prod: [write(1, "48"), write(2, "80"), write(3, "32")], staging: [] }, events: {}, errors: [] };
  await markDeclared(data, new RegExp(reg.exempt.declared_cap_regex!), gitDeclaredCaps(git));
  const verdicts = groupAudit("prod", data.audit.prod!).map(fix => { const verdict = classifyConfig(fix, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; });
  assert.deepEqual(verdicts, ["exempt", "exempt", "F31"]);
  // One log per dev ref for every row: a log per row and ref was 88 git calls and 21 s for 16 rows on 10-31.
  assert.equal(logs.length, new Set(logs).size);
});

// Prod audits 20110 and 20111 (11-02 00:15Z) set the canary's roster share and hour divisor; e2d40153171 commits both as prod defaults.
test("the canary share and hour writes of 11-02 are F15, wait on its prod release, and are declared caps", async () => {
  const reg = await registry();
  const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["engage.canary_hourly_divisor"], text: "The canary's hour cap of 55" }, reg);
  assert.equal(verdict.kind === "fault" && verdict.fault.id, "F15");
  const f15 = reg.faults.find(item => item.id === "F15")!;
  const at = Date.parse("2026-11-02T00:15:37Z");
  const deploys: Deploy[] = [{ at: Date.parse("2026-11-01T20:00:00Z"), release: "d4daa1eaed30" }];
  assert.equal(designOnProd(f15, at, deploys, new Map([["d4daa1eaed30", new Set(["commit:c88ec81859"])]])), "not_live");
  const cap = new RegExp(reg.exempt.declared_cap_regex!);
  assert.ok(cap.test("engage.canary_roster_pct") && cap.test("engage.canary_hourly_divisor") && !cap.test("engage.canary_daily_pages"));
});

// Prod audit 49054 (11-24 00:06Z) sized the census rates to d8's GeoNode lines by hand; their settings.py defaults make such a write design (p379).
test("the census rates sized to the GeoNode plan are declared caps, and the controller's TikTok Shop product rate is not", async () => {
  const cap = new RegExp((await registry()).exempt.declared_cap_regex!);
  for (const key of ["instagram_census.new_per_minute", "instagram_census.profile_per_minute", "instagram_census.history_per_minute", "instagram_census.backlog_front_per_minute"]) assert.ok(cap.test(key), key);
  assert.ok(!cap.test("tiktok_shop.product_per_minute"));
});

test("the audit read selects each row's new value", () => {
  assert.match(auditSql(undefined, AT), /coalesce\(new_value, ''\) as new_value/);
});

test("watch.base_claims writes are F33 and wait on its prod release, and F4 keeps only the collab split and re-read keys", async () => {
  const reg = await registry();
  const fault = (keys: string[]) => { const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys, text: "Crawler ops order" }, reg); return verdict.kind === "fault" && verdict.fault.id; };
  assert.equal(fault(["throttle.base_other_claim_percent", "watch.base_linked_profile_every_days", "watch.base_claims"]), "F33");
  assert.equal(fault(["watch.base_claims"]), "F33");
  assert.equal(fault(["queue.share_collab"]), "F4");
  assert.equal(fault(["watch.monitor_feed_pages"]), "F4");
  // Audit 17179 of 10-28 18:02Z ran on a release that held none of F33's commits, so it is no repeat even once p263 is done.
  const f33 = reg.faults.find(item => item.id === "F33")!;
  const at = Date.parse("2026-10-28T18:02:00Z");
  const deploys: Deploy[] = [{ at: Date.parse("2026-10-28T12:00:00Z"), release: "af356d4c0000" }];
  assert.equal(designOnProd(f33, at, deploys, new Map([["af356d4c0000", new Set(["commit:f0b9983734"])]])), "not_live");
});

test("a hand contact_points.retract is F34, and the contact refresh's own drop is automatic", async () => {
  const reg = await registry();
  const hand = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["contact_points.retract"], text: "contact sweep 2026-10-29: wrong emails from guessed hub pages" }, reg);
  assert.equal(hand.kind === "fault" && hand.fault.id, "F34");
  const refresh = classifyConfig({ actor: "contact-refresh", writer: "contact-refresh", keys: ["contact_points.retract"], text: "contact/complete refresh of instagram/allure: its run refused the page these points came from" }, reg);
  assert.equal(refresh.kind, "automatic");
});

test("an account the world-move or intake tool sets active is the product's own, and a hand activation is still F5", async () => {
  // d3 at 11-08 08:40Z read prod's 18 world_move activations of 11-07 18:44Z and staging's intake activation of account 424 as F5 repeats.
  const reg = await registry();
  const at = Date.parse("2026-11-07T18:44:15Z");
  assert.equal(classifyEvent({ accountId: 273, at, outcome: "active", errorCode: "", actor: "world_move" }, reg)?.kind, "automatic");
  assert.equal(classifyEvent({ accountId: 424, at, outcome: "active", errorCode: "", actor: "operator:engage-intake" }, reg)?.kind, "automatic");
  const hand = classifyEvent({ accountId: 16, at, outcome: "active", errorCode: "", actor: "operator:engage-frozen-thaw" }, reg);
  assert.equal(hand?.kind === "fault" && hand.fault.id, "F5");
  assert.equal(classifyEvent({ accountId: 16, at, outcome: "parked", errorCode: "", actor: "world_move" }, reg), null);
});

test("status events one transaction wrote count as one hand fix, and a second writer in the same minute counts again", async () => {
  // At 23:34Z on 11-25 one psql per tier retired 24 prod and 6 staging accounts (actor box-route-retire), and d3 read 30 F5 repeats.
  const reg = await registry();
  const at = Date.parse("2026-11-25T23:34:05Z");
  const detail = "c229 p88: dead since 11-19, unbound from its retired 64.34.205.x box route";
  const retired = [101, 102, 103].map(accountId => ({ accountId, at, outcome: "disabled", errorCode: "", actor: "box-route-retire", detail }));
  const thaw = { accountId: 16, at: at + 20_000, outcome: "active", errorCode: "", actor: "operator:engage-frozen-thaw", detail: "jar checks out" };
  const fixes = groupEvents("prod", [...retired, thaw], reg);
  assert.deepEqual(fixes.map(({ fix, verdict }) => [fix.what, verdict.kind === "fault" && verdict.fault.id]), [["accounts 101,102,103", "F5"], ["account 16", "F5"]]);
  assert.equal(fixes[0]!.fix.text, `set disabled: ${detail}`);
  const migration = retired.map(event => ({ ...event, actor: "alembic:0355_retire_dead_routes" }));
  assert.deepEqual(groupEvents("prod", migration, reg).map(({ verdict }) => verdict.kind), ["automatic"]);
});

test("an import the crawler's relogin INTAKE lane sets active is the product's own", async () => {
  // relogin.py's INTAKE lane logs new imports in as actor engage-relogin from 11-08 10:19Z (73819e12ea).
  const reg = await registry();
  const at = Date.parse("2026-11-08T12:00:00Z");
  assert.equal(classifyEvent({ accountId: 424, at, outcome: "active", errorCode: "", actor: "engage-relogin" }, reg)?.kind, "automatic");
});

test("the Meta Ads scheduler's supply-hold pause and the gateway failover's row move are the product's own, and the same writes by hand still count", async () => {
  // d3 read prod audits 32465 to 33305 and staging audits 24823 to 24832, all scheduler.py _stop_for_hold, as 9 F1 repeats in the 24 h to 11-13 13:35Z.
  const reg = await registry();
  const ts = Date.parse("2026-11-13T12:50:00Z");
  const reason = "proxy supply held 7201 s (proxy_auth_failed), over 300 s: Meta Ads paused";
  const keys = ["pause.meta_ads", "pause.meta_ads.owner", "pause.meta_ads.expires_at"];
  const stop = keys.map((key, index): AuditRow => ({ id: 33305 + index, ts, actor: "meta-ads-scheduler", source: "meta-ads-scheduler", key, reason }));
  assert.equal(classifyConfig(groupAudit("prod", stop)[0]!, reg).kind, "automatic");
  const byHand = groupAudit("prod", stop.map(row => ({ ...row, actor: "api-key", source: "ops-api", reason: "Meta Ads off while GeoNode is dark" })))[0]!;
  const verdict = classifyConfig(byHand, reg);
  assert.equal(verdict.kind === "fault" && verdict.fault.id, "F1");
  const move = { keys: ["proxy_endpoints.gateway"], text: "gateway failover: a dark, and b answered CONNECT 200 for the row credential" };
  assert.equal(classifyConfig({ ...move, actor: "gateway_failover", writer: "crawler" }, reg).kind, "automatic");
  const switched = classifyConfig({ ...move, actor: "proxy_gateway_switch", writer: "ops-cli" }, reg);
  assert.equal(switched.kind === "fault" && switched.fault.id, "F5");
});

test("the box keeper's release of an account onto a live proxy route is the product's own", async () => {
  // d3 at 11-24 06:33Z read box_keeper.py's 54 prod activations of 11-23 23:00:49Z and 8 staging ones of 22:23:47Z as 62 F5 repeats.
  const reg = await registry();
  const at = Date.parse("2026-11-23T23:00:49Z");
  assert.equal(classifyEvent({ accountId: 206, at, outcome: "active", errorCode: "", actor: "box-keeper" }, reg)?.kind, "automatic");
});

test("a write that cites the owner's room message by its id is exempt, and one that names the room with no message id still counts", async () => {
  // Prod audits 48997 and 48953 and their staging twins 25689 and 25690 (11-23) read as F5 repeats and a fault without a job.
  const reg = await registry();
  const cited = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["proxy_endpoints.gateway"],
    text: "owner #1124-cost-management p1 mwtt7orl: GeoNode 250 GB plan, same login on proxy.geonode.io" }, reg);
  assert.equal(cited.kind, "exempt");
  // The clears 48954 and 25691 cite the owner's message alone.
  const cleared = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["crawl_gate.monthly_gb"], cleared: true,
    text: "owner mwttk8y6 (11-24): no byte cap in code" }, reg);
  assert.equal(cleared.kind, "exempt");
  // Prod audit 49180 (11-25) cites the room and message with no step id between them.
  const roomOnly = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["instagram_census.backlog_front_per_minute"],
    text: "GeoNode pace cut p120 (owner #1124-cost-management mwtt7orl; c239: a dial, no coded cap)" }, reg);
  assert.equal(roomOnly.kind, "exempt");
  // The census and TikTok Shop sizing rows 49054 to 49062 name the room and step only.
  const bare = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["tiktok_shop.search_per_minute"],
    text: "owner #1124-cost-management p1; sized to 1.6 TikTok Shop product rows/min on the 250 GB GeoNode plan" }, reg);
  assert.equal(bare.kind === "fault" && bare.fault.id, "F1");
});

test("a fleet-wide engage.daily_pages step is fault F41", async () => {
  // Prod audit 49104 (11-24 06:16Z) matched no fault and was filed as a fault without a job.
  const verdict = classifyConfig({ actor: "api-key", writer: "ops-api", keys: ["engage.daily_pages"],
    text: "Engage deaths 11-24: accounts back from 4-24 days idle died at a median 23 pages a reading account-hour" }, await registry());
  assert.equal(verdict.kind === "fault" && verdict.fault.id, "F41");
});

test("a paid-read sizing write is design when it writes the committed tier default, and an F1 hand step at any other value", async () => {
  // d3 at 11-24 07:12Z read prod 49061, 49085, 49086 and 49090 and staging 25753, 25759 and 26010, all sized to the 250 GB GeoNode plan, as F1 repeats.
  const reg = await registry();
  const settings = `_PROD_CONTROL_DEFAULTS: tuple[tuple[str, int], ...] = (
    ("instagram_census.crawl_backlog_max", 30_000),
    ("tiktok_shop.search_per_minute", 640),
)
`;
  const git = async (args: string[]) => args[0] === "log" ? `a1 ${AT / 1000 - 60}\n` : args[1] === "a1:apps/crawler-v3/src/settings.py" ? settings : "";
  const write = (id: number, key: string, value: string): AuditRow => ({ id, ts: AT + id * 120_000, actor: "api-key", source: "ops-api", key, reason: "sized to the 250 GB GeoNode plan", value });
  const data: HandData = { now: AT, audit: { prod: [write(1, "instagram_census.crawl_backlog_max", "30000"), write(2, "instagram_census.crawl_backlog_max", "2"), write(3, "tiktok_shop.search_per_minute", "640")], staging: [] }, events: {}, errors: [] };
  await markDeclared(data, new RegExp(reg.exempt.declared_cap_regex!), gitDeclaredCaps(git));
  const verdicts = groupAudit("prod", data.audit.prod!).map(fix => { const verdict = classifyConfig(fix, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; });
  assert.deepEqual(verdicts, ["exempt", "F1", "exempt"]);
});

test("an engage.daily_pages write is design at prod's committed default and an F41 hand step at any other value", async () => {
  // Prod audit 49177 (11-24 14:51Z) stepped the fleet pace 288 to 360 by hand and read as an F41 repeat.
  const reg = await registry();
  const settings = `_PROD_CONTROL_DEFAULTS: tuple[tuple[str, int], ...] = (
    ("engage.daily_pages", 360),
)
`;
  const git = async (args: string[]) => args[0] === "log" ? `a1 ${AT / 1000 - 60}\n` : args[1] === "a1:apps/crawler-v3/src/settings.py" ? settings : "";
  const write = (id: number, value: string): AuditRow => ({ id, ts: AT + id * 120_000, actor: "api-key", source: "ops-api", key: "engage.daily_pages", reason: "Watchlist tagged pace", value });
  const data: HandData = { now: AT, audit: { prod: [write(1, "360"), write(2, "288")], staging: [] }, events: {}, errors: [] };
  await markDeclared(data, new RegExp(reg.exempt.declared_cap_regex!), gitDeclaredCaps(git));
  const verdicts = groupAudit("prod", data.audit.prod!).map(fix => { const verdict = classifyConfig(fix, reg); return verdict.kind === "fault" ? verdict.fault.id : verdict.kind; });
  assert.deepEqual(verdicts, ["exempt", "F41"]);
});

// Guards the d3 false repeats of 11-30 (contact_bad_local_fill) and 12-03 (contact_www_fill, staging audit 26169): a new run-once walk named in
// backfill.py reads as automatic with no registry edit, and a hand write that borrows its name from another source still counts.
test("a run-once walk key from backfill.py writes as automatic, and the same actor from another source does not", async () => {
  const backfill = 'CONTACT_BAD_LOCAL_FILL = "contact_bad_local_fill"\n#: The one walk\nCONTACT_WWW_FILL = "contact_www_fill"\nPASSES: dict[str, str] = {}\n';
  const reg = parseRegistry(await withFillActors(JSON.parse(await readFile(join(DIR, "hand-fixes.faults.json"), "utf8")), async () => backfill));
  assert.deepEqual(reg.automatic_writers.fill_actors, ["contact_bad_local_fill", "contact_www_fill"]);
  const fix = (actor: string, writer: string) => classifyConfig({ actor, writer, keys: ["contact_points.retract"], text: "the host carries a stray www that a page on the bare host printed" }, reg);
  assert.equal(fix("contact_www_fill", "contact_www_fill").kind, "automatic");
  const hand = fix("contact_www_fill", "ops-api");
  assert.equal(hand.kind === "fault" && hand.fault.id, "F34");
  await assert.rejects(withFillActors(reg, async () => "x = 1\n"), /names no walk key/);
});
