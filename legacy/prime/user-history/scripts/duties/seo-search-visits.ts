import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import { type DsQuery, SOURCE_DEADLINE_MS, grafanaClient, readGrafanaAuth, sqlRows } from "./estate-reads.ts";

/**
 * The helper of seo's Search traffic duty (`node --import tsx scripts/duties/seo-search-visits.ts`), an upkeep duty: yesterday's search-referred
 * page loads on virev.ai stay near their usual day, and the pages Google sends people to keep their impressions. The owner's growth goals
 * (10,000 blog and tool visits a day, 300 sign-ups a day) live on the plan as goals p56 and p71 (owner 10-18: "plan -> achieved -> cleared &
 * written on duty for maintanence only"), so goal_visits_d7, google_clicks_d7 and signups_goal_d28 stay in `metrics` and the flagged lines
 * for the job to write into those goals, and no light counts them.
 * No model call and no write to the program's metrics file: it runs seo-sources.py in auto-sns-agent's SEO CLI project (scripts/seo), which
 * calls virev_seo.traffic, virev_seo.gsc and virev_seo.signups, reads git in the same checkout, and reads prod ClickHouse through Grafana
 * (estate_ch_prod, estate-reads.ts) for the search loads.
 *
 * The lights, in card order:
 * 1. "page loads from search yesterday", the headline: yesterday's (Seoul day) browser page loads on virev.ai with a Google or other search
 *    engine referer, from prod ClickHouse otel.vercel_requests_hourly, less those on noindex result pages (search_loads_noindex, see
 *    noindexLoadsSql). Its target is half the usual day, the highest 14-day median of the
 *    last SEARCH_LEVEL_DAYS days (see SEARCH_LEVEL_DAYS).
 * 2. "pages that lost their Google impressions", at most 0: pages whose Search Console impressions a day in the last 3 final days fell under
 *    20% of their level, the lower of their averages over the 14 days before and the 14 days before those, at 5 or more a day, counting a
 *    new page from its first day (see the DROP_ constants).
 * A light whose source failed, was stale or had nothing to measure is amber "not measured", and its `metrics` key keeps the UNMEASURED
 * placeholder. Outside the lights, for the job: blog_hygiene (apps/blog commits on the dev/sieun tip not on GitHub 24 h after their commit;
 * banned blog copy is a failing case in auto-sns-agent apps/blog/src/lib/reader/article-links.test.ts since 11-30), source_errors (the sources that failed or were stale, plus a Request indexing
 * window due 24 h with no signed-in browser), and the visits, clicks and sign-up lines.
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
const SOURCES_PY = join(import.meta.dirname, "seo-sources.py");
/** A precheck value for a metric whose source failed: past its target either way, the convention of auto-sns-agent scripts/duties/ci/duty-sources.mjs. */
export const UNMEASURED = 999_999;
/**
 * The most Seoul days the last final day may trail today and still measure. Google dates are Pacific, 16 or 17 h behind Seoul, and it marks a day
 * final about 3 Pacific days late, so before about 17:00 KST a normal read is 4 Seoul days old. Only a lag past the worst one seen fails.
 */
// measured: program/metrics/*.json read lags of 2 to 5 Seoul days over 10-02..11-05, 5 on 10-04 (final 09-29); d1 read 11-04 at 11-08 03:22 KST.
export const GSC_STALE_DAYS = 5;
/**
 * dropped_pages: a page with at least DROP_MIN_DAILY impressions a day over the DROP_BASE_DAYS before the last DROP_RECENT_DAYS final days,
 * whose last DROP_RECENT_DAYS average under DROP_SHARE of that. A page's base days start at its first day with impressions, so a page
 * published inside the base window is not averaged over days it did not exist. On 10-13 /ja/blog/how-much-does-youtube-pay-per-view went
 * from 136 to 2 impressions a day and /blog/instagram-algorithm from 26 to 0, and the old rule (7 days against 14, 20+ a day, every base day
 * counted) caught neither until 10-15 and the second one never.
 */
export const DROP_RECENT_DAYS = 3;
export const DROP_BASE_DAYS = 14;
/**
 * A page's level is the lower of its average over the base and its average over the DROP_BEFORE_DAYS before the base, when it has
 * DROP_MIN_BASE_DAYS or more days there, so a burst of a week or two inside the base does not read as the level a page fell from.
 * Google's core update of 11-10..11-24 gave many pages such a burst: on the 11-23 final day /blog/evaluate-a-youtube-channel-s-back-catalog-before-sponsoring-it
 * read 12.8 to 1.7 against 11-07..11-20 (10, 36, 51 on 11-12..11-14) while it averaged 3.2 over 10-24..11-06, and /blog/london-travel-influencers
 * read 6.3 to 1 on 11-21 against 1.9 before. Replayed on final data for the last final days 11-01..11-23, the rule left out 25 of 237 flags on 14
 * pages, each back near its average before a burst, and kept every day of the real drops of /ko/blog/best-time-to-post-on-instagram-and-tiktok
 * and /ko/tools/tiktok-viewer.
 */
export const DROP_BEFORE_DAYS = 14;
export const DROP_MIN_DAILY = 5;
export const DROP_SHARE = 0.2;
/**
 * A page whose first day with impressions falls inside the base leaves its first DROP_LAUNCH_DAYS days out of the base, because Google shows
 * a new URL widely for a day or two before it settles: /blog/will-ai-kill-us-all had 1,248 and 263 impressions on 10-08 and 10-09, then 4 to
 * 56 a day, and on 10-18 read as a drop (273 to 21) while it sat at its usual level.
 */
