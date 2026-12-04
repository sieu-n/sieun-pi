// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { type FailuresOutput, ROUTE_P90_TARGET_S, measure as measureDay } from "./customer-api-failures.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import { DAY, GRAFANA, REPO, UNMEASURED, readGrafanaAuth } from "./estate-reads.ts";
import { vercelToken } from "./vercel-login.ts";

/**
 * The api-portal agent's "API status board" precheck (`node --import tsx scripts/duties/portal-status-board.ts`). No model call, reads only.
 * The owner asked in #dev-api-portal for an easy status check of the portal (p13, p15, 2026-11-21) and then for "insight on per-platform, and
 * especially endpoints/.. with high latency, error rate" (p19, mww214m1, 2026-11-25). The answer is the Grafana board
 * https://obs.virev.ai/d/virev-api-portal, and this precheck reads what it should show:
 * - slow_endpoints_24h, the endpoints whose p90 over real customers' calls in 24 h is over their own target (p90TargetS),
 * - failing_endpoints_24h, the endpoints where over FAILED_PCT of those calls failed on our side,
 * - broken_panels_24h, the live board's panels whose query errors or answers nothing over 24 h,
 * - vercel_hours_flags, the count of two flags on the Fluid instance hours Vercel billed prod api-portal (project auto-sns-api) over its newest
 *   ended billing day (provisioned memory GB-hours from Vercel's charges API over the 2 GB function size): the day is over 8 h (auto-sns-agent
 *   p243), and the day is over FUNCTION_JUMP_TIMES times the median of the 7 billing days before it, also under 8 h, because a fixed line let a
 *   PostHog sync cost up to $80 a day for 11 days unseen (owner, #1124-cost-management p52 and p54, 11-28). Each flag has its own item, and the
 *   day's hours stay in the output as billed_vercel_hours_day. One metric holds both, because a duty keeps one headline and 3 more (c75).
 *   The hours key must not start with vercel_hours_flags_, because the :5184 duty runner reads a <metricKey>_<suffix> number as a part of
 *   that metric, and the hours are an info number.
 * The endpoint rows come from running the live board's own panel ENDPOINT_PANEL_ID, so this file holds no copy of its SQL. That panel reads
 * the calls the alert api-portal-customer-calls-failing reads: keyed crawl_read and data_api_request rows of product.customer_usage_events
 * (no org the stored house setting marks in product.house_orgs), less the org_test_ orgs a prod proof makes as paying customers, one row per request
 * id, with the alert's list of 4xx codes that are our refusal. auto-sns-agent apps/infra/grafana/tests/api_portal_alerts_fire.py checks
 * that the panel counts the calls and failed calls the alert counts. Until 11-29 this file kept its own SQL over crawl_read rows only, with
 * 7 of the alert's 9 codes, so a portal refusal such as 429 rate_limit_exceeded or a failed job target never made an endpoint fail here.
 * The board and this file read Grafana through prod Vent with the grafana-read key: grafana-viewer (Main Org, where the board lives).
 * Since 11-30 this is also the helper of what was the duty "Customer API failures": main() runs customer-api-failures.ts measure() beside
 * its own and writes that output whole as `customer_day` (the last full UTC day's customer 5xx share, the three slow routes against
 * ROUTE_P90_TARGET_S and the org and operation jumps), because both duties kept one thing, real customers' calls on prod.
 * Since 12-03 it also reads the PostHog dashboard "API portal (proposed)", which holds since 12-05 the 6 charts the owner named in
 * #dev-api-portal p99 (mx9bpuxz) as 9 tiles, by running auto-sns-agent's own `api-portal-proposed.mjs verify` (POSTHOG_VERIFY),
 * so this file holds no copy of its queries. posthog_charts_matching counts the charts that answered rows and no house org.
 * The card's lights (`statusLights`), in the owner's order of p19: the endpoints failing for customers in 24 h at 0, the endpoints slower
 * than their own target in 24 h at 0, the customer calls answered 5xx on the last full UTC day at 1% or less (the level board goal p80
 * reached on 10-31), and the broken panels at 0, which counts the Grafana board's broken panels and the PostHog charts short of
 * POSTHOG_CHARTS in one light, because a card draws 4 lights (CARD_LIGHTS, c133). A count read over 0 calls or 0 panels, or whose source failed, reads amber "not
 * measured". vercel_hours_flags, billed_vercel_hours_day and everything in `customer_day` stay in the output for the duty's job, off the
 * card. The duty's definition is portal-status-board.duty.json beside this file.
 */

