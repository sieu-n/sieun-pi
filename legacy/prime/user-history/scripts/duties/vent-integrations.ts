import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";

/**
 * The helper of vent's duty "Vent integrations work" (`node --import tsx scripts/duties/vent-integrations.ts`). No model call, no browser, no key value.
 * It prints four lights, the headline first, and keeps every number it reads in `metrics` with their rows in `flagged` for the duty's job:
 * prod call success over 24 h (vent_success_24h_pct), red integration lights on the prod console (red_integrations_prod), calls on an older model
 * (old_model_calls_24h) and caller and integration pairs at 5x their usual calls (vent_call_jumps). The targets are in `integrationLights`.
 * - vent_success_24h_pct, the headline, and red_integrations_prod come from the prod lights as the Vent console builds them: vent-health.py
 *   beside this file runs vent.console.health.read_health, the function behind GET /_vent/admin/health, from apps/vent/src at origin/staging against
 *   prod ClickHouse through Grafana. So a call counts the way the console and the vent-integration-health alert rules count it: success and
 *   failure only, without the caller's own 4xx, the Claude account cap, refused and cancelled calls.
 * - prod_vent_behind_staging_h: hours since staging Vent first ran another build than prod Vent. Both builds come from /healthz `version`, and
 *   the time from the service.version of Vent's own OTel rows: the later of when prod first logged its build and when staging last logged it.
 * - vent_hosts_down: how many of vent.virev.ai and staging-vent.virev.ai do not answer 200 on /healthz.
 * - vent_key_refused_sources: how many source addresses sent prod Vent a call with a key that it refused as vent_unauthorized in 24 h, any
 *   caller, read from otel.vent_calls by client.address. The console leaves refused calls out, so from 02:09Z on 10-25 the prod host services
 *   exporter on us-metal01 (64.34.205.243) got 401 on every Railway and Vercel call with a key Vent did not know, the Railway and Vercel
 *   panels froze, and this duty still read 100%. A keyless scanner gets the same refusal, and vent.key_present false leaves it out.
 *   REVOKE_PROOF_AGENTS leaves out the Railway services duty's own revoke proofs: its checks under ~/work/railway-breach-checks send old
 *   Vent caller keys to prod once a day and pass only when Vent refuses them. vent/check sends them as vent-breach-check/1 (us-metal02 read
 *   as a refused source on 10-25 at 08:35Z) and research-api/check as railway-breach-check/research-api (langfuse at 22:05Z on 10-25), so
 *   every user agent with "breach-check/" in it is left out. `lastEventAt.vent_key_refused_sources` is the newest refusal it counts, so a
 *   count whose sources stopped refusing reads as aging out of the window: on 10-26 d9 read d2 as stuck on two sources last seen 10-25.
 * - old_model_calls_24h: LLM calls on prod and staging Vent in 24 h that named an older model of a family ALLOWED_MODELS covers (claude, gpt),
 *   plus every call Vent refused as vent_model_not_allowed, so another family such as Typesafe's jev counts only when Vent refuses it. Whether Vent let them through or
 *   refused them as vent_model_not_allowed, read from otel.vent_calls per tier, caller, operation and model the way the vent-model-allowlist
 *   session's vent_models_query.py counts them: Body 'vent.call', the cliproxy integrations but cliproxy-management, gemini, any row that names
 *   gen_ai.request.model and any vent_model_not_allowed refusal, with the "(effort)" suffix stripped. Owner rule c185 (10-28): "vent should
 *   constrain models (cliproxy, API) to use ONLY THE LATEST MODEL of each tier ... nothing else should be allowed. period." The allowed set is
 *   ALLOWED_MODELS in apps/vent/src/vent/tables/operations.py at origin/staging, so a tier bump there moves the duty with it. A call Vent let through
 *   counts as much as a refused one, so an older model that comes back on a path Vent does not check still misses: on 10-28 at 06:18Z the
 *   24 h before the allowlist shipped held 1,335 such prod calls and 13,453 on staging, claude-opus-5 and gpt-6-sol most of them. Until 10-28
 *   this slot was vent_model_refused_callers, which counted only callers Vent refused, so a refused call reads here as one of these calls.
 *   A name built from an allowed model with more words after it, such as the gpt-6-luna-nope of a knob test on 11-08, names no model and
 *   does not count. The light also counts each model staging CLIProxy's /v1/models lists as a newer version of an allowed tier (newerModels).
 * - vent_console_slow_reads_24h: how many of the 17 reads the prod Vent console runs cost 1 core-second or more on prod ClickHouse. vent-console-cost.py
 *   beside this file builds them with vent.telemetry.read and vent.console.health from apps/vent/src at origin/main, the build prod runs, runs each once
 *   through Grafana with a log_comment tag and reads its CPU from otel.query_cost. Until release 21 (10-25) prod's console decoded the whole
 *   LogAttributes map of each call row, and its 24 h usage reads took 1.07 to 1.50 core-s on prod; on the columns of otel.vent_calls they take
 *   0.29 to 0.51. Goal p44, owner: "Make the Vent Grafana panels and alert rules cheap so they stop loading prod's database".
 * - vent_call_jumps: how many prod caller and integration pairs made at least JUMP_RATIO times their median daily calls of the 7 days before,
 *   and at least JUMP_FLOOR calls, in the last 24 h. A pair new in the window has median 0, so any new pair over the floor counts. Owner, 11-28
 *   (#1124-cost-management p52, p54), after a PostHog warehouse sync re-copied the whole API call log every hour for 11 days unseen: "this is
 *   precisely why we define these monitoring & alerts: 이런 문제를 surface하고 고치기." Each flagged row names the caller, the integration, its
 *   24 h calls and the median, so the reader finds the caller and fixes or hands off the waste.
 * A source it cannot read gives a source_error flagged slice with its reason, counted in source_errors, and leaves each metric it feeds out of
 * the output (the 999999 placeholder for a count to drive down), so its light is amber "not measured". A day with no counted call has no
 * success rate either, so vent_success_24h_pct is left out with a gap slice. Until 10-24 both wrote -1, which the runner judged as a miss.
 * The duty's definition is vent-integrations.duty.json beside this file: its name, text, schedule and helper line. This sets the live duty to it:
 *   curl -sS -H 'content-type: application/json' -d "{\"action\":\"set\",\"duty\":$(cat scripts/duties/vent-integrations.duty.json)}" http://127.0.0.1:5184/api/agents/ag_vent/duties
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
export const UNMEASURED = 999999;
export const HOSTS = { production: "https://vent.virev.ai", staging: "https://staging-vent.virev.ai" } as const;
/** Grafana as the Agents org reader, through prod Vent's grafana-agents integration with the grafana-read key. */
const GRAFANA = `${HOSTS.production}/grafana-agents`;
const VENT_HEALTH = join(dirname(fileURLToPath(import.meta.url)), "vent-health.py");
/** The ref whose apps/vent/src the lights are built with: what staging runs, and what prod runs after the next promote. */
const HEALTH_REF = "origin/staging";
/** The ref whose apps/vent/src prod Vent runs: promote.yml fast-forwards main to the staging sha it deploys. */
const PROD_REF = "origin/main";
const VENT_CONSOLE_COST = join(dirname(fileURLToPath(import.meta.url)), "vent-console-cost.py");
/** A console read at or over this many core-seconds counts as slow (goal p44). */
export const SLOW_READ_S = 1;
/** The duty report carries at most 3 items per metric (board skill check-ins.md, rule 4, owner 10-15). */
const ITEMS = 3;
const REVOKE_PROOF_AGENTS = "%breach-check/%";
/**
 * measured: replayed on prod otel.vent_calls for the 8 days to 11-28 11:00Z, 5x and 1,000 calls flagged 0 to 5 pairs a day, 14 in all, each a
 * real jump to look at (convex crawler 146,102 against a median of 14,220, crawler-v3 typesafe 12,666 against 188). A 100-call floor flagged 26,
 * the extra ones small bursts such as 118 golden ops-gateway calls; 3x flagged 24.
 */