export const DROP_LAUNCH_DAYS = 2;
/**
 * A page needs DROP_MIN_BASE_DAYS base days after its launch days before it can read as dropped. On 11-21 /ko/blog/tag/korea (1, 2, 6, 1
 * impressions on 11-13..11-16) and /ko/blog/how-many-followers-to-make-money (2, 9, 5, 1) each had the one base day 11-15 left, read as 6 and
 * 5 a day, and were flagged. The smallest base that held a real drop was 3 days: /ja/blog/how-much-does-youtube-pay-per-view on the 10-15
 * final day, 10-10..10-12 at 196 a day before 2 a day. A base of 7 days would have hidden that drop until 10-17.
 */
export const DROP_MIN_BASE_DAYS = 3;
/**
 * A dropped page counts as moved when a sibling page took at least MOVED_SIBLING_SHARE of the impressions a day it lost. A sibling is
 * another page in the same folder whose slug differs only in its last word and that shares a named search with the dropped page.
 */
export const MOVED_SIBLING_SHARE = 0.8;
/**
 * blog_hygiene counts the unshipped blog commits. An unshipped blog commit is a commit under apps/blog on the dev/sieun tip that is not on GitHub's dev/sieun UNSHIPPED_AFTER_MS after its commit
 * time. On 10-16 and 10-17 35 creator pages waited about 25 h unpushed, and on 10-18 five blog changes waited 7 h.
 */
export const UNSHIPPED_AFTER_MS = 24 * 3_600_000;
/** The days of apps/blog commits on the tip that n.blog_hygiene counts as checked: the window the 10-16..10-18 waits fell in. */
export const SHIP_SAMPLE_DAYS = 7;
export const BLOG_PATH = "apps/blog";
/**
 * us-metal02's dev branch (c119). The checkout moved from sieun/dev to dev/sieun on 2026-10-27 08:17Z, so origin/sieun/dev stopped moving. The tip
 * is the checkout's local branch, and the release owner pushes origin from there.
 */
export const BRANCH = "dev/sieun";
export const TIP_REF = `refs/heads/${BRANCH}`;
export const SHIPPED_REF = `refs/remotes/origin/${BRANCH}`;
/**
 * search_loads_share: yesterday's (Seoul day) search-referred page loads on virev.ai over the usual day (see SEARCH_LEVEL_DAYS).
 * A load is a browser-UA page request the firewall let through with a Google or other search engine referer, counted once per request id in
 * otel.vercel_requests_hourly (auto-sns-agent ops/schema/vercel-requests.sql), the same filters as devops guy's crawling-direct-google-rise rule.
 * On 11-25 Google stopped showing virev.ai from about 21:00 KST: these loads went 304 (11-25) to 92, 47 and 56 against a median near 270, while
 * d1's Search Console reads trail 2 to 3 days and its runs of 11-26 and 11-27 read nothing wrong. A 14-day median keeps a one-day spike out of
 * the base: on 11-20 and 11-21 other engines sent about 800 more loads a day than usual.
 */
export const SEARCH_BASE_DAYS = 14;
/**
 * The usual day is the highest median of SEARCH_BASE_DAYS days in a row over the SEARCH_LEVEL_DAYS days before yesterday, so a fall that
 * lasts does not become the new usual. Against the median of only the 14 days before, the 11-25 fall would have read on target from about
 * 12-05 with Google still not showing virev.ai: the loads of 11-26..11-29 were 92, 47, 56 and 88, and once 8 of the 14 base days are such
 * days the median is one of them. On 11-30 the usual day read 279 (11-13..11-26) over the 40 days the table holds.
 */
export const SEARCH_LEVEL_DAYS = 90;
export const SEARCH_REFS = ["Google", "other search"] as const;
export interface SearchDay { day: string; search: number; google: number }
/**
 * `day` is the Seoul day read; `days` holds every Seoul day from SEARCH_LEVEL_DAYS before it through it that had a load; `noindexLoads` holds
 * the day's search-referred loads on noindex result pages (see noindexLoadsSql), which the headline leaves out.
 */
export interface SearchLoadsRead { day: string; days: SearchDay[]; noindexLoads: { search: number; google: number } }

/** The Seoul calendar day before the one `now` falls in. */
export const seoulYesterday = (now: number): string => addDays(new Date(now + 9 * 3_600_000).toISOString().slice(0, 10), -1);

export const searchLoadsSql = (day: string): string => `SELECT toString(toDate(hour, 'Asia/Seoul')) AS day,
 uniqExactMergeIf(requests, ref_class IN (${SEARCH_REFS.map(ref => `'${ref}'`).join(", ")})) AS search, uniqExactMergeIf(requests, ref_class = 'Google') AS google
FROM otel.vercel_requests_hourly
WHERE env = 'production' AND page = 1 AND ua_class = 'browser UA' AND waf NOT IN ('deny', 'challenge') AND status NOT IN (403, 429)
 AND hour >= toDateTime('${addDays(day, -SEARCH_LEVEL_DAYS)} 00:00:00', 'Asia/Seoul') AND hour < toDateTime('${addDays(day, 1)} 00:00:00', 'Asia/Seoul')
GROUP BY day ORDER BY day SETTINGS max_threads = 2, log_comment = 'duty:seo-d1:search-loads'`;

