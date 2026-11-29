// Guards the Throughput goal achieved duty's numbers (scripts/duties/throughput-goal.ts), Crawler guy's d8 since 11-24 (Crawler VP's d9 before):
// the owner renamed it from Crawler running on 10-22 (msg mvj491h5, "Throughput goal achieved ( unified for all platform )"). Its headline counts
// the throughput goals prod misses, and it keeps his 10-19 duties for crawler-v3 (msg mvfe8foz): nothing backlogging, and the crawler dashboards
// drawing ("Check the Observability and Metrics"), where on 10-19 at 15:55Z two panels read No data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type BoardItem, COUNTED_BYTES, IG_HOUSE_READS_PER_MIN, laneMonthGb, META_WALKS_PER_MIN, MONTH_MINUTES, PLAN_MONTH_GB, planRate, PROD_PAID_MONTH_GB, STAGING_MONTH_GB, WATCHLIST_MONTH_GB, WATCHLIST_WALKS_IN_PAID_GB, TTS_PRODUCTS_PER_MIN, sampledMetaDue, paidPerMinute, slotsOfRows, HOLD_MS, META_FINISHED_EXPR, META_SAMPLE_PCT, META_SAMPLE_RUNS, REFRESH_SAMPLE_PCT, REFRESH_SAMPLE_RUNS, type ThroughputData, backlogged, blankPanels, boardGoal, gateOf, lights, deploySlots, goalLine, goalRows, grew, interpolate, lastHalfHour,
  type Dashboard, folderBoards, type GroupDay, gbGroups, jumped, folderFiles, lagSlots, metaDueSql, PROVIDERS, QUEUES, missed, readPanels, pageRuns, panelQueries, panelState, refreshShares, refreshSql, report, scaleDue, slowestHour, writerLagAtRate } from "../scripts/duties/throughput-goal.ts";
import type { DutyMetric } from "../src/shared/chat-duties.ts";

const METRICS: DutyMetric[] = [
  { key: "throughput_goals_missed", label: "goals", op: "<=", target: 0, headline: true },
  { key: "ig_queues_growing_6h", label: "queues", op: "<=", target: 0 },
  { key: "crawler_panels_blank", label: "panels", op: "<=", target: 0 },
] as DutyMetric[];
const NOW = Date.parse("2026-10-22T06:38:00Z");
const FROM = Date.parse("2026-10-21T15:03:00Z");
const TO = FROM + 30 * 60_000;
const CENSUS_TO = Date.parse("2026-10-22T06:00:00Z");
const CENSUS_FROM = CENSUS_TO - 24 * 3_600_000;
// Crawler VP's board on 10-22 at 06:10Z, where p826 and p850 carry targets and p696 only its title, and Crawler guy's re-read goal p8 of 11-24.
const BOARD: BoardItem[] = [
  { id: "p8", status: "blocked", text: "Re-read every 10k+ Instagram account weekly and every other read account monthly", target: { target: 1 } },
  { id: "p826", text: "Instagram profiles crawl at 10,000 a minute, held 6 h straight (owner 10-19, p1)", target: { target: 10_000 } },
  { id: "p681", text: "TikTok Shop: every shop, product and creator indexed, and each re-read every week", target: { target: 100 },
    children: [{ id: "p696", text: "Push TikTok Shop good products a minute to 2,000 now: drop the per-loop Redis SCAN, run 4 crawler processes, re-measure" }] },
  { id: "p680", text: "Meta Ads", children: [{ id: "p850", text: "Stop Meta Ads advertiser walks from going more than a day overdue", target: { target: 7 } }] },
];
const HALF = { read: 198_769, readBig: 20_000, past7Big: 60, past30Rest: 126 };
// A census writer that kept up: one slot at 11,000 Instagram profiles a minute with 2,613 records of lag, and no deploy.
const LAG_OK: Partial<ThroughputData> = { igSlots24h: [{ slot: Date.parse("2026-10-22T19:45:00Z"), good: 55_000 }],
  writerLag: [{ slot: Date.parse("2026-10-22T19:45:00Z"), good: 2_613 }], deploys24h: [] };
const base = (over: Partial<ThroughputData> = {}): ThroughputData => ({ now: NOW, errors: [], censusFrom: CENSUS_FROM, censusTo: CENSUS_TO, ...over });

test("a goal number comes from the item's target, else the number in its title, and a missing item has none", () => {
  assert.deepEqual(boardGoal(BOARD, "p826"), { goal: 10_000, source: "target" });
  assert.deepEqual(boardGoal(BOARD, "p696"), { goal: 2_000, source: "title" });
  assert.deepEqual(boardGoal(BOARD, "p850"), { goal: 7, source: "target" });
  assert.equal(boardGoal(BOARD, "p999"), null);
});

test("the slowest rolling hour counts a slot with no rows as a stop (10-22 01:00Z, when the dashboard gauge held 11,100)", () => {
  const from = Date.parse("2026-10-22T00:00:00Z");
  const slots = Array.from({ length: 72 }, (_, index) => ({ slot: from + index * 300_000, good: 50_000 }));
  assert.equal(slowestHour(slots, from, from + 6 * 3_600_000), 10_000);
  const stopped = slots.filter((_, index) => index < 12 || index >= 24);
  assert.equal(slowestHour(stopped, from, from + 6 * 3_600_000), 0);
  assert.equal(slowestHour([], from, from + 6 * 3_600_000), 0);
});

