import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { pathToFileURL } from "node:url";
import { type FiringAlert, readGrafanaAlerts, readOwnersFor, setKey } from "../../src/alert-bridge.ts";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { BRIDGE_FILE, alertsFiring } from "./prod-alerts.ts";
import { readFiringRules } from "../../src/alert-bridge.ts";
import { loadHosts, selfHost } from "../../src/hosts.ts";
import { type Reading, defaultContext, describe, hostMatcher, liveStopSource, missedByReaper, readOrphans, stopGroups } from "../../src/orphan-reaper.ts";

/**
 * The helper of the duty "VPS and dev boxes" (`node --import tsx scripts/duties/vps-boxes.ts <owner>`), where <owner> is the duty owner's
 * name in auto-sns-agent ops/alert-relay/owners.json, such as "devops guy". The risk list infra-risks.json, written with the wiki risk page,
 * sits in the duty folder the runner keeps LAST_RUNS_FILE in, and names each standing risk of the boxes with the Grafana alert rules that check it.
 * risks_firing counts the risks with a rule in Grafana's firing list, read like the alert bridge does (grafana-alerts.json, a Viewer token),
 * and only the label sets the rule list holds Alerting: Alertmanager keeps a Recovering set active for the rule's keep_firing_for, and on 11-08
 * metal-backup-ch-redis-age, Recovering at value 0 from 20:48:30Z after its fix, held the 21:14Z run at 1 (p791, and p747 on 11-04).
 * air_runners_online counts the M1 Air's runners up from prod otel through Grafana ds/query. disk_days_min, the fewest days until a
 * disk of us-metal01 or us-metal02 filled, left on 10-27 with the 30-day fill rules, after the owner answered todo t78 with "stop worrying about
 * storage being used up" (c187); a disk that is really full still fires metal-host-disk-85.
 * alerts_firing counts the rules the alert bridge holds as firing for the owner's session in owners.json (prod-alerts.ts). oom_kills_24h sums the OOM kills on us-metal01 and us-metal02 in the last 24 h from node_vmstat_oom_kill,
 * and reads this box's /proc/vmstat when otel has no series for it; it keeps the hold of p456, after us-metal02 had 45 kills since its
 * 10-14 boot, 40 of them from 13:14Z to 16:52Z on 10-19. It leaves out heavy_scope_kills, the kills on this box inside a scope of the `heavy`
 * wrapper (deploy/linux/memory/heavy), which hit the MemoryMax that job chose, not box pressure: two 8G scopes died at 17:26Z and 17:27Z on 10-19
 * with memory pressure full at 0.00. The kernel log's oom-kill lines name the cgroup of each killed process, one line per kill, so a kill
 * whose cgroup is a heavy scope counts as heavy and any other kill counts as outside. EXPLAINED_KILLS names, per box, the fix step that explains its kills up to a time, and
 * oom_kills_24h counts only the kills after the newest such time inside the 24 h window, so a fixed cause stops holding the number over 0 for a
 * day (p468: p456's 41 kills up to 16:52Z on 10-19 kept it at 41 until 16:52Z on 10-20). oom_kills_explained counts the kills left out.
 * orphan_processes counts the processes on us-metal02 whose owning Prime session ended over 1 h ago, read before this run stops them
 * (src/orphan-reaper.ts, p661): on 10-28 a Mac job's Chrome driver ran 2 days after its job ended and made 2,320 staging Convex failures.
 * It leaves out the groups the 15 min reaper (m02-orphan-reaper) has not reached yet, which orphan_processes_due counts in the run detail,
 * so the number says that reaper missed a group: on 11-23 the 09:23Z run counted a unit 71 min after its owner ended, 3.5 min before that reaper.
 * orphan_processes_unknown in the run detail counts the processes left by their parent that name no owner, which the run lists, one orphan_unknown
 * line per group, and never stops (p664).
 * cliproxy_forwards counts the processes on us-metal02 and the Mac that forward a local port to a prod or staging CLIProxy (cliproxyForwards).
 * The owner, 10-18: standing risks live on a risk page that a duty checks, not on the plan.
 * The output's `lights` (`boxLights`) are the four numbers the card shows, risks_firing first; a number whose read failed, or that read 0
 * things (n), is amber "not measured". vps-boxes.duty.json holds the duty's name, text and helper line.
 */

