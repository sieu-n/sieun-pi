import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { DutyMetric, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import {
  type DsQuery, DAY, HOUR, PG, PROM, REPO, grafanaClient, prodReader, promInstant, readGrafanaAuth, round1, settle, sqlRows, unmeasuredFlag, utc,
} from "./estate-reads.ts";
import { adminQuery, convexBackend, type ConvexBackend, type ConvexTier, readEnvRow } from "./convex-admin.ts";

/**
 * The Watchlist green duty's precheck for launch main bro (`node --import tsx scripts/duties/watchlist-green.ts`). Code only, no model
 * call, reads only. It measures goal p35 (the Watchlist screen, /app/analytics/monitor, all green on staging and prod, collabs included) from:
 * - the workspaces it scores on each tier: every org the crawl gate admits (Convex internalQuery org/customerWorkspaces:gateOrgs, the answer
 *   crawler-v3 reads from POST /api/crawl-gate/customer-orgs) whose watch group wants at least one crawler target (watch_target_demand),
 *   so no workspace id is typed here (c281, owner 12-02: "아오 이런 병신같은 로직 전부 검사해서 없애");
 * - each prod workspace's watch keys: the prod Convex backend VITE_CONVEX_URL of apps/api-portal/.env names, internalQuery
 *   search/watchTargets:pageKeys with orgId, paged in this one node process with that backend's admin key from apps/ci/.env (convex-admin.ts);
 * - prod watch_targets monitor rows and the watch runs settled in 24 h (watch_target_claims): two reads through estate_pg_prod
 *   (estate-reads.ts prodReader), and staging watch_targets monitor rows from estate_pg_stg, scored only for the unpaused watches of the
 *   staging workspaces, which the staging crawler's group read names (groupKeys);
 * - the prod watch gauges of estate_prometheus through Grafana (detail and the loop age), and pause.watch from estate_pg_prod.
 * Green is the Watchlist's green check (apps/search/src/lib/watchlist/words.ts watchWordsOf, state `checked`): an unpaused monitor row whose
 * last run settled ok, at any age, unless it is a collab row the screen reads Waiting (collabLaneWaits: idle past its own next_due_at, which
 * the row's cadence sets, or its last run starved). An unpaused row on an account the platform removed or holds private is green at any age, as the
 * Watchlist reads it checked ("Removed on Instagram", "Private on Instagram", apps/search/src/lib/watchlist/words.ts walkGone and walkPrivate):
 * the crawler reads it again only on its weekly recheck. An unpaused row added under 24 h ago that the Watchlist does not read Stopped is green
 * too: it has its first day to be read, as crawler health.py _NO_GOOD_READ gives it. On 10-20 at 01:30:40Z d2 read staging at 98.1% for one
 * tagged row 40 s old, the glossier watch a hosted e2e run added at 01:30Z: the collab lane opened its run at 01:31Z and the run's cleanup
 * deleted the row at 01:37Z (crawler_v3_watch_targets_rows and lane_open_runs on estate_prometheus_stg). A workspace's account is green when
 * every watch the workspace has on it (posts and collab) is green. The judged numbers sum every workspace, an account two workspaces
 * watch counting once for each, and each workspace that is not all green gets its own workspace_watchlist line. The metric keys keep their
 * owner_ names, because the duty record of launch main bro's chat and its run history judge those keys.
 */

const DUTY_FILE = join(dirname(fileURLToPath(import.meta.url)), "watchlist-green.duty.json");

/*
 * The four judged metrics in watchlist-green.duty.json (c75: one headline and at most 3 more) and their sources:
 * - owner_green_pct >= 100 is the headline: the owner, 10-09, "make this screen functional all green, including collabs", and 10-10, "most
 *   importantly staging and prod watchlist all green". It sums every scored workspace's accounts; an account is green when every watch the
 *   workspace has on it, posts and collab, is green.
 *   While a tier's watch_paused_by is not empty (readHold), its Watchlist paints every open row Waiting, so only rows a read closed count green there
 *   (closedThroughHold), and a watch_held flag names the hold's code and start; claims_stopped flags no claim for LOOP_STALL_S while a row a claim could take has been due that long (monitorDueAge).
 * - staging_green_pct >= 100: the staging half of that sentence. It is the share of unpaused staging monitor rows, posts and collabs, that the
 *   Watchlist draws checked, summed over the scored staging workspaces, from staging watch_targets itself, so a row whose reads keep failing counts (the overdue gauge misses those, health.py _NO_GOOD_READ).
 *   Paused staging rows are out of the staging Watchlist by design: the owner's t17 answer asked for "only like 10 accounts" in staging.
 * - watchlist_risks <= 0: the standing risks on the chat's risk page (wiki apps/crawler-v3/engage-reads-and-watchlist-risks) that fire, counted
 *   one each: an owner watch whose chip reads Stopped (stopReason below, the rules of apps/search/src/lib/watchlist/words.ts; p119) other than
 *   a hidden account, which the owner's t31 answer of 2026-10-21 keeps Stopped as an accepted state (isAcceptedHidden: green, no risk, its
 *   own owner_hidden line, where a dead doc_id, F16, shows as a wave), a prod Kafka stream whose unread records fill over BUS_FILL_LIMIT of its byte cap or whose
 *   broker retention.bytes differs from the registry in code (p116, the two crawler-bus-retention.yaml alerts), 1 while those byte gauges are
 *   missing on prod (no alert can fire then), an owner collab watch with no unpaused prod tagged monitor row (it can never turn green), and 1
 *   when a page of the owner org's group read is not a 200, its first read takes past GROUP_FIRST_READ_LIMIT_S (p314) or the read right after
 *   it past GROUP_WARM_READ_LIMIT_S (p302, groupRead). c75 leaves no slot for them as metrics of their own; their seconds are run detail.
 *   It took collab_pushed_pct's slot on 10-18 (c75); collab_pushed_pct stays as run detail.
 * - prod_read_error_pct <= READ_ERROR_TARGET_PCT: the error share of prod watch runs that settled with an answer (ok, error or gone) in 24 h, from
 *   watch_target_claims. A proxy connect a retry recovered settles ok, so it is no error here (c73: up to about half of connects fail by design).
 *   Starved runs (no account free) and superseded runs never asked Instagram, so they are detail lines.
 * The rest is run detail, written to output.metrics after the judged keys and never judged: collab_pushed_pct, owner_stopped_watches, prod_posts_fresh_pct, prod_loop_age_s, group_first_read_max_s, group_warm_read_max_s,
 * staging_posts_green_pct, staging_tagged_not_green and source_errors. A failed source still misses the metrics it feeds (NEEDS), and a prod
 * watch scheduler loop that is stalled past LOOP_STALL_S, or never ticked, misses prod_read_error_pct, since no read can finish while it stands.
 * The schedule, daily at 06:28 (c66), runs the Convex walk (22 pages, 10.4 s measured 2026-10-12) and the prod and staging reads once a day.
 * The duty's timeoutMs 240000 is the runner's soft target, 10 s past WATCH_DEADLINE_MS, and the hard stop is the daily interval.
 */

/**
 * The normal error share of finished prod watch reads, measured 2026-10-15 from prod watch_target_claims (settled runs per hour by outcome,
 * 10-09 to 10-15): before the 10-14 06Z scrape_blocked incident, the 38 hours from 10-12 00Z to 10-14 06Z with at least 100 finished reads had a
 * median of 1.4% and a 75th percentile of 4.6%; the 32 of them without an incident pooled 1.6% (90th percentile 4.6%), and the whole day of 10-12
 * read 1.4%. The incident hours ran 17% to 66%, and 10-14 and 10-15 ran 55% and 50% (scrape_blocked on 7,910 posts rows). 5% sits above every
 * normal hour's 75th percentile and below every incident hour.
 */
export const READ_ERROR_TARGET_PCT = 5;
/** prod_read_error_pct's trailing window: the watch runs RECEIPTS_SQL reads, settled in the last 24 h. */
export const READ_WINDOW_MS = DAY;
/** The prod watch-scheduler alert, apps/infra/metal/config/obs/grafana/alerting/crawler-health.yaml (loop age over 300 s). */
export const LOOP_STALL_S = 300;

/** The crawl gate's answer on a deployment: the org ids it lets read and the org id prefixes of the per-run monitoring workspaces. */
export const GATE_QUERY = "org/customerWorkspaces:gateOrgs";
export interface GateAnswer { org_ids: string[]; org_prefixes: string[] }
/** Each watch group that wants crawler targets, with its target count: 122 groups and 19,034 rows on prod on 12-02. */
export const DEMAND_SQL = "select grp, count(*) as targets from watch_target_demand group by grp";
/** A workspace with live watches the crawl gate admits: its org, its watch group (watchGroupId) and the targets the group wants. */
export interface LiveWorkspace { org: string; grp: string; targets: number }
/** A scored workspace and its watch keys. */
export interface Workspace { org: string; keys: string[] }
/**
 * The workspaces to score: each org id of the gate's answer whose watch group has demand rows, the most targets first. The gate's prefixes
 * are left out, because crawler-v3 crawl_gate.is_paid_group admits a watch group only by an exact org id. Only staff can be in a workspace
 * the gate leaves out, such as the house and Dogfeeding workspaces and a sign-up check's throwaway org (mac-management, 2026-10-20 16:17Z,
 * unpaused about 1,000 old staging rows for minutes), so none of them moves a judged number.
 */
export function liveWorkspaces(gate: GateAnswer, demand: readonly Record<string, unknown>[]): LiveWorkspace[] {
  const targets = new Map(demand.map(row => [String(row.grp), Number(row.targets) || 0]));
  return gate.org_ids.map(org => { const grp = watchGroupId(org); return { org, grp, targets: targets.get(grp) ?? 0 }; })
    .filter(ws => ws.targets > 0).sort((a, b) => b.targets - a.targets || a.org.localeCompare(b.org));
}
/** Each workspace's keys, read one workspace after another. */
export async function workspaceKeys(live: readonly LiveWorkspace[], read: (ws: LiveWorkspace) => Promise<string[]>): Promise<Workspace[]> {
  const out: Workspace[] = [];
  for (const ws of live) out.push({ org: ws.org, keys: await read(ws) });
  return out;
}

/** Keys one search/watchTargets:resolveKeys call folds (RESOLVE_CHUNK in auto-sns-agent convex/search/watchTargets.ts). */
export const RESOLVE_CHUNK = 250;
/** Each Convex watch key's owners: the watch group ids of the orgs with an unpaused watch on it, from its resolveKeys fold. */
export type KeyOwners = (keys: string[]) => Promise<Map<string, string[]>>;
/** The part of one resolveKeys fold KeyOwners reads. */
interface ResolvedKey { key: string; op: "put" | "delete"; config?: { owners?: { grp: string }[] } }
/**
 * The workspaces without the watches each one paused itself, and how many it left out. A key with no unpaused prod row whose fold names no owner
 * from the workspace's watch group is a watch that workspace paused, which the Watchlist draws Off (words.ts watchWordsOf, intent.paused), so it
 * is neither green nor a miss (p396: d2 reads what the screen draws). On prod on 12-05 org_3MYD5fcJ009L0tpITjFw33vJCqD's paused TikTok
 * account watch asupprimee read "posts no unpaused monitor row". A key the fold still names this workspace on stays, so a watch the crawler
 * never got still reads as a miss.
 */
export async function withoutPaused(workspaces: readonly Workspace[], byId: ReadonlyMap<string, WatchRow>, owners: KeyOwners): Promise<{ workspaces: Workspace[]; paused: number }> {
  const unread = (key: string): boolean => { const want = rowKeyOf(key); return !!want && !byId.has(id(want)); };
  const asked = [...new Set(workspaces.flatMap(ws => ws.keys.filter(unread)))];
  const owned = new Map<string, string[]>();
  for (let i = 0; i < asked.length; i += RESOLVE_CHUNK) for (const [key, grps] of await owners(asked.slice(i, i + RESOLVE_CHUNK))) owned.set(key, grps);
  const missing = asked.filter(key => !owned.has(key));
  if (missing.length) throw new Error(`resolveKeys answered no fold for ${missing.length} keys, such as ${missing[0]}`);
  let paused = 0;
  const out = workspaces.map(ws => {
    const grp = watchGroupId(ws.org);
    const keys = ws.keys.filter(key => !unread(key) || (owned.get(key) ?? []).includes(grp));
    paused += ws.keys.length - keys.length;
    return { ...ws, keys };
  });
  return { workspaces: out, paused };
}

/** The unread-records fill of a stream's byte cap that the bus-unread-near-cap alert fires at (crawler-bus-retention.yaml, 2b5d936b50). */
export const BUS_FILL_LIMIT = 0.8;

export type Source = "workspaces" | "grafana auth" | "prod gauges" | "prod config" | "convex keys" | "convex owners" | "prod rows" | "prod receipts" | "staging rows" | "prod streams" | "screen read" | "staging keys" | "group read" | "prod hold" | "staging hold" | "prod claims";
export const NEEDS: Readonly<Record<string, readonly Source[]>> = {
  owner_green_pct: ["workspaces", "convex keys", "convex owners", "prod rows", "prod hold"], staging_green_pct: ["staging rows", "staging hold"],
  prod_read_error_pct: ["prod receipts", "grafana auth", "prod gauges", "prod config", "prod claims"],
  watchlist_risks: ["workspaces", "convex keys", "convex owners", "prod rows", "grafana auth", "prod streams", "screen read", "group read"],
};

/** One watch_targets monitor row: platform, kind (posts, tagged, post, ads), lower-case target, its last run, and whether the crawler holds
 *  the Instagram account as private (instagram_accounts.is_private). */
export interface WatchRow {
  platform: string; kind: string; target: string; paused: boolean; lastOutcome: string; lastRunAt: number | null;
  lastStopReason: string; lastErrorCode: string; isPrivate: boolean;
  errStreak: number;
  /** next_due_at, epoch ms, as the crawler's summary shows it (read.py shown_due): null when the row never comes due again. */
  nextDueAt: number | null;
  /** A run holds the row (prev_due_at is set): the summary's `running`, its state `fetching`. */
  running: boolean;
  /** The row's walk is on its first pass (words.ts firstWalk: depth_days set, walk_done_at unset, walk_end not `since`), which the
   *  Watchlist draws Reading history, not checked. */
  firstWalk: boolean;
  /** The settle time of the row's newest run that ended ok, epoch ms, as read.py's last_ok_at; null when no ok run is in the 30 days of claims. */
  lastOkAt: number | null;
  /** created_at, epoch ms: when the row joined the monitor rows. */
  addedAt: number | null;
  /** The row's last run named the account's newer handle (crawl_batch_targets.retry_evidence renamed_to, as read.py's renamed_to). */
  renamed: boolean;
  /** walk_end: how the row's walk closed, where `private` or `hidden` reads the feed closed (words.ts closedFeed). */
  walkEnd?: string;
}
/** One prod Kafka stream fault watchlist_risks counts: a fill over BUS_FILL_LIMIT, a retention.bytes changed by hand, or missing byte gauges. */
export interface StreamFault { topic: string; why: string }
/** `monitorDueAge`: seconds the oldest unpaused monitor row a claim could take has been due (crawler_v3_watch_targets_oldest_overdue_age_seconds_by_tier
 *  tier monitor), which leaves out every row a supply hold or the crawl gate keeps unclaimed (fair.held_rows_sql), so claims_stopped reads it. */
export interface Gauges { rows: Record<string, number>; overdue: Record<string, number>; loopAge?: number; monitorDueAge?: number }
/** One live proxy supply hold of a tier's GET /ops/status supply_holds, `since` in epoch ms. */
export interface SupplyHold { code: string; provider: string; gateway: string; since: number }
/** What holds a tier's watch claims, as its Watchlist reads it: watch_paused_by of the summary answer, which the screen puts on every row
 *  (apps/search/src/lib/watchlist/crawl.svelte.ts), and the supply holds behind it. */
export interface HoldRead { pausedBy: string[]; holds: SupplyHold[] }
/** The newest prod watch claim in 24 h, epoch ms or null, and the unpaused monitor rows due now (CLAIMS_SQL). */
export interface ClaimsRead { lastClaimAt: number | null; dueNow: number }
export interface WatchData {
  now: number;
  workspaces?: Workspace[]; stagingWorkspaces?: Workspace[]; rows?: WatchRow[]; receipts?: Record<string, number>; receiptHours?: Record<number, Record<string, number>>; staging?: WatchRow[]; prod?: Gauges; pauseWatch?: string; streams?: StreamFault[];
  screen?: ScreenChunk[];
  /** The biggest workspace's group pages on prod, read in order twice: `first` is each page's first read of the run, `warm` the read right after. */
  group?: GroupReads;
  hold?: HoldRead; stagingHold?: HoldRead; claims?: ClaimsRead;
  /** Prod watches their own workspace paused (pausedWatches), left out of `workspaces`. */
  pausedWatches?: number;
  errors: { source: Source; message: string }[];
}

/** A Convex watch key `platform:kind:target` as the watch_targets row it pushes: Convex kind `account` is the `posts` row. */
export function rowKeyOf(key: string): { platform: string; kind: string; target: string } | null {
  const [platform, kind, ...rest] = key.split(":");
  if (!platform || !kind || !rest.length) return null;
  return { platform, kind: kind === "account" ? "posts" : kind, target: rest.join(":").toLowerCase() };
}
const id = (row: { platform: string; kind: string; target: string }): string => `${row.platform}:${row.kind}:${row.target}`;
/** The not-found codes words.ts reads as a removed account (NOT_FOUND_CODES). */
const NOT_FOUND_CODES = new Set(["profile_not_found", "post_not_found", "advertiser_not_found", "not_found"]);
/** A row whose last run found no account under the handle: words.ts gone(). */
const isGone = (row: WatchRow): boolean => row.lastOutcome === "gone" || (row.lastOutcome === "error" && NOT_FOUND_CODES.has(row.lastErrorCode));
/** A gone row no run ever read ok, with no newer handle: words.ts handleNotFound(), a Stopped chip with Fix handle, never "Removed on". */
const handleNotFound = (row: WatchRow): boolean => isGone(row) && !row.renamed && row.lastOkAt === null;
/** A row whose account the platform removed after a read, or holds private: words.ts gone() and closedFeed(), which read it closed. */
export const isClosed = (row: WatchRow): boolean =>
  (isGone(row) && !handleNotFound(row)) || row.isPrivate || (row.lastOutcome === "ok" && row.lastStopReason === "private") || renamedHidden(row);
/** A row whose last run found the account hidden from every reader we have: words.ts hidden(), a Stopped chip. */
const isHidden = (row: WatchRow): boolean =>
  (row.lastOutcome === "ok" && row.lastStopReason === "hidden") || (row.lastOutcome === "error" && HIDDEN_CODES.has(row.lastErrorCode));
/** A hidden row whose last run named the account's newer handle: words.ts hidden() reads it as gone, "Removed on Instagram" with a use-handle action. */
const renamedHidden = (row: WatchRow): boolean => row.renamed && isHidden(row);
/**
 * A hidden row that keeps its Stopped chip is an accepted state, not a miss: the owner's t31 answer of 2026-10-21, "Keep them Stopped as they
 * are now". It counts green and is not a watchlist risk, and the report shows the count on its own line (owner_hidden_watches), so a wave
 * of them (a dead doc_id, F16) stays visible. A rule about the row's state, never a list of handles.
 */
export const isAcceptedHidden = (row: WatchRow): boolean => !row.paused && !renamedHidden(row) && isHidden(row);
/** The owner's t31 answer covers a handle no read ever found too: it reads Stopped on the screen and counts green, with no risk. */
const isAccepted = (row: WatchRow): boolean => isAcceptedHidden(row) || (!row.paused && handleNotFound(row));
/**
 * More accepted-hidden owner watches than this is one Watchlist risk: a wave of public accounts read hidden, never the owner's t31 set.
 * measured: d2 read 29 to 46 hidden from 10-22 to 11-14, then 130 on 11-15 and 676 on 11-16, public accounts such as chuu_official (401k followers).
 */
const HIDDEN_WAVE_LINE = 100;
/** The codes and limits of words.ts that decide a Stopped chip. */
const HIDDEN_CODES = new Set(["timeline_hidden"]);
const TRANSIENT_CODES = new Set(["scrape_blocked", "login_wall", "rate_limited", "challenge", "blocked", "asset_error", "transport", "timeout", "unreachable", "upstream_unavailable", "geo_target_unavailable"]);
const NO_ACCOUNT_CODES = new Set(["fleet_exhausted", "no_serveable_persona", "leased_persona_unavailable", "fleet_starved"]);
const NO_ACCOUNT_STOP_MS = 2 * DAY;
const STOP_AFTER_FAILURES = 3;
/**
 * Why an unpaused row's Watchlist chip reads Stopped, or null, by watchWords in apps/search/src/lib/watchlist/words.ts: Instagram hides the
 * account from logged-out readers, no account for 2 days, or a failed check the crawler no longer retries. A removed or private account reads
 * checked there, never Stopped. Holds (heldBy) read Waiting and are not modelled; pause.watch has its own flag.
 */
export function stopReason(row: WatchRow, now: number): string | null {
  if (!row.paused && handleNotFound(row)) return "handle not found";
  if (row.paused || isClosed(row)) return null;
  const code = row.lastErrorCode;
  if ((row.lastOutcome === "ok" && row.lastStopReason === "hidden") || (row.lastOutcome === "error" && HIDDEN_CODES.has(code))) return "Instagram hides this account";
  if (row.lastOutcome === "starved" || (row.lastOutcome === "error" && NO_ACCOUNT_CODES.has(code))) {
    const since = row.lastOkAt ?? row.addedAt;
    return since !== null && now - since >= NO_ACCOUNT_STOP_MS ? "no account for 2 days" : null;
  }
  if (row.lastOutcome !== "error") return null;
  const forGood = row.errStreak >= STOP_AFTER_FAILURES && !TRANSIENT_CODES.has(code);
  return row.nextDueAt !== null && !forGood ? null : `failed ${code || "error"}`;
}
/** How long an idle ok collab row may sit past its due time before the Watchlist reads it Waiting: words.ts CLAIM_TICK_MS. */
const CLAIM_TICK_MS = 60_000;
/**
 * A collab row the Watchlist reads Waiting (words.ts collabLaneWaits): an idle ok row past its own next_due_at by a claim tick, or a row whose
 * last run starved. The due time comes from the row's cadence, so a collab row read 30 h ago at cadence_days 2 stays checked until it falls due.
 */
const collabWaits = (row: WatchRow, now: number): boolean => row.kind === "tagged" && (row.lastOutcome === "starved" ||
  (row.lastOutcome === "ok" && !row.running && row.nextDueAt !== null && now - row.nextDueAt > CLAIM_TICK_MS));
/** An idle row whose next read waits for a logged-in account (words.ts waitsForAccount on the crawler's state). */
const waitsForAccount = (row: WatchRow): boolean =>
  !row.running && (row.lastOutcome === "starved" || (row.lastOutcome === "error" && NO_ACCOUNT_CODES.has(row.lastErrorCode)));
/**
 * A row the Watchlist draws checked (words.ts watchWordsOf, state `checked`) that is not hidden or Stopped: a last run that settled ok, at any
 * age, unless the collab lane makes it wait; after a starved or no-account run, a last ok read inside 24 h; after a failed run it retries, or
 * while a run is open, any last ok read. A row on its first walk reads Reading history instead.
 */
const readOk = (row: WatchRow, now: number): boolean => {
  if (isHidden(row) || stopReason(row, now) !== null || collabWaits(row, now) || row.firstWalk) return false;
  if (row.lastOutcome === "ok") return row.lastRunAt !== null;
  if (waitsForAccount(row)) return row.lastOkAt !== null && now - row.lastOkAt <= DAY;
  return row.lastOkAt !== null;
};
/** A row added under 24 h ago that does not read Stopped: its first read is not late yet (crawler health.py _NO_GOOD_READ). */
export const isYoung = (row: WatchRow, now: number): boolean => row.addedAt !== null && now - row.addedAt < DAY && stopReason(row, now) === null;
/**
 * A row the Watchlist paints closed while a hold pauses watching. words.ts watchWords reads a gone run, a private account and an ok run that
 * stopped private or hidden before the hold, and paints every other row Waiting ("Watching is paused: ..."). On 2026-11-09 at 10:14Z d2 read
 * owner_green_pct 98.4% while the prod Watchlist showed no green chip under a proxy_unreachable hold since 08:44:58Z (d2 shot 10:29:40Z).
 */
export const closedThroughHold = (row: WatchRow): boolean =>
  row.lastOutcome === "gone" || row.isPrivate || (row.lastOutcome === "ok" && (row.lastStopReason === "private" || row.lastStopReason === "hidden"));
/**
 * Whether the Watchlist foot counts the row's account as one that needs a look: words.ts readFails, a Stopped or closed chip, as
 * apps/search/src/lib/server/monitoring/watch-state.ts tallyWatchState counts it (rw81 put private and hidden accounts there). A hold paints
 * an open row Waiting, but a closed feed and a handle no read found keep their chip under it. On prod at 06:4xZ on 11-20 the screen said 775
 * need a look while d2 read 398 not green: 511 accounts no read ever found and 144 private ones that d2 read green.
 */
export const needsLook = (row: WatchRow, now: number, held = false): boolean =>
  !row.paused && (closedOnScreen(row) || handleNotFound(row) || (!held && stopReason(row, now) !== null));
const closedOnScreen = (row: WatchRow): boolean =>
  row.isPrivate || isHidden(row) || (row.lastOutcome === "ok" && row.lastStopReason === "private") || (row.renamed && (isGone(row) || isHidden(row)))
  || (row.lastOutcome !== "gone" && (row.walkEnd === "private" || row.walkEnd === "hidden"));
/** Green as the Watchlist paints the row; `held` is a tier whose watch_paused_by is not empty, which paints every open row Waiting. */
export const isGreen = (row: WatchRow | undefined, now: number, held = false): boolean =>
  !!row && !row.paused && (held ? closedThroughHold(row) : isClosed(row) || isAccepted(row) || readOk(row, now) || isYoung(row, now));
/** Why a watch is not green, as a flag phrase. */
function notGreen(kind: string, row: WatchRow | undefined, now: number, held = false): string {
  if (!row) return `${kind} no unpaused monitor row`;
  if (row.paused) return `${kind} paused`;
  if (held) return `${kind} Waiting, watching is paused`;
  if (!row.lastOutcome) return `${kind} never ran`;
  if (isHidden(row)) return `${kind} Stopped, hidden`;
  const stop = stopReason(row, now);
  if (stop) return `${kind} Stopped, ${stop}`;
  if (collabWaits(row, now)) return row.lastOutcome === "ok" ? `${kind} Waiting, past its due time` : `${kind} Waiting, last starved`;
  if (row.firstWalk) return `${kind} Reading history, first walk`;
  return `${kind} last ${row.lastOutcome}, no ok read${waitsForAccount(row) ? " in 24 h" : ""}`;
}
const tally = (why: Map<string, number>): [string, number][] => [...why.entries()].sort((a, b) => b[1] - a[1]);
const listWhy = (why: readonly [string, number][]): string => why.map(([reason, count]) => `${count} ${reason}`).join(", ");

/** The monitor rows by `platform:kind:target`, built once and read for every workspace. */
export const rowIndex = (rows: readonly WatchRow[]): Map<string, WatchRow> => new Map(rows.map(row => [id(row), row]));
/** The workspaces' accounts and their green share, summed, and the collab watches with an unpaused monitor row. */
export function watchGreen(workspaces: readonly Workspace[], byId: ReadonlyMap<string, WatchRow>, now: number, held = false) {
  const accounts = new Map<string, boolean>();
  const why = new Map<string, number>();
  let collabs = 0;
  let pushed = 0;
  let unread = 0;
  const stops = new Map<string, number>();
  const look = new Set<string>();
  let hidden = 0;
  for (const { org, keys } of workspaces) for (const key of keys) {
    const want = rowKeyOf(key);
    if (!want) { unread++; continue; }
    const row = byId.get(id(want));
    const green = isGreen(row, now, held);
    const account = `${org} ${want.platform}:${want.target}`;
    accounts.set(account, (accounts.get(account) ?? true) && green);
    if (row && needsLook(row, now, held)) look.add(account);
    if (want.kind === "tagged") { collabs++; if (row && !row.paused) pushed++; }
    if (!green) { const reason = notGreen(want.kind, row, now, held); why.set(reason, (why.get(reason) ?? 0) + 1); }
    if (row && isAcceptedHidden(row)) { hidden++; continue; }
    if (row && isAccepted(row)) continue;
    // Under a hold words.ts reads the hold before a no-account or failed stop, so the chip is Waiting, never Stopped.
    const stop = !held && row && stopReason(row, now);
    if (stop) { const reason = `${want.kind} ${stop}`; stops.set(reason, (stops.get(reason) ?? 0) + 1); }
  }
  const green = [...accounts.values()].filter(Boolean).length;
  const stopped = [...stops.values()].reduce((sum, count) => sum + count, 0);
  return { accounts: accounts.size, green, collabs, pushed, unread, why: tally(why), stopped, stops: tally(stops), hidden, needLook: look.size };
}

/** The unpaused monitor rows of the given kinds (posts and tagged: the Watchlist's posts and collabs), how many are green, and why the rest are not. */
export function rowsGreen(rows: readonly WatchRow[], now: number, kinds: readonly string[] = ["posts", "tagged"], held = false) {
  const live = rows.filter(row => !row.paused && kinds.includes(row.kind));
  const why = new Map<string, number>();
  const byKind: Record<string, { rows: number; green: number }> = Object.fromEntries(kinds.map(kind => [kind, { rows: 0, green: 0 }]));
  let young = 0;
  for (const row of live) {
    const green = isGreen(row, now, held);
    byKind[row.kind]!.rows++;
    if (green) byKind[row.kind]!.green++;
    else { const reason = notGreen(row.kind, row, now, held); why.set(reason, (why.get(reason) ?? 0) + 1); }
    if (green && !held && !isClosed(row) && !isAccepted(row) && !readOk(row, now)) young++;
  }
  return { rows: live.length, green: Object.values(byKind).reduce((sum, kind) => sum + kind.green, 0), byKind, why: tally(why), young };
}

/** The staging rows of each workspace's unpaused watches, and the rows of none. With no workspace read (the group read failed), every row
 *  is scored as one part, as before 2026-10-20, so a failed key read never empties staging_green_pct. */
export function splitByWorkspaces(rows: readonly WatchRow[], workspaces: readonly Workspace[] | undefined): { parts: { org: string; rows: WatchRow[] }[]; others: WatchRow[] } {
  if (!workspaces?.length) return { parts: [{ org: "", rows: [...rows] }], others: [] };
  const byId = rowIndex(rows);
  const claimed = new Set<string>();
  const parts = workspaces.map(({ org, keys }) => {
    const wanted = [...new Set(keys.map(rowKeyOf).filter(key => key !== null).map(key => id(key!)))];
    wanted.forEach(key => claimed.add(key));
    return { org, rows: wanted.map(key => byId.get(key)).filter((row): row is WatchRow => !!row) };
  });
  return { parts, others: rows.filter(row => !claimed.has(id(row))) };
}

/** Rows read ok in 24 h, in percent, from the monitor-tier rows and overdue_24h gauges of one kind; 0 rows reads 0. */
export function freshPct(gauges: Gauges, kind: string): number {
  const rows = gauges.rows[`${kind}/monitor`] ?? 0;
  return rows ? round1(100 * (1 - (gauges.overdue[`${kind}/monitor`] ?? 0) / rows)) : 0;
}

/** The outcomes of a run that asked Instagram and got an answer: the finished reads prod_read_error_pct divides by. */
export const FINISHED = ["ok", "error", "gone"] as const;

export function report(data: WatchData, dutyMetrics: readonly DutyMetric[]): PrecheckOutput {
  const { now } = data;
  const at = now;
  const metrics: Record<string, number> = {};
  const detail: Record<string, number> = { source_errors: data.errors.length };
  const flagged: FlaggedSlice[] = data.errors.map(error => ({ at, kind: "source_error", excerpt: `${error.source}: ${error.message}`.slice(0, 400) }));
  const lastEventAt: Record<string, number> = {};
  const failed = new Set(data.errors.map(error => error.source));
  const unmeasured = new Set(Object.keys(NEEDS).filter(key => NEEDS[key]!.some(source => failed.has(source))));
  const screen = data.screen ?? [];
  const late = screenFailed(screen);
  if (data.screen) {
    const asked = screen.reduce((sum, chunk) => sum + chunk.keys, 0);
    detail.screen_read_ok_pct = asked ? round1(100 * (asked - late.reduce((sum, chunk) => sum + chunk.keys, 0)) / asked) : 0;
    detail.screen_read_max_s = round1(Math.max(0, ...screen.map(chunk => chunk.ms)) / 1000);
    flagged.push({ at, kind: "screen_read", excerpt: `the Watchlist status read of ${asked} owner keys in ${screen.length} chunks of ${SCREEN.chunkKeys}: ${late.length} would read Status unavailable (not 200 or past ${SCREEN.budgetMs / 1000} s); times ${screen.map(chunk => round1(chunk.ms / 1000)).join(", ")} s` });
  }
  const group = data.group ?? { first: [], warm: [] };
  const groupSlow = groupFailed(group).length > 0;
  const groupTimes = `first ${pageTimes(group.first)}; warm ${pageTimes(group.warm)}`;
  if (data.group) {
    detail.group_first_read_max_s = maxS(group.first);
    detail.group_warm_read_max_s = maxS(group.warm);
    flagged.push({ at, kind: "group_read", excerpt: `the biggest workspace's (${group.org ?? "unnamed"}) Watchlist group read on prod, ${group.first.length} pages of up to ${GROUP_PAGE_ROWS} rows, read twice in order: ${groupTimes}; a first read past ${GROUP_FIRST_READ_LIMIT_S} s (p314), a warm read past ${GROUP_WARM_READ_LIMIT_S} s (p302) or a page not a 200 is one Watchlist risk` });
  }
  const prodHeld = !!data.hold?.pausedBy.length;
  const stagingHeld = !!data.stagingHold?.pausedBy.length;
  if (data.hold) flagged.push(...holdFlags("prod", data.hold, at));
  if (data.stagingHold) flagged.push(...holdFlags("staging", data.stagingHold, at));
  if (data.claims) {
    const age = data.claims.lastClaimAt === null ? null : now - data.claims.lastClaimAt;
    // A due row only a hold or the crawl gate keeps is no stall: on prod from 11-20 to 11-27, 364 rows of three unpaid groups stayed due (p398).
    const claimable = data.prod?.monitorDueAge === undefined || data.prod.monitorDueAge > LOOP_STALL_S;
    if (data.claims.dueNow > 0 && claimable && (age === null || age > LOOP_STALL_S * 1000)) {
      unmeasured.add("prod_read_error_pct");
      flagged.push({ at, kind: "claims_stopped", excerpt: `prod claimed no watch target ${data.claims.lastClaimAt === null ? "in 24 h" : `since ${utc(data.claims.lastClaimAt)}`} while ${data.claims.dueNow} unpaused monitor rows are due, past the ${LOOP_STALL_S} s loop alert line, so prod_read_error_pct misses${prodHeld ? "" : "; no hold names a cause"}` });
    }
  }
  if (data.workspaces && data.rows) {
    const byId = rowIndex(data.rows);
    const owner = watchGreen(data.workspaces, byId, now, prodHeld);
    const each = data.workspaces.map(ws => ({ org: ws.org, ...watchGreen([ws], byId, now, prodHeld) }));
    metrics.owner_green_pct = owner.accounts ? round1(100 * owner.green / owner.accounts) : 0;
    detail.collab_pushed_pct = owner.collabs ? round1(100 * owner.pushed / owner.collabs) : 100;
    detail.owner_stopped_watches = owner.stopped;
    detail.owner_hidden_watches = owner.hidden;
    detail.owner_need_look = owner.needLook;
    if (data.pausedWatches !== undefined) detail.owner_paused_watches = data.pausedWatches;
    detail.workspaces_scored = each.length;
    detail.workspaces_all_green = each.filter(ws => ws.accounts && ws.green === ws.accounts).length;
    flagged.push({ at, kind: "owner_hidden", excerpt: `${owner.hidden} hidden by Instagram: watches that read Stopped because Instagram hides the account, kept Stopped by the owner's t31 answer and counted green; a wave of them can mean a dead doc_id, F16` });
    if (data.streams) {
      const hiddenWave = owner.hidden > HIDDEN_WAVE_LINE ? 1 : 0;
      metrics.watchlist_risks = owner.stopped + hiddenWave + data.streams.length + (owner.collabs - owner.pushed) + (late.length || !screen.length ? 1 : 0) + (groupSlow ? 1 : 0);
      flagged.push({ at, kind: "watchlist_risks", excerpt: (`${metrics.watchlist_risks} Watchlist risks firing: ${owner.stopped} watches read Stopped`
        + (owner.stops.length ? ` (${listWhy(owner.stops)})` : "")
        + `; ${hiddenWave} hidden wave (${owner.hidden} watches read hidden, line ${HIDDEN_WAVE_LINE})`
        + `; ${data.streams.length} prod Kafka stream faults${data.streams.length ? ` (${data.streams.map(fault => `${fault.topic}: ${fault.why}`).join("; ")})` : ""}`
        + `; ${owner.collabs - owner.pushed} collab watches prod does not read`
        + `; ${late.length || !screen.length ? 1 : 0} Watchlist status read failing (${late.length} of ${screen.length} chunks would read Status unavailable)`
        + `; ${groupSlow ? 1 : 0} biggest workspace group read slow or failing (${groupTimes})). Risk page: wiki apps/crawler-v3/engage-reads-and-watchlist-risks.`).slice(0, 1200) });
    }
    flagged.push({ at, kind: "owner_watchlist", excerpt: `${owner.green} of ${owner.accounts} accounts green on prod, summed over the ${each.length} workspaces the crawl gate admits with live watches (${detail.workspaces_all_green} all green); ${owner.needLook} need a look as the Watchlist foot counts them (a Stopped, private or hidden watch); ${owner.pushed} of ${owner.collabs} collab watches have an unpaused prod tagged monitor row` +
      (owner.why.length ? `; watches not green: ${listWhy(owner.why)}` : "") + (owner.unread ? `; ${owner.unread} keys not in platform:kind:target form` : "") +
      (data.pausedWatches ? `; ${data.pausedWatches} watches their workspace paused read Off on the Watchlist and are not scored` : "") });
    for (const ws of each) {
      if (!ws.accounts) { flagged.push({ at, kind: "no_keys", excerpt: `Convex pageKeys returned no watch key for ${ws.org}, whose watch group wants crawler targets` }); continue; }
      if (ws.green < ws.accounts) flagged.push({ at, kind: "workspace_watchlist", excerpt: `${ws.org}: ${ws.green} of ${ws.accounts} accounts green on prod; ${ws.needLook} need a look; ${ws.pushed} of ${ws.collabs} collab watches have an unpaused prod tagged monitor row; watches not green: ${listWhy(ws.why)}`.slice(0, 1200) });
    }
    if (!each.length) flagged.push({ at, kind: "no_keys", excerpt: "the crawl gate admits no prod workspace whose watch group wants crawler targets" });
  }
  if (data.staging) {
    const { parts, others } = splitByWorkspaces(data.staging, data.stagingWorkspaces);
    const owned = parts.flatMap(part => part.rows);
    const staging = rowsGreen(owned, now, undefined, stagingHeld);
    metrics.staging_green_pct = staging.rows ? round1(100 * staging.green / staging.rows) : 0;
    const posts = staging.byKind.posts!;
    const tagged = staging.byKind.tagged!;
    detail.staging_posts_green_pct = posts.rows ? round1(100 * posts.green / posts.rows) : 0;
    detail.staging_tagged_not_green = tagged.rows - tagged.green;
    const named = parts.filter(part => part.org);
    const perWorkspace = named.map(part => { const ws = rowsGreen(part.rows, now, undefined, stagingHeld); return `${part.org} ${ws.green} of ${ws.rows}`; });
    flagged.push({ at, kind: "staging_monitor_rows", excerpt: `${staging.green} of ${staging.rows} unpaused staging monitor rows green on the Watchlist: posts ${posts.green} of ${posts.rows}, collabs ${tagged.green} of ${tagged.rows}` +
      (named.length ? `, summed over the ${named.length} staging workspaces the crawl gate admits with live watches (${perWorkspace.join(", ")})` : "") +
      (staging.why.length ? `; not green: ${listWhy(staging.why)}` : "") + (staging.young ? `; ${staging.young} added under 24 h ago and not read ok yet` : "") + `; ${owned.length - staging.rows} rows of other kinds are left out, and paused rows are not read (t17: "only like 10 accounts" in staging)` });
    const leaking = rowsGreen(others, now);
    detail.staging_other_org_unpaused = leaking.rows;
    if (leaking.rows) flagged.push({ at, kind: "staging_other_orgs", excerpt: `${leaking.rows} unpaused staging monitor rows (posts ${leaking.byKind.posts!.rows}, collabs ${leaking.byKind.tagged!.rows}) belong to no unpaused watch of a staging workspace the crawl gate admits; they are not scored in staging_green_pct, and a test org left after its check shows here` });
    if (!staging.rows) flagged.push({ at, kind: "no_staging_rows", excerpt: "staging watch_targets has no unpaused posts or tagged monitor row of a scored workspace, so the staging Watchlist is empty" });
  }
  if (data.receipts) {
    const finished = FINISHED.reduce((sum, outcome) => sum + (data.receipts![outcome] ?? 0), 0);
    const outcomes = Object.entries(data.receipts).sort((a, b) => b[1] - a[1]).map(([outcome, value]) => `${value} ${outcome}`).join(", ") || "none";
    if (finished) metrics.prod_read_error_pct = round1(100 * (data.receipts.error ?? 0) / finished);
    else { unmeasured.add("prod_read_error_pct"); flagged.push({ at, kind: "no_reads", excerpt: `no prod watch run settled ok, error or gone in the last 24 h (runs: ${outcomes})` }); }
    const over = data.receiptHours ? readErrorLastEventAt(data.receiptHours, now) : undefined;
    if (over !== undefined) lastEventAt.prod_read_error_pct = over;
    const lag = over === undefined ? "" : `; the newest hour over ${READ_ERROR_TARGET_PCT}% ended ${utc(over)} and leaves the 24 h window at ${utc(over + READ_WINDOW_MS)}`;
    flagged.push({ at, kind: "prod_reads", excerpt: `prod watch runs settled in 24 h: ${outcomes}; ${finished} finished reads (ok, error, gone), target error share at most ${READ_ERROR_TARGET_PCT}%${lag}` });
  }
  if (data.prod) {
    detail.prod_posts_fresh_pct = freshPct(data.prod, "posts");
    const loop = data.prod.loopAge;
    if (loop === undefined || !Number.isFinite(loop)) {
      unmeasured.add("prod_read_error_pct");
      flagged.push({ at, kind: "loop", excerpt: "prod crawler_v3_watch_targets_loop_age_seconds is NaN or missing: the watch scheduler never ticked since the API started, so prod_read_error_pct misses" });
    } else {
      detail.prod_loop_age_s = Math.round(loop);
      if (loop > LOOP_STALL_S) { unmeasured.add("prod_read_error_pct"); flagged.push({ at, kind: "loop", excerpt: `the prod watch scheduler last ticked ${Math.round(loop)} s ago, past the ${LOOP_STALL_S} s alert line, so prod_read_error_pct misses` }); }
    }
    flagged.push({ at, kind: "prod_monitor_rows", excerpt: `prod monitor rows: posts ${data.prod.rows["posts/monitor"] ?? 0} (${data.prod.overdue["posts/monitor"] ?? 0} overdue past 24 h), tagged ${data.prod.rows["tagged/monitor"] ?? 0} (${data.prod.overdue["tagged/monitor"] ?? 0} overdue)` });
  }
  if (data.pauseWatch === "true") flagged.push({ at, kind: "pause", excerpt: "prod pause.watch is true, so the watch scheduler claims nothing" });
  const replaced = settle(dutyMetrics, metrics, unmeasured);
  if (replaced.length) flagged.push(unmeasuredFlag(replaced, at));
  return { metrics: { ...metrics, ...detail }, flagged,
    ...Object.keys(lastEventAt).length ? { lastEventAt, windowMs: { prod_read_error_pct: READ_WINDOW_MS } } : {} };
}

/** The flag of a tier whose watching is held: what holds it, each supply hold's code, gateway and start, and how its Watchlist paints. */
function holdFlags(tier: string, hold: HoldRead, at: number): FlaggedSlice[] {
  if (!hold.pausedBy.length) return [];
  const holds = hold.holds.map(supply => `${supply.code} on ${supply.provider} ${supply.gateway} since ${utc(supply.since)}`).join("; ");
  return [{ at, kind: "watch_held", excerpt: `${tier} watching is paused by ${hold.pausedBy.join(", ")}${holds ? ` (${holds})` : ""}: the Watchlist paints every open row Waiting, so the ${tier} green share counts only rows a gone, private or hidden read closed` }];
}

/** The tab-separated monitor rows psql prints (rowLines for Grafana's): platform, kind, target, paused (t or f), last_outcome, last_run_at epoch ms or empty,
 *  last_stop_reason, last_error_code, the account's is_private (t or f), err_streak, next_due_at epoch ms or empty, the last ok run's time, created_at,
 *  running (t or f), first_walk (t or f), walk_end and renamed (t or f). */
export function parseRows(text: string): WatchRow[] {
  const rows: WatchRow[] = [];
  for (const line of text.split("\n")) {
    const cells = line.split("\t");
    if (cells.length !== ROW_COLUMNS.length) continue;
    const [platform, kind, target, paused, lastOutcome, lastRunAt, lastStopReason, lastErrorCode, isPrivate, errStreak, nextDueAt, lastOkAt, addedAt, running, firstWalk, walkEnd, renamed] = cells as
      [string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string];
    rows.push({ platform, kind, target, paused: paused === "t", lastOutcome, lastRunAt: lastRunAt ? Number(lastRunAt) : null,
      lastStopReason, lastErrorCode, isPrivate: isPrivate === "t", errStreak: Number(errStreak) || 0, nextDueAt: nextDueAt ? Number(nextDueAt) : null,
      lastOkAt: lastOkAt ? Number(lastOkAt) : null, addedAt: addedAt ? Number(addedAt) : null, running: running === "t", firstWalk: firstWalk === "t", walkEnd,
      renamed: renamed === "t" });
  }
  return rows;
}

/** The `receipt<TAB>outcome<TAB>runs<TAB>hour` lines of the prod receipts read (RECEIPTS_SQL): watch runs settled in the last 24 h, per outcome,
 *  and per outcome in each UTC hour by the hour's start in epoch ms (`hours`). */
export function parseReceipts(text: string): { receipts: Record<string, number>; hours: Record<number, Record<string, number>> } {
  const receipts: Record<string, number> = {};
  const hours: Record<number, Record<string, number>> = {};
  for (const line of text.split("\n")) {
    const cells = line.split("\t");
    if (cells.length < 3 || cells[0] !== "receipt") continue;
    const [outcome, runs] = [cells[1]!, Number(cells[2])];
    receipts[outcome] = (receipts[outcome] ?? 0) + runs;
    if (cells[3]) (hours[Number(cells[3])] ??= {})[outcome] = runs;
  }
  return { receipts, hours };
}

/**
 * prod_read_error_pct's newest event: the end of the newest UTC hour whose finished reads erred more than READ_ERROR_TARGET_PCT, capped at `now`,
 * or undefined when no hour did. The share is over READ_WINDOW_MS, so it stays at or under the target once that hour has left the window.
 */
export function readErrorLastEventAt(hours: Record<number, Record<string, number>>, now: number): number | undefined {
  let newest: number | undefined;
  for (const [hour, outcomes] of Object.entries(hours)) {
    const finished = FINISHED.reduce((sum, outcome) => sum + (outcomes[outcome] ?? 0), 0);
    if (finished && 100 * (outcomes.error ?? 0) / finished > READ_ERROR_TARGET_PCT) newest = Math.max(newest ?? 0, Math.min(Number(hour) + HOUR, now));
  }
  return newest;
}

const receiptFields = (parsed: ReturnType<typeof parseReceipts>): Pick<WatchData, "receipts" | "receiptHours"> =>
  ({ receipts: parsed.receipts, receiptHours: parsed.hours });

/** One gauge read as `kind/tier` -> value. */
export const byKindTier = (series: { labels: Record<string, string>; value: number }[]): Record<string, number> =>
  Object.fromEntries(series.map(item => [`${item.labels.kind ?? "?"}/${item.labels.tier ?? "?"}`, item.value]));

async function gauges(query: DsQuery): Promise<Gauges> {
  const uid = PROM.prod;
  const [rows, overdue, loop, due] = await Promise.all([
    promInstant(query, uid, `max by (kind, tier)(crawler_v3_watch_targets_rows{world="prod"})`),
    promInstant(query, uid, `max by (kind, tier)(crawler_v3_watch_targets_overdue_24h_by_tier{world="prod"})`),
    promInstant(query, uid, `max(crawler_v3_watch_targets_loop_age_seconds{world="prod"})`),
    promInstant(query, uid, `max(crawler_v3_watch_targets_oldest_overdue_age_seconds_by_tier{world="prod",tier="monitor"})`),
  ]);
  if (!rows.length || !overdue.length) throw new Error("no crawler_v3_watch_targets_rows or overdue_24h_by_tier series for world prod");
  return { rows: byKindTier(rows), overdue: byKindTier(overdue), ...(loop[0] ? { loopAge: loop[0].value } : {}), ...(due[0] ? { monitorDueAge: due[0].value } : {}) };
}

/**
 * The prod Kafka stream faults: each topic whose unread records fill over BUS_FILL_LIMIT of its byte cap, each topic whose broker
 * retention.bytes differs from the registry's, and one fault while the byte gauges are missing, by the two prod rules of
 * apps/infra/metal/config/obs/grafana/alerting/crawler-bus-retention.yaml.
 */
export async function streamFaults(query: DsQuery): Promise<StreamFault[]> {
  const uid = PROM.prod;
  const [fill, caps, records] = await Promise.all([
    promInstant(query, uid, 'max by (topic, group) (crawler_v3_bus_group_lag_records{world="prod"}) / on(topic) group_left() max by (topic) (crawler_v3_bus_topic_retained_records{world="prod"} > 0) * on(topic) group_left() max by (topic) (crawler_v3_bus_topic_fullest_partition_bytes{world="prod"}) / on(topic) group_left() max by (topic) (crawler_v3_bus_topic_retention_bytes{world="prod",source="broker"})'),
    promInstant(query, uid, 'max by (topic, source) (crawler_v3_bus_topic_retention_bytes{world="prod"})'),
    promInstant(query, uid, 'max by (topic, group) (crawler_v3_bus_group_lag_records{world="prod"}) / on(topic) group_left() max by (topic) (crawler_v3_bus_topic_retained_records{world="prod"} > 0)'),
  ]);
  if (!caps.length) {
    const top = records.sort((a, b) => b.value - a.value)[0];
    return [{ topic: "all", why: `crawler_v3_bus_topic_retention_bytes is missing on prod, so neither size alert can fire${top ? ` (fullest unread share of retained records: ${top.labels.topic} ${round1(100 * top.value)}%)` : ""}` }];
  }
  const faults: StreamFault[] = [];
  const over = new Map<string, number>();
  for (const series of fill) if (series.value > BUS_FILL_LIMIT) over.set(series.labels.topic ?? "?", Math.max(over.get(series.labels.topic ?? "?") ?? 0, series.value));
  for (const [topic, value] of over) faults.push({ topic, why: `unread records fill ${round1(100 * value)}% of its byte cap` });
  const byTopic = new Map<string, Record<string, number>>();
  for (const series of caps) byTopic.set(series.labels.topic ?? "?", { ...byTopic.get(series.labels.topic ?? "?"), [series.labels.source ?? "?"]: series.value });
  for (const [topic, cap] of byTopic) if (cap.broker !== undefined && cap.registry !== undefined && cap.broker !== cap.registry)
    faults.push({ topic, why: `broker retention.bytes ${cap.broker} differs from the registry's ${cap.registry}, a change by hand` });
  return faults;
}

/**
 * Where convexKeys keeps each org's last key walk with the stamp it read before the walk, shared by every checkout on the host. The duty
 * server and jobs that run this precheck by hand walked the owner org about 65 times a day per env on 10-19 to 10-21, 19,710 rows on prod and
 * about 23,900 on staging a walk, 1.49 GB and 2.16 GB of Convex DB I/O in 3 days (otel_logs, search/watchTargets:pageKeys), while the
 * org's keys had not changed for 9 days.
 */
export const KEYS_CACHE_DIR = join(homedir(), ".cache", "watchlist-green");

/**
 * Every distinct watch key of one org on a Convex backend, read as admin (convex-admin.ts convexBackend). It reads the org's watch-key stamp
 * first (search/watchTargets:watchKeysStamp, 3 documents), and when the stamp equals the one KEYS_CACHE_DIR holds for the org, the keys there
 * are the answer and nothing is walked. A deployment without the stamp query walks every time and keeps nothing.
 * Before a deployment has answered a stamp, which leaves a file in KEYS_CACHE_DIR, it reads the deployment's function list
 * (_system/cli/modules:apiSpec, the list `convex run` reads, about 0.6 MB and 0.2 s on staging) and asks for the stamp only when the list has
 * it. A stamp call to a deployment without the query is a refused call that pages ops through search-convex-call-refused, which happened at
 * 2026-10-22 16:47:45Z on prod, because sieun-pi 414dba9c went live before auto-sns-agent a6786dc14 reached prod Convex. The apiSpec read
 * logs no function_execution row.
 */
export async function convexKeys(fetcher: typeof fetch, backend: ConvexBackend, signal: AbortSignal,
  orgId: string, cacheDir: string = KEYS_CACHE_DIR): Promise<string[]> {
  const query = adminQuery(backend, fetcher, signal);
  const file = join(cacheDir, `${backend.instance}-${orgId}.json`);
  const kept = await readFile(file, "utf8").then(text => JSON.parse(text) as { stamp?: unknown; keys?: unknown }).catch(() => null);
  const served = kept !== null || await query<{ identifier: string }[]>("_system/cli/modules:apiSpec", {})
    .then(spec => spec.some(fn => fn.identifier === "search/watchTargets.js:watchKeysStamp"), () => false);
  const stamp = served ? await query<string>("search/watchTargets:watchKeysStamp", { orgId }).catch(() => null) : null;
  if (stamp !== null && kept?.stamp === stamp && Array.isArray(kept.keys)) return kept.keys as string[];
  const keys = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const page: { keys: string[]; continueCursor: string; isDone: boolean } = await query<{ keys: string[]; continueCursor: string; isDone: boolean }>("search/watchTargets:pageKeys", { orgId, cursor });
    page.keys.forEach(key => keys.add(key));
    if (page.isDone) break;
    cursor = page.continueCursor;
  }
  if (stamp !== null) {
    await mkdir(cacheDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ stamp, keys: [...keys] }));
    await rename(tmp, file);
  }
  return [...keys];
}

