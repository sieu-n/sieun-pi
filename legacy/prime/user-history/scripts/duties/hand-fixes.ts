import { realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { readFile, readlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BoardStore } from "../../src/chat-board-store.ts";
import type { DutyMetric, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { dutyChat } from "./duty-chat.ts";
import { type DsQuery, DAY, PG, REPO, SOURCE_DEADLINE_MS, grafanaClient, num, readGrafanaAuth, settle, sqlRows, unmeasuredFlag, utc } from "./estate-reads.ts";

/**
 * The Hand fixes designed duty's precheck for launch main bro (`node --import tsx scripts/duties/hand-fixes.ts`). Code only, no model call, reads
 * only. The owner (10-14 01:30Z) asked that every fault fixed by hand become a design that fixes itself, and rule c63 says each hand fix starts
 * a design job the same turn. This check finds the hand fixes made since its last run and matches each to a fault in hand-fixes.faults.json:
 * - config_audit on prod and staging Postgres through Grafana (estate_pg_prod, estate_pg_stg, user grafana_ro); /ops/controls writes land there;
 * - ig_engage_account_events of kind status on prod and staging, with the actor the writer's status context names (an actor in
 *   automatic_writers.engage_actors is a tool whose status writes are the product's own, such as engage_world_move.py's `world_move`);
 * - each fault's design refs: board steps in any chat, or a branch or commit in the auto-sns-agent checkout;
 * - us-metal01 over one read-only ssh: containers with no compose service (one-off containers) and running docker exec sessions in app containers;
 * - this Mac's processes started from an agent session folder whose script writes to prod or staging config.
 * The fault list and the audit behind it: auto-sns-agent sessions/2026/10/14/1044-self-healing-audit (findings.html, duty-spec.html).
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const DUTY_FILE = join(HERE, "hand-fixes.duty.json");
export const REGISTRY_FILE = join(HERE, "hand-fixes.faults.json");
// us-metal01 over the tailnet; its public port 22 closes (auto-sns-agent 28fe2c45c4, ssh step 3).
const BOX = "root@us-metal01.tail0c093d.ts.net";

/*
 * Targets in hand-fixes.duty.json, all <= 0, and their sources (rule c75: one headline and at most 3 supporting metrics):
 * - faults_without_job, the headline: rule c63, every hand fix starts a design job, and the owner, 10-14, "자체적으로 고쳐질 수 있게 설계를
 *   바꾸는게 니 역할이야"; a fault with no live or done design is one nobody is making fix itself. It also counts the faults this check files
 *   (filedAfter), one for each hand write kind no listed fault covers, from the run that first sees it until the registry lists a fault for it.
 * - undesigned_hand_fixes: a hand fix with no listed fault and no filed one has no design. A writer names its fault at the start of the reason
 *   (`F<n>: `, the ops write routes' `fault` field), which wins over the tag, the keys and the prose.
 * - repeats_after_design: a hand fix in the last 24 h for a fault whose design shipped means the design did not fix it. Shipped is every board
 *   step done, every `commit:` design in the release prod ran at the fix (afterDesign), and the fix not before done_at, or with no done_at
 *   not before the run that first read the steps done (doneSeenAfter). Both 24 h metrics
 *   count the fixes since 24 h ago, as the duty labels say, while the read also reaches back to the last run's mark after a skipped day.
 *   Each gives its 24 h window and `lastEventAt`, the newest fix it counts, so a run that read no new fix since the run before reads the count
 *   as aging out (`MetricStreak.quietSince`) and asks for no new root-cause job. On 11-24 this chat's d3 verify runs of 08:23Z, 08:24Z and
 *   08:38Z read repeats_after_design 4, all four F31 writes of 00:06Z to 05:01Z, and the 08:38Z run's job brief said p379 did not move it.
 * - hand_run_processes: session_loops_writing plus unsupervised_box_processes, both kept in the run detail. The box stop loop ran in an agent
 *   session and was down 08:50-13:52Z on 10-13 when that session hung (board s165); the hand-started acquisition writer (docker exec) died in
 *   promote 9's restart and the writer fell 66 min behind (s160); the one-off copy container's idle prod session held promote 9 (s154).
 * - source_errors is run detail. A source that failed turns every metric it feeds (NEEDS) into a miss and keeps its source_error flag.
 * The schedule, daily, is the owner's "daily check" in the audit brief. timeoutMs 120000 is the runner's soft target, PRECHECK_TARGET_MS.
 */

/**
 * How a config hand fix finds its fault, strongest evidence first. config_reason_tag is the writer's own label at the start of the reason
 * ("watch_proxy abort: ...", "TikTok Shop prod watch --act: ..."), so it wins over the keys. config_reason_regex is a cause named anywhere in
 * the prose and only decides when no key matches, because prose also names things that did not happen: audit 13533 on 10-16 raised census
 * rates with the words "no box stop since 00:40Z" and read as a guard repeat of F2 instead of a lane rate change of F1.
 */
export interface FaultMatch {
  config_key_prefixes?: string[]; config_reason_tag?: string; config_reason_regex?: string;
  engage_event?: { kind: string; outcomes: string[] }; mac_process_regex?: string; box_exec_regex?: string; box_container_regex?: string;
}
/**
 * A fault's design work, one ref each: `pN` (a step on this chat's board), `<chat id>/pN` (a step on another chat's board), `branch:<name>` or
 * `commit:<sha>` (in the auto-sns-agent checkout, for work no board tracks).
 */
/**
 * `done_at` is the floor of when the design went live; a hand fix before it is not a repeat. A fault with `commit:` refs also needs every one
 * of them in the prod release that ran at the fix (Deploy, releaseHolds), and with neither readable its repeats are not measured.
 */
export interface Fault { id: string; title: string; designs: string[]; owner: string; match: FaultMatch; done_at?: string }
/** config_sources names a supervised writer by config_audit.source, for an actor such as metal that also writes by hand. */
/** engage_actor_prefixes names engage writers by the start of the actor, such as `alembic:` for a data migration's `alembic:<revision>`. */
/**
 * fill_keys_file is the auto-sns-agent file whose `NAME = "key"` lines name the crawler's run-once walks, and withFillActors reads it into
 * fill_actors. Each walk writes config_audit with its key as actor and source, so a new walk reads as automatic with no registry edit: on 11-30
 * contact_bad_local_fill and on 12-03 contact_www_fill (staging audit 26169) each read as an F34 repeat until someone listed it by hand.
 */
export interface Registry {
  automatic_writers: { config_actors: string[]; config_sources?: string[]; engage_actors?: string[]; engage_actor_prefixes?: string[]; fill_keys_file?: string; fill_actors?: string[] };
  exempt: { config_reason_regex: string; config_key_regex?: string; declared_cap_regex?: string; box_exec_regex?: string };
  faults: Fault[];
}

export type World = "prod" | "staging";
/** `cleared` is a row whose new value is empty: it deletes the hand row, so the key reads its code default again. */
/**
 * `value` is the row's new value. `declared` is set by measure on a row of a key in exempt.declared_cap_regex whose value equals that key's
 * default committed in crawler-v3 settings at the write (declaredCaps), so the write only applies a committed lane cap.
 */
export interface AuditRow { id: number; ts: number; actor: string; key: string; reason: string; source: string; cleared?: boolean; value?: string; declared?: boolean }
/** `detail` is the reason the writer's status context named (ig_engage_account_events.detail). */
export interface StatusEvent { accountId: number; at: number; outcome: string; errorCode: string; actor: string; detail: string }
export interface BoardStep { id: string; status: string; job?: string }
/** What a design ref resolves to: a board step's status, or whether a branch or commit exists. */
export type RefState = { kind: "step"; status: string | null } | { kind: "git"; exists: boolean };
/**
 * `oneoff` is set for a container scripts/copy-oneoff.sh started: its virev.expires_at in unix seconds (null when unreadable), docker
 * restart policy, virev.follow_release label, and whether its tier's boot relaunch (virev-oneoff-boot@<tier>.service) is enabled on the box.
 */
/** `networks` is the docker networks it joins, or undefined when the read did not list them. */
export interface BoxContainer { name: string; status: string; service: string; oneoff?: { expiresAt: number | null; restart: string; followRelease: boolean; bootRelaunch: boolean }; networks?: string[]; image?: string; created?: string; imageId?: string; autoRemove?: boolean }
/**
 * `id` is the docker exec id; `lasted` is whether it still ran at the read's second sample, or undefined when the read took none. `text` is
 * the exec's script with its same-folder imports, read on the box through /proc/<exec Pid>/root, or undefined when it could not be read.
 */
export interface BoxExec { container: string; service: string; running: boolean; command: string; networks?: string[]; id?: string; lasted?: boolean; text?: string }
export interface MacProcess { pid: number; command: string; script: string | null; writes: boolean }
/**
 * A process on the box that an ssh session left running on its own, with its script's text: parent pid 1 in a session-*.scope (nohup,
 * setsid), or the main process of a transient systemd-run unit, which no file in the repo declares and a reboot drops.
 */
export interface HostLoop { pid: number; command: string; text: string }

/**
 * A prod release going live: deploy.sh's `<time> prod deploy <sha12> ok` line in /srv/prod/releases/deploy.log on us-metal01. On 10-18 F18 read
 * as shipped from the start because its board step was done, while its design e0d09f5a42 reached prod only at 12:31:13Z (43490e7e9f, promote 12).
 */
export interface Deploy { at: number; release: string }
/** Whether a fault's `commit:` designs ran on prod at a time: `none` when it names no commit. */
export type OnProd = "none" | "live" | "not_live" | "unknown";

/** One hand fix: config rows or engage status events written together (same world, actor and reason in one minute) count once. */
export interface HandFix { source: string; at: number; what: string; text: string }
export type Verdict = { kind: "automatic" } | { kind: "exempt" } | { kind: "fault"; fault: Fault } | { kind: "undesigned" };
export type StepState = "none" | "live" | "done";

export type Source = "grafana auth" | "registry" | "board" | "box" | "mac" | "prod deploys" | "declared caps" | `${World} config` | `${World} engage`;
const WORLDS: readonly World[] = ["prod", "staging"];
const READS: readonly Source[] = ["registry", "prod config", "staging config", "prod engage", "staging engage", "declared caps"];
export const NEEDS: Readonly<Record<string, readonly Source[]>> = {
  faults_without_job: ["registry", "board"], undesigned_hand_fixes: READS, repeats_after_design: [...READS, "board"], hand_run_processes: ["mac", "box"],
};

/**
 * An HTTP write to /ops/controls or /ops/config: a POST, PUT, PATCH or DELETE (a requests or httpx call, a method string, curl -X or a
 * curl body) on the same line as the path or on the line next to it. Naming the path is not a write: at 01:10Z on 10-21 the crawler prod
 * read-backs' ro.py, which only sends GET /ops/controls through a generic ops(env, method, path) helper and POSTs Grafana ds/query reads,
 * counted as 2 hand writers. A write through such a helper, `ops(env, "POST", ...)`, still counts.
 */
const WRITE_METHOD = String.raw`(?:\.(?:post|put|patch|delete)\(|["'](?:POST|PUT|PATCH|DELETE)["']|-X\s*(?:POST|PUT|PATCH|DELETE)\b|--data(?:-raw|-binary)?\b|\s-d\s)`;
const OPS_PATH = String.raw`/ops/(?:controls|config)\b`;
const NEAR = String.raw`[^\n]{0,200}(?:\n[^\n]{0,200})?`;
export const OPS_WRITE = new RegExp(`${WRITE_METHOD}${NEAR}${OPS_PATH}|\\bops\\([^)\\n]*["'](?:POST|PUT|PATCH|DELETE)["']|${OPS_PATH}${NEAR}(?:method\\s*[=:]\\s*["'](?:POST|PUT|PATCH|DELETE)|-X\\s*(?:POST|PUT|PATCH|DELETE)\\b)`, "i");
/** A script that changes prod or staging control state: /ops writes, the set_controls API, config table writes, Check now, proxy or engage account rows. */
export const WRITES = new RegExp(`${OPS_WRITE.source}|\\bset_controls\\(|\\bUPDATE\\s+config\\b|\\bINSERT\\s+INTO\\s+config(?:_audit)?\\b|watchTargets:refresh|\\bUPDATE\\s+(?:proxy_endpoints|ig_engage_accounts)\\b`, "i");
/** Data stores where other duties' read-only psql runs through docker exec; an exec there is not a hand-started worker. */
const DATA_SERVICES = new Set(["postgres", "clickhouse", "redis", "kafka", "opensearch", "langfuse-postgres", "langfuse-redis", "hdx-mongo"]);

export function parseRegistry(value: unknown): Registry {
  const registry = value as Registry;
  if (!registry?.automatic_writers || !Array.isArray(registry.automatic_writers.config_actors) || !registry.exempt?.config_reason_regex || !Array.isArray(registry.faults))
    throw new Error("hand-fixes.faults.json needs automatic_writers.config_actors, exempt.config_reason_regex and faults");
  const engage = registry.automatic_writers.engage_actors;
  if (engage !== undefined && !(Array.isArray(engage) && engage.every(actor => typeof actor === "string" && actor.trim())))
    throw new Error("automatic_writers.engage_actors is not a list of actor names");
  const prefixes = registry.automatic_writers.engage_actor_prefixes;
  if (prefixes !== undefined && !(Array.isArray(prefixes) && prefixes.every(prefix => typeof prefix === "string" && prefix.trim())))
    throw new Error("automatic_writers.engage_actor_prefixes is not a list of actor prefixes");
  for (const fault of registry.faults) {
    if (!/^F\d+$/.test(fault.id) || !fault.title || !fault.match || !Array.isArray(fault.designs)) throw new Error(`fault ${String(fault.id)}: id F<n>, title, designs and match`);
    if (fault.done_at !== undefined && Number.isNaN(Date.parse(fault.done_at))) throw new Error(`fault ${fault.id}: done_at ${fault.done_at} is not a time`);
    for (const ref of fault.designs) if (!/^(?:branch:\S+|commit:[0-9a-f]{7,40}|(?:[0-9a-f-]{36}\/)?p\d+)$/.test(ref)) throw new Error(`fault ${fault.id}: design ref ${ref} is not pN, <chat id>/pN, branch:<name> or commit:<sha>`);
    if (registry.exempt.box_exec_regex) new RegExp(registry.exempt.box_exec_regex);
    if (registry.exempt.config_key_regex !== undefined && typeof registry.exempt.config_key_regex !== "string") throw new Error("exempt.config_key_regex is not a string");
    if (registry.exempt.config_key_regex) new RegExp(registry.exempt.config_key_regex);
    if (registry.exempt.declared_cap_regex) new RegExp(registry.exempt.declared_cap_regex);
    for (const pattern of [fault.match.config_reason_tag, fault.match.config_reason_regex, fault.match.mac_process_regex, fault.match.box_exec_regex, fault.match.box_container_regex])
      if (pattern) new RegExp(pattern);
  }
  return registry;
}

/** Config rows grouped into hand fixes: rows of one world, actor, source and reason written in the same minute are one change. */
export function groupAudit(world: World, rows: readonly AuditRow[]): (HandFix & { actor: string; writer: string; keys: string[]; cleared: boolean; declared: boolean })[] {
  const groups = new Map<string, HandFix & { actor: string; writer: string; keys: string[]; cleared: boolean; declared: boolean }>();
  for (const row of rows) {
    const id = `${row.actor}\u0000${row.source}\u0000${row.reason}\u0000${Math.floor(row.ts / 60_000)}`;
    const group = groups.get(id);
    if (group) { if (!group.keys.includes(row.key)) group.keys.push(row.key); group.cleared &&= row.cleared === true; group.declared &&= row.declared === true; continue; }
    groups.set(id, { source: `${world} config`, at: row.ts, what: `audit ${row.id}`, text: row.reason, actor: row.actor, writer: row.source, keys: [row.key],
      cleared: row.cleared === true, declared: row.declared === true });
  }
  return [...groups.values()].map(group => ({ ...group, what: `${group.what} ${group.keys.join(",")}`.slice(0, 160) }));
}

/** The fault id a writer names at the start of the reason; crawler-v3's ops write routes store their `fault` field as `F<n>: <reason>`. */
const NAMED_FAULT = /^(F\d+): /;

/**
 * A change that only deletes hand rows of keys other than pauses hands each key back to its code default, so nothing is steered by hand: on
 * 10-19 at 15:33Z staging audit 14348 emptied 12 staging rate rows so the staging tier defaults applied, and read as an F1 repeat. Deleting a
 * pause row still counts, because that is a hand unpause.
 */
const handsBack = (fix: { keys: readonly string[]; cleared?: boolean }): boolean =>
  fix.cleared === true && fix.keys.length > 0 && !fix.keys.some(key => key.startsWith("pause."));

/**
 * A change that only sets keys the registry's exempt.config_key_regex names is design: owner rule c170 (10-26) has operators set a lane's fixed
 * cap by hand from measured good reads, and prod audit 16886 (meta_ads.walker_sessions_max = 360, 10-28 03:51Z) read as an F1 hand fix.
 */
const capsOnly = (fix: { keys: readonly string[] }, regex?: string): boolean => {
  if (!regex) return false;
  const cap = new RegExp(regex);
  return fix.keys.length > 0 && fix.keys.every(key => cap.test(key));
};

/** The run-once walk keys of a crawler-v3 backfill file: each top-level `NAME = "key"` string constant. */
export const fillKeys = (text: string): string[] => [...text.matchAll(/^[A-Z][A-Z0-9_]* = "([a-z][a-z0-9_]*)"$/gm)].map(match => match[1]!);

/** The registry with fill_actors read from its fill_keys_file; a file that does not read fails the registry source. */
export async function withFillActors(value: unknown, read: (file: string) => Promise<string>): Promise<unknown> {
  const registry = value as Registry;
  const file = registry?.automatic_writers?.fill_keys_file;
  if (!file) return value;
  const keys = fillKeys(await read(file));
  if (!keys.length) throw new Error(`fill_keys_file ${file} names no walk key`);
  return { ...registry, automatic_writers: { ...registry.automatic_writers, fill_actors: keys } };
}

export function classifyConfig(fix: { actor: string; writer?: string; keys: readonly string[]; text: string; cleared?: boolean; declared?: boolean }, registry: Registry): Verdict {
  const automatic = registry.automatic_writers;
  if (automatic.config_actors.includes(fix.actor) || (fix.writer && automatic.config_sources?.includes(fix.writer))) return { kind: "automatic" };
  if (fix.writer === fix.actor && automatic.fill_actors?.includes(fix.actor)) return { kind: "automatic" };
  if (new RegExp(registry.exempt.config_reason_regex).test(fix.text) || handsBack(fix) || capsOnly(fix, registry.exempt.config_key_regex) || fix.declared === true)
    return { kind: "exempt" };
  const named = NAMED_FAULT.exec(fix.text)?.[1];
  if (named) { const listed = registry.faults.find(item => item.id === named); return listed ? { kind: "fault", fault: listed } : { kind: "undesigned" }; }
  const fault = registry.faults.find(item => item.match.config_reason_tag && new RegExp(`^(?:${item.match.config_reason_tag})`).test(fix.text)) ??
    registry.faults.find(item => item.match.config_key_prefixes?.some(prefix => fix.keys.some(key => key.startsWith(prefix)))) ??
    registry.faults.find(item => item.match.config_reason_regex && new RegExp(item.match.config_reason_regex).test(fix.text));
  return fault ? { kind: "fault", fault } : { kind: "undesigned" };
}

/**
 * A status event is a hand fix only when a fault names its kind and outcome; other status writes (imports, parks) are the product's own, and so
 * is any write whose actor automatic_writers.engage_actors lists: on 11-07 18:44Z engage_world_move.py's `world_move` set 18 accounts moved
 * back to prod active, and d3 read them as F5 repeats. An actor that starts with an engage_actor_prefixes entry is the product's own too, such as
 * `alembic:<revision>`, a data migration that ships with a deploy.
 */
export function classifyEvent(event: Omit<StatusEvent, "detail">, registry: Registry): Verdict | null {
  const fault = registry.faults.find(item => item.match.engage_event?.kind === "status" && item.match.engage_event.outcomes.includes(event.outcome));
  if (!fault) return null;
  const automatic = registry.automatic_writers;
  return automatic.engage_actors?.includes(event.actor) || automatic.engage_actor_prefixes?.some(prefix => event.actor.startsWith(prefix)) ? { kind: "automatic" } : { kind: "fault", fault };
}

/**
 * A fault's design state from its refs: done when it has board steps and every one is done; live when any step is open (todo, doing, blocked)
 * or any branch or commit exists; none otherwise (no refs, missing or dropped steps, no git ref).
 */
export function stepState(fault: Fault, refs: ReadonlyMap<string, RefState>): StepState {
  const states = fault.designs.map(ref => refs.get(ref));
  const steps = states.filter((state): state is { kind: "step"; status: string | null } => state?.kind === "step" && state.status !== null && state.status !== "dropped");
  if (steps.length && steps.length === states.filter(state => state?.kind === "step").length && steps.every(state => state.status === "done")) return "done";
  if (steps.some(state => state.status !== "done") || states.some(state => state?.kind === "git" && state.exists)) return "live";
  return "none";
}

/** Each step ref's status from the boards (`pN` is `chat`'s, the duty's own), or null when that board or step is missing. */
export function stepRefs(faults: readonly Fault[], boards: ReadonlyMap<string, ReadonlyMap<string, BoardStep>>, chat: string): Map<string, RefState> {
  const refs = new Map<string, RefState>();
  for (const ref of faults.flatMap(fault => fault.designs)) {
    if (ref.startsWith("branch:") || ref.startsWith("commit:")) continue;
    const [board, step] = ref.includes("/") ? ref.split("/") as [string, string] : [chat, ref];
    refs.set(ref, { kind: "step", status: boards.get(board)?.get(step)?.status ?? null });
  }
  return refs;
}

/** The release prod ran at `at`: the last ok deploy at or before it, or undefined before the first logged one. */
export const releaseAt = (deploys: readonly Deploy[], at: number): Deploy | undefined =>
  deploys.reduce<Deploy | undefined>((last, deploy) => deploy.at <= at && (!last || deploy.at >= last.at) ? deploy : last, undefined);

/** Whether every `commit:` design of the fault was in the release prod ran at `at`; `held` maps a checked release to the commit refs it holds. */
export function designOnProd(fault: Fault, at: number, deploys: readonly Deploy[] | undefined, held: ReadonlyMap<string, ReadonlySet<string>>): OnProd {
  const commits = fault.designs.filter(ref => ref.startsWith("commit:"));
  if (!commits.length) return "none";
  const release = deploys && releaseAt(deploys, at);
  const holds = release && held.get(release.release);
  if (!holds) return "unknown";
  return commits.every(ref => holds.has(ref)) ? "live" : "not_live";
}

/** The commit designs of `fault` that the prod release at `at` does not hold, so the design_not_on_prod line names only those: on 11-26 F15 listed
 * all 9 of its commits, 8 of them live, and the line's 600 characters ended before the next fault's. */
export function missingOnProd(fault: Fault, at: number, deploys: readonly Deploy[] | undefined, held: ReadonlyMap<string, ReadonlySet<string>>): string[] {
  const release = deploys && releaseAt(deploys, at);
  const holds = release ? held.get(release.release) : undefined;
  return fault.designs.filter(ref => ref.startsWith("commit:") && !holds?.has(ref)).map(ref => ref.slice(0, "commit:".length + 10));
}

/** Whether a hand fix at `at` came after the fault's design shipped: its steps done, its commits on prod, and not before its done_at. */
export function afterDesign(fault: Fault, at: number, refs: ReadonlyMap<string, RefState>, deploys: readonly Deploy[] | undefined,
  held: ReadonlyMap<string, ReadonlySet<string>>, seenDone: number): boolean | "unknown" {
  if (stepState(fault, refs) !== "done") return false;
  const floor = fault.done_at ? Date.parse(fault.done_at) : null;
  const prod = designOnProd(fault, at, deploys, held);
  if (prod === "unknown" && floor === null) return "unknown";
  return prod !== "not_live" && at >= (floor ?? (prod === "none" ? seenDone : at));
}

/**
 * When a run first read each fault's steps done, kept until a step reopens. A board step has no done time, so with no done_at this is the
 * floor of the repeats of a fault with no commit design, whose prod release dates it otherwise: on 10-19 the Crawler VP closed F1's p170 at 15:15Z, and the next run counted all 588 F1 writes of the
 * day before it as repeats.
 */
export function doneSeenAfter(registry: Registry, refs: ReadonlyMap<string, RefState>, previous: Readonly<Record<string, number>>, now: number): Record<string, number> {
  return Object.fromEntries(registry.faults.filter(fault => stepState(fault, refs) === "done").map(fault => [fault.id, previous[fault.id] ?? now]));
}

/**
 * The ssh output: `C<TAB>name<TAB>status|service|execids|oneoff|expires_at|restart|networks|image|created|follow_release|image_id|auto_remove` per container,
 * `E<TAB>name<TAB><exec json>` per exec session, `H<TAB>pid<TAB><base64 json {command, text}>` per detached session process,
 * `D<TAB>time<TAB>sha12` per ok prod deploy, and `B<TAB>tier<TAB><systemctl is-enabled>|<script>` per tier's one-off boot relaunch.
 */
export function parseBox(text: string): { containers: BoxContainer[]; execs: BoxExec[]; hosts: HostLoop[]; deploys: Deploy[] } {
  const containers: BoxContainer[] = [];
  const execs: BoxExec[] = [];
  const hosts: HostLoop[] = [];
  const deploys: Deploy[] = [];
  const service = new Map<string, string>();
  const nets_ = new Map<string, string[]>();
  const still = new Set<string>();
  const texts = new Map<string, string>();
  const relaunched = new Set<string>();
  let resampled = false;
  for (const line of text.split("\n")) {
    const [tag, name, rest] = line.split("\t");
    if (!name || rest === undefined) continue;
    if (tag === "C") {
      const [status = "", svc = "", , oneoff = "", expires = "", restart = "", nets, image, created, follow, imageId, autoRemove] = rest.split("|");
      const expiresAt = /^\d+$/.test(expires) ? Number(expires) : null;
      const networks = nets === undefined ? undefined : nets.split(",").filter(Boolean);
      containers.push({ name, status, service: svc, ...(oneoff === "true" ? { oneoff: { expiresAt, restart, followRelease: follow === "true", bootRelaunch: false } } : {}), ...(networks ? { networks } : {}), ...(image ? { image, created: created ?? "" } : {}), ...(imageId ? { imageId } : {}), ...(autoRemove ? { autoRemove: autoRemove === "true" } : {}) });
      service.set(name, svc);
      if (networks) nets_.set(name, networks);
    } else if (tag === "B") {
      if (rest === "enabled|script") relaunched.add(name);
    } else if (tag === "D") {
      const at = Date.parse(name);
      if (!Number.isNaN(at) && /^[0-9a-f]{12,40}$/.test(rest)) deploys.push({ at, release: rest });
    } else if (tag === "H") {
      const host = JSON.parse(Buffer.from(rest, "base64").toString("utf8")) as { command?: string; text?: string };
      hosts.push({ pid: Number(name), command: host.command ?? "", text: host.text ?? "" });
    } else if (tag === "E") {
      const exec = JSON.parse(rest) as { ID?: string; Running?: boolean; ProcessConfig?: { entrypoint?: string; arguments?: string[] } };
      const networks = nets_.get(name);
      execs.push({ container: name, service: service.get(name) ?? "", running: exec.Running === true,
        command: [exec.ProcessConfig?.entrypoint ?? "", ...(exec.ProcessConfig?.arguments ?? [])].join(" ").trim(), ...(networks ? { networks } : {}),
        ...(exec.ID ? { id: exec.ID } : {}) });
    } else if (tag === "X") {
      const read = JSON.parse(Buffer.from(rest, "base64").toString("utf8")) as { id?: string; text?: string };
      if (read.id && typeof read.text === "string") texts.set(read.id, read.text);
    } else if (tag === "R") {
      resampled = true;
      for (const id of rest.split(/\s+/).filter(Boolean)) still.add(id);
    }
  }
  if (resampled) for (const exec of execs) if (exec.id) exec.lasted = still.has(exec.id);
  for (const exec of execs) { const text = exec.id ? texts.get(exec.id) : undefined; if (text !== undefined) exec.text = text; }
  const tierOf = (name: string): string => /^virev-(prod|staging)-/.exec(name)?.[1] ?? "";
  const withBoot = containers.map(container => container.oneoff ? { ...container, oneoff: { ...container.oneoff, bootRelaunch: relaunched.has(tierOf(container.name)) } } : container);
  return { containers: withBoot, execs, hosts, deploys };
}

/**
 * What a box script writes to prod or staging: WRITES, an SQL write, an HTTP write to /ops/, a call to an /ops/ action other than
 * controls and config (a seed or reconcile), a detached docker exec (a hand-started worker), a
 * docker cp into a container or pg_repack. On 10-18 at 17:2xZ us-metal01 ran 7 such loops that ssh sessions left behind, which the
 * docker exec read never saw: the census, Meta Ads and TikTok Shop watchers that start the /tmp writers again after a restart, two Meta
 * Ads walk UPDATE loops and a census bio seed.
 */
export const HOST_WRITES = new RegExp(`${WRITES.source}|\\b(?:UPDATE\\s+\\w+(?:\\s+\\w+)?\\s+SET|INSERT\\s+INTO|DELETE\\s+FROM)\\b|${WRITE_METHOD}${NEAR}/ops/|/ops/(?!controls\\b|config\\b)\\w|docker\\s+exec\\s+-d\\b|docker\\s+cp\\b|pg_repack|pkill\\b`, "i");
/** Detached session processes on the box whose script writes; read-only probes and monitors do not count. */
export const hostWriters = (hosts: readonly HostLoop[]): HostLoop[] => hosts.filter(host => HOST_WRITES.test(host.text) && !RELEASE_DEPLOY.test(host.command));
/**
 * A release's own deploy.sh, which CI starts as the transient unit virev-deploy-<env>: the deploy path itself, not a hand run. At 17:28Z
 * on 10-19 the staging deploy of 08ac626989 counted as a hand-run host loop. A service deploy (deploy-unit.sh --service, research-api or
 * Vent) runs the live release's deploy.sh under /srv/<env>/current, and at 01:5xZ on 11-21 a staging research deploy counted as one.
 */
const RELEASE_DEPLOY = /^(?:\/usr)?\/bin\/bash \/srv\/(?:prod|staging)\/(?:releases\/[0-9a-f]{40}|current)\/apps\/infra\/metal\/deploy\.sh /;

/**
 * A one-off that runs itself: scripts/copy-oneoff.sh started it with a restart policy, so docker starts it again after a failure and an
 * exit 0 ends it, deploy.sh starts it again after a deploy stopped it (start_oneoffs), and its tier's virev-oneoff-boot unit starts it
 * again after a reboot (lib/oneoff.sh oneoff_boot, auto-sns-agent 2590ef7b3), which docker's on-failure policy never does. The keep rule
 * is converge's (kept_oneoff in apps/infra/metal/lib/metal-state.mjs): a virev.follow_release one-off runs the release's code until its
 * job ends, and its expires_at is only the owner's guess, while one that stays on its own image is kept only until its expires_at. Before
 * 10-18 every deploy left the copy one-off stopped and its owner restarted it by hand. One with no restart policy, one past its
 * expires_at that does not follow the release, or one on a tier whose boot relaunch is not enabled counts.
 */
export const keptOneOff = (container: BoxContainer, now: number): boolean => {
  const oneoff = container.oneoff;
  if (!oneoff || !oneoff.bootRelaunch || !["on-failure", "unless-stopped", "always"].includes(oneoff.restart)) return false;
  return oneoff.followRelease || (oneoff.expiresAt !== null && oneoff.expiresAt * 1000 > now);
};
/**
 * A helper container Komodo starts for one call: komodo-periphery runs `docker run --rm --privileged --pid=host --network=host` of its own
 * image for each box-run call of a Stack hook and each noop probe (apps/infra/komodo/box-run.sh, stack-hook.sh, komodo.mjs in
 * auto-sns-agent; box-exec.sh did the same until its removal on 11-23), and
 * --rm removes it when the call ends. From 11-22 to 11-23 us-metal01 ran 57 such containers, each a few minutes, and d3 counted the
 * one alive at its read (epic_galileo at 01:30Z, hardcore_saha at 06:54Z on 11-23) as a hand-run writer.
 */
export const komodoHelper = (container: BoxContainer, containers: readonly BoxContainer[]): boolean =>
  !container.service && container.autoRemove === true && container.imageId !== undefined &&
  containers.some(other => other.name === "komodo-periphery" && other.service !== "" && other.imageId === container.imageId);
/**
 * The ansible runner of an obs hook: the hook's uvx (auto-sns-agent apps/infra/komodo/hook-uvx.mjs) starts a nameless `docker run --rm` of
 * ansible-call.mjs RUNNER_IMAGE from inside a Komodo helper, so it runs only while that helper, and so the Komodo update, runs. On 11-28 at 18:45Z
 * d3 counted thirsty_mcnulty, the read-only runner of Komodo update 6b0b20e7d0956b71f960ac83, which ran 39 s, as a hand-run writer.
 */
export const komodoRunner = (container: BoxContainer, containers: readonly BoxContainer[], runnerImage: string | undefined): boolean =>
  runnerImage !== undefined && !container.service && container.autoRemove === true && container.image === runnerImage &&
  containers.some(other => other.status === "running" && komodoHelper(other, containers));
/** RUNNER_IMAGE of the auto-sns-agent checkout's ansible-call.mjs, read from the module itself so a new pin needs no change here. */
export async function runnerImageOf(repo: string): Promise<string> {
  const module = await import(pathToFileURL(join(repo, "apps/infra/komodo/ansible-call.mjs")).href) as { RUNNER_IMAGE?: unknown };
  if (typeof module.RUNNER_IMAGE !== "string") throw new Error("ansible-call.mjs exports no RUNNER_IMAGE string");
  return module.RUNNER_IMAGE;
}
/** Running containers with no compose service and no kept one-off; an exited one runs nothing, as posts-backfill-handrun after promote 12 on 10-18. */
export const oneOffs = (containers: readonly BoxContainer[], now: number, runnerImage?: string): BoxContainer[] =>
  containers.filter(container => !container.service && container.status === "running" && !keptOneOff(container, now) && reachesTier(container) &&
    !komodoHelper(container, containers) && !komodoRunner(container, containers, runnerImage));
/**
 * Whether a container can reach prod or staging: it joins a virev-prod or virev-staging network, or the read did not list its networks.
 * A bench on the default bridge reaches no store by name: on 10-19 tblspc-bench and two signer A/B containers (p438-sig-new, -head)
 * counted as 4 hand-run writers, its psql exec included.
 */
export const reachesTier = (item: { networks?: readonly string[] }): boolean =>
  item.networks === undefined || item.networks.some(network => /^virev-(?:prod|staging)$|^host$/.test(network));
/**
 * A one-shot script piped in on stdin (`python -`, `bash -s`), with or without arguments after it, the way session tools read or set
 * controls; session_loops_writing counts those tools. At 14:40Z on 10-20 TikTok Shop's read-only Kafka page count
 * (`.venv/bin/python - <start>/<end>`, about 60 s a window) counted as the one hand writer left, because the rule matched only a
 * trailing `-`.
 */
const STDIN_SCRIPT = /\/(?:python3?|bash|sh)\s+(?:-|-s)(?:\s|$)|\s(?:-|-s)$/;
/** Running execs in an app container on a tier network that last past the second sample, less those a declared unit starts (`exempt`). */
const longExecs = (execs: readonly BoxExec[], exempt?: string): BoxExec[] =>
  execs.filter(exec => exec.running && !DATA_SERVICES.has(exec.service) && !STDIN_SCRIPT.test(exec.command) && !(exempt && new RegExp(exempt).test(exec.command)) && reachesTier(exec) && exec.lasted !== false);
/**
 * A write to a store or a queue a crawler script makes through code: a Kafka producer, a Redis list, stream or hash write, an upsert or
 * persist helper, a session commit, a writer or a src.run entry point. Read together with HOST_WRITES, which holds the SQL, /ops and docker writes.
 */
const STORE_WRITES = /\b(?:AIO)?KafkaProducer\b|\.(?:produce|send_and_wait|xadd|lpush|rpush|hset|publish)\(|\b(?:upsert|persist|bulk_insert)\w*\(|\.commit\(\)|\bwriters?\b|\bsrc\.run\b/i;
/**
 * A measurement exec: in a staging container, with a script read on the box whose text writes to no store, control, queue or prod. At
 * 01:30Z on 10-24 and 10-25 the staging A/Bs of the crawler d2 jobs (/tmp/d2cap/ab.py, then /tmp/d2tls/tls_ab.py, which runs census
 * crawl() and writes only a local JSON) were the one hand-run process. An exec in a prod container, or whose script cannot be read, still counts.
 */
export const isExperiment = (exec: BoxExec): boolean =>
  exec.text !== undefined && /^virev-staging-/.test(exec.container) && !(exec.networks ?? []).some(network => /^virev-prod$|^host$/.test(network)) &&
  !HOST_WRITES.test(exec.text) && !STORE_WRITES.test(exec.text);
/** `exempt` is the registry's exempt.box_exec_regex: an exec a declared unit on the box starts, so a restart does not lose it. */
export const handExecs = (execs: readonly BoxExec[], exempt?: string): BoxExec[] => longExecs(execs, exempt).filter(exec => !isExperiment(exec));
export const experimentExecs = (execs: readonly BoxExec[], exempt?: string): BoxExec[] => longExecs(execs, exempt).filter(isExperiment);

/** The script a session process runs: the first argument ending in .py, .mjs, .js, .ts or .sh. */
export function scriptOf(command: string): string | null {
  return command.split(/\s+/).find(part => /\.(?:py|mjs|js|ts|sh)$/.test(part)) ?? null;
}
/**
 * A CI gate or test script: in a gates, tests or ci folder, or named ci-*, test_* or *.test.*. It writes to a test database, not prod or
 * staging: on 10-18 the CI reds job's copy of apps/infra/metal/gates/ci-multirev-forward-tests.sh counted as 3 session writers.
 */
export const isCiOrTest = (script: string): boolean =>
  /\/(?:gates|tests?|__tests__|ci)\/[^/]+$|\/(?:ci|tests?)[-_][^/]*$|\.(?:test|spec)\.\w+$|_tests?\.\w+$/.test(script);
/**
 * A helper a job keeps under ~/work/<job>/ or its ~/scratch/<session>/ folder, where job briefs put helpers since 10-19. At 13:10Z on
 * 10-20 three such prod writers ran on us-metal02 as transient systemd-run units the read never saw: census-hold-renew,
 * census-tts-climb-stopgap and geonode-racers-guard, each posting /ops/controls.
 */
const SESSION_DIRS = /\/llm-wiki\/content\/sessions\/|\/session-artifacts\/|(?:^|\s)\/home\/[^/\s]+\/(?:work|scratch)\//;
export const isSessionProcess = (command: string): boolean => {
  const script = scriptOf(command);
  return SESSION_DIRS.test(command) && !/^(?:\/usr)?(?:\/bin\/)?(?:ba|z|da)?sh -c\b|^tar\b/.test(command) && script !== null && !isCiOrTest(script);
};

export interface HandData {
  now: number;
  registry?: Registry; refs?: Map<string, RefState>;
  audit: Partial<Record<World, AuditRow[]>>; events: Partial<Record<World, StatusEvent[]>>;
  box?: { containers: BoxContainer[]; execs: BoxExec[]; hosts?: HostLoop[]; runnerImage?: string }; mac?: MacProcess[];
  errors: { source: Source; message: string }[];
  /** The faults earlier runs filed (HandState.filed). */
  filed?: Filed[];
  /** When a run first read each fault's design steps done (HandState.doneSeen). */
  doneSeen?: Record<string, number>;
  /** The ok prod deploys from the box read, and for each release checked, the `commit:` design refs it holds (releaseHolds). */
  deploys?: Deploy[]; held?: Map<string, Set<string>>;
}
/** A hand write kind with no listed fault, filed by this check: the config keys, when it first came, and its audit line. */
export interface Filed { keys: string[]; at: number; text: string; line: string }

type Fix = { fix: HandFix & { keys?: readonly string[] }; verdict: Verdict };

/** Every config change and fault-named engage status write this run read, each with its verdict. */
export function handFixes(data: HandData, registry: Registry): Fix[] {
  const fixes: Fix[] = [];
  for (const world of WORLDS) {
    for (const fix of groupAudit(world, data.audit[world] ?? [])) fixes.push({ fix, verdict: classifyConfig(fix, registry) });
    fixes.push(...groupEvents(world, data.events[world] ?? [], registry));
  }
  return fixes;
}

/**
 * Fault-named status events grouped into hand fixes: events of one world, actor, detail, outcome and error code in the same minute are one
 * change, as groupAudit does for config rows. At 23:34Z on 11-25 one psql transaction per tier retired 30 accounts (actor box-route-retire,
 * prod 24, staging 6), and d3 read 30 F5 repeats.
 */
export function groupEvents(world: World, events: readonly StatusEvent[], registry: Registry): Fix[] {
  const groups = new Map<string, Fix & { accounts: number[] }>();
  for (const event of events) {
    const verdict = classifyEvent(event, registry);
    if (!verdict) continue;
    const id = `${event.actor}\u0000${event.detail}\u0000${event.outcome}\u0000${event.errorCode}\u0000${Math.floor(event.at / 60_000)}`;
    const group = groups.get(id);
    if (group) { group.accounts.push(event.accountId); continue; }
    groups.set(id, { verdict, accounts: [event.accountId], fix: { source: `${world} engage`, at: event.at, what: "", text: `set ${event.outcome}${event.errorCode ? ` (${event.errorCode})` : ""}${event.detail ? `: ${event.detail}` : ""}` } });
  }
  return [...groups.values()].map(({ verdict, fix, accounts }) => ({ verdict, fix: { ...fix, what: `${accounts.length > 1 ? "accounts" : "account"} ${accounts.join(",")}`.slice(0, 160) } }));
}

const filedFor = (filed: readonly Filed[], fix: { keys?: readonly string[] }): Filed | undefined =>
  filed.find(entry => entry.keys.some(key => fix.keys?.includes(key)));

/**
 * The filed faults after this run: the earlier ones, then each hand write this run read that no listed fault covers and no filed one has
 * its key, less every entry a listed fault now covers by its keys or its reason, or the exempt regex now covers by its reason (audit 14869 on 10-19,
 * the restore row of the live-ab W1 window, was filed one run before the regex named live-ab windows). The registry only grew by hand from d3 jobs, and an
 * undesigned write counted once and was gone by the next run: audits 13970, 13971 and 13994 on 10-17 and 10-18 had no fault 3 runs in a row.
 */
export function filedAfter(previous: readonly Filed[], fixes: readonly Fix[], registry: Registry): Filed[] {
  const filed = [...previous];
  for (const { fix, verdict } of fixes)
    if (verdict.kind === "undesigned" && fix.keys?.length && !filedFor(filed, fix))
      filed.push({ keys: [...fix.keys], at: fix.at, text: fix.text.slice(0, 300), line: `${fix.source} ${utc(fix.at)} ${fix.what}`.slice(0, 200) });
  return filed.filter(entry => classifyConfig({ actor: "", keys: entry.keys, text: entry.text }, registry).kind === "undesigned");
}

export function report(data: HandData, dutyMetrics: readonly DutyMetric[]): PrecheckOutput {
  const at = data.now;
  const metrics: Record<string, number> = {};
  const flagged: FlaggedSlice[] = data.errors.map(error => ({ at, kind: "source_error", excerpt: `${error.source}: ${error.message}`.slice(0, 400) }));
  const failed = new Set(data.errors.map(error => error.source));
  const unmeasured = new Set(Object.keys(NEEDS).filter(key => NEEDS[key]!.some(source => failed.has(source))));
  const registry = data.registry;
  const refs = data.refs ?? new Map<string, RefState>();
  const lastEventAt: Record<string, number> = {};
  if (registry) {
    const fixes = handFixes(data, registry);
    const recent = fixes.filter(item => item.fix.at >= at - DAY);
    const older = fixes.length - recent.length;
    const counted = recent.filter(item => item.verdict.kind === "fault" || item.verdict.kind === "undesigned");
    const undesigned = counted.filter(item => item.verdict.kind === "undesigned" && !filedFor(data.filed ?? [], item.fix));
    const held = data.held ?? new Map<string, Set<string>>();
    const seen = doneSeenAfter(registry, refs, data.doneSeen ?? {}, at);
    const after = (item: Fix) => item.verdict.kind === "fault" ? afterDesign(item.verdict.fault, item.fix.at, refs, data.deploys, held, seen[item.verdict.fault.id] ?? at) : false;
    const repeats = counted.filter(item => after(item) === true);
    const unknown = [...new Set(counted.filter(item => after(item) === "unknown").map(item => item.verdict.kind === "fault" ? item.verdict.fault.id : ""))];
    if (unknown.length) {
      unmeasured.add("repeats_after_design");
      flagged.push({ at, kind: "source_error", excerpt: `prod deploys: ${unknown.join(", ")} name a commit: design and no done_at, and which commits prod ran at their hand fixes could not be read (the box's deploy.log or the auto-sns-agent checkout)`.slice(0, 400) });
    }
    const pending = registry.faults.filter(fault => stepState(fault, refs) === "done" && designOnProd(fault, at, data.deploys, held) === "not_live");
    if (pending.length) flagged.push({ at, kind: "design_not_on_prod", excerpt: `Design steps done, but a commit is in no prod release yet, so their hand fixes are not repeats: ${pending.map(fault => `${fault.id} ${missingOnProd(fault, at, data.deploys, held).join(" ")}`).join("; ")}`.slice(0, 600) });
    metrics.undesigned_hand_fixes = undesigned.length;
    metrics.repeats_after_design = repeats.length;
    if (undesigned.length) lastEventAt.undesigned_hand_fixes = Math.max(...undesigned.map(item => item.fix.at));
    if (repeats.length) lastEventAt.repeats_after_design = Math.max(...repeats.map(item => item.fix.at));
    const byFault = new Map<string, number>();
    for (const item of counted) if (item.verdict.kind === "fault") byFault.set(item.verdict.fault.id, (byFault.get(item.verdict.fault.id) ?? 0) + 1);
    const skipped = recent.length - counted.length;
    flagged.push({ at, kind: "hand_fixes", excerpt: `${counted.length} hand fixes in 24 h` + (byFault.size ? `: ${[...byFault.entries()].map(([id, count]) => `${id} ${count}`).join(", ")}` : "") +
      `; ${undesigned.length} match no fault; ${skipped} automatic or exempt` + (older ? `; ${older} older changes since the last run are outside the 24 h metrics` : "") });
    const line = (item: { fix: HandFix }) => `${item.fix.source} ${utc(item.fix.at)} ${item.fix.what}: ${item.fix.text}`.slice(0, 400);
    for (const item of undesigned) flagged.push({ at: item.fix.at, kind: "undesigned", excerpt: line(item) });
    for (const item of repeats) flagged.push({ at: item.fix.at, kind: "repeat", excerpt: `${item.verdict.kind === "fault" ? item.verdict.fault.id : ""} design shipped, yet: ${line(item)}`.slice(0, 400),
      ...(item.verdict.kind === "fault" && item.verdict.fault.designs[0] ? { item: item.verdict.fault.designs[0] } : {}) });
    const jobless = registry.faults.filter(fault => stepState(fault, refs) === "none");
    const filed = filedAfter(data.filed ?? [], fixes, registry);
    metrics.faults_without_job = jobless.length + filed.length;
    if (jobless.length) flagged.push({ at, kind: "faults_without_job", excerpt: `No live or done design work: ${jobless.map(fault => `${fault.id} ${fault.title} (${fault.owner})`).join("; ")}`.slice(0, 1000) });
    for (const entry of filed) flagged.push({ at: entry.at, kind: "faults_without_job", excerpt: `Filed by this check, a hand write no listed fault covers, until hand-fixes.faults.json lists a fault for ${entry.keys.join(", ")}: ${entry.line}: ${entry.text}`.slice(0, 400) });
  }
  if (data.mac) {
    const writers = data.mac.filter(process => process.writes);
    metrics.session_loops_writing = writers.length;
    if (writers.length) flagged.push({ at, kind: "session_loops", excerpt: `Agent session processes that write to prod or staging: ${writers.map(process => `pid ${process.pid} ${process.script ?? process.command.slice(0, 80)}`).join("; ")}`.slice(0, 1000) });
  }
  if (data.box) {
    const execs = handExecs(data.box.execs, registry?.exempt.box_exec_regex);
    const left = oneOffs(data.box.containers, at, data.box.runnerImage);
    const kept = data.box.containers.filter(container => !container.service && container.status === "running" && keptOneOff(container, at));
    const loops = hostWriters(data.box.hosts ?? []);
    metrics.unsupervised_box_processes = execs.length + left.length + loops.length;
    for (const loop of loops) flagged.push({ at, kind: "box_host_loop", excerpt: `us-metal01 process started by hand over ssh, pid ${loop.pid}, gone at the next reboot: ${loop.command}`.slice(0, 400) });
    for (const exec of execs) flagged.push({ at, kind: "box_exec", excerpt: `docker exec in ${exec.container}, gone at the next restart: ${exec.command}`.slice(0, 400) });
    for (const exec of experimentExecs(data.box.execs, registry?.exempt.box_exec_regex))
      flagged.push({ at, kind: "box_experiment", excerpt: `Staging measurement exec in ${exec.container}, its script writes no store, control or queue, not counted: ${exec.command}`.slice(0, 400) });
    if (left.length) flagged.push({ at, kind: "box_oneoff", excerpt: `Containers with no compose service: ${left.map(container => `${container.name} (${container.status}${container.oneoff && !container.oneoff.bootRelaunch ? ", a one-off on a tier with no virev-oneoff-boot unit enabled, so a reboot ends it" : ""}${container.image ? `, ${container.image.replace(/@sha256:(\w{12})\w+/, "@$1")}, created ${container.created?.slice(0, 19)}Z` : ""})`).join(", ")}` });
    if (kept.length) flagged.push({ at, kind: "box_oneoff_kept", excerpt: `One-offs that docker, deploy.sh and the boot relaunch start again, not counted: ${kept.map(container => `${container.name} (${container.oneoff!.followRelease ? "follows the release" : `until ${utc(container.oneoff!.expiresAt! * 1000)}`})`).join(", ")}` });
  }
  if (data.mac && data.box) metrics.hand_run_processes = metrics.session_loops_writing! + metrics.unsupervised_box_processes!;
  const detail: Record<string, number> = { source_errors: data.errors.length };
  for (const key of ["session_loops_writing", "unsupervised_box_processes"]) if (key in metrics) detail[key] = metrics[key]!;
  const replaced = settle(dutyMetrics, metrics, unmeasured);
  if (replaced.length) flagged.push(unmeasuredFlag(replaced, at));
  for (const key of replaced) delete lastEventAt[key];
  const windowed = Object.keys(lastEventAt);
  return { metrics: { ...metrics, ...detail }, flagged,
    ...windowed.length ? { lastEventAt, windowMs: Object.fromEntries(windowed.map(key => [key, DAY])) } : {} };
}

/**
 * Where the last run stopped, per source; a source that failed keeps its old mark. Each run reads from that mark or from 24 h ago, whichever
 * is earlier, so a second run in a day still counts the day's fixes and a run after a skipped day still lists the older ones.
 */
export interface HandState { audit?: Partial<Record<World, number>>; events?: Partial<Record<World, number>>; filed?: Filed[]; doneSeen?: Record<string, number> }

export function nextState(state: HandState, data: HandData): HandState {
  const next: HandState = { audit: { ...state.audit }, events: { ...state.events },
    filed: data.registry ? filedAfter(state.filed ?? [], handFixes(data, data.registry), data.registry) : state.filed ?? [],
    doneSeen: data.registry && data.refs ? doneSeenAfter(data.registry, data.refs, data.doneSeen ?? {}, data.now) : state.doneSeen ?? {} };
  for (const world of WORLDS) {
    const rows = data.audit[world];
    if (rows) next.audit![world] = Math.max(state.audit?.[world] ?? 0, ...rows.map(row => row.id));
    const events = data.events[world];
    if (events) next.events![world] = Math.max(state.events?.[world] ?? data.now - DAY, ...events.map(event => event.at));
  }
  return next;
}

export const auditSql = (lastId: number | undefined, now: number): string =>
  `select id, ts, actor, key, coalesce(reason, '') as reason, coalesce(source, '') as source, coalesce(new_value, '') as new_value, ` +
  `case when coalesce(new_value, '') = '' then 1 else 0 end as cleared from config_audit where ` +
  (lastId ? `(id > ${Math.floor(lastId)} or ` : "(") + `ts >= to_timestamp(${Math.floor((now - DAY) / 1000)})) order by id`;
export const eventsSql = (after: number): string =>
  `select account_id, at, outcome, coalesce(error_code, '') as error_code, coalesce(actor, '') as actor, coalesce(detail, '') as detail from ig_engage_account_events where kind = 'status' and at > to_timestamp(${(after / 1000).toFixed(3)}) order by at`;

/** The one read-only box read: every container's status, compose service and running exec sessions, each exec's command, and the ok prod deploys. */
/**
 * Seconds between the box read's two exec samples. An exec counts only when it still runs at the second: at 19:50Z on 10-19 a one-shot
 * ClickHouse 'show tables' in crawler-api counted as a hand writer, and the hand lane writers it means to count run for hours.
 * measured: the whole precheck took 13.8 s on 10-19 19:5xZ, so 20 s more stays far under the runner's 120 s PRECHECK_TIMEOUT_MS
 */
export const EXEC_RESAMPLE_S = 20;
export const BOX_SCRIPT = `set -u
XREAD=$(cat <<'PY'
import base64, json, os, re, sys
d = json.loads(sys.stdin.read() or '{}')
tokens = ' '.join((d.get('ProcessConfig') or {}).get('arguments') or []).split()
script = next((t for t in tokens if re.search(r'\\.(?:py|mjs|js|ts)$', t)), None) or next((t for t in tokens if t.endswith('.sh')), None)
if d.get('Running') and d.get('Pid') and d.get('ID') and script:
    path = os.path.join('/proc/%s/%s' % (d['Pid'], 'root' if script.startswith('/') else 'cwd'), script.lstrip('/'))
    try:
        text = open(path, errors='replace').read(65536)
    except OSError:
        sys.exit()
    folder = os.path.dirname(path)
    names = {a or b for a, b in re.findall(r'^\\s*(?:from\\s+(\\w+)\\S*\\s+import|import\\s+(\\w+))', text, re.M)}
    names |= set(re.findall(r'([\\w-]+\\.(?:py|sh))\\b', text))
    for name in sorted(names):
        try:
            text += '\\n' + open(os.path.join(folder, name if '.' in name else name + '.py'), errors='replace').read(65536)
        except OSError:
            pass
    print('X\\t%s\\t%s' % (sys.argv[1], base64.b64encode(json.dumps({'id': d['ID'], 'text': text}).encode()).decode()))
PY
)
awk '$2 == "prod" && $3 == "deploy" && $5 == "ok:" { printf "D\\t%s\\t%s\\n", $1, $4 }' /srv/prod/releases/deploy.log
for t in prod staging; do
  printf 'B\\t%s\\t%s|%s\\n' "$t" "$(systemctl is-enabled "virev-oneoff-boot@$t.service" 2>/dev/null)" "$(test -x /usr/local/lib/virev-oneoff-boot/scripts/oneoff-boot.sh && echo script)"
done
for c in $(docker ps -a --format '{{.Names}}'); do
  info=$(docker inspect -f '{{.State.Status}}|{{index .Config.Labels "com.docker.compose.service"}}|{{range .ExecIDs}}{{.}} {{end}}|{{index .Config.Labels "virev.oneoff"}}|{{index .Config.Labels "virev.expires_at"}}|{{.HostConfig.RestartPolicy.Name}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}|{{.Config.Image}}|{{.Created}}|{{index .Config.Labels "virev.follow_release"}}|{{.Image}}|{{.HostConfig.AutoRemove}}' "$c")
  printf 'C\\t%s\\t%s\\n' "$c" "$info"
  for e in $(printf '%s' "$info" | cut -d'|' -f3); do
    j=$(curl -s --max-time 5 --unix-socket /var/run/docker.sock "http://localhost/exec/$e/json")
    printf 'E\\t%s\\t%s\\n' "$c" "$j"
    printf '%s' "$j" | python3 -c "$XREAD" "$c"
  done
done
sleep ${EXEC_RESAMPLE_S}
for c in $(docker ps --format '{{.Names}}'); do
  printf 'R\\t%s\\t%s\\n' "$c" "$(docker inspect -f '{{range .ExecIDs}}{{.}} {{end}}' "$c")"
done
python3 - <<'PY'
import base64, json, os, re
for pid in filter(str.isdigit, os.listdir('/proc')):
    try:
        cg = open(f'/proc/{pid}/cgroup').read()
        ppid = open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()[1]
        argv = [a for a in open(f'/proc/{pid}/cmdline', 'rb').read().decode(errors='replace').split('\\0') if a]
        cwd = os.readlink(f'/proc/{pid}/cwd')
    except OSError:
        continue
    unit = re.search(r'/system\\.slice/([^/\\s]+\\.service)$', cg.strip())
    transient = bool(unit) and os.path.exists('/run/systemd/transient/' + unit.group(1))
    if ppid != '1' or not (re.search(r'session-\\d+\\.scope', cg) or transient) or not argv or argv[0].startswith('sshd'):
        continue
    text = ' '.join(argv)
    for a in argv[1:]:
        if re.search(r'\\.(?:sh|py)$', a):
            try: text += '\\n' + open(os.path.join(cwd, a), errors='replace').read(65536)
            except OSError: pass
            break
    print('H\\t%s\\t%s' % (pid, base64.b64encode(json.dumps({'command': ' '.join(argv)[:300], 'text': text}).encode()).decode()))
PY
`;

/** `git rev-parse --verify --quiet` exits 1 for a missing ref; any other failure, such as the source deadline's abort, is rethrown. */
export const gitRefMissing = (error: unknown): false => { if (error instanceof Error && error.message.startsWith("git exit 1:")) return false; throw error; };

function run(command: string, args: string[], signal: AbortSignal, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // A command with no input gets no stdin pipe: on 10-18 a ps, lsof or git that exited before the empty write crashed the run with EPIPE.
    const child = spawn(command, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], signal });
    let out = "";
    let err = "";
    child.stdout!.on("data", chunk => { out += chunk; });
    child.stderr!.on("data", chunk => { err += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(out) : reject(new Error(`${command} exit ${code}: ${(err || out).trim().slice(-300)}`)));
    if (child.stdin) { child.stdin.on("error", reject); child.stdin.end(input); }
  });
}

/** The text a session script holds with its same-folder imports and the same-folder scripts it names, so a write in a helper counts. */
async function scriptText(path: string): Promise<string> {
  const text = await readFile(path, "utf8");
  const dir = dirname(path);
  const names = [...text.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)].map(match => (match[1] ?? match[2])!.split(".")[0]!)
    .concat([...text.matchAll(/from\s+["']\.\/([\w.-]+)["']/g)].map(match => match[1]!))
    .concat([...text.matchAll(/([\w-]+\.(?:py|sh|mjs))\b/g)].map(match => match[1]!));
  const extra = await Promise.all([...new Set(names)].map(name => readFile(join(dir, /\.\w+$/.test(name) ? name : `${name}.py`), "utf8").catch(() => "")));
  return [text, ...extra].join("\n");
}

/**
 * Whether a CI gate or test script started the process: some ancestor runs one. At 01:30Z on 10-21 apps/infra/metal/tests/deploy-unit-stubs.sh
 * ran deploy-unit.sh from two scratch exports against stub binaries, with a fake sha and a ghcr.io/example image, and counted as 5 hand writers.
 */
export function startedByTest(pid: number, table: ReadonlyMap<number, { ppid: number; command: string }>): boolean {
  const seen = new Set<number>();
  for (let row = table.get(pid); row && row.ppid > 1 && !seen.has(row.ppid); row = table.get(row.ppid)) {
    seen.add(row.ppid);
    const script = scriptOf(table.get(row.ppid)?.command ?? "");
    if (script && isCiOrTest(script)) return true;
  }
  return false;
}

/** This Mac's processes started from an agent session folder, and whether each script writes to prod or staging. */
export async function macProcesses(signal: AbortSignal): Promise<MacProcess[]> {
  const lines = (await run("ps", ["-axww", "-o", "pid=,ppid=,command="], signal)).split("\n");
  const table = new Map<number, { ppid: number; command: string }>();
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), command: match[3]! });
  }
  const found: MacProcess[] = [];
  for (const [pid, { command }] of table) {
    if (!isSessionProcess(command) || startedByTest(pid, table)) continue;
    let script = scriptOf(command);
    if (script && !isAbsolute(script)) {
      // /proc first: each lsof took 0.7 s on us-metal02, and on 12-05 this loop spent the whole source deadline on them, so the git reads after it aborted.
      const cwd = await readlink(`/proc/${pid}/cwd`).catch(async () => (await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], signal).catch(() => "")).split("\n").find(item => item.startsWith("n"))?.slice(1));
      script = cwd ? join(cwd, script) : null;
    }
    const writes = script ? WRITES.test(await scriptText(script).catch(() => "")) : false;
    found.push({ pid, command, script, writes });
  }
  return found;
}