/**
 * The search-referred loads of one Seoul day on noindex result pages: /profile/<handle> (ProfileSEO.svelte, noindex for everyone) and
 * /tools/<tool>/<handle or video id> (ToolPage.svelte, noindex since auto-sns-agent ffe31ac290 on 11-29), but not the indexable
 * /tools/instagram-follower-ranking/<country> lists or /tools/instagram-fake-follower-checker/method. Google shows no noindex page, so a load
 * there with a search referer is a forged referer: on 12-05 one scraper (Chrome/158 from 50 T-Mobile 172.56 and 172.58 addresses) sent 82 such
 * loads in the 06Z hour, and d1 read 130 search loads (Google 95) where people sent 48 (Google 13).
 * measured, 11-06..12-05 from otel.otel_logs: 1,644 of 7,219 search-referred loads hit these pages, in bursts of up to 108 an hour from
 * datacenter and rotating addresses (11-13, 11-20, 11-21, 12-05); 28 of the 1,644 had a phone UA, the most that may be people. The other
 * candidate rules did worse: a "Chrome newer than released" rule would drop 591 loads on indexable pages, since Chrome 158 is the stable most
 * Google visitors run since 11-25, and an hour 10 times the day's median hour would drop 430 loads on indexable pages and keep the 11-13 burst.
 * The table is the rollup's source, read for the one day (5 s on 12-05); its filters copy otel.vercel_requests_hourly_mv's page, ua_class
 * and ref_class (auto-sns-agent ops/schema/vercel-requests.sql), since the rollup's 'other tools' family holds the indexable tool pages too.
 * The usual day stays on the rollup: its 90 days outlive otel_logs, and leaving these loads out of 11-06..12-04 moved it from 279 to 273.
 */
export const noindexLoadsSql = (day: string): string => String.raw`WITH replaceRegexpOne(LogAttributes['vercel.proxy.path'], '^/(ko|ja|en)(/|$)', '/') AS p,
 LogAttributes['vercel.proxy.userAgent'] AS ua_raw, domain(LogAttributes['vercel.proxy.referer']) AS ref_host,
 multiIf(match(ua_raw, '(?i)googlebot|google-inspectiontool|bingbot|applebot|yandexbot|duckduckbot|baiduspider|yeti/|petalbot|seznambot'), 'search bot',
  match(ua_raw, '(?i)gptbot|oai-searchbot|chatgpt-user|perplexity|claudebot|claude-user|claude-searchbot|anthropic|ccbot|bytespider|amazonbot|exasearchbot|meta-externalagent|meta-webindexer|agent\.meta\.ai|google-extended|cohere|mistralai|duckassistbot|youbot|diffbot|timpibot|omgili|ai2bot|elevenlabs'), 'AI bot',
  match(ua_raw, '(?i)bot|crawl|spider|slurp|preview|externalhit|headless|python|curl|wget|^\["node|go-http|java/|okhttp|axios|scrapy|httpx|libwww|virev-|lighthouse|monitor|uptime'), 'declared bot',
  ua_raw IN ('', '[]'), 'no UA', 'browser UA') AS ua_class,
 multiIf(ref_host = '', 'direct',
  match(ref_host, '(^|\.)(chatgpt\.com|openai\.com|perplexity\.ai|claude\.ai|gemini\.google\.com|copilot\.microsoft\.com|meta\.ai|vertexaisearch\.cloud\.google\.com|you\.com|phind\.com)$'), 'AI',
  match(ref_host, '^(www\.)?google\.'), 'Google',
  match(ref_host, '(^|\.)(bing|yahoo|duckduckgo|yandex|baidu|naver|ecosia|daum|seznam|qwant|brave)\.'), 'other search', 'other') AS ref_class,
 toUInt16OrZero(LogAttributes['vercel.proxy.statusCode']) AS status
SELECT uniqExactIf(cityHash64(LogAttributes['vercel.requestId']), ref_class IN (${SEARCH_REFS.map(ref => `'${ref}'`).join(", ")})) AS search,
 uniqExactIf(cityHash64(LogAttributes['vercel.requestId']), ref_class = 'Google') AS google
FROM otel.otel_logs
WHERE ServiceName = 'search' AND ${"`"}__hdx_materialized_deployment.environment.name${"`"} = 'production'
 AND Timestamp >= toDateTime('${day} 00:00:00', 'Asia/Seoul') AND Timestamp < toDateTime('${addDays(day, 1)} 00:00:00', 'Asia/Seoul')
 AND LogAttributes['vercel.requestId'] != '' AND LogAttributes['vercel.proxy.statusCode'] != ''
 AND LogAttributes['vercel.proxy.method'] IN ('GET', 'HEAD') AND NOT match(p, '^/(_app|_relay|_vercel|_blog|api/)|__data\.json|\.[A-Za-z0-9]{2,5}(\?|$)')
 AND LogAttributes['vercel.proxy.wafAction'] NOT IN ('deny', 'challenge') AND status NOT IN (403, 429) AND ua_class = 'browser UA'
 AND (match(path(p), '^/profile/[^/]+') OR (match(path(p), '^/tools/[^/]+/[^/]+') AND NOT match(path(p), '^/tools/(instagram-follower-ranking/|[^/]+/method/?$)')))
SETTINGS max_threads = 2, log_comment = 'duty:seo-d1:noindex-loads'`;

/** Reads yesterday's and the SEARCH_LEVEL_DAYS days before's search-referred page loads, and yesterday's on noindex result pages, from prod ClickHouse. */
export async function readSearchLoads(query: DsQuery, now: number): Promise<SearchLoadsRead> {
  const day = seoulYesterday(now);
  const [rows, [noindex]] = await Promise.all([sqlRows(query, "estate_ch_prod", searchLoadsSql(day)), sqlRows(query, "estate_ch_prod", noindexLoadsSql(day))]);
  return { day, days: rows.map(row => ({ day: String(row.day), search: Number(row.search), google: Number(row.google) })),
    noindexLoads: { search: Number(noindex?.search ?? 0), google: Number(noindex?.google ?? 0) } };
}

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/**
 * Yesterday's loads without those on noindex result pages, the usual day with the SEARCH_BASE_DAYS days it is the median of (a day with no
 * row counts 0; of two equal medians the later days), and their ratio.
 */