/*
 * The screen read: the Watchlist chips come from POST /api/monitoring/watch-targets, which sends the keys on screen to the crawler's
 * POST https://crawler.virev.ai/api/watch-targets/summary. On 10-19 every 200-key read took 5.1 to 11.1 s against the route's 4 s budget, so
 * every prod chip read "Status unavailable" while owner_green_pct read 91.8%. The probe sends SCREEN_SAMPLE keys, spread over every scored
 * workspace's keys, to the same API in the screen's chunks and budget, through crawler.virev.ai with the search app's prod key, the path the search server
 * takes (owner rule c146, 2026-10-19, took it off root ssh into virev-prod-crawler-api).
 * A chunk past the budget or not answering 200 is a chunk of chips that reads Status unavailable, and counts once in watchlist_risks.
 */
/** apps/search/src/lib/watchlist/crawl.svelte.ts READ_CHUNK_KEYS and READS_IN_FLIGHT, and SUMMARY_BUDGET_MS in
 *  apps/search/src/lib/server/monitoring/watch-targets.ts, at auto-sns-agent e6623349e. */
export const SCREEN = { chunkKeys: 25, inFlight: 4, budgetMs: 20_000 } as const;
/** Keys the probe reads: 8 chunks, two waves of 4. measured: 50-key reads took 1.2 to 18.4 s on prod 10-19, so it ends inside 40 s. */
export const SCREEN_SAMPLE = 200;
/** One chunk of the screen read: keys asked, HTTP status (0 when the request failed), and milliseconds. */
export interface ScreenChunk { keys: number; status: number; ms: number }