/** The crawler-v3 files that hold each tier's control defaults and the constants they name. */
const SETTINGS_PATH = "apps/crawler-v3/src/settings.py";
const TUNING_PATH = "apps/crawler-v3/src/control/tuning.py";
const DEFAULTS_BLOCK: Readonly<Record<World, string>> = { prod: "_PROD_CONTROL_DEFAULTS", staging: "_STAGING_CONTROL_DEFAULTS" };
/** Every machine's dev branch (auto-sns-agent scripts/ci/branches.mjs HOST_BRANCHES), local or as fetched; a missing ref is skipped. */
const DEV_REFS = ["refs/heads/dev/sieun", "refs/remotes/origin/dev/sieun", "refs/heads/dev/sieun-mac", "refs/remotes/origin/dev/sieun-mac"];

/** A tier's `("key", value)` control defaults in settings.py, each value an int literal or a constant settings.py or control/tuning.py sets. */
export function parseControlDefaults(settings: string, tuning: string, world: World): Map<string, number> {
  const start = settings.indexOf(`${DEFAULTS_BLOCK[world]}:`);
  const out = new Map<string, number>();
  if (start < 0) return out;
  const block = settings.slice(start, settings.indexOf("\n)\n", start));
  const constant = (name: string) => new RegExp(`^${name}\\s*(?::[^=\\n]+)?=\\s*(\\d[\\d_]*)\\s*$`, "m").exec(`${settings}\n${tuning}`)?.[1];
  for (const [, key, raw] of block.matchAll(/\(\s*"([\w.]+)",\s*([A-Za-z_]\w*|\d[\d_]*)\s*,?\s*\)/g)) {
    const digits = /^\d/.test(raw!) ? raw : constant(raw!);
    if (digits) out.set(key!, Number(digits.replaceAll("_", "")));
  }
  return out;
}

