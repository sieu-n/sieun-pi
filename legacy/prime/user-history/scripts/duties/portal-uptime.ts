import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { GRAFANA as GRAFANA_VENT, SOURCE_DEADLINE_MS, grafanaClient, readGrafanaAuth } from "./estate-reads.ts";
import { BoxBrowser } from "./box-browser.ts";
import { type DocsSendRead, docsSend, docsSendVerdict } from "./portal-docs-send.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import { type Refusal, type SearchProbe, readRefusals, refusalVerdict, searchVerdict, websearchKey, websearchProbe } from "./portal-house-tools.ts";

/**
 * The api portal vp chat's "Portal stays up" precheck (`node --import tsx scripts/duties/portal-uptime.ts`). No model call.
 * It reads the prod api probe gauges from Prometheus through prod Vent to Grafana's ds/query on obs.virev.ai (uid estate_prometheus, estate-reads.ts GRAFANA), the way
 * auto-sns-agent scripts/duties/crawler/crawler-pipeline.mjs does. The Convex cron "api health probe" (apps/virev-demo/convex/apiPortal/healthProbe.ts)
 * probes crawler /health, crawler /health/schema and the portal's /openapi.json every minute (every 5 min before auto-sns-agent 2e687fa79) and its
 * live reads, portal_instagram_profile every 5th minute and the other networks every 15th (p243, 2026-11-27). The uptime, skipped rounds and row
 * age read only TARGETS, so the minutes a live read skips never count as down or stale. Prometheus scrapes the result every 60 s
 * from job api-portal-health with the label env="production" (labels checked on 2026-10-12: env, instance, job, target).
 * The 24 h uptime and its newest failed round come from the probe's own result lines instead, which convex-prod's log stream writes to
 * ClickHouse otel.otel_logs (probeRows), so a gap in the Prometheus scrapes cannot hide a failed round.
 * The run makes no GET of its own that the Convex probe already makes: portal_openapi reads /openapi.json and portal_auth sends the
 * unknown-key call (auto-sns-agent convex/apiPortal/healthProbe.ts). A stopped Convex stops that cron too, and then the row age and the
 * skipped rounds turn red, so a second direct view of those two URLs adds nothing.
 * It makes one signed-out GET of https://api.virev.ai/docs, because board goal p110 put the public docs on the same Scalar reference as
 * /dashboard/docs and this duty keeps it there (owner rule c110). A failed GET counts into probes_down_now. A page that is not Scalar counts only
 * once main's docs route renders ApiDocsExplorer (DOCS_ROUTE, read with repoFile), because before the portal promote that carries p110 prod serves
 * the hand-built page by design: from 10-29 to 10-30 main stayed at 416fae9ac8 while staging had the Scalar docs, and probes_down_now read 1
 * for four runs with no outage. Until then the run gives a public_docs_pending row that is not counted.
 * It reads the api-portal env files apps/api-portal/.env and .env.staging with repoFile at main (what prod runs) and dev/sieun (what the next
 * promote ships) and counts the key names staging has and prod lacks. Each deploy decrypts its tier's blob (scripts/repo/env/vercel-blobs.mjs),
 * so a staging-only key is a value prod code runs without, as BATCH_WORKER_SECRET is on main on 10-18 (board p9). Key names only, never values.
 * For main, prod's side is the .env the live prod Vercel blob was pushed from, found by the blob's `dotenvx-blob sha256:` comment
 * (auto-sns-agent scripts/repo/env/vercel-blobs.mjs), because a blob push can run ahead of a promote: on 10-18 the p9 job pushed
 * the blob from sieun/dev's .env at 176874bc12, so prod ran with BATCH_WORKER_SECRET while main's .env still lacked it.
 * Staging's side is the .env.staging at that same commit, because a key both tiers dropped together is not a gap: on 10-19 the prod
 * blob was pushed from 2bb4d95732, which drops CLERK_SECRET_KEY, STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET from every tier
 * (Clerk and Stripe go through Vent), and main's older .env.staging still listed them, so the count read 3 for keys no tier wants.
 * Three more checks count into probes_down_now since 11-29 (fable auditor, ~/work/fable-waste-look-261129/alerts.md rows 2 and 4): a docs Send
 * in the signed-in box Chrome that must show a JSON Body (portal-docs-send.ts), one web search through the agents' websearch key, and the
 * refusals of our house tools' calls in 24 h (portal-house-tools.ts). They fold into probes_down_now, each with its own item, because a duty
 * keeps one headline and 3 more (c75).
 * The note's dm_senders_prod metric is left out: the owner chose reader accounts that send (board p12) over buying aiograpi senders (p6 dropped).
 * A source it cannot read gives 999999 for its counts and -1 for its share, a source_errors count and a flagged slice, never a good-looking value.
 * The card's lights (`uptimeLights`) are the three numbers the owner's question "지금 prod api.virev.ai 되고 있는거야?" needs: the 24 h uptime of
 * the four TARGETS at 100%, the prod checks failing at 0 (probes_down_now, which also counts our house tools' refusals of the last
 * 24 h), and the newest prod check at most 15 min old. A number the run could
 * not read has n 0 and reads amber "not measured". env_keys_staging_only, portal_openapi_p90_ms and source_errors stay in `metrics` for the
 * duty's job, off the card. The duty's definition is portal-uptime.duty.json beside this file.
 */