/** SCREEN_SAMPLE crawler keys (`posts` for an account watch) taken evenly over the watch keys, each key once. */
export function screenKeys(keys: readonly string[]): string[] {
  const crawler = [...new Set(keys)].map(rowKeyOf).filter((row): row is NonNullable<typeof row> => !!row && (row.kind === "posts" || row.kind === "tagged")).map(id);
  const step = Math.max(1, crawler.length / SCREEN_SAMPLE);
  return Array.from({ length: Math.min(SCREEN_SAMPLE, crawler.length) }, (_, i) => crawler[Math.floor(i * step)]!);
}

/**
 * The crawler route the search server reads for the chips, sent with crawler-v3's own CRAWLER_API_KEY of its tier file. auto-sns-agent
 * b4497e1a57 (11-04) took the crawler key out of the search tiers, since search reaches the crawler through Vent, and on 11-04 prod
 * Vent still answered `unknown integration crawler`, so the probe reads the crawler direct, as scripts/duties/crawler/crawler-api.mjs does.
 */
export const SUMMARY_URL = "https://crawler.virev.ai/api/watch-targets/summary";
export async function readCrawlerKey(envFile = "apps/crawler-v3/.env"): Promise<string> {
  const { stdout } = await promisify(execFile)(join(REPO, "node_modules/.bin/dotenvx"), ["get", "CRAWLER_API_KEY", "-f", join(REPO, envFile)]);
  const key = stdout.trim();
  if (!key || key.startsWith("encrypted:")) throw new Error(`CRAWLER_API_KEY did not decrypt from ${envFile}`);
  return key;
}

