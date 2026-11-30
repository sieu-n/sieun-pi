/**
 * What an Accounts row says after its last usage read or reset check failed (owner, #sw-factory-build p249, 11-28: a refreshed row kept
 * reading "Usage 6d 5h old"). pi-pool's `ls --json` row carries read_failed_at, read_error and usage_retry_at, the server parses them, and the
 * row leads with the provider's answer and its time.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parsePoolRows, parseResets } from "../../../../legacy/prime/user-history/src/chat-pool.ts";
import { accountState, clockText, failedReadNote, failedReadTag, PLAN_FIX, planState, planText, readAnswer, resetNote, rowNotes, STATE_LABEL } from "../../web/src/pages/accounts/model.ts";

const NOW = Date.UTC(2026, 10, 28, 10, 30);
const S = (ms: number): number => ms / 1000;
const OAUTH = "Anthropic answered 403: OAuth authentication is currently not allowed for this organization.";

function row(extra: Record<string, unknown>) {
  const base = {
    id: "virev5", email: "claude-virev5@slack.green", label: "claude-virev5@slack.green", usage: "0%/0%", reason: null, usable: true, current: false, pinned: false,
    session_pct: 0, weekly_pct: 0, score: 1, windows: [{ kind: "session", label: "5h", pct: 3, resets_at: null }], usage_at: S(NOW - 6 * 86400_000), ...extra,
  };
  return parsePoolRows({ provider: "anthropic", rows: [base] }, "anthropic")[0]!;
}

test("the server parses the pool's last failed read, and a row with none reads null", () => {
  const failed = row({ read_failed_at: S(NOW - 60_000), read_error: OAUTH, usage_retry_at: S(NOW + 8 * 60_000) });
  assert.deepEqual([failed.readFailedAt, failed.readError, failed.usageRetryAt], [NOW - 60_000, OAUTH, NOW + 8 * 60_000]);
  const fine = row({});
  assert.deepEqual([fine.readFailedAt, fine.readError, fine.usageRetryAt], [null, null, null]);
});

test("a 429 leads the row with the provider's retry time, and the old numbers' age comes second", () => {
  const r = row({ read_failed_at: S(NOW - 60_000), read_error: "Anthropic rate limited usage reads (429)", usage_retry_at: S(NOW + 8 * 60_000) });
  assert.deepEqual(failedReadTag(r, NOW), { label: "Usage locked", tone: "warning", until: `until ${clockText(NOW + 8 * 60_000, NOW)}` });
  assert.deepEqual(failedReadTag({ ...r, usageRetryAt: null }, NOW), { label: `Not read ${clockText(NOW - 60_000, NOW)}`, tone: "warning" });
  const notes = rowNotes(r, NOW, "Anthropic rate limited usage reads (429)");
  assert.equal(notes[0], `Usage read at ${clockText(NOW - 60_000, NOW)} failed. Anthropic rate limited usage reads (429) until ${clockText(NOW + 8 * 60_000, NOW)}.`);
  assert.equal(notes[1], "Usage from 6d ago.");
  assert.equal(notes.filter(note => note.includes("429")).length, 1, "the run's own reason does not repeat the pool's note");
});

test("a refused token reads as signed out and a 403 keeps Anthropic's own message", () => {
  const out = row({ read_failed_at: S(NOW - 60_000), read_error: "signed out: Anthropic refused the token (401)" });
  assert.deepEqual(failedReadTag(out, NOW), { label: "Signed out", tone: "danger" });
  assert.equal(failedReadNote(out, NOW), `Usage read at ${clockText(NOW - 60_000, NOW)} failed. Signed out: Anthropic refused the token (401).`);
  const org = row({ read_failed_at: S(NOW - 60_000), read_error: OAUTH });
  assert.deepEqual(failedReadTag(org, NOW), { label: `403 at ${clockText(NOW - 60_000, NOW)}`, tone: "danger" });
  assert.match(failedReadNote(org, NOW)!, /OAuth authentication is currently not allowed for this organization\.$/);
});

test("a row Anthropic refuses for its plan says which of the three it is and what clears it, with no bare status code", () => {
  // 11-29: Anthropic's profile named the reason on 12 refused accounts, while the rows read "403 at 16:15" and "429 at Nov 28 12:14".
  const refused = { reason: "cooldown 23h", usable: false, cooldown_reason: "oauth not allowed for organization", cooldown_until: S(NOW + 23 * 3600_000), tier: "max 20x",
    read_failed_at: S(NOW - 60_000), read_error: OAUTH };
  const cases = [
    { block: "unpaid", state: "unpaid", label: "Unpaid", fix: "Pay the invoice", plan: "Max 20x", note: "Anthropic refuses this account while its plan's invoice is unpaid." },
    { block: "canceled", state: "canceled", label: "Plan canceled", fix: "Resubscribe", plan: "Free", note: "Anthropic canceled this account's plan, and its free plan takes no Claude Code sign-in." },
    { block: "no_seat", state: "no-seat", label: "No seat", fix: "Give it a seat", plan: "Team", note: "The Team is paid and its seats are on other members, so Anthropic refuses this one until a seat moves to it." },
  ] as const;
  for (const c of cases) {
    const r = row({ ...refused, plan_block: c.block, ...(c.block === "no_seat" ? { tier: "team 5x" } : {}) });
    assert.equal(accountState(r), c.state);
    assert.deepEqual([STATE_LABEL[c.state].label, STATE_LABEL[c.state].tone, PLAN_FIX[c.state], planText(r)], [c.label, "danger", c.fix, c.plan]);
    assert.equal(failedReadTag(r, NOW), null, "the state says why the read failed");
    assert.deepEqual(rowNotes(r, NOW, OAUTH), [c.note, "Usage from 6d ago."]);
  }
  const off = row({ ...refused, reason: "disabled", disabled: true, plan_block: "unpaid" });
  assert.deepEqual([accountState(off), planState(off), rowNotes(off, NOW)[0], failedReadTag(off, NOW)], ["off", "unpaid", cases[0].note, null]);
  const needsLogin = row({ reason: "needs-reauth", usable: false, read_failed_at: S(NOW - 60_000), read_error: "signed out: Anthropic refused the sign-in (invalid_grant)" });
  assert.deepEqual([accountState(needsLogin), failedReadTag(needsLogin, NOW)], ["needs-login", null], "Needs login says it once");
  const unknown = row({ ...refused, plan_block: "something new" });
  assert.deepEqual([unknown.planBlock, accountState(unknown), failedReadTag(unknown, NOW)?.label], [null, "refused", `403 at ${clockText(NOW - 60_000, NOW)}`]);
  const link = "https://claude.ai/settings/billing/11111111-2222-3333-4444-555555555555?action=pay_overdue_invoice";
  const unpaid = row({ ...refused, plan_block: "unpaid", plan_block_at: S(NOW - 3600_000), pay_url: link });
  assert.deepEqual([unpaid.payUrl, unpaid.planBlockAt], [link, NOW - 3600_000]);
  assert.equal(row({ ...refused, plan_block: "unpaid", pay_url: "javascript:alert(1)" }).payUrl, null, "only a claude.ai link is kept");
  const paidAgain = row({ plan_block: "unpaid" });
  assert.deepEqual([accountState(paidAgain), planState(paidAgain)], [null, null], "a plan reason shows only while the pool holds the account out for its organization");
});

test("a click's answer next to the button: Updated, the age of the read that stands, Checked for a row whose state gives the reason, else Not read", () => {
  // 11-29 18:54, one click per row on the live page: claude20 said "Not read" 51 s after the sampler's read, and 28 refused or signed-out rows said it in red.
  const read = (state: "read" | "failed", extra: Record<string, unknown> = {}) => ({ id: "virev5", email: null, label: null, state, reason: null, usageAt: null, retryAt: null, ...extra });
  const healthy = row({});
  assert.deepEqual(readAnswer(read("read", { usageAt: NOW + 300 }), NOW, healthy), { label: "Updated", tone: "ok", hint: null });
  assert.equal(readAnswer(read("read", { usageAt: NOW - 51_000 }), NOW, healthy)!.label, "Read 51s ago");
  assert.equal(readAnswer(read("read", { usageAt: NOW - 4 * 60_000 }), NOW, healthy)!.label, "Read 4m ago");
  assert.deepEqual(readAnswer(read("failed", { reason: "usage endpoint answered 500." }), NOW, healthy), { label: "Not read", tone: "bad", hint: "Not read: usage endpoint answered 500." });
  const unpaid = row({ reason: "cooldown 23h", usable: false, cooldown_reason: "oauth not allowed for organization", plan_block: "unpaid" });
  const signedOut = row({ reason: "needs-reauth", usable: false });
  for (const r of [unpaid, signedOut]) assert.deepEqual(readAnswer(read("failed", { reason: OAUTH }), NOW, r), { label: "Checked", tone: "plain", hint: null });
  const cleared = "claude1@slack.green's store was cleared after a failed refresh (needs reauth)";
  const off = row({ reason: "disabled", usable: false, disabled: true, read_failed_at: S(NOW - 60_000), read_error: cleared });
  assert.equal(readAnswer(read("failed", { reason: cleared }), NOW, off)!.label, "Checked");
  assert.equal(failedReadTag(off, NOW)!.label, "Signed out", "an Off row whose sign-in ended says so");
  // 11-30 00:00 UTC: "Signed out Nov 29 19:43" was cut at the status cell's edge, so a tag from before today carries the day alone.
  const DAY = 24 * 3_600_000;
  const day = new Date(NOW - DAY).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  assert.equal(failedReadTag(row({ read_failed_at: S(NOW - DAY), read_error: "usage endpoint answered 500" }), NOW)!.label, `500 at ${day}`);
  assert.equal(failedReadTag(row({ read_failed_at: S(NOW - DAY), read_error: "Anthropic rate limited usage reads (429)" }), NOW)!.label, `Not read ${day}`);
  assert.equal(readAnswer(undefined, NOW, healthy), null);
  assert.equal(readAnswer({ ...read("read"), state: "reading" }, NOW, healthy), null);
});

test("a good read after the failure drops the failure", () => {
  const r = row({ read_failed_at: S(NOW - 60_000), read_error: OAUTH, usage_at: S(NOW - 30_000) });
  assert.equal(failedReadTag(r, NOW), null);
  assert.equal(failedReadNote(r, NOW), null);
});

test("a failed reset check leads with its time and Anthropic's answer, then the last good grants", () => {
  const resets = parseResets({
    checked_at: S(NOW - 60_000), error: "Anthropic rate limited the reset check (429)", error_at: S(NOW - 60_000),
    status: { eligible: false, ineligible_reason: "no_grant", at_limit: false, grants: [], next_grant_id: null, cooldown_until: null },
  });
  assert.equal(resetNote(resets, NOW),
    `Reset check at ${clockText(NOW - 60_000, NOW)} failed. Anthropic rate limited the reset check (429). The last good check said: no banked resets: no reset was granted.`);
});