export const BOARD_UID = "virev-api-portal";
const VIEWER = GRAFANA.replace(/grafana-agents$/, "grafana-viewer");
/** The board panel "Which endpoints fail or answer slowly?", whose query d6 runs for its endpoint rows. */
export const ENDPOINT_PANEL_ID = 20;
/** The owner's latency bar for an endpoint, from p26 (11-25): youtube/channel_shorts answered p90 25 s and its fix targets 15 s. */
export const SLOW_P90_S = 15;
/**
 * An endpoint's p90 target: d4's ROUTE_P90_TARGET_S entry for its operation id (search/bing is search.bing, 22 s, because the crawler gives
 * up on a Bing decoy at 20 s), else SLOW_P90_S. d4 owns the table, so both duties hold a route to one number.
 */
export const p90TargetS = (endpoint: string): number =>
  (ROUTE_P90_TARGET_S as Record<string, number>)[endpoint.replaceAll("/", ".")] ?? SLOW_P90_S;
export const FAILED_PCT = 5;
/** The board's endpoint table skips an endpoint with fewer calls in its range, because a p90 of a few calls is its slowest call. */
export const MIN_CALLS = 20;

/** The function hours a day prod api-portal may bill: auto-sns-agent step p243's target, set by the API portal chat on 11-26. */
export const FUNCTION_HOURS_TARGET = 8;
/**
 * How many times the median of the 7 billing days before it a day's instance hours may reach before vercel_hours_flags counts a jump. Replayed
 * over the 32 billing days from 10-27 to 11-27 (portal-jumps.replay.md): 2 flags the six real jumps (11-08 at 3.89 times, the 11-23 to
 * 11-27 probe and CRM web-scraping days at 3.42, 6.70, 20.36, 9.54 and 2.73 times) and none of the 26 other days, whose highest was 1.59.
 */
export const FUNCTION_JUMP_TIMES = 2;
/** The billing days the jump flag of vercel_hours_flags reads: the newest ended day and the 7 before it. */
export const JUMP_DAYS = 8;
/** Vercel's project for api.virev.ai and its team; the functions run at 2048 MB (the REPORT lines' Memory Size). */
export const VERCEL_PROJECT = "auto-sns-api";
export const VERCEL_TEAM = "team_HkFeqFbbJa5UAIjN0IYINUS0";
export const FUNCTION_MEMORY_GB = 2;
/** One Vercel billing day of the project: what Vercel bills Fluid compute on (provisioned memory and active CPU), and its invocations. */
export interface FunctionTime { start: string; gbHours: number; cpuHours: number; invocations: number }
/** A row of Vercel's FOCUS charges export (GET /v1/billing/charges, application/jsonl). */
export interface Charge { ServiceName: string; ConsumedQuantity: number; ChargePeriodStart: string; ChargePeriodEnd: string; Tags?: Record<string, string> | null }

/**
 * The project's newest billing day that ended by `now`. Vercel bills Fluid compute as provisioned memory GB-hours and active CPU hours,
 * and its charge days run 08:00Z to 08:00Z. Summing each call's Billed Duration overstates the bill, because Fluid serves concurrent calls on
 * one instance: for the day from 08:00Z 11-27 it read 10.18 h (20.35 GB-h at 2 GB) against Vercel's 15.40 GB-h, and for the day before 35.18 h
 * against 37.15 GB-h.
 */
export function billedDay(charges: readonly Charge[], now: number): FunctionTime | null {
  return billedDays(charges, now).at(-1) ?? null;
}

/** Every billing day of the project that ended by `now`, oldest first. */
export function billedDays(charges: readonly Charge[], now: number): FunctionTime[] {
  const mine = charges.filter(row => row.Tags?.ProjectName === VERCEL_PROJECT && Date.parse(row.ChargePeriodEnd) <= now);
  const sum = (start: string, service: string): number => mine.filter(row => row.ChargePeriodStart === start && row.ServiceName === service)
    .reduce((total, row) => total + row.ConsumedQuantity, 0);
  return [...new Set(mine.map(row => row.ChargePeriodStart))].sort().map(start => ({ start, gbHours: sum(start, "Fluid Provisioned Memory"),
    cpuHours: sum(start, "Fluid Active CPU"), invocations: Math.round(sum(start, "Function Invocations")) }));
}

