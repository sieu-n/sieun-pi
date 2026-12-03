import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DutyRunRecord, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { dutyChat } from "./duty-chat.ts";
import { allRows } from "./hogql-rows.ts";
import { parseEnv } from "./local-dev-uptime.ts";

/**
 * The slack green guy's Slack green numbers duty's precheck (`node --import tsx scripts/duties/slack-green-numbers.ts`). No model call, reads only.
 * Wrong funnel numbers and duty checks that could not read prod came up 7 times from 10-09 to 10-19 (PostHog missed 47 of 150 signups, test and
 * preview visits in the dashboards, a Vercel token on 10-16, the funnel, review and email checks failing to read prod after the 10-18 host move).
 * The headline, numbers_wrong, counts the checks that fail, out of CHECKS:
 * - one per sibling Slack green duty of the chat (every duty whose precheck runs a scripts/duties/slack-green-*.ts other than this one, d1 to d4
 *   on 10-19): its last run that was not skipped had a source error (verdict error, a run error, source_errors above 0 or a source_error slice
 *   in its detail file);
 * - one for signups: PostHog's real user_signed_up people in the last 7 days and the real Supabase accounts created in the last 7 days differ by
 *   more than SIGNUP_MARGIN, or either side could not be read. Real means the dashboards' QA filter: no is_test flag (slack-green
 *   profiles.is_test and the PostHog person property of the same name, set by slack-green scripts/qa/test-account.mjs) and no sg-qa- id prefix;
 * - one per funnel dashboard (DASHBOARDS): a tile's query errors or does not finish within TILE_DEADLINE_MS, or the dashboard cannot be read.
 * Supporting numbers: duty_source_errors, signup_count_gap and dashboard_tiles_failing. A number this run could not measure is left out of the
 * output, so the run says "not measured" for it, and its check still counts in the headline: an unread number is a wrong one.
 * Keys come from slack-green's scripts/seo-agent/.env, read as a file; no slack-green code runs. The dashboards need POSTHOG_DASHBOARD_API_KEY
 * (the query key has no dashboard:read). On 10-19 the 24 tiles took 15 to 81 s each uncached in PostHog's async mode.
 */

const REPO = process.env.SLACK_GREEN_REPO || join(homedir(), "Documents/Github/slack-green");
const SUPABASE_URL = "https://pcpcicvhrcazmlpjrqho.supabase.co";
const POSTHOG = "https://us.posthog.com";
/** "Slack Green conversion by source" and "Slack Green acquisition funnel", the two the owner reads (slack-green scripts/seo-agent/README.md). */
export const DASHBOARDS = [2191672, 2186311] as const;
export const WINDOW_DAYS = 7;
/** PostHog's and Supabase's 7-day windows start at different moments of one signup (account creation, first session), so 2 may differ. */
export const SIGNUP_MARGIN = 2;
export const TILE_DEADLINE_MS = 150_000;
const THIS = "slack-green-numbers.ts";
const DAY = 86_400_000;

export interface DutyCheck { id: string; name: string; run?: DutyRunRecord; detail?: PrecheckOutput }
/** A prod Supabase account; isTest is its profiles.is_test, a QA or internal account. */
export interface Account { id: string; created_at: string; isTest: boolean }
export interface Signup { id: string }
export interface Tile { dashboard: number; insight: number; name: string; error?: string }
export interface DashboardRead { id: number; tiles?: Tile[]; error?: string }
export interface Sources { duties: DutyCheck[]; accounts?: Account[]; signups?: Signup[]; dashboards: DashboardRead[]; errors: string[] }

/** Why a duty's last run did not read its sources, or null when it did. */
export function runSourceError(check: DutyCheck): string | null {
  const run = check.run;
  if (!run) return null;
  if (run.verdict === "error") return `verdict error: ${run.error ?? run.summary}`;
  if (run.error) return run.error;
  const count = check.detail?.metrics?.source_errors ?? run.metrics?.source_errors?.value ?? 0;
  const slices = (check.detail?.flagged ?? []).filter(slice => slice.kind === "source_error");
  if (count > 0 || slices.length) return slices.map(slice => slice.excerpt).join("; ").slice(0, 400) || `source_errors ${count}`;
  return null;
}