/** The staging crawler's read of one org's rows: the targets of the org's unpaused watches, keyed by the org's group id. */
export const STAGING_GROUP_URL = "https://staging-crawler.virev.ai/api/watch-targets/summary/group";
/** Rows one group page carries, the route's GROUP_PAGE_MAX (crawler-v3 watch_targets/tuning.py). */
const GROUP_PAGE_ROWS = 5000;
/** The crawler's opaque group id of an org, as Convex convex/search/watches/watchGroup.ts watchGroupId computes it. */
export const watchGroupId = (orgId: string): string => createHash("sha256").update(`virev-watch-group:v1:${orgId}`).digest("hex").slice(0, 16);
/**
 * The keys of an org's unpaused watches on staging, from the crawler's group read. Crawler rows are shared per target, and a row reads unpaused
 * while any org's watch on it is unpaused, so the owner org's keys from Convex also named rows only other orgs unpaused: at 06:15Z on 10-29 d2
 * scored 1,458 staging rows at 36.1% after a sign-up walk's org watched 3,761 creators at about 06:00Z, while the owner org's own 212 rows read
 * 207 green.
 */
export async function groupKeys(fetcher: typeof fetch, apiKey: string, grp: string, signal: AbortSignal): Promise<string[]> {
  const keys: string[] = [];
  let after: string | null = null;
  do {
    const response = await fetcher(STAGING_GROUP_URL, { method: "POST", signal, headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify({ grp, limit: GROUP_PAGE_ROWS, ...(after ? { after } : {}) }) });
    const body = await response.json().catch(() => null) as { data?: { rows?: { key: string }[]; next?: string | null } } | null;
    if (!response.ok || !body?.data?.rows) throw new Error(`the staging group read gave HTTP ${response.status}`);
    keys.push(...body.data.rows.map(row => row.key));
    after = body.data.next ?? null;
  } while (after);
  return keys;
}