export function searchLoads(read: SearchLoadsRead): { loads: number; google: number; noindex: number; usual: number; share: number | null; from: string; to: string; total: number } {
  const byDay = new Map(read.days.map(row => [row.day, row]));
  let usual = 0, to = addDays(read.day, -1);
  for (let back = 1; back + SEARCH_BASE_DAYS - 1 <= SEARCH_LEVEL_DAYS; back++) {
    const end = addDays(read.day, -back);
    const level = median(Array.from({ length: SEARCH_BASE_DAYS }, (_, i) => byDay.get(addDays(end, -i))?.search ?? 0));
    if (level > usual) { usual = level; to = end; }
  }
  const today = byDay.get(read.day);
  const loads = (today?.search ?? 0) - read.noindexLoads.search;
  return { loads, google: (today?.google ?? 0) - read.noindexLoads.google, noindex: read.noindexLoads.search, usual, share: usual > 0 ? round(loads / usual) : null, from: addDays(to, 1 - SEARCH_BASE_DAYS), to,
    total: read.days.reduce((sum, row) => sum + row.search, 0) };
}

/** Sections whose first-page sign-ups count toward the owner's 300 a day (goal p71), the same sections as goal_visits_d7. */
export const GOAL_SECTIONS = ["blog", "tools"] as const;

type Err = { error: string };
interface Window { start: string; end: string; per_day: Record<string, number>; goal_by_source_per_day: Record<string, number> }
export interface TrafficRead { windows: Record<string, Window>; last_day: Record<string, unknown> & { date: string }; sessions_read: number; top_goal_entries_d28?: { path: string; visits: number }[] }
interface Totals { start: string; end: string; clicks: number; impressions: number; position: number | null }
export interface PageDay { page: string; date: string; impressions: number }
/** Search Console impressions per page and day over the DROP_BEFORE_DAYS + DROP_BASE_DAYS + DROP_RECENT_DAYS days that end on the last final day. */
export interface PagesDaily { start: string; end: string; rows: PageDay[] }
export interface Span { start: string; end: string }
export interface QueryDay { query: string; page: string; date: string; impressions: number }
/** Search Console impressions per search, page and day over the DROP_BASE_DAYS + DROP_RECENT_DAYS days that end on the last final day. Google leaves out searches it keeps anonymous. */
export interface QueriesDaily { start: string; end: string; rows: QueryDay[] }
export interface GscRead { today: string; last_final: string | null; d7?: Totals; d7_prior?: Totals; pages?: PagesDaily; queries?: QueriesDaily }
export interface SignupsRead { clerk_users: number; d28: number; attribution: string; attribution_error?: string; matched?: number; by_section?: Record<string, number> }
export interface TipCommit { sha: string; committedAt: number; subject: string }
/** `checked`: the apps/blog commits on the tip from the last SHIP_SAMPLE_DAYS, each one checked against GitHub's branch (the run's sample size). */
export interface ShipRead { tipRef: string; commits: TipCommit[]; checked: number }
/** The daily Request indexing window: `down_since` is the epoch second from which a due window has found no signed-in browser, else null. */
export interface WindowRead { down_since: number | null; last_accepted: string; pinned_left: number }
export interface VisitsRead { traffic?: TrafficRead | Err; gsc?: GscRead | Err; signups?: SignupsRead | Err; window?: WindowRead | Err; ship?: ShipRead | Err;
  searchLoads?: SearchLoadsRead | Err; noindex?: string[] }
/** A window due this long with no signed-in browser counts in source_errors. From 2026-11-18 00:20Z the box Chrome had no Google user and the
 * Aside app on the Mac was closed, the timer ran every minute with exit 0, and the 10 dropped pages of the 11-18 run got no recrawl request
 * for 40 h before anyone looked. A window starts 24 h after the last one, so 24 h down is one day of requests lost. */
export const WINDOW_DOWN_MS = 24 * 3_600_000;
export interface DroppedPage { page: string; baseDaily: number; recentDaily: number }
/**
 * The helper's output: the `lights` the card shows, and for the job `metrics`, the flagged lines and `n`, the sample size of each metric
 * (the pages compared, the apps/blog commits checked plus the content pages scanned, and the sources read).
 */
export type VisitsOutput = PrecheckOutput & { n: Record<string, number>; lights: Light[] };

const isErr = (value: unknown): value is Err => typeof value === "object" && value !== null && "error" in value;
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);
const round = (value: number, places = 2): number => Math.round(value * 10 ** places) / 10 ** places;
const addDays = (day: string, days: number): string => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);

/** The before, base and recent windows of dropped_pages for a last final day. */
export function dropWindows(lastFinal: string): { before: Span; base: Span; recent: Span } {
  const recentStart = addDays(lastFinal, 1 - DROP_RECENT_DAYS);
  const baseStart = addDays(recentStart, -DROP_BASE_DAYS);
  return { before: { start: addDays(baseStart, -DROP_BEFORE_DAYS), end: addDays(baseStart, -1) }, base: { start: baseStart, end: addDays(recentStart, -1) },
    recent: { start: recentStart, end: lastFinal } };
}

