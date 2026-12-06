import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type FlaggedSlice, type PrecheckOutput, PRECHECK_TARGET_MS } from "../../src/shared/chat-duties.ts";
import { parseEnv } from "./local-dev-uptime.ts";
import { readAccounts, supabaseRows, type Account, type ReadDeps } from "./slack-green-numbers.ts";

/**
 * The slack green guy's Visitors become paying users duty's precheck (`node --import tsx scripts/duties/slack-green-funnel.ts`). No model call.
 * Its headline is the share of real signed-out home visitors in the last 24 h who got a home page test flag (sg-exp-home*). It also reads the
 * funnel numbers the plan goals hold, over the last 28 full days in PostHog's project timezone (Asia/Seoul) with slack-green's own
 * scripts/seo-agent/conversion_targets.py, plus the signup and on-topic visitor cohorts that pay.
 * conversion_targets.py is on origin/main once PR #236 merges and only on its branch until then. The precheck never runs code from the
 * slack-green checkout (it sits on a feature branch): it fetches the remote ref, `git archive`s ARCHIVE_PATHS into a temp folder, and runs slack-green-funnel.py there with the PostHog key from scripts/seo-agent/.env. All reads; it sends nothing.
 * `--weeks N` prints the raw report with N weekly rows to stdout for the duty job, and writes no output file.
 */

const REPO = process.env.SLACK_GREEN_REPO || join(homedir(), "Documents/Github/slack-green");
const SCRIPT = "scripts/seo-agent/conversion_targets.py";
/**
 * What the precheck extracts from the ref: the two script folders and every file they read. Since slack-green #496 (11-05),
 * setup_acquisition_dashboard.py reads its slug word lists from blog-cta-rules.json, and without it d1 read source_errors 4 on 11-06.
 */
export const ARCHIVE_PATHS = ["scripts/seo-agent", "scripts/posthog", "packages/frontend/src/lib/blog-cta-rules.json"] as const;
/** Where conversion_targets.py is read from, first match wins: main after PR #236 merges, the PR's branch before. */
export const REFS = [{ branch: "main", label: "origin/main" }, { branch: "feature/on-topic-visit-target", label: "PR #236 branch" }] as const;
/** The window: conversion_targets.py's default --days 28, the window the p145 and p151 goals and the funnel dashboard tile use. */
export const DAYS = 28;
/**
 * The duty JSON's targets, readings and where each comes from (JSON has no comments). Its targets cover only what breaks (c110), and its four
 * funnel numbers are readings, which the runner writes into the plan goals whose duty link names them each run, with no target here. Until 10-22
 * the duty targeted all of them from its own goal text, so it read red every day on growth work that p145, p151 and p166 hold.
 * - home_test_reach_pct >= 90 is the headline: the share of real people who opened the home page of any locale signed out in the last 24 h, or in
 *   the last 7 days when 24 h has under MIN_HOME_SAMPLE of them (the visitors
 *   the home test is for: since slack-green PR #256, 207d4d5 on 10-15, landing-ab-wrapper.tsx sends the exposure on all 11 locales and never on
 *   ?noredirect=true, the signed-in path) who got an sg-exp-home exposure. A home view after $identify in the same session is signed in too
 *   (One Tap on a blog post, then a client-side click to home), so it is left out and counted as signed_in_24h in the home_test slice. Before #256 only /en was in the test and the precheck counted only /en. A count failed on quiet days: PostHog shows 7 to 11 real home visitors a day on the weekends of 09-26, 10-03 and
 *   10-10, so 20 a day missed even with every visitor in the test, while a share holds on any traffic. sg-exp-home-1 went live 10-14 22:51 KST
 *   and about 21 of 24 eligible visitors got it since, so 90% passes a working test and misses one that drops visitors.
 *   The 24 h people count and the 7-day eligible and exposed counts stay in the detail as home_test_people_24h and the home_test slice.
 * - source_errors <= 0: each of the four PostHog sources and the Supabase connect read that failed or gave no rows adds 1 (`funnelMetrics`).
 * - on_topic_visit_to_signup_pct (p145, 2%) is the last 28 full days, the same TARGETS as conversion_targets.py; it moves within days of a change.
 * - signup_to_workspace_pct (p151, 60%) is every real Supabase account made in the last 28 full KST days, and the share whose first
 *   slack_workspaces row, Slack or Teams, came within CONNECT_DAYS of signing up (`connectCohort`). QA and internal accounts, profiles.is_test,
 *   are left out. Until 12-07 it read only Slack rows, which left out 4 Teams-only accounts that day: 33 of 200 (16.5%) against 37 of 200 (18.5%). Until 12-02 it was conversion_targets.py's signup_to_workspace, which counts only people with a public
 *   entry pageview in PostHog: on 12-02 that dropped 28 signups and 13 connects and read 15.94% (22 of 138), while Supabase read 35 of 167.
 * - signup_to_paid_16d_pct (p166, 10%) is real signups from 44 to 16 days ago who started Pro or bought the CLI within 16 days of signing up.
 *   A trial lasts 14 days and most payers pay at its end, so it moves about two weeks after a change to the trial or checkout. It replaced
 *   signup_to_paid_pct on 10-20, which counted only payments inside the same 28-day window: on 10-20 it read 2.63% (2 of 76) while Stripe showed
 *   7 of 78 signups from 09-06 to 10-04 paid within 16 days, and a job read the weekly rows' same-week Pro or CLI column as signup to paid falling to 3%.
 * - on_topic_visit_to_paid_pct is the whole funnel, on-topic real visitor to paying user, in a matured cohort: visitors whose first real page
 *   was 56 to 28 days ago who signed up and then started Pro or bought the CLI within 28 days of that visit. On 2026-10-15 it read 0.56% (8 of
 *   1,426), the cohort before it 0.43%; p166's note keeps 1%, about double the best, as the long-run number. It moves 4 to 8 weeks after a change.
 * A reading whose source failed is left out of the output, so no goal gets a made-up value, and its source_error slice says to fix the precheck.
 * The duty JSON sets timeoutMs 120000, the runner's soft target PRECHECK_TARGET_MS; the first cold run took 74.6 s (2026-10-12, PostHog query
 * cache empty), later runs 10 s for the queries and 17.2 s in all.
 */