const DATA_DIR = join(homedir(), ".prime/agent/browser-chat");
const GRAFANA_CONFIG = join(DATA_DIR, "grafana-alerts.json");
/** Prod otel on ClickHouse, where every box's node_exporter series land with the box in host.name and the tier 'shared' (AGENTS rule 10). */
const CLICKHOUSE = { uid: "grafana_clickhouse", type: "grafana-clickhouse-datasource" };
const BOXES = ["us-metal01", "us-metal02"] as const;
const BOX = "ResourceAttributes['host.name']";
/** OTel staleness points carry Flags 1 and Value 0; on 11-25 at 21:07:48Z one on us-metal02 made its 15 since-boot kills read as 24 h kills. */
const RECORDED = "bitAnd(Flags, 1) = 0";
/** The rows of one series of `metric` on `boxes`, a node_exporter gauge such as node_vmstat_oom_kill, from `seconds` ago to now, sorted by time. */
const series = (metric: string, boxes: readonly string[], seconds: number): string => `SELECT ${BOX} AS box,
    arraySort(p -> p.1, groupArray((toUnixTimestamp(TimeUnix) * 1000, Value))) AS points,
    arrayDifference(arrayMap(p -> p.2, points)) AS steps
  FROM otel.otel_metrics_gauge
  WHERE ServiceName = 'node-exporter' AND ResourceAttributes['deployment.environment.name'] = 'shared' AND MetricName = '${metric}'
    AND ${BOX} IN (${boxes.map(box => `'${box}'`).join(", ")}) AND TimeUnix > now() - INTERVAL ${seconds} SECOND AND ${RECORDED}
  GROUP BY ResourceAttributes, Attributes`;
/** Each box's kills over the last `seconds`, the counter's steps up summed, where a step down is a reboot that counts the new value. */
const oomRiseQuery = (boxes: readonly string[], seconds: number): string => `SELECT box, round(sum(arraySum(arrayMap((d, p) -> if(d < 0, p.2, d), steps, points)))) AS value
  FROM (${series("node_vmstat_oom_kill", boxes, seconds)}) GROUP BY box`;
export const OOM_KILLS_QUERY = oomRiseQuery(BOXES, 86_400);
/** oom_kills_24h counts a trailing day, so d9 reads a red count whose newest kill is old as a lagging window (`PrecheckOutput.windowMs`). */
export const OOM_WINDOW_MS = 86_400_000;
/**
 * The time (epoch ms) of each box's newest kill in the last day: the newest point that rose over the point before it. The point before can be
 * minutes older: the global OOM on us-metal01 at 02:31:24Z on 10-28 stopped its scrapes from 02:28:03Z to 02:31:33Z, and a read that looked
 * only one minute back had no last kill for it and dated the kill to the run itself.
 */
export const OOM_LAST_QUERY = `SELECT box, max(arrayMax(arrayMap(p -> p.1, arrayFilter((p, d) -> d > 0, points, steps)))) AS value
  FROM (${series("node_vmstat_oom_kill", BOXES, 86_400)}) GROUP BY box HAVING value > 0`;
export const oomSinceQuery = (box: string, seconds: number): string => oomRiseQuery([box], seconds);
/** Per box, the fix step that explains its OOM kills up to `until`; add a line when a fix step explains a box's kills. */
export const EXPLAINED_KILLS = [
  { box: "us-metal02", until: "2026-10-19T16:52:00Z", step: "p456" },
  { box: "us-metal01", until: "2026-10-21T22:10:00Z", step: "p490" },
  { box: "us-metal02", until: "2026-10-26T03:55:00Z", step: "p542" },
  { box: "us-metal02", until: "2026-10-27T15:14:52Z", step: "p557" },
  { box: "us-metal01", until: "2026-10-28T02:31:24Z", step: "p1054 (3ebcc037b5)" },
  { box: "us-metal01", until: "2026-11-16T18:09:00Z", step: "p819" },
  { box: "us-metal01", until: "2026-11-17T11:12:00Z", step: "p822" },
] as const;
/** The M1 Air's runners up: each runner's newest devbox_runner_up of the last 5 min summed; no row in that time is no sample. */
export const AIR_RUNNERS_QUERY = `SELECT toFloat64(sum(up)) AS value, toFloat64(count()) AS series FROM (
  SELECT argMax(Value, TimeUnix) AS up FROM otel.otel_metrics_gauge
  WHERE ServiceName = 'node-exporter' AND ResourceAttributes['deployment.environment.name'] = 'shared' AND ${BOX} = 'm1-air'
    AND MetricName = 'devbox_runner_up' AND TimeUnix > now() - INTERVAL 5 MINUTE AND ${RECORDED}
  GROUP BY Attributes) HAVING count() > 0`;