const pageOf = (url: string): string => url.split("#")[0]!;

/** The first day of a page's days in a window: the window start, or two days after its first day with impressions when that falls inside or after the window. */
function baseFrom(first: string, base: Span): string {
  return first > base.start ? addDays(first, DROP_LAUNCH_DAYS) : base.start;
}

/** The pages that fell, from Search Console impressions per page and day in the windows that end on `daily.end`, biggest base first.
 * A page in `noindex` answers robots noindex, so we asked Google to drop it: /blog/tag/creator-selection went noindex as a one-article
 * tag page after the 10-15 merge of 20 guides into 13 (e177d75478), and its 6 to 0.3 a day on 10-16..10-18 was that ask working.
 * A #fragment URL is a jump link into its page, so its rows count toward that page: on 11-09, 9 of 21 dropped pages were
 * fragments of /blog/average-instagram-followers. */
export function droppedPages(daily: PagesDaily, noindex: ReadonlySet<string> = new Set()): DroppedPage[] {
  return comparedPages(daily, noindex).filter(page => page.baseDaily >= DROP_MIN_DAILY && page.recentDaily < DROP_SHARE * page.baseDaily)
    .map(page => ({ ...page, baseDaily: round(page.baseDaily, 1), recentDaily: round(page.recentDaily, 1) })).sort((a, b) => b.baseDaily - a.baseDaily);
}

/** Every page with DROP_MIN_BASE_DAYS or more base days that is not noindex, with its unrounded level (the lower of its base and before
 * averages, see DROP_BEFORE_DAYS) and recent impressions a day: the pages dropped_pages compares. */
export function comparedPages(daily: PagesDaily, noindex: ReadonlySet<string> = new Set()): DroppedPage[] {
  const { before, base, recent } = dropWindows(daily.end);
  const pages = new Map<string, { date: string; impressions: number }[]>();
  for (const row of daily.rows) {
    if (row.date < before.start || row.date > recent.end) continue;
    const page = pageOf(row.page);
    pages.set(page, [...pages.get(page) ?? [], row]);
  }
  return [...pages].flatMap(([page, rows]) => {
    if (noindex.has(page)) return [];
    const first = rows.reduce((min, row) => (row.date < min ? row.date : min), recent.end);
    const daily = (span: Span): number | undefined => {
      const from = baseFrom(first, span);
      const days = daysBetween(from, span.end) + 1;
      return days < DROP_MIN_BASE_DAYS ? undefined : rows.reduce((total, row) => (row.date >= from && row.date <= span.end ? total + row.impressions : total), 0) / days;
    };
    const baseDaily = daily(base);
    if (baseDaily === undefined) return [];
    const recentDaily = rows.reduce((total, row) => (row.date >= recent.start ? total + row.impressions : total), 0) / DROP_RECENT_DAYS;
    return [{ page, baseDaily: Math.min(baseDaily, daily(before) ?? baseDaily), recentDaily }];
  });
}

export interface MovedPage { page: string; lostDaily: number; takenDaily: number; sibling?: string }

/** A page's folder and its slug without the last word: https://virev.ai/ja/blog/influencer-rates-study gives https://virev.ai/ja/blog/influencer-rates. */
const stemOf = (page: string): string => page.replace(/-[^/-]*$/, "");

/** The dropped pages whose searches went to other virev.ai pages, by either of two rules.
 * 1. Named searches: what the page lost a day on the searches it had in its base, against what other pages gained a day on those searches,
 * and a page is moved when they took at least what it lost. On 11-06 d1 read /blog/fitness-influencers 71.2 to 6.7, while Google showed
 * /en/top-fitness-influencers-in-singapore at position 3.9 for "top fitness influencers": the page lost 24.6 impressions a day on its 55
 * named searches, other pages gained 26.8, and the fitness pages rose from 112 to 173 a day in all.
 * 2. A sibling page: a page with the same stemOf that shares a named search and gained at least MOVED_SIBLING_SHARE of all the impressions a
 * day the dropped page lost, over the same windows. On 11-21 /ja/blog/influencer-rates-study fell from 5.4 to 0.7 a day over 11-02..11-15
 * against 11-16..11-18, while /ja/blog/influencer-rates-japan (published 11-02) rose from 12.3 to 17.3, so the pair held at 17.7 and 18.
 * Rule 1 missed it, since the two shared one named search ("インフルエンサー ギャラ 相場"). The stem alone is not enough: on the same day
 * /en/top-fitness-influencers-in-brazil fell 6 a day while six other top-fitness-influencers-in country pages each gained 3.6 to 11.1, with
 * no named search in common. */