test("prod's deploy lock leaves its slots out of the slowest hour (10-22 00:55 to 01:52Z, when d9 read 920 profiles a minute)", () => {
  const from = Date.parse("2026-10-22T01:10:00Z");
  const to = from + 6 * 3_600_000;
  const slot = (at: string): number => Date.parse(`2026-10-22T${at}:00Z`);
  // The prod lock gauge's 5-minute max at each point: held at the 01:15 to 01:55 points, then clear, with a stale 7,200 s lock at 04:00.
  const points: [number, number][] = [["01:10", 732], ["01:15", 1_037], ["01:30", 1_947], ["01:50", 3_130], ["01:55", 3_191], ["02:00", 0], ["04:00", 7_200]]
    .map(([at, seconds]) => [slot(at as string), seconds as number]);
  const deploys = deploySlots(points);
  assert.deepEqual([...deploys].sort(), [slot("01:05"), slot("01:10"), slot("01:25"), slot("01:45"), slot("01:50")]);
  // Census-sized slots, 50,000 a slot (10,000 a minute), and none while the deploy held the lock from 01:10 to 01:55.
  const lock = new Set(Array.from({ length: 9 }, (_, index) => from + index * 300_000));
  const slots = Array.from({ length: 72 }, (_, index) => ({ slot: from + index * 300_000, good: lock.has(from + index * 300_000) ? 0 : 50_000 }));
  assert.equal(slowestHour(slots, from, to), Math.round((3 * 50_000) / 60));
  assert.equal(slowestHour(slots, from, to, lock), 10_000);
  // A stop outside a deploy still counts.
  const stopped = slots.map(s => s.slot === slot("03:35") ? { ...s, good: 0 } : s);
  assert.equal(slowestHour(stopped, from, to, lock), Math.round((11 * 50_000) / 60));
  // Under an hour left outside deploys reads the mean of what is left.
  assert.equal(slowestHour(slots.slice(0, 15), from, from + 15 * 300_000, lock), 10_000);
  assert.equal(lastHalfHour(slots, to), 10_000);
});

test("TikTok Shop reads ok products a minute against its share of the 250 GB plan, with the 7-day coverage as detail (11-24)", () => {
  const quiet = goalRows(base({ board: BOARD, ttsSlowest: 2, ttsWeekly: { read: 6_290_183, live: 6_291_426 } })).find(row => row.platform === "TikTok Shop products")!;
  assert.equal(missed(quiet), false);
  assert.equal(quiet.goal, TTS_PRODUCTS_PER_MIN);
  assert.match(quiet.extra!, /99\.98\d*% of live US products read in the last 7 days, 6,290,183 of 6,291,426, gone products left out/);
  assert.equal(goalRows(base({ board: BOARD, ttsWeekly: { read: 1, live: 2 } })).find(row => row.platform === "TikTok Shop products")!.value, null);
});

test("the three lane lines spend no more of the 250 GB month than staging, prod paid reads and the demo Watchlist leave, counted once (11-24)", () => {
  const lanes = ["instagram", "tiktokShop", "metaAds"] as const;
  const spent = lanes.reduce((sum, lane) => sum + (planRate(lane) * MONTH_MINUTES * COUNTED_BYTES[lane]) / 1e9, 0);
  const room = PLAN_MONTH_GB - STAGING_MONTH_GB - (PROD_PAID_MONTH_GB - WATCHLIST_WALKS_IN_PAID_GB) - WATCHLIST_MONTH_GB;
  assert.equal(room, 99);
  assert.ok(spent <= room, `${spent} GB`);
  assert.deepEqual([IG_HOUSE_READS_PER_MIN, TTS_PRODUCTS_PER_MIN, META_WALKS_PER_MIN], [17.5, 1.6, 3.9]);
  assert.equal(Math.round(laneMonthGb("instagram") * 10) / 10, 36.3);
});

