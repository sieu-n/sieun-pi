import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { DutyMetric, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import { BASE } from "./apps-chat.ts";
import { DAY, type DsQuery, GRAFANA, HOUR, MINUTE, PG, PROM, REPO, UNMEASURED, grafanaClient, num, promInstant, promRange, readGrafanaAuth, round1, settle, sqlRows, unmeasuredFlag, utc } from "./estate-reads.ts";

/**
 * The Throughput goal achieved duty's helper for Crawler guy (`node --import tsx scripts/duties/throughput-goal.ts`). Code only, reads only.
 * It writes `{ lights, metrics, n, flagged }` to OUTPUT_FILE: the duty runner reads `lights`, and the duty's job reads the rest.
 * The owner, 10-22 (msg mvj491h5): "Crawler running -> Throughput goal achieved ( unified for all platform )". The duty moved from Crawler VP's
 * d9 to Crawler guy's d8 on 11-24 (owner, t9: "Yes, hand everything over so the crawler has one owner (my pick)"). The headline counts the
 * throughput goals prod misses, over every platform that has one, each read the way the crawler Throughput dashboard on obs.virev.ai reads it:
 * - Instagram house census reads (IG_HOUSE_READS_PER_MIN): ok census jobs with product = 0 in crawler.instagram_census_reads, a minute in the
 *   slowest rolling hour of the last 6 h outside prod deploys (DEPLOY_EXPR), the dashboard's "slowest hour, 6 h" stats. An ok census job is the
 *   unit the census price is per (COUNTED_BYTES). A product read (auto-sns-agent 2fb1ca110: a user's request, a Watchlist sweep or a brand crawl,
 *   and the post and post count jobs behind it) is paid work, so it is left out and shown as detail: on 11-24 the line counted every
 *   instagram_account_snapshots row, and the demo Watchlist's census reads, about 19.7 a minute, passed it with no house census at all.
 *   Instagram reads ClickHouse rows, because the dashboard's gauge crawler_v3_rate_controller_good_per_minute keeps its last value while the
 *   controller is down: on 10-22 it read 11,100 from 00:55 to 01:50Z while census finished 56,843 jobs in the 01:00Z hour;
 * - TikTok Shop products (TTS_PRODUCTS_PER_MIN): ok product rows a minute in the same slowest hour, with the share of live US products read in
 *   the last 7 days as detail. Only the house walker writes crawler.tiktok_shop_reads (auto-sns-agent platforms/tiktok_shop/analytics.py) and it
 *   binds no paid origin (control/paid_work.py), so every row is a house read;
 * - Meta Ads advertiser re-reads (META_WALKS_PER_MIN): advertiser walks finished a minute over 24 h (the crawler's crawler_v3_meta_ads_finished_1h
 *   gauge in prod Prometheus), with the walks due now, from a page sample of prod meta_ads_walks, and the days one pass over them takes as detail.
 *   Only the house scheduler's walks count there, since a paid live read ends LIVE and counts no finish (platforms/meta_ads/writer.py);
 * - Instagram re-reads (REFRESH_ITEM, owner 10-26: "1k+ every month, 10K+ every week" and "under 1k also monthly", at most 1% of read accounts
 *   with 10,000+ followers past 7 days and at most 1% of the rest past 30 days): a page sample of prod instagram_census (REFRESH_SAMPLE_PCT).
 * The re-read goal comes from Crawler guy's board at run time: its target, or the number in its title when it has none. The three lane lines
 * are each lane's share of the 250 GB GeoNode month (PLAN_MONTH_GB), and the census writer keeps its own line (WRITER_LAG_LINE). Platforms
 * Observability and Metrics", every panel of the crawler dashboards run the way Grafana draws it. His "Geonode mbps >=100mbps always" left on
 * 11-24: 100 Mbps every hour is about 32 TB a month, against the 250 GB GeoNode plan he bought that day ("i got 250GB plan. hook it up, and keep
 * monitoring"), whose use Search product, misc.'s d4 watches. The lines are floors, so lane_gb_jumps reads the upper side: a lane or product-read
 * caller whose wire GB in 24 h jumped past JUMP_RATIO times its 7-day median (owner, #1124-cost-management p52 and p54, 11-28).
 */

/**
 * The duty's lights, headline first: the label a person reads, the metric it shows and its target. The headline counts the goal rows
 * missed that no answer of the owner holds (`counts`). The three house lane rows read against Crawler guy's shares of the 250 GB plan, not the
 * owner's weekly goal, so they never count; while his t4 answer keeps a lane off they read held, as the two re-read rows do under his t3
 * answer. Each row's own number is a goal line of the output. The owner's 10-19 list names the next two ("nothing is backlogging", "Check the Observability and Metrics").
 */
const LIGHTS = [
  ["crawl goals missed, all platforms", "throughput_goals_missed", "<=", 0],
  ["Instagram queues backlogging", "ig_queues_growing_6h", "<=", 0],
  ["crawler dashboard panels blank", "crawler_panels_blank", "<=", 0],
  ["lanes over 2 times their week's GB", "lane_gb_jumps", "<=", 0],
] as const;
/** Each metric's target, as `report` settles it; the headline's miss stays live for a day (`windowMs`). */
export const TARGETS: DutyMetric[] = LIGHTS.map(([label, key, op, target]) => ({ key, label, op, target, ...key === "throughput_goals_missed" ? { windowMs: DAY } : {} }));

/**
 * The lights of a `report`: a number a source could not give holds UNMEASURED there and is amber "not measured" here, as is one read over
 * 0 things. The headline's value names how many goal rows it judged, such as "1 of 2", and the rows an answer of the owner holds: with no
 * miss it reads amber and names each answer, since a held goal is not met.
 */
export function lights(out: PrecheckOutput & { n: Record<string, number> }, rows: readonly GoalRow[]) {
  const holds = [...new Set(rows.flatMap(row => row.hold === undefined ? [] : [row.hold]))]
    .map((hold, index) => `${rows.filter(row => row.hold === hold).length}${index ? "" : " held"} by his ${hold.short}`);
  const held = holds.length;
  return LIGHTS.map(([label, key, op, target]) => {
    const one = light(label, Math.abs(out.metrics[key]!) >= UNMEASURED ? undefined : out.metrics[key], op, target, "", out.n[key]);
    if (key !== "throughput_goals_missed" || (one.color === "amber" && !held)) return one;
    const counted = one.color === "amber" ? "none judged" : `${one.value} of ${out.n[key]}`;
    if (!held) return { ...one, value: counted };
    return { ...one, value: `${counted}; ${holds.join(", ")}`, color: one.color === "red" ? "red" : "amber" };
  });
}
/**
 * The duty's agent, which the duty runner passes in DUTY_AGENT (apps/chat server/duty-run.ts); its board holds the re-read goal. The helper
 * types no agent id of its own (c281).
 */
export function dutyAgent(env: NodeJS.ProcessEnv = process.env): string {
  const agent = env.DUTY_AGENT;
  if (!agent) throw new Error("throughput-goal: DUTY_AGENT is not set; the duty runner sets it, and a run by hand passes DUTY_AGENT=<agent id>");
  return agent;
}
export const boardUrl = (agent: string): string => `${BASE}/api/agents/${agent}/board`;
const CH = "estate_ch_prod";
/**
 * Rows still in the ClickHouse writer's queue (about 1,000 records, 10-19 15:17Z) would count short, so the census failure window ends at the
 * last full hour 5 minutes ago and spans the 24 hours since the last daily run.
 */
export const SETTLE_MS = 5 * MINUTE;
export const CENSUS_HOURS = 24;
/**
 * The 250 GB GeoNode month the owner bought on 11-24 ("i got 250GB plan. hook it up, and keep monitoring"), split for the house lanes this duty
 * judges. measured: lane-pricing.html of 11-24 (wiki session 0717-price-every-crawl-lane-on-the-250-gb-geonode-plan-prod-and-s), prod and
 * staging crawler.proxy_wire_reads at the 11-01 to 11-09 pace, with three later corrections. Staging is about 13 GB a month after the Bing
 * one-warm-session change 7b4031931c and the media_refresh pause 247e77103a. Prod paid and upkeep reads are about 91 GB after the Bing cut and
 * the 7-day doc-ids sweep c637e1856c; that 91 GB still holds the demo Watchlist's 30 GB of Instagram walks and 24 GB of collab walks, and no
 * census read, because the pricing page counts the census lane as house with a paid part of 0. The demo Watchlist costs 93 to 101 GB a month
 * with its own engage, anon and census reads (brand-monitor-cost.html of Search product, misc., 11-24), so its 54 GB of walks leave the 91 GB
 * and its high end of 101 GB comes in once: 250 - 13 - (91 - 54) - 101 = 99 GB for the prod house lanes, the low end of 99 to 107. They ran
 * 65,354 GB a month, so every house lane keeps 99 / 65,354 of its old pace. The census ran 23,979 GB, TikTok Shop 4,010 GB and Meta Ads
 * 1,583 GB. The lines are a floor on each lane's share; d4 of Search product, misc. watches the month's total.
 */
export const PLAN_MONTH_GB = 250;
export const STAGING_MONTH_GB = 13;
export const PROD_PAID_MONTH_GB = 91;
export const WATCHLIST_MONTH_GB = 101;
export const WATCHLIST_WALKS_IN_PAID_GB = 54;
export const HOUSE_MONTH_GB = PLAN_MONTH_GB - STAGING_MONTH_GB - (PROD_PAID_MONTH_GB - WATCHLIST_WALKS_IN_PAID_GB) - WATCHLIST_MONTH_GB;
export const HOUSE_PACE_MONTH_GB = 65_354;
export const LANE_PACE_MONTH_GB = { instagram: 23_979, tiktokShop: 4_010, metaAds: 1_583 } as const;
/**
 * GeoNode bytes per unit each row counts: lane wire bytes over that window's units, times 1.1375, the counted bytes per wire byte the pricing
 * page uses (GEONODE_BYTES_PER_COUNTED). measured: census lane 2,061,163,775,511 wire bytes over 48,732,020 ok census jobs (11-06 08:49Z to
 * 11-09 08:48Z, crawler.instagram_census_reads, the metered span); tiktok-shop-crawler 974,336,591,132 over 12,764,044 ok product rows
 * (11-01 to 11-09 08:48Z, crawler.tiktok_shop_reads); meta_ads 16.40 GB a day over 1,321,516 advertiser walks finished a day
 * (crawler_v3_meta_ads_finished_1h over the 8 days to 11-09 08:00Z).
 */
export const COUNTED_BYTES = { instagram: 48_112, tiktokShop: 86_830, metaAds: 14_118 } as const;
export const MONTH_MINUTES = 30 * 24 * 60;
/** A lane's share of the plan in GB a month, and the units a minute that share buys. */
export const laneMonthGb = (lane: keyof typeof LANE_PACE_MONTH_GB): number =>
  (LANE_PACE_MONTH_GB[lane] * HOUSE_MONTH_GB) / HOUSE_PACE_MONTH_GB;
export const planRate = (lane: keyof typeof LANE_PACE_MONTH_GB): number => round1((laneMonthGb(lane) * 1e9) / COUNTED_BYTES[lane] / MONTH_MINUTES);
/** Instagram house census reads, TikTok Shop good products and Meta advertiser walks a minute that fit the plan: 17.5, 1.6 and 3.9. */
export const IG_HOUSE_READS_PER_MIN = planRate("instagram");
export const TTS_PRODUCTS_PER_MIN = planRate("tiktokShop");
export const META_WALKS_PER_MIN = planRate("metaAds");
/**
 * The owner's answers that hold goal rows: a held row reads amber with its reason and counts toward no miss. t3 pauses the Instagram re-reads
 * until he can buy an unlimited plan again, and t4 keeps the house lanes off on the 250 GB plan. A house row is held while crawl_gate.paid_only
 * stands and crawl_gate.house_lanes leaves its lane out (crawler_v3_control_value in prod Prometheus). Delete REREAD_HOLD when he says he bought
 * an unlimited plan again.
 */
export interface Hold { short: string; text: string }
export const REREAD_HOLD: Hold = { short: "t3 answer (re-reads paused)", text: "held by the owner's t3 answer (11-30, mx29prd9): \"i mean we are pausing it until we have enough money to repurchase the unlimited plans\"" };
export const HOUSE_HOLD: Hold = { short: "t4 answer (house crawling off)", text: "held by the owner's t4 answer (11-30, mx2dg95m): \"Keep house crawling off on the 250 GB plan\"" };
/** The house lane a goal row reads, as crawl_gate.house_lanes names it (auto-sns-agent apps/crawler-v3/src/control/paid_work.py HOUSE_LANES). */
export type HouseLane = "instagram_census" | "tiktok_shop" | "meta_ads";
const HOUSE_LANES: readonly HouseLane[] = ["instagram_census", "tiktok_shop", "meta_ads"];
/** The crawl gate from GATE_EXPR's series: paid_only, and each house lane house_lanes names (1 per named member, 0 per member left out). */
export function gateOf(series: readonly { labels: Record<string, string>; value: number }[]): { paidOnly: boolean; admitted: HouseLane[] } {
  const value = (key: string): number | undefined => series.find(one => one.labels.key === key)?.value;
  const paidOnly = value("crawl_gate.paid_only");
  if (paidOnly === undefined) throw new Error("crawler_v3_control_value has no prod crawl_gate.paid_only series");
  return { paidOnly: paidOnly === 1, admitted: HOUSE_LANES.filter(lane => value(`crawl_gate.house_lanes.${lane}`) === 1) };
}
export const GATE_EXPR = 'crawler_v3_control_value{key=~"crawl_gate[.](paid_only|house_lanes[.].+)"}';

/**
 * Crawler guy's re-read goal, Crawler VP's p683 before the hand-over (owner 10-26: "1k+ every month, 10K+ every week" and "under 1k also
 * monthly"): at most its target share of 10k+ accounts past 7 days, and of the rest past 30 days.
 */
export const REFRESH_ITEM = "p8";
/** The hold the goals read: p826's "held 6 h straight", and the same window on the dashboard's TikTok Shop stat. */
export const HOLD_MS = 6 * HOUR;
/**
 * The TikTok Shop row's detail: the share of live US products with an ok read in the last 7 days, p696's goal of 99.5% from 10-23 until the plan
 * line replaced it on 11-24. Live leaves out frontier rows TikTok answered gone (151,705 of 6,442,529 on 10-23), which cannot be indexed.
 * The numerator counts a product only while it is live now: an ok read in the 7 days and a last read that did not find it gone, the same rows
 * the live count keeps. measured: prod 2026-11-05 17:00Z, every key with an ok read read 6,726,933 against 6,715,478 live (100.17%), because
 * products read ok and then found gone that week counted; this form read 6,711,937 (99.947%), against 99.933% of a 2% frontier sample.
 */
export const TTS_WEEKLY_CH = "SELECT countIf(ok AND latest != 'gone') AS n FROM (SELECT key, max(outcome = 'ok') AS ok, argMaxIf(outcome, observed_at, last = 1) AS latest FROM crawler.tiktok_shop_reads WHERE kind = 'product' AND region = 'US' AND observed_at > now() - INTERVAL 7 DAY GROUP BY key)";
/** Live US products, the crawler API's exact count of non-gone product rows of tiktok_shop_frontier every 5 minutes, which the Throughput dashboard's
 * coverage panel reads too. measured: the same count run here on prod Postgres hit grafana_ro's 30 s statement_timeout at 08:00Z 11-04, so the headline went unmeasured. */
export const TTS_LIVE_EXPR = 'max(last_over_time(crawler_v3_tiktok_shop_live_products{world="prod", region="US"}[1h]))';
/**
 * A queue grew when its 15-minute mean now is over 6 h ago's by more than 10% and by more than about one minute of census intake, its lowest
 * point over 30 minutes rose past the same line, and its 6 h slope is up. On 10-19 at 15:17Z the m-backlogs read of 38 prod series found every
 * rise under 10% inside the queue's normal 24 h bursts, and census ran 450k to 490k reads an hour, about 8,000 a minute, so a smaller rise
 * (crawl.videos at 280 records, 15:33Z) is no backlog. The low point keeps a buffer that fills and drains with intake out: on 10-20 the search
 * sync profile outbox swung 6k to 38k within an hour at 13k census reads a minute, so its 07:30Z mean read 22k against 11k 6 h earlier while its
 * 30-minute low read 14k against 7.8k. Real backlogs rise at their low point too: census-pg at 04:00Z on 10-20 (103k against 0), crawl.videos
 * at 07:30Z on 10-20 (532k against 438k) and the profile outbox at 21:30Z on 10-19 (731k against 2.6k).
 * ig_queues_growing_6h's `lastEventAt` is this run whenever it is above 0: each run reads every queue's mean, low and slope again at its own
 * time, so a counted queue grows now and drops out the run it stops. It is an open count, like seo-new-articles' new_unindexed_3d, and no
 * old event waits in it to leave a window. A failed queue read counts as unmeasured, and it failed at this run too. A count of 0 gives none.
 */
export const GROW_SHARE = 0.1;
export const GROW_MIN = 8_000;
/**
 * A queue with a wait gauge grew only when its oldest write also waits longer than this, in seconds. The search sync outbox holds the rows a
 * search backfill stages in its own lane (auto-sns-agent apps/crawler-v3 src/catalog/search_outbox.py BACKFILL_DUE), which the drain takes only
 * when no write is due, so a running backfill swells the outbox without holding a write. On 10-20 at 16:15Z the profile outbox held 359,538
 * rows, 328,299 of them the profile restage's backfill lane, while its oldest write waited 76 s. The number is the line of the repo's alert
 * crawler-prod-search-sync-backlog (apps/infra/metal/config/obs/grafana/alerting/crawler-health.yaml). Over 48 h of 30-minute points to 10-20
 * 16:00Z the profile outbox's oldest wait read 61 to 513 s outside its backlogs and 1,262 to 7,705 s inside them (10-18 16:00Z to 21:30Z,
 * 10-19 18:00Z to 10-20 01:00Z).
 */
export const WAIT_LINE_S = 300;
/**
 * A queue also backlogs while its 30-minute low stands over this many records, whether it grows or not (p827, "Instagram queues over 80k").
 * Growth alone read 0 on 10-22 while media.fetch/image-worker held 5.5M to 7.8M records and fell only because Kafka retention drops what the
 * media workers never read (p827's note). Over the 3 days to 10-22 07:20Z the largest 30-minute low of a group that held no backlog was 66,844
 * (instagram-census-ch) and 51,376 (instagram-census-crawl), while every backlog in those days stood far over it (census-pg 502k, crawl.posts
 * 387k, crawl.profiles 411k, crawl.videos 3.7M), and the smallest one measured, census-pg on 10-20 at 04:00Z, was 103k. A search sync
 * outbox over it whose oldest write waits under WAIT_LINE_S is a backfill, as above, and does not count.
 */
export const QUEUE_LINE = 80_000;
/**
 * Kafka topics that are capped buffers: a group's lag on one counts only when the topic's fullest partition passes this many bytes, which means
 * Kafka is not deleting at its cap. instagram.crawl_counts (crawler-v3 bus/topics/instagram.py) holds census post-count jobs that run only on idle
 * census slots, so it fills by design, and past 1 GiB a partition (bus/tuning.py TOPIC_RETENTION_BYTES) or 7 days Kafka drops the oldest jobs and
 * each dropped account queues its job again at its next census read. The line is the 9/8 of the cap a partition holds before its closed segments go.
 */
// measured: prod 11-04 20:3xZ, crawl_counts census-crawl lag 4.18M of 5.19M retained in a 34.3 MB fullest partition (about 158 B a job on disk, so the cap holds over 150M jobs, not 63M at 405 B); instagram.observed peaked at 9.66 GB on its 8 GiB cap (9/8)
export const CAPPED_TOPICS: Readonly<Record<string, number>> = { "instagram.crawl_counts": (9 / 8) * 1024 ** 3 };
const cappedTopic = (q: Queue): string | undefined => {
  const topic = q.family === "kafka lag" ? q.name.split("/")[0] : undefined;
  return topic !== undefined && topic in CAPPED_TOPICS ? topic : undefined;
};

/**
 * The census Postgres writer's worst lag over 24 h, read only in the 5-minute slots where census reads, house and paid, run at the Instagram line or more and no
 * deploy holds prod (p895, closed 10-23 on 2,613 records at most from 10-22 18:45Z to 00:44Z, against its line of 5,000). A slower census leaves
 * the writer idle, so its lag says nothing there; on 10-22 the lag passed 5,000 on 36 of 130 minutes from 06:00 to 08:00Z at 10,900 ok a minute,
 * while the lane scaler had stopped with 16 writers. The lag is crawler_v3_bus_group_lag_records of instagram-census-pg, its most in each slot. It is
 * one goal row of the headline (writerLagRow), so the duty keeps its headline and 2 supporting metrics (c75).
 * The headline's `lastEventAt` is the newest slot that keeps a missed row missed, when every missed row reads a trailing window's worst slot (this
 * row). Before it the p895 miss carried no time over 21 d9 runs to 10-27
 * 00:25Z, so a miss that only waits for old slots to leave the 24 h read the same as one that new slots keep raising.
 */
export const WRITER_LAG_MS = 24 * HOUR;
export const WRITER_LAG_LINE = 5_000;
export const WRITER_LAG_EXPR = 'max(max_over_time(crawler_v3_bus_group_lag_records{world="prod",group="instagram-census-pg"}[5m]))';

/**
 * The upper side, which the floors above never read (owner, #1124-cost-management p52 and p54 on 11-28: "this is precisely why we define these
 * monitoring & alerts: 이런 문제를 surface하고 고치기"). A group is a prod crawl lane of crawler.proxy_wire_reads or a product-read caller of
 * product.usage_events (an org and its action, every action that booked wire bytes), and it jumps when its wire GB in the 24 h passes
 * JUMP_RATIO times its median over the 7 windows of 24 h before and adds JUMP_FLOOR_GB or more. A window with no read is a stop, such as the
 * GeoNode lapse of 11-09 to 11-23, not a baseline, so the median skips it, and a group with no read in the 7 days reads against 0.
 * measured: replay of the 21 d8 run times from 11-24 22:47Z to 11-28 10:31Z (19 stored runs and the 2 daily runs before them), and of every
 * hour from 11-25 23:00Z with baselines from after the 11-23 23:00Z restart. A group of 0.3 GB or more in a normal 24 h read at most 1.18x its
 * median (org_3KGSzGiH5JHPkMcDcrlaHTG0BUz crawl_read, 11-27 03:00Z), while the jumps read 2.41x and up on the api lane in the 11-25 21:00 to
 * 23:00Z websearch burst, and new callers against 0 for org_duty_parity_websearch (1.2 GB) and CRM's org_virev_gtm_outreach job reads from
 * 11-27 (1.0 to 2.9 GB). The 11-24 07:00 to 09:00Z census burst (7.4 GB) came on a lane with no read before it, and the demo Watchlist's first
 * sweep after the lapse read 5.8 GB on 11-25 against 1 MB.
 */
export const JUMP_RATIO = 2;
/**
 * measured: the 11-26 split of the GeoNode month (steady reads 205 to 272 MB an hour) left 0.7 to 1.5 GB a day for one-off reads, so a jump
 * that adds under 0.7 GB fits inside it. In the replay it keeps out the health probe org (0.24 GB) and the render-engine lane (0.13 GB).
 */
export const JUMP_FLOOR_GB = 0.7;
export const JUMP_DAYS = 7;

/**
 * `runs` disjoint [first, past) page runs that together hold `percent` of `pages`: the table split into `runs` equal stretches with one run at a
 * random place in each, so the sample spans the whole table. Empty when the table is too small to split.
 */
export function pageRuns(pages: number, percent: number, runs: number, random: () => number = Math.random): [number, number][] {
  const per = Math.floor(Math.ceil((pages * percent) / 100) / runs);
  const stretch = Math.floor(pages / runs);
  if (per < 1 || stretch < per) return [];
  return Array.from({ length: runs }, (_, index): [number, number] => {
    const first = index * stretch + Math.floor(random() * (stretch - per + 1));
    return [first, first + per];
  });
}
/** SELECT `columns` FROM `table` over the page runs, each a TID range scan. */
export const pageRunsSql = (table: string, columns: string, runs: readonly [number, number][]): string =>
  runs.map(([first, past]) => `SELECT ${columns} FROM ${table} WHERE ctid >= '(${first},0)'::tid AND ctid < '(${past},0)'::tid`).join("\n  UNION ALL ");
/**
 * The refresh age of read Instagram accounts (p683, owner 10-26: "1k+ every month, 10K+ every week", "under 1k also monthly"), from a page sample of
 * instagram_census: REFRESH_SAMPLE_PCT of its pages read as REFRESH_SAMPLE_RUNS runs of whole pages, like the Meta Ads due count (pageRuns).
 * measured: TABLESAMPLE SYSTEM's random pages hit grafana_ro's 30 s statement_timeout at 1% on 10-20, at three 0.1% seeds in the 07:05Z run of 10-29,
 * and at 0.05% seeds read one after another in the 16:02Z run, which spent 180 s on six of them; 64 id-range windows of 0.02% timed out too at
 * 16:5xZ, since rows with near ids sit on scattered pages (2,570 rows in 8.1 s). grafana_ro reads ctid there since the metal box owner's grant
 * at 17:1xZ (auto-sns-agent 38fc80e86). At 17:2xZ 0.2% as 64 runs answered in 4.9, 7.0 and 8.8 s and held about 415,000 read rows and 18,000 to
 * 20,500 10k+ rows each, more than the three 0.05% seeds it replaces (300,000 and 13,800); 0.05% took 2.4 s and 0.1% 4.4 s.
 * A GONE row is an account Instagram no longer serves (the two-surface rule, auto-sns-agent census crawl.py), so it is left out.
 */
export const REFRESH_SAMPLE_PCT = 0.2;
export const REFRESH_SAMPLE_RUNS = 64;
/**
 * measured: on 11-02 the 64 runs read as one statement hit the 30 s statement_timeout at 22:47Z with prod Postgres at load 400 to 700, and
 * at 22:5xZ the same 0.2% read as 8 statements of 8 runs answered in 5.1 to 9.6 s each, so each statement stays under the timeout.
 */
export const REFRESH_SAMPLE_CHUNKS = 8;
/**
 * Independent page samples pooled into the p683 shares, each its own pageRuns draw. measured: five 0.2% draws taken at one moment at 10:5xZ 11-04
 * read the 10k+ weekly slip at 18.1, 22.8, 23.6, 21.1 and 26.1%, so one draw swung about 4 points and the 10:41Z 26.2% against 21.5% at 08:05Z
 * read as a rise that was mostly noise; three draws pooled read 21.7% (13,616 of 62,803 10k+ rows). The draws run side by side, each draw's
 * statements one after another, so the step takes about one draw's time.
 */
export const REFRESH_SAMPLE_DRAWS = 3;
export const REFRESH_PAGES_SQL = "SELECT pg_relation_size('instagram_census') / current_setting('block_size')::bigint AS pages";
/** The weekly tier's floor (owner 10-26, "10K+ every week"), as the census reads it: no follower count reads as 0 (auto-sns-agent census policy.cadence). */
export const WEEKLY_MIN_FOLLOWERS = 10_000;
const BIG = `coalesce(followers, 0) >= ${WEEKLY_MIN_FOLLOWERS}`;
export const refreshSql = (runs: readonly [number, number][]): string => `SELECT
  count(*) FILTER (WHERE last_ok_at IS NOT NULL AND state <> 'gone') AS read,
  count(*) FILTER (WHERE last_ok_at IS NOT NULL AND state <> 'gone' AND ${BIG}) AS "readBig",
  count(*) FILTER (WHERE last_ok_at < now() - interval '7 days' AND state <> 'gone' AND ${BIG}) AS "past7Big",
  count(*) FILTER (WHERE last_ok_at < now() - interval '30 days' AND state <> 'gone' AND NOT ${BIG}) AS "past30Rest"
FROM (${pageRunsSql("instagram_census", "last_ok_at, state, followers", runs)}) AS sampled`;
export interface RefreshSample { read: number; readBig: number; past7Big: number; past30Rest: number }
export interface RefreshShares { big7Pct: number | null; rest30Pct: number | null; sum: RefreshSample }
/** Sums the samples; null when none answered, so the metrics stay unmeasured instead of reading 0%. A tier with no sampled row reads null. */
export function refreshShares(samples: readonly RefreshSample[]): RefreshShares | null {
  const sum = samples.reduce((acc, s) => ({ read: acc.read + s.read, readBig: acc.readBig + s.readBig,
    past7Big: acc.past7Big + s.past7Big, past30Rest: acc.past30Rest + s.past30Rest }), { read: 0, readBig: 0, past7Big: 0, past30Rest: 0 });
  if (!sum.read) return null;
  const pct = (n: number, of: number): number | null => (of ? Math.round((100_000 * n) / of) / 1000 : null);
  return { big7Pct: pct(sum.past7Big, sum.readBig), rest30Pct: pct(sum.past30Rest, sum.read - sum.readBig), sum };
}

/**
 * The Instagram pipeline queues: Kafka consumer lag, dead letters, search sync outbox and Redis stream lag. The search sync outbox counts its
 * live rows only, the gauge crawler_v3_search_sync_outbox_live_rows, because the backfill lane is planned work that drains in spare passes
 * (Crawler VP 11-03, owner ruling c188). Prod serves it from 2026-11-03 10:40Z (crawler-v3 0e4cf2812c), so its 6 h slope reads whole from 16:40Z.
 */
export const QUEUES: { family: string; expr: string; by: string[]; wait?: string }[] = [
  { family: "kafka lag", by: ["topic", "group"], expr: 'max by (topic, group) (crawler_v3_bus_group_lag_records{world="prod",topic=~"instagram.*|media.fetch|crawl_profile.instagram|crawl[.](profiles|posts|related_profiles|videos)"})' },
  { family: "dead letters", by: ["topic"], expr: 'max by (topic) (crawler_v3_bus_topic_retained_records{world="prod",topic=~"(instagram.*|media.fetch|crawl_profile.instagram|crawl[.].*)[.]dlq"})' },
  { family: "search sync outbox", by: ["kind"], expr: 'max by (kind) (crawler_v3_search_sync_outbox_live_rows{world="prod",kind=~"profile|content"})',
    wait: 'max by (kind) (crawler_v3_search_sync_outbox_oldest_age_seconds{world="prod",kind=~"profile|content"})' },
  { family: "redis stream lag", by: ["stream", "group"], expr: "max by (stream, group) (crawler_v3_stream_group_lag)" },
];

/**
 * The crawler dashboards the owner opens: the "Crawler and data" folder's dashboards tagged for the crawler owner whose variables all hold a
 * set value. That leaves out the Engage fleet (owner:crawler-engage, the Engage chat's) and the profile and live trace lookups, whose query
 * variables wait for a key the owner types. On 10-19 at 15:55Z it picked 6 dashboards with 124 queried panels.
 * The boards come from auto-sns-agent at the obs release obs.virev.ai serves, the source apps/infra/grafana/panel_health.py reads, because
 * the Agents org reader's org "Agents (read-only)" holds no dashboards: after sieun-pi ebc3b3ee moved this read to that token, Grafana search
 * answered [] and the 11-03 21:11Z run read 0 blank of 0 panels.
 */
export const DASHBOARD_FOLDER = "Crawler and data";
export const DASHBOARD_TAGS: readonly string[] = ["owner:crawler", "owner:crawler-v3"];

export type GrafanaApi = (path: string, body?: unknown) => Promise<unknown>;
export interface PanelTarget { refId?: string; hide?: boolean; datasource?: { type?: string; uid?: string } | null; [field: string]: unknown }
export interface DashPanel { id?: number; type?: string; title?: string; timeFrom?: string; datasource?: PanelTarget["datasource"]; targets?: PanelTarget[]; panels?: DashPanel[] }
export interface Dashboard { uid: string; title: string; tags?: string[]; time?: { from?: string; to?: string }; panels?: DashPanel[];
  templating?: { list?: { name: string; type?: string; current?: { value?: unknown; text?: unknown } }[] } }
export interface PanelRead { dashboard: string; title: string; state: "ok" | "no data" | "error"; detail: string }

/** Every non-row panel, with the panels folded inside a collapsed row. */
export const leafPanels = (panels: readonly DashPanel[] = []): DashPanel[] =>
  panels.flatMap(panel => panel.type === "row" ? leafPanels(panel.panels) : [panel]);

/**
 * Fills ${name}, ${name:format} and $name with the variable's set value, quoted for the sqlstring, singlequote and doublequote formats.
 * ${name:text} reads the shown text, kept under "name:text": the Crawler · Sources and Daily brand pipe panels pick estate_pg_${env:text},
 * whose env value is a Prometheus uid and whose text is prod or stg, and read 26 panels as "Data source not found" on 10-22 13:32Z.
 */
export function interpolate(text: string, vars: ReadonlyMap<string, string>): string {
  const format = (value: string, as: string | undefined): string =>
    as === "sqlstring" || as === "singlequote" ? `'${value.replaceAll("'", "''")}'` : as === "doublequote" ? `"${value}"` : value;
  return text.replace(/\$\{(\w+)(?::(\w+))?\}|\$(\w+)\b/g, (whole, braced: string | undefined, as: string | undefined, bare: string | undefined) => {
    const value = (as === "text" ? vars.get(`${braced}:text`) : undefined) ?? vars.get(braced ?? bare ?? "");
    return value === undefined ? whole : format(value, as);
  });
}

/** A datasource whose uid names a variable, like estate_pg_${env:text}, filled the way Grafana fills it before it picks the source. */
const withUid = <T extends { uid?: string } | null | undefined>(ref: T, vars: ReadonlyMap<string, string>): T =>
  ref?.uid === undefined ? ref : { ...ref, uid: interpolate(ref.uid, vars) };

/** The ds/query body a panel sends: its shown targets, plus the hidden ones when a server-side expression reads them. */
export function panelQueries(panel: DashPanel, vars: ReadonlyMap<string, string>): { queries: Record<string, unknown>[]; shown: string[] } {
  const targets = panel.targets ?? [];
  const expression = targets.some(target => target.datasource?.type === "__expr__");
  const fill = (value: unknown): unknown => typeof value === "string" ? interpolate(value, vars) : value;
  const queries = targets.filter(target => expression || !target.hide).map(target => ({
    ...Object.fromEntries(Object.entries(target).map(([key, value]) => [key, fill(value)])),
    // measured: 1 minute is the finest step on these dashboards, and a 6 h range at it is 360 points, inside Prometheus's 11,000-point limit.
    refId: target.refId ?? "A", datasource: withUid(target.datasource ?? panel.datasource, vars), intervalMs: MINUTE,
  }));
  return { queries, shown: targets.filter(target => !target.hide).map(target => target.refId ?? "A") };
}

interface QueryAnswer { results?: Record<string, { error?: string; frames?: { data?: { values?: unknown[][] } }[] }>; message?: string }
/** A panel is ok when one shown query returns a value, an error when one fails, and No data when all return nothing. */
export function panelState(answer: QueryAnswer | null, shown: readonly string[]): Pick<PanelRead, "state" | "detail"> {
  let empty = 0;
  for (const refId of shown) {
    const result = answer?.results?.[refId];
    if (!result || result.error) return { state: "error", detail: String(result?.error ?? answer?.message ?? `no answer for ${refId}`) };
    if (!(result.frames ?? []).some(frame => (frame.data?.values ?? []).some((column, index, columns) =>
      (index > 0 || columns.length === 1) && column.some(cell => cell !== null && cell !== undefined)))) empty++;
  }
  return empty === shown.length ? { state: "no data", detail: "" } : { state: "ok", detail: "" };
}

/** The provider file that puts each board file in its Grafana folder, and where its paths point in the repo. */
export const PROVIDERS = "apps/infra/metal/config/obs/grafana/dashboards/estate.yaml";
const SERVED_DIR = "/var/lib/grafana/dashboards/";
const BOARDS_DIR = "apps/infra/grafana/dashboards/";
export const OBS_RELEASE_EXPR = 'virev_release_current_info{tier="obs"}';
const OBS_HOST = process.env.METAL_SSH_HOST || "us-metal01";

/** The repo paths of the board files the provider file puts in `folder`. */
export function folderFiles(providers: string, folder: string): string[] {
  const field = (block: string, name: string): string | undefined => new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, "m").exec(block)?.[1]?.replace(/^(["'])(.*)\1$/, "$2");
  return providers.split(/^- /m).flatMap(block => {
    const path = field(block, "path");
    return field(block, "folder") === folder && path?.startsWith(SERVED_DIR) ? [BOARDS_DIR + path.slice(SERVED_DIR.length)] : [];
  });
}

/** The boards in `folder`, read through `show` (a repo path to its text). */
export async function folderBoards(show: (path: string) => Promise<string>, folder: string): Promise<Dashboard[]> {
  return Promise.all(folderFiles(await show(PROVIDERS), folder).map(async path => JSON.parse(await show(path)) as Dashboard));
}

/** The sha obs.virev.ai serves (virev_release_current_info, written from /srv/obs/current on us-metal01 every 30 s); throws unless one sha. */
export async function servedObsRev(query: DsQuery): Promise<string> {
  const revisions = [...new Set((await promInstant(query, PROM.prod, OBS_RELEASE_EXPR)).map(series => series.labels.revision))];
  if (revisions.length === 1 && /^[0-9a-f]{40}$/.test(revisions[0] ?? "")) return revisions[0]!;
  throw new Error(`${OBS_RELEASE_EXPR} names ${revisions.join(", ") || "no release"}`);
}

/**
 * A reader of auto-sns-agent files at `rev`, fetching it from origin when the checkout lacks it. When origin answers
 * "not our ref", it reads the files from the release us-metal01 installed for `rev`, as deploy-obs.mjs servedRef does:
 * on 11-03 obs served 8d477d2bfc and then 4e3ee75b4b, release commits no origin branch holds, and the dashboards read failed.
 */
export async function repoAt(rev: string): Promise<(path: string) => Promise<string>> {
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: REPO, maxBuffer: 64 * 1024 * 1024 });
  const local = await git("cat-file", "-e", `${rev}^{commit}`).then(() => true, () => git("fetch", "-q", "origin", rev).then(() => true, () => false));
  if (local) return async path => (await git("show", `${rev}:${path}`)).stdout;
  return async path => (await promisify(execFile)("ssh", ["-o", "BatchMode=yes", OBS_HOST, "cat", `/srv/obs/releases/${rev}/${path}`], { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/** Runs every panel of the owner's crawler dashboards the way Grafana draws it, over the dashboard's own time range. */
export async function readPanels(boards: readonly Dashboard[], api: GrafanaApi): Promise<PanelRead[]> {
  const picked = boards.filter(dash => dash.tags?.some(tag => DASHBOARD_TAGS.includes(tag)) && !(dash.templating?.list ?? []).some(v => v.type === "query"));
  if (!picked.length) throw new Error(`no ${DASHBOARD_TAGS.join(" or ")} dashboard without query variables among ${boards.length} in ${DASHBOARD_FOLDER}`);
  const reads: PanelRead[] = [];
  for (const dash of picked) {
    const variables = dash.templating?.list ?? [];
    const first = (cell: unknown): string => String(Array.isArray(cell) ? cell[0] ?? "" : cell ?? "");
    const vars = new Map(variables.flatMap(v => [[v.name, first(v.current?.value)], ...(v.current?.text === undefined ? [] : [[`${v.name}:text`, first(v.current.text)]])] as [string, string][]));
    const range = { from: dash.time?.from ?? "now-6h", to: dash.time?.to ?? "now" };
    reads.push(...await Promise.all(leafPanels(dash.panels).filter(panel => panel.targets?.length).map(async panel => {
      const { queries, shown } = panelQueries(panel, vars);
      // A panel's relative time (timeFrom, such as 7d) replaces the board's range, as Grafana draws it: the 11-13 d9 read the three 7-day Throughput panels over 24 h.
      const answer = await api("/api/ds/query", { queries, ...range, ...(panel.timeFrom ? { from: `now-${panel.timeFrom}` } : {}) }).catch((error: unknown) => ({ message: error instanceof Error ? error.message : String(error) }));
      return { dashboard: dash.title, title: panel.title ?? `panel ${panel.id}`, ...panelState(answer as QueryAnswer, shown) };
    })));
  }
  if (!reads.length) throw new Error(`the ${picked.length} crawler dashboards hold no queried panel`);
  return reads;
}

export function grafanaApi(fetcher: typeof fetch, auth: string, signal: AbortSignal): GrafanaApi {
  return async (path, body) => {
    const response = await fetcher(`${GRAFANA}${path}`, { method: body === undefined ? "GET" : "POST", signal,
      headers: { authorization: auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const parsed: unknown = await response.json().catch(() => null);
    if (!response.ok && path !== "/api/ds/query") throw new Error(`Grafana ${path} HTTP ${response.status}`);
    return parsed;
  };
}

export interface Queue { family: string; name: string; now: number; ago6h: number | null; slope6h: number | null; low?: number | null; low6h?: number | null; wait?: number | null;
  /** A capped Kafka topic's fullest partition in bytes, null when the gauge answered none (CAPPED_TOPICS). */
  bytes?: number | null }
/** Census jobs over the census window, the ones that ended blocked or failed, and their tries and ok tries. */
export interface CensusWindow { jobs: number; bad: number; att: number; okAtt: number }
/** Prod Meta advertiser walks idle and due now, and advertiser walks finished in the last 24 h. */
export interface MetaWalks { due: number; finished24h: number }
/** A crawl with no goal on the board: good results a minute in the slowest full hour of the last 6 h (0 when an hour had none) and the 24 h average. */
export interface OtherRate { kind: string; slowest6h: number; average24h: number }
export interface BoardItem { id: string; text?: string; status?: string; target?: { target?: number; unit?: string } | null; children?: BoardItem[] }
export interface ThroughputData {
  now: number; errors: { source: string; message: string }[];
  /** Instagram profile slots and census-pg writer lag slots over WRITER_LAG_MS, and the deploy slots over the same span. */
  igSlots24h?: Slot[]; writerLag?: Slot[]; deploys24h?: number[];
  board?: BoardItem[]; igSlowest?: number | null; igLast30?: number;
  /** Paid product census reads a minute over the 6 h hold, which the Instagram row leaves out. */
  igPaid?: number; ttsSlowest?: number | null; ttsWeekly?: { read: number; live: number }; deployMinutes?: number; meta?: MetaWalks; refresh?: RefreshSample[];
  censusFrom: number; censusTo: number; census?: CensusWindow; queues?: Queue[]; panels?: PanelRead[]; others?: OtherRate[];
  /** Prod's deploy lock in seconds, its most in the 5 minutes up to this run, the slot the panel read falls in. */
  panelDeployLock?: number;
  /** crawl_gate.paid_only, and the house lanes crawl_gate.house_lanes admits; absent when the read failed, which holds no house row. */
  gate?: { paidOnly: boolean; admitted: HouseLane[] };
  /** Wire bytes per lane and product-read caller over the JUMP_DAYS + 1 windows of 24 h, for lane_gb_jumps; absent when either read failed. */
  groupDays?: GroupDay[];
}

/** Where a goal number came from: the board item's target, the number in its title when it has no target, or this duty's own line. */
export type GoalSource = "target" | "title" | "duty";
/**
 * One throughput goal read against prod. A null value or goal means its read failed, which leaves the headline unmeasured. `item` is the board
 * item whose goal the row reads, absent for a goal on this duty's own line.
 */
export interface GoalRow {
  platform: string; item?: string; value: number | null; goal: number | null; op: ">=" | "<="; source: GoalSource | null;
  /** Printed after the value, like "%"; and what the value counts, like "good a minute in the slowest hour of the last 6 h". */
  unit: string; reads: string; extra?: string | undefined;
  /** For a row that reads the worst slot of a trailing window, the start of the newest slot that keeps it missed (`PrecheckOutput.lastEventAt`). */
  lastEventAt?: number;
  /** The trailing window that `lastEventAt` waits to leave (`PrecheckOutput.windowMs`). */
  windowMs?: number;
  /** The house lane the row reads. Its line is Crawler guy's share of the 250 GB plan, not the owner's goal, so it never counts as a miss. */
  lane?: HouseLane;
  /** The owner's answer that holds the row (REREAD_HOLD, HOUSE_HOLD). */
  hold?: Hold;
}
/** Whether a row counts toward the headline: an owner goal or a backlog line that no answer of his holds. */
export const counts = (row: GoalRow): boolean => row.lane === undefined && row.hold === undefined;
export const missed = (row: GoalRow): boolean => row.value === null || row.goal === null || (row.op === ">=" ? row.value < row.goal : row.value > row.goal);

export function findItem(items: readonly BoardItem[] | undefined, id: string): BoardItem | null {
  for (const item of items ?? []) {
    if (item.id === id) return item;
    const inner = findItem(item.children, id);
    if (inner) return inner;
  }
  return null;
}

/** An item's goal number: its target, else the first number of three or more digits in its title, like p696's "to 2,000 now". */
export function boardGoal(items: readonly BoardItem[] | undefined, id: string): { goal: number; source: GoalSource } | null {
  const item = findItem(items, id);
  if (!item) return null;
  if (typeof item.target?.target === "number" && Number.isFinite(item.target.target)) return { goal: item.target.target, source: "target" };
  const titled = /\b\d{1,3}(?:,\d{3})+\b|\b\d{3,}\b/.exec(item.text ?? "")?.[0];
  return titled ? { goal: Number(titled.replaceAll(",", "")), source: "title" } : null;
}

const ms = (t: number): string => `fromUnixTimestamp64Milli(toInt64(${Math.round(t)}), 'UTC')`;

const rose = (now: number, then: number): boolean => now - then > Math.max(GROW_MIN, GROW_SHARE * then);
const waits = (q: Queue): boolean => q.wait == null || q.wait > WAIT_LINE_S;
export const grew = (q: Queue): boolean =>
  q.ago6h !== null && q.slope6h !== null && q.slope6h > 0 && rose(q.now, q.ago6h) && (q.low == null || q.low6h == null || rose(q.low, q.low6h)) && waits(q);
export const standing = (q: Queue): boolean => (q.low ?? q.now) > QUEUE_LINE && waits(q);
const overCap = (q: Queue, topic: string): boolean => q.bytes == null || q.bytes > CAPPED_TOPICS[topic]!;
export const backlogged = (q: Queue): boolean => {
  const topic = cappedTopic(q);
  return topic ? overCap(q, topic) : standing(q) || grew(q);
};

const count = (n: number): string => n >= 1e6 ? `${round1(n / 1e6)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : String(Math.round(n));

const LONG = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
/** A rate or share for a line: whole numbers from 100 up, one decimal under it, and shares to three decimals. */
const fmt = (n: number, unit = ""): string => `${unit === "%" ? LONG.format(n) : LONG.format(n >= 100 ? Math.round(n) : round1(n))}${unit}`;

export function goalLine(row: GoalRow): string {
  const value = row.value === null ? "not read" : fmt(row.value, row.unit);
  const goal = row.goal === null ? "no goal number on the board item" : `${row.op === ">=" ? "at least" : "at most"} ${fmt(row.goal, row.unit)}`;
  const source = row.source === "title" ? ", from its title since it has no target" : "";
  const verdict = row.hold ? `Not counted, ${row.hold.text}` : row.value === null || row.goal === null ? "Unmeasured" : `${missed(row) ? "Missed" : "Met"}${row.lane ? ", reported against Crawler guy's lane share of the 250 GB plan and not counted" : ""}`;
  return `${row.platform}${row.item ? ` (${row.item})` : ""}: ${value} ${row.reads}, against ${goal}${source}${row.extra ? ` ${row.extra}` : ""}. ${verdict}.`;
}

/** Every throughput goal, read against prod. A platform joins by a row here, with its goal on the board or on this duty's own line. */
export function goalRows(d: ThroughputData): GoalRow[] {
  const refreshGoal = (d.board ? boardGoal(d.board, REFRESH_ITEM) : null) ?? { goal: null, source: null };
  const shares = d.refresh ? refreshShares(d.refresh) : null;
  const window = `in the slowest hour of the last ${HOLD_MS / HOUR} h${d.deployMinutes ? ` outside ${d.deployMinutes} min of prod deploys` : ""}`;
  const house = (lane: HouseLane) => ({ lane, ...d.gate?.paidOnly && !d.gate.admitted.includes(lane) ? { hold: HOUSE_HOLD } : {} });
  return [
    { ...house("instagram_census"), platform: "Instagram house census reads", value: d.igSlowest ?? null, op: ">=", goal: IG_HOUSE_READS_PER_MIN, source: "duty", unit: "", reads: `ok a minute ${window}`,
      extra: igExtra(d) },
    { ...house("tiktok_shop"), platform: "TikTok Shop products", value: d.ttsSlowest ?? null, op: ">=", unit: "", goal: TTS_PRODUCTS_PER_MIN, source: "duty", reads: `good a minute ${window}`,
      extra: d.ttsWeekly && d.ttsWeekly.live > 0 ? `(${fmt((100 * d.ttsWeekly.read) / d.ttsWeekly.live, "%")} of live US products read in the last 7 days, ${d.ttsWeekly.read.toLocaleString("en-US")} of ${d.ttsWeekly.live.toLocaleString("en-US")}, gone products left out)` : undefined },
    { ...house("meta_ads"), platform: "Meta Ads advertiser re-reads", op: ">=", unit: "", reads: "walks finished a minute over 24 h", source: "duty",
      value: d.meta ? d.meta.finished24h / (24 * 60) : null, goal: META_WALKS_PER_MIN,
      extra: d.meta ? `(about ${count(d.meta.due)} advertiser walks due now from a ${META_SAMPLE_PCT}% page sample, ${fmt(d.meta.due / (META_WALKS_PER_MIN * 24 * 60))} days at the plan line)` : undefined },
    { platform: "Instagram 10k+ weekly re-reads", item: REFRESH_ITEM, hold: REREAD_HOLD, value: shares?.big7Pct ?? null, op: "<=", unit: "%",
      reads: "of sampled read accounts with 10,000+ followers last read over 7 days ago", ...refreshGoal,
      extra: shares ? `(${shares.sum.past7Big.toLocaleString("en-US")} of ${shares.sum.readBig.toLocaleString("en-US")})` : undefined },
    { platform: "Instagram under-10k monthly re-reads", item: REFRESH_ITEM, hold: REREAD_HOLD, value: shares?.rest30Pct ?? null, op: "<=", unit: "%",
      reads: "of the other sampled read accounts last read over 30 days ago", ...refreshGoal,
      extra: shares ? `(${shares.sum.past30Rest.toLocaleString("en-US")} of ${(shares.sum.read - shares.sum.readBig).toLocaleString("en-US")})` : undefined },
    writerLagRow(d),
  ];
}

/**
 * The census Postgres writer's row (Crawler VP's p895): its worst lag over 24 h in the slots at IG_HOUSE_READS_PER_MIN outside deploys, against
 * WRITER_LAG_LINE. A 24 h with no such slot reads 0 and says so, since the writer had no load to judge and the Instagram row is that
 * miss; a failed read reads null.
 */
export function writerLagRow(d: ThroughputData): GoalRow {
  const rate = IG_HOUSE_READS_PER_MIN;
  const row = { platform: "Census Postgres writer", op: "<=" as const, unit: "", goal: WRITER_LAG_LINE, source: "duty" as const };
  if (!d.igSlots24h || !d.writerLag || !d.deploys24h) return { ...row, value: null, reads: "records of lag at most over 24 h, not read" };
  const worst = writerLagAtRate(d.igSlots24h, d.writerLag, new Set(d.deploys24h), rate);
  if (!worst) return { ...row, value: 0, reads: `records of lag, not judged: no five-minute slot of the last 24 h read ${fmt(rate)} census reads a minute outside deploys` };
  const over = worst.newestOver === null ? "" : `; the newest over ${fmt(WRITER_LAG_LINE)} (${when(worst.newestOver)}) leaves the 24 h window at ${when(worst.newestOver + WRITER_LAG_MS)}`;
  return { ...row, value: worst.lag, reads: `records of lag at most over 24 h (${when(worst.slot)})`,
    extra: `(${worst.slots} of 288 five-minute slots at ${fmt(rate)} census reads a minute or more, outside deploys${over})`,
    ...(worst.newestOver === null ? {} : { lastEventAt: worst.newestOver, windowMs: WRITER_LAG_MS }) };
}

/** The Instagram row's detail: house reads in the last 30 min, and the paid product reads the line leaves out. */
function igExtra(d: ThroughputData): string | undefined {
  const parts = [...d.igLast30 === undefined ? [] : [`${fmt(d.igLast30)} a minute in the last 30 min`],
    ...d.igPaid === undefined ? [] : [`${fmt(d.igPaid)} paid product reads a minute over ${HOLD_MS / HOUR} h left out`]];
  return parts.length ? `(${parts.join("; ")})` : undefined;
}

/** A time for a line, "10:55Z 10-26". */
const when = (t: number): string => `${utc(t).slice(6)} ${utc(t).slice(0, 5)}`;

/**
 * The sample size of each metric, the output's `n`, whose 0 makes lights.mjs show the key amber, not measured: the goal
 * rows read with a value and a goal, the Instagram queues read, and the crawler dashboard panels read. A source that failed counts 0.
 */
export function sampleSizes(d: ThroughputData): Record<string, number> {
  return { throughput_goals_missed: goalRows(d).filter(row => counts(row) && row.value !== null && row.goal !== null).length,
    ig_queues_growing_6h: d.queues?.length ?? 0, crawler_panels_blank: d.panels?.length ?? 0,
    lane_gb_jumps: d.groupDays ? gbGroups(d.groupDays).length : 0 };
}

/** The metrics and flagged lines from what measure() read. A source that failed leaves its metric unmeasured, which misses. */
export function report(d: ThroughputData, dutyMetrics: readonly DutyMetric[]): PrecheckOutput & { n: Record<string, number> } {
  const metrics: Record<string, number> = {};
  const flagged: FlaggedSlice[] = [];
  const unmeasured = new Set<string>();
  const lastEventAt: Record<string, number> = {};
  const windowMs: Record<string, number> = {};
  const rows = goalRows(d);
  const missedRows = rows.filter(row => counts(row) && missed(row));
  metrics.throughput_goals_missed = missedRows.length;
  if (missedRows.length && missedRows.every(row => row.lastEventAt !== undefined && row.windowMs !== undefined)) {
    lastEventAt.throughput_goals_missed = Math.max(...missedRows.map(row => row.lastEventAt!));
    windowMs.throughput_goals_missed = Math.max(...missedRows.map(row => row.lastEventAt! + row.windowMs!)) - lastEventAt.throughput_goals_missed;
  }
  if (rows.some(row => counts(row) && (row.value === null || row.goal === null))) unmeasured.add("throughput_goals_missed");
  for (const row of rows) flagged.push({ at: d.now, kind: "goal", ...row.item ? { item: row.item } : {}, excerpt: goalLine(row).slice(0, 300) });
  const judged = rows.filter(row => row.item !== undefined && row.value !== null && row.goal !== null);
  const items = Object.fromEntries([...judged.filter(row => !missed(row)), ...judged.filter(missed)].map(row => [row.item, { value: row.value!, target: row.goal!, op: row.op }] as const));
  if (d.others) {
    const named = (kind: string): string => kind.replace(/^(\w+)/, word => ({ instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube", linkedin: "LinkedIn" })[word] ?? word);
    flagged.push({ at: d.now, kind: "no_goal", excerpt: `No throughput goal on the board, so left out of the count: ${d.others.length ? d.others.map(o =>
      `${named(o.kind)} ${fmt(o.average24h)} a minute over 24 h (slowest hour of 6 h ${fmt(o.slowest6h)})`).join("; ") : "none"}.`.slice(0, 300) });
  }
  const census = d.census;
  const span = `in the ${CENSUS_HOURS} h to ${utc(d.censusTo)}`;
  if (census?.jobs) {
    flagged.push({ at: d.now, kind: "errors", excerpt: `Reported, not judged: ${round1((100 * census.bad) / census.jobs)}% of ${census.jobs.toLocaleString("en-US")} census jobs ended blocked or failed ${span}, and ${census.att ? round1(100 - (100 * census.okAtt) / census.att) : 0}% of tries failed. 40 to 70% of jobs failing is normal (owner 10-19, c65, c73); a rise past it goes to the alert rules.` });
  }
  if (d.queues) {
    const backlogs = d.queues.filter(backlogged);
    metrics.ig_queues_growing_6h = backlogs.length;
    const largest = [...d.queues].sort((a, b) => b.now - a.now).slice(0, 3);
    const trend = (q: Queue): string => `${q.family} ${q.name} ${count(q.now)}${q.ago6h === null ? " (no 6 h history)" : ` from ${count(q.ago6h)} 6 h ago`}${q.wait == null ? "" : `, oldest write ${Math.round(q.wait)} s`}${q.bytes === undefined ? "" : `, fullest partition ${q.bytes === null ? "not read" : `${round1(q.bytes / 1024 ** 3)} GiB`} against its ${round1(CAPPED_TOPICS[q.name.split("/")[0]!]! / 1024 ** 3)} GiB line`}`;
    flagged.push({ at: d.now, kind: "backlog", excerpt: `${backlogs.length} of ${d.queues.length} Instagram queues backlog, over ${count(QUEUE_LINE)} at their 30-minute low or grown over 6 h${backlogs.length ? `: ${backlogs.map(trend).join("; ")}` : ""}. Largest: ${largest.map(trend).join("; ")}.` });
  }
  if (d.panels) {
    const { blank, leftOut } = blankPanels(d.panels, d.panelDeployLock);
    metrics.crawler_panels_blank = blank.length;
    const dashboards = new Set(d.panels.map(panel => panel.dashboard)).size;
    const locked = leftOut ? `, leaving out ${leftOut} No data panels because prod was under its deploy lock` : "";
    flagged.push({ at: d.now, kind: "dashboards", excerpt: `${blank.length} of ${d.panels.length} panels on ${dashboards} crawler dashboards show an error or No data${locked}${blank.length ? ", each in a blank_panel line" : ""}.` });
    for (const panel of blank) flagged.push({ at: d.now, kind: "blank_panel", excerpt: `${panel.dashboard} / ${panel.title} (${panel.state}${panel.detail ? `: ${panel.detail}` : ""})`.slice(0, 300) });
  }
  if (d.groupDays) {
    const groups = gbGroups(d.groupDays);
    const jumps = groups.filter(jumped).sort((a, b) => b.gb - a.gb);
    metrics.lane_gb_jumps = jumps.length;
    const largest = [...groups].sort((a, b) => b.gb - a.gb).slice(0, 5).map(g => `${g.group} ${gbText(g.gb)} (median ${gbText(g.median)})`);
    flagged.push({ at: d.now, kind: "gb_jumps", excerpt: `${jumps.length} of ${groups.length} prod crawl lanes and product-read callers passed ${JUMP_RATIO}x their ${JUMP_DAYS}-day median of wire GB in 24 h and added ${JUMP_FLOOR_GB} GB or more${jumps.length ? ", each in a gb_jump line" : ""}. Largest: ${largest.join("; ")}.`.slice(0, 300) });
    for (const jump of jumps) flagged.push({ at: d.now, kind: "gb_jump", excerpt: jumpLine(jump).slice(0, 300) });
  } else unmeasured.add("lane_gb_jumps");
  for (const error of d.errors) flagged.push({ at: d.now, kind: "source_error", excerpt: `${error.source}: ${error.message}`.slice(0, 300) });
  const replaced = settle(dutyMetrics, metrics, unmeasured);
  if (replaced.length) flagged.unshift(unmeasuredFlag(replaced, d.now));
  if (metrics.ig_queues_growing_6h! > 0) lastEventAt.ig_queues_growing_6h = d.now;
  if (metrics.lane_gb_jumps! > 0) { lastEventAt.lane_gb_jumps = d.now; windowMs.lane_gb_jumps = DAY; }
  return { metrics, flagged, n: sampleSizes(d), ...Object.keys(items).length ? { items } : {}, ...Object.keys(lastEventAt).length ? { lastEventAt } : {},
    ...Object.keys(windowMs).length ? { windowMs } : {} };
}

/**
 * What each goal's crawl counts: Instagram's ok census jobs, with `paid` marking the product reads its line leaves out, and TikTok Shop's good
 * products as its rate controller lane counts them.
 */
export const GOOD_ROWS: Record<"instagram" | "tiktokShop", { table: string; where: string; paid?: string }> = {
  instagram: { table: "crawler.instagram_census_reads", where: "outcome = 'ok' AND ", paid: "product = 1" },
  tiktokShop: { table: "crawler.tiktok_shop_reads", where: "kind = 'product' AND outcome = 'ok' AND " },
};
export const SLOT_MS = 5 * MINUTE;
/** A 5-minute slot's house results (`good`), and for Instagram the paid product reads beside them. */
export interface Slot { slot: number; good: number; paid?: number }
/** The slots of a slot read's rows: `good` the house results, `paid` the paid ones when the read counts them. */
export const slotsOfRows = (rows: readonly Record<string, unknown>[]): Slot[] =>
  rows.map(row => ({ slot: num(row.slot) ?? 0, good: num(row.good) ?? 0, ...row.paid === undefined ? {} : { paid: num(row.paid) ?? 0 } }));

/**
 * Prod's deploy lock, sampled every 5 minutes as the most it read in the 5 minutes before each point. deploy.sh holds it while it replaces the
 * crawler, and the crawl stops: on 10-22 prod held it from 00:55 to 01:52Z and ClickHouse took no Instagram, TikTok Shop or crawl_profile row from
 * 01:01 to 01:50Z. The repo's rate controller judges no fall then (apps/crawler-v3 src/control/rate_signals.py `deploying`), and the deploy's own
 * downtime is p146's number, so the goal rows leave those slots out. A value of 3,600 s or more is a lock left behind, as `deploying` reads it.
 * The prod Prometheus gets the gauge's env as exported_env (crawler-bus-retention.yaml).
 */
export const DEPLOY_EXPR = 'max(max_over_time(virev_deploy_running_seconds{exported_env="prod"}[5m]))';
export const DEPLOY_STALE_LOCK_S = 3_600;
/** The 5-minute slots under the deploy lock: a point at t covers the slot that ends at t. */
export const deploySlots = (points: readonly [number, number][]): Set<number> =>
  new Set(points.filter(([, seconds]) => seconds > 0 && seconds < DEPLOY_STALE_LOCK_S).map(([at]) => Math.floor((at - 1) / SLOT_MS) * SLOT_MS));

/**
 * The panels crawler_panels_blank counts. While prod holds its deploy lock (a reading as deploySlots takes it) the crawler restarts and its live
 * panels read No data: d9 read 7 blank at 10-24 22:47Z under metal-deploy 40139546438's lock (22:43 to 22:52Z), and 0 of 127 at 22:58Z. That
 * downtime is p146's number, so those No data panels are left out, and a panel whose query fails still counts.
 */
export function blankPanels(panels: readonly PanelRead[], deployLock: number | undefined): { blank: PanelRead[]; leftOut: number } {
  const locked = deployLock !== undefined && deployLock > 0 && deployLock < DEPLOY_STALE_LOCK_S;
  const blank = panels.filter(panel => panel.state === "error" || (panel.state === "no data" && !locked));
  return { blank, leftOut: locked ? panels.filter(panel => panel.state === "no data").length : 0 };
}

/**
 * Results a minute in the slowest rolling hour of the 5-minute slots inside [from, to) that no deploy holds; a slot with no row is a stop and
 * counts 0. With under an hour of such slots it reads their mean.
 */
export function slowestHour(slots: readonly Slot[], from: number, to: number, deploys: ReadonlySet<number> = new Set()): number {
  const good = new Map(slots.map(s => [s.slot, s.good]));
  const all = Array.from({ length: Math.floor((to - from) / SLOT_MS) }, (_, index) => from + index * SLOT_MS).filter(slot => !deploys.has(slot)).map(slot => good.get(slot) ?? 0);
  const perHour = HOUR / SLOT_MS;
  if (all.length < perHour) return all.length ? Math.round(all.reduce((sum, n) => sum + n, 0) / (all.length * SLOT_MS / MINUTE)) : 0;
  let low = Infinity;
  for (let start = 0; start + perHour <= all.length; start++) low = Math.min(low, all.slice(start, start + perHour).reduce((sum, n) => sum + n, 0));
  return Math.round(low / 60);
}

/**
 * The census writer's worst lag, and its slot, over the slots whose census reads, house and paid, since the writer takes both, run `rate` a
 * minute or more and no deploy holds, with how
 * many slots counted and the newest counted slot over `line` (null when none is); null when no slot counted. A lag point at t covers the slot
 * that ends at t, as deploySlots reads it. The row misses until that newest slot leaves the window, not the worst one: on 10-27 at 01:10Z the
 * worst slot was 214,542 at 10:55Z on 10-26, while counted slots still read 8,034 at 22:05Z and up to 6,327 at 00:25 to 00:35Z on 10-27.
 */
export function writerLagAtRate(ig: readonly Slot[], lag: readonly Slot[], deploys: ReadonlySet<number>, rate: number, line = WRITER_LAG_LINE):
  { lag: number; slot: number; slots: number; newestOver: number | null } | null {
  const fast = new Set(ig.filter(s => (s.good + (s.paid ?? 0)) / (SLOT_MS / MINUTE) >= rate && !deploys.has(s.slot)).map(s => s.slot));
  const counted = lag.filter(s => fast.has(s.slot));
  if (!counted.length) return null;
  const worst = counted.reduce((top, s) => s.good > top.good ? s : top);
  const over = counted.filter(s => Math.round(s.good) > line).map(s => s.slot);
  return { lag: Math.round(worst.good), slot: worst.slot, slots: counted.length, newestOver: over.length ? Math.max(...over) : null };
}
export const lagSlots = (points: readonly [number, number][]): Slot[] =>
  points.filter(([, lag]) => Number.isFinite(lag)).map(([at, lag]) => ({ slot: Math.floor((at - 1) / SLOT_MS) * SLOT_MS, good: lag }));

/** Paid results a minute over the 6 h hold. */
export const paidPerMinute = (slots: readonly Slot[]): number => round1(slots.reduce((sum, s) => sum + (s.paid ?? 0), 0) / (HOLD_MS / MINUTE));

/** Results a minute over the last 30 minutes before `to`, the window the census canary run reads. */
export const lastHalfHour = (slots: readonly Slot[], to: number): number =>
  Math.round(slots.filter(s => s.slot >= to - 30 * MINUTE && s.slot < to).reduce((sum, s) => sum + s.good, 0) / 30);

/**
 * Advertiser walks finished in 24 h: the hourly finish tally the crawler publishes (auto-sns-agent apps/crawler-v3 control/metrics/meta_ads_finishes.py,
 * the count its Meta Ads scheduler reads too), averaged over 24 h and scaled to the day, so no Postgres read is needed. At 10-29 16:3xZ it read 796,658,
 * where the last answered 1% sample of last_finished_at read 730k at 12:2xZ.
 */
export const META_FINISHED_EXPR = 'sum(avg_over_time(crawler_v3_meta_ads_finished_1h{kind="advertiser"}[24h])) * 24';
/**
 * The advertiser walks due now come from a page sample of meta_ads_walks, because crawler_v3_meta_ads_due stops counting at 10,000
 * (META_ADS_DUE_COUNT_CAP in auto-sns-agent apps/crawler-v3 control/metrics/tuning.py) and an exact count times out under load. The sample is
 * META_SAMPLE_PCT of the table's pages read as META_SAMPLE_RUNS runs of whole pages, TID range scans that read each run in order with readahead, as
 * the crawler's health reads do (control/metrics/snapshot.py sample_page_ranges).
 * measured: at 10-29 16:30Z TABLESAMPLE SYSTEM hit grafana_ro's 30 s statement_timeout at 0.1%, 0.2% and 1% alike, and so did the exact count on
 * ix_meta_ads_walks_due at 16:3xZ; 1% as 64 page runs then answered in 1.5 to 5.2 s over 6 draws and read 3.53M to 4.28M due, against 4.13M
 * from the 1% TABLESAMPLE at 12:2xZ, while 16 runs spread 3.29M to 5.06M. With one run in each 64th of the table (pageRuns), 6 draws at 17:1xZ
 * read 3.74M to 4.28M in 2.3 to 5.4 s. The row's margin then was about 40% (796k finished a day
 * against about 570k due a day over 7 days), so the draw's spread does not flip it.
 */
export const META_SAMPLE_PCT = 1;
export const META_SAMPLE_RUNS = 64;
export const META_PAGES_SQL = "SELECT pg_relation_size('meta_ads_walks') / current_setting('block_size')::bigint AS pages";
/** Advertiser walks idle and due now over the page runs, and how many pages they hold. */
export const metaDueSql = (runs: readonly [number, number][]): string => `SELECT count(*) FILTER (WHERE kind = 'advertiser' AND state = 'idle' AND next_run_at <= now()) AS due
FROM (${pageRunsSql("meta_ads_walks", "kind, state, next_run_at", runs)}) AS sampled`;
/**
 * The scaled due count of meta_ads_walks from a page sample, read again at half the sample when prod Postgres cancels the read on grafana_ro's
 * 30 s statement_timeout. measured: the 1% sample of 64 runs took 2.3 to 5.4 s on 10-29, then 10.4 to 23.4 s over 3 reads at 08:2xZ on 11-04,
 * and at 08:10Z that day it hit the timeout, so throughput_goals_missed read the 999999 placeholder.
 */
export async function sampledMetaDue(pages: number, read: (runs: readonly [number, number][]) => Promise<number | null>, random: () => number = Math.random): Promise<number> {
  let runs = pageRuns(pages, META_SAMPLE_PCT, META_SAMPLE_RUNS, random);
  let due: number | null;
  try { due = runs.length ? await read(runs) : null; } catch (error) {
    if (!/statement timeout/i.test(error instanceof Error ? error.message : String(error))) throw error;
    runs = pageRuns(pages, META_SAMPLE_PCT / 2, META_SAMPLE_RUNS / 2, random);
    due = runs.length ? await read(runs) : null;
  }
  if (due == null) throw new Error("the meta_ads_walks page sample answered no row");
  return scaleDue(due, runs, pages);
}

/** The due count the sample stands for: its due walks times the table's pages over the pages it read. */
export const scaleDue = (due: number, runs: readonly [number, number][], pages: number): number =>
  Math.round((due * pages) / runs.reduce((sum, [first, past]) => sum + past - first, 0));

/** Good results a minute per crawl with no board goal: crawl_profile jobs per platform and Instagram posts, by full hour over 24 h. */
export const OTHERS_SQL = `SELECT kind, if(countIf(hr >= cur - INTERVAL 6 HOUR) < 6, 0, minIf(v, hr >= cur - INTERVAL 6 HOUR)) AS slowest6h, sum(v) / 24 AS average24h
FROM (
  SELECT concat(platform, ' profiles') AS kind, toStartOfHour(ts) AS hr, count() / 60 AS v, toStartOfHour(now()) AS cur FROM crawler.job_run_events
  WHERE job_name = 'crawl_profile' AND status = 'completed' AND platform != '' AND ts >= toStartOfHour(now()) - INTERVAL 24 HOUR AND ts < toStartOfHour(now()) GROUP BY kind, hr
  UNION ALL
  SELECT 'instagram posts' AS kind, toStartOfHour(observed_at) AS hr, sum(posts_stored_ch) / 60 AS v, toStartOfHour(now()) AS cur FROM crawler.instagram_census_reads
  WHERE observed_at >= toStartOfHour(now()) - INTERVAL 24 HOUR AND observed_at < toStartOfHour(now()) GROUP BY hr
) GROUP BY kind ORDER BY average24h DESC`;

/** Wire bytes of one group and operation in the 24 h window `day` windows before the run's own (day 0). */
export interface GroupDay { source: "lane" | "caller"; group: string; op: string; day: number; bytes: number }
export interface GbJump { source: GroupDay["source"]; group: string; gb: number; median: number; readDays: number; top: string }

const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** Every group's 24 h GB against its median of the JUMP_DAYS windows before that hold a read, with its top 3 operations in the 24 h. */
export function gbGroups(rows: readonly GroupDay[]): GbJump[] {
  const groups = new Map<string, { source: GroupDay["source"]; group: string; days: number[]; ops: Map<string, number> }>();
  for (const row of rows) {
    if (row.day < 0 || row.day > JUMP_DAYS) continue;
    const key = `${row.source} ${row.group}`;
    const entry = groups.get(key) ?? { source: row.source, group: row.group, days: Array<number>(JUMP_DAYS + 1).fill(0), ops: new Map<string, number>() };
    entry.days[row.day]! += row.bytes / 1e9;
    if (row.day === 0) entry.ops.set(row.op || "(none)", (entry.ops.get(row.op || "(none)") ?? 0) + row.bytes / 1e9);
    groups.set(key, entry);
  }
  return [...groups.values()].map(({ source, group, days, ops }) => {
    const read = days.slice(1).filter(gb => gb > 0);
    const top = [...ops].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([op, gb]) => `${op} ${gbText(gb)}`).join(", ");
    return { source, group, gb: days[0]!, median: read.length ? median(read) : 0, readDays: read.length, top };
  });
}
export const jumped = (g: GbJump): boolean => g.gb > JUMP_RATIO * g.median && g.gb - g.median >= JUMP_FLOOR_GB;
const gbText = (gb: number): string => `${gb >= 10 ? Math.round(gb) : Math.round(gb * 100) / 100} GB`;
export function jumpLine(g: GbJump): string {
  const against = g.readDays ? `${round1(g.gb / g.median)}x its median of ${gbText(g.median)} over the ${g.readDays} of ${JUMP_DAYS} days before with reads`
    : `no read in the ${JUMP_DAYS} days before`;
  return `${g.source === "lane" ? "Lane" : "Caller"} ${g.group}: ${gbText(g.gb)} of wire in 24 h, ${against}; top operations ${g.top || "none"}.`;
}

/** Wire bytes per group, operation and 24 h window over the JUMP_DAYS + 1 windows before `to`: prod crawl lanes, and product-read callers. */
export const groupDaysSql = (to: number): { lanes: string; callers: string } => {
  const day = (column: string): string => `intDiv(toInt64(${Math.round(to)}) - toUnixTimestamp64Milli(${column}), ${DAY})`;
  const span = (column: string): string => `${column} >= ${ms(to - (JUMP_DAYS + 1) * DAY)} AND ${column} < ${ms(to)}`;
  return {
    lanes: `SELECT lane AS grp, operation AS op, ${day("observed_at")} AS day, sum(wire_bytes) AS bytes FROM crawler.proxy_wire_reads WHERE world = 'prod' AND ${span("observed_at")} GROUP BY grp, op, day`,
    callers: `SELECT concat(org_id, ' ', action) AS grp, operation AS op, ${day("ts")} AS day, sum(wire_bytes) AS bytes FROM product.usage_events WHERE env = 'production' AND wire_bytes > 0 AND ${span("ts")} GROUP BY grp, op, day`,
  };
};

export async function measure(query: DsQuery | null, api: GrafanaApi | null, authError: string | null, now: number, readBoard: () => Promise<BoardItem[]>): Promise<ThroughputData> {
  const censusTo = Math.floor((now - SETTLE_MS) / HOUR) * HOUR;
  const censusFrom = censusTo - CENSUS_HOURS * HOUR;
  const d: ThroughputData = { now, errors: [], censusFrom, censusTo };
  const step = async <T>(source: string, read: () => Promise<T>): Promise<T | undefined> => {
    try { return await read(); } catch (error) { d.errors.push({ source, message: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const board = await step("board", readBoard);
  if (board) d.board = board;
  if (!query || !api) { d.errors.push({ source: "grafana auth", message: authError ?? "no client" }); return d; }
  const gate = await step("crawl gate", async () => gateOf(await promInstant(query, PROM.prod, GATE_EXPR)));
  if (gate) d.gate = gate;
  const holdTo = Math.floor((now - SETTLE_MS) / SLOT_MS) * SLOT_MS;
  const holdFrom = holdTo - HOLD_MS;
  const lagFrom = holdTo - WRITER_LAG_MS;
  const slotsOf = async (rows: { table: string; where: string; paid?: string }, from = holdFrom): Promise<Slot[]> => slotsOfRows(await sqlRows(query, CH,
    `SELECT toInt64(toUnixTimestamp(toStartOfFiveMinutes(observed_at))) * 1000 AS slot, ${rows.paid ? `countIf(NOT (${rows.paid})) AS good, countIf(${rows.paid}) AS paid` : "count() AS good"} FROM ${rows.table} WHERE ${rows.where}observed_at >= ${ms(from)} AND observed_at < ${ms(holdTo)} GROUP BY slot`));
  const window = `observed_at >= ${ms(censusFrom)} AND observed_at < ${ms(censusTo)}`;
  // The goal reads run before the panels. Each one answers in 0.2 to 2 s alone (10-23 08:40Z), but beside the burst of every panel's queries
  // ClickHouse missed Grafana's deadline on a different 2 to 5 of them on each of 3 runs at 08:30-08:45Z, so the headline went unmeasured.
  const [igSlots, ttsSlots, ttsWeekly, deployPoints, writerLag, meta, others, census, queues, refresh] = await Promise.all([
    step("instagram rate", () => slotsOf(GOOD_ROWS.instagram, lagFrom)),
    step("tiktok shop rate", () => slotsOf(GOOD_ROWS.tiktokShop)),
    step("tiktok shop weekly", async () => {
      const [read, live] = await Promise.all([sqlRows(query, CH, TTS_WEEKLY_CH), promInstant(query, PROM.prod, TTS_LIVE_EXPR)]);
      if (!read[0]) throw new Error("tiktok shop weekly coverage answered no row");
      if (!live[0]) throw new Error("crawler_v3_tiktok_shop_live_products has no prod US series in the last hour");
      return { read: num(read[0].n) ?? 0, live: Math.round(live[0].value) };
    }),
    step("prod deploys", async () => (await promRange(query, PROM.prod, DEPLOY_EXPR, lagFrom, holdTo, SLOT_MS)).flatMap(series => series.points)),
    step("census writer lag", async () => lagSlots((await promRange(query, PROM.prod, WRITER_LAG_EXPR, lagFrom + SLOT_MS, holdTo, SLOT_MS)).flatMap(series => series.points))),
    step("meta ads walks", async () => {
      const [finished, pages] = await Promise.all([promInstant(query, PROM.prod, META_FINISHED_EXPR), sqlRows(query, PG.prod, META_PAGES_SQL)]);
      const tablePages = num(pages[0]?.pages);
      if (!finished[0] || !tablePages) throw new Error(`meta ads walks: ${finished[0] ? "meta_ads_walks answered no page count" : "crawler_v3_meta_ads_finished_1h has no advertiser series"}`);
      const due = await sampledMetaDue(tablePages, async runs => num((await sqlRows(query, PG.prod, metaDueSql(runs)))[0]?.due));
      return { due, finished24h: Math.round(finished[0].value) };
    }),
    step("other crawls", async () => (await sqlRows(query, CH, OTHERS_SQL)).map(row => ({ kind: String(row.kind), slowest6h: num(row.slowest6h) ?? 0, average24h: num(row.average24h) ?? 0 }))),
    step("census reads", async (): Promise<CensusWindow> => {
      const row = (await sqlRows(query, CH, `SELECT count() AS jobs, countIf(outcome IN ('blocked', 'failed')) AS bad, sum(attempts) AS att, sum(ok_attempts) AS okAtt FROM crawler.instagram_census_reads WHERE ${window}`))[0];
      if (!row) throw new Error("crawler.instagram_census_reads answered no row");
      return { jobs: num(row.jobs) ?? 0, bad: num(row.bad) ?? 0, att: num(row.att) ?? 0, okAtt: num(row.okAtt) ?? 0 };
    }),
    step("queues", async () => {
      const out: Queue[] = [];
      for (const q of QUEUES) {
        const [nowS, agoS, slopeS, lowS, low6hS, waitS] = await Promise.all([
          promInstant(query, PROM.prod, `avg_over_time((${q.expr})[15m:1m])`),
          promInstant(query, PROM.prod, `avg_over_time((${q.expr})[15m:1m] offset 6h)`),
          promInstant(query, PROM.prod, `deriv((${q.expr})[6h:5m])`),
          promInstant(query, PROM.prod, `min_over_time((${q.expr})[30m:1m])`),
          promInstant(query, PROM.prod, `min_over_time((${q.expr})[30m:1m] offset 6h)`),
          q.wait ? promInstant(query, PROM.prod, `avg_over_time((${q.wait})[15m:1m])`) : Promise.resolve(null),
        ]);
        const key = (labels: Record<string, string>): string => q.by.map(name => labels[name] ?? "").join("/");
        const byKey = (series: typeof nowS): Map<string, number> => new Map(series.map(s => [key(s.labels), s.value]));
        const [ago, slope, low, low6h] = [byKey(agoS), byKey(slopeS), byKey(lowS), byKey(low6hS)];
        for (const s of nowS) {
          const name = key(s.labels);
          out.push({ family: q.family, name, now: s.value, ago6h: ago.get(name) ?? null, slope6h: slope.get(name) ?? null, low: low.get(name) ?? null, low6h: low6h.get(name) ?? null,
            ...(waitS ? { wait: byKey(waitS).get(name) ?? null } : {}) });
        }
      }
      if (!out.some(cappedTopic)) return out;
      const fill = new Map((await promInstant(query, PROM.prod, `max by (topic) (crawler_v3_bus_topic_fullest_partition_bytes{world="prod",topic=~"${Object.keys(CAPPED_TOPICS).join("|")}"})`))
        .map(s => [s.labels.topic ?? "", s.value]));
      return out.map(q => { const topic = cappedTopic(q); return topic ? { ...q, bytes: fill.get(topic) ?? null } : q; });
    }),
    step("refresh age", async (): Promise<RefreshSample[]> => {
      const pages = num((await sqlRows(query, PG.prod, REFRESH_PAGES_SQL))[0]?.pages);
      if (!pages) throw new Error("instagram_census answered no page count");
      const samples: RefreshSample[] = [];
      let failure: unknown = null;
      const draw = async (): Promise<void> => {
        const runs = pageRuns(pages, REFRESH_SAMPLE_PCT, REFRESH_SAMPLE_RUNS);
        const size = Math.ceil(runs.length / REFRESH_SAMPLE_CHUNKS);
        for (let at = 0; at < runs.length; at += size) {
          try {
            const row = (await sqlRows(query, PG.prod, refreshSql(runs.slice(at, at + size))))[0];
            if (row) samples.push({ read: num(row.read) ?? 0, readBig: num(row.readBig) ?? 0, past7Big: num(row.past7Big) ?? 0, past30Rest: num(row.past30Rest) ?? 0 });
          } catch (error) { failure ??= error; }
        }
      };
      await Promise.all(Array.from({ length: REFRESH_SAMPLE_DRAWS }, draw));
      if (!samples.length) throw failure ?? new Error("the instagram_census page sample answered no row");
      return samples;
    }),
  ]);
  const toGroupDays = (source: GroupDay["source"], rows: readonly Record<string, unknown>[]): GroupDay[] =>
    rows.map(row => ({ source, group: String(row.grp ?? ""), op: String(row.op ?? ""), day: num(row.day) ?? -1, bytes: num(row.bytes) ?? 0 }));
  const [panels, panelDeployLock, groupDays] = await Promise.all([step("dashboards", async () => readPanels(await folderBoards(await repoAt(await servedObsRev(query)), DASHBOARD_FOLDER), api)),
    step("prod deploy lock now", async () => (await promInstant(query, PROM.prod, DEPLOY_EXPR))[0]?.value ?? 0),
    step("lane and caller GB", async () => {
      const sql = groupDaysSql(holdTo);
      const [lanes, callers] = await Promise.all([sqlRows(query, CH, sql.lanes), sqlRows(query, CH, sql.callers)]);
      if (!lanes.length) throw new Error(`crawler.proxy_wire_reads holds no prod row in the ${JUMP_DAYS + 1} days to ${utc(holdTo)}`);
      return [...toGroupDays("lane", lanes), ...toGroupDays("caller", callers)];
    })]);
  const deploys = deploySlots(deployPoints ?? []);
  d.deployMinutes = [...deploys].filter(slot => slot >= holdFrom && slot < holdTo).length * SLOT_MS / MINUTE;
  const holding = igSlots?.filter(s => s.slot >= holdFrom);
  Object.assign(d, igSlots && writerLag && deployPoints && { igSlots24h: igSlots, writerLag, deploys24h: [...deploys] },
    panels && { panels }, panelDeployLock !== undefined && { panelDeployLock }, groupDays && { groupDays }, holding && { igSlowest: slowestHour(holding, holdFrom, holdTo, deploys), igLast30: lastHalfHour(holding, holdTo), igPaid: paidPerMinute(holding) },
    ttsSlots && { ttsSlowest: slowestHour(ttsSlots, holdFrom, holdTo, deploys) }, ttsWeekly && { ttsWeekly }, meta && { meta }, others && { others },
    census && { census }, queues && { queues }, refresh && { refresh });
  return d;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("throughput-goal: OUTPUT_FILE is not set\n"); process.exit(2); }
  let agent: string;
  try { agent = dutyAgent(); } catch (error) { process.stderr.write(`${(error as Error).message}\n`); process.exit(2); }
  const board = boardUrl(agent);
  const now = Date.now();
  let query: DsQuery | null = null;
  let api: GrafanaApi | null = null;
  let authError: string | null = null;
  try {
    const auth = await readGrafanaAuth();
    const signal = new AbortController().signal;
    query = grafanaClient(fetch, auth, now, signal);
    api = grafanaApi(fetch, auth, signal);
  } catch (error) { authError = error instanceof Error ? error.message : String(error); }
  const readBoard = async (): Promise<BoardItem[]> => {
    const response = await fetch(board);
    if (!response.ok) throw new Error(`${board} answered ${response.status}`);
    const plan = ((await response.json()) as { board?: { plan?: BoardItem[] } }).board?.plan;
    if (!plan) throw new Error(`${board} answered no board plan`);
    return plan;
  };
  const data = await measure(query, api, authError, now, readBoard);
  const result = report(data, TARGETS);
  await writeFile(output, JSON.stringify({ lights: lights(result, goalRows(data)), ...result }, null, 2) + "\n");
  process.stdout.write(`throughput-goal: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