export const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** The newest of the last JUMP_DAYS billing days against the median of the days before it. */
export interface FunctionJump { day: FunctionTime; hours: number; medianHours: number; from: string; to: string }
/** The jump reading of the newest JUMP_DAYS days; null with fewer days than that. */
export function functionJump(days: readonly FunctionTime[]): FunctionJump | null {
  if (days.length < JUMP_DAYS) return null;
  const last = days.slice(-JUMP_DAYS);
  const before = last.slice(0, -1);
  return { day: last.at(-1)!, hours: instanceHours(last.at(-1)!), medianHours: Math.round(1000 * median(before.map(instanceHours))) / 1000,
    from: before[0]!.start, to: before.at(-1)!.start };
}

export const isJump = (jump: FunctionJump): boolean => jump.hours > FUNCTION_JUMP_TIMES * jump.medianHours;

/** The billed instance hours of a billing day: its provisioned memory GB-hours over the functions' memory size. */
export const instanceHours = (day: FunctionTime): number => Math.round((1000 * day.gbHours) / FUNCTION_MEMORY_GB) / 1000;

/** One endpoint of the panel: its share of calls failed on our side, and its p90 over the calls the crawler answered (null with none). */
export interface EndpointRow { endpoint: string; calls: number; failedPct: number; p90S: number | null; topError: string }
export interface PanelCheck { id: number; title: string; problem?: "error" | "no_data"; detail?: string }

/**
 * The precheck output with `n`, what each duty metric read (a key with n 0 reads not measured, amber, in lights.mjs): the
 * customer calls of the endpoints with MIN_CALLS or more for the two endpoint counts, and the panels checked for broken_panels_24h.
 */
export type StatusBoardOutput = PrecheckOutput & { n: Record<string, number> };