test("Instagram counts only house census reads: a day of paid product reads alone misses its line (11-24, the demo Watchlist passed it at 19.7 a minute)", () => {
  const from = Date.parse("2026-11-24T00:00:00Z");
  const to = from + HOLD_MS;
  // Each 5-minute slot holds 100 ok census reads (20 a minute), every one a paid product read.
  const rows = Array.from({ length: HOLD_MS / 300_000 }, (_, index) => ({ slot: String(from + index * 300_000), good: "0", paid: "100" }));
  const paidOnly = slotsOfRows(rows);
  const data = base({ board: BOARD, igSlowest: slowestHour(paidOnly, from, to), igLast30: lastHalfHour(paidOnly, to), igPaid: paidPerMinute(paidOnly) });
  const row = goalRows(data)[0]!;
  assert.equal(row.goal, IG_HOUSE_READS_PER_MIN);
  assert.ok(missed(row));
  assert.match(goalLine(row), /^Instagram house census reads: 0 ok a minute .*\(0 a minute in the last 30 min; 20 paid product reads a minute over 6 h left out\)\. Missed, reported against Crawler guy's lane share of the 250 GB plan and not counted\.$/);
  const house = slotsOfRows(rows.map(r => ({ ...r, good: "100", paid: "0" })));
  assert.ok(!missed(goalRows(base({ board: BOARD, igSlowest: slowestHour(house, from, to) }))[0]!));
  assert.deepEqual(slotsOfRows([{ slot: "1", good: "7" }]), [{ slot: 1, good: 7 }], "TikTok Shop rows carry no paid count, since only the house walker writes them");
  const rowsOut = goalRows(base({ board: BOARD, igSlowest: 4_423, igLast30: 11_660, deployMinutes: 45 }));
  assert.match(rowsOut[0]!.reads, /outside 45 min of prod deploys/);
});

test("the headline counts no house lane share and no row an owner answer holds, and reads amber with each answer (11-30, t3 and t4)", () => {
  const data = base({ board: BOARD, igSlowest: 10, ttsSlowest: 1, ttsWeekly: { read: 5_900_000, live: 6_000_000 }, meta: { due: 2_780_536, finished24h: 2_000 }, refresh: [HALF, { ...HALF, past7Big: 5_000 }], ...LAG_OK,
    gate: { paidOnly: true, admitted: ["meta_ads"] } });
  const rows = goalRows(data);
  assert.deepEqual(rows.map(row => [row.item, missed(row), row.hold?.short.slice(0, 2)]), [[undefined, true, "t4"], [undefined, true, "t4"], [undefined, true, undefined], ["p8", true, "t3"], ["p8", false, "t3"], [undefined, false, undefined]]);
  assert.equal(rows[2]!.goal, META_WALKS_PER_MIN);
  const out = report(data, METRICS);
  assert.equal(out.metrics.throughput_goals_missed, 0);
  assert.ok(out.flagged!.some(item => item.excerpt.startsWith("TikTok Shop products: 1 good a minute") && item.excerpt.includes("Not counted, held by the owner's t4 answer")));
  assert.ok(out.flagged!.some(item => item.excerpt.startsWith("Meta Ads") && item.excerpt.endsWith("Missed, reported against Crawler guy's lane share of the 250 GB plan and not counted.")));
  assert.deepEqual(lights(out, rows)[0], { label: "crawl goals missed, all platforms", value: "0 of 1; 2 held by his t4 answer (house crawling off), 2 by his t3 answer (re-reads paused)", target: "at most 0", color: "amber" });
  const writerOver = base({ ...data, writerLag: [{ slot: LAG_OK.writerLag![0]!.slot, good: 17_425 }] });
  const red = report(writerOver, METRICS);
  assert.equal(red.metrics.throughput_goals_missed, 1);
  assert.equal(lights(red, goalRows(writerOver))[0]!.color, "red");
  assert.deepEqual(gateOf([{ labels: { key: "crawl_gate.paid_only" }, value: 1 }, { labels: { key: "crawl_gate.house_lanes.meta_ads" }, value: 0 }, { labels: { key: "crawl_gate.house_lanes.tiktok_shop" }, value: 1 }]), { paidOnly: true, admitted: ["tiktok_shop"] });
  assert.throws(() => gateOf([]), /no prod crawl_gate.paid_only series/);
});

test("the output names its sample size n per metric: goal rows read, queues read and panels read (c249 sample check)", () => {
  const queues = [{ family: "census", name: "a", now: 1, ago6h: 1, slope6h: 0 }, { family: "census", name: "b", now: 1, ago6h: 1, slope6h: 0 }];
  const panels = [{ dashboard: "d", title: "t", state: "ok" }] as unknown as NonNullable<ThroughputData["panels"]>;
  const out = report(base({ board: BOARD, igSlowest: 10_400, ttsSlowest: 2_100, meta: { due: 300_000, finished24h: 53_570 }, refresh: [HALF], queues, panels, ...LAG_OK }), METRICS);
  assert.deepEqual(out.n, { throughput_goals_missed: 1, ig_queues_growing_6h: 2, crawler_panels_blank: 1, lane_gb_jumps: 0 });
  assert.deepEqual(report(base({}), METRICS).n, { throughput_goals_missed: 0, ig_queues_growing_6h: 0, crawler_panels_blank: 0, lane_gb_jumps: 0 });
});

test("an item with two rows reports its missed row, so the 10k+ slip is not hidden by the met under-10k row (11-05 d9: items.p683 read 0)", () => {
  const out = report(base({ board: BOARD, igSlowest: 10_400, refresh: [{ ...HALF, past7Big: 5_000 }], ...LAG_OK }), METRICS);
  assert.equal(out.items!.p8!.op, "<=");
  assert.ok(out.items!.p8!.value > out.items!.p8!.target);
});

test("only a row read from a board item reports an item, so the closed goals the 11-24 hand-over left behind name no item of Crawler guy's board", () => {
  const out = report(base({ board: BOARD, igSlowest: 10_400, ttsSlowest: 2_100, meta: { due: 300_000, finished24h: 53_570 }, refresh: [HALF], ...LAG_OK }), METRICS);
  assert.deepEqual(Object.keys(out.items!), ["p8"]);
  assert.equal(out.metrics.throughput_goals_missed, 0);
});

test("a goal whose read or board number failed leaves the headline unmeasured instead of counting a miss", () => {
  const noBoard = report(base({ igSlowest: 10_400, ttsSlowest: 2_100, ttsWeekly: { read: 6_290_183, live: 6_291_426 }, meta: { due: 1, finished24h: 53_570 }, refresh: [HALF], errors: [{ source: "board", message: "ENOENT" }] }), METRICS);
  assert.ok(noBoard.metrics.throughput_goals_missed! > 1000);
  assert.equal(noBoard.flagged![0]!.kind, "unmeasured");
});

test("a queue backlogs while its 30-minute low stands over 80k even as it falls (p827; media.fetch at 5.5M read 0 on 10-22)", () => {
  const media = { family: "kafka lag", name: "media.fetch/image-worker", now: 5_637_727, ago6h: 7_900_000, slope6h: -100, low: 5_534_617, low6h: 7_800_000 };
  assert.equal(grew(media), false);
  assert.equal(backlogged(media), true);
  // 10-22 07:20Z: census-crawl's buffer stood at 12,863 with a low of 8,197; its largest 30-minute low in 3 days was 51,376.
  assert.equal(backlogged({ family: "kafka lag", name: "instagram.crawl/instagram-census-crawl", now: 12_863, ago6h: 12_000, slope6h: 1, low: 51_376, low6h: 8_000 }), false);
  // 10-22 07:20Z: the profile outbox held 148k with a low of 88k while its oldest write waited 69 s, a backfill.
  assert.equal(backlogged({ family: "search sync outbox", name: "profile", now: 147_828, ago6h: 11_000, slope6h: 5, low: 88_227, low6h: 3_000, wait: 69 }), false);
  assert.equal(backlogged({ family: "dead letters", name: "media.fetch.dlq", now: 90_000, ago6h: 90_000, slope6h: 0 }), true);
});

test("a queue grows only past 10% and about a minute of census intake, with its slope up", () => {
  assert.equal(grew({ family: "kafka lag", name: "crawl.videos/video-writers", now: 280, ago6h: 97, slope6h: 30 }), false);
  assert.equal(grew({ family: "kafka lag", name: "media.fetch/image-worker", now: 30_400_000, ago6h: 37_400_000, slope6h: -1e6 }), false);
  assert.equal(grew({ family: "kafka lag", name: "instagram.observed/instagram-census-os", now: 200_000, ago6h: 100_000, slope6h: 15_000 }), true);
  assert.equal(grew({ family: "kafka lag", name: "instagram.observed/instagram-census-os", now: 10_400_000, ago6h: null, slope6h: null }), false);
  // 10-20 07:30Z: the profile outbox fills and drains with census intake, so its mean doubled while its 30-minute low stayed under the line.
  assert.equal(grew({ family: "search sync outbox", name: "profile", now: 22_350, ago6h: 11_502, slope6h: 1, low: 14_124, low6h: 7_844 }), false);
  // 10-20 07:30Z: crawl.videos rose at its low point too, so it is a backlog.
  assert.equal(grew({ family: "kafka lag", name: "crawl.videos/video-writers", now: 652_138, ago6h: 447_386, slope6h: 20, low: 532_587, low6h: 437_735 }), true);
  // 10-20 16:15Z: the profile restage's backfill lane swelled the outbox while its oldest write waited 76 s, so no write is backlogged.
  assert.equal(grew({ family: "search sync outbox", name: "profile", now: 336_791, ago6h: 23_117, slope6h: 7.6, low: 282_242, low6h: 15_534, wait: 76 }), false);
  // 10-19 21:00Z: the profile outbox backlog held its oldest write 5,525 s.
  assert.equal(grew({ family: "search sync outbox", name: "profile", now: 721_958, ago6h: 9_000, slope6h: 30, low: 600_000, low6h: 5_000, wait: 5_525 }), true);
});

test("the run reads every metric, and a failed source misses instead of reading green", () => {
  const census = { jobs: 190_193, bad: 144_356, att: 2_000_000, okAtt: 40_000 };
  const data = base({ board: BOARD, igSlowest: 10_400, ttsSlowest: 2_100, ttsWeekly: { read: 6_290_183, live: 6_291_426 }, meta: { due: 300_000, finished24h: 53_570 }, refresh: [HALF], ...LAG_OK,
    census,
    queues: [{ family: "kafka lag", name: "media.fetch/image-worker", now: 30_400_000, ago6h: 37_400_000, slope6h: -1e6 }],
    panels: [{ dashboard: "Crawler · Throughput", title: "Instagram profiles", state: "no data", detail: "" },
      { dashboard: "Crawler · Health", title: "Profiles a minute", state: "ok", detail: "" }] });
  const out = report(data, METRICS);
  assert.equal(out.metrics.throughput_goals_missed, 0);
  assert.equal(out.metrics.ig_job_fail_pct, undefined);
  assert.ok(out.flagged!.some(item => item.kind === "errors" && item.excerpt.includes("75.9%")));
  assert.equal(out.metrics.ig_queues_growing_6h, 1);
  assert.ok(out.flagged!.some(item => item.kind === "backlog" && item.excerpt.startsWith("1 of 1 Instagram queues backlog, over 80k")));
  assert.equal(out.metrics.crawler_panels_blank, 1);
  const broken = report(base({ board: BOARD, errors: [{ source: "queues", message: "Grafana HTTP 502" }] }), METRICS);
  assert.ok(broken.metrics.ig_queues_growing_6h! > 1000 && broken.metrics.throughput_goals_missed! > 1000);
  assert.equal(broken.flagged![0]!.kind, "unmeasured");
});

test("the backlog line names every backlogged queue, so the fix job sees each consumer (11-02 10:1xZ: 7 backlogs, the line cut after 3)", () => {
  const queues = Array.from({ length: 7 }, (_, i) => ({ family: "kafka lag", name: `instagram.observed/consumer-number-${i}`, now: 4_600_000, ago6h: 1_300_000, slope6h: 1e5 }));
  const line = report(base({ board: BOARD, queues }), METRICS).flagged!.find(item => item.kind === "backlog")!.excerpt;
  for (const queue of queues) assert.ok(line.includes(queue.name), queue.name);
});

test("No data panels under prod's deploy lock are left out of crawler_panels_blank, and errors still count (10-24 22:47Z, metal-deploy 40139546438)", () => {
  const panels: ThroughputData["panels"] = [
    { dashboard: "Crawler · Health", title: "Write backlog", state: "no data", detail: "" },
    { dashboard: "Crawler · Health", title: "Search delay", state: "no data", detail: "" },
    { dashboard: "Crawler · Sources", title: "Sources", state: "error", detail: "Data source not found" },
    { dashboard: "Crawler · Health", title: "Profiles a minute", state: "ok", detail: "" },
  ];
  assert.deepEqual(blankPanels(panels, 240).blank.map(panel => panel.title), ["Sources"]);
  assert.equal(blankPanels(panels, 240).leftOut, 2);
  // No lock, a stale lock and an unread lock count every No data panel.
  for (const lock of [0, 7_200, undefined]) assert.deepEqual(blankPanels(panels, lock), { blank: panels.slice(0, 3), leftOut: 0 });
  const out = report(base({ panels, panelDeployLock: 240 }), METRICS);
  assert.equal(out.metrics.crawler_panels_blank, 1);
  assert.match(out.flagged!.find(item => item.kind === "dashboards")!.excerpt, /^1 of 4 panels .*, leaving out 2 No data panels because prod was under its deploy lock, each in a blank_panel line\.$/);
  assert.deepEqual(out.flagged!.filter(item => item.kind === "blank_panel").map(item => item.excerpt), ["Crawler · Sources / Sources (error: Data source not found)"]);
  assert.equal(report(base({ panels }), METRICS).metrics.crawler_panels_blank, 3);
  // The 11-26 d8 run's findings cut the one dashboards line at 300 characters and lost blank panel names, so each panel gets its own line.
  assert.equal(report(base({ panels }), METRICS).flagged!.filter(item => item.kind === "blank_panel").length, 3);
});

test("a capped Kafka buffer counts only past its byte cap, however its lag grows (11-04 20:3xZ, instagram.crawl_counts at 4M)", () => {
  const counts = { family: "kafka lag", name: "instagram.crawl_counts/instagram-census-crawl", now: 4_176_779, ago6h: 0, slope6h: 200, low: 4_100_000, low6h: 0, bytes: 34_271_064 };
  assert.equal(backlogged(counts), false);
  assert.equal(backlogged({ ...counts, bytes: 1.5 * 1024 ** 3 }), true);
  assert.equal(backlogged({ ...counts, bytes: null }), true);
  assert.equal(report(base({ queues: [counts] }), METRICS).metrics.ig_queues_growing_6h, 0);
});

test("ig_queues_growing_6h dates a growing or unread queue count at this run and gives no lastEventAt at 0 (10-20 07:40Z d9 push)", () => {
  const videos = { family: "kafka lag", name: "crawl.videos/video-writers", now: 652_138, ago6h: 447_386, slope6h: 20, low: 532_587, low6h: 437_735 };
  const run = (queues: ThroughputData["queues"], errors: ThroughputData["errors"] = []) => report(base({ errors, ...queues ? { queues } : {} }), METRICS);
  assert.deepEqual(run([videos]).lastEventAt, { ig_queues_growing_6h: NOW });
  assert.deepEqual(run(undefined, [{ source: "queues", message: "Grafana HTTP 502" }]).lastEventAt, { ig_queues_growing_6h: NOW });
  assert.equal(run([{ ...videos, now: 60_000, low: 40_000 }]).lastEventAt, undefined);
});

test("a panel runs as Grafana draws it: quoted variables, hidden targets an expression reads, and a value in any shown query", () => {
  // The Crawler and data dashboard's jobs panel filters on ${env:sqlstring}, which ClickHouse rejected as a bare word before it was quoted.
  assert.equal(interpolate("WHERE ${env:sqlstring} = 'production' AND $service = x", new Map([["env", "production"], ["service", "crawler-v3"]])),
    "WHERE 'production' = 'production' AND crawler-v3 = x");
  const panel = { targets: [{ refId: "rate", hide: true, datasource: { uid: "estate_ch_prod" } }, { refId: "cap", hide: true, datasource: { uid: "estate_prometheus" } },
    { refId: "share", datasource: { type: "__expr__", uid: "__expr__" }, expression: "$rate / $cap" }] };
  const { queries, shown } = panelQueries(panel, new Map());
  // Crawler · Sources picks its Postgres source as estate_pg_${env:text}, where env's value is a Prometheus uid and its text is prod.
  const picked = panelQueries({ targets: [{ refId: "A", datasource: { uid: "estate_pg_${env:text}" }, rawSql: "SELECT '${env:text}'" }] },
    new Map([["env", "estate_prometheus"], ["env:text", "prod"]]));
  assert.deepEqual(picked.queries.map(query => [query.datasource, query.rawSql]), [[{ uid: "estate_pg_prod" }, "SELECT 'prod'"]]);
  assert.deepEqual(queries.map(query => query.refId), ["rate", "cap", "share"]);
  assert.deepEqual(shown, ["share"]);
  const frame = (values: unknown[][]) => ({ frames: [{ data: { values } }] });
  assert.equal(panelState({ results: { share: frame([[1, 2], [null, 0.4]]) } }, shown).state, "ok");
  assert.equal(panelState({ results: { share: { frames: [] } } }, shown).state, "no data");
  assert.equal(panelState({ results: { share: { error: "Query data error" } } }, shown).state, "error");
  assert.equal(panelState({ results: { A: frame([[3]]) } }, ["A"]).state, "ok");
});

test("the refresh age reads a page sample as TID page runs, leaves GONE rows out, reads 10k+ past 7 days and the rest past 30, and reads unmeasured when none answered (p683 10-26)", () => {
  // instagram_census held 8,974,842 pages on 10-30 01:4xZ KST.
  let seed = 11;
  const spread = pageRuns(8_974_842, REFRESH_SAMPLE_PCT, REFRESH_SAMPLE_RUNS, () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647);
  assert.equal(spread.length, 64);
  const sql = refreshSql(spread);
  assert.equal(sql.match(/state <> 'gone'/g)!.length, 4);
  assert.equal(sql.match(/FROM instagram_census WHERE ctid >= /g)!.length, 64);
  assert.doesNotMatch(sql, /tablesample/i);
  assert.match(sql, /interval '30 days' AND state <> 'gone' AND NOT coalesce\(followers, 0\) >= 10000\) AS "past30Rest"/);
  const shares = refreshShares([HALF, { ...HALF, past30Rest: 127 }])!;
  // 120 of 40,000 10k+ rows past 7 days, 253 of 357,538 others past 30.
  assert.equal(shares.big7Pct, 0.3);
  assert.equal(shares.rest30Pct, 0.071);
  assert.equal(refreshShares([{ ...HALF, readBig: 0, past7Big: 0 }])!.big7Pct, null);
  assert.equal(refreshShares([]), null);
  const read = goalRows(base({ board: BOARD, refresh: [HALF] })).filter(row => row.item === "p8");
  assert.deepEqual(read.map(row => [row.platform, missed(row)]), [["Instagram 10k+ weekly re-reads", false], ["Instagram under-10k monthly re-reads", false]]);
  const late = goalRows(base({ board: BOARD, refresh: [{ ...HALF, past7Big: 400 }] })).filter(row => row.item === "p8");
  assert.deepEqual(late.map(row => missed(row)), [true, false]);
  const failed = goalRows(base({ board: BOARD, errors: [{ source: "refresh age", message: "Grafana HTTP 400: canceling statement due to statement timeout" }] }));
  assert.deepEqual(failed.filter(row => row.item === "p8").map(row => row.value), [null, null]);
});

