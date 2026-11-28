import { writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { ROUTE_P90_TARGET_S } from "./customer-api-failures.ts";
import { DAY, GRAFANA, UNMEASURED, readGrafanaAuth } from "./estate-reads.ts";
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
 * Customer calls are keyed `crawl_read` rows of product.customer_usage_events, the view that leaves out every org of auto-sns-agent
 * convex/org/houseOrgs.json, less the org_test_ orgs a prod proof makes as paying customers: the filter of the alert
 * api-portal-customer-calls-failing and board 52 (auto-sns-agent b046150074). On 11-25 one proof org ran 20 of the day's 21 Bing calls. The board and
 * this file read Grafana through prod Vent with the grafana-read key: grafana-viewer (Main Org, where the board lives) for the board and its queries.
 */

export const BOARD_UID = "virev-api-portal";
const VIEWER = GRAFANA.replace(/grafana-agents$/, "grafana-viewer");
const CLICKHOUSE = { uid: "estate_ch_prod", type: "grafana-clickhouse-datasource" };
/** The owner's latency bar for an endpoint, from p26 (11-25): youtube/channel_shorts answered p90 25 s and its fix targets 15 s. */
export const SLOW_P90_S = 15;
/** The org prefix of a prod proof job's throwaway orgs, which are not in houseOrgs.json because they pay like customers. */
export const PROOF_ORG_PREFIX = "org_test_";
/**
 * An endpoint's p90 target: d4's ROUTE_P90_TARGET_S entry for its operation id (search/bing is search.bing, 22 s, because the crawler gives
 * up on a Bing decoy at 20 s), else SLOW_P90_S. d4 owns the table, so both duties hold a route to one number.
 */
export const p90TargetS = (endpoint: string): number =>
  (ROUTE_P90_TARGET_S as Record<string, number>)[endpoint.replaceAll("/", ".")] ?? SLOW_P90_S;
export const FAILED_PCT = 5;
/** The board's endpoint table skips an endpoint with fewer calls in its range, because a p90 of a few calls is its slowest call. */
export const MIN_CALLS = 20;
/** The 4xx codes that are our refusal, not the caller's mistake: the list of board panel 20 "Which endpoints fail or answer slowly?". */
export const OUR_4XX = ["rate_limited", "crawl_unpaid_paused", "not_cached", "target_refused", "acquisition_credential_unavailable", "scrape_blocked", "login_required"];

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

export interface EndpointRow { endpoint: string; calls: number; oursFailed: number; p90S: number; topError: string; lastMs: number }
export interface PanelCheck { id: number; title: string; problem?: "error" | "no_data"; detail?: string }

const quote = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
const ourFailure = `http_status >= 500 OR (http_status >= 400 AND error_code IN (${OUR_4XX.map(quote).join(", ")}))`;

export const endpointSql = (): string => [
  "SELECT replaceRegexpOne(route, '^/api/(live/)?', '') AS endpoint, count() AS calls,",
  `countIf(${ourFailure}) AS ours_failed, round(quantile(0.9)(duration_ms) / 1000, 2) AS p90_s,`,
  `topKIf(1)(concat(toString(http_status), ' ', if(error_code = '', 'no code', error_code)), ${ourFailure})[1] AS top_error,`,
  "toUnixTimestamp64Milli(max(ts)) AS last_ms",
  "FROM product.customer_usage_events",
  `WHERE $__timeFilter(ts) AND action = 'crawl_read' AND api_key_id != '' AND NOT startsWith(org_id, ${quote(PROOF_ORG_PREFIX)})`,
  `GROUP BY endpoint HAVING calls >= ${MIN_CALLS} ORDER BY p90_s DESC`,
].join("\n");

/**
 * The precheck output with `n`, what each duty metric read (agent factory's sampleSize in apps/chat/scripts/duties/agent-boards.ts): the
 * customer calls of the endpoints with MIN_CALLS or more for the two endpoint counts, and the panels checked for broken_panels_24h.
 */
export type StatusBoardOutput = PrecheckOutput & { n: Record<string, number> };

export function report(rows: EndpointRow[], panels: PanelCheck[], errors: string[], fn: FunctionTime | null = null,
  jump: FunctionJump | null = null): StatusBoardOutput {
  const slow = rows.filter(row => row.p90S > p90TargetS(row.endpoint));
  const failing = rows.filter(row => (100 * row.oursFailed) / row.calls > FAILED_PCT);
  const broken = panels.filter(panel => panel.problem);
  const failedPct = (row: EndpointRow): number => Math.round((1000 * row.oursFailed) / row.calls) / 10;
  const line = (row: EndpointRow): string => `${row.endpoint}: ${row.calls} customer calls in 24 h, p90 ${row.p90S} s against ${p90TargetS(row.endpoint)} s, ${failedPct(row)}% failed on our side` +
    `${row.topError ? ` (most often ${row.topError})` : ""}.`;
  const newest = (list: EndpointRow[]): number | undefined => list.length ? Math.max(...list.map(row => row.lastMs)) : undefined;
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
  const lastEventAt: Record<string, number> = {};
  const slowAt = newest(slow);
  const failingAt = newest(failing);
  if (slowAt) lastEventAt.slow_endpoints_24h = slowAt;
  if (failingAt) lastEventAt.failing_endpoints_24h = failingAt;
  return { metrics, flagged, lastEventAt, windowMs: { slow_endpoints_24h: DAY, failing_endpoints_24h: DAY, vercel_hours_flags: DAY }, n };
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

/** Each panel of the board, its repeat copies run once per value, with the first error or "no data" when nothing came back. */
export async function checkPanels(dashboard: { panels: Panel[]; templating?: { list?: Record<string, unknown>[] } }, query: Query, now: number): Promise<PanelCheck[]> {
  const vars: Record<string, string> = {};
  const repeats: Record<string, string[]> = {};
  for (const variable of dashboard.templating?.list ?? []) {
    const name = String(variable.name);
    if (variable.type === "constant") vars[name] = String(variable.query);
  }
  for (const variable of dashboard.templating?.list ?? []) {
    if (variable.type !== "query") continue;
    const name = String(variable.name);
    const answer = await query({ datasource: variable.datasource, rawSql: substitute(variable.query, vars), format: 1 }, now - DAY, now);
    repeats[name] = "error" in answer ? [] : frameRows(answer.frames).map(row => String(Object.values(row)[0]));
  }
  const flat = (panels: Panel[]): Panel[] => panels.flatMap(panel => [panel, ...flat(panel.panels ?? [])]);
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

export async function measure(now: number): Promise<StatusBoardOutput> {
  const errors: string[] = [];
  let rows: EndpointRow[] = [];
  let panels: PanelCheck[] = [];
  const auth = await readGrafanaAuth().catch((error: unknown) => { errors.push(`endpoints and board: grafana-read key: ${String(error)}`); return null; });
  if (!auth) return report([], [], ["endpoints: no grafana-read key", "board: no grafana-read key", "function: no grafana-read key", ...errors]);
  const query: Query = async (target, from, to) => {
    const response = await fetch(`${VIEWER}/api/ds/query`, {
      method: "POST", signal: AbortSignal.timeout(60_000), headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ queries: [{ ...target, refId: "A" }], from: String(from), to: String(to) }),
    });
    const body = await response.json().catch(() => null) as { results?: { A?: { error?: string; frames?: Frame[] } }; message?: string } | null;
    const result = body?.results?.A;
    return !response.ok || !result || result.error ? { error: `Grafana HTTP ${response.status}: ${String(result?.error ?? body?.message ?? "no result").slice(0, 200)}` } : { frames: result.frames ?? [] };
  };
  try {
    const answer = await query({ datasource: CLICKHOUSE, rawSql: endpointSql(), format: 1 }, now - DAY, now);
    if ("error" in answer) throw new Error(answer.error);
    rows = frameRows(answer.frames).map(row => ({ endpoint: String(row.endpoint), calls: Number(row.calls), oursFailed: Number(row.ours_failed),
      p90S: Number(row.p90_s), topError: String(row.top_error ?? ""), lastMs: Number(row.last_ms) }));
  } catch (error) { errors.push(`endpoints: ${error instanceof Error ? error.message : String(error)}`); }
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
  try {
    const response = await fetch(`${VIEWER}/api/dashboards/uid/${BOARD_UID}`, { headers: { authorization: auth }, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`GET dashboard ${BOARD_UID} answered ${response.status}`);
    panels = await checkPanels(((await response.json()) as { dashboard: Parameters<typeof checkPanels>[0] }).dashboard, query, now);
  } catch (error) { errors.push(`board: ${error instanceof Error ? error.message : String(error)}`); }
  return report(rows, panels, errors, fn, jump);
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("portal-status-board: OUTPUT_FILE is not set\n"); process.exit(2); }
  await writeFile(output, JSON.stringify(await measure(Date.now()), null, 2) + "\n");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) await main();