export function movedPages(dropped: readonly DroppedPage[], daily: PagesDaily, queries: QueriesDaily): MovedPage[] {
  const { base, recent } = dropWindows(daily.end);
  return dropped.flatMap(({ page }) => {
    const first = daily.rows.reduce((min, row) => (pageOf(row.page) === page && row.date < min ? row.date : min), recent.end);
    const from = baseFrom(first, base);
    const baseDays = daysBetween(from, base.end) + 1;
    const rows = queries.rows.filter(row => row.date >= from && row.date <= recent.end);
    const named = new Set(rows.filter(row => pageOf(row.page) === page && row.date <= base.end).map(row => row.query));
    const change = (row: { date: string; impressions: number }): number =>
      row.date >= from && row.date <= base.end ? -row.impressions / baseDays : row.date >= recent.start && row.date <= recent.end ? row.impressions / DROP_RECENT_DAYS : 0;
    let lost = 0, taken = 0;
    for (const row of rows) {
      if (!named.has(row.query)) continue;
      if (pageOf(row.page) === page) lost -= change(row);
      else taken += change(row);
    }
    if (lost > 0 && taken >= lost) return [{ page, lostDaily: round(lost, 1), takenDaily: round(taken, 1) }];
    const gained = new Map<string, number>();
    for (const row of daily.rows) {
      const other = pageOf(row.page);
      gained.set(other, (gained.get(other) ?? 0) + change(row));
    }
    const pageLost = -(gained.get(page) ?? 0);
    const sharing = new Set(queries.rows.filter(row => named.has(row.query)).map(row => pageOf(row.page)));
    const sibling = [...gained].filter(([other, gain]) => other !== page && stemOf(other) === stemOf(page) && sharing.has(other) && gain >= MOVED_SIBLING_SHARE * pageLost)
      .sort((a, b) => b[1] - a[1])[0];
    return pageLost > 0 && sibling ? [{ page, lostDaily: round(pageLost, 1), takenDaily: round(sibling[1], 1), sibling: sibling[0] }] : [];
  });
}

/** The blog commits on the tip and not on GitHub that are older than UNSHIPPED_AFTER_MS at `now`, oldest first. */
export function unshippedBlogChanges(commits: readonly TipCommit[], now: number): TipCommit[] {
  return commits.filter(commit => now - commit.committedAt > UNSHIPPED_AFTER_MS).sort((a, b) => a.committedAt - b.committedAt);
}

const hoursAgo = (at: number, now: number): number => Math.round((now - at) / 3_600_000);