test("the census writer's worst lag counts only slots at the Instagram line outside deploys (p895, 10-22 06:00-08:00Z)", () => {
  const from = Date.parse("2026-10-22T06:00:00Z");
  const at = (index: number): number => from + index * 300_000;
  // 10,900 a minute in slots 0-2, 4,000 in slot 3, and slot 2 under a deploy.
  const ig = [0, 1, 2, 3].map(index => ({ slot: at(index), good: (index === 3 ? 4_000 : 10_900) * 5 }));
  // A lag point at t covers the slot that ends at t.
  const lag = lagSlots([[at(1), 3_000], [at(2), 17_425], [at(3), 40_000], [at(4), 90_000]]);
  assert.deepEqual(writerLagAtRate(ig, lag, new Set([at(2)]), 10_000), { lag: 17_425, slot: at(1), slots: 2, newestOver: at(1) });
  assert.equal(writerLagAtRate(ig.map(s => ({ ...s, good: 4_000 * 5 })), lag, new Set(), 10_000), null);
});

test("the census writer is one goal row: its worst lag at the Instagram plan line counts toward the headline, and no slot at that rate reads 0 (p895)", () => {
  const from = NOW - 24 * 3_600_000;
  const slot = Math.floor(from / 300_000) * 300_000 + 300_000;
  const row = (over: Partial<ThroughputData>) => goalRows(base({ board: BOARD, deploys24h: [], ...over })).find(r => r.platform === "Census Postgres writer")!;
  const met = row({ igSlots24h: [{ slot, good: 55_000 }], writerLag: [{ slot, good: 2_613 }] });
  assert.equal(met.value, 2_613);
  assert.equal(missed(met), false);
  const over = row({ igSlots24h: [{ slot, good: 55_000 }], writerLag: [{ slot, good: 17_425 }] });
  assert.equal(missed(over), true);
  assert.match(goalLine(over), /Census Postgres writer: 17,425 records of lag at most over 24 h .* against at most 5,000\b.*Missed\./);
  const slow = row({ igSlots24h: [{ slot, good: 50 }], writerLag: [{ slot, good: 50_000 }] });
  assert.equal(slow.value, 0);
  assert.match(slow.reads, /not judged/);
  assert.equal(row({ writerLag: [{ slot, good: 2_613 }] }).value, null);
});