export const HEADLINE = "home_test_reach_pct";
/**
 * Under this many real signed-out home visitors in the last 24 h, home_test_reach_pct reads the last 7 days instead. Weekdays from 10-12 to
 * 10-23 had 24 to 44 such people a KST day and the weekend days 10-17, 10-18, 10-24 and 10-25 had 10 to 16, where one visitor moves the share
 * 6 to 10 points, and the 24 h run of 10-25 09:30 KST read 4 of 6. On 10-26 the 24 h read 9 of 11 (81.82%) while the 7 days read 183 of 192
 * (95.31%), and 2 of the 3 misses since 10-25 13:00 KST sent only a $pageview.
 */
export const MIN_HOME_SAMPLE = 30;

/** One window of conversion_targets.py's window_report. Rates are percents, null when the part they divide by is 0. */
export interface WindowReport {
  start: string; end: string; visitors: number; signed_up: number; workspace_added: number; pro_or_cli: number;
  on_topic_visitors: number; on_topic_signed_up: number; off_topic_share: number | null;
  on_topic_visit_to_signup: number | null; visit_to_signup: number | null; signup_to_workspace: number | null; signup_to_pro_or_cli: number | null;
  entry_classes: Record<string, { visitors: number; signed_up: number; workspace_added: number; pro_or_cli: number; visit_to_signup: number | null }>;
}
/** signed_in_24h counts people whose only home views in 24 h came after $identify in the same session, left out of eligible. */
export interface HomeTest { eligible: number; eligible_exposed: number; exposed: number; eligible_7d: number; eligible_exposed_7d: number; home_visitors: number; flags: string[]; signed_in_24h?: number }
/** The headline cohort: real visitors who entered from `start` to `end` (exclusive), followed to `follow_end` for `follow_days`. */
export interface CohortReport {
  start: string; end: string; follow_end: string; follow_days: number; on_topic_visitors: number; on_topic_signed_up: number; on_topic_paid: number;
  entry_classes: Record<string, { visitors: number; signed_up: number; paid: number }>;
}
/** Real signups from `start` to `end` (exclusive) and the ones who started Pro or bought the CLI within `follow_days` of signing up. */
export interface SignupCohort { start: string; end: string; follow_days: number; signed_up: number; paid: number }
/** What slack-green-funnel.py prints. */
export interface FunnelReport {
  window: WindowReport | null; window_error: string | null; home: HomeTest | null; home_error: string | null;
  cohort?: CohortReport | null; cohort_error?: string | null; signups?: SignupCohort | null; signups_error?: string | null;
  weeks?: (WindowReport | null)[]; signup_weeks?: (SignupCohort | null)[];
}
export interface FunnelState { metrics: Record<string, number>; at: number }
/** Real Supabase accounts made from `start` to `end` (exclusive, Asia/Seoul) and the ones whose first workspace row, Slack or Teams, came within `follow_days`. */
export interface ConnectCohort { start: string; end: string; follow_days: number; signed_up: number; connected: number }
/** The Supabase connect read: its cohort, or why it failed. */
export type ConnectRead = { kind: "read"; cohort: ConnectCohort } | { kind: "error"; error: string };
/** A slack_workspaces row as the connect read selects it. */
export interface WorkspaceRow { user_id: string; created_at: string }
/** A signup counts as connected when its first workspace row, Slack or Teams, came within this many days, the window's own length. */
export const CONNECT_DAYS = 28;