export function numbersMetrics(sources: Sources, now: number): PrecheckOutput {
  const flagged: FlaggedSlice[] = sources.errors.map(excerpt => ({ at: now, kind: "source_error", item: "p145", excerpt }));
  let wrong = 0;
  let dutyErrors = 0;
  for (const check of sources.duties) {
    const error = runSourceError(check);
    const when = check.run ? new Date(check.run.at).toISOString().slice(0, 16) + "Z" : "never";
    if (error) { dutyErrors++; flagged.push({ at: now, kind: "duty_source_error", item: "p145", excerpt: `${check.id} ${check.name}, last run ${when}: ${error}` }); }
    else if (!check.run || now - check.run.at > 2 * DAY) flagged.push({ at: now, kind: "duty_stale", item: "p145", excerpt: `${check.id} ${check.name} has not run since ${when}` });
  }
  wrong += dutyErrors;
  const metrics: Record<string, number> = { duty_source_errors: dutyErrors };
  if (sources.accounts && sources.signups) {
    const since = now - WINDOW_DAYS * DAY;
    const accounts = sources.accounts.filter(account => Date.parse(account.created_at) >= since && !account.isTest);
    const signups = [...new Map(sources.signups.map(signup => [signup.id, signup])).values()];
    const signed = new Set(signups.map(signup => signup.id));
    const known = new Set(sources.accounts.map(account => account.id));
    const created = new Set(accounts.map(account => account.id));
    const gap = Math.abs(signups.length - accounts.length);
    metrics.signup_count_gap = gap;
    metrics.posthog_signups_7d = signups.length;
    metrics.supabase_accounts_7d = accounts.length;
    if (gap > SIGNUP_MARGIN) wrong++;
    const noEvent = accounts.filter(account => !signed.has(account.id)).map(account => account.id);
    const noAccount = signups.filter(signup => !known.has(signup.id)).map(signup => signup.id);
    const older = signups.filter(signup => known.has(signup.id) && !created.has(signup.id)).map(signup => signup.id);
    flagged.push({ at: now, kind: gap > SIGNUP_MARGIN ? "signup_gap" : "signup_ok", item: "p145", excerpt: `last ${WINDOW_DAYS} days, QA left out: ` +
      `${signups.length} PostHog user_signed_up people, ${accounts.length} Supabase accounts created, gap ${gap} (margin ${SIGNUP_MARGIN}); ` +
      `accounts with no PostHog signup: ${noEvent.join(", ") || "none"}; signups with no Supabase account (deleted): ${noAccount.join(", ") || "none"}; ` +
      `signups of accounts created earlier: ${older.join(", ") || "none"}` });
  } else wrong++;
  let failing = 0;
  for (const dashboard of sources.dashboards) {
    if (dashboard.error || !dashboard.tiles) { wrong++; flagged.push({ at: now, kind: "source_error", item: "p145", excerpt: `PostHog dashboard ${dashboard.id}: ${dashboard.error ?? "no tiles read"}` }); continue; }
    const bad = dashboard.tiles.filter(tile => tile.error);
    failing += bad.length;
    if (bad.length) wrong++;
    for (const tile of bad) flagged.push({ at: now, kind: "tile_failing", item: "p145", excerpt: `dashboard ${tile.dashboard} tile ${tile.insight} "${tile.name}": ${tile.error}` });
    if (!bad.length) flagged.push({ at: now, kind: "dashboard_ok", item: "p145", excerpt: `dashboard ${dashboard.id}: all ${dashboard.tiles.length} tiles loaded` });
  }
  if (sources.dashboards.some(dashboard => dashboard.tiles)) metrics.dashboard_tiles_failing = failing;
  metrics.numbers_wrong = wrong;
  metrics.checks = sources.duties.length + 1 + sources.dashboards.length;
  return { metrics, flagged };
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/(Bearer\s+)\S+/g, "$1***").slice(0, 300);

export interface NumbersDeps { fetch: typeof fetch; now: () => number; dataDir: string; env: Record<string, string>; sleep?: (ms: number) => Promise<void> }

/** The chat's other Slack green duties with their last run that was not skipped, and that run's saved precheck output. */
export async function readDuties(dataDir: string, chat: string): Promise<DutyCheck[]> {
  const file = JSON.parse(await readFile(join(dataDir, "duties", `${chat}.json`), "utf8")) as { duties: { id: string; name: string; status: string; precheck?: { command?: string[] } }[] };
  const siblings = file.duties.filter(duty => duty.status === "active" && (duty.precheck?.command ?? []).some(word => /slack-green-[^/]*\.ts$/.test(word) && !word.endsWith(THIS)));
  const lines = (await readFile(join(dataDir, "duties", `${chat}.runs.jsonl`), "utf8").catch(() => "")).split("\n");
  const last = new Map<string, DutyRunRecord>();
  for (const line of lines) {
    if (!line.trim()) continue;
    try { const run = JSON.parse(line) as DutyRunRecord; if (run.verdict !== "skipped") last.set(run.duty, run); } catch { /* a torn last line */ }
  }
  return Promise.all(siblings.map(async duty => {
    const run = last.get(duty.id);
    const detail = run?.detail ? await readFile(run.detail, "utf8").then(text => JSON.parse(text) as PrecheckOutput, () => undefined) : undefined;
    return { id: duty.id, name: duty.name, ...run ? { run } : {}, ...detail ? { detail } : {} };
  }));
}