/** The metrics and flagged slices of one read. `at` is the run time for the slices and the age of unshipped commits. */
export function visitsOutput(read: VisitsRead, at: number): VisitsOutput {
  const flagged: FlaggedSlice[] = [];
  const sources = [read.traffic, read.gsc, read.signups, read.window, read.ship, read.searchLoads].filter(source => source !== undefined).length;
  const n: Record<string, number> = { search_loads_share: 0, dropped_pages: 0, blog_hygiene: 0, source_errors: sources };
  const metrics: Record<string, number> = { search_loads_share: -UNMEASURED, dropped_pages: UNMEASURED, blog_hygiene: UNMEASURED, source_errors: 0,
    search_loads_noindex: UNMEASURED, goal_visits_d7: -UNMEASURED, google_clicks_d7: -UNMEASURED, signups_goal_d28: -UNMEASURED };
  const rollsAt: Record<string, number> = {};
  const fail = (source: string, why: string, keys: string[]): void => {
    metrics.source_errors! += 1;
    flagged.push({ at, kind: "source_error", excerpt: `${source}: ${why}. Not measured this run, so ${keys.join(", ")} read the placeholder ${UNMEASURED}.` });
  };
  const loads = read.searchLoads;
  let searchLight: Light = { label: "page loads from search yesterday", value: "not measured", target: "at least half the usual day", color: "amber" };
  if (!loads || isErr(loads)) fail("Search-referred page loads (prod ClickHouse otel.vercel_requests_hourly via Grafana)", loads?.error ?? "no answer", ["search_loads_share", "search_loads_noindex"]);
  else {
    const day = searchLoads(loads);
    if (day.share === null) fail("Search-referred page loads (prod ClickHouse otel.vercel_requests_hourly)", `no ${SEARCH_BASE_DAYS} days in the ${SEARCH_LEVEL_DAYS} before ${loads.day} have a median above 0 search-referred page loads, so the Vercel drain or its rollup stopped`, ["search_loads_share", "search_loads_noindex"]);
    else {
      metrics.search_loads_share = day.share;
      metrics.search_loads_noindex = day.noindex;
      n.search_loads_share = day.total;
      rollsAt.search_loads_share = Date.parse(`${addDays(loads.day, 2)}T00:00:00+09:00`);
      searchLight = light(searchLight.label, day.loads, ">=", Math.ceil(day.usual / 2), " loads");
      flagged.push({ at, kind: "search_loads", excerpt: `Search-referred page loads on virev.ai on ${loads.day} (Seoul): ${day.loads} (Google ${day.google}, other engines ${day.loads - day.google}), ${day.share} of the usual day ${day.usual}, the highest ${SEARCH_BASE_DAYS}-day median of the ${SEARCH_LEVEL_DAYS} days before (${day.from}..${day.to}). Left out: ${day.noindex} loads with a search referer on noindex result pages (search_loads_noindex), which Google does not show.` });
    }
  }
  const traffic = read.traffic;
  if (!traffic || isErr(traffic)) fail("PostHog visits (virev_seo.traffic)", traffic?.error ?? "no answer", ["goal_visits_d7"]);
  else {
    const day = traffic.last_day;
    const seen = ["blog", "tools", "landing", "app", "bot", "internal"].reduce((sum, key) => sum + (Number(day[key]) || 0), 0);
    if (seen === 0) fail("PostHog visits (virev_seo.traffic)", `no session at all on virev.ai on ${day.date}, so PostHog events stopped arriving`, ["goal_visits_d7"]);
    else {
      const d7 = traffic.windows.d7!, d28 = traffic.windows.d28!;
      metrics.goal_visits_d7 = d7.per_day.goal ?? 0;
      const sources = Object.entries(d7.goal_by_source_per_day).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]).map(([key, value]) => `${key} ${value}`);
      flagged.push({ at, kind: "visits", excerpt: `Blog and tool visits a day: ${metrics.goal_visits_d7} over ${d7.start}..${d7.end}, ${d28.per_day.goal ?? 0} over ${d28.start}..${d28.end} (goal_visits_d28). 7-day sources a day: ${sources.join(", ")}. ${day.date}: ${day.goal} visits.` });
      const top = (traffic.top_goal_entries_d28 ?? []).slice(0, 5).map(entry => `${entry.path} ${entry.visits}`);
      if (top.length) flagged.push({ at, kind: "top_pages", excerpt: `Top blog and tool entry pages, 28 days: ${top.join(", ")}` });
    }
  }

  const gsc = read.gsc;
  const gscKeys = ["dropped_pages", "google_clicks_d7"];
  if (!gsc || isErr(gsc)) fail("Search Console (virev_seo.gsc)", gsc?.error ?? "no answer", gscKeys);
  else if (!gsc.last_final || !gsc.d7 || !gsc.pages) fail("Search Console (virev_seo.gsc)", `no final day in the 10 days before ${gsc.today}`, gscKeys);
  else if (daysBetween(gsc.last_final, gsc.today) > GSC_STALE_DAYS) fail("Search Console (virev_seo.gsc)", `the last final day is ${gsc.last_final}, ${daysBetween(gsc.last_final, gsc.today)} days before ${gsc.today}`, gscKeys);
  else {
    const { before, base, recent } = dropWindows(gsc.pages.end);
    const noindex = new Set(read.noindex ?? []);
    const fell = droppedPages(gsc.pages, noindex);
    const moved = gsc.queries ? movedPages(fell, gsc.pages, gsc.queries) : [];
    const dropped = fell.filter(page => !moved.some(move => move.page === page.page));
    const skipped = droppedPages(gsc.pages).filter(page => noindex.has(page.page));
    const left = (skipped.length ? ` Left out, since they answer robots noindex: ${skipped.map(page => `${page.page} ${page.baseDaily} to ${page.recentDaily}`).join(", ")}.` : "") +
      (moved.length ? ` Left out, since other virev.ai pages took the searches they lost: ${moved.map(move => `${move.page} lost ${move.lostDaily} a day, ${move.sibling ?? "others"} took ${move.takenDaily}`).join(", ")}.` : "");
    metrics.dropped_pages = dropped.length;
    n.dropped_pages = comparedPages(gsc.pages, noindex).length;
    flagged.push({ at, kind: "dropped_pages", excerpt: (dropped.length
      ? `Pages whose Google impressions a day fell under ${DROP_SHARE * 100}% (the lower of ${before.start}..${before.end} and ${base.start}..${base.end} against ${recent.start}..${recent.end}): ${dropped.map(page => `${page.page} ${page.baseDaily} to ${page.recentDaily}`).join(", ")}.`
      : `No page with a level of ${DROP_MIN_DAILY}+ Google impressions a day (the lower of ${before.start}..${before.end} and ${base.start}..${base.end}) fell under ${DROP_SHARE * 100}% of it over ${recent.start}..${recent.end}.`) + left });
    metrics.google_clicks_d7 = round(gsc.d7.clicks / 7, 1);
    const prior = gsc.d7_prior;
    flagged.push({ at, kind: "google", excerpt: `Google clicks ${gsc.d7.clicks} and impressions ${gsc.d7.impressions} over ${gsc.d7.start}..${gsc.d7.end}, average position ${gsc.d7.position}` +
      (prior ? `; the 7 days before: clicks ${prior.clicks}, impressions ${prior.impressions}` : "") + "." });
  }

  const signups = read.signups;
  if (!signups || isErr(signups)) fail("Sign-ups (Clerk and PostHog first touch, virev_seo.signups)", signups?.error ?? "no answer", ["signups_goal_d28"]);
  else if (signups.attribution !== "ok" || !signups.by_section) fail("Sign-up first touch (PostHog)", `attribution ${signups.attribution}: ${signups.attribution_error ?? ""}`, ["signups_goal_d28"]);
  else {
    const fromGoal = GOAL_SECTIONS.reduce((sum, section) => sum + (signups.by_section![section] ?? 0), 0);
    metrics.signups_goal_d28 = round(fromGoal / 28);
    flagged.push({ at, kind: "signups", excerpt: `Sign-ups in 28 days: ${signups.d28}, ${signups.matched} matched in PostHog, ${fromGoal} with a blog or tool first page. By first page: ${Object.entries(signups.by_section).map(([key, value]) => `${key} ${value}`).join(", ")}.` });
  }
  const win = read.window;
  if (win && isErr(win)) {
    metrics.source_errors! += 1;
    flagged.push({ at, kind: "source_error", excerpt: `Request indexing window (virev_seo.request_window): ${win.error}. Its state was not read this run.` });
  } else if (win) {
    const downMs = win.down_since ? at - win.down_since * 1000 : 0;
    if (downMs >= WINDOW_DOWN_MS) metrics.source_errors! += 1;
    flagged.push({ at, kind: downMs >= WINDOW_DOWN_MS ? "source_error" : "request_window", excerpt: win.down_since
      ? `Request indexing window: due for ${Math.round(downMs / 3_600_000)} h with no signed-in browser, since ${new Date(win.down_since * 1000).toISOString().slice(0, 16)}Z. The box Chrome has no live Google user and the Mac's Aside is closed or signed out. Google last took a request at ${win.last_accepted}, and ${win.pinned_left} pinned recrawl URLs wait. Sign a Google user of the property in to the box profile (auto-sns-agent scripts/seo/README.md, "seo window").`
      : `Request indexing window: Google last took a request at ${win.last_accepted}, and ${win.pinned_left} pinned recrawl URLs wait.` });
  }
  const ship = read.ship;
  if (!ship || isErr(ship)) fail(`Git (auto-sns-agent tip against origin/${BRANCH})`, ship?.error ?? "no answer", ["blog_hygiene"]);
  else {
    const late = unshippedBlogChanges(ship.commits, at);
    metrics.blog_hygiene = late.length;
    n.blog_hygiene! += ship.checked;
    flagged.push({ at, kind: "unshipped_blog_changes", excerpt: late.length
      ? `${late.length} of ${ship.commits.length} ${BLOG_PATH} commits on ${ship.tipRef} are not on origin/${BRANCH} after 24 h: ${late.slice(0, 10).map(commit => `${commit.sha.slice(0, 10)} ${hoursAgo(commit.committedAt, at)} h "${commit.subject.slice(0, 80)}"`).join(", ")}${late.length > 10 ? ", and more" : ""}.`
      : `${ship.commits.length} ${BLOG_PATH} commits on ${ship.tipRef} are not on origin/${BRANCH} yet, none older than 24 h.` });
  }
  const measured = (key: string): number | undefined => (metrics[key] === UNMEASURED ? undefined : metrics[key]);
  const lights = [
    searchLight,
    light("pages that lost their Google impressions", measured("dropped_pages"), "<=", 0, "", n.dropped_pages),
  ];
  return { lights, metrics, flagged, n, rollsAt };
}