const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
const GRAFANA = `${GRAFANA_VENT}/api/ds/query`;
const PROM_UID = "estate_prometheus";
export const PUBLIC_DOCS = "https://api.virev.ai/docs";
/**
 * What the server-rendered /docs holds when it is the Scalar reference (p110): the stylesheet chunk of ApiDocsExplorer, which bundles
 * @scalar/api-reference/style.css, and the placeholder that component shows until Scalar mounts. Scalar itself renders in the browser, so the
 * HTML carries no Scalar markup of its own. Read on 2026-10-29 from staging-api.virev.ai/docs, which had both, while prod's hand-built page had neither.
 */
export const SCALAR_MARKERS = ["ApiDocsExplorer", "Loading interactive reference"] as const;
/** True when a /docs page is the Scalar reference: it carries at least one of SCALAR_MARKERS. */
export const docsIsScalar = (html: string): boolean => SCALAR_MARKERS.some(marker => html.includes(marker));
/** The public docs route in auto-sns-agent; main ships the Scalar docs when this file renders ApiDocsExplorer. */
export const DOCS_ROUTE = "apps/api-portal/src/routes/(marketing)/docs/+page.svelte";
/** Whether main's DOCS_ROUTE renders ApiDocsExplorer, or the error text when repoFile read no file. */
export type MainDocs = boolean | { error: string };
/** The signed-out GET of PUBLIC_DOCS (its status, time, whether the page is Scalar, the fetch error when it got no answer) and what main ships. */
export interface DocsCheck { status: number; ms: number; scalar: boolean; error?: string; main: MainDocs }
/**
 * What the /docs check adds to probes_down_now (0, 1 or UNMEASURED) and the row it flags. A failed GET counts. A page that is not Scalar counts only
 * when main ships the Scalar docs; when main does not, it gives an uncounted public_docs_pending row, and when main was not read it is unmeasured.
 */
export function docsVerdict(docs: DocsCheck, at: number): { down: number; flag?: FlaggedSlice; sourceError?: true } {
  const get = `signed-out GET ${PUBLIC_DOCS}`;
  if (docs.status !== 200) return { down: 1, flag: { at, kind: "public_docs_scalar", excerpt: `public_docs_scalar: ${get} gave ${docs.error ?? `HTTP ${docs.status}`} after ${docs.ms} ms, so the public docs page is down.` } };
  if (docs.scalar) return { down: 0 };
  const saw = `HTTP 200 with no Scalar reference (neither ${SCALAR_MARKERS.map(marker => `"${marker}"`).join(" nor ")} in the HTML) after ${docs.ms} ms`;
  if (typeof docs.main === "object") return { down: UNMEASURED, sourceError: true, flag: { at, kind: "source_error", excerpt: `repoFile read no ${DOCS_ROUTE} at main (${docs.main.error}), so a prod /docs that is not Scalar (${saw}) cannot be called pending or down`.slice(0, 300) } };
  if (!docs.main) return { down: 0, flag: { at, kind: "public_docs_pending", excerpt: `public_docs_pending: ${get} gave ${saw}. Main's ${DOCS_ROUTE} does not render ApiDocsExplorer yet, so prod /docs waits on the portal promote that carries p110 and is not counted.` } };
  return { down: 1, flag: { at, kind: "public_docs_scalar", excerpt: `public_docs_scalar: ${get} gave ${saw}, while main's ${DOCS_ROUTE} renders ApiDocsExplorer. Prod should serve the Scalar reference, so this is a regression or a promote that did not deploy; fix it on staging.` } };
}
/** The refs whose api-portal env files are compared: prod's branch and the branch the next promote takes, us-metal02's dev/sieun (c119). */
export const DEV_REF = "dev/sieun";
export const ENV_REFS = ["main", DEV_REF] as const;
/** The "could not measure" value, the same one auto-sns-agent scripts/duties/ci/ci-guarantees.mjs prints, so a missing source can never look on target. */
export const UNMEASURED = 999999;
/** The "could not measure" value of a share: below any target, so an unread uptime never looks on target the way 999999% would. */
export const UNMEASURED_PCT = -1;
/**
 * The Convex probe targets every cron minute reads, the ones the uptime, the skipped rounds and the row age judge. portal_auth sends a
 * well-formed key no org holds and passes on 401, the key check behind every paid call: on 11-03 from 18:11Z, when Convex disabled the
 * team, /openapi.json stayed 200 while that call answered 503 auth_unavailable.
 */
export const TARGETS = ["crawler_health", "crawler_schema", "portal_openapi", "portal_auth"] as const;
const SEL = 'env="production",job="api-portal-health"';
/**
 * The 24 h uptime and the newest failed round come from the probe's result lines, not from Prometheus. On 10-29 the docker move on
 * us-metal01 stopped the crawler and the estate Prometheus beside it from 02:55 to 05:01Z, the probe's own record held 127 failed rounds per
 * crawler target, and avg_over_time(api_probe_up[24h]) still read 99.92% because it skips a gap with no scrapes. Each probe call logs one
 * `[healthProbe] result {json}` line (auto-sns-agent convex/apiPortal/healthProbe.ts resultLine), and the Convex log stream writes it to
 * otel.otel_logs. measured: the stream held a runProbes run in 10,077 of the 10,080 minutes from 11-26 to 12-02 (read 12-03 02:50Z).
 */