/** Each control's committed default in `world` at the newest commit before `at` on each dev branch, so a cap committed on either machine counts. */
export function gitDeclaredCaps(git: (args: string[]) => Promise<string>): (world: World, at: number) => Promise<Map<string, number[]>> {
  const shown = new Map<string, Promise<string>>();
  const show = (sha: string, path: string) => { const id = `${sha}:${path}`; if (!shown.has(id)) shown.set(id, git(["show", id])); return shown.get(id)!; };
  // One path-limited log per dev ref, picked from in memory per write: one `git log -1 --before` per row and ref was 88 git calls and
  // 21 s for 16 rows on us-metal02 at 10-31 02:20Z, and with the release reads it pushed the run past SOURCE_DEADLINE_MS.
  const logs = new Map<string, Promise<{ sha: string; at: number }[]>>();
  const history = (ref: string) => {
    if (!logs.has(ref)) logs.set(ref, git(["log", "--format=%H %ct", ref, "--", SETTINGS_PATH, TUNING_PATH]).then(out => out.split("\n").flatMap(line => {
      const [sha, seconds] = line.split(" ");
      return sha && seconds ? [{ sha, at: Number(seconds) * 1000 }] : [];
    }), () => []));
    return logs.get(ref)!;
  };
  return async (world, at) => {
    const out = new Map<string, number[]>();
    for (const commits of await Promise.all(DEV_REFS.map(history))) {
      const sha = commits.find(commit => commit.at <= at)?.sha;
      if (!sha) continue;
      for (const [key, value] of parseControlDefaults(await show(sha, SETTINGS_PATH), await show(sha, TUNING_PATH), world)) out.set(key, [...out.get(key) ?? [], value]);
    }
    return out;
  };
}

