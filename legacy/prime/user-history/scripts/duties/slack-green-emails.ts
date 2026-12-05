import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type FlaggedSlice, type PrecheckOutput, PRECHECK_TARGET_MS } from "../../src/shared/chat-duties.ts";
import { parseEnv } from "./local-dev-uptime.ts";
import { infraSecret } from "./slack-green-deploys.ts";

/**
 * The slack green guy's Slack green emails duty's precheck (`node --import tsx scripts/duties/slack-green-emails.ts`). No model call.
 * It reads every email Slack Green sent through Resend (the team's whole send log, GET /emails, slack.green senders only; the same Resend team
 * also sends Virev mail) and matches each recipient to prod Supabase: the account, its soft delete (profiles.email "DELETED_<iso>_..."), its
 * first Slack workspace and its marketing opt-out. All reads; it sends nothing and writes no row.
 * The Resend key is RESEND_API_KEY when set, else SLACK_GREEN_RESEND_API_KEY from auto-sns-agent's prod infra tier apps/infra/.env, the value the
 * Komodo secret Variable gives the worker of Stack slack-green on us-metal01, which sends every scheduled email since it left Railway on 11-25.
 * The Supabase SQL goes through the Management API with read_only true and SUPABASE_ACCESS_TOKEN from slack-green's scripts/seo-agent/.env.
 */

const REPO = process.env.SLACK_GREEN_REPO || join(homedir(), "Documents/Github/slack-green");
const PROJECT = "pcpcicvhrcazmlpjrqho";
export const DAY_MS = 24 * 60 * 60_000;
/**
 * The duty JSON's targets and where each comes from (JSON has no comments):
 * - bad_sends_24h <= 0 is the headline: the owner asked that no false-positive or annoying email goes out (2026-10-14). It counts each send in
 *   the last 24 h that is a false positive or annoying, once, plus 1 for each data source that failed, since an unread source cannot show a clean day.
 * - false_positive_sends <= 0 and annoying_sends_24h <= 0 split the headline into his two words. Annoying is a repeat of the same email within
 *   24 h or a connect nudge past NUDGE_CAP for that person, sent in the last 24 h. A send to an address an earlier email in Resend's log
 *   bounced from, soft or hard, or was marked as spam by is a false positive: Resend's 30-day log on 2026-11-25 held 6 trial emails to 3 such
 *   addresses, and slack-green #656 stopped them. A send Resend dropped as suppressed did not go out and does not count.
 * - users_over_cap (the whole Resend log), repeat_sends_24h, unsubscribes_24h and source_errors are run detail: written to the output, not judged.
 * - users_over_cap counts connect nudges above NUDGE_CAP. PR #247 (packages/frontend/src/lib/setup-link-email.ts) sets MAX_SETUP_EMAILS = 2
 *   for the setup link and the 24 h connect reminder together.
 * - bounce_or_complaint_pct <= 4: Resend's warm-up guide (https://resend.com/docs/knowledge-base/warming-up.md) says to keep the bounce rate
 *   below 4% and the spam rate below 0.08%. One rate holds both, so every complaint is also listed on its own.
 * The JSON sets no precheck timeoutMs, so the runner's PRECHECK_TARGET_MS (120 s) applies.
 */
export const NUDGE_CAP = 2;
/** PR #233 (4222b4b) removed the token expired email; it merged at this time. A token email after it is one the owner already turned down. */
export const TOKEN_EMAIL_REMOVED_AT = Date.parse("2026-10-14T01:22:18Z");

export type Template = "connect_reminder" | "setup_link" | "token_expired" | "trial_d7" | "trial_d2" | "trial_last_day" | "trial_d0" |
  "trial_charge" | "trial_idle" | "trial_after_d3" | "trial_day1_card" | "trial_followup" | "signup_confirm" | "password_reset" |
  "payment_failed" | "support_message" | "other";
/**
 * Subjects as sent today: the connect reminder from PR #225, the setup link from the onboarding route, the rest from the Resend log.
 * PR #285 gave the setup link a subject naming the saved workspace and hours, and added SETUP_EMAIL_PERSONAL_COPY subjects that the setup link
 * and the 24 h reminder share word for word. A personal subject counts as setup_link: both are nudges, so the connected check and the nudge cap
 * still see it, but a personal reminder to an opted-out user would not show as marketing. The flag was unset on Railway on 2026-10-20.
 */