test("p895 dates its miss at the newest slot over 5,000, not the worst one, and says when it leaves the 24 h (10-27 01:10Z d9 read)", () => {
  const worst = Date.parse("2026-10-26T10:55:00Z");
  const later = Date.parse("2026-10-27T00:30:00Z");
  const calm = Date.parse("2026-10-27T00:50:00Z");
  const now = Date.parse("2026-10-27T01:10:00Z");
  const fast = [worst, later, calm].map(slot => ({ slot, good: 21_000 * 5 }));
  const lag = [{ slot: worst, good: 214_542 }, { slot: later, good: 6_327 }, { slot: calm, good: 3_622 }];
  const data = base({ now, board: BOARD, deploys24h: [], igSlots24h: fast, writerLag: lag, igSlowest: 17_978, ttsSlowest: 2, ttsWeekly: { read: 6_495_126, live: 6_495_155 },
    meta: { due: 3_015_442, finished24h: 315 * 1_440 }, refresh: [HALF] });
  const row = goalRows(data).find(r => r.platform === "Census Postgres writer")!;
  assert.equal(row.lastEventAt, later);
  assert.match(goalLine(row), /214,542 records of lag at most over 24 h \(10:55Z 10-26\).*the newest over 5,000 \(00:30Z 10-27\) leaves the 24 h window at 00:30Z 10-28\)\. Missed\.$/);
  const out = report(data, METRICS);
  assert.equal(out.metrics.throughput_goals_missed, 1);
  assert.equal(out.lastEventAt?.throughput_goals_missed, later);
  assert.equal(out.windowMs?.throughput_goals_missed, 24 * 3_600_000, "the key names no window, so the precheck names it");
  assert.ok(out.flagged!.find(item => item.excerpt.startsWith("Census Postgres writer"))!.excerpt.endsWith("Missed."));
  // Every counted slot under the line reads met with no time.
  assert.equal(report(base({ ...data, writerLag: [{ slot: calm, good: 3_622 }] }), METRICS).lastEventAt?.throughput_goals_missed, undefined);
});