/** match narrows a shared rule to this risk: each key the alert carries must match its pattern, and an alert without the key still counts.
 * measured: on 10-26 metal-host-disk-fill-30d fired on us-metal01's / and /ci, and the cold-disk risk read as firing with /hdd.raid10 at 7.6 TB free. */
export interface Risk { id: string; line: string; owner: string; alertUids: string[]; match?: Record<string, string> }
export interface RiskFile { page?: string; risks: Risk[] }

export function parseRisks(value: unknown): RiskFile {
  const record = value as { page?: unknown; risks?: unknown };
  if (!record || !Array.isArray(record.risks)) throw new Error("infra-risks.json needs a risks list");
  const risks = record.risks.map((item: unknown, index): Risk => {
    const risk = item as Partial<Risk>;
    if (typeof risk.line !== "string" || !Array.isArray(risk.alertUids)) throw new Error(`infra-risks.json risk ${index} needs a line and alertUids`);
    return { id: typeof risk.id === "string" ? risk.id : String(index), line: risk.line, owner: typeof risk.owner === "string" ? risk.owner : "unknown",
      alertUids: risk.alertUids.filter((uid): uid is string => typeof uid === "string"),
      ...risk.match && typeof risk.match === "object" ? { match: risk.match } : {} };
  });
  return { ...typeof record.page === "string" ? { page: record.page } : {}, risks };
}

const ruleUid = (alert: FiringAlert): string => alert.labels.__alert_rule_uid__ ?? alert.alertname;
const matches = (risk: Risk, alert: FiringAlert): boolean =>
  Object.entries(risk.match ?? {}).every(([key, pattern]) => alert.labels[key] === undefined || new RegExp(`^(?:${pattern})$`).test(alert.labels[key]));

/** Every rule in a Grafana rule list read with `state=firing`, by uid, with the label sets (`setKey`) of its instances in an Alerting state. */
export function parseAlertingSets(value: unknown): Map<string, Set<string>> {
  const record = value as { data?: { groups?: unknown } } | null;
  if (!Array.isArray(record?.data?.groups)) throw new Error("Grafana's rule list has no groups");
  const rules = (record.data.groups as { rules?: unknown }[]).flatMap(group => Array.isArray(group?.rules) ? group.rules as { uid?: unknown; alerts?: unknown }[] : []);
  return new Map(rules.flatMap(rule => typeof rule?.uid !== "string" ? [] : [[rule.uid, new Set((Array.isArray(rule.alerts) ? rule.alerts as { state?: unknown; labels?: Record<string, string> }[] : [])
    .flatMap(alert => typeof alert?.state === "string" && alert.state.startsWith("Alerting") ? [setKey(alert.labels ?? {})] : []))] as const]));
}

/** Alertmanager's active alerts split by whether the rule list holds their label set Alerting; any other set is Recovering or already Normal. */
export function splitByRuleState(active: readonly FiringAlert[], alerting: ReadonlyMap<string, ReadonlySet<string>>): { firing: FiringAlert[]; recovering: FiringAlert[] } {
  const firing: FiringAlert[] = [];
  const recovering: FiringAlert[] = [];
  for (const alert of active) (alerting.get(ruleUid(alert))?.has(setKey(alert.labels)) ? firing : recovering).push(alert);
  return { firing, recovering };
}

const earliest = (hits: readonly FiringAlert[], state: string): string[] => {
  const since = new Map<string, string>();
  for (const hit of hits) if (!since.has(hit.alertname) || hit.startsAt < since.get(hit.alertname)!) since.set(hit.alertname, hit.startsAt);
  return [...since].map(([name, start]) => state === "firing" ? `${name} firing since ${start}` : `${name} recovering, fired since ${start}`);
};

/**
 * The risks whose rules fire, one flagged line each with its owner, plus a line for each risk with no rule and each uid Grafana does not know.
 * A risk whose sets only recover gets a `recovering` line and does not count.
 */
export function countRisks(file: RiskFile, firing: readonly FiringAlert[], knownUids: ReadonlySet<string> | null, at: number,
  recovering: readonly FiringAlert[] = []): { firing: number; flagged: FlaggedSlice[] } {
  const flagged: FlaggedSlice[] = [];
  let count = 0;
  for (const risk of file.risks) {
    if (!risk.alertUids.length) { flagged.push({ at, kind: "unchecked", excerpt: `${risk.line.replace(/\.$/, "")} (owner ${risk.owner}): no Grafana rule checks it yet` }); continue; }
    const unknown = knownUids ? risk.alertUids.filter(uid => !knownUids.has(uid)) : [];
    if (unknown.length) flagged.push({ at, kind: "gap", excerpt: `${risk.line.replace(/\.$/, "")}: Grafana has no alert rule ${unknown.join(", ")}` });
    const ours = (alert: FiringAlert): boolean => risk.alertUids.includes(ruleUid(alert)) && matches(risk, alert);
    const hits = firing.filter(ours);
    const state = hits.length ? "firing" : "recovering";
    const shown = hits.length ? hits : recovering.filter(ours);
    if (!shown.length) continue;
    if (hits.length) count++;
    flagged.push({ at, kind: state, excerpt: `${risk.line.replace(/\.$/, "")} (owner ${risk.owner}): ${earliest(shown, state).join("; ")}`.slice(0, 600) });
  }
  return { firing: count, flagged };
}