export function report(rows: EndpointRow[], panels: PanelCheck[], errors: string[], fn: FunctionTime | null = null,
  jump: FunctionJump | null = null): StatusBoardOutput {
  const slow = rows.filter(row => row.p90S !== null && row.p90S > p90TargetS(row.endpoint));
  const failing = rows.filter(row => row.failedPct > FAILED_PCT);
  const broken = panels.filter(panel => panel.problem);
  const line = (row: EndpointRow): string => `${row.endpoint}: ${row.calls} customer calls in 24 h, p90 ${row.p90S ?? "none"} s against ${p90TargetS(row.endpoint)} s, ` +
    `${row.failedPct}% failed on our side${row.topError ? ` (most often ${row.topError})` : ""}.`;
  const sourceDown = (name: string): boolean => errors.some(error => error.startsWith(name));
  const metrics = {
    slow_endpoints_24h: sourceDown("endpoints") ? UNMEASURED : slow.length,
    failing_endpoints_24h: sourceDown("endpoints") ? UNMEASURED : failing.length,
    broken_panels_24h: sourceDown("board") ? UNMEASURED : broken.length,
    vercel_hours_flags: sourceDown("function") || !fn ? UNMEASURED : Number(instanceHours(fn) > FUNCTION_HOURS_TARGET) + Number(jump !== null && isJump(jump)),
    ...fn && !sourceDown("function") ? { billed_vercel_hours_day: instanceHours(fn) } : {},
  };
  const flagged: FlaggedSlice[] = [
    ...slow.map(row => ({ kind: "slow_endpoint", excerpt: line(row) })),
    ...failing.map(row => ({ kind: "failing_endpoint", excerpt: line(row) })),
    ...broken.map(panel => ({ kind: `panel_${panel.problem}`, excerpt: `Panel ${panel.id} "${panel.title}" on https://obs.virev.ai/d/${BOARD_UID}: ${panel.detail ?? panel.problem}`.slice(0, 300) })),
    ...errors.map(error => ({ kind: "source_error", excerpt: error.slice(0, 300) })),
  ];
  if (fn && !sourceDown("function") && instanceHours(fn) > FUNCTION_HOURS_TARGET)
    flagged.push({ kind: "function_time", excerpt: `Vercel billed ${VERCEL_PROJECT} ${instanceHours(fn)} instance hours (${Math.round(fn.gbHours * 100) / 100} GB-h, ` +
      `${Math.round(fn.cpuHours * 100) / 100} h active CPU) over ${fn.invocations} invocations on the billing day from ${fn.start}, against ${FUNCTION_HOURS_TARGET} h.` });
  if (jump && !sourceDown("function") && isJump(jump))
    flagged.push({ kind: "function_time_jump", excerpt: `Vercel billed ${VERCEL_PROJECT} ${jump.hours} instance hours on the billing day from ${jump.day.start}, ` +
      `${jump.medianHours ? `${Math.round((10 * jump.hours) / jump.medianHours) / 10} times` : "over 0 h,"} the median of ${jump.medianHours} h over the 7 days ` +
      `from ${jump.from.slice(0, 10)} to ${jump.to.slice(0, 10)}, against ${FUNCTION_JUMP_TIMES} times.` });
  const calls = sourceDown("endpoints") ? 0 : rows.reduce((sum, row) => sum + row.calls, 0);
  if (!sourceDown("endpoints") && !calls) flagged.push({ kind: "no_calls", excerpt: `No endpoint had ${MIN_CALLS} or more customer calls in 24 h, so slow_endpoints_24h and failing_endpoints_24h read 0 calls and measured nothing.` });
  if (!sourceDown("board") && !panels.length) flagged.push({ kind: "no_panels", excerpt: `The board ${BOARD_UID} has no panel with a query, so broken_panels_24h read 0 panels and measured nothing.` });
  const n = { slow_endpoints_24h: calls, failing_endpoints_24h: calls, broken_panels_24h: sourceDown("board") ? 0 : panels.length,
    vercel_hours_flags: fn && !sourceDown("function") ? fn.invocations : 0 };
  return { metrics, flagged, windowMs: { slow_endpoints_24h: DAY, failing_endpoints_24h: DAY, vercel_hours_flags: DAY }, n };
}

interface Frame { schema: { fields: { name: string }[] }; data: { values: unknown[][] } }
interface Panel { id: number; type: string; title: string; repeat?: string; timeFrom?: string; panels?: Panel[];
  targets?: Record<string, unknown>[]; fieldConfig?: { defaults?: { noValue?: string } } }

/** One Grafana query of the Main Org over [from, to]: its frames, or the error text Grafana gave. */
type Query = (target: Record<string, unknown>, from: number, to: number) => Promise<{ frames: Frame[] } | { error: string }>;

const frameRows = (frames: readonly Frame[]): Record<string, unknown>[] => frames.flatMap(frame => {
  const names = frame.schema.fields.map(field => field.name);
  const columns = frame.data.values;
  return Array.from({ length: columns[0]?.length ?? 0 }, (_, row) => Object.fromEntries(names.map((name, column) => [name, columns[column]?.[row]])));
});

/** A panel's own relative range such as "1h", else 24 h. */
export const panelSpanMs = (timeFrom: string | undefined): number => {
  const match = /^(\d+)([mhd])$/.exec(timeFrom ?? "");
  return match ? Number(match[1]) * { m: 60_000, h: 3_600_000, d: DAY }[match[2] as "m" | "h" | "d"] : DAY;
};

const substitute = (value: unknown, vars: Record<string, string>): unknown => typeof value !== "string" ? value
  : value.replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced: string | undefined, bare: string | undefined) => vars[braced ?? bare ?? ""] ?? whole);

type Dashboard = { panels: Panel[]; templating?: { list?: Record<string, unknown>[] } };

const flat = (panels: Panel[]): Panel[] => panels.flatMap(panel => [panel, ...flat(panel.panels ?? [])]);

const constants = (dashboard: Dashboard): Record<string, string> => Object.fromEntries((dashboard.templating?.list ?? [])
  .filter(variable => variable.type === "constant").map(variable => [String(variable.name), String(variable.query)]));