export const PROBE_LINE = "[healthProbe] result";
/** Bytes ch-ro may print. measured: prod ran recordProbe 9,003 times in the 24 h to 12-03 03:00Z, so a day is about 9,000 JSONEachRow lines of
 *  about 90 bytes, 0.8 MB, near execFile's 1 MiB default. */
const PROBE_OUTPUT_BYTES = 16 * 1024 * 1024;
/**
 * The crawler's answer when the owner stopped every crawl because the paid proxy lapsed (owner rule c230, 2026-11-20). A target whose newest
 * row failed with it is a read the owner stopped, not an outage, so probes_down_now does not count it. measured: every
 * portal_instagram_profile row on prod on 2026-11-23 06:59Z failed with HTTP 503 and this class.
 */
export const PROXY_STOPPED = "proxy_provider_down";
/** The targets whose newest row failed with PROXY_STOPPED. */
export function proxyStopped(rows: readonly ProbeRow[]): string[] {
  const newest = new Map<string, ProbeRow>();
  for (const row of rows) if ((newest.get(row.target)?.createdAt ?? -1) < row.createdAt) newest.set(row.target, row);
  return [...newest.values()].filter(row => !row.ok && row.errorClass === PROXY_STOPPED).map(row => row.target).sort();
}
const DAY_MS = 24 * 3_600_000;
/** The PromQL per measure. `age` adds the time since the last scrape, so a scrape that stopped still ages the probe. */
export const QUERIES = {
  up: `api_probe_up{${SEL}}`,
  age: `api_probe_age_seconds{${SEL}} + (time() - timestamp(api_probe_age_seconds{${SEL}}))`,
  p90: `quantile_over_time(0.9, api_probe_latency_ms{${SEL},target="portal_openapi"}[24h])`,
} as const;
export type QueryName = keyof typeof QUERIES;
/** Every measure: the Prometheus queries plus the four read from the Convex probe rows. */
export type Measure = QueryName | "uptime" | "lastDown" | "rowUp" | "rowAge";
/** What each measure reads, for a flagged row that says which source gave no answer. */
export const SOURCES: Record<Measure, string> = {
  ...QUERIES,
  uptime: `the convex-prod '${PROBE_LINE}' lines of the last 24 h in otel.otel_logs (passing lines over all lines, per target)`,
  lastDown: `the newest failed convex-prod '${PROBE_LINE}' line or skipped round of the last 24 h in otel.otel_logs`,
  rowUp: `the newest convex-prod '${PROBE_LINE}' line per target in otel.otel_logs`,
  rowAge: `the age of the newest convex-prod '${PROBE_LINE}' line per target in otel.otel_logs`,
};

/** One Prometheus series from an instant query: its labels and its value; an uptime series from the Convex rows adds the probe rounds it judged. */
export interface Series { labels: Record<string, string>; value: number; rounds?: number }
/** The answer to each measure, or the error text when its source gave none. */
export type Answers = Record<Exclude<Measure, "rowUp" | "rowAge">, Series[] | { error: string }> & Partial<Record<"rowUp" | "rowAge", Series[] | { error: string }>>;

/** One probe result line, the fields the uptime needs; createdAt is the line's time. */
export interface ProbeRow { target: string; ok: boolean; createdAt: number; errorClass?: string }

const MINUTE_MS = 60_000;
/**
 * Probe rounds the cron skipped in a gap of `gapMs` between two rows of one target (or a row and now). measured: of 1,438 gaps between
 * portal_openapi rows on prod from 11-02 to 11-03, every one was 54 to 67 s, so a gap rounds to whole minutes with no jitter miscount.
 */
export const skippedRounds = (gapMs: number): number => Math.max(0, Math.round(gapMs / MINUTE_MS) - 1);

/**
 * Per target, over the 24 h before `now`: the share of probe rounds that passed (uptime), the unix second of the newest failed or skipped
 * round (lastDown, no series when none), the newest row's verdict (rowUp, 1 or 0) and the seconds since it (rowAge). A round the cron skipped
 * counts as failed, because the cron runs on Convex and stops when Convex does: from 18:11Z on 11-03 Convex disabled the team, every key check on
 * api.virev.ai answered 503 auth_unavailable, the cron wrote no row, and a share of the rows that exist still read 100% at 23:24Z.
 * A target with no row in the window has no series, so the duty flags it as missing.
 */