async function grafana(path: string, init?: RequestInit): Promise<unknown> {
  const config = JSON.parse(await readFile(GRAFANA_CONFIG, "utf8")) as { url: string; token: string };
  const response = await fetch(new URL(path, config.url), { ...init, headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Grafana ${path} answered ${response.status}`);
  return response.json();
}

export interface Explained { box: string; until: number; step: string }
export interface OomKills { box: string; kills: number; lastAt?: number; sinceBootAt?: number; heavy?: number; units?: string[]; outsideAt?: number; explained?: number; by?: Explained }

/** The newest entry per box of an explained kills list (EXPLAINED_KILLS): the fix step that explains the box's OOM kills up to `until`. */
export function parseExplained(list: unknown): Map<string, Explained> {
  if (!Array.isArray(list)) throw new Error("explainedKills needs to be a list");
  const newest = new Map<string, Explained>();
  list.forEach((item: unknown, index) => {
    const entry = item as { box?: unknown; until?: unknown; step?: unknown };
    const until = typeof entry.until === "string" ? Date.parse(entry.until) : NaN;
    if (typeof entry.box !== "string" || typeof entry.step !== "string" || !Number.isFinite(until)) throw new Error(`explainedKills ${index} needs a box, an until time and a step`);
    if ((newest.get(entry.box)?.until ?? -Infinity) < until) newest.set(entry.box, { box: entry.box, until, step: entry.step });
  });
  return newest;
}
export interface OomLine { at: number; units: string[] }

const OOM_LINE = /^(\d+)(?:\.\d+)? \S+ kernel: oom-kill:\S*?task_memcg=([^,]*),/;
// heavy runs a heavy-<pid>-<ns>.service since 11-08 and ran a run-p<pid>-i<n>.scope before, which the 7-day journal still holds.
const HEAVY_START = /^Started ((?:run-\S+\.scope)|(?:heavy-\d+-\d+\.service)) - \[systemd-run\] \S*choom -n 500 -- /;

/**
 * The kernel's kills inside heavy scopes, the leaf cgroups of the other kills, and the time of the newest other kill. The kernel writes one
 * oom-kill line per killed process, while systemd's unit line can stand for several: on 10-30 four heavy vitest scopes had 12 kills and 6 unit
 * lines, so the 6 kills over the unit lines read as outside heavy scopes.
 */
export function splitOomLines(kernel: string, starts: string): { heavy: number; units: string[]; outsideAt?: number } {
  const heavyScopes = new Set(starts.split("\n").flatMap(line => HEAVY_START.exec(line)?.[1] ?? []));
  const lines = kernel.split("\n").flatMap((line): OomLine[] => {
    const match = OOM_LINE.exec(line);
    return match ? [{ at: Number(match[1]) * 1000, units: match[2]!.split("/").filter(Boolean) }] : [];
  });
  const outside = lines.filter(line => !line.units.some(unit => heavyScopes.has(unit)));
  const units = new Set(outside.map(line => line.units.at(-1) ?? "/"));
  return { heavy: lines.length - outside.length, units: [...units], ...outside.length ? { outsideAt: Math.max(...outside.map(line => line.at)) } : {} };
}

const stamp = (ms: number): string => `${new Date(ms).toISOString().slice(11, 16)}Z on ${new Date(ms).toISOString().slice(5, 10)}`;

/**
 * The OOM kills of both boxes outside heavy scopes and after the time a fix step explains summed, the heavy scope and explained kills apart, and
 * one line for each box with a kill outside or an explained kill, naming its count, its last kill, the cgroups the kernel log names and the step.
 * `lastEventAt` is the newest counted kill over the boxes with one: the newest outside journal line on this box, else the box's newest kill in
 * otel, else this run when only /proc/vmstat counts it. A count of 0 gives none. AI harness d9 asked for it on 10-22, because without it
 * a count of old kills read the same as a fresh one. `windowMs` is the day the count covers, which d9 needs with `lastEventAt` to read a red
 * count as lagging; the 16:50 KST run on 10-28 gave only lastEventAt, and d9 flagged d2 at 09:30Z as off target with no live fix step.
 */
export function oomKills24h(boxes: readonly OomKills[], at: number): { kills: number; heavy: number; explained: number; flagged: FlaggedSlice[]; windowMs: number; lastEventAt?: number } {
  const missing = BOXES.filter(box => !boxes.some(entry => entry.box === box));
  if (missing.length) throw new Error(`no node_vmstat_oom_kill of ${missing.join(" or ")}`);
  const counted = boxes.map(entry => ({ ...entry, outside: Math.max(0, entry.kills - (entry.explained ?? 0) - (entry.heavy ?? 0)) }));
  const flagged = counted.flatMap((entry): FlaggedSlice[] => {
    const heavy = entry.heavy ? ` and ${entry.heavy} more inside heavy scopes` : "";
    const units = entry.units?.length ? `; the kernel log names ${entry.units.join(", ")}` : "";
    const fix = entry.explained && entry.by ? `${entry.by.step} explains ${entry.explained === 1 ? "the 1 kill" : `the ${entry.explained} kills`} up to ${stamp(entry.by.until)}` : "";
    if (!entry.outside && fix) return [{ at, kind: "oom_explained", excerpt: `${entry.box}: no OOM kill outside heavy scopes${entry.heavy ? ` (${entry.heavy} inside)` : ""} since ${stamp(entry.by!.until)}; ${fix}` }];
    if (!entry.outside) return entry.heavy ? [{ at, kind: "oom_heavy", excerpt: `${entry.box}: ${entry.heavy} OOM kills in the last 24 h, all inside heavy scopes that hit their own MemoryMax` }] : [];
    const window = entry.sinceBootAt ? ` in /proc/vmstat since its boot at ${stamp(entry.sinceBootAt)}, because otel has no node_vmstat_oom_kill for it`
      : `${fix ? ` since ${stamp(entry.by!.until)}` : " in the last 24 h"}${entry.lastAt ? `, the last kill of any kind at about ${stamp(entry.lastAt)}` : ""}`;
    return [{ at, kind: "oom", excerpt: `${entry.box}: ${entry.outside} OOM kills outside heavy scopes${heavy}${window}${units}${fix ? `; ${fix}` : ""}` }];
  });
  const sum = (pick: (entry: typeof counted[number]) => number) => counted.reduce((total, entry) => total + pick(entry), 0);
  const newest = counted.filter(entry => entry.outside).map(entry => entry.outsideAt ?? entry.lastAt ?? at);
  return { kills: sum(entry => entry.outside), heavy: sum(entry => entry.heavy ?? 0), explained: sum(entry => entry.explained ?? 0), flagged, windowMs: OOM_WINDOW_MS,
    ...newest.length ? { lastEventAt: Math.max(...newest) } : {} };
}

/**
 * A local forward to a prod or staging CLIProxy: `ssh -L <port>:<host>:8317` or a socat `TCP:<host>:8317`, where <host> is an address of the
 * prod or staging Docker bridge (10.81.0.x, 10.82.0.x), us-metal01 or a <tier>-cliproxy name. Such a forward lets a script call CLIProxy with the
 * tier's key past Vent, so no call is recorded and the tier's Claude reserve and ChatGPT credits pay for it. measured: on 11-27 the user unit
 * cu-clf-tunnel (`ssh -N -L 18317:10.81.0.19:8317 us-metal01`, up since 11-25 21:30Z) carried a company-universe classifier's calls, and
 * prod CLIProxy logged 2,313 calls from 10.81.0.1 from 14:41Z to 15:13Z while the ChatGPT credits fell about 1,340 in an hour.
 */
const CLIPROXY_HOST = String.raw`(?:10\.8[12]\.0\.\d{1,3}|us-metal01|100\.113\.142\.90|(?:prod|staging)-cliproxy)`;
const CLIPROXY_FORWARD = new RegExp(String.raw`(?:\bssh\b.*\s-L\s*(?:\S+:)?\d+:${CLIPROXY_HOST}:8317\b|\bsocat\b.*\bTCP\d?:${CLIPROXY_HOST}:8317\b)`);

/** One flagged line per process in `ps` output (`pid=,args=` lines) on `box` that forwards a local port to a prod or staging CLIProxy. */
export function cliproxyForwards(ps: string, box: string, at: number): FlaggedSlice[] {
  return ps.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && CLIPROXY_FORWARD.test(match[2]!) ? [{ at, kind: "cliproxy_forward", excerpt: `${box} pid ${match[1]}: ${match[2]!.trim()}; a script behind this forward calls CLIProxy with a tier's key past Vent, unrecorded. Ask its owner to route through Vent and stop the forward`.slice(0, 600) }] : [];
  });
}