/** Reads the keys in the screen's chunks, SCREEN.inFlight at a time, each with the screen's budget, as one ScreenChunk per chunk in order. */
export async function screenRead(fetcher: typeof fetch, apiKey: string, keys: readonly string[], signal: AbortSignal): Promise<ScreenChunk[]> {
  const chunks = Array.from({ length: Math.ceil(keys.length / SCREEN.chunkKeys) }, (_, i) => keys.slice(i * SCREEN.chunkKeys, (i + 1) * SCREEN.chunkKeys));
  const read = async (chunk: readonly string[]): Promise<ScreenChunk> => {
    const start = performance.now();
    let status = 0;
    try {
      const response = await fetcher(SUMMARY_URL, { method: "POST", body: JSON.stringify({ keys: chunk }),
        headers: { "content-type": "application/json", "x-api-key": apiKey }, signal: AbortSignal.any([signal, AbortSignal.timeout(SCREEN.budgetMs)]) });
      await response.arrayBuffer();
      status = response.status;
    } catch { status = 0; }
    return { keys: chunk.length, status, ms: Math.round(performance.now() - start) };
  };
  const out: ScreenChunk[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SCREEN.inFlight, chunks.length) }, async () => {
    while (next < chunks.length) { const i = next++; out[i] = await read(chunks[i]!); }
  }));
  return out;
}
/** Chunks a screen would show as Status unavailable: not a 200, or past the route's budget. */
export const screenFailed = (chunks: readonly ScreenChunk[]): ScreenChunk[] => chunks.filter(chunk => chunk.status !== 200 || chunk.ms > SCREEN.budgetMs);