/**
 * PostHog answers 429 "Too many queries are running right now" when a project runs more queries at once than it allows: the first live run on
 * 10-19 sent the signup query beside 24 tile queries and lost it. So PostHog queries run TILE_CONCURRENCY at a time, the signup query before
 * the tiles, and a 429 waits RETRY_MS and tries again up to RETRIES times before it counts as a source error. A busy 502, 503 or 504 gets the
 * same retry: on 10-19 at 14:40Z the Search traffic duty's PostHog read got 503 clickhouse_at_capacity and answered 200 eight minutes later
 * (auto-sns-agent ed072b50b retries it there).
 */
export const TILE_CONCURRENCY = 4;
const RETRIES = 4;
const RETRY_MS = 5_000;
const BUSY = new Set([429, 502, 503, 504]);

/** What a Supabase or PostHog read needs; d1's funnel precheck reads Supabase with it too. */
export type ReadDeps = Pick<NumbersDeps, "fetch" | "env" | "sleep">;

async function json<T>(deps: ReadDeps, url: string, key: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; data: T }> {
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    const response = await deps.fetch(url, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...extra },
      ...body ? { body: JSON.stringify(body) } : {} });
    const text = await response.text();
    if (BUSY.has(response.status) && attempt < RETRIES) { await sleep(RETRY_MS * (attempt + 1)); continue; }
    if (!response.ok) throw new Error(`${url.replace(/\?.*/, "")} gave HTTP ${response.status}: ${text.slice(0, 200)}`);
    return { status: response.status, data: JSON.parse(text) as T };
  }
}

/** Runs `work` over `items` with at most `limit` at once, results in order. */
export async function pool<I, O>(items: readonly I[], limit: number, work: (item: I) => Promise<O>): Promise<O[]> {
  const results: O[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!); }
  }));
  return results;
}

/** Every prod auth user, each marked with its profiles.is_test. */
export async function readAccounts(deps: ReadDeps): Promise<Account[]> {
  const key = deps.env.SUPABASE_SERVICE_KEY;
  if (!key) throw new Error(`SUPABASE_SERVICE_KEY is not set in ${REPO}/scripts/seo-agent/.env`);
  const users: { id: string; created_at: string }[] = [];
  for (let page = 1; page < 100; page++) {
    const { data } = await json<{ users: { id: string; created_at: string }[] }>(deps, `${SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=1000`, key, undefined, { apikey: key });
    users.push(...data.users);
    if (data.users.length < 1000) break;
  }
  const tests = new Set((await supabaseRows<{ id: string }>(deps, "profiles?select=id&is_test=is.true&order=id")).map(row => row.id));
  return users.map(user => ({ id: user.id, created_at: user.created_at, isTest: tests.has(user.id) }));
}