export function rowUptime(rows: readonly ProbeRow[], now: number): { uptime: Series[]; lastDown: Series[]; rowUp: Series[]; rowAge: Series[] } {
  const uptime: Series[] = [];
  const lastDown: Series[] = [];
  const rowUp: Series[] = [];
  const rowAge: Series[] = [];
  for (const target of TARGETS) {
    const mine = rows.filter(row => row.target === target && row.createdAt > now - DAY_MS && row.createdAt <= now).sort((a, b) => a.createdAt - b.createdAt);
    if (!mine.length) continue;
    const newest = mine.at(-1)!;
    const leading = skippedRounds(mine[0]!.createdAt - (now - DAY_MS));
    let skipped = skippedRounds(now - newest.createdAt);
    let lastBad = skipped ? now : Math.max(leading ? mine[0]!.createdAt - MINUTE_MS : 0, ...mine.filter(row => !row.ok).map(row => row.createdAt));
    skipped += leading;
    for (let index = 1; index < mine.length; index++) {
      const gap = skippedRounds(mine[index]!.createdAt - mine[index - 1]!.createdAt);
      skipped += gap;
      if (gap) lastBad = Math.max(lastBad, mine[index]!.createdAt - MINUTE_MS);
    }
    const passed = mine.filter(row => row.ok).length;
    uptime.push({ labels: { target }, value: passed / (mine.length + skipped), rounds: mine.length + skipped });
    if (lastBad) lastDown.push({ labels: { target }, value: lastBad / 1000 });
    rowUp.push({ labels: { target }, value: newest.ok ? 1 : 0 });
    rowAge.push({ labels: { target }, value: (now - newest.createdAt) / 1000 });
  }
  return { uptime, lastDown, rowUp, rowAge };
}
/**
 * Sources for the targets in portal-uptime.duty.json (the JSON cannot hold comments):
 * - probes_down_now <= 0 and probe_uptime_24h_pct >= 100: the Grafana rule api-portal-probe-down (auto-sns-agent apps/infra/grafana/alerts.yaml)
 *   treats any api_probe_up below 1 as a failing target. No measurement or vendor limit allows a lower share; the portal's Terms give no uptime figure.
 * - probe_age_min <= 15: the rule api-portal-probe-stale fires when api_probe_age_seconds is over 900 s (TARGETS are probed every 60 s; the rule allows the 15-minute network reads 1200 s).
 * - env_keys_staging_only <= 0: a key the staging blob has and the prod blob lacks is a prod setting that is missing, so none is allowed.
 * source_errors goes to the run detail: a query with no answer already fails the metric that needed it.
 * probe_uptime_24h_pct gives `lastEventAt`, the epoch ms of the newest minute with a failed probe round it counts (QUERIES.lastDown, to the
 * minute), and none when it reads 100 or was not read. On 10-23 d9 asked for it because the 24 h share stayed red 44 runs in a row after the
 * 10-22 pg_wal cutovers were fixed, so a share no new failure lowered now reads quiet and a fresh failure reads live, as d4's counts do.
 * The note's portal_openapi_p90_ms <= 2000 is printed for the job but not scored, because no measurement or incident backs 2000 ms
 * (measured p90 on 2026-10-12 was 360 ms). The note's dm_senders_prod is left out, see the header.
 */
/** The /docs GET gives up at 15 s. measured: the slowest Convex probe of portal_openapi in the 7 d to 2026-10-22 took 2.2 s (api_probe_latency_ms). */
const PROBE_TIMEOUT_MS = 15_000;
/** api-portal-probe-stale's 900 s, in minutes. */
const STALE_MIN = 15;

/** The series in a Grafana ds/query instant result: one frame per series, the value in the last cell of the second field. */
export function framesToSeries(frames: unknown): Series[] {
  if (!Array.isArray(frames)) return [];
  const out: Series[] = [];
  for (const frame of frames as { schema?: { fields?: { labels?: Record<string, string> }[] }; data?: { values?: unknown[][] } }[]) {
    const fields = frame.schema?.fields ?? [];
    const values = frame.data?.values?.[1];
    if (fields.length < 2 || !Array.isArray(values) || !values.length) continue;
    const value = Number(values.at(-1));
    if (Number.isFinite(value)) out.push({ labels: fields[1]!.labels ?? {}, value });
  }
  return out;
}

const round = (value: number, places = 1) => Math.round(value * 10 ** places) / 10 ** places;