/**
 * The query of panel ENDPOINT_PANEL_ID with the board's constants filled in and its LIMIT dropped, because the panel lists 50 endpoints
 * failing first and a slow endpoint with no failures could fall past them.
 */
export function endpointTarget(dashboard: Dashboard): Record<string, unknown> {
  const target = flat(dashboard.panels).find(panel => panel.id === ENDPOINT_PANEL_ID)?.targets?.[0];
  if (typeof target?.rawSql !== "string") throw new Error(`board ${BOARD_UID} has no panel ${ENDPOINT_PANEL_ID} with a SQL query`);
  return { ...target, rawSql: String(substitute(target.rawSql, constants(dashboard))).replace(/\s+LIMIT \d+\s*$/, "") };
}

const ENDPOINT_COLUMNS = ["endpoint", "calls", "failed_pct", "p90_s", "top_error"];

/** The endpoint rows of the panel's answer; a frame without one of its columns throws, so a changed panel reads unmeasured, never 0. */
export function endpointRows(frames: readonly Frame[]): EndpointRow[] {
  for (const frame of frames) {
    const missing = ENDPOINT_COLUMNS.filter(name => !frame.schema.fields.some(field => field.name === name));
    if (missing.length) throw new Error(`panel ${ENDPOINT_PANEL_ID} answered no ${missing.join(", ")} column`);
  }
  return frameRows(frames).map(row => ({ endpoint: String(row.endpoint), calls: Number(row.calls), failedPct: Number(row.failed_pct),
    p90S: row.p90_s === null || row.p90_s === undefined ? null : Number(row.p90_s), topError: String(row.top_error ?? "") }));
}

/** Each panel of the board, its repeat copies run once per value, with the first error or "no data" when nothing came back. */
export async function checkPanels(dashboard: Dashboard, query: Query, now: number): Promise<PanelCheck[]> {
  const vars = constants(dashboard);
  const repeats: Record<string, string[]> = {};
  for (const variable of dashboard.templating?.list ?? []) {
    if (variable.type !== "query") continue;
    const name = String(variable.name);
    const answer = await query({ datasource: variable.datasource, rawSql: substitute(variable.query, vars), format: 1 }, now - DAY, now);
    repeats[name] = "error" in answer ? [] : frameRows(answer.frames).map(row => String(Object.values(row)[0]));
  }
  const checks: PanelCheck[] = [];
  for (const panel of flat(dashboard.panels).filter(panel => panel.type !== "row" && panel.targets?.length)) {
    const copies = panel.repeat ? (repeats[panel.repeat] ?? []).map(value => ({ ...vars, [panel.repeat!]: value })) : [vars];
    const title = String(substitute(panel.title, copies[0] ?? vars));
    if (!copies.length) { checks.push({ id: panel.id, title, problem: "no_data", detail: `its repeat variable ${panel.repeat} has no values` }); continue; }
    let problem: PanelCheck | undefined;
    for (const copy of copies) {
      let rows = 0;
      for (const target of panel.targets!) {
        const run = Object.fromEntries(Object.entries(target).map(([key, value]) => [key, substitute(value, copy)]));
        const answer = await query({ intervalMs: 3_600_000, maxDataPoints: 500, ...run }, now - panelSpanMs(panel.timeFrom), now);
        if ("error" in answer) { problem = { id: panel.id, title, problem: "error", detail: answer.error }; break; }
        rows += frameRows(answer.frames).length;
      }
      if (problem) break;
      // A panel with a noValue text answers "nothing happened" on purpose, such as "No customer call failed by our fault in the last 24 h".
      if (!rows && !panel.fieldConfig?.defaults?.noValue) {
        problem = { id: panel.id, title, problem: "no_data", detail: `no rows over the last ${panelSpanMs(panel.timeFrom) / 3_600_000} h${panel.repeat ? ` for ${panel.repeat}=${copy[panel.repeat]}` : ""}` };
        break;
      }
    }
    checks.push(problem ?? { id: panel.id, title });
  }
  return checks;
}

/** The tiles of the PostHog dashboard "API portal (proposed)": the 6 charts the owner named in #dev-api-portal p99 (12-05), with
 *  calls by platform, active orgs and the funnel each drawn as 2 tiles (wiki apps/api-portal/posthog-proposal.html). */