test("the Meta Ads row reads finished walks from the crawler gauge and due walks from page runs, which answered under the 10-29 load that timed out TABLESAMPLE", () => {
  assert.match(META_FINISHED_EXPR, /avg_over_time\(crawler_v3_meta_ads_finished_1h\{kind="advertiser"\}\[24h\]\)\) \* 24$/);
  // meta_ads_walks held 2,442,024 pages on 10-30 01:3xZ KST.
  const pages = 2_442_024;
  let seed = 7;
  const random = (): number => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647;
  const runs = pageRuns(pages, META_SAMPLE_PCT, META_SAMPLE_RUNS, random);
  assert.equal(runs.length, 64);
  assert.ok(runs.every(([first, past]) => past - first === 381 && first >= 0 && past <= pages));
  assert.ok(runs.every(([first], index) => index === 0 || first >= runs[index - 1]![1]));
  assert.ok(runs.every(([first], index) => first >= index * Math.floor(pages / 64) && first < (index + 1) * Math.floor(pages / 64)));
  assert.deepEqual(pageRuns(100, 1, 64), []);
  assert.deepEqual(pageRuns(6_400, 100, 64, () => 0.99).at(-1), [6_300, 6_400]);
  const sql = metaDueSql(runs.slice(0, 2));
  assert.equal(sql.match(/ctid >= '\(\d+,0\)'::tid AND ctid < '\(\d+,0\)'::tid/g)!.length, 2);
  assert.match(sql, /kind = 'advertiser' AND state = 'idle' AND next_run_at <= now\(\)/);
  assert.doesNotMatch(sql, /tablesample/i);
  // A draw of 24,384 pages that held 41,171 due walks stands for about 4.12M.
  assert.equal(scaleDue(41_171, runs, pages), Math.round((41_171 * pages) / 24_384));
  const row = goalRows(base({ board: BOARD, meta: { due: 4_123_219, finished24h: 796_658 } })).find(goal => goal.platform === "Meta Ads advertiser re-reads")!;
  assert.equal(Math.round(row.value!), 553);
  assert.equal(row.goal, META_WALKS_PER_MIN);
  assert.equal(missed(row), false);
  assert.match(row.extra!, /about 4\.1M advertiser walks due now from a 1% page sample, 734 days at the plan line/);
});