type Git = (args: string[]) => Promise<string>;
const runGit = (repo: string): Git => args => new Promise((resolve, reject) => {
  execFile("git", args, { cwd: repo, encoding: "utf8", timeout: 60_000, maxBuffer: 64 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
    (error, stdout, stderr) => error ? reject(new Error(`git ${args[0]}: ${`${error.message} ${stderr}`.trim().slice(0, 300)}`)) : resolve(stdout));
});

/** Fetches GitHub's dev/sieun, then lists the apps/blog commits on the local dev/sieun tip (`TIP_REF`) that GitHub lacks. */
export async function readShip(git: Git): Promise<ShipRead> {
  await git(["fetch", "--quiet", "--no-tags", "origin", `+${TIP_REF}:${SHIPPED_REF}`]);
  const log = await git(["log", "--format=%H%x09%ct%x09%s", TIP_REF, `^${SHIPPED_REF}`, "--", BLOG_PATH]);
  const commits = log.split("\n").filter(Boolean).map(line => {
    const [sha, seconds, ...subject] = line.split("\t");
    return { sha: sha!, committedAt: Number(seconds) * 1000, subject: subject.join("\t") };
  });
  const checked = Number((await git(["rev-list", "--count", `--since=${SHIP_SAMPLE_DAYS}.days`, TIP_REF, "--", BLOG_PATH])).trim());
  return { tipRef: BRANCH, commits, checked };
}

/** Runs the reads in auto-sns-agent's SEO CLI project and parses the one JSON line it prints. */
export function readSources(repo: string): Promise<VisitsRead> {
  return new Promise((resolve, reject) => {
    // measured: visits printed 1,552,286 bytes on 11-09 once it carried 7,229 search rows, past execFile's 1 MiB default; 64 MiB is runGit's buffer.
    execFile("uv", ["run", "--project", "scripts/seo", "--frozen", "python", SOURCES_PY, "visits"], { cwd: repo, encoding: "utf8", maxBuffer: 64 << 20 },
      (error, stdout, stderr) => {
        if (error) { reject(new Error(`${error.message} ${stderr.trim()}`.trim())); return; }
        try { resolve(JSON.parse(stdout.trim().split("\n").at(-1)!) as VisitsRead); } catch (parseError) { reject(parseError); }
      });
  });
}

/** The pages among `pages` whose live HTML answers a robots noindex meta tag or X-Robots-Tag header. A page that fails to load stays counted. */
export async function readNoindex(pages: readonly string[], get: typeof fetch = fetch): Promise<string[]> {
  const answers = await Promise.all(pages.map(async page => {
    try {
      const response = await get(page, { redirect: "follow", signal: AbortSignal.timeout(15_000) });
      const header = response.headers.get("x-robots-tag") ?? "";
      const html = await response.text();
      const meta = /<meta[^>]+name=["']robots["'][^>]*content=["'][^"']*noindex/i.test(html);
      return /noindex/i.test(header) || meta ? page : undefined;
    } catch { return undefined; }
  }));
  return answers.filter((page): page is string => page !== undefined);
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("seo-search-visits: OUTPUT_FILE is not set\n"); process.exit(2); }
  const why = (error: unknown): string => error instanceof Error ? error.message : String(error);
  const now = Date.now();
  const [read, ship, searchLoads] = await Promise.all([
    readSources(REPO).catch((error: unknown): VisitsRead => {
      const failed = { error: `seo-sources.py visits failed: ${why(error)}` };
      return { traffic: failed, gsc: failed, signups: failed };
    }),
    readShip(runGit(REPO)).catch((error: unknown): Err => ({ error: why(error) })),
    readGrafanaAuth().then(auth => readSearchLoads(grafanaClient(fetch, auth, now, AbortSignal.timeout(SOURCE_DEADLINE_MS)), now))
      .catch((error: unknown): Err => ({ error: why(error) })),
  ]);
  const gscPages = !isErr(read.gsc) ? read.gsc?.pages : undefined;
  const noindex = gscPages ? await readNoindex(droppedPages(gscPages).map(page => page.page)) : [];
  await writeFile(output, JSON.stringify(visitsOutput({ ...read, ship, searchLoads, noindex }, Date.now()), null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