export const POSTHOG_CHARTS = 9;
/** auto-sns-agent's builder of that dashboard; its `verify` runs each chart and prints one JSON object. */
export const POSTHOG_VERIFY = "ops/posthog-dashboards/api-portal-proposed.mjs";

export interface PostHogChart { name: string; ok: boolean; problem?: string }
export type ChartsRead = { dashboard: string; charts: PostHogChart[] } | { error: string };

/** The verify script's stdout as charts; any other shape is an error, so a changed script reads not measured, never green. */
export function parseChartsRead(stdout: string): ChartsRead {
  let body: unknown;
  try { body = JSON.parse(stdout); } catch { return { error: `posthog: ${POSTHOG_VERIFY} verify printed no JSON: ${stdout.slice(0, 200)}` }; }
  const { dashboard, charts } = (body ?? {}) as { dashboard?: unknown; charts?: unknown };
  if (typeof dashboard !== "string" || !Array.isArray(charts) || !charts.every(chart => typeof chart?.name === "string" && typeof chart?.ok === "boolean"))
    return { error: `posthog: ${POSTHOG_VERIFY} verify printed no dashboard and charts list` };
  return { dashboard, charts: charts.map(({ name, ok, problem }) => ({ name, ok, ...typeof problem === "string" ? { problem } : {} })) };
}

/** The first line of a stack's output that names an error, else its last 300 characters. */
const errorLine = (text: string): string => (text.split("\n").find(line => /^\s*\w*Error\b/.test(line)) ?? text.trim().slice(-300)).trim().slice(0, 300);

/** Runs the verify script in the auto-sns-agent checkout; a nonzero exit is an error with its stderr. */
export const readPostHogCharts = (): Promise<ChartsRead> => new Promise(resolve => {
  execFile("node", [POSTHOG_VERIFY, "verify"], { cwd: REPO }, (error, stdout, stderr) =>
    resolve(error ? { error: `posthog: ${POSTHOG_VERIFY} verify failed: ${errorLine(stderr || error.message)}` } : parseChartsRead(stdout)));
});

/** `board` with posthog_charts_matching, its n (the charts read) and an item for each chart short of matching or a failed read. */
export function withCharts(board: StatusBoardOutput, read: ChartsRead): StatusBoardOutput {
  const failed = "error" in read;
  const flagged: FlaggedSlice[] = failed ? [{ kind: "source_error", excerpt: read.error.slice(0, 300) }] : [
    ...read.charts.filter(chart => !chart.ok).map(chart => ({ kind: "posthog_chart", excerpt: `PostHog chart "${chart.name}" on ${read.dashboard}: ${chart.problem ?? "no rows"}`.slice(0, 300) })),
    ...read.charts.length < POSTHOG_CHARTS ? [{ kind: "posthog_chart", excerpt: `${read.dashboard} lists ${read.charts.length} charts, against ${POSTHOG_CHARTS}.` }] : [],
  ];
  return { ...board, metrics: { ...board.metrics, posthog_charts_matching: failed ? UNMEASURED : read.charts.filter(chart => chart.ok).length },
    n: { ...Object.fromEntries(Object.entries(board.n)), posthog_charts_matching: failed ? 0 : read.charts.length }, flagged: [...board.flagged ?? [], ...flagged] };
}