/** Runs a program with no shell and gives its stdout. */
export type Exec = (file: string, args: readonly string[], options?: { cwd?: string; env?: Record<string, string> }) => Promise<string>;
export interface FunnelDeps extends ReadDeps { exec: Exec; now: () => number; repo: string; python: string; wrapper: string; env: Record<string, string>; weeks?: number }
/** What the python run needs, without the Supabase fetch. */
export type PythonDeps = Omit<FunnelDeps, "fetch" | "sleep">;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/phx_[A-Za-z0-9]+/g, "phx_***");
const pct = (part: number, whole: number): number => Math.round(10000 * part / whole) / 100;
const SOURCES = 5;
const DAY = 86_400_000;
/** Today's date in PostHog's project timezone, Asia/Seoul, as YYYY-MM-DD. */
const seoulDate = (at: number): string => new Date(at + 9 * 3_600_000).toISOString().slice(0, 10);

/**
 * The p151 cohort: real accounts made from `start` to `end` (KST days, end exclusive) and how many got their first workspace row, Slack
 * or Teams, within CONNECT_DAYS of signing up. A row before the account is impossible, so the first row's time is all it checks.
 */
export function connectCohort({ accounts, workspaces, start, end }: { accounts: readonly Account[]; workspaces: readonly WorkspaceRow[]; start: string; end: string }): ConnectCohort {
  const from = Date.parse(`${start}T00:00:00+09:00`), to = Date.parse(`${end}T00:00:00+09:00`);
  const first = new Map<string, number>();
  for (const row of workspaces) {
    const at = Date.parse(row.created_at);
    const seen = first.get(row.user_id);
    if (seen === undefined || at < seen) first.set(row.user_id, at);
  }
  const signups = accounts.filter(account => !account.isTest && Date.parse(account.created_at) >= from && Date.parse(account.created_at) < to);
  const connected = signups.filter(account => (first.get(account.id) ?? Infinity) <= Date.parse(account.created_at) + CONNECT_DAYS * DAY).length;
  return { start, end, follow_days: CONNECT_DAYS, signed_up: signups.length, connected };
}

/** Reads every prod account and every workspace row, Slack or Teams, made since the window's start, and gives the last DAYS full KST days' connect cohort. */
export async function readConnects(deps: ReadDeps, at: number): Promise<ConnectRead> {
  const end = seoulDate(at);
  const start = seoulDate(Date.parse(`${end}T00:00:00+09:00`) - DAYS * DAY);
  try {
    const [accounts, workspaces] = await Promise.all([readAccounts(deps),
      supabaseRows<WorkspaceRow>(deps, `slack_workspaces?select=user_id,created_at&created_at=gte.${start}T00:00:00%2B09:00&order=created_at`)]);
    return { kind: "read", cohort: connectCohort({ accounts, workspaces, start, end }) };
  } catch (error) { return { kind: "error", error: message(error) }; }
}
/**
 * Each command stops 10 s before the runner's PRECHECK_TARGET_MS, and slack-green-funnel.py prints by the run's start plus this, so a hung
 * PostHog query ends as its own source error with the other sources' numbers kept. 10 s covers the rest of a run: the first full run took
 * 17.2 s, of which the python queries took 10.2 s, so git, tar and node took 7 s.
 */
export const COMMAND_TIMEOUT_MS = PRECHECK_TARGET_MS - 10_000;