/** The process list of us-metal02 (this box) and the Mac (`ssh mac`); a box that cannot be read gets a gap line instead of a count. */
async function forwardReads(at: number): Promise<{ boxes: number; flagged: FlaggedSlice[] }> {
  const reads = await Promise.all([
    run("ps", ["-eo", "pid=,args="]).then(ps => ({ box: hostname().split(".")[0]!, ps })),
    run("ssh", ["-o", "BatchMode=yes", "mac", "ps -axo pid=,args="]).then(ps => ({ box: "mac", ps }), (error: unknown) => ({ box: "mac", error })),
  ]);
  const flagged: FlaggedSlice[] = [];
  let boxes = 0;
  for (const read of reads) {
    if ("error" in read) { flagged.push({ at, kind: "gap", excerpt: `cliproxy_forwards: the ${read.box} process list did not read (${String(read.error).split("\n")[0]})`.slice(0, 600) }); continue; }
    boxes++;
    flagged.push(...cliproxyForwards(read.ps, read.box, at));
  }
  return { boxes, flagged };
}

type Frame = { schema?: { fields?: { name: string }[] }; data?: { values?: unknown[][] } };

/** The rows of one SQL query on prod otel, by column name. */
async function rows(rawSql: string): Promise<Record<string, unknown>[]> {
  const now = Date.now();
  const body = await grafana("/api/ds/query", { method: "POST",
    body: JSON.stringify({ queries: [{ refId: "A", datasource: CLICKHOUSE, rawSql, format: 1 }], from: String(now - 300_000), to: String(now) }) }) as
    { results?: { A?: { error?: string; frames?: Frame[] } } };
  const result = body.results?.A;
  if (!result || result.error) throw new Error(`${rawSql.split("\n")[0]}: ${result?.error ?? "no result"}`);
  const frame = result.frames?.[0];
  const names = frame?.schema?.fields?.map(field => field.name) ?? [];
  return Array.from({ length: frame?.data?.values?.[0]?.length ?? 0 }, (_, i) => Object.fromEntries(names.map((name, column) => [name, frame?.data?.values?.[column]?.[i]])));
}