export const JUMP_RATIO = 5;
export const JUMP_FLOOR = 1000;
/**
 * The target of the headline. The owner asked to "track stats success percent" (dm_vent p37, 10-19) and named no number, so 99 is the
 * duty's own target since 10-19. In the 33 days of runs to 11-29 prod read under it on 6 days, 11-10 to 11-15 (84.88% at the lowest),
 * and 99.86% or more on each of the last 5 runs.
 */
export const SUCCESS_TARGET_PCT = 99;
const HOUR_MS = 3_600_000;

type LightName = "red" | "yellow" | "green" | "grey";
export interface IntegrationLight {
  name: string;
  light: LightName;
  reason: string;
  windows: { "24h": { success: number; failures: number } };
  topFailure24h: { kind: string | null; status: number | null; errorCode: string | null; count: number } | null;
}
export interface HostRead { url: string; status: number; version?: string; error?: string }
/** When one Vent tier logged a build first and last, from service.version on its OTel rows. */
export interface VersionSpan { env: string; first: number; last: number }
/** One source address whose keyed prod calls Vent refused as vent_unauthorized in 24 h, with the integrations its paths named. */
export interface KeyRefusal { source: string; calls: number; last: number; integrations: string[] }
/** LLM calls on one Vent tier in 24 h for one caller, operation and model, and how many of them Vent refused as vent_model_not_allowed. */
export interface ModelCalls { env: string; caller: string; operation: string; model: string; calls: number; refused: number; last: number }
/** The models Vent allows (ALLOWED_MODELS in Vent's tables), the models staging CLIProxy lists and the LLM calls of both tiers in 24 h. */
export interface ModelReads { allowed: readonly string[]; listed: readonly string[]; rows: ModelCalls[] }
/** One read the prod Vent console runs and what one run of it cost on prod ClickHouse, null when otel.query_cost had no row for it. */
export interface ConsoleRead { name: string; cpu_s: number | null; read_rows: number | null }
/** One prod caller and integration pair: its calls in the last 24 h and in each of the 7 windows of 24 h before it, newest first. */
export interface PairVolume { caller: string; integration: string; last24h: number; before: number[] }
type Failed = { error: string };
export interface IntegrationReads {
  lights: IntegrationLight[] | Failed;
  hosts: { production: HostRead; staging: HostRead };
  spans: VersionSpan[] | Failed | null;
  refusals: KeyRefusal[] | Failed;
  /** The prod Vent call rows of 24 h the refusal read searched, its sample size. */
  refusalsRead?: number;
  models: ModelReads | Failed;
  consoleReads: ConsoleRead[] | Failed;
  volumes: PairVolume[] | Failed;
}