/**
 * The metrics from one report and the Supabase connect read. Each source that failed (the cohort query, the 28-day query, the signup query,
 * the home test query, the connect read, or a cohort, window or connect cohort with no real people) adds 1 to source_errors and a
 * source_error slice, and leaves its numbers out, so an unmeasured run is a miss and no goal gets a made-up value; the headline reads 0 when
 * the home test query failed. A python script that did not run at all counts its four sources. A null signup rate with real visitors means
 * 0 signups, a real 0.
 */
export function funnelMetrics({ report, at, sourceError, connects }: { report: FunnelReport | null; at: number; sourceError?: string; connects: ConnectRead }):
  { metrics: Record<string, number>; flagged: FlaggedSlice[] } {
  const metrics: Record<string, number> = { [HEADLINE]: 0, source_errors: 0 };
  const flagged: FlaggedSlice[] = [];
  const fail = (excerpt: string, item: string) => {
    metrics.source_errors! += 1;
    flagged.push({ at, kind: "source_error", item, excerpt: `${excerpt}; fix the precheck first, its numbers are left out until it is fixed` });
  };
  if (connects.kind === "error") fail(`the Supabase signup and workspace read failed: ${connects.error}`, "p151");
  else if (!connects.cohort.signed_up) fail(`Supabase gave 0 real accounts made ${connects.cohort.start} to ${connects.cohort.end}, so the read is broken`, "p151");
  else {
    const cohort = connects.cohort;
    metrics.signup_to_workspace_pct = pct(cohort.connected, cohort.signed_up);
    flagged.push({ at, kind: "connect_cohort", item: "p151", excerpt: `real Supabase accounts made ${cohort.start} to ${cohort.end} (end exclusive, ` +
      `Asia/Seoul, QA left out): ${cohort.signed_up} signed up, ${cohort.connected} got their first Slack or Teams workspace within ${cohort.follow_days} days` });
  }
  if (!report) {
    fail(`slack-green-funnel.py did not run: ${sourceError ?? "no report"}`, "p145");
    metrics.source_errors! += SOURCES - 2;
    return { metrics, flagged };
  }
  const cohort = report.cohort;
  if (!cohort || report.cohort_error) fail(`the 28-day paid cohort query failed: ${report.cohort_error ?? "no rows"}`, "p166");
  else if (!cohort.on_topic_visitors) fail(`PostHog gave 0 on-topic real visitors who entered ${cohort.start} to ${cohort.end}, so the pageview tracking or the query is broken`, "p166");
  else {
    metrics.on_topic_visit_to_paid_pct = pct(cohort.on_topic_paid, cohort.on_topic_visitors);
    flagged.push({ at, kind: "cohort", item: "p166", excerpt: `on-topic real visitors who entered ${cohort.start} to ${cohort.end} (end exclusive, Asia/Seoul), followed to ` +
      `${cohort.follow_end}: ${cohort.on_topic_visitors} visitors, ${cohort.on_topic_signed_up} signed up, ${cohort.on_topic_paid} started Pro or bought the CLI ` +
      `within ${cohort.follow_days} days; by entry class ` + Object.entries(cohort.entry_classes).map(([name, row]) => `${name} ${row.visitors}/${row.signed_up}/${row.paid}`).join(", ") +
      " (visitors/signups/paid)" });
  }
  const window = report.window;
  if (!window || report.window_error) fail(`the ${DAYS}-day funnel query failed: ${report.window_error ?? "no rows"}`, "p145");
  else if (!window.visitors) fail(`PostHog gave 0 real visitors for ${window.start} to ${window.end}, so the pageview tracking or the query is broken`, "p145");
  else {
    metrics.on_topic_visit_to_signup_pct = window.on_topic_visit_to_signup ?? 0;
    flagged.push({ at, kind: "window", item: "p145", excerpt: `${window.start} to ${window.end} (end exclusive, Asia/Seoul): ${window.visitors} real visitors, ` +
      `${window.on_topic_visitors} on-topic, ${window.signed_up} signups (${window.on_topic_signed_up} on-topic), ` +
      `${window.pro_or_cli} started Pro or bought the CLI inside the window (a signup's 14-day trial ends after it for half of them); off-topic blog share ${window.off_topic_share ?? 0}%, all-visitor signup rate ${window.visit_to_signup ?? 0}%` });
    for (const [name, row] of Object.entries(window.entry_classes)) {
      flagged.push({ at, kind: "entry_class", item: "p145", excerpt: `${name}: ${row.visitors} visitors, ${row.signed_up} signups (${row.visit_to_signup ?? 0}%), ` +
        `${row.workspace_added} workspaces, ${row.pro_or_cli} Pro or CLI` });
    }
  }
  const signups = report.signups;
  if (!signups || report.signups_error) fail(`the signup to paid query failed: ${report.signups_error ?? "no rows"}`, "p166");
  else if (!signups.signed_up) fail(`PostHog gave 0 real signups from ${signups.start} to ${signups.end}, so the signup event or the query is broken`, "p166");
  else {
    metrics.signup_to_paid_16d_pct = pct(signups.paid, signups.signed_up);
    flagged.push({ at, kind: "signup_cohort", item: "p166", excerpt: `real signups from ${signups.start} to ${signups.end} (end exclusive, Asia/Seoul): ` +
      `${signups.signed_up} signed up, ${signups.paid} started Pro or bought the CLI within ${signups.follow_days} days of signing up (a 14-day trial and its charge)` });
  }
  const home = report.home;
  if (!home || report.home_error) fail(`the 24 h home test query failed: ${report.home_error ?? "no rows"}`, "p54");
  else if (!home.eligible) fail("PostHog gave 0 real signed-out home visitors on any locale in 24 h, so the pageview tracking or the query is broken", "p54");
  else {
    const day = home.eligible >= MIN_HOME_SAMPLE;
    metrics.home_test_reach_pct = day ? pct(home.eligible_exposed, home.eligible) : pct(home.eligible_exposed_7d, home.eligible_7d);
    metrics.home_test_people_24h = home.exposed;
    flagged.push({ at, kind: "home_test", item: "p54", excerpt: `${day ? "the headline reads the last 24 h" :
      `the headline reads the last 7 days, because the last 24 h had under ${MIN_HOME_SAMPLE} visitors`}; ` +
      `last 24 h: ${home.eligible_exposed} of ${home.eligible} real signed-out home visitors on any locale got a home test ` +
      `exposure (${home.flags.length ? home.flags.join(", ") : "no sg-exp-home flag was called"}); ${home.exposed} real people got one anywhere, out of ` +
      `${home.home_visitors} real home visitors signed in or out; ${home.signed_in_24h ?? 0} left out as signed in (home view after sign-in in the same visit); ` +
      `last 7 days: ${home.eligible_exposed_7d} of ${home.eligible_7d}` });
  }
  return { metrics, flagged };
}