/** The runners up and the runner series read, from the one row of AIR_RUNNERS_QUERY; no row or no number is no sample. */
export function airRunners(row: Record<string, unknown> | undefined): { online: number; series: number } {
  if (typeof row?.value !== "number" || typeof row.series !== "number") throw new Error(`${AIR_RUNNERS_QUERY.split("\n")[0]}: no sample`);
  return { online: row.value, series: row.series };
}

/** The card's lights, headline first. A number its section could not read, or read over 0 things, is amber "not measured". */
export function boxLights({ metrics, n }: PrecheckOutput): Light[] {
  const count = (key: string): number | undefined => typeof n === "object" ? (n as Record<string, number>)[key] : undefined;
  return [
    light("infra risks with an alert firing", metrics.risks_firing, "<=", 0, "", count("risks_firing")),
    light("M1 Air CI runners online", metrics.air_runners_online, ">=", 9, "", count("air_runners_online")),
    light("OOM kills on the two metal boxes, 24 h", metrics.oom_kills_24h, "<=", 0, "", count("oom_kills_24h")),
    light("processes left by ended sessions on us-metal02", metrics.orphan_processes, "<=", 0, "", count("orphan_processes")),
  ];
}

/** n, the sample size of each duty metric: risks read, runner series seen, boxes with an OOM reading, process groups scanned. A failed read stays 0. */
export const SAMPLE_KEYS = ["risks_firing", "air_runners_online", "oom_kills_24h", "orphan_processes", "cliproxy_forwards"] as const;

async function byBox(rawSql: string): Promise<Map<string, number>> {
  return new Map((await rows(rawSql)).flatMap((row): [string, number][] => typeof row.box === "string" && typeof row.value === "number" ? [[row.box, row.value]] : []));
}

function run(command: string, args: string[]): Promise<string> {
  return new Promise((done, fail) => execFile(command, args, { maxBuffer: 16 << 20 }, (error, stdout) =>
    error && (error as { code?: unknown }).code !== 1 ? fail(error) : done(stdout)));
}