const failed = <T extends object>(value: T | Failed): value is Failed => "error" in value && typeof (value as Failed).error === "string";
const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16) + "Z";

/** Hours since staging first ran another build than prod, 0 when they match, null when a read is missing. */
export function behindHours(hosts: IntegrationReads["hosts"], spans: VersionSpan[] | null, now: number): { hours: number; since?: number } | null {
  const prod = hosts.production.version;
  const staging = hosts.staging.version;
  if (!prod || !staging) return null;
  if (prod === staging) return { hours: 0 };
  const prodFirst = spans?.find(span => span.env === "production")?.first;
  if (prodFirst === undefined) return null;
  const since = Math.max(prodFirst, spans?.find(span => span.env === "staging")?.last ?? 0);
  return { hours: round(Math.max(0, now - since) / HOUR_MS, 1), since };
}

const EFFORT_SUFFIX = /\([a-z]+\)$/;

/** The family a model id belongs to, such as claude for claude-opus-5-5(high) and gpt for gpt-6.1-sol. */
const family = (model: string) => model.split("-")[0]!;

/**
 * The rows whose calls named an older model of a tier family the allowed set covers, with only the refused calls of every other row (owner
 * rule c185). c185 names only the Claude and GPT tiers, so a model of another family, such as Typesafe's jev-1.13.0, is no older tier model:
 * on 11-05 staging Vent began reading the model from Jev's non-stream replies, and d2 read its 33 calls as old_model_calls_24h.
 * A name made of an allowed model with more words after it names no model at all, so none of its calls count. On 11-08 at 09:39Z a contact
 * finder knob test (~/work/playground/cf_knobs.py, "GEN_MODEL unknown") sent one staging crawler-v3 call on gpt-6-luna-nope, Vent refused
 * it, and d2 read it as old_model_calls_24h 1.
 */
export function oldModelCalls(reads: ModelReads): ModelCalls[] {
  const allowed = new Set(reads.allowed);
  const families = new Set(reads.allowed.map(family));
  const madeUp = (model: string) => reads.allowed.some(name => model.startsWith(`${name}-`));
  const older = (model: string) => families.has(family(model)) && !allowed.has(model.replace(EFFORT_SUFFIX, ""));
  return reads.rows
    .filter(row => !madeUp(row.model))
    .map(row => older(row.model) ? row : { ...row, calls: row.refused })
    .filter(row => row.calls > 0);
}

/** A model id's tier and version: gpt-6.1-sol is tier gpt-sol at 6.1, claude-fable-5-2 is claude-fable at 5.2, and a dated or other id is null. */
export function tierModel(model: string): { tier: string; version: [number, number] } | null {
  const gpt = /^(gpt(?:-image)?)-(\d+)(?:\.(\d+))?-([a-z]+)$/.exec(model);
  if (gpt) return { tier: `${gpt[1]}-${gpt[4]}`, version: [Number(gpt[2]), Number(gpt[3] ?? 0)] };
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(model);
  if (claude) return { tier: `claude-${claude[1]}`, version: [Number(claude[2]), Number(claude[3] ?? 0)] };
  return null;
}