/** Every row of a prod Supabase REST read, such as `slack_workspaces?select=user_id,created_at`, 1,000 a page with the service key. */
export async function supabaseRows<T>(deps: ReadDeps, path: string): Promise<T[]> {
  const key = deps.env.SUPABASE_SERVICE_KEY;
  if (!key) throw new Error(`SUPABASE_SERVICE_KEY is not set in ${REPO}/scripts/seo-agent/.env`);
  const rows: T[] = [];
  for (;;) {
    const { data } = await json<T[]>(deps, `${SUPABASE_URL}/rest/v1/${path}${path.includes("?") ? "&" : "?"}limit=1000&offset=${rows.length}`, key, undefined, { apikey: key });
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

const projectUrl = (deps: NumbersDeps, path: string) => `${POSTHOG}/api/projects/${deps.env.POSTHOG_PROJECT_ID}/${path}`;

/**
 * QA and internal people left out of PostHog reads: a person with the is_test property, slack-green's NOT_TEST_ACCOUNT in
 * scripts/posthog/setup_acquisition_dashboard.py, which the tests duty (d7) reads too. Until 12-03 d5 and d7 each typed in their own email regex,
 * and they disagreed: d7's also dropped any address holding "virev", "konti" or "example.com" (owner rule c281).
 */
export const NOT_TEST_PERSON = "person_id NOT IN (SELECT id FROM persons WHERE properties.is_test = true)";
/** The 7-day user_signed_up people with QA left out inside the query, every row (allRows), so a QA burst cannot crowd out real ones. */
export const SIGNUPS_QUERY = `SELECT distinct_id FROM events WHERE event = 'user_signed_up' ` +
  `AND timestamp >= now() - INTERVAL ${WINDOW_DAYS} DAY AND NOT startsWith(distinct_id, 'sg-qa-') AND ${NOT_TEST_PERSON} ` +
  `GROUP BY distinct_id ORDER BY distinct_id`;

export async function readSignups(deps: NumbersDeps): Promise<Signup[]> {
  const key = deps.env.POSTHOG_PERSONAL_API_KEY;
  if (!key || !deps.env.POSTHOG_PROJECT_ID) throw new Error(`POSTHOG_PERSONAL_API_KEY or POSTHOG_PROJECT_ID is not set in ${REPO}/scripts/seo-agent/.env`);
  const rows = await allRows(SIGNUPS_QUERY, async query =>
    (await json<{ results: [string][] }>(deps, projectUrl(deps, "query/"), key, { query: { kind: "HogQLQuery", query }, refresh: "blocking" })).data.results);
  return rows.map(([id]) => ({ id }));
}

interface QueryStatus { id: string; complete?: boolean; error?: boolean; error_message?: string | null }

/** Runs one tile's query the way the dashboard does (async, cache first) and gives its error, or undefined when it loaded. */
export async function loadTile(deps: NumbersDeps, key: string, query: unknown, deadline: number): Promise<string | undefined> {
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  try {
    let { data } = await json<{ results?: unknown; error?: string | null; query_status?: QueryStatus }>(deps, projectUrl(deps, "query/"), key, { query, refresh: "async" });
    if (data.error) return data.error;
    let status = data.results === undefined ? data.query_status : undefined;
    while (status && !status.complete) {
      if (deps.now() > deadline) return `did not finish within ${TILE_DEADLINE_MS / 1000} s`;
      await sleep(2000);
      status = (await json<{ query_status: QueryStatus }>(deps, projectUrl(deps, `query/${status.id}/`), key)).data.query_status;
    }
    if (status?.error) return status.error_message || "query error";
    return undefined;
  } catch (error) { return message(error); }
}

type Insight = { id: number; name?: string; query?: unknown };

/** Every dashboard's tiles, read first, then each tile's query, TILE_CONCURRENCY at a time across both dashboards. */
export async function readDashboards(deps: NumbersDeps, ids: readonly number[], deadline: number): Promise<DashboardRead[]> {
  const key = deps.env.POSTHOG_DASHBOARD_API_KEY;
  if (!key) return ids.map(id => ({ id, error: `POSTHOG_DASHBOARD_API_KEY is not set in ${REPO}/scripts/seo-agent/.env` }));
  const lists = await Promise.all(ids.map(async id => {
    try {
      const { data } = await json<{ tiles: { insight?: Insight | null }[] }>(deps, projectUrl(deps, `dashboards/${id}/`), key);
      return { id, insights: data.tiles.map(tile => tile.insight).filter((insight): insight is Insight => !!insight?.query) };
    } catch (error) { return { id, error: message(error) }; }
  }));
  const jobs = lists.flatMap(list => (list.insights ?? []).map(insight => ({ dashboard: list.id, insight })));
  const tiles = await pool(jobs, TILE_CONCURRENCY, async ({ dashboard, insight }): Promise<Tile> => {
    const error = await loadTile(deps, key, insight.query, deadline);
    return { dashboard, insight: insight.id, name: insight.name ?? "", ...error ? { error } : {} };
  });
  return lists.map(list => list.error ? { id: list.id, error: list.error } : { id: list.id, tiles: tiles.filter(tile => tile.dashboard === list.id) });
}

/** `chat` is the slack green guy chat that owns the duty (DUTY_CHAT), whose sibling duties this checks. */
export async function measureNumbers(deps: NumbersDeps, chat: string): Promise<PrecheckOutput> {
  const now = deps.now();
  const errors: string[] = [];
  const fail = (what: string) => (error: unknown): undefined => { errors.push(`${what}: ${message(error)}`); return undefined; };
  const [duties, accounts, signups] = await Promise.all([
    readDuties(deps.dataDir, chat).catch(fail("this chat's duties and runs")),
    readAccounts(deps).catch(fail("prod Supabase accounts")),
    readSignups(deps).catch(fail("PostHog user_signed_up")),
  ]);
  const dashboards = await readDashboards(deps, DASHBOARDS, deps.now() + TILE_DEADLINE_MS);
  const output = numbersMetrics({ duties: duties ?? [], ...accounts ? { accounts } : {}, ...signups ? { signups } : {}, dashboards, errors }, now);
  if (!duties) { delete output.metrics.duty_source_errors; output.metrics.numbers_wrong! += 1; }
  return output;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("slack-green-numbers: OUTPUT_FILE is not set\n"); process.exit(2); }
  const env = await readFile(join(REPO, "scripts/seo-agent/.env"), "utf8").then(parseEnv, () => ({} as Record<string, string>));
  const dataDir = process.env.AGENT_CHAT_DATA_DIR || join(homedir(), ".prime/agent/browser-chat");
  await writeFile(output, JSON.stringify(await measureNumbers({ fetch, now: Date.now, dataDir, env }, dutyChat(process.env, process.argv[2])), null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