/*
 * The group read: the Watchlist loads an org's rows from POST /api/watch-targets/summary/group a page of GROUP_PAGE_ROWS at a time, and the
 * probe reads the scored workspace whose group wants the most targets (18,780 on prod on 12-02, 18,984 watches on 11-05). A page nobody read for hours reads its rows from disk: on prod at 07:1xZ on 11-05 page 2
 * answered 503 at 31.5 s, and after auto-sns-agent 2fb3ac573 and 1cbc13987 the worst first read of the org's pages was 6.77 s at 08:26Z
 * (load 648). The probe reads every page of the org in order, each once, so at the duty's morning run each is that day's first read, as a
 * member's Watchlist sends it (X-Virev-Caller member, so the reads take a person's share of the API's read slots).
 */
/** The p314 target: the worst first group read of the biggest org at most 10 s (launch VP, 11-05). */
export const GROUP_FIRST_READ_LIMIT_S = 10;
/** The p302 target: the worst warm group read of the biggest org at most 3 s (launch VP, 11-05); 1.72 s at load 648 at 08:25Z on 11-05. */
export const GROUP_WARM_READ_LIMIT_S = 3;
/** `org` names the workspace the pages belong to. */
export interface GroupReads { first: ScreenChunk[]; warm: ScreenChunk[]; org?: string }
export const PROD_GROUP_URL = "https://crawler.virev.ai/api/watch-targets/summary/group";
/** The caller label the probe reads under: a member of the read workspace, as apps/search/src/lib/server/auth/caller.ts callerLabel names one. */
export const groupCaller = (org: string): string => `member:${org}:d2`;