const newerVersion = (a: [number, number], b: [number, number]) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** The listed models that are a newer version of an allowed model's tier, each with the allowed model it beats. A tier with no allowed model is left out. */
export function newerModels(allowed: readonly string[], listed: readonly string[]): { model: string; allowed: string }[] {
  const newest = new Map<string, { model: string; version: [number, number] }>();
  for (const model of allowed) {
    const parsed = tierModel(model);
    const held = parsed && newest.get(parsed.tier);
    if (parsed && (!held || newerVersion(parsed.version, held.version))) newest.set(parsed.tier, { model, version: parsed.version });
  }
  return [...new Set(listed)].sort().flatMap(model => {
    const parsed = tierModel(model);
    const held = parsed && newest.get(parsed.tier);
    return parsed && held && newerVersion(parsed.version, held.version) ? [{ model, allowed: held.model }] : [];
  });
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** The pairs whose last 24 h reached JUMP_RATIO times the median of the 7 days before and JUMP_FLOOR calls, largest first, with that median. */
export function callJumps(volumes: PairVolume[]): (PairVolume & { median: number })[] {
  return volumes
    .map(pair => ({ ...pair, median: median(pair.before) }))
    .filter(pair => pair.last24h >= JUMP_FLOOR && pair.last24h >= JUMP_RATIO * pair.median)
    .sort((a, b) => b.last24h - a.last24h);
}

/** ALLOWED_MODELS from the text of Vent's tables (apps/vent/src/vent/tables). */
export function allowedModels(tables: string): string[] {
  const set = /^ALLOWED_MODELS\b[^=]*=\s*frozenset\(\s*\{([^}]*)\}/m.exec(tables)?.[1];
  const models = set ? [...set.matchAll(/"([^"]+)"/g)].map(match => match[1]!) : [];
  if (!models.length) throw new Error("no ALLOWED_MODELS set in apps/vent/src/vent/tables");
  return models;
}

/** Vent's tables are the files of apps/vent/src/vent/tables since auto-sns-agent's 2026-11-26 split and one tables.py before. */
const VENT_TABLE_FILE = /^apps\/vent\/src\/vent\/tables(\.py|\/[a-z_]+\.py)$/;

/** Vent's tables at `ref` as one text, whichever layout the ref holds. Throws when it holds neither. */
export async function ventTablesAt(ref: string): Promise<string> {
  const paths = (await run("git", ["ls-tree", "-r", "--name-only", ref, "--", "apps/vent/src/vent/"])).split("\n").filter(path => VENT_TABLE_FILE.test(path)).sort();
  if (!paths.length) throw new Error(`${ref} has no apps/vent/src/vent/tables`);
  return (await Promise.all(paths.map(path => run("git", ["show", `${ref}:${path}`])))).join("\n");
}

/**
 * `n`, the sample size of each metric (board skill plan-and-duties.md, duties rule 9): counted prod calls, integrations with a prod light, prod
 * call rows searched for refused keys, LLM calls read by model, console reads timed and prod calls read per caller and integration over 8 days. A read that failed counts 0.
 */
export type VentIntegrationsOutput = PrecheckOutput & { n: Record<string, number>; lights: Light[] };

/**
 * The duty's lights, the headline first. Each asks for what the owner's words ask: "check, notify whether each integration is active
 * (especially the flaky ones). have a green light thing, track stats success percent" (dm_vent p37, 10-19), "ONLY THE LATEST MODEL of each
 * tier ... nothing else should be allowed. period." (dm_vent p140, 10-28) and "이런 문제를 surface하고 고치기" (#1124-cost-management p54,
 * 11-28). A number its read could not give, or one read over 0 things, is amber "not measured".
 */
export function integrationLights(metrics: Record<string, number>, n: Record<string, number>): Light[] {
  const read = (key: string) => metrics[key] === UNMEASURED ? undefined : metrics[key];
  return [
    light("prod call success, 24 h", read("vent_success_24h_pct"), ">=", SUCCESS_TARGET_PCT, "%", n.vent_success_24h_pct),
    light("integration lights on the prod console", read("red_integrations_prod"), "<=", 0, " red", n.red_integrations_prod),
    light("calls on an older model and newer models Vent refuses, 24 h", read("old_model_calls_24h"), "<=", 0, "", n.old_model_calls_24h),
    light("caller pairs at 5x their usual calls, 24 h", read("vent_call_jumps"), "<=", 0, " pairs", n.vent_call_jumps),
  ];
}

export function integrationMetrics(reads: IntegrationReads, at: number): VentIntegrationsOutput {
  const flagged: FlaggedSlice[] = [];
  const metrics: Record<string, number> = {};
  const n: Record<string, number> = { vent_success_24h_pct: 0, red_integrations_prod: 0, vent_key_refused_sources: 0, vent_console_slow_reads_24h: 0, old_model_calls_24h: 0, vent_call_jumps: 0 };
  const lastEventAt: Record<string, number> = {};
  let sourceErrors = 0;
  const sourceError = (excerpt: string) => { sourceErrors++; flagged.push({ at, kind: "source_error", excerpt: excerpt.slice(0, 300) }); };

  if (failed(reads.lights)) {
    sourceError(`prod integration lights could not be built: ${reads.lights.error}`);
    metrics.red_integrations_prod = UNMEASURED;
  } else {
    const lights = reads.lights;
    const counted = (light: IntegrationLight) => light.windows["24h"].success + light.windows["24h"].failures;
    const ok = lights.reduce((sum, light) => sum + light.windows["24h"].success, 0);
    const total = lights.reduce((sum, light) => sum + counted(light), 0);
    metrics.vent_counted_calls_24h = total;
    n.vent_success_24h_pct = total;
    metrics.vent_failed_calls_24h = total - ok;
    if (total) metrics.vent_success_24h_pct = round(100 * ok / total, 2);
    else flagged.push({ at, kind: "gap", excerpt: "prod Vent logged no counted outbound call in 24 h, so there is no success rate to read" });
    const failing = lights.filter(light => light.windows["24h"].failures > 0).sort((a, b) => b.windows["24h"].failures - a.windows["24h"].failures);
    for (const light of failing.slice(0, ITEMS)) {
      const top = light.topFailure24h;
      const mostly = top ? `, mostly ${[top.kind, top.status && `HTTP ${top.status}`, top.errorCode].filter(Boolean).join(" ")} (${top.count})` : "";
      flagged.push({ at, kind: "call_failed", item: light.name, excerpt: `${light.name}: ${light.windows["24h"].failures} of ${counted(light)} counted prod calls failed in 24 h${mostly}`.slice(0, 300) });
    }
    const red = lights.filter(light => light.light === "red");
    metrics.red_integrations_prod = red.length;
    n.red_integrations_prod = lights.length;
    metrics.yellow_integrations_prod = lights.filter(light => light.light === "yellow").length;
    for (const light of red.slice(0, ITEMS)) flagged.push({ at, kind: "red_light", item: light.name, excerpt: `${light.name} is red on the prod Vent console: ${light.reason}`.slice(0, 300) });
  }

  const hosts = [reads.hosts.production, reads.hosts.staging];
  metrics.vent_hosts_down = hosts.filter(host => host.status !== 200).length;
  for (const host of hosts) if (host.status !== 200) flagged.push({ at, kind: "host_down", item: host.url, excerpt: `${host.url}/healthz gave ${host.error ?? `HTTP ${host.status}`}`.slice(0, 300) });

  if (failed(reads.refusals)) {
    sourceError(`refused prod Vent calls could not be read from ClickHouse: ${reads.refusals.error}`);
    metrics.vent_key_refused_sources = UNMEASURED;
  } else {
    const refusals = [...reads.refusals].sort((a, b) => b.calls - a.calls);
    metrics.vent_key_refused_sources = refusals.length;
    n.vent_key_refused_sources = reads.refusalsRead ?? 0;
    if (refusals.length) lastEventAt.vent_key_refused_sources = Math.max(...refusals.map(refusal => refusal.last));
    for (const refusal of refusals.slice(0, ITEMS)) {
      const named = refusal.integrations.length ? ` for ${refusal.integrations.join(", ")}` : "";
      flagged.push({ at, kind: "key_refused", item: refusal.source, excerpt: `${refusal.source}: ${refusal.calls} prod Vent calls${named} refused as vent_unauthorized with a key Vent does not know in 24 h, last at ${iso(refusal.last)}`.slice(0, 300) });
    }
  }

  if (failed(reads.models)) {
    sourceError(`LLM calls by model could not be read: ${reads.models.error}`);
    metrics.old_model_calls_24h = UNMEASURED;
  } else {
    const old = oldModelCalls(reads.models).sort((a, b) => b.calls - a.calls);
    const newer = newerModels(reads.models.allowed, reads.models.listed);
    metrics.newer_models_not_allowed = newer.length;
    metrics.old_model_calls_24h = old.reduce((sum, row) => sum + row.calls, 0) + newer.length;
    n.old_model_calls_24h = reads.models.rows.reduce((sum, row) => sum + row.calls, 0) + reads.models.listed.length;
    for (const env of ["production", "staging"]) metrics[`old_model_calls_${env === "production" ? "prod" : env}_24h`] = old.filter(row => row.env === env).reduce((sum, row) => sum + row.calls, 0);
    if (newer.length) lastEventAt.old_model_calls_24h = at;
    else if (old.length) lastEventAt.old_model_calls_24h = Math.max(...old.map(row => row.last));
    for (const row of newer.slice(0, ITEMS)) {
      flagged.push({ at, kind: "newer_model", item: row.model, excerpt: `newer: ${row.model} > allowed ${row.allowed}, listed by staging CLIProxy /v1/models while Vent's ALLOWED_MODELS refuses it` });
    }
    for (const row of old.slice(0, Math.max(0, ITEMS - newer.length))) {
      const refused = row.refused ? `, ${row.refused} refused by Vent` : ", all let through";
      flagged.push({ at, kind: "old_model", item: `${row.env} ${row.caller} ${row.operation} ${row.model}`, excerpt: `${row.env} ${row.caller}: ${row.calls} Vent calls on ${row.operation || "no operation"} named ${row.model || "no model"}, outside the newest model of each tier, in 24 h${refused}, last at ${iso(row.last)}`.slice(0, 300) });
    }
  }

  const unread = failed(reads.consoleReads) ? reads.consoleReads.error
    : !reads.consoleReads.length ? "no console read was built"
    : reads.consoleReads.some(read => read.cpu_s === null) ? `otel.query_cost had no row for ${reads.consoleReads.filter(read => read.cpu_s === null).map(read => read.name).join(", ")}`
    : null;
  if (unread !== null || failed(reads.consoleReads)) {
    sourceError(`prod Vent console read costs could not be read: ${unread}`);
    metrics.vent_console_slow_reads_24h = UNMEASURED;
  } else {
    const slow = reads.consoleReads.filter(read => (read.cpu_s ?? 0) >= SLOW_READ_S).sort((a, b) => (b.cpu_s ?? 0) - (a.cpu_s ?? 0));
    metrics.vent_console_slow_reads_24h = slow.length;
    n.vent_console_slow_reads_24h = reads.consoleReads.length;
    for (const read of slow.slice(0, ITEMS)) {
      flagged.push({ at, kind: "slow_console_read", item: read.name, excerpt: `prod Vent console read ${read.name} took ${read.cpu_s} core-s on prod ClickHouse for ${read.read_rows} rows` });
    }
  }

  if (failed(reads.volumes)) {
    sourceError(`prod Vent calls per caller and integration could not be read: ${reads.volumes.error}`);
    metrics.vent_call_jumps = UNMEASURED;
  } else {
    const jumps = callJumps(reads.volumes);
    metrics.vent_call_jumps = jumps.length;
    n.vent_call_jumps = reads.volumes.reduce((sum, pair) => sum + pair.last24h + pair.before.reduce((a, b) => a + b, 0), 0);
    for (const pair of jumps.slice(0, ITEMS)) {
      const item = `${pair.caller || "no caller"} ${pair.integration || "no integration"}`;
      flagged.push({ at, kind: "call_jump", item, excerpt: `${item}: ${pair.last24h} prod Vent calls in 24 h against a median of ${pair.median} a day over the 7 days before` });
    }
  }

  if (reads.spans && failed(reads.spans)) sourceError(`Vent build history could not be read from ClickHouse: ${reads.spans.error}`);
  const behind = behindHours(reads.hosts, reads.spans && !failed(reads.spans) ? reads.spans : null, at);
  const { production, staging } = reads.hosts;
  if (!behind) {
    if (!reads.spans || !failed(reads.spans)) sourceError(`no build to compare: prod /healthz version ${production.version ?? "unread"}, staging ${staging.version ?? "unread"}, or no OTel row for prod's build`);
    metrics.prod_vent_behind_staging_h = UNMEASURED;
  } else {
    metrics.prod_vent_behind_staging_h = behind.hours;
    if (behind.since !== undefined) {
      flagged.push({ at, kind: "behind_staging", item: production.version ?? "", excerpt: `prod Vent runs ${production.version} and staging runs ${staging.version}; they differ since ${iso(behind.since)}` });
    }
  }
  metrics.source_errors = sourceErrors;
  return { lights: integrationLights(metrics, n), metrics, flagged, n, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}

const run = (file: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) => new Promise<string>((resolve, reject) => {
  execFile(file, args, { cwd: REPO, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 64 << 20 },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args.slice(0, 2).join(" ")}: ${String(stderr).trim().split("\n").slice(-2).join(" ").slice(-200) || error.message}`)) : resolve(stdout));
});
const errorText = (error: unknown) => {
  if (!(error instanceof Error)) return String(error);
  const code = (error.cause as { code?: string } | undefined)?.code;
  return code ? `${error.message} (${code})` : error.message;
};

async function envKey(app: string, file: string, name: string): Promise<string> {
  const token = (await new Promise<string>((resolve, reject) => execFile("npx", ["--no-install", "dotenvx", "get", name, "-f", file, "--strict"],
    { cwd: join(REPO, app), encoding: "utf8" }, (error, stdout) => error ? reject(error) : resolve(stdout)))).trim();
  if (!token || token.startsWith("encrypted:")) throw new Error(`${name} is missing or encrypted in ${app}/${file}`);
  return token;
}

const grafanaToken = () => envKey("apps/infra", ".env", "GRAFANA_READ_VENT_KEY");

async function listedModels(): Promise<string[]> {
  const key = await envKey("apps/research-agent-be", ".env.staging", "VENT_KEY");
  const response = await fetch(`${HOSTS.staging}/llm/openai/v1/models`, { headers: { authorization: `Bearer ${key}`, "x-vent-operation": "search_asset_images" } });
  const body = await response.json().catch(() => null) as { data?: { id?: unknown }[] } | null;
  const ids = Array.isArray(body?.data) ? body.data.map(model => model.id).filter((id): id is string => typeof id === "string") : [];
  if (!response.ok || !ids.length) throw new Error(`staging CLIProxy /v1/models through staging Vent gave HTTP ${response.status} with ${ids.length} models`);
  return ids;
}

async function host(url: string): Promise<HostRead> {
  try {
    const response = await fetch(`${url}/healthz`);
    const body = await response.json().catch(() => null) as { version?: unknown } | null;
    return { url, status: response.status, ...(typeof body?.version === "string" ? { version: body.version } : {}) };
  } catch (error) { return { url, status: 0, error: errorText(error) }; }
}

/** The prod lights, built by vent.console.health from apps/vent/src at HEALTH_REF with the checkout's apps/vent python. */
async function lights(token: string, dir: string): Promise<IntegrationLight[]> {
  const tar = join(dir, "vent-src.tar");
  await run("git", ["fetch", "--quiet", "origin", "staging"]);
  await run("git", ["archive", "--output", tar, HEALTH_REF, "apps/vent/src"]);
  await run("tar", ["-xf", tar, "-C", dir]);
  const stdout = await run(join(REPO, "apps/vent/.venv/bin/python"), [VENT_HEALTH, "production", GRAFANA], {
    env: { ...process.env, GRAFANA_READ_VENT_KEY: token, PYTHONPATH: join(dir, "apps/vent/src") },
  });
  return (JSON.parse(stdout) as { integrations: IntegrationLight[] }).integrations;
}

/** The prod Vent console's reads and their cost, built by vent-console-cost.py from apps/vent/src at PROD_REF with the checkout's apps/vent python. */
async function consoleReads(token: string, dir: string): Promise<ConsoleRead[]> {
  const tar = join(dir, "vent-src-prod.tar");
  const tree = join(dir, "prod");
  await run("git", ["fetch", "--quiet", "origin", "main"]);
  await run("git", ["archive", "--output", tar, PROD_REF, "apps/vent/src"]);
  await run("mkdir", ["-p", tree]);
  await run("tar", ["-xf", tar, "-C", tree]);
  const stdout = await run(join(REPO, "apps/vent/.venv/bin/python"), [VENT_CONSOLE_COST, "production", GRAFANA], {
    env: { ...process.env, GRAFANA_READ_VENT_KEY: token, PYTHONPATH: join(tree, "apps/vent/src") },
  });
  return (JSON.parse(stdout) as { reads: ConsoleRead[] }).reads;
}

/** One ClickHouse query through Grafana, as a column reader and its row count. */
export async function clickhouse(token: string, sql: string): Promise<{ rows: number; column: (name: string) => unknown[] }> {
  const response = await fetch(`${GRAFANA}/api/ds/query`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ queries: [{ refId: "A", datasource: { uid: "grafana_clickhouse" }, rawSql: sql, format: 1, queryType: "table" }], from: "now-1h", to: "now" }),
  });
  const body = await response.json().catch(() => null) as { results?: { A?: { frames?: { schema: { fields: { name: string }[] }; data: { values: unknown[][] } }[]; error?: string } } } | null;
  const result = body?.results?.A;
  if (!response.ok || !result || result.error) throw new Error(`HTTP ${response.status}: ${String(result?.error ?? "no result").slice(0, 160)}`);
  const frame = result.frames?.[0];
  if (!frame) return { rows: 0, column: () => [] };
  const names = frame.schema.fields.map(field => field.name);
  const column = (name: string) => frame.data.values[names.indexOf(name)] ?? [];
  return { rows: frame.data.values[0]?.length ?? 0, column };
}

/** When each tier first and last logged a call on prod's build. otel.vent_calls holds only Vent's call rows: the same scan of otel.otel_logs took 26 to 60 s and hit Grafana's deadline on 10-24, this one 0.4 to 2.3 s. */
async function spans(token: string, version: string): Promise<VersionSpan[]> {
  if (!/^[\w.-]+$/.test(version)) throw new Error(`prod /healthz version ${JSON.stringify(version).slice(0, 40)} is not a build id`);
  const sql = "SELECT ResourceAttributes['deployment.environment.name'] AS env, toFloat64(toUnixTimestamp64Milli(min(Timestamp))) AS first, " +
    "toFloat64(toUnixTimestamp64Milli(max(Timestamp))) AS last FROM otel.vent_calls " +
    `WHERE ResourceAttributes['service.version'] = '${version}' GROUP BY env`;
  const { rows, column } = await clickhouse(token, sql);
  return Array.from({ length: rows }, (_, index) => ({ env: String(column("env")[index]), first: Number(column("first")[index]), last: Number(column("last")[index]) }));
}

/** How many prod Vent call rows of 24 h the refusal read searches. */
async function prodCallRows(token: string): Promise<number> {
  const { column } = await clickhouse(token, "SELECT toFloat64(count()) AS rows FROM otel.vent_calls " +
    "WHERE ResourceAttributes['deployment.environment.name'] = 'production' AND Timestamp > now() - INTERVAL 24 HOUR");
  return Number(column("rows")[0] ?? 0);
}

/** Prod calls Vent refused as vent_unauthorized in 24 h that carried a key, per source address, from the columns telemetry.py writes on a refusal. */
async function keyRefusals(token: string): Promise<KeyRefusal[]> {
  const sql = "SELECT `client.address` AS source, toFloat64(count()) AS calls, " +
    "toFloat64(toUnixTimestamp64Milli(max(Timestamp))) AS last, arrayStringConcat(arraySort(groupUniqArrayIf(`vent.requested_integration`, `vent.requested_integration` != '')), ',') AS integrations " +
    "FROM otel.vent_calls WHERE ResourceAttributes['deployment.environment.name'] = 'production' AND Timestamp > now() - INTERVAL 24 HOUR " +
    "AND `vent.outcome` = 'refused' AND `vent.error_code` = 'vent_unauthorized' AND `vent.key_present` = 'true' " +
    `AND \`user_agent.original\` NOT LIKE '${REVOKE_PROOF_AGENTS}' GROUP BY source`;
  const { rows, column } = await clickhouse(token, sql);
  return Array.from({ length: rows }, (_, index) => ({
    source: String(column("source")[index]) || "no address", calls: Number(column("calls")[index]), last: Number(column("last")[index]),
    integrations: String(column("integrations")[index] ?? "").split(",").filter(Boolean),
  }));
}

/** Prod Vent calls per caller and integration in the last 24 h and in each of the 7 windows of 24 h before it. */
async function pairVolumes(token: string): Promise<PairVolume[]> {
  const windows = Array.from({ length: 8 }, (_, day) =>
    `toFloat64(countIf(Timestamp > now() - INTERVAL ${24 * (day + 1)} HOUR AND Timestamp <= now() - INTERVAL ${24 * day} HOUR)) AS d${day}`).join(", ");
  const sql = `SELECT \`vent.caller\` AS caller, \`vent.integration\` AS integration, ${windows} FROM otel.vent_calls ` +
    "WHERE ResourceAttributes['deployment.environment.name'] = 'production' AND Body = 'vent.call' AND Timestamp > now() - INTERVAL 192 HOUR " +
    "GROUP BY caller, integration";
  const { rows, column } = await clickhouse(token, sql);
  return Array.from({ length: rows }, (_, index) => ({
    caller: String(column("caller")[index] ?? ""), integration: String(column("integration")[index] ?? ""),
    last24h: Number(column("d0")[index]), before: Array.from({ length: 7 }, (_, day) => Number(column(`d${day + 1}`)[index])),
  }));
}

/** LLM calls on prod and staging Vent in 24 h per tier, caller, operation and model, as vent_models_query.py reads them, and the allowed set at HEALTH_REF. */
async function modelCalls(token: string): Promise<ModelReads> {
  const [allowed, listed] = await Promise.all([ventTablesAt(HEALTH_REF).then(allowedModels), listedModels()]);
  const sql = "SELECT ResourceAttributes['deployment.environment.name'] AS env, `vent.caller` AS caller, `vent.operation` AS operation, " +
    "`gen_ai.request.model` AS model, toFloat64(count()) AS calls, " +
    "toFloat64(countIf(`vent.outcome` = 'refused' AND `vent.error_code` = 'vent_model_not_allowed')) AS refused, " +
    "toFloat64(toUnixTimestamp64Milli(max(Timestamp))) AS last FROM otel.vent_calls " +
    "WHERE ResourceAttributes['deployment.environment.name'] IN ('production', 'staging') AND Body = 'vent.call' AND Timestamp > now() - INTERVAL 24 HOUR " +
    "AND (`vent.integration` LIKE 'cliproxy-%' AND `vent.integration` != 'cliproxy-management' OR `vent.integration` = 'gemini' " +
    "OR `gen_ai.request.model` != '' OR `vent.error_code` = 'vent_model_not_allowed') GROUP BY env, caller, operation, model";
  const { rows, column } = await clickhouse(token, sql);
  return {
    allowed,
    listed,
    rows: Array.from({ length: rows }, (_, index) => ({
      env: String(column("env")[index]), caller: String(column("caller")[index]) || "no caller", operation: String(column("operation")[index] ?? ""),
      model: String(column("model")[index] ?? ""), calls: Number(column("calls")[index]), refused: Number(column("refused")[index]), last: Number(column("last")[index]),
    })),
  };
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("vent-integrations: OUTPUT_FILE is not set\n"); process.exit(2); }
  const at = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "vent-integrations-"));
  try {
    const token = await grafanaToken().catch((error: unknown) => ({ error: errorText(error) }));
    const hostsRead = Promise.all([host(HOSTS.production), host(HOSTS.staging)]).then(([production, staging]) => ({ production, staging }));
    const spansRead = hostsRead.then(({ production, staging }) => {
      if (typeof token !== "string") return token;
      if (!production.version || !staging.version || production.version === staging.version) return null;
      return spans(token, production.version).catch((error: unknown) => ({ error: errorText(error) }));
    });
    const [lightsRead, hosts, history, refusals, refusalsRead, models, consoleCost, volumes] = await Promise.all([
      typeof token === "string" ? lights(token, dir).catch((error: unknown) => ({ error: errorText(error) })) : Promise.resolve(token),
      hostsRead,
      spansRead,
      typeof token === "string" ? keyRefusals(token).catch((error: unknown) => ({ error: errorText(error) })) : Promise.resolve(token),
      typeof token === "string" ? prodCallRows(token).catch(() => 0) : Promise.resolve(0),
      typeof token === "string" ? modelCalls(token).catch((error: unknown) => ({ error: errorText(error) })) : Promise.resolve(token),
      typeof token === "string" ? consoleReads(token, dir).catch((error: unknown) => ({ error: errorText(error) })) : Promise.resolve(token),
      typeof token === "string" ? pairVolumes(token).catch((error: unknown) => ({ error: errorText(error) })) : Promise.resolve(token),
    ]);
    await writeFile(output, JSON.stringify(integrationMetrics({ lights: lightsRead, hosts, spans: history, refusals, refusalsRead, models, consoleReads: consoleCost, volumes }, at), null, 2) + "\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