test("the search sync outbox reads its live rows only", () => {
  // Crawler VP 11-03 (owner ruling c188): the backfill lane drains in spare passes, so d9 counts live rows only.
  const outbox = QUEUES.find((q) => q.family === "search sync outbox");
  assert.equal(outbox?.expr, 'max by (kind) (crawler_v3_search_sync_outbox_live_rows{world="prod",kind=~"profile|content"})');
  assert.equal(outbox?.wait, 'max by (kind) (crawler_v3_search_sync_outbox_oldest_age_seconds{world="prod",kind=~"profile|content"})');
});

test("readPanels reads the folder's boards from the provider file and fails on none, since the agent org's empty search read 0 of 0 panels on 11-03 21:11Z", async () => {
  const providers = [
    "providers:", "- name: virev-crawler-throughput", "  orgId: 1", "  folder: Crawler and data", "  options:", "    path: /var/lib/grafana/dashboards/crawler/03-crawler-throughput.json",
    "- name: crawler-v3", "  orgId: 1", "  folder: Crawler · Archive", "  options:", "    path: /var/lib/grafana/dashboards/crawler/01-crawler-overview.json",
    "- name: virev-crawler-sources", "  folder: \"Crawler and data\"", "  options:", "    path: /var/lib/grafana/dashboards/crawler/07-crawler-sources.json",
  ].join("\n");
  assert.deepEqual(folderFiles(providers, "Crawler and data"), ["apps/infra/grafana/dashboards/crawler/03-crawler-throughput.json", "apps/infra/grafana/dashboards/crawler/07-crawler-sources.json"]);
  const files: Record<string, Dashboard> = {
    "apps/infra/grafana/dashboards/crawler/03-crawler-throughput.json": { uid: "t", title: "Throughput", tags: ["owner:crawler"],
      panels: [{ type: "row", panels: [{ id: 1, title: "Profiles", targets: [{ refId: "A", datasource: { uid: "estate_prometheus" } }] }] },
        { id: 2, title: "Gone source", targets: [{ refId: "A", datasource: { uid: "estate_gone" } }] }] },
    "apps/infra/grafana/dashboards/crawler/07-crawler-sources.json": { uid: "s", title: "Lookup", tags: ["owner:crawler"], templating: { list: [{ name: "id", type: "query" }] },
      panels: [{ id: 3, title: "One", targets: [{ refId: "A" }] }] },
  };
  const boards = await folderBoards(async path => path === PROVIDERS ? providers : JSON.stringify(files[path]), "Crawler and data");
  assert.deepEqual(boards.map(board => board.uid), ["t", "s"]);
  const api = async (_path: string, body?: unknown) => (body as { queries: { datasource: { uid: string } }[] }).queries[0]!.datasource.uid === "estate_gone"
    ? { message: "Data source not found" } : { results: { A: { frames: [{ data: { values: [[1], [5]] } }] } } };
  assert.deepEqual(await readPanels(boards, api), [
    { dashboard: "Throughput", title: "Profiles", state: "ok", detail: "" },
    { dashboard: "Throughput", title: "Gone source", state: "error", detail: "Data source not found" },
  ]);
  await assert.rejects(readPanels([], api), /no owner:crawler or owner:crawler-v3 dashboard/);
  await assert.rejects(readPanels([boards[1]!], api), /no owner:crawler/);
  await assert.rejects(readPanels([{ uid: "e", title: "Empty", tags: ["owner:crawler"], panels: [{ type: "text" }] }], api), /hold no queried panel/);
});