const SUBJECTS: [Template, RegExp][] = [
  ["connect_reminder", /^Connect Slack to finish setting up Slack Green$/],
  ["setup_link", /^Finish your Slack Green setup on a computer$/],
  ["setup_link", / stays green .+ after one more step$/],
  ["setup_link", /^Open this on your laptop to connect /],
  ["setup_link", /^Connect Slack to keep .+ green$/],
  ["token_expired", /^Action needed: .+ needs updated tokens$/],
  ["trial_d7", /Trial Ends in a Week/],
  ["trial_d2", /Trial Ends Soon/],
  ["trial_d0", /Trial Has Ended/],
  ["trial_followup", /^50% off your first month/i],
  // Trial emails v2 (packages/backend/app/polling/trial_emails.py, TRIAL_EMAILS_V2_ENABLED), first sent 2026-10-22 14:20Z.
  ["trial_d7", /^A week left on your Slack Green trial$/],
  ["trial_d7", /^7 days left on your trial, and Slack isn't connected yet$/],
  ["trial_d2", /^2 days left to keep .+ green$/],
  ["trial_last_day", /^Last day of your Slack Green trial$/],
  ["trial_last_day", /^Less than a day left on your trial, and Slack isn't connected yet$/],
  ["trial_d0", /^Slack Green stopped keeping .+ green$/],
  ["trial_d0", /^Your Slack Green trial ended before Slack was connected$/],
  ["trial_idle", /^Slack Green isn't keeping .+ green$/],
  // PR #407 (v1.16.295, 2026-10-30): the last-day and trial-ended emails for a connected user say Slack shows them away again.
  ["trial_last_day", /^Tomorrow Slack shows you away again in .+$/],
  ["trial_d0", /^Slack shows you away again in .+$/],
  // PR #513 (v1.16.376): the expired step's 50% off test arm, _offer_draft for an active user and NC_OFFER_DRAFT for a never-connected one.
  ["trial_d0", /^50% off to keep .+ green$/],
  ["trial_d0", /^Get Slack Green Pro for .+ this month$/],
  // PR #498 (v1.16.361, 2026-11-05): the after_d3 step, 3 to 4 days after the trial ends, half of each segment held out.
  ["trial_after_d3", /^Your 7 free days of Slack Green are still waiting$/],
  ["trial_after_d3", /^Your Slack Green schedule is still off for .+$/],
  // PR #547 (v1.16.410, 2026-11-15): the day1_card step to a connected trial user who can still add the card bonus, half held out.
  ["trial_day1_card", /^Add a card now to get \d+ more trial days$/],
  // _charge_draft: the d2 reminder of the first charge for a Pro plan in its Stripe trial. It ignores the marketing opt-out by design.
  ["trial_charge", /^Your Slack Green trial ends on .+$/],
  // PR #657 (v1.16.491, 2026-11-26): ja and ko copies of the emails to someone who has not connected Slack, picked by app_metadata.setup_locale.
  ["setup_link", /^ノートパソコンでこれを開いて、.+を接続しましょう$|^ノートパソコンでこれを開いて、Slackに接続しましょう$/],
  ["setup_link", /^Slackに接続して、.+をグリーンに保ちましょう$/],
  ["setup_link", /^노트북에서 이 메일을 열어 .+ 연결하세요$/],
  ["setup_link", /^Slack을 연결해 .+ 초록불로 유지하세요$/],
  ["trial_d7", /^トライアルの残りは7日、Slackはまだ接続されていません$|^체험 기간이 7일 남았는데 Slack이 아직 연결되지 않았습니다$/],
  ["trial_last_day", /^トライアルの残りは1日未満、Slackはまだ接続されていません$|^체험 기간이 하루 미만 남았는데 Slack이 아직 연결되지 않았습니다$/],
  ["trial_d0", /^Slackに接続する前にSlack Greenのトライアルが終了しました$|^Slack을 연결하기 전에 Slack Green 체험이 끝났습니다$/],
  ["trial_d0", /^今月はSlack Green Proが.+$|^이번 달 Slack Green Pro를 .+에$/],
  // PR #667 (v1.16.501, 2026-11-29): once per failed renewal invoice to a Pro customer whose subscription went past_due
  // (packages/frontend/src/lib/payment-failed.ts). Not marketing: it ignores the opt-out. On 12-01 both real sends went to past_due Pro users.
  ["payment_failed", /^Your card payment for Slack Green failed\.$/],
  ["signup_confirm", /^Confirm Your Signup$/],
  ["password_reset", /^Reset Your Password$/],
  // PR #666: the billing page's contact form mails our own inbox, support@slack.green (packages/frontend/src/lib/support-message.ts).
  ["support_message", /^Support message from /],
];
export const NUDGES: readonly Template[] = ["connect_reminder", "setup_link"];
/** Sends the person asked for themselves (a signup or a reset); a second one in a day is their retry, not us. */
const ASKED: readonly Template[] = ["signup_confirm", "password_reset"];
/** Sends that should_send_marketing gates in packages/backend/app/lib/email.py: off for a user who turned marketing email off. */
const MARKETING: readonly Template[] = ["connect_reminder", "trial_d7", "trial_d2", "trial_last_day", "trial_d0", "trial_idle", "trial_after_d3", "trial_day1_card", "trial_followup"];
/** The v2 trial copy for someone who never connected Slack (_not_connected_draft): wrong once the user has a workspace. */
const NOT_CONNECTED_SUBJECT = /Slack isn't connected yet$|^Your Slack Green trial ended before Slack was connected$|^Your 7 free days of Slack Green are still waiting$|Slackはまだ接続されていません$|^Slackに接続する前に|Slack이 아직 연결되지 않았습니다$|^Slack을 연결하기 전에/;
const BAD_EVENTS = ["bounced", "complained"];
/**
 * Sends to no user are left out: a support_message goes to our own inbox (on 11-29 a QA walk's support message read as a bad send to an
 * address with no account), and Resend's test inboxes at resend.dev (https://resend.com/docs/dashboard/emails/send-test-emails) take our key
 * checks (on 10-22 the "sg-qa key check" and "slack-green breach check" mails to delivered@resend.dev read as 4 bad sends).
 * Sends to a QA or internal account are left out too: its profiles.is_test, which slack-green's scripts/qa/test-account.mjs sets. Until 12-03
 * this was a typed-in address regex, one of three QA lists that disagreed (owner rule c281).
 */
const RESEND_TEST_INBOX = /@resend\.dev$/;
const leftOut = (send: Send, recipients: Record<string, Recipient>): boolean =>
  send.template === "support_message" || RESEND_TEST_INBOX.test(send.to) || recipients[send.to]?.isTest === true;

export const templateOf = (subject: string): Template => SUBJECTS.find(([, pattern]) => pattern.test(subject))?.[0] ?? "other";

export interface Send { id: string; at: number; to: string; template: Template; subject: string; lastEvent: string }
/** The account behind an address: user id, its profiles.is_test, when it was soft-deleted (or hard-deleted, from the auth audit log), and when its first Slack workspace still on file was added. */
export interface Recipient { userId: string; isTest: boolean; deletedAt?: number; firstWorkspaceAt?: number }
export interface EmailState { at: number; optedOut: string[] }
export interface Sources { sends?: Send[] | undefined; recipients?: Record<string, Recipient> | undefined; optedOut?: string[] | undefined; errors: string[] }

const iso = (at: number) => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
/** Who got it, never the address: the user id, or a short hash when no account has the address. */
const who = (send: Send, recipients: Record<string, Recipient>): string =>
  recipients[send.to]?.userId ?? `address ${createHash("sha256").update(send.to).digest("hex").slice(0, 10)} (no account)`;

/** Why a send in the window should not have gone out, or null. `previous` is the last run's opt-out list, for marketing sends after it. */
export function wrongSend(send: Send, recipient: Recipient | undefined, previous: EmailState | undefined): string | null {
  if (!recipient) return ASKED.includes(send.template) ? null : "no account has this address";
  if (recipient.deletedAt !== undefined && recipient.deletedAt < send.at) return `the account was deleted at ${iso(recipient.deletedAt)}`;
  if ((NUDGES.includes(send.template) || NOT_CONNECTED_SUBJECT.test(send.subject)) && recipient.firstWorkspaceAt !== undefined && recipient.firstWorkspaceAt < send.at)
    return `the user connected a Slack workspace at ${iso(recipient.firstWorkspaceAt)}`;
  if (send.template === "token_expired" && send.at > TOKEN_EMAIL_REMOVED_AT) return `PR #233 removed this email at ${iso(TOKEN_EMAIL_REMOVED_AT)}`;
  if (MARKETING.includes(send.template) && previous && send.at > previous.at && previous.optedOut.includes(recipient.userId))
    return `the user had turned marketing email off by ${iso(previous.at)}`;
  return null;
}

/**
 * `lastEventAt` per windowed count, the newest send it counts: bad_sends_24h's newest wrong or annoying send, or this run when a source failed,
 * since a failed source is a live event. A count with no event gives none. AI harness d9 read bad_sends_24h as a lagging window on 10-22 because
 * it had none.
 */
export function emailMetrics(sources: Sources, now: number, previous: EmailState | undefined): { metrics: Record<string, number>; flagged: FlaggedSlice[]; lastEventAt: Record<string, number> } {
  const metrics: Record<string, number> = { bad_sends_24h: 0, false_positive_sends: 0, annoying_sends_24h: 0, bounce_or_complaint_pct: 0,
    users_over_cap: 0, repeat_sends_24h: 0, unsubscribes_24h: 0, source_errors: sources.errors.length };
  const wrong = new Set<Send>();
  const annoying = new Set<Send>();
  const flagged: FlaggedSlice[] = sources.errors.map(excerpt => ({ at: now, kind: "source_error", excerpt, item: "p68" }));
  const recipients = sources.recipients ?? {};
  const all = (sources.sends ?? []).filter(send => !leftOut(send, recipients));
  const qa = (sources.sends ?? []).filter(send => send.at > now - DAY_MS && leftOut(send, recipients)).length;
  const day = all.filter(send => send.at > now - DAY_MS);
  if (sources.sends) {
    const counts = new Map<Template, number>();
    for (const send of day) counts.set(send.template, (counts.get(send.template) ?? 0) + 1);
    flagged.push({ at: now, kind: "sends_24h", item: "p68", excerpt: `${day.length} Slack Green emails in the last 24 h` +
      (counts.size ? `: ${[...counts].map(([template, count]) => `${template} ${count}`).join(", ")}` : "") + (qa ? ` (${qa} QA sends left out)` : "") +
      `; Resend's log reaches back to ${all.length ? iso(Math.min(...all.map(send => send.at))) : "nothing"} (${all.length} sends)` });
    for (const subject of new Set(day.filter(send => send.template === "other").map(send => send.subject)))
      flagged.push({ at: now, kind: "new_template", item: "p68", excerpt: `an email this precheck does not know went out: "${subject}"; add its subject to SUBJECTS and check who should get it` });
  }
  if (sources.sends && sources.recipients) {
    const firstBounce = new Map<string, Send>();
    for (const send of [...all].sort((a, b) => a.at - b.at))
      if ([...BAD_EVENTS, "soft_bounced"].includes(send.lastEvent) && !firstBounce.has(send.to)) firstBounce.set(send.to, send);
    for (const send of day) {
      const bounce = firstBounce.get(send.to);
      const why = bounce && bounce.at < send.at && send.lastEvent !== "suppressed"
        ? `an earlier email to this address ended ${bounce.lastEvent} at ${iso(bounce.at)} (Resend ${bounce.id})`
        : wrongSend(send, recipients[send.to], previous);
      if (!why) continue;
      wrong.add(send);
      flagged.push({ at: send.at, kind: "false_positive", item: "p68", excerpt: `${send.template} to user ${who(send, recipients)} at ${iso(send.at)} (Resend ${send.id}): ${why}` });
    }
    const nudges = new Map<string, Send[]>();
    for (const send of all.filter(send => NUDGES.includes(send.template))) nudges.set(send.to, [...nudges.get(send.to) ?? [], send]);
    for (const sends of nudges.values()) {
      if (sends.length <= NUDGE_CAP) continue;
      metrics.users_over_cap! += 1;
      for (const extra of [...sends].sort((a, b) => a.at - b.at).slice(NUDGE_CAP)) if (extra.at > now - DAY_MS) annoying.add(extra);
      flagged.push({ at: sends[0]!.at, kind: "over_cap", item: "p68", excerpt: `user ${who(sends[0]!, recipients)} got ${sends.length} connect nudges ` +
        `(${sends.map(send => `${send.template} ${iso(send.at)}`).join(", ")}), over the cap of ${NUDGE_CAP}` });
    }
    const groups = new Map<string, Send[]>();
    for (const send of day.filter(send => !ASKED.includes(send.template))) groups.set(`${send.template} ${send.to}`, [...groups.get(`${send.template} ${send.to}`) ?? [], send]);
    for (const sends of groups.values()) {
      if (sends.length < 2) continue;
      metrics.repeat_sends_24h! += sends.length - 1;
      for (const extra of [...sends].sort((a, b) => a.at - b.at).slice(1)) annoying.add(extra);
      flagged.push({ at: sends[0]!.at, kind: "repeat", item: "p68", excerpt: `${sends[0]!.template} went to user ${who(sends[0]!, recipients)} ${sends.length} times in 24 h ` +
        `(${sends.map(send => iso(send.at)).join(", ")})` });
    }
    metrics.false_positive_sends = wrong.size;
    metrics.annoying_sends_24h = annoying.size;
  }
  metrics.bad_sends_24h = new Set([...wrong, ...annoying]).size + sources.errors.length;
  const newest = (sends: Set<Send>): number | undefined => sends.size ? Math.max(...[...sends].map(send => send.at)) : undefined;
  const lastEventAt: Record<string, number> = {};
  const badAt = sources.errors.length ? now : newest(new Set([...wrong, ...annoying]));
  if (badAt !== undefined) lastEventAt.bad_sends_24h = badAt;
  if (wrong.size) lastEventAt.false_positive_sends = newest(wrong)!;
  if (annoying.size) lastEventAt.annoying_sends_24h = newest(annoying)!;
  if (sources.sends) {
    const bad = day.filter(send => BAD_EVENTS.includes(send.lastEvent));
    metrics.bounce_or_complaint_pct = day.length ? Math.round(10000 * bad.length / day.length) / 100 : 0;
    for (const send of day.filter(send => [...BAD_EVENTS, "soft_bounced", "suppressed", "failed"].includes(send.lastEvent)))
      flagged.push({ at: send.at, kind: send.lastEvent, item: "p68", excerpt: `${send.template} to user ${who(send, recipients)} at ${iso(send.at)} (Resend ${send.id}) ended ${send.lastEvent}` });
  }
  if (sources.optedOut) {
    if (!previous) flagged.push({ at: now, kind: "baseline", item: "p68", excerpt: `first run: ${sources.optedOut.length} users have marketing email off; the next run counts new opt-outs against this list` });
    else {
      const fresh = sources.optedOut.filter(id => !previous.optedOut.includes(id));
      metrics.unsubscribes_24h = fresh.length;
      if (fresh.length) flagged.push({ at: now, kind: "unsubscribe", item: "p68", excerpt: `turned marketing email off since ${iso(previous.at)}: users ${fresh.join(", ")}` });
    }
  }
  return { metrics, flagged, lastEventAt };
}

/** Runs a program with no shell and gives its stdout. */
export type Exec = (file: string, args: readonly string[], options?: { cwd?: string }) => Promise<string>;
export interface EmailDeps { exec: Exec; fetch: typeof fetch; now: () => number; env: Record<string, string>; resendKey?: string; sleep?: (ms: number) => Promise<void> }

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/re_[A-Za-z0-9_]+|sbp_[A-Za-z0-9]+/g, "***");
const resendTime = (value: string): number => Date.parse(value.replace(" ", "T").replace(/\+00$/, "Z"));

interface ResendEmail { id: string; to: string[] | null; from: string; created_at: string; subject: string; last_event: string | null }

/**
 * Every Slack Green send in Resend's log, newest first, one page of 100 at a time. The log went back 30 days on 2026-10-14 (1,054 sends in
 * 11 pages, read in 0.4 s, so about 27 requests per second). That is over Resend's 10 requests per second per team, which every key of the team
 * shares with the Virev and Slack Green senders, and on 2026-10-22 07:49Z a page got HTTP 429. A 429 page waits the retry-after (else
 * ratelimit-reset) seconds Resend sends with it and is read again (https://resend.com/docs/api-reference/rate-limit.md).
 */
export async function readSends(deps: EmailDeps, key: string): Promise<Send[]> {
  const sends: Send[] = [];
  let after: string | undefined;
  let more = true;
  while (more) {
    const response = await deps.fetch(`https://api.resend.com/emails?limit=100${after ? `&after=${after}` : ""}`, { headers: { Authorization: `Bearer ${key}` } });
    const wait = Number(response.headers.get("retry-after") ?? response.headers.get("ratelimit-reset") ?? Number.NaN);
    if (response.status === 429 && Number.isFinite(wait)) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      continue;
    }
    const body = await response.text();
    if (!response.ok) throw new Error(`Resend GET /emails gave HTTP ${response.status}: ${body.slice(0, 200)}`);
    const list = JSON.parse(body) as { has_more?: boolean; data: ResendEmail[] };
    for (const email of list.data) {
      if (!/@([a-z0-9-]+\.)*slack\.green>?$/i.test(email.from.trim())) continue;
      for (const to of email.to ?? []) sends.push({ id: email.id, at: resendTime(email.created_at), to: to.trim().toLowerCase(), template: templateOf(email.subject),
        subject: email.subject, lastEvent: email.last_event ?? "unknown" });
    }
    more = Boolean(list.has_more && list.data.length);
    after = list.data.at(-1)?.id;
  }
  return sends;
}

/**
 * Resend's warm-up guide's 4% is for bounces that will not deliver. On 10-23 the one bounce in the window was a Gmail inbox full ("Transient",
 * "MailboxFull"), 1 of 11 sends, so the rate read 9.09% with nothing to fix. Each bounced send in the window is read once more (GET /emails/{id})
 * and a Transient bounce becomes "soft_bounced": listed, never counted.
 */
export async function markSoftBounces(deps: EmailDeps, key: string, sends: Send[]): Promise<void> {
  for (const send of sends.filter(item => item.lastEvent === "bounced")) {
    let response = await deps.fetch(`https://api.resend.com/emails/${send.id}`, { headers: { Authorization: `Bearer ${key}` } });
    const wait = Number(response.headers.get("retry-after") ?? response.headers.get("ratelimit-reset") ?? Number.NaN);
    if (response.status === 429 && Number.isFinite(wait)) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, wait * 1000));
      response = await deps.fetch(`https://api.resend.com/emails/${send.id}`, { headers: { Authorization: `Bearer ${key}` } });
    }
    const body = await response.text();
    if (!response.ok) throw new Error(`Resend GET /emails/${send.id} gave HTTP ${response.status}: ${body.slice(0, 200)}`);
    if ((JSON.parse(body) as { bounce?: { type?: string } }).bounce?.type === "Transient") send.lastEvent = "soft_bounced";
  }
}