async function procOomKills(box: string): Promise<OomKills> {
  const kills = Number(/^oom_kill (\d+)$/m.exec(await readFile("/proc/vmstat", "utf8"))?.[1]);
  const uptime = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]);
  if (!Number.isFinite(kills)) throw new Error("/proc/vmstat has no oom_kill line");
  return { box, kills, sinceBootAt: Date.now() - uptime * 1000 };
}

/** Splits each box's 24 h kills at the newest time a fix step explains: the kills up to it are explained, the rest are read again after it. */
async function explain(boxes: OomKills[], explained: Map<string, Explained>, at: number): Promise<void> {
  await Promise.all(boxes.map(async entry => {
    const by = explained.get(entry.box);
    if (!by || entry.sinceBootAt || by.until <= at - 86_400_000) return;
    const after = by.until >= at ? 0 : Math.min(entry.kills, Math.max(0, (await byBox(oomSinceQuery(entry.box, Math.max(60, Math.floor((at - by.until) / 1000))))).get(entry.box) ?? 0));
    Object.assign(entry, { explained: entry.kills - after, by });
  }));
}

/** The kernel lines match _TRANSPORT=kernel, because `journalctl -k` reads only the current boot: after us-metal02's reboot at 11:31Z on 11-08 the
 * 23:48Z heavy scope kill of 11-07 read as outside heavy scopes. */
async function oomBoxes(at: number): Promise<OomKills[]> {
  const [kills, last, explained] = await Promise.all([byBox(OOM_KILLS_QUERY), byBox(OOM_LAST_QUERY), parseExplained(EXPLAINED_KILLS)]);
  const boxes: OomKills[] = [...kills].map(([box, count]) => ({ box, kills: count, ...last.has(box) ? { lastAt: last.get(box)! } : {} }));
  await explain(boxes, explained, at);
  const here = hostname().split(".")[0]!;
  if (!(BOXES as readonly string[]).includes(here)) return boxes;
  if (!kills.has(here)) boxes.push(await procOomKills(here));
  const entry = boxes.find(box => box.box === here)!;
  const journal = (args: string[]): Promise<string> => run("journalctl", ["--no-pager", ...args]);
  const since = entry.sinceBootAt ? new Date(entry.sinceBootAt).toISOString() : entry.explained !== undefined ? new Date(entry.by!.until).toISOString() : "-24h";
  const [lines, starts] = await Promise.all([journal(["_TRANSPORT=kernel", "--since", since, "-o", "short-unix", "-g", "oom-kill:"]),
    journal(["--user", "--since", "-7d", "-o", "cat", "-g", "^Started (run|heavy)-.*choom -n 500"])]);
  Object.assign(entry, splitOomLines(lines, starts));
  return boxes;
}

/** One flagged line per group the run stops and per group with no owner, largest first, and one line with what the stop signalled. */
export function orphanLines(reading: Reading, stopped: { signalled: number[]; killed: number[]; containers: string[] } | null, at: number): FlaggedSlice[] {
  const bySize = <T extends { bytes: number }>(groups: readonly T[]): T[] => [...groups].sort((a, b) => b.bytes - a.bytes);
  const lines: FlaggedSlice[] = bySize(reading.stop).map(group => ({ at, kind: missedByReaper(group, reading.verdicts, at) ? "orphan" : "orphan_due", excerpt: describe(group, at, reading.verdicts).slice(0, 600) }));
  lines.push(...bySize(reading.unknown).map(group => ({ at, kind: "orphan_unknown", excerpt: `${describe(group, at, reading.verdicts)}; listed, not stopped`.slice(0, 600) })));
  if (reading.listFailure) lines.push({ at, kind: "gap", excerpt: `orphan_processes: ${reading.listFailure}, so each top-level session not in the roster was held as live this run` });
  if (stopped) lines.push({ at, kind: "orphan_stopped", excerpt: `sent SIGTERM to ${stopped.signalled.length} orphan processes and SIGKILL to the ${stopped.killed.length} still running 10 s later${stopped.containers.length ? `, and stopped the containers ${stopped.containers.join(", ")}` : ""}` });
  return lines;
}

/** Reads the orphans of this box and stops the ones whose owner ended over 1 h ago; only us-metal02 runs it, the box this chat owns. */
async function orphans(at: number): Promise<{ reading: Reading; lines: FlaggedSlice[] } | null> {
  const registry = await loadHosts();
  const here = selfHost(registry)?.name;
  if (here !== "us-metal02") return null;
  const { rows, reading } = await readOrphans(defaultContext(here, at), hostMatcher(registry.hosts));
  const stopped = reading.stop.length ? await stopGroups(reading.stop, rows, liveStopSource) : null;
  return { reading, lines: orphanLines(reading, stopped, at) };
}