test("readPanels reads a panel with its own timeFrom over that span, as Grafana draws it (11-13 d9 read the 7-day Throughput panels over 24 h)", async () => {
  const ranges: string[] = [];
  const spans = async (_path: string, body?: unknown) => {
    ranges.push((body as { from: string }).from);
    return (body as { from: string }).from === "now-7d" ? { results: { A: { frames: [{ data: { values: [[1], [5]] } }] } } } : { results: { A: { frames: [] } } };
  };
  const week = { uid: "w", title: "Throughput", tags: ["owner:crawler"], time: { from: "now-24h", to: "now" },
    panels: [{ id: 4, title: "Hourly, 7 days", timeFrom: "7d", targets: [{ refId: "A" }] }, { id: 5, title: "A minute", targets: [{ refId: "A" }] }] };
  assert.deepEqual((await readPanels([week], spans)).map(read => read.state), ["ok", "no data"]);
  assert.deepEqual(ranges, ["now-7d", "now-24h"]);
});

test("a Meta Ads due sample that prod cancels on its statement timeout is read again at half the sample, and other errors stay errors", async () => {
  const pages = 4_016_026;
  const sizes: number[] = [];
  const timedOut = async (runs: readonly [number, number][]): Promise<number | null> => {
    sizes.push(runs.reduce((sum, [first, past]) => sum + past - first, 0));
    if (sizes.length === 1) throw new Error("Grafana HTTP 400: db query error: pq: canceling statement due to statement timeout");
    return 15_000;
  };
  const due = await sampledMetaDue(pages, timedOut, () => 0.5);
  assert.equal(sizes.length, 2);
  assert.ok(Math.abs(sizes[1]! * 2 - sizes[0]!) <= 64, `half sample ${sizes[1]} of ${sizes[0]}`);
  assert.equal(due, Math.round((15_000 * pages) / sizes[1]!));
  await assert.rejects(sampledMetaDue(pages, async () => { throw new Error("Grafana HTTP 502"); }, () => 0.5), /502/);
});

test("lane_gb_jumps flags a lane or caller past 2x its 7-day median of read days, skips stopped days, and goes unmeasured without the read (11-28 p52)", () => {
  const GB = 1e9;
  const days = (source: "lane" | "caller", group: string, gb: readonly number[], op = "site"): GroupDay[] =>
    gb.map((value, day) => ({ source, group, op, day, bytes: value * GB }));
  const groupDays = [
    // The api lane in CRM's 11-28 pace: 3.65 GB against reads of 0.6 to 2.9 GB, with the lapse's empty days skipped.
    ...days("lane", "api", [3.65, 2.1, 1.5, 2.9, 0.9, 0.6, 0, 0]),
    // The census lane at its normal pace, under its median.
    ...days("lane", "instagram_census", [1.05, 1.1, 1.13, 1.2, 1.3, 8.7, 0, 0]),
    // A new caller with no read before: the 11-25 websearch duty's 1.2 GB.
    ...days("caller", "org_duty_parity_websearch crawl_read", [1.2], "google"),
    // A small probe that tripled but adds under JUMP_FLOOR_GB.
    ...days("caller", "org_virev_health_probe crawl_read", [0.24, 0.05, 0.05, 0.05]),
  ];
  const groups = gbGroups(groupDays);
  assert.deepEqual(groups.filter(jumped).map(g => g.group), ["api", "org_duty_parity_websearch crawl_read"]);
  assert.equal(groups.find(g => g.group === "api")!.median, 1.5);
  const metrics: DutyMetric[] = [...METRICS, { key: "lane_gb_jumps", label: "jumps", op: "<=", target: 0 } as DutyMetric];
  const read = report({ now: NOW, errors: [], censusFrom: CENSUS_FROM, censusTo: CENSUS_TO, groupDays }, metrics);
  assert.equal(read.metrics.lane_gb_jumps, 2);
  assert.equal(read.n.lane_gb_jumps, 4);
  assert.match(read.flagged!.find(slice => slice.kind === "gb_jump")!.excerpt, /^Lane api: 3\.65 GB of wire in 24 h, 2\.4x its median of 1\.5 GB over the 5 of 7 days before with reads; top operations site 3\.65 GB\.$/);
  assert.equal(report({ now: NOW, errors: [], censusFrom: CENSUS_FROM, censusTo: CENSUS_TO }, metrics).metrics.lane_gb_jumps, 999_999);
});