/** A slice that says how each metric moved since the last run, or nothing on the first run. */
export function trend(previous: FunnelState | undefined, metrics: Record<string, number>, at: number): FlaggedSlice[] {
  if (!previous) return [];
  const moved = Object.entries(metrics).filter(([key]) => key !== "source_errors" && previous.metrics[key] !== undefined)
    .map(([key, value]) => `${key} ${previous.metrics[key]} to ${value}`);
  return moved.length ? [{ at, kind: "since_last_run", excerpt: `since ${new Date(previous.at).toISOString()}: ${moved.join(", ")}` }] : [];
}

/** Fetches main, then the PR branch only when main lacks conversion_targets.py, and gives the first ref that has it. A failed fetch keeps the old ref. */
export async function pickRef(deps: Pick<FunnelDeps, "exec" | "repo">): Promise<{ ref: string; label: string; notes: string[] } | { error: string; notes: string[] }> {
  const notes: string[] = [];
  for (const { branch, label } of REFS) {
    const ref = `refs/remotes/origin/${branch}`;
    try { await deps.exec("git", ["-C", deps.repo, "fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`]); }
    catch (error) { notes.push(`git fetch of ${branch} failed, using the last fetched ref: ${message(error)}`); }
    try { await deps.exec("git", ["-C", deps.repo, "cat-file", "-e", `${ref}:${SCRIPT}`]); return { ref, label, notes }; }
    catch { notes.push(`${label} has no ${SCRIPT}`); }
  }
  return { error: `no ref has ${SCRIPT}: ${notes.join("; ")}`, notes };
}

/**
 * Extracts the scripts from the ref into a temp folder and runs slack-green-funnel.py there. Throws when the script cannot run. The python
 * prints by `until` (epoch ms) with whatever finished, so one slow query costs its own source and not the whole report (d1, 11-05 09:30 KST).
 */
export async function readFunnel(deps: PythonDeps, ref: string, until = deps.now() + COMMAND_TIMEOUT_MS): Promise<FunnelReport> {
  const dir = await mkdtemp(join(tmpdir(), "sg-funnel-"));
  try {
    const tar = join(dir, "scripts.tar");
    await deps.exec("git", ["-C", deps.repo, "archive", `--output=${tar}`, ref, ...ARCHIVE_PATHS]);
    await deps.exec("tar", ["-xf", tar, "-C", dir]);
    const key = deps.env.POSTHOG_PERSONAL_API_KEY;
    if (!key) throw new Error(`POSTHOG_PERSONAL_API_KEY is not set in ${deps.repo}/scripts/seo-agent/.env`);
    const stdout = await deps.exec(deps.python, [deps.wrapper, join(dir, "scripts/seo-agent"), String(DAYS), String(deps.weeks ?? 0),
      String(Math.max(0, (until - deps.now()) / 1000))],
      { cwd: dir, env: { POSTHOG_PERSONAL_API_KEY: key, POSTHOG_PROJECT_ID: deps.env.POSTHOG_PROJECT_ID || "226805", ...(deps.env.POSTHOG_HOST ? { POSTHOG_HOST: deps.env.POSTHOG_HOST } : {}) } });
    return JSON.parse(stdout.slice(stdout.indexOf("{"))) as FunnelReport;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function measureFunnel(deps: FunnelDeps, previous: FunnelState | undefined): Promise<{ output: PrecheckOutput; state?: FunnelState }> {
  const at = deps.now();
  const reading = readConnects(deps, at);
  const picked = await pickRef(deps);
  const notes: FlaggedSlice[] = picked.notes.map(excerpt => ({ at, kind: "source_note", excerpt }));
  if ("error" in picked) {
    const { metrics, flagged } = funnelMetrics({ report: null, at, sourceError: picked.error, connects: await reading });
    return { output: { metrics, flagged: [...flagged, ...notes] } };
  }
  let report: FunnelReport | null = null;
  let failure: string | undefined;
  try { report = await readFunnel(deps, picked.ref, at + COMMAND_TIMEOUT_MS); } catch (error) { failure = message(error); }
  const { metrics, flagged } = funnelMetrics({ report, at, ...failure ? { sourceError: failure } : {}, connects: await reading });
  const source: FlaggedSlice = { at, kind: "script_ref", excerpt: `conversion_targets.py read from ${picked.label} (${picked.ref}) with git archive, not from the slack-green checkout` };
  return { output: { metrics, flagged: [source, ...notes, ...flagged, ...trend(previous, metrics, at)] }, ...(metrics.source_errors ? {} : { state: { metrics, at } }) };
}

/** The first python 3 that exists: $PYTHON, Homebrew's, uv's 3.11, then python3 on PATH. */
function python(): string {
  return process.env.PYTHON || ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", join(homedir(), ".local/bin/python3.11")].find(path => existsSync(path)) || "python3";
}

const exec: Exec = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, [...args], { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, cwd: options?.cwd, env: { ...process.env, ...options?.env } },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args[0] ?? ""}: ${error.message} ${stderr}`.trim())) : resolve(stdout));
});

async function main(): Promise<void> {
  const at = process.argv.indexOf("--weeks");
  const weeks = at >= 0 ? Number(process.argv[at + 1]) || 4 : 0;
  const env = await readFile(join(REPO, "scripts/seo-agent/.env"), "utf8").then(parseEnv, () => ({}));
  const deps: FunnelDeps = { exec, fetch, now: Date.now, repo: REPO, python: python(), wrapper: join(import.meta.dirname, "slack-green-funnel.py"), env, weeks };
  if (weeks) {
    const picked = await pickRef(deps);
    if ("error" in picked) throw new Error(picked.error);
    process.stdout.write(JSON.stringify(await readFunnel(deps, picked.ref), null, 2) + "\n");
    return;
  }
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("slack-green-funnel: OUTPUT_FILE is not set\n"); process.exit(2); }
  const stateFile = process.env.STATE_FILE;
  const previous = stateFile ? await readFile(stateFile, "utf8").then(text => JSON.parse(text) as FunnelState, () => undefined) : undefined;
  const result = await measureFunnel(deps, previous?.metrics ? previous : undefined);
  await writeFile(output, JSON.stringify(result.output, null, 2) + "\n");
  if (stateFile && result.state) await writeFile(stateFile, JSON.stringify(result.state) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