/**
 * The d3 run of 2026-12-03 01:00Z got an HTML HTTP 502 page from api.supabase.com on both of its queries, and the same run started by hand
 * about 60 s later read clean. So a 502, 503 or 504 waits SUPABASE_RETRY_MS and asks once more; a second failure counts as a failed source.
 */
const SUPABASE_RETRY_MS = 60_000;

async function query<T>(deps: EmailDeps, sql: string): Promise<T[]> {
  const token = deps.env.SUPABASE_ACCESS_TOKEN;
  if (!token) throw new Error(`SUPABASE_ACCESS_TOKEN is not set in ${REPO}/scripts/seo-agent/.env`);
  const ask = () => deps.fetch(`https://api.supabase.com/v1/projects/${PROJECT}/database/query`, { method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query: sql, read_only: true }) });
  let response = await ask();
  if ([502, 503, 504].includes(response.status)) {
    await response.body?.cancel();
    await (deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms))))(SUPABASE_RETRY_MS);
    response = await ask();
  }
  const body = await response.text();
  if (!response.ok) throw new Error(`Supabase SQL gave HTTP ${response.status}: ${body.slice(0, 200)}`);
  return JSON.parse(body) as T[];
}

/** The account behind each address. A soft-deleted profile keeps the address in auth.users and gets profiles.email "DELETED_<iso>_<address>". */
export async function readRecipients(deps: EmailDeps, addresses: string[]): Promise<Record<string, Recipient>> {
  const list = JSON.stringify([...new Set(addresses)]);
  if (list.includes("$sg$")) throw new Error("an address holds the SQL quote tag $sg$");
  const rows = await query<{ address: string; user_id: string | null; profile_email: string | null; is_test: boolean | null; first_ws: string | null;
    gone_id: string | null; gone_at: string | null }>(deps,
    `select a.address, u.id user_id, p.email profile_email, p.is_test, (select min(w.created_at) from slack_workspaces w where w.user_id = u.id) first_ws, ` +
    `g.gone_id, g.gone_at ` +
    `from (select distinct lower(value) address from jsonb_array_elements_text($sg$${list}$sg$::jsonb)) a ` +
    `left join auth.users u on lower(u.email) = a.address left join profiles p on p.id = u.id ` +
    `left join lateral (select e.payload->'traits'->>'user_id' gone_id, to_json(e.created_at)#>>'{}' gone_at from auth.audit_log_entries e ` +
    `where u.id is null and e.payload->>'action' = 'user_deleted' and lower(e.payload->'traits'->>'user_email') = a.address ` +
    `order by e.created_at desc limit 1) g on true`);
  const recipients: Record<string, Recipient> = {};
  for (const row of rows) {
    // A service-role delete removes the auth row, so the audit log is the one place left that shows the account existed. On 12-04 a QA walk's
    // setup_link went to its sg-qa-onetapvisit account 46 s before the walk deleted it, and read as a send to an address with no account.
    if (!row.user_id && row.gone_id && row.gone_at) { recipients[row.address] = { userId: row.gone_id, isTest: false, deletedAt: Date.parse(row.gone_at) }; continue; }
    if (!row.user_id) continue;
    const deleted = /^DELETED_([^_]+)_/.exec(row.profile_email ?? "")?.[1];
    recipients[row.address] = { userId: row.user_id, isTest: row.is_test === true, ...(deleted ? { deletedAt: Date.parse(deleted) } : {}),
      ...(row.first_ws ? { firstWorkspaceAt: Date.parse(row.first_ws) } : {}) };
  }
  return recipients;
}