/**
 * Whether a prod release holds a commit, in the auto-sns-agent checkout. A land squashes its pinned dev/sieun tip into one staging commit with
 * the same tree (land 38, 43490e7e9f, is d2119eae32's tree), and a land's own history holds only lands, so the release holds every ancestor of
 * a commit whose tree is the tree of a commit in the release's history. That reads a crawler cut through the dev tip of the land it sits on
 * (cut p2034, b3a40bbe11, on land 35158d6955, dev 7de694135, held F5's doc commit d8842b2ce, 11-24) and an old pin line no later dev tip
 * descends from (dev/release-pin-16 holds F2's 98c14dbd1a). A commit also counts when a held commit names it in a `Replayed-From` trailer
 * (land-object.mjs replays an object onto the tip) or a `Crawler-Cut-Pick` trailer (a crawler-only cut, p1026, 7d0de6ae3d, 10-28).
 */
export function gitReleaseHolds(git: (args: string[]) => Promise<string>): (release: string, commit: string) => Promise<boolean> {
  const TRAILER = /(?:Replayed-From|Crawler-Cut-Pick): ([0-9a-f]{40})/g;
  // Each read is one git call per release or per run, kept for the run: one rev-list and one message log per pinned tip were 53 s of a
  // 90 s run for two releases on us-metal02 at 11-24 08:00Z, and 465 calls per commit and head ran the 10-31 02:07Z run past its deadline.
  const once = <T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>) => cache.get(key) ?? cache.set(key, read()).get(key)!;
  let twins: Promise<Map<string, string[]>> | undefined, namers: Promise<Map<string, string[]>> | undefined;
  const byTree = () => twins ??= git(["log", "--all", "--format=%H %T"]).then(out => {
    const map = new Map<string, string[]>();
    for (const [sha, tree] of out.split("\n").map(line => line.split(" "))) if (sha && tree) map.set(tree, [...map.get(tree) ?? [], sha]);
    return map;
  });
  const named = () => namers ??= git(["log", "--all", "-E", "--grep=(Replayed-From|Crawler-Cut-Pick): [0-9a-f]{40}", "--format=%x00%H%n%B"]).then(out => {
    const map = new Map<string, string[]>();
    for (const entry of out.split("\0")) {
      const [namer, ...body] = entry.split("\n");
      if (namer) for (const match of body.join("\n").matchAll(TRAILER)) map.set(match[1]!, [...map.get(match[1]!) ?? [], namer]);
    }
    return map;
  });
  const shas = new Map<string, Promise<string>>(), reaches = new Map<string, Promise<Set<string>>>();
  const full = (ref: string) => once(shas, ref, async () => (await git(["rev-parse", "--verify", `${ref}^{commit}`])).trim());
  const reach = (release: string) => once(reaches, release, async () => {
    const tip = await full(release);
    const map = await byTree();
    const heads = new Set([tip]);
    for (const tree of (await git(["log", "--format=%T", tip])).split("\n")) for (const sha of map.get(tree) ?? []) heads.add(sha);
    const held = new Set((await git(["rev-list", ...heads])).split("\n").filter(Boolean));
    for (const match of (await git(["log", "--format=%B", tip])).matchAll(TRAILER)) held.add(match[1]!);
    return held;
  });
  return async (release, commit) => {
    const [sha, held] = await Promise.all([full(commit), reach(release)]);
    return held.has(sha) || ((await named()).get(sha) ?? []).some(namer => held.has(namer));
  };
}