export async function measure(now: number): Promise<StatusBoardOutput> {
  const errors: string[] = [];
  let rows: EndpointRow[] = [];
  let panels: PanelCheck[] = [];
  const charts = readPostHogCharts();
  const auth = await readGrafanaAuth().catch((error: unknown) => { errors.push(`endpoints and board: grafana-read key: ${String(error)}`); return null; });
  if (!auth) return withCharts(report([], [], ["endpoints: no grafana-read key", "board: no grafana-read key", "function: no grafana-read key", ...errors]), await charts);
  const query: Query = async (target, from, to) => {
    const response = await fetch(`${VIEWER}/api/ds/query`, {
      method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ queries: [{ ...target, refId: "A" }], from: String(from), to: String(to) }),
    });
    const body = await response.json().catch(() => null) as { results?: { A?: { error?: string; frames?: Frame[] } }; message?: string } | null;
    const result = body?.results?.A;
    return !response.ok || !result || result.error ? { error: `Grafana HTTP ${response.status}: ${String(result?.error ?? body?.message ?? "no result").slice(0, 200)}` } : { frames: result.frames ?? [] };
  };
  let fn: FunctionTime | null = null;
  let jump: FunctionJump | null = null;
  try {
    // Two days more than JUMP_DAYS, and the oldest day is dropped, because the window's start may cut it.
    const from = new Date(now - (JUMP_DAYS + 2) * DAY).toISOString();
    const response = await fetch(`https://api.vercel.com/v1/billing/charges?teamId=${VERCEL_TEAM}&from=${from}&to=${new Date(now).toISOString()}`,
      { headers: { Authorization: `Bearer ${await vercelToken()}` }, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Vercel billing charges answered ${response.status}`);
    const charges = (await response.text()).split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as Charge);
    const days = billedDays(charges, now);
    fn = days.at(-1) ?? null;
    if (!fn) throw new Error(`Vercel billing charges hold no ended day for ${VERCEL_PROJECT}`);
    jump = functionJump(days.slice(1));
    if (!jump) errors.push(`jump: Vercel billing charges hold ${days.length} ended days for ${VERCEL_PROJECT}, under the ${JUMP_DAYS + 1} the jump flag of vercel_hours_flags reads, so it counts only the 8 h line`);
  } catch (error) { errors.push(`function: ${error instanceof Error ? error.message : String(error)}`); }
  let dashboard: Dashboard | null = null;
  try {
    const response = await fetch(`${VIEWER}/api/dashboards/uid/${BOARD_UID}`, { headers: { authorization: auth }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GET dashboard ${BOARD_UID} answered ${response.status}`);
    dashboard = ((await response.json()) as { dashboard: Dashboard }).dashboard;
  } catch (error) { errors.push(`board: ${error instanceof Error ? error.message : String(error)}`, `endpoints: no board ${BOARD_UID} to read panel ${ENDPOINT_PANEL_ID} from`); }
  if (dashboard) {
    try {
      const answer = await query({ format: 1, ...endpointTarget(dashboard) }, now - DAY, now);
      if ("error" in answer) throw new Error(answer.error);
      rows = endpointRows(answer.frames);
    } catch (error) { errors.push(`endpoints: ${error instanceof Error ? error.message : String(error)}`); }
    try { panels = await checkPanels(dashboard, query, now); } catch (error) { errors.push(`board: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return withCharts(report(rows, panels, errors, fn, jump), await charts);
}

/** The duty card's lights, headline first. A count read over 0 calls or panels, or whose source failed, has n 0 and reads amber "not measured". */
export const statusLights = (board: StatusBoardOutput, day: FailuresOutput) => [
  light("endpoints failing for customers, last 24 h", board.metrics.failing_endpoints_24h, "<=", 0, "", board.n.failing_endpoints_24h),
  light("endpoints slower than their target, last 24 h", board.metrics.slow_endpoints_24h, "<=", 0, "", board.n.slow_endpoints_24h),
  light("customer calls answered 5xx, last full UTC day", day.metrics.customer_5xx_share_pct, "<=", 1, "%", day.n.customer_5xx_share_pct),
  brokenLight(board),
];

/**
 * The broken panels: the Grafana board's broken panels plus the PostHog charts short of POSTHOG_CHARTS matching. Not measured when either
 * read failed or read nothing, so a failed PostHog read never shows green.
 */
function brokenLight(board: StatusBoardOutput) {
  const panels = board.metrics.broken_panels_24h;
  const matching = board.metrics.posthog_charts_matching;
  const read = panels !== undefined && panels !== UNMEASURED && matching !== undefined && matching !== UNMEASURED;
  const n = read && board.n.broken_panels_24h && board.n.posthog_charts_matching ? board.n.broken_panels_24h + board.n.posthog_charts_matching : 0;
  return light("panels broken on the Grafana status board and the PostHog charts", read ? panels + Math.max(0, POSTHOG_CHARTS - matching) : undefined, "<=", 0, "", n);
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("portal-status-board: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const [board, day] = await Promise.all([measure(now), measureDay(now)]);
  await writeFile(output, JSON.stringify({ lights: statusLights(board, day), ...board, customer_day: day }, null, 2) + "\n");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