export async function measureEmails(deps: EmailDeps, previous: EmailState | undefined): Promise<{ output: PrecheckOutput; state?: EmailState }> {
  const at = deps.now();
  const sources: Sources = { errors: [] };
  const fail = (what: string) => (error: unknown) => { sources.errors.push(`${what}: ${message(error)}`); return undefined; };
  const key = deps.resendKey || await infraSecret("SLACK_GREEN_RESEND_API_KEY", deps.exec).catch(fail("Resend key"));
  if (key) sources.sends = await readSends(deps, key).catch(fail("Resend send log"));
  if (sources.sends && key) {
    const day = sources.sends.filter(send => send.at > at - DAY_MS);
    await markSoftBounces(deps, key, day).catch(fail("Resend bounce details"));
  }
  if (sources.sends) {
    sources.recipients = await readRecipients(deps, sources.sends.map(send => send.to)).catch(fail("Supabase recipients"));
  }
  sources.optedOut = await query<{ user_id: string }>(deps, "select user_id from email_preferences where marketing_consent = false order by user_id")
    .then(rows => rows.map(row => row.user_id)).catch(fail("Supabase opt-outs"));
  const { metrics, flagged, lastEventAt } = emailMetrics(sources, at, previous);
  return { output: { metrics, flagged, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} }, ...(sources.optedOut ? { state: { at, optedOut: sources.optedOut } } : {}) };
}

/** Each command stops 10 s before the runner's PRECHECK_TARGET_MS, so a hung call still ends as a source error with every metric written. */
const COMMAND_TIMEOUT_MS = PRECHECK_TARGET_MS - 10_000;
const exec: Exec = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, [...args], { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, cwd: options?.cwd },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args[0] ?? ""}: ${error.message} ${stderr}`.trim())) : resolve(stdout));
});

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("slack-green-emails: OUTPUT_FILE is not set\n"); process.exit(2); }
  const env = await readFile(join(REPO, "scripts/seo-agent/.env"), "utf8").then(parseEnv, () => ({}));
  const stateFile = process.env.STATE_FILE;
  const previous = stateFile ? await readFile(stateFile, "utf8").then(text => JSON.parse(text) as EmailState, () => undefined) : undefined;
  const deps: EmailDeps = { exec, fetch, now: Date.now, env, ...(process.env.RESEND_API_KEY ? { resendKey: process.env.RESEND_API_KEY } : {}) };
  const result = await measureEmails(deps, Array.isArray(previous?.optedOut) ? previous : undefined);
  await writeFile(output, JSON.stringify(result.output, null, 2) + "\n");
  if (stateFile && result.state) await writeFile(stateFile, JSON.stringify(result.state) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
