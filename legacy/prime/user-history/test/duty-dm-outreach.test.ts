// Guards the DM outreach works duty (d3 of the api portal vp chat). On 11-20 at 18:34Z prod's GET /ops/engage/health held 58 active accounts
// and no paid proxy, so no outreach could send, while the portal and this duty counted census.new plus census.active and read green. The duty
// reads the crawler's sendable_now, runs the deployed sendingState on the same answer, and counts failed sends (10-15 ui_no_compose).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DutyMetric } from "../src/shared/chat-duties.ts";
import { judge } from "../src/shared/chat-duties.ts";
import { codeOf, failedOf, failedSql, report, runSendingState, sendableOf, sentSql } from "../scripts/duties/dm-outreach.ts";

/** sendingState as prod runs it on 11-20, counting census.new plus census.active, and as auto-sns-agent dev/sieun has it after it read sendable_now. */
const CENSUS_SUM = `export async function sendingState(who: Record<string, string>): Promise<Sending> {
	const out = await crawler('/ops/engage/health', who);
	if (!out.ok) return 'unknown';
	const census = (out.data as { census?: Record<string, unknown> } | null)?.census;
	const counts = [census?.new, census?.active];
	if (!counts.every((n): n is number => typeof n === 'number')) return 'unknown';
	return counts.some((n) => n > 0) ? 'available' : 'paused';
}
`;
const SENDABLE = `export async function sendingState(who: Record<string, string>): Promise<Sending> {
	const out = await crawler('/ops/engage/health', who);
	if (!out.ok) return 'unknown';
	const sendable = (out.data as { sendable_now?: unknown } | null)?.sendable_now;
	if (typeof sendable !== 'number') return 'unknown';
	return sendable > 0 ? 'available' : 'paused';
}
`;
/** GET /ops/engage/health on prod, 11-20 18:34Z, with the sendable_now the crawler now answers. */
const HEALTH = { status: 200, body: { ok: true, data: { census: { new: 0, active: 58, parked: 103 }, claimable_now: 0, admissible_now: 0, sendable_now: 0 } } };
const METRICS: DutyMetric[] = [
  { key: "sending_available", label: "", op: ">=", target: 1, headline: true },
  { key: "sendable_accounts", label: "", op: ">=", target: 1 },
  { key: "failed_sends_24h", label: "", op: "<=", target: 0 },
];
const NOW = Date.parse("2026-11-20T18:40:00Z");
const SHA = "a8f85b4206990cd73b4adbb87a88f04af8507040";

test("with nothing sendable the duty reads red and flags a deployed page that still offers Start conversation (prod 11-20 18:34Z)", async () => {
  assert.equal(await runSendingState(CENSUS_SUM, HEALTH), "available");
  assert.equal(await runSendingState(SENDABLE, HEALTH), "paused");
  const output = report({ now: NOW, sha: SHA, sending: "available", sendable: sendableOf(HEALTH.body), failed: [], sent: 1, errors: [] }, METRICS);
  assert.deepEqual(output.metrics, { sending_available: 0, sendable_accounts: 0, failed_sends_24h: 0 });
  assert.ok(output.flagged!.some(flag => flag.kind === "no_capacity"));
  assert.match(output.flagged!.find(flag => flag.kind === "page_offers_start")!.excerpt, /deployed a8f85b4206 answers available while sendable_now is 0/);
});

test("with an account to send from the duty reads green, and a page that shows Paused is flagged", () => {
  const output = report({ now: NOW, sha: SHA, sending: "paused", sendable: 3, failed: [], sent: 1, errors: [] }, METRICS);
  assert.deepEqual(output.metrics, { sending_available: 1, sendable_accounts: 3, failed_sends_24h: 0 });
  assert.match(output.flagged!.find(flag => flag.kind === "paused")!.excerpt, /answers paused while sendable_now is 3/);
  assert.deepEqual(report({ now: NOW, sha: SHA, sending: "available", sendable: 3, failed: [], sent: 4, errors: [] }, METRICS).flagged, []);
});

test("the 10-15 ui_no_compose send counts as failed", () => {
  const failed = failedOf("1\tfailed\tWebSendError: ui_no_compose: no New message control on this page\t1792095503599\n");
  assert.deepEqual(failed.map(send => send.code), ["WebSendError: ui_no_compose"]);
  const output = report({ now: NOW, sendable: 1, failed, errors: [] }, METRICS);
  assert.equal(output.metrics.failed_sends_24h, 1);
  assert.match(output.flagged!.find(flag => flag.kind === "failed_sends")!.excerpt, /WebSendError: ui_no_compose x1/);
  assert.equal(codeOf("daily_send_limit_reached"), "daily_send_limit_reached");
});