function flattenSteps(items: readonly { id: string; status?: string; job?: string; children?: unknown[] }[], into = new Map<string, BoardStep>()): Map<string, BoardStep> {
  for (const item of items) {
    into.set(item.id, { id: item.id, status: item.status ?? "todo", ...(item.job ? { job: item.job } : {}) });
    flattenSteps((item.children ?? []) as typeof items, into);
  }
  return into;
}

export interface HandDeps {
  now: number; state: HandState; query: DsQuery | null; authError: string | null;
  /** The chat that owns the duty (DUTY_CHAT), whose board holds goal p96 and the design steps: launch main bro since 10-14. */
  chat: string;
  registry: () => Promise<unknown>;
  /** One chat's board, or null when it has none. */
  board: (chat: string) => Promise<{ plan?: unknown[] } | null>;
  /** Each control's committed crawler-v3 default in `world` on every dev branch at time `at` (gitDeclaredCaps), a key to its values. */
  declared: (world: World, at: number) => Promise<ReadonlyMap<string, readonly number[]>>;
  /** Whether a `branch:<name>` or `commit:<sha>` ref exists in the auto-sns-agent checkout. */
  gitRef: (ref: string) => Promise<boolean>;
  /** Whether a prod release (a sha from deploy.log) holds a commit; throws when either cannot be read. */
  releaseHolds: (release: string, commit: string) => Promise<boolean>;
  box: () => Promise<string>; mac: () => Promise<MacProcess[]>;
  /** The obs hooks' ansible runner image (runnerImageOf). */
  runnerImage: () => Promise<string>;
}