/**
 * The five reads run at once, each with its own flagged lines kept in section order. The 20:12 KST run on 11-08 took 118 s in sequence; timed
 * apart that day, the orphan read took 107 s (29 s of it `prime-agent list --all`) and the OOM journal reads 39 s, so in sequence they summed past
 * the duty's 90 s target, and the runner query that ran last answered "fetch failed".
 */
async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  const owner = process.argv[2];
  if (!output || !owner) { process.stderr.write("vps-boxes: needs OUTPUT_FILE and the owner's name in owners.json\n"); process.exit(2); }
  const at = Date.now();
  const n: Record<(typeof SAMPLE_KEYS)[number], number> = { risks_firing: 0, air_runners_online: 0, oom_kills_24h: 0, orphan_processes: 0, cliproxy_forwards: 0 };
  const result: PrecheckOutput = { metrics: {}, flagged: [], n };
  const section = async (name: string, read: (flagged: FlaggedSlice[]) => Promise<void>): Promise<FlaggedSlice[]> => {
    const flagged: FlaggedSlice[] = [];
    try { await read(flagged); }
    catch (error) { flagged.push({ at, kind: "source_error", excerpt: `${name}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) }); }
    return flagged;
  };
  const sections = await Promise.all([
    section("risks_firing", async flagged => {
      if (!process.env.LAST_RUNS_FILE) throw new Error("LAST_RUNS_FILE is not set, so the duty folder that holds infra-risks.json is unknown");
      const file = parseRisks(JSON.parse(await readFile(join(dirname(process.env.LAST_RUNS_FILE), "infra-risks.json"), "utf8")));
      const active = await readGrafanaAlerts(GRAFANA_CONFIG);
      if (!active) throw new Error(`${GRAFANA_CONFIG} is missing`);
      const { firing, recovering } = splitByRuleState(active, parseAlertingSets(await grafana("/api/prometheus/grafana/api/v1/rules?state=firing")));
      const rules = await grafana("/api/v1/provisioning/alert-rules").catch(() => null) as { uid: string }[] | null;
      const counted = countRisks(file, firing, rules ? new Set(rules.map(rule => rule.uid)) : null, at, recovering);
      result.metrics.risks_firing = counted.firing;
      flagged.push(...counted.flagged);
      if (file.page) flagged.push({ at, kind: "page", excerpt: `risk page: ${file.page}` });
      n.risks_firing = file.risks.length;
    }),
    section("alerts_firing", async flagged => {
      const session = (await readOwnersFor(GRAFANA_CONFIG, homedir()))?.owners[owner];
      if (!session) throw new Error(`owners.json names no session for owner ${JSON.stringify(owner)}`);
      const counted = alertsFiring(await readFiringRules(BRIDGE_FILE, session), at);
      result.metrics.alerts_firing = counted.count;
      flagged.push(...counted.flagged);
    }),
    section("oom_kills_24h", async flagged => {
      const boxes = await oomBoxes(at);
      const counted = oomKills24h(boxes, at);
      result.metrics.oom_kills_24h = counted.kills;
      result.metrics.heavy_scope_kills = counted.heavy;
      result.metrics.oom_kills_explained = counted.explained;
      result.windowMs = { oom_kills_24h: counted.windowMs };
      if (counted.lastEventAt !== undefined) result.lastEventAt = { oom_kills_24h: counted.lastEventAt };
      flagged.push(...counted.flagged);
      n.oom_kills_24h = boxes.length;
    }),
    section("orphan_processes", async flagged => {
      const found = await orphans(at);
      if (!found) return;
      result.metrics.orphan_processes = found.reading.orphan_processes;
      result.metrics.orphan_processes_due = found.reading.orphan_due;
      result.metrics.orphan_processes_unknown = found.reading.orphan_unknown;
      flagged.push(...found.lines);
      n.orphan_processes = found.reading.groups;
    }),
    section("cliproxy_forwards", async flagged => {
      const read = await forwardReads(at);
      result.metrics.cliproxy_forwards = read.flagged.filter(line => line.kind === "cliproxy_forward").length;
      flagged.push(...read.flagged);
      n.cliproxy_forwards = read.boxes;
    }),
    section("air_runners_online", async () => {
      const runners = airRunners((await rows(AIR_RUNNERS_QUERY))[0]);
      result.metrics.air_runners_online = runners.online;
      n.air_runners_online = runners.series;
    }),
  ]);
  result.flagged!.push(...sections.flat());
  await writeFile(output, JSON.stringify({ lights: boxLights(result), ...result }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