/** dotenv key names of one env file, without dotenvx's own DOTENV_* keys. */
export const envKeys = (text: string): Set<string> =>
  new Set([...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map(match => match[1]!).filter(name => !name.startsWith("DOTENV_")));

/** Key names a commented row such as `# API_V2_ENABLED= (staging only until the owner approves v2)` parks in one env file: the
 *  key is left out of that tier on purpose, as .env.staging's `# VIREV_API_KEY_PROD= (prod)` rows do the other way. */
export const parkedKeys = (text: string): Set<string> =>
  new Set([...text.matchAll(/^\s*#\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map(match => match[1]!));

/** The api-portal env files at one ref, or the error text when repoFile read none. */
export type EnvFiles = Record<string, { prod: string; staging: string } | { error: string }>;
/** The api-portal .env the live prod Vercel blob was pushed from, the .env.staging at the same commit, and that commit, or why none was found. */
export type LiveProd = { ref: string; text: string; staging: string } | { error: string };

/** vercel-blobs.mjs blobFingerprint: sha256 of the file with its trailing whitespace dropped and one final newline, first 16 hex. */
export const blobFingerprint = (text: string): string =>
  createHash("sha256").update(`${text.replace(/\s+$/, "")}\n`).digest("hex").slice(0, 16);

/**
 * The precheck output with `n`, what each duty metric read (a key with n 0 reads not measured, amber, in lights.mjs): the probe
 * rounds the 24 h uptime judged, the checks probes_down_now read (probe targets, /docs and the first-day checks), the probe series whose age was read,
 * and the staging key names compared against prod. A metric that was not measured reads 0.
 */
export type UptimeOutput = PrecheckOutput & { n: Record<string, number> };

/** The three first-day checks of 11-29, each the read or why it could not run; a check left out was not run. */
export interface MoreChecks { docsSend?: DocsSendRead | { error: string }; search?: SearchProbe | { error: string }; refusals?: Refusal[] | { error: string } }

/** The duty's metrics from the query answers, the /docs GET and the env files, with a flagged slice for each down target, gap and unread source. */
export function uptimeMetrics(answers: Answers, at: number, env: EnvFiles = {}, live?: LiveProd, docs?: DocsCheck, stopped: readonly string[] = [], more: MoreChecks = {}): UptimeOutput {
  const flagged: FlaggedSlice[] = [];
  let sourceErrors = 0;
  /** The series of one measure, or undefined after flagging why there are none. */
  const read = (name: Exclude<Measure, "rowUp" | "rowAge">, needTargets: readonly string[]): Series[] | undefined => {
    const answer = answers[name];
    if ("error" in answer) { sourceErrors++; flagged.push({ at, kind: "source_error", excerpt: `no answer from ${SOURCES[name]}: ${answer.error}`.slice(0, 300) }); return undefined; }
    const missing = needTargets.filter(target => !answer.some(series => series.labels.target === target));
    if (!answer.length || missing.length) {
      sourceErrors++;
      flagged.push({ at, kind: "series_missing", excerpt: `${SOURCES[name]} has no series${missing.length ? ` for ${missing.join(", ")}` : ""}; the api-portal-health scrape or the Convex cron "api health probe" may have stopped` });
      return undefined;
    }
    return answer;
  };
  const metrics: Record<string, number> = {};

  /** The series of a Convex row measure when it has every target, with no flag: the uptime read already flags a missing row source. */
  const rowSeries = (name: "rowUp" | "rowAge"): Series[] | undefined => {
    const answer = answers[name];
    return answer && !("error" in answer) && TARGETS.every(target => answer.some(series => series.labels.target === target)) ? answer : undefined;
  };
  const rowAge = rowSeries("rowAge");
  const rowsFresh = rowAge !== undefined && rowAge.every(series => series.value <= STALE_MIN * 60);
  // The Prometheus scrape reads the same Convex rows through an http action, so with no scrape the newest fresh rows stand in for it.
  const up = read("up", TARGETS) ?? (rowsFresh ? rowSeries("rowUp") : undefined);
  const offline = docs?.status === 0 && Object.values(answers).every(answer => "error" in answer && !answer.error.startsWith("HTTP "));
  const docsRead = !offline && docs !== undefined ? docsVerdict(docs, at) : { down: 0 };
  if (docsRead.flag) flagged.push(docsRead.flag);
  if (docsRead.sourceError) sourceErrors++;
  const sendRead = offline || !more.docsSend ? { down: 0 } : docsSendVerdict(more.docsSend, at);
  const searchRead = offline || !more.search ? { down: 0 } : "error" in more.search && !("ok" in more.search)
    ? { down: "unmeasured" as const, flag: { at, kind: "source_error", excerpt: `websearch probe: ${more.search.error}`.slice(0, 300) } } : searchVerdict(more.search as SearchProbe, at);
  const refusalRead = offline || !more.refusals ? { down: 0, flags: [] } : "error" in more.refusals
    ? { down: "unmeasured" as const, flags: [{ at, kind: "source_error", excerpt: `no answer from prod ClickHouse product.usage_events for house tool refusals: ${more.refusals.error}`.slice(0, 300) }] }
    : refusalVerdict(more.refusals, at);
  for (const flag of [sendRead.flag, searchRead.flag, ...refusalRead.flags]) if (flag) flagged.push(flag);
  const firstDay = [sendRead.down, searchRead.down, refusalRead.down];
  sourceErrors += firstDay.filter(value => value === "unmeasured").length;
  const known = (docsRead.down === UNMEASURED ? 0 : docsRead.down) + firstDay.reduce<number>((sum, value) => sum + (value === "unmeasured" ? 0 : value), 0);
  const unread = docsRead.down === UNMEASURED || firstDay.includes("unmeasured");
  // A known failure is a floor on probes_down_now even when the probe targets were not read, so a dead Convex never reads as unmeasured only.
  const down = (up ?? []).filter(series => series.value < 1 && !stopped.includes(series.labels.target ?? ""));
  metrics.probes_down_now = up && !unread ? down.length + known : known > 0 ? known : UNMEASURED;
  for (const series of down) flagged.push({ at, kind: "down", excerpt: `prod api probe ${series.labels.target} fails now (api_probe_up 0)` });
  for (const series of up ?? []) if (series.value < 1 && stopped.includes(series.labels.target ?? "")) flagged.push({ at, kind: "proxy_stopped", excerpt: `prod api probe ${series.labels.target} fails with ${PROXY_STOPPED}: the owner stopped every crawl while the paid proxy is lapsed (c230), so it is not counted and needs no job` });

  const uptime = read("uptime", TARGETS);
  metrics.probe_uptime_24h_pct = uptime ? round(100 * uptime.reduce((sum, series) => sum + series.value, 0) / uptime.length, 2) : UNMEASURED_PCT;
  for (const series of uptime ?? []) if (series.value < 1) flagged.push({ at, kind: "uptime", excerpt: `prod api probe ${series.labels.target} passed ${round(100 * series.value, 2)}% of its probe rounds over 24 h` });
  const lastEventAt: Record<string, number> = {};
  const lastDown = answers.lastDown;
  if (uptime && metrics.probe_uptime_24h_pct < 100) {
    if ("error" in lastDown) { sourceErrors++; flagged.push({ at, kind: "source_error", excerpt: `no answer from ${SOURCES.lastDown}: ${lastDown.error}`.slice(0, 300) }); }
    else if (lastDown.length) lastEventAt.probe_uptime_24h_pct = 1000 * Math.max(...lastDown.map(series => series.value));
  }

  const age = read("age", TARGETS);
  // The stalest of the two views: the newest Convex row shows a stopped cron, the Prometheus age a stopped scrape.
  const ages = [age, rowAge].filter(series => series !== undefined).map(series => Math.min(...series.map(item => item.value)));
  metrics.probe_age_min = ages.length ? round(Math.max(...ages) / 60) : UNMEASURED;
  if (ages.length && metrics.probe_age_min > STALE_MIN) flagged.push({ at, kind: "stale", excerpt: `the newest prod api probe is ${metrics.probe_age_min} min old; the Convex cron runs every minute` });

  const p90 = read("p90", ["portal_openapi"]);
  metrics.portal_openapi_p90_ms = p90 ? Math.round(p90[0]!.value) : UNMEASURED;

  if (offline) flagged.push({ at, kind: "box_offline", excerpt: `this box reached neither obs.virev.ai nor api.virev.ai (${docs?.error ?? "no answer"}), so the run measured nothing about prod; the prod series keep running and the next run reads them` });
  const stagingOnly = new Set<string>();
  let envRead = true;
  let keysCompared = 0;
  for (const ref of ENV_REFS) {
    const files = env[ref];
    if (!files || "error" in files) {
      envRead = false;
      sourceErrors++;
      flagged.push({ at, kind: "source_error", excerpt: `repoFile read no apps/api-portal/.env or .env.staging at ${ref}: ${files && "error" in files ? files.error : "not read"}`.slice(0, 300) });
      continue;
    }
    const liveText = ref === "main" && live && "text" in live ? live : undefined;
    if (ref === "main" && live && "error" in live) flagged.push({ at, kind: "env_live_unread", excerpt: `the live prod blob's source was not found (${live.error}), so apps/api-portal/.env at main stands in for prod`.slice(0, 300) });
    const prodText = liveText ? liveText.text : files.prod;
    const prod = envKeys(prodText);
    const parked = parkedKeys(prodText);
    const prodName = liveText ? `the live prod blob (apps/api-portal/.env at ${liveText.ref})` : `apps/api-portal/.env at ${ref}`;
    const stagingRef = liveText ? liveText.ref : ref;
    const stagingKeys = [...envKeys(liveText ? liveText.staging : files.staging)];
    keysCompared += stagingKeys.length;
    const missing = stagingKeys.filter(name => !prod.has(name) && !parked.has(name));
    for (const name of missing) stagingOnly.add(name);
    if (missing.length) flagged.push({ at, kind: "env_staging_only", excerpt: `apps/api-portal/.env.staging at ${stagingRef} has ${missing.join(", ")}, which ${prodName} lacks, so prod runs without ${missing.length > 1 ? "them" : "it"}` });
  }
  metrics.env_keys_staging_only = envRead ? stagingOnly.size : UNMEASURED;
  metrics.source_errors = sourceErrors;
  const checksRead = (up?.length ?? 0) + (!offline && docs !== undefined ? 1 : 0) +
    (offline ? 0 : [more.docsSend, more.search, more.refusals].filter(check => check !== undefined).length);
  const n = {
    probe_uptime_24h_pct: (uptime ?? []).reduce((sum, series) => sum + (series.rounds ?? 0), 0),
    probes_down_now: metrics.probes_down_now === UNMEASURED ? 0 : checksRead,
    probe_age_min: metrics.probe_age_min === UNMEASURED ? 0 : (age?.length ?? 0) + (rowAge?.length ?? 0),
    env_keys_staging_only: envRead ? keysCompared : 0,
  };
  if (envRead && !keysCompared) flagged.push({ at, kind: "env_empty", excerpt: "env_keys_staging_only read 0 staging key names: apps/api-portal/.env.staging had none at any ref, so its 0 measured nothing" });
  return { metrics, flagged, n, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}


/** A fetch error with its network code, so "fetch failed" from an offline box reads as ENETUNREACH or ENOTFOUND. */
export function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { code?: string; errors?: { code?: string }[] } | undefined;
  const code = cause?.code ?? cause?.errors?.find(item => item.code)?.code;
  return code ? `${error.message} (${code})` : error.message;
}

async function instant(auth: string, expr: string, now: number): Promise<Series[]> {
  const response = await fetch(GRAFANA, {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    // ds/query needs a from and a to; an instant query evaluates at `to` only, so the hour before it changes nothing.
    body: JSON.stringify({ queries: [{ refId: "A", datasource: { uid: PROM_UID }, expr, range: false, instant: true }], from: String(now - 3_600_000), to: String(now) }),
  });
  const body = await response.json().catch(() => null) as { results?: { A?: { frames?: unknown; error?: string } }; message?: string } | null;
  const result = body?.results?.A;
  if (!response.ok || !result || result.error) throw new Error(`HTTP ${response.status}: ${String(result?.error ?? body?.message ?? "no result").slice(0, 160)}`);
  return framesToSeries(result.frames);
}

/**
 * A gh api call's deadline. One call takes about 5 s on us-metal02, and on 11-30 01:27 KST, with other duties' prechecks running at the
 * same time, a call ran past the old 15 s probe deadline, gh was killed with no stderr and env_keys_staging_only read not measured.
 */
const GITHUB_TIMEOUT_MS = 45_000;
const ghOnce = (path: string, accept: string) => new Promise<string>((resolve, reject) => {
  execFile("gh", ["api", "-H", `Accept: ${accept}`, `repos/sieu-n/auto-sns-agent/${path}`],
    { encoding: "utf8", maxBuffer: 1024 * 1024, timeout: GITHUB_TIMEOUT_MS }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const cause = String(stderr).trim().slice(-160) || ((error as { killed?: boolean }).killed ? `gh timed out after ${GITHUB_TIMEOUT_MS / 1000} s` : error.message);
      reject(new Error(`${path}: ${cause}`));
    });
});
/** One gh api GET on sieu-n/auto-sns-agent, through the gh login, tried a second time when the first fails. */
const ghApi = (path: string, accept: string) => ghOnce(path, accept).catch(() => ghOnce(path, accept));
/** One file of sieu-n/auto-sns-agent at a ref, from GitHub. */
const githubRaw = (path: string, ref: string) => ghApi(`contents/${path}?ref=${encodeURIComponent(ref)}`, "application/vnd.github.raw");

/** The local git name of a ref: a commit sha as it is, a branch name as its origin remote ref. */
export const gitRev = (ref: string): string => /^[0-9a-f]{7,40}$/.test(ref) ? ref : `origin/${ref}`;
/** One git command in `repo`, its stdout, or a rejection with git's stderr. */
const git = (repo: string, args: string[]) => new Promise<string>((resolve, reject) => {
  execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) =>
    error ? reject(new Error(String(stderr).trim().slice(-160) || error.message)) : resolve(stdout));
});
/** Whether a git error means the rev is not in the local repo, which a ref the box never fetched gives. */
const revMissing = (error: unknown) => /invalid object name|unknown revision|bad revision|not a valid object name/.test(errorText(error));

/**
 * One file of auto-sns-agent at a ref, read from the box checkout's origin refs with `git show`, which needs no GitHub call or quota.
 * Komodo's release-origin-push and the take-in fetch keep origin/dev/sieun and origin/main fresh. GitHub is read only when the rev is
 * not in the checkout. On 11-30 01:27 KST a gh api read of .env.staging failed while other prechecks ran, and env_keys_staging_only read not measured.
 */
export async function repoFile(path: string, ref: string, repo = REPO, fallback = githubRaw): Promise<string> {
  try { return await git(repo, ["show", `${gitRev(ref)}:${path}`]); }
  catch (error) {
    if (!revMissing(error)) throw new Error(`${path} at ${ref}: ${errorText(error)}`);
    return fallback(path, ref);
  }
}

/** The newest commits on a branch that changed `path`, newest first, from the checkout's origin refs, or from GitHub when the ref is missing. */
export async function pathCommits(path: string, ref: string, count: number, repo = REPO): Promise<string[]> {
  try { return (await git(repo, ["log", "--format=%H", `-n${count}`, gitRev(ref), "--", path])).split("\n").filter(Boolean); }
  catch (error) {
    if (!revMissing(error)) throw error;
    const commits = JSON.parse(await ghApi(`commits?path=${path}&sha=${encodeURIComponent(ref)}&per_page=${count}`, "application/vnd.github+json")) as { sha: string }[];
    return commits.map(commit => commit.sha);
  }
}

/** How many past versions of dev/sieun's apps/api-portal/.env are tried against the live blob's fingerprint. */
const LIVE_HISTORY = 20;

/** The .env the live prod api-portal blob was pushed from: the newest of main's, dev/sieun's and dev/sieun's recent versions whose fingerprint is the blob's comment, with the .env.staging beside it. */
async function liveProdSource(env: EnvFiles): Promise<LiveProd> {
  try {
    const blobs = await import(pathToFileURL(join(REPO, "scripts/repo/env/vercel-blobs.mjs")).href) as { blobRow(app: string, tier: string): Promise<{ comment?: string } | null> };
    const row = await blobs.blobRow("api-portal", "production");
    const want = /dotenvx-blob sha256:([0-9a-f]{16})/.exec(row?.comment ?? "")?.[1];
    if (!want) return { error: `the prod API_PORTAL_DOTENVX_ENV row has no dotenvx-blob comment (${row ? "row found" : "no row"})` };
    for (const ref of ENV_REFS) {
      const files = env[ref];
      if (files && "prod" in files && blobFingerprint(files.prod) === want) return { ref, text: files.prod, staging: files.staging };
    }
    for (const sha of await pathCommits("apps/api-portal/.env", DEV_REF, LIVE_HISTORY)) {
      const text = await repoFile("apps/api-portal/.env", sha);
      if (blobFingerprint(text) === want) return { ref: sha.slice(0, 10), text, staging: await repoFile("apps/api-portal/.env.staging", sha) };
    }
    return { error: `no apps/api-portal/.env at main, ${DEV_REF} or its last ${LIVE_HISTORY} versions has sha256:${want}` };
  } catch (error) { return { error: errorText(error) }; }
}

/** The SQL of every convex-prod probe result line in the 24 h before `now`, newest first. The line's JSON holds only names, codes and
 *  numbers, because the stream turns a `'` into `\'` inside the quoted Body. */
export function probeSql(now: number): string {
  return `SELECT toUnixTimestamp64Milli(Timestamp) AS createdAt, JSONExtractString(j, 'target') AS target, toBool(JSONExtractBool(j, 'ok')) AS ok,
  JSONExtractString(j, 'errorClass') AS errorClass
FROM (SELECT Timestamp, extract(Body, '[{].*[}]') AS j FROM otel.otel_logs
  WHERE Timestamp > fromUnixTimestamp64Milli(toInt64(${now - DAY_MS})) AND Timestamp <= fromUnixTimestamp64Milli(toInt64(${now}))
    AND ServiceName = 'convex' AND LogAttributes['convex.deployment_name'] = 'convex-prod'
    AND LogAttributes['convex.function.path'] = 'apiPortal/healthProbe:probeTarget' AND position(Body, '${PROBE_LINE} {') > 0)
ORDER BY createdAt DESC`;
}

/** probeSql's JSONEachRow lines as rows; a line with no target or no time is an error, never a row that reads up or down. */
export function parseProbeRows(stdout: string): ProbeRow[] {
  return stdout.split("\n").filter(Boolean).map(line => {
    const raw = JSON.parse(line) as { createdAt: unknown; target: unknown; ok: unknown; errorClass: unknown };
    const createdAt = Number(raw.createdAt);
    if (typeof raw.target !== "string" || !raw.target || !Number.isFinite(createdAt)) throw new Error(`probe line without target or time: ${line.slice(0, 200)}`);
    const row: ProbeRow = { target: raw.target, ok: raw.ok === true, createdAt };
    return typeof raw.errorClass === "string" && raw.errorClass ? { ...row, errorClass: raw.errorClass } : row;
  });
}

/** Every probe result line of the 24 h before `now`, newest first, through auto-sns-agent ops/bin/ch-ro prod. */
export async function probeRows(now: number, read: (sql: string) => Promise<string> = chRo): Promise<ProbeRow[]> {
  return parseProbeRows(await read(probeSql(now)));
}

const chRo = (sql: string): Promise<string> => new Promise((resolve, reject) =>
  execFile("ops/bin/ch-ro", ["prod", "--format", "JSONEachRow", "-q", sql], { cwd: REPO, encoding: "utf8", maxBuffer: PROBE_OUTPUT_BYTES },
    (error, stdout, stderr) => error ? reject(new Error(`ops/bin/ch-ro: ${String(stderr).trim().split("\n").at(-1) || error.message}`)) : resolve(stdout)));

/** The duty card's lights, headline first. A number the run could not read has n 0 and reads amber "not measured". */
export const uptimeLights = ({ metrics, n }: UptimeOutput) => [
  light("prod uptime, last 24 h", metrics.probe_uptime_24h_pct, ">=", 100, "%", n.probe_uptime_24h_pct),
  light("prod checks failing", metrics.probes_down_now, "<=", 0, "", n.probes_down_now),
  light("age of the newest prod check", metrics.probe_age_min, "<=", 15, " min", n.probe_age_min),
];

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("portal-uptime: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const firstDay = moreChecks(now);
  const names = Object.keys(QUERIES) as QueryName[];
  let answers: Answers;
  let stopped: string[] = [];
  try {
    const auth = await readGrafanaAuth();
    const settled = await Promise.all(names.map(name => instant(auth, QUERIES[name], now).catch((error: unknown) => ({ error: errorText(error) }))));
    answers = Object.fromEntries(names.map((name, index) => [name, settled[index]!])) as Answers;
  } catch (error) {
    const message = errorText(error);
    answers = Object.fromEntries(names.map(name => [name, { error: message }])) as Answers;
  }
  try {
    const rows = await probeRows(now);
    Object.assign(answers, rowUptime(rows, now));
    stopped = proxyStopped(rows);
  } catch (error) {
    const message = errorText(error);
    Object.assign(answers, { uptime: { error: message }, lastDown: { error: message }, rowUp: { error: message }, rowAge: { error: message } });
  }
  const docsStart = Date.now();
  const page = await fetch(PUBLIC_DOCS, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    .then(async response => ({ status: response.status, scalar: docsIsScalar(await response.text()), ms: Date.now() - docsStart }),
      (error: unknown) => ({ status: 0, scalar: false, ms: Date.now() - docsStart, error: errorText(error) }));
  const main: MainDocs = await repoFile(DOCS_ROUTE, "main").then(text => text.includes("ApiDocsExplorer"), (error: unknown) => ({ error: errorText(error) }));
  const docs: DocsCheck = { ...page, main };
  const env: EnvFiles = Object.fromEntries(await Promise.all(ENV_REFS.map(async ref => {
    try {
      const [prod, staging] = await Promise.all([".env", ".env.staging"].map(file => repoFile(`apps/api-portal/${file}`, ref)));
      return [ref, { prod: prod!, staging: staging! }] as const;
    } catch (error) { return [ref, { error: errorText(error) }] as const; }
  })));
  const result = uptimeMetrics(answers, now, env, await liveProdSource(env), docs, stopped, await firstDay);
  await writeFile(output, JSON.stringify({ lights: uptimeLights(result), ...result }, null, 2) + "\n");
}

/** The docs Send in the box Chrome, the web search probe and the 24 h house tool refusals, run side by side. */
async function moreChecks(now: number): Promise<MoreChecks> {
  const fail = (error: unknown) => ({ error: errorText(error).slice(0, 200) });
  const [docsSendRead, search, refusals] = await Promise.all([
    (async () => {
      const browser = BoxBrowser.start();
      try { return await docsSend(REPO, browser); } finally { await browser.close(); }
    })().catch(fail),
    websearchKey().then(key => websearchProbe(key), fail),
    readGrafanaAuth().then(auth => readRefusals(grafanaClient(fetch, auth, now, AbortSignal.timeout(SOURCE_DEADLINE_MS)), now)).catch(fail),
  ]);
  return { docsSend: docsSendRead, search, refusals };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