test("an unread source misses every metric it feeds instead of reading green, and a crawler without sendable_now is unread", () => {
  assert.throws(() => sendableOf({ ok: true, data: { census: { new: 0, active: 58 } } }), /no sendable_now/);
  const output = report({ now: NOW, failed: [], sent: 1, errors: [{ source: "crawler engage health", message: "GET /ops/engage/health has no sendable_now" }] }, METRICS);
  assert.ok(output.metrics.sending_available! < 1);
  assert.ok(output.metrics.sendable_accounts! < 1);
  assert.equal(output.metrics.failed_sends_24h, 0);
  assert.ok(output.flagged!.some(flag => flag.kind === "source_error"));
});

test("n is the census accounts health judged and the 24 h sends read, and a day with no send reads n 0 and says so (c249)", () => {
  const out = report({ now: NOW, sendable: 0, accounts: 161, failed: [], sent: 0, errors: [] }, METRICS);
  assert.deepEqual(out.n, { sending_available: 161, sendable_accounts: 161, failed_sends_24h: 0 });
  assert.match(out.flagged!.find(slice => slice.kind === "gap")!.excerpt, /no outbound DM in 24 h/);
  const unread = report({ now: NOW, errors: [{ source: "crawler engage health", message: "HTTP 502" }, { source: "prod sends", message: "HTTP 500" }] }, METRICS);
  assert.deepEqual(unread.n, { sending_available: 0, sendable_accounts: 0, failed_sends_24h: 0 });
});

test("a day with no prod send judges the sends of the last 7 days and counts them in n (fable auditor 11-29)", () => {
  const failed = failedOf("7\tfailed\tWebSendError: ui_no_compose: no New message control\t1795500000000\n");
  const out = report({ now: NOW, sendable: 3, accounts: 161, failed, sent: 4, window: "7 days", newestAt: Date.parse("2026-11-18T09:12:00Z"), errors: [] }, METRICS);
  assert.equal(out.metrics.failed_sends_24h, 1);
  assert.equal(out.n.failed_sends_24h, 4);
  assert.match(out.flagged!.find(slice => slice.kind === "window")!.excerpt, /4 prod DM sends of the last 7 days, because 24 h held none; the newest went out 11-18 09:12Z/);
  assert.match(out.flagged!.find(slice => slice.kind === "failed_sends")!.excerpt, /did not go out in 7 days/);
  assert.ok(!out.flagged!.some(slice => slice.kind === "gap"));
  assert.equal(judge(METRICS, out).verdict, "missed");
  const clean = report({ now: NOW, sendable: 3, accounts: 161, failed: [], sent: 2, window: "7 days", newestAt: Date.parse("2026-11-18T09:12:00Z"), errors: [] }, METRICS);
  assert.equal(clean.metrics.failed_sends_24h, 0);
  assert.equal(judge(METRICS, clean).verdict, "met");
});

test("the send SQL reads the window it is given, and the count also returns the newest send's time", () => {
  assert.match(failedSql("7 days"), /interval '7 days'/);
  assert.match(sentSql("7 days"), /interval '7 days'/);
  assert.match(sentSql("24 hours"), /max\(m\.created_at\)/);
});

test("7 days with no prod send leave failed_sends_24h out, so the run reads not measured, not met (fable auditor 11-29: 4 runs met on 0 sends)", () => {
  const empty = report({ now: NOW, sendable: 3, accounts: 161, failed: [], sent: 0, window: "7 days", errors: [] }, METRICS);
  assert.equal("failed_sends_24h" in empty.metrics, false);
  assert.match(empty.flagged!.find(slice => slice.kind === "gap")!.excerpt, /no outbound DM in 7 days/);
  assert.equal(empty.n.failed_sends_24h, 0);
  assert.notEqual(judge(METRICS, empty).verdict, "met");
  const out = report({ now: NOW, sendable: 3, accounts: 161, failed: [], sent: 0, errors: [] }, METRICS);
  assert.equal("failed_sends_24h" in out.metrics, false);
  assert.ok(!out.flagged!.some(slice => slice.kind === "unmeasured"), "no 999999 placeholder for a metric left out on purpose");
  const judged = judge(METRICS, out);
  assert.notEqual(judged.verdict, "met");
  assert.match(judged.summary, /not measured: the precheck gave no value for failed_sends_24h \(failed_sends_24h is not measured: prod sent no outbound DM/);
  const sent = report({ now: NOW, sendable: 3, accounts: 161, failed: [], sent: 2, errors: [] }, METRICS);
  assert.equal(sent.metrics.failed_sends_24h, 0);
  assert.equal(judge(METRICS, sent).verdict, "met");
});