interface GroupPage { data?: { rows?: unknown[]; next?: string | null } }
/** Every page of the org's group read on prod, in order, as one ScreenChunk each: rows, HTTP status (0 when the request failed) and ms.
 *  `caller` is groupCaller of the org. */
export async function groupRead(fetcher: typeof fetch, apiKey: string, grp: string, caller: string, signal: AbortSignal): Promise<ScreenChunk[]> {
  const pages: ScreenChunk[] = [];
  let after: string | null = null;
  do {
    const start = performance.now();
    let status = 0;
    let body: GroupPage | null = null;
    try {
      const response = await fetcher(PROD_GROUP_URL, { method: "POST", signal,
        headers: { "content-type": "application/json", "x-api-key": apiKey, "x-virev-caller": caller },
        body: JSON.stringify({ grp, limit: GROUP_PAGE_ROWS, ...(after ? { after } : {}) }) });
      status = response.status;
      body = await response.json().catch(() => null) as GroupPage | null;
    } catch { status = 0; }
    pages.push({ keys: body?.data?.rows?.length ?? 0, status, ms: Math.round(performance.now() - start) });
    after = status === 200 ? body?.data?.next ?? null : null;
  } while (after);
  return pages;
}
/** Group reads the Watchlist would wait on past their target (first reads p314, warm reads p302), or that did not answer 200. */
export const groupFailed = (reads: GroupReads): ScreenChunk[] => [
  ...reads.first.filter(page => page.status !== 200 || page.ms > GROUP_FIRST_READ_LIMIT_S * 1000),
  ...reads.warm.filter(page => page.status !== 200 || page.ms > GROUP_WARM_READ_LIMIT_S * 1000),
];
const maxS = (pages: readonly ScreenChunk[]): number => round1(Math.max(0, ...pages.map(page => page.ms)) / 1000);
const pageTimes = (pages: readonly ScreenChunk[]): string => pages.map(page => `${round1(page.ms / 1000)} s${page.status === 200 ? "" : ` (HTTP ${page.status})`}`).join(", ") || "none";

const ROWS_SQL = "select w.platform, w.kind, lower(w.target) as target, case when w.paused then 't' else 'f' end as paused, coalesce(w.last_outcome, '') as last_outcome, " +
  "coalesce((extract(epoch from w.last_run_at) * 1000)::bigint::text, '') as last_run_at, coalesce(w.last_stop_reason, '') as last_stop_reason, coalesce(w.last_error_code, '') as last_error_code, " +
  "case when w.platform = 'instagram' and exists (select 1 from instagram_accounts a where a.username = w.target and a.is_private offset 0) then 't' else 'f' end as is_private, " +
  "w.err_streak, case when w.next_due_at < '9999-12-31' then (extract(epoch from w.next_due_at) * 1000)::bigint::text else '' end as next_due_at, " +
  "coalesce((extract(epoch from case when w.last_outcome = 'ok' then w.last_run_at else (select max(c.settled_at) from watch_target_claims c " +
  "where c.platform = w.platform and c.kind = w.kind and c.target = w.target and c.outcome = 'ok') end) * 1000)::bigint::text, '') as last_ok_at, " +
  "(extract(epoch from w.created_at) * 1000)::bigint::text as added_at, case when w.prev_due_at is null then 'f' else 't' end as running, " +
  "case when w.depth_days is not null and w.walk_done_at is null and coalesce(w.walk_end, '') <> 'since' then 't' else 'f' end as first_walk, " +
  "coalesce(w.walk_end, '') as walk_end, ";
/** Whether the row's last run named a newer handle. Only a hidden or gone row reads renamed (words.ts hidden() and gone()), so the CASE
 *  asks the claims join of those rows alone (about 1,050 gone rows on prod on 11-20): asked of all 19,700 monitor rows it ran past prod's statement_timeout at 17:00Z on 2026-10-20. Staging's Grafana role (grafana_ro on estate_pg_stg) has no SELECT on
 *  watch_target_claims, so the staging read sends 'f' and its rows never read renamed. */
const RENAMED_SQL = "case when w.platform <> 'instagram' or w.last_batch_id is null " +
  "or not (coalesce(w.last_stop_reason, '') = 'hidden' or coalesce(w.last_error_code, '') in ('timeline_hidden', 'profile_not_found', 'post_not_found', 'advertiser_not_found', 'not_found') " +
  "or w.last_outcome = 'gone') then 'f' " +
  "when exists (select 1 from watch_target_claims c join crawl_batch_targets t on t.batch_id = c.batch_id " +
  "and t.index = any(c.op_indexes) where c.batch_id = w.last_batch_id and c.platform = w.platform and c.kind = w.kind and c.target = w.target " +
  "and jsonb_typeof(t.retry_evidence -> 'renamed_to') = 'object' offset 0) then 't' else 'f' end as renamed from watch_targets w where w.tier = 'monitor'";
/** Prod reads unpaused rows alone, through the partial index ix_watch_targets_monitor_due: prod watch_targets holds 13.0 M rows (6.0 GB) since the census
 *  tier, and the tier filter alone seq-scans it, which ran past the 30 s statement_timeout at 09:23Z on 2026-10-29 while census and meta-ads writers held
 *  88 backends in DataFileRead. The offset 0 above keeps the renamed check a per-row pk lookup instead of a hashed seq scan of crawl_batch_targets (1.2 GB).
 *  The read took 3.8 to 4.6 s this way against 5.6 to 13.6 s before. Prod held 13 paused monitor rows then; withoutPaused leaves a watch its workspace paused out.
 *  Staging's read (1.5 M rows, 981 MB) timed out in the same minute, so it reads unpaused rows the same way (2.6 s for 940 rows). */
/** The offset 0 in ROWS_SQL's private check keeps it a per-row username lookup. Without it staging planned a hashed parallel seq scan of
 *  instagram_accounts for is_private, and the staging read took 23.6 s against 2.4 s with it at 23:30Z on 2026-10-31, past the 30 s
 *  statement_timeout in the d2 runs of 23:19Z and 23:27Z. Prod read 5.5 s against 5.0 s with it. */
/** Both rows reads turn JIT off for their own statement. The planner costs the prod read near 957k, past jit_above_cost, and JIT spent
 *  3.2 s of its 6.2 s compiling at 07:5xZ on 2026-11-02, on a box that runs 65 to 70 of 72 cores busy. The read ran 9.1 to 14.3 s with JIT
 *  and 4.2 to 6.2 s without it, and staging's 1.8 to 1.9 s against 2.0 to 4.3 s. It hit the 30 s statement_timeout at 06:45Z and 07:52Z on
 *  11-02, and wrote 999999 for three metrics each time. Grafana pools its connections, so the SET is LOCAL to the statement's own
 *  implicit transaction and never reaches another panel's query. */
export const NO_JIT = "set local jit = off; ";
export const PROD_ROWS_SQL = NO_JIT + ROWS_SQL + RENAMED_SQL + " and not w.paused";
/**
 * The prod rows read runs as PROD_ROW_PARTS reads of a hash slice each, one after another, so no one statement does the whole read. With JIT
 * off it took 1.5 s for 20,134 rows at 09:5xZ on 2026-11-02, but the duty's own run at 09:55Z hit the 30 s statement_timeout on the box at
 * 65 to 70 of 72 busy cores, while 4 slices took 0.7 to 0.8 s each. `hashtext(...) & 7` is never negative, unlike abs() of it, and the 8
 * slices cover every row once.
 */
export const PROD_ROW_PARTS = 8;
export const prodRowsSql = (part: number): string => `${PROD_ROWS_SQL} and (hashtext(w.target) & ${PROD_ROW_PARTS - 1}) = ${part}`;
/**
 * The staging read turns the seq scan off for its own statement, so it reads the 1,600 unpaused monitor rows through ix_watch_targets_monitor_due.
 * Staging's stats hold paused and tier as independent (77% unpaused, 23% monitor), while its paused rows are the monitor rows, so the planner
 * guessed 500k rows and chose a parallel seq scan of the 1.4 GB table. At 09:05Z and 09:10Z on 11-08 that scan hit the 30 s statement_timeout
 * with us-metal01's nvme1n1 94% busy, and with the seq scan off the same read took 1.1 to 3.1 s in the same minutes.
 */
export const NO_SEQSCAN = "set local enable_seqscan = off; ";
export const STAGING_ROWS_SQL = NO_JIT + NO_SEQSCAN + ROWS_SQL + "'f' as renamed from watch_targets w where w.tier = 'monitor' and not w.paused";
/** ROWS_SQL's columns in parseRows order, to print Grafana's table rows as the lines psql prints. */
const ROW_COLUMNS = ["platform", "kind", "target", "paused", "last_outcome", "last_run_at", "last_stop_reason", "last_error_code", "is_private", "err_streak", "next_due_at", "last_ok_at", "added_at", "running", "first_walk", "walk_end", "renamed"];
export const rowLines = (rows: Record<string, unknown>[]): string => rows.map(row => ROW_COLUMNS.map(column => String(row[column] ?? "")).join("\t")).join("\n");
export const RECEIPTS_SQL = "select 'receipt' as kind, outcome, count(*) as runs, (extract(epoch from date_trunc('hour', settled_at)) * 1000)::bigint as hour"
  + " from watch_target_claims where settled_at > now() - interval '24 hours' and outcome is not null group by outcome, hour";

/** The newest prod watch claim of 24 h and the unpaused monitor rows due now: 0.38 s through estate_pg_prod at 10:3xZ on 2026-11-09
 *  (ix_watch_target_claims_claimed_at, ix_watch_targets_monitor_due). The scheduler loop ticks under a hold, so its age never shows one. */
export const CLAIMS_SQL = NO_JIT + "select 'claims' as kind, coalesce((extract(epoch from max(claimed_at)) * 1000)::bigint::text, '') as last_claim, "
  + "(select count(*) from watch_targets w where w.tier = 'monitor' and not w.paused and w.next_due_at <= now()) as due_now "
  + "from watch_target_claims where claimed_at > now() - interval '24 hours'";
export function parseClaims(text: string): ClaimsRead {
  const cells = text.split("\n").map(line => line.split("\t")).find(line => line[0] === "claims");
  if (!cells) throw new Error("the prod claims read returned no line");
  return { lastClaimAt: cells[1] ? Number(cells[1]) : null, dueNow: Number(cells[2]) || 0 };
}

