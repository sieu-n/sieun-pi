import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { DutyMetric, FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { PG, REPO, SOURCE_DEADLINE_MS, grafanaClient, prodReader, readGrafanaAuth, settle, sqlRows, unmeasuredFlag, utc } from "./estate-reads.ts";
import { PROD_KEY_CMD } from "./portal-parity.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";

/**
 * The api portal vp chat's "DM outreach works" precheck (`node --import tsx scripts/duties/dm-outreach.ts`). No model call. Its one write is
 * a daily probe DM between two of our own Instagram accounts.
 * It answers what the owner checks by hand on https://api.virev.ai/playground/dm-playground: can a new conversation go out, does the page say so, and do sends go out.
 * 1. It reads `sendable_now` from the prod crawler's GET /ops/engage/health: the accounts the outreach claim can take whose exit passes the send's
 *    stored egress admission. On 11-20 at 18:34Z prod held 58 active accounts and no paid proxy, so no send could go out, while the census sum this
 *    duty read before (new plus active) kept it green.
 * 2. It finds the commit prod runs from the newest READY production deployment of the api-portal Vercel project (vercelApi in auto-sns-agent
 *    scripts/repo/env/vercel-blobs.mjs), reads `sendingState` from apps/api-portal/src/lib/server/engage-dm.ts at that commit, and runs it on the
 *    same answer, so a flag names a page that offers Start conversation while nothing can send, or shows Paused while sends can go.
 * 3. It reads prod ig_engage_messages through Grafana's estate_pg_prod (estate-reads.ts prodReader): outbound rows of the last 24 h whose
 *    status is failed or delivery_unknown. A daily_send_limit_reached refusal writes no row (fleet/budget charges before the row), and the query
 *    leaves one out if it ever does. When 24 h hold no send, it judges every send of the last 7 days instead.
 * 0. Before those reads it sends one probe DM through prod's POST https://api.virev.ai/v1/instagram/dm/outreach with the house org
 *    org_virev_d2_monitoring's key, then reads it back with Check conversation, so the 24 h read always holds a send. Prod sent 3 DMs in the
 *    30 days to 11-29 and none after 11-02, so d3 read not measured every day. The crawler picks the sender from prod's engage pool. The
 *    recipient is a staging engage account: our account store holds its row, its purchase batch and a login we made (credential_generation),
 *    and prod's claim cannot take it as its own sender. The client_token d3-probe-<UTC day>-<handle> makes a rerun on the same day free and
 *    silent. Instagram allows one message request until the person accepts (crawler errors.py RecipientRequestPendingError), so each day
 *    takes the staging account the probe reached longest ago, and a recipient-side refusal moves on to the next one.
 *
 * The targets (METRICS):
 * - sending_available >= 1: 1 when sendable_now is at least 1, the owner's p17 done line of a customer who can start a conversation.
 * - sendable_accounts >= 1: sendable_now itself.
 * - failed_sends_24h <= 0: a failed send is a customer's message that did not go out. 3 of 4 prod sends went out on 10-15 and the 4th failed
 *   ui_no_compose, so no failure is normal.
 * A source that failed makes the metrics it feeds read missValue() and adds a source_error flag. A day with no prod send judges the sends
 * of the last 7 days with a window item that names the newest send. Only 7 days with no send leave failed_sends_24h out with a gap item,
 * so the run reads not measured instead of met.
 *
 * The card's lights (`dmLights`): the day's probe DM first, green only when prod sent it and Check conversation read it back as sent, red
 * when prod refused it or it did not arrive, and amber "not measured" when no probe went out. A rerun on the same UTC day replays the
 * day's client_token, and prod refuses a replay too once the sender is paused: on 11-29 the probe went out at 19:08Z, Instagram challenged
 * its sender mana51318 at 19:10Z, and the 19:40Z rerun got 409 account_paused. That light stays red, since the org's DMs wait now, and its
 * value names the time the day's DM went out. Then sendable_now at 1 or more, and the
 * sends that failed in the window the run judged, 24 h or 7 days, at 0. A number whose source failed or that had no send to judge reads
 * amber "not measured". sending_available stays in `metrics` off the card, since it is 1 exactly when sendable_now is 1 or more. The
 * duty's definition is dm-outreach.duty.json beside this file.
 */

/** The numbers the run judges, each with its target. */
export const METRICS: readonly DutyMetric[] = [
  { key: "sending_available", label: "A customer can start a conversation now", op: ">=", target: 1 },
  { key: "sendable_accounts", label: "Prod accounts that can send now", op: ">=", target: 1 },
  { key: "failed_sends_24h", label: "Prod DM sends that failed", op: "<=", target: 0 },
];
const ENGAGE_DM = "apps/api-portal/src/lib/server/engage-dm.ts";
/** The refusal the duty leaves out of the failed sends: the owner's cap of 2 sends a day per account ("2/day/account", 10-12). */
export const DAILY_LIMIT_CODE = "daily_send_limit_reached";

export type Sending = "available" | "paused" | "unknown";
export type SendWindow = "24 hours" | "7 days";
export interface FailedSend { id: number; status: string; code: string; at: number }
export type Source = "prod deployment" | "prod sendingState" | "crawler engage health" | "prod sends" | "probe";
export const FEEDS: Readonly<Record<Source, readonly string[]>> = {
  "probe": [],
  "prod deployment": [],
  "prod sendingState": [],
  "crawler engage health": ["sending_available", "sendable_accounts"],
  "prod sends": ["failed_sends_24h"],
};
/** A staging engage account the probe may write to, with the account store facts that prove it is ours. */
export interface ProbeTarget { id: number; username: string; batch: string; generation: number }
/** A d3 probe DM that prod's outreach already took: its client_token and its created_at in ms. */
export interface PastProbe { token: string; at: number }
export type Probe =
  | { kind: "sent"; to: ProbeTarget; token: string; at: number; from?: string; status: string; arrived: boolean; conversation: number }
  | { kind: "refused"; to: ProbeTarget; token: string; at: number; status: number; code: string; refusals: string[];
      /** When prod took this token's DM earlier in the day, so this refusal is of a replay and the day's DM did go out. */
      sentAt?: number }
  | { kind: "skipped"; at: number; reason: string };
export interface DmData {
  now: number;
  probe?: Probe;
  sha?: string;
  sending?: Sending;
  sendable?: number;
  failed?: FailedSend[];
  /** The prod outbound sends that failed_sends_24h judged (sentSql), its sample size. */
  sent?: number;
  /** The window the sends were read over: 24 h, or 7 days when 24 h held no send. */
  window?: SendWindow;
  /** The newest judged send's created_at in ms, read when the window widened to 7 days. */
  newestAt?: number;
  /** The prod accounts /ops/engage/health judged for sendable_now: the sum of its census, the sample size of the two sending metrics. */
  accounts?: number;
  errors: { source: Source; message: string }[];
}

/**
 * The deployed `sendingState` as a module source: the function text plus the one-line top-level constants it names (HEALTH_TIMEOUT_MS in
 * a8f85b4206), with `crawler` taken from setCrawler. Throws when the file has no such function.
 */
export function sendingStateModule(source: string): string {
  const start = source.indexOf("export async function sendingState(");
  const end = start < 0 ? -1 : source.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error(`${ENGAGE_DM} has no sendingState function`);
  const fn = source.slice(start, end + 2);
  const consts = [...new Set(fn.match(/\b[A-Z][A-Z0-9_]+\b/g) ?? [])]
    .map(name => new RegExp(`^(?:export )?const ${name}\\b.*;$`, "m").exec(source)?.[0]?.replace(/^export /, ""))
    .filter((line): line is string => Boolean(line));
  return ["let crawler: (path: string, init?: unknown) => Promise<unknown>;", "export const setCrawler = (fetcher: typeof crawler) => { crawler = fetcher; };",
    "type Sending = 'available' | 'paused' | 'unknown';", ...consts, fn].join("\n");
}

/** Runs the deployed sendingState on one /ops/engage/health answer, shaped the way engage-dm.ts's crawler() returns it. */
export async function runSendingState(source: string, health: { status: number; body: unknown }): Promise<Sending> {
  const dir = await mkdtemp(join(tmpdir(), "dm-outreach-"));
  try {
    const file = join(dir, "sending-state.ts");
    await writeFile(file, sendingStateModule(source));
    const mod = await import(pathToFileURL(file).href) as { setCrawler: (fetcher: () => Promise<unknown>) => void; sendingState: () => Promise<Sending> };
    const body = health.body as { ok?: boolean; data?: unknown; error?: { code?: string; message?: string } } | null;
    const ok = health.status >= 200 && health.status < 300 && body?.ok !== false;
    mod.setCrawler(async () => ok ? { ok: true, status: health.status, data: body?.data ?? body }
      : { ok: false, status: health.status, error: { code: body?.error?.code ?? "upstream_unavailable", message: body?.error?.message ?? "" } });
    return await mod.sendingState();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The accounts a new outreach can claim and send from now, from a /ops/engage/health answer; throws when it has no sendable_now. */
export function sendableOf(body: unknown): number {
  const data = (body as { data?: unknown } | null)?.data ?? body;
  const sendable = (data as { sendable_now?: unknown } | null)?.sendable_now;
  if (typeof sendable !== "number" || !Number.isFinite(sendable)) throw new Error("GET /ops/engage/health has no sendable_now");
  return sendable;
}

/** The prod accounts a /ops/engage/health answer judged: the sum of its census by status, 0 when it has none. */
export function accountsOf(body: unknown): number {
  const data = (body as { data?: unknown } | null)?.data ?? body;
  const census = (data as { census?: Record<string, unknown> } | null)?.census ?? {};
  return Object.values(census).reduce<number>((sum, count) => sum + (typeof count === "number" && Number.isFinite(count) ? count : 0), 0);
}

/** The outbound sends of the window that did not go out, as one TSV row each: id, status, code, created_at in ms. */
export const failedSql = (window: SendWindow) => `select m.id, m.status, coalesce(nullif(m.last_error_code, ''), nullif(m.error, ''), 'none') as error, round(extract(epoch from m.created_at) * 1000) as at
from ig_engage_messages m join ig_engage_accounts a on a.id = m.account_id
where a.world = 'prod' and m.direction = 'out' and m.status in ('failed', 'delivery_unknown') and m.created_at > now() - interval '${window}'
  and coalesce(m.last_error_code, m.error, '') not like '${DAILY_LIMIT_CODE}%'
order by m.id`;

/** The outbound sends of the window that failedSql judges, failed or not: one row with the count and the newest created_at in ms (empty when none). */
export const sentSql = (window: SendWindow) => `select count(*), coalesce(round(extract(epoch from max(m.created_at)) * 1000)::text, '') from ig_engage_messages m join ig_engage_accounts a on a.id = m.account_id
where a.world = 'prod' and m.direction = 'out' and m.created_at > now() - interval '${window}'
  and coalesce(m.last_error_code, m.error, '') not like '${DAILY_LIMIT_CODE}%'`;

/** The short code of a stored error: "WebSendError: ui_no_compose: no New message control" becomes "WebSendError: ui_no_compose". */
export const codeOf = (error: string): string => error.split(": ").slice(0, 2).join(": ").slice(0, 80);

export function failedOf(tsv: string): FailedSend[] {
  return tsv.split("\n").filter(line => line.trim()).map(line => {
    const [id, status, error, at] = line.split("\t");
    if (!id || !status || error === undefined || !at || !Number.isFinite(Number(id)) || !Number.isFinite(Number(at))) throw new Error(`prod sends: unexpected row ${line.slice(0, 80)}`);
    return { id: Number(id), status, code: codeOf(error), at: Number(at) };
  });
}

// ---- the daily probe ----

export const PROBE_PREFIX = "d3-probe-";
/** Instagram's answers about the person, not our send path: the next of our accounts may still take the day's probe (dm.ts DM_FAILURES). */
export const RECIPIENT_REFUSALS: ReadonlySet<string> = new Set(["recipient_pending", "recipient_not_found", "message_undeliverable"]);
export const probeDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
export const probeToken = (day: string, handle: string): string => `${PROBE_PREFIX}${day}-${handle}`;
/** The handle a probe token names: d3-probe-2026-11-29-yumekaakiho is yumekaakiho. */
export const probeHandle = (token: string): string => token.slice(PROBE_PREFIX.length + "YYYY-MM-DD-".length);
export const probeText = (day: string): string => `virev d3 daily DM check ${day} (internal test between our own accounts, please ignore)`;

/**
 * Our staging engage accounts: bought in a batch we hold (source_batch), logged in by our crawler (credential_generation) and holding a
 * valid Instagram browser jar of that login (ig_engage_browser_jars). Rows: id, username, source_batch, credential_generation.
 */
export const ourAccountsSql = `select a.id, a.username, a.source_batch, a.credential_generation from ig_engage_accounts a
where a.world = 'staging' and a.status = 'active' and a.credential_generation > 0 and coalesce(a.source_batch, '') <> ''
  and exists (select 1 from ig_engage_browser_jars j where j.account_id = a.id and j.valid) order by a.id`;
/** The prod accounts an outreach claim can take as its sender. */
export const prodSendersSql = `select lower(username) from ig_engage_accounts where world = 'prod' and status = 'active'`;
export const pastProbesSql = `select client_token, round(extract(epoch from created_at) * 1000) from ig_engage_messages
where direction = 'out' and client_token like '${PROBE_PREFIX}%' order by created_at`;
export const probeSenderSql = (token: string) => `select a.username from ig_engage_messages m join ig_engage_accounts a on a.id = m.account_id
where m.client_token = '${token.replace(/'/g, "''")}' order by m.id desc limit 1`;

export function ourAccountsOf(rows: readonly Record<string, unknown>[]): ProbeTarget[] {
  return rows.map(row => {
    const [id, username, batch, generation] = [Number(row.id), String(row.username ?? "").toLowerCase(), String(row.source_batch ?? ""), Number(row.credential_generation)];
    if (!Number.isFinite(id) || !/^[a-z0-9._]{1,30}$/.test(username) || !batch || !(generation > 0)) throw new Error(`probe: unexpected staging account row ${JSON.stringify(row).slice(0, 120)}`);
    return { id, username, batch, generation };
  });
}

export function pastProbesOf(tsv: string): PastProbe[] {
  return tsv.split("\n").filter(line => line.trim()).map(line => {
    const [token = "", at = ""] = line.split("\t");
    if (!token.startsWith(PROBE_PREFIX) || !Number.isFinite(Number(at))) throw new Error(`probe: unexpected past probe row ${line.slice(0, 80)}`);
    return { token, at: Number(at) };
  });
}

/**
 * The accounts the day's probe tries, in order. A probe already taken today keeps its recipient, so a rerun replays the same client_token.
 * Otherwise every account of ours that prod cannot send from, the one the probe reached longest ago (or never) first.
 */
export function probeRecipients(day: string, ours: readonly ProbeTarget[], prodSenders: ReadonlySet<string>, past: readonly PastProbe[]): ProbeTarget[] {
  const open = ours.filter(account => !prodSenders.has(account.username));
  const today = past.find(probe => probe.token.startsWith(`${PROBE_PREFIX}${day}-`));
  if (today) return open.filter(account => account.username === probeHandle(today.token));
  const last = new Map<string, number>();
  for (const probe of past) last.set(probeHandle(probe.token), Math.max(last.get(probeHandle(probe.token)) ?? 0, probe.at));
  return [...open].sort((a, b) => (last.get(a.username) ?? 0) - (last.get(b.username) ?? 0) || a.id - b.id);
}

const ours = (to: ProbeTarget) => `${to.username} (our staging engage account ${to.id}, batch ${to.batch.split("/")[0]}, valid login jar, generation ${to.generation})`;

/** The probe's one line: "probe DM <from> to <to> at <time>: sent/arrived". */
export function probeExcerpt(probe: Probe): string {
  if (probe.kind === "skipped") return `probe DM not sent at ${utc(probe.at)}: ${probe.reason}`;
  if (probe.kind === "refused") return `probe DM to ${ours(probe.to)} at ${utc(probe.at)}: refused ${probe.status} ${probe.code}, ${probe.sentAt === undefined ? "nothing sent" : `a replay of the DM prod took at ${utc(probe.sentAt)}`}${probe.refusals.length ? `; before it ${probe.refusals.join(", ")}` : ""}`;
  return `probe DM ${probe.from ?? "an unread sender"} to ${ours(probe.to)} at ${utc(probe.at)}: ${probe.status === "sent" ? "sent" : `status ${probe.status}`}, ${probe.arrived ? "arrived" : "not arrived"} (conversation ${probe.conversation}, ${probe.token})`;
}

/** The duty's metrics and flags from what the sources returned. */
export function report(data: DmData, dutyMetrics: readonly DutyMetric[]): PrecheckOutput & { n: Record<string, number> } {
  const at = data.now;
  const flagged: FlaggedSlice[] = [];
  const metrics: Record<string, number> = {};
  const unmeasured = new Set<string>();
  for (const error of data.errors) {
    for (const key of FEEDS[error.source]) unmeasured.add(key);
    flagged.push({ at, kind: "source_error", excerpt: `${error.source}: ${error.message}`.slice(0, 300) });
  }
  if (data.probe) flagged.push({ at, kind: "probe", excerpt: probeExcerpt(data.probe).slice(0, 300) });
  const sha = data.sha?.slice(0, 10) ?? "unknown";
  if (data.sendable !== undefined) {
    metrics.sending_available = data.sendable >= 1 ? 1 : 0;
    metrics.sendable_accounts = data.sendable;
    if (data.sendable < 1) flagged.push({ at, kind: "no_capacity", excerpt: "no prod account can send a new outreach now: GET /ops/engage/health sendable_now is 0, so no account the outreach claim can take passes the send's egress admission" });
  }
  if (data.sending && data.sendable !== undefined) {
    const page = `sendingState at prod's deployed ${sha} answers ${data.sending} while sendable_now is ${data.sendable}`;
    if (data.sending !== "paused" && data.sendable < 1) flagged.push({ at, kind: "page_offers_start", excerpt: `the prod DM playground keeps Start conversation enabled while nothing can send: ${page}` });
    if (data.sending === "paused" && data.sendable >= 1) flagged.push({ at, kind: "paused", excerpt: `the prod DM playground shows Paused while sends can go: ${page}` });
  }
  // A day with no send judges the sends of the last 7 days, and only 7 days with none leave failed_sends_24h out, so the run reads not
  // measured: from 11-25 to 11-28 it read 0 failed of 0 sent and met in 4 runs (fable auditor, ~/work/fable-waste-look-261129/alerts.md
  // row 6). A failed row is still a send, so it never reads 0 samples.
  const noSends = data.failed !== undefined && !data.sent && !data.failed.length;
  const span = data.window === "7 days" ? "7 days" : "24 h";
  if (data.failed && !noSends) metrics.failed_sends_24h = data.failed.length;
  if (data.failed) {
    const codes = new Map<string, number>();
    for (const send of data.failed) codes.set(send.code, (codes.get(send.code) ?? 0) + 1);
    if (noSends) flagged.push({ at, kind: "gap", excerpt: `failed_sends_24h is not measured: prod sent no outbound DM in ${span}, so there is no send to judge` });
    else if (span === "7 days") flagged.push({ at, kind: "window", excerpt: `failed_sends_24h judged the ${data.sent ?? 0} prod DM sends of the last 7 days, because 24 h held none; the newest went out ${data.newestAt === undefined ? "at an unread time" : utc(data.newestAt)}` });
    if (data.failed.length) flagged.push({ at, kind: "failed_sends", excerpt: `${data.failed.length} prod DM sends did not go out in ${span}: ${[...codes].map(([code, count]) => `${code} x${count}`).join(", ")}; messages ${data.failed.map(send => `${send.id} ${send.status} ${utc(send.at)}`).join(", ")}`.slice(0, 300) });
  }
  const replaced = settle(dutyMetrics.filter(metric => !(noSends && metric.key === "failed_sends_24h")), metrics, unmeasured);
  if (replaced.length) flagged.push(unmeasuredFlag(replaced, at));
  const accounts = data.sendable === undefined ? 0 : data.accounts ?? 0;
  const n = { sending_available: accounts, sendable_accounts: accounts, failed_sends_24h: data.failed ? data.sent ?? 0 : 0 };
  return { metrics, flagged, n };
}

type Light = ReturnType<typeof light>;

/** The probe DM's light: green when prod sent it and Check conversation read it back as sent, amber when no probe went out. */
export function probeLight(probe: Probe | undefined): Light {
  const base = { label: "today's probe DM", target: "sent and arrived" };
  if (!probe || probe.kind === "skipped") return { ...base, value: "not measured", color: "amber" };
  if (probe.kind === "refused") return { ...base, value: `${probe.sentAt === undefined ? "refused" : `sent ${utc(probe.sentAt)}, a replay now is refused`}, ${probe.status} ${probe.code}`, color: "red" };
  return probe.arrived ? { ...base, value: "sent and arrived", color: "green" } : { ...base, value: `status ${probe.status}, not arrived`, color: "red" };
}

/** The duty card's lights, headline first. A number whose source failed has n 0, and one with no send to judge has no value: both read amber. */
export const dmLights = (data: DmData, { metrics, n }: { metrics: Record<string, number>; n: Record<string, number> }): Light[] => [
  probeLight(data.probe),
  light("prod accounts that can send now", metrics.sendable_accounts, ">=", 1, "", n.sendable_accounts),
  light(`sends that failed, last ${data.window === "7 days" ? "7 days" : "24 h"}`, metrics.failed_sends_24h, "<=", 0, "", n.failed_sends_24h),
];

// ---- I/O ----

const sh = (command: string, cwd: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
  execFile("/bin/sh", ["-c", command], { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, signal }, (error, stdout, stderr) =>
    error ? reject(new Error(`${error.message.split("\n")[0]} ${String(stderr).trim().slice(-200)}`)) : resolve(stdout));
});

const PORTAL = "https://api.virev.ai";

/** POSTs or GETs one prod /v1 DM call with the house key: its status, and its `data` on a 2xx or its error body otherwise. */
async function portal(key: string, path: string, signal: AbortSignal, body?: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const response = await fetch(`${PORTAL}${path}`, {
    method: body === undefined ? "GET" : "POST", signal,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const answer = await response.json().catch(() => null) as { data?: Record<string, unknown> } & Record<string, unknown> | null;
  return { status: response.status, body: response.ok ? answer?.data ?? null : answer };
}

const errorCode = (body: Record<string, unknown> | null): string => String((body?.error as { code?: unknown } | undefined)?.code ?? "no error code");

/**
 * The day's probe: one Send outreach to the first account of ours that takes it, then Check conversation on it. Every outcome is a Probe,
 * so a refusal, a missing key or no account of ours reads as an item, never a thrown run.
 */
async function sendProbe(now: number, signal: AbortSignal, read: (sql: string) => Promise<string>, staging: (sql: string) => Promise<Record<string, unknown>[]>): Promise<Probe> {
  const day = probeDay(now);
  const [rows, senders, past] = await Promise.all([staging(ourAccountsSql), read(prodSendersSql), read(pastProbesSql)]);
  const taken = pastProbesOf(past);
  const targets = probeRecipients(day, ourAccountsOf(rows), new Set(senders.split("\n").map(line => line.trim()).filter(Boolean)), taken);
  if (!targets.length) return { kind: "skipped", at: now, reason: "no active staging engage account with our login that prod cannot send from" };
  const key = process.env.VIREV_API_KEY_PROD_MONITOR?.trim() || (await sh(PROD_KEY_CMD, REPO, signal)).trim();
  if (!key.startsWith("kb_live_")) return { kind: "skipped", at: now, reason: "no org_virev_d2_monitoring key (VIREV_API_KEY_PROD_MONITOR)" };
  const refusals: string[] = [];
  for (const to of targets) {
    const token = probeToken(day, to.username);
    const at = Date.now();
    const sent = await portal(key, "/v1/instagram/dm/outreach", signal, { to: to.username, text: probeText(day), client_token: token });
    if (sent.status !== 200) {
      const code = errorCode(sent.body);
      if (RECIPIENT_REFUSALS.has(code) && to !== targets.at(-1)) { refusals.push(`${to.username} ${code}`); continue; }
      const sentAt = taken.find(probe => probe.token === token)?.at;
      return { kind: "refused", to, token, at, status: sent.status, code, refusals, ...(sentAt === undefined ? {} : { sentAt }) };
    }
    const conversation = Number(sent.body?.id);
    const checked = await portal(key, `/v1/instagram/dm/conversations/${conversation}`, signal);
    const messages = (checked.body?.messages ?? sent.body?.messages ?? []) as { client_token?: unknown; status?: unknown; sent_at?: unknown }[];
    const message = messages.find(one => one.client_token === token);
    const status = String(message?.status ?? (sent.body?.sent as { status?: unknown } | undefined)?.status ?? "unknown");
    const from = (await read(probeSenderSql(token)).catch(() => "")).trim().split("\n")[0] || undefined;
    const sentAt = Date.parse(String(message?.sent_at ?? ""));
    return { kind: "sent", to, token, at: Number.isFinite(sentAt) ? sentAt : at, ...(from ? { from } : {}), status, arrived: checked.status === 200 && status === "sent", conversation };
  }
  return { kind: "skipped", at: now, reason: "no account of ours was left to try" };
}

async function measure(now: number, signal: AbortSignal): Promise<DmData> {
  const data: DmData = { now, errors: [] };
  const step = async <T>(source: Source, run: () => Promise<T>): Promise<T | undefined> => {
    try { return await run(); } catch (error) { data.errors.push({ source, message: error instanceof Error ? error.message : String(error) }); return undefined; }
  };
  const prod = JSON.parse(await readFile(join(REPO, "apps/specs/envs/prod.json"), "utf8")) as { urls: { crawler: string }; keySources: Record<string, { cmd: string }> };
  const grafana = async () => grafanaClient(fetch, await readGrafanaAuth(), now, signal);
  // The probe goes first, so the prod sends read below judges it.
  const probe = await step("probe", async () => {
    const query = await grafana();
    return sendProbe(now, signal, prodReader(query), sql => sqlRows(query, PG.staging, sql));
  });
  if (probe) data.probe = probe;
  const [sha, health, failed] = await Promise.all([
    step("prod deployment", async () => {
      const vercel = await import(pathToFileURL(join(REPO, "scripts/repo/env/vercel-blobs.mjs")).href) as {
        vercelApi: (path: string, options: { query: Record<string, string> }) => Promise<{ deployments?: { meta?: { githubCommitSha?: string } }[] }>;
        TEAM_ID: string; APPS: Record<string, { projectId: string }>;
      };
      const answer = await vercel.vercelApi("/v6/deployments", { query: { projectId: vercel.APPS["api-portal"]!.projectId, teamId: vercel.TEAM_ID, target: "production", state: "READY", limit: "1" } });
      const commit = answer.deployments?.[0]?.meta?.githubCommitSha;
      if (!commit || !/^[0-9a-f]{40}$/.test(commit)) throw new Error("the newest READY api-portal production deployment names no commit");
      return commit;
    }),
    step("crawler engage health", async () => {
      const key = (await sh(prod.keySources.CRAWLER_API_KEY!.cmd, REPO, signal)).trim();
      const response = await fetch(`${prod.urls.crawler}/ops/engage/health`, { headers: { "X-API-Key": key }, signal });
      const body = await response.json().catch(() => null) as unknown;
      if (response.status !== 200) throw new Error(`GET ${prod.urls.crawler}/ops/engage/health gave HTTP ${response.status}`);
      return { status: response.status, body };
    }),
    step("prod sends", async () => {
      const read = prodReader(await grafana());
      const sends = async (window: SendWindow) => {
        const [rows, count] = await Promise.all([read(failedSql(window)), read(sentSql(window))]);
        const [total = "", newest = ""] = count.trim().split("\t");
        const sent = Number(total);
        if (!total || !Number.isFinite(sent)) throw new Error(`prod sends: the count of ${window} sends read ${count.slice(0, 80)}`);
        return { failed: failedOf(rows), sent, window, ...(newest && Number.isFinite(Number(newest)) ? { newestAt: Number(newest) } : {}) };
      };
      const day = await sends("24 hours");
      return day.sent || day.failed.length ? day : sends("7 days");
    }),
  ]);
  if (sha) data.sha = sha;
  if (failed) Object.assign(data, failed);
  if (health) {
    const sendable = await step("crawler engage health", async () => sendableOf(health.body));
    if (sendable !== undefined) { data.sendable = sendable; data.accounts = accountsOf(health.body); }
  }
  if (sha && health) {
    const sending = await step("prod sendingState", async () => {
      const source = await sh(`git cat-file -e ${sha}^{commit} 2>/dev/null || git fetch --quiet origin main; git show ${sha}:${ENGAGE_DM}`, REPO, signal);
      return runSendingState(source, health);
    });
    if (sending) data.sending = sending;
  }
  return data;
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("dm-outreach: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const data = await measure(now, AbortSignal.timeout(SOURCE_DEADLINE_MS));
  const result = report(data, METRICS);
  await writeFile(output, JSON.stringify({ lights: dmLights(data, result), ...result }, null, 2) + "\n");
  process.stdout.write(`dm-outreach: ${Object.entries(result.metrics).map(([key, value]) => `${key}=${value}`).join(" ")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