export async function measure(deps: HandDeps): Promise<HandData> {
  const data: HandData = { now: deps.now, audit: {}, events: {}, errors: [], filed: deps.state.filed ?? [], doneSeen: deps.state.doneSeen ?? {} };
  const step = async <T>(source: Source, read: () => Promise<T>): Promise<T | undefined> => {
    try { return await read(); } catch (error) { data.errors.push({ source, message: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const query = deps.query;
  if (!query) {
    data.errors.push({ source: "grafana auth", message: deps.authError ?? "no Grafana login" });
    for (const world of WORLDS) for (const kind of ["config", "engage"] as const) data.errors.push({ source: `${world} ${kind}`, message: "not read: no Grafana login" });
  }
  const audit = (world: World) => step(`${world} config`, async () => (await sqlRows(query!, PG[world], auditSql(deps.state.audit?.[world], deps.now))).map(row => ({
    id: num(row.id) ?? 0, ts: num(row.ts) ?? 0, actor: String(row.actor ?? ""), key: String(row.key ?? ""), reason: String(row.reason ?? ""), source: String(row.source ?? ""),
    cleared: num(row.cleared) === 1, value: String(row.new_value ?? "") })));
  const events = (world: World) => step(`${world} engage`, async () => (await sqlRows(query!, PG[world], eventsSql(Math.min(deps.state.events?.[world] ?? deps.now, deps.now - DAY)))).map(row => ({
    accountId: num(row.account_id) ?? 0, at: num(row.at) ?? 0, outcome: String(row.outcome ?? ""), errorCode: String(row.error_code ?? ""), actor: String(row.actor ?? ""), detail: String(row.detail ?? "") })));
  const [registry, board, box, mac, prodAudit, stagingAudit, prodEvents, stagingEvents] = await Promise.all([
    step("registry", async () => parseRegistry(await deps.registry())),
    step("board", async () => { const board = await deps.board(deps.chat); if (!board) throw new Error(`no board for chat ${deps.chat}`); return board; }),
    step("box", async () => ({ ...parseBox(await deps.box()), runnerImage: await deps.runnerImage() })),
    step("mac", deps.mac),
    query ? audit("prod") : undefined, query ? audit("staging") : undefined,
    query ? events("prod") : undefined, query ? events("staging") : undefined,
  ]);
  if (box && !box.containers.length) data.errors.push({ source: "box", message: "the ssh read listed no container" });
  else if (box) data.box = box;
  if (box?.deploys.length) data.deploys = box.deploys;
  if (registry) data.registry = registry;
  if (registry && board) {
    const refs = await step("board", async () => {
      const chats = new Set(registry.faults.flatMap(fault => fault.designs).filter(ref => /^[0-9a-f-]{36}\//.test(ref)).map(ref => ref.split("/")[0]!));
      const boards = new Map<string, Map<string, BoardStep>>([[deps.chat, flattenSteps((board.plan ?? []) as never[])]]);
      for (const chat of chats) { const other = await deps.board(chat); if (other) boards.set(chat, flattenSteps((other.plan ?? []) as never[])); }
      const refs = stepRefs(registry.faults, boards, deps.chat);
      for (const ref of new Set(registry.faults.flatMap(fault => fault.designs).filter(item => /^(?:branch|commit):/.test(item))))
        refs.set(ref, { kind: "git", exists: await deps.gitRef(ref) });
      return refs;
    });
    if (refs) data.refs = refs;
  }
  if (mac) data.mac = mac;
  if (prodAudit) data.audit.prod = prodAudit;
  if (stagingAudit) data.audit.staging = stagingAudit;
  if (prodEvents) data.events.prod = prodEvents;
  if (stagingEvents) data.events.staging = stagingEvents;
  const capRegex = registry?.exempt.declared_cap_regex;
  if (capRegex) await step("declared caps", () => markDeclared(data, new RegExp(capRegex), deps.declared));
  if (registry && data.deploys) data.held = await heldBy(deps, data, registry);
  return data;
}

/** Marks each audit row that writes a key matching `regex` to the value crawler-v3 committed as that key's default before the write. */
export async function markDeclared(data: HandData, regex: RegExp, declared: HandDeps["declared"]): Promise<void> {
  for (const world of WORLDS)
    for (const row of data.audit[world] ?? []) {
      if (row.cleared || !regex.test(row.key) || !/^-?\d+$/.test(row.value ?? "")) continue;
      row.declared = (await declared(world, row.ts)).get(row.key)?.includes(Number(row.value)) === true;
    }
}

/** The `commit:` refs each needed release holds: the release prod ran at each listed fault's hand fix, and the one it runs now. */
async function heldBy(deps: HandDeps, data: HandData, registry: Registry): Promise<Map<string, Set<string>>> {
  const needed = new Map<string, Set<string>>();
  const want = (fault: Fault, at: number) => {
    const release = releaseAt(data.deploys!, at)?.release;
    const commits = fault.designs.filter(ref => ref.startsWith("commit:"));
    if (!release || !commits.length) return;
    needed.set(release, new Set([...needed.get(release) ?? [], ...commits]));
  };
  for (const { fix, verdict } of handFixes(data, registry)) if (verdict.kind === "fault") want(verdict.fault, fix.at);
  for (const fault of registry.faults) want(fault, data.now);
  const held = new Map<string, Set<string>>();
  for (const [release, commits] of needed) {
    try {
      const holds = new Set<string>();
      for (const ref of commits) if (await deps.releaseHolds(release, ref.slice("commit:".length))) holds.add(ref);
      held.set(release, holds);
    } catch (error) {
      data.errors.push({ source: "prod deploys", message: `release ${release}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
    }
  }
  return held;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("hand-fixes: OUTPUT_FILE is not set\n"); process.exit(2); }
  const dutyMetrics = (JSON.parse(await readFile(DUTY_FILE, "utf8")) as { metrics: DutyMetric[] }).metrics;
  const stateFile = process.env.STATE_FILE;
  const state = stateFile ? JSON.parse(await readFile(stateFile, "utf8").catch(() => "{}")) as HandState : {};
  const now = Date.now();
  const signal = AbortSignal.timeout(SOURCE_DEADLINE_MS);
  let query: DsQuery | null = null;
  let authError: string | null = null;
  try { query = grafanaClient(fetch, await readGrafanaAuth(), now, signal); } catch (error) { authError = error instanceof Error ? error.message : String(error); }
  const data = await measure({ now, chat: dutyChat(process.env, process.argv[2]), state, query, authError,
    registry: async () => withFillActors(JSON.parse(await readFile(REGISTRY_FILE, "utf8")), file => run("git", ["-C", REPO, "show", `HEAD:${file}`], signal)),
    board: chat => new BoardStore(join(homedir(), ".prime/agent/browser-chat")).read(chat) as never,
    declared: gitDeclaredCaps(args => run("git", ["-C", REPO, ...args], signal)),
    // Only exit 1 means the ref is missing; an aborted or failed read throws, so faults_without_job reads unmeasured instead of counting the fault as jobless (12-05 08:0xZ read 4).
    gitRef: ref => run("git", ["-C", REPO, "rev-parse", "--verify", "--quiet", ref.startsWith("branch:") ? `refs/heads/${ref.slice(7)}` : `${ref.slice(7)}^{commit}`], signal).then(() => true, gitRefMissing),
    releaseHolds: gitReleaseHolds(args => run("git", ["-C", REPO, ...args], signal)),
    box: () => run("ssh", ["-o", "BatchMode=yes", BOX, "bash -s"], signal, BOX_SCRIPT),
    runnerImage: () => runnerImageOf(REPO),
    mac: () => macProcesses(signal) });
  const result = report(data, dutyMetrics);
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
  if (stateFile) await writeFile(stateFile, JSON.stringify(nextState(state, data)) + "\n");
  process.stdout.write(`hand-fixes: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