/** A tier's crawler base URL, which serves both reads of readHold. */
export const CRAWLER_BASE = { prod: "https://crawler.virev.ai", staging: "https://staging-crawler.virev.ai" } as const;
/** Any well-formed key: the summary answers watch_paused_by for every request, and a key with no row only reads missing. */
const HOLD_PROBE_KEY = "instagram:posts:instagram";
/** What holds a tier's watch claims: watch_paused_by of one summary read, the answer the Watchlist paints, and GET /ops/status supply_holds. */
export async function readHold(fetcher: typeof fetch, base: string, apiKey: string, signal: AbortSignal): Promise<HoldRead> {
  const headers = { "content-type": "application/json", "x-api-key": apiKey };
  const [summary, status] = await Promise.all([
    fetcher(`${base}/api/watch-targets/summary`, { method: "POST", signal, headers, body: JSON.stringify({ keys: [HOLD_PROBE_KEY] }) }),
    fetcher(`${base}/ops/status`, { signal, headers }),
  ]);
  const paused = await summary.json().catch(() => null) as { data?: { watch_paused_by?: string[] } } | null;
  const ops = await status.json().catch(() => null) as { data?: { supply_holds?: { code: string; provider: string; gateway?: string; since: number }[] } } | null;
  if (!summary.ok || !Array.isArray(paused?.data?.watch_paused_by)) throw new Error(`${base} watch-targets/summary gave HTTP ${summary.status}`);
  if (!status.ok || !Array.isArray(ops?.data?.supply_holds)) throw new Error(`${base} /ops/status gave HTTP ${status.status}`);
  return { pausedBy: paused.data.watch_paused_by,
    holds: ops.data.supply_holds.map(hold => ({ code: hold.code, provider: hold.provider, gateway: hold.gateway ?? "", since: Math.round(hold.since * 1000) })) };
}

export interface WatchDeps {
  query: DsQuery | null; authError: string | null; rows: () => Promise<string>; receipts: () => Promise<string>;
  /** The prod workspaces to score (liveWorkspaces), and one workspace's watch keys. */
  live: () => Promise<LiveWorkspace[]>;
  keys: (ws: LiveWorkspace) => Promise<string[]>;
  staging: () => Promise<string>;
  /** The staging workspaces to score, each with the keys of its unpaused watches. */
  stagingWorkspaces: () => Promise<Workspace[]>;
  screen: (keys: string[]) => Promise<ScreenChunk[]>; now: number;
  /** The biggest prod workspace's group pages, read twice (groupRead); absent, the run reads none and watchlist_risks counts no group risk. */
  group?: (biggest: LiveWorkspace) => Promise<GroupReads>;
  /** What holds each tier's watching (readHold) and the newest prod claim (CLAIMS_SQL lines); absent, the run reads no hold. */
  hold?: (tier: keyof typeof CRAWLER_BASE) => Promise<HoldRead>;
  claims?: () => Promise<string>;
  /** The owners of prod watch keys (KeyOwners); absent, the run scores every watch key, paused ones too. */
  owners?: KeyOwners;
}

export async function measure(deps: WatchDeps): Promise<WatchData> {
  const data: WatchData = { now: deps.now, errors: [] };
  const step = async <T>(source: Source, read: () => Promise<T>): Promise<T | undefined> => {
    try { return await read(); } catch (error) { data.errors.push({ source, message: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const query = deps.query;
  if (!query) {
    data.errors.push({ source: "grafana auth", message: deps.authError ?? "no Grafana login" });
    for (const source of ["prod gauges", "prod config"] as const) data.errors.push({ source, message: "not read: no Grafana login" });
  }
  const live = await step("workspaces", deps.live);
  const keysRead = live ? step("convex keys", () => workspaceKeys(live, deps.keys)) : Promise.resolve(undefined);
  // The group read goes first and alone on the crawler, so each page's first read of the day meets no other crawler read of this run.
  const biggest = live?.[0];
  const group = deps.group && biggest ? await step("group read", () => deps.group!(biggest)) : undefined;
  if (group && !group.first.length) data.errors.push({ source: "group read", message: "the group read sent no page to crawler.virev.ai" });
  const [hold, stagingHold, claimsText] = await Promise.all([
    deps.hold ? step("prod hold", () => deps.hold!("prod")) : undefined,
    deps.hold ? step("staging hold", () => deps.hold!("staging")) : undefined,
    deps.claims ? step("prod claims", deps.claims) : undefined,
  ]);
  const claims = claimsText === undefined ? undefined : await step("prod claims", async () => parseClaims(claimsText));
  Object.assign(data, hold && { hold }, stagingHold && { stagingHold }, claims && { claims });
  const [workspaces, screen, prodText, receiptText, stagingText, prod, pause, streams, stagingWorkspaces] = await Promise.all([
    keysRead,
    keysRead.then(read => read?.length ? step("screen read", () => deps.screen(screenKeys(read.flatMap(ws => ws.keys)))) : undefined),
    step("prod rows", deps.rows),
    step("prod receipts", deps.receipts),
    step("staging rows", deps.staging),
    query ? step("prod gauges", () => gauges(query)) : undefined,
    query ? step("prod config", async () => String((await sqlRows(query, PG.prod, "select value from config where key = 'pause.watch'"))[0]?.value ?? "")) : undefined,
    query ? step("prod streams", () => streamFaults(query)) : undefined,
    step("staging keys", deps.stagingWorkspaces),
  ]);
  const rows = prodText === undefined ? undefined : parseRows(prodText);
  const staging = stagingText === undefined ? undefined : parseRows(stagingText);
  const unpaused = workspaces && rows && deps.owners
    ? await step("convex owners", () => withoutPaused(workspaces, rowIndex(rows), deps.owners!)) : undefined;
  if (unpaused) data.pausedWatches = unpaused.paused;
  if (rows && !rows.length) data.errors.push({ source: "prod rows", message: "the estate_pg_prod read returned no prod watch_targets monitor row" });
  if (staging && !staging.length) data.errors.push({ source: "staging rows", message: "estate_pg_stg returned no staging watch_targets monitor row" });
  if (screen && !screen.length) data.errors.push({ source: "screen read", message: "the screen read sent no chunk to crawler.virev.ai" });
  Object.assign(data, workspaces && { workspaces: unpaused?.workspaces ?? workspaces }, screen?.length && { screen }, group?.first.length && { group }, rows?.length && { rows }, receiptText !== undefined && receiptFields(parseReceipts(receiptText)), staging?.length && { staging }, stagingWorkspaces?.length && { stagingWorkspaces },
    prod && { prod }, pause !== undefined && { pauseWatch: pause }, streams && { streams });
  return data;
}

/**
 * Every source read of this precheck ends by this deadline. The shared 110 s SOURCE_DEADLINE_MS of estate-reads.ts aborted the prod rows read
 * in the 06:28 run on 11-09 and a rerun at 06:30, so both wrote 999999 for owner_green_pct and watchlist_risks: the group read, which runs
 * first and alone, took 58 s of it (first pages up to 13.7 s) and the 8 rows slices started after it. A run at 06:4x took 72 s with the rows
 * read at 17 s. 230 s is about twice the 110 s those runs passed.
 */
const WATCH_DEADLINE_MS = 230_000;

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("watchlist-green: OUTPUT_FILE is not set\n"); process.exit(2); }
  const dutyMetrics = (JSON.parse(await readFile(DUTY_FILE, "utf8")) as { metrics: DutyMetric[] }).metrics;
  const now = Date.now();
  const signal = AbortSignal.timeout(WATCH_DEADLINE_MS);
  let query: DsQuery | null = null;
  let authError: string | null = null;
  try { query = grafanaClient(fetch, await readGrafanaAuth(), now, signal); } catch (error) { authError = error instanceof Error ? error.message : String(error); }
  const backends = new Map<ConvexTier, Promise<ConvexBackend>>();
  const backend = (tier: ConvexTier): Promise<ConvexBackend> => {
    if (!backends.has(tier)) backends.set(tier, convexBackend(tier, fetch, readEnvRow, signal));
    return backends.get(tier)!;
  };
  const live = async (tier: ConvexTier): Promise<LiveWorkspace[]> => {
    if (!query) throw new Error("not read: no Grafana login");
    const gate = await adminQuery(await backend(tier), fetch, signal)<GateAnswer>(GATE_QUERY, {});
    return liveWorkspaces(gate, await sqlRows(query, tier === "production" ? PG.prod : PG.staging, DEMAND_SQL));
  };
  const data = await measure({ query, authError, now,
    live: () => live("production"),
    keys: async ws => convexKeys(fetch, await backend("production"), signal, ws.org),
    owners: async keys => {
      const folds = await adminQuery(await backend("production"), fetch, signal)<ResolvedKey[]>("search/watchTargets:resolveKeys", { keys });
      return new Map(folds.map(fold => [fold.key, fold.op === "put" ? (fold.config?.owners ?? []).map(owner => owner.grp) : []]));
    },
    stagingWorkspaces: async () => {
      const key = await readCrawlerKey("apps/crawler-v3/.env.staging");
      return workspaceKeys(await live("staging"), ws => groupKeys(fetch, key, ws.grp, signal));
    },
    rows: async () => {
      if (!query) throw new Error("not read: no Grafana login");
      const read = prodReader(query);
      let text = "";
      for (let part = 0; part < PROD_ROW_PARTS; part++) text += await read(prodRowsSql(part));
      return text;
    },
    receipts: async () => { if (!query) throw new Error("not read: no Grafana login"); return prodReader(query)(RECEIPTS_SQL); },
    claims: async () => { if (!query) throw new Error("not read: no Grafana login"); return prodReader(query)(CLAIMS_SQL); },
    hold: async tier => readHold(fetch, CRAWLER_BASE[tier], await readCrawlerKey(tier === "prod" ? undefined : "apps/crawler-v3/.env.staging"), signal),
    staging: async () => { if (!query) throw new Error("not read: no Grafana login"); return rowLines(await sqlRows(query, PG.staging, STAGING_ROWS_SQL)); },
    screen: async keys => screenRead(fetch, await readCrawlerKey(), keys, signal),
    group: async biggest => {
      const key = await readCrawlerKey();
      const caller = groupCaller(biggest.org);
      const first = await groupRead(fetch, key, biggest.grp, caller, signal);
      return { org: biggest.org, first, warm: await groupRead(fetch, key, biggest.grp, caller, signal) };
    } });
  const result = report(data, dutyMetrics);
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
  process.stdout.write(`watchlist-green: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
