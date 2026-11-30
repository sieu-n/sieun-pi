import { execFile, spawn } from "node:child_process";
import { createWriteStream, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";
import type { Light } from "../../../../../apps/chat/web/src/lib/api/shared/duty.ts";
import { type FlaggedSlice, OUTSIDE_WAIT, type PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { DAY, REPO, SOURCE_DEADLINE_MS, utc } from "./estate-reads.ts";

/**
 * The staging half of the chrome extension agent's duty "DM extension works", which dm-extension-works.ts runs after the prod half
 * (dm-store-prod.ts). No model call. It sends test DMs only between two of the crawler's own Instagram accounts.
 * It answers what the owner checks by hand: a member installs the extension, it pairs and finds the Instagram account by itself, an enqueue
 * from the app goes out, and the reply shows in the same Inbox thread (owner 10-28: "실제 왔다갔다 conversation render되는지 잘 확인해").
 * 1. It builds the store zip and the dev zip from the auto-sns-agent checkout with apps/dm-extension/scripts/package.mjs. The store zip drops
 *    staging.virev.ai from host_permissions, externally_connectable and the page bridge, so it cannot pair with staging; the run then loads
 *    the dev zip of the same tree, which holds the same files with the repo manifest, and a `build` slice says so.
 * 2. It reads the sender's and the replier's saved Instagram sessions and current exits from the crawler (BROWSER_JAR), which answers
 *    from the world that holds each account. They go into a mode 700 temp folder it deletes, and an `accounts` slice names each
 *    account's world and exit host. When either exit is not GeoNode, it starts no world and opens no browser, and a source_error slice
 *    says so (owner rule c229, 11-20).
 * 3. It starts a staging clean world (scripts/dev/search-clean-world.mjs up --target staging --allow-features instagramDm), a fresh
 *    Clerk user and org approved on staging with the instagramDm allow, and runs the two real-Instagram rigs in it as that user and org
 *    (the world's `run` hands them E2E_USER_EMAIL and E2E_ORG_ID) with DM_EXTENSION_DIR set to the unpacked zip:
 *    tests/autopair-real-ig.mjs (pair with no click, account listed in the popup with a Link button, linked by a Link press and on
 *    Connections, unlinked and linked again) and tests/staging-real-ig.mjs (Link pressed in the popup, then a
 *    test DM from Connections settles sent; with --proxy-reply the replier's Chrome also pairs, links its account and picks Proxy, the
 *    rig closes that Chrome, and the replier's answer goes out from Connections through the proxy sweep and crawler-v3 on its saved
 *    session; the reply lands in the store and the Inbox). Evidence and
 *    screenshots go to .cache/duties/dm-extension/latest in auto-sns-agent. `down` deletes the org's staging rows through
 *    search/orgCascade:cascadeDeleteOrg (its devices, Instagram account rows, threads and messages), then the Clerk org and user.
 *    Between the two rigs it reads the sender's daily count in the world's org from Connections' own query, and runs the sending rig
 *    only when SENDS_PER_RUN sends fit under the sender's daily limit; otherwise a sender_daily_limit slice says so and the light reads
 *    not measured instead of a fake 0.
 * 4. It reads staging's searchDmMessages and searchDmDevices for the 24 h counts below, before the world goes down, also when a rig stopped
 *    early. When a count has no sample because the rig made no test DM, an outside_wait item says so (countsWait).
 * Its light (stagingLight) counts how many of the five parts hold, each read from the rigs' evidence.json, which they fill from staging
 * rows. Pair, found, sent and reply are the owner's done line for the extension (chrome extension brief, "What done means"), and the
 * proxy part is his "add save session token and send from resi proxy mode" (10-28), walked on the replier's one DM of the day, so the
 * walk sends no extra DM. The light is amber "not measured" when no rig ran (a failed build, jar read or world, or a sender at its daily
 * limit). A rig that stopped on the account's exit or on Instagram (evidence.stoppedOn slow_exit, exit_down or instagram_refused) reads
 * red with that stop named in its value, so the run's job swaps the account or the exit instead of debugging the extension.
 * The output keeps three counts of staging's last 24 h outside the lights, because their only sample is this run's own test DM:
 * - maybe_sent_24h: an extension row settled delivery_unknown, which nobody retries and a person must check by hand (settle route).
 * - send_restricted_24h: Instagram refused a send from the extension's account (ig-page.js `send_restricted`).
 * - unknown_username_24h: a paired Chrome reported an account the server could not register because it had no handle, so Connections
 *   shows it stuck (dmDevices.heartbeat `unregistered`).
 * A source that failed leaves the metrics it feeds out of the output and adds a source_error slice.
 * A slow_exit or instagram_refused slice names a rig run stopped by the account's exit or by Instagram (evidence.stoppedOn).
 * A `waited` slice names any wait for another run.
 */

/**
 * The time one staging run gets: its own work on a slow Instagram exit plus one wait for another run. The rigs' page loads wait while a
 * page still gets bytes (apps/dm-extension/tests/lib/ig-load.mjs), so the run hands them DM_RIG_DEADLINE, its start plus BUDGET_MS less
 * TAIL_MS, and every wait ends by then. measured: the 10-31 14:22:43Z run at DM_RIG_IG_KBPS=12 took 2,286 s to 15:00:49Z, its sign-in
 * loads 101 to 159 s and the sender's inbox 376 s, and the 10-31 06:49Z run waited 332 s for a fix job's own run. On a fast exit the
 * 06:49Z run's own work took 542 s (06:54:47Z to 07:03:47Z), 458 s of it the e2e rig.
 */
export const BUDGET_MS = 2_618_000;
/**
 * The two test accounts by handle: @temariyunori (prod 279) sends and @kokomi.yua (prod 33) replies since 11-25 14:48Z, both of lot
 * g2g-1787367634022Q5N5-1, with no box-keeper event, no read or binding through 64.34.205.x and no quarantine event (Crawler guy,
 * audit 49192). The PAWQ pair before them, @eugene66511 (254) and @luishoxha86939 (251), had box-keeper route moves before 11-20,
 * and that group lost 13 of 37 accounts in prod on 11-25 against 2 of 23 clean ones. 33 listed two seller Windows logins from
 * July and August, which a password change with "Log out of other devices" and a device log-out removed on 11-25; 279 listed only
 * our login. The rigs read them with hold=dm-extension-sender and hold=dm-extension-replier, which keeps them from fleet use
 * (wiki agents/chrome-extension/jobs/2026/11/25/2335-dm-test-clean-pair-switch). Backup is 21 (@aoi.otoha), whose seller
 * logins we logged out but whose password we could not change, because no crawler read we hold returns it.
 */
export const SENDER = "temariyunori";
export const REPLIER = "kokomi.yua";
/** GET /ops/engage/browser-jar on the staging crawler (crawler-v3 engage/browser_jar.py), which asks prod for an account staging does not hold. */
export const BROWSER_JAR = "https://staging-crawler.virev.ai/ops/engage/browser-jar";
export const WORLD = "dm-ext-duty";
/**
 * The rigs run as the world's own fresh user and org. They ran in Virev Test until 10-30, because observe skipped an Instagram thread
 * another workspace held, so a fresh org never got the reply (dm-first-reading run 3 on 10-30). auto-sns-agent 555db4055 gives each
 * workspace that sent in a shared thread its own copy, so the fresh org gets the reply too.
 * A fresh org also gets a fresh searchSocialAccounts row for the sender, keyed by org and Instagram id (convex/search/dmDevices.ts
 * syncAccounts), so earlier proof runs in other workspaces never use up its daily count. measured: on 10-30 Virev Test's row of 206
 * (@caiyiting8674) read sentToday 8 of dailyLimit 8 and 285 (@gimnayeon1396) 4 of 8 (search/dmSenders:listOutreach), and the queued
 * Inbox reply of that day's proof stayed scheduled.
 */
/** Sends one run makes from the sender: staging-real-ig.mjs --one-dm sends only the test DM from Connections, and the autopair rig
 *  sends none. The run sent 3 until 11-25: every test sender of 11-24 got limited by Instagram within an hour of its first rig use
 *  (wiki agents/chrome-extension/jobs/2026/11/25/0007-dm-test-sender-limits), and the Inbox DM window and Inbox reply sends are not
 *  among the four parts. */
export const SENDS_PER_RUN = 1;
/** Staging Convex, self-hosted on us-metal01 since auto-sns-agent 83014234182e (11-08), the name scripts/repo/convex/call.mjs knows. */
export const STAGING_DEPLOYMENT = "convex-staging";
/** Connections' read of the paired browsers and their Instagram accounts. It moved here from search/dmDevices, which convex-staging
 *  no longer serves it from (the precheck read source_error on 11-13, 11-14 and 11-15). */
export const LIST_OUTREACH = "search/dmSenders:listOutreach";
export const STAGING_HOST = "https://staging.virev.ai/*";
/** measured: `convex data` on tremendous-eel-825 returned 16,384 and refused 50,001 ("Requested too many items") on 10-30, with 6,066 rows in searchEmailMessages. */
export const ROWS_LIMIT = 16_384;
const OUT = join(REPO, ".cache/duties/dm-extension/latest");
/** Every real-Instagram rig in apps/dm-extension/tests drives the two test accounts on their exits. On 11-03 13:43Z this run
 *  started while multi-account-real-ig.mjs drove @caiyiting8674 through the same exit, and A's sign-in failed ERR_TUNNEL_CONNECTION_FAILED. */
const RIG = /tests\/[a-z-]+-real-ig\.mjs/;
/** Another copy of the duty's helper, such as a fix job's own run of it (10-31 06:33Z to 06:54Z). */
const DUTY_RUN = /scripts\/duties\/dm-extension-works\.ts/;

export type Part = "pair" | "found" | "sent" | "proxy" | "reply";
export const PARTS: Readonly<Record<Part, string>> = {
  pair: "the signed-in /app tab paired the extension with no click",
  found: "the extension found the Instagram account and Connections lists it",
  sent: "a test DM enqueued from Connections settled sent",
  proxy: "the replier's answer, queued in proxy mode with its Chrome closed, settled sent from its saved session",
  reply: "the replier's answer landed in the same Inbox thread and shows there",
};
/** A DM row's status once it went out; a read moves sent on to delivered or read (convex/search/dmOutreach.ts). */
const SENT = new Set(["sent", "delivered", "read"]);
export type Source = "build" | "jars" | "world" | "autopair" | "sender" | "e2e" | "staging rows";
export const FEEDS: Readonly<Record<Source, readonly string[]>> = {
  build: ["e2e_pass"], jars: ["e2e_pass"], world: ["e2e_pass"], autopair: ["e2e_pass"], e2e: ["e2e_pass"],
  // A failed read of the sender's count blocks nothing: the sending rig still runs, and the server's own limit refuses past it.
  sender: [],
  "staging rows": ["maybe_sent_24h", "send_restricted_24h", "unknown_username_24h"],
};

export interface Check { name: string; ok: boolean; detail?: unknown }
/**
 * Why a rig run stopped (evidence.stoppedOn, apps/dm-extension/tests/lib/ig-load.mjs): slow_exit when an Instagram page or a send wait
 * on it stalled or was still loading at its ceiling, exit_down when a load failed and the rig's own probe of the gateway opened no tunnel
 * for the account's session or a fresh one (apps/dm-extension/tests/lib/exit-probe.mjs), instagram_refused when Instagram sent the account
 * to a login page, a challenge or a checkpoint or answered send_restricted, and other for anything else. `step` is where the run stopped and `causeStep` where the
 * cause happened.
 */
export interface Stop { step: string; kind: "slow_exit" | "exit_down" | "instagram_refused" | "other"; reason?: string; exit?: string; kb?: number; code?: number; causeStep?: string | null }
export interface AutopairEvidence { checks?: Check[]; stoppedOn?: Stop }
export interface E2eEvidence {
  connectionsRow?: string | null;
  firstOutreach?: { id: string; status: string; errorCode?: string; error?: string; threadId?: string; finalThreadId?: string | null } | null;
  bThread?: unknown;
  bReply?: { text: string; onInstagram: boolean };
  replyInStore?: { threadId: string; messageId: string } | null;
  replyInInboxUi?: boolean;
  inboxCard?: { sent?: boolean; error?: string; text?: string };
  /** --proxy-reply: the replier's Proxy pick and the session its extension saved, then its answer's row; `deviceId` is null for a row the proxy sweep sent. */
  proxyReplyMode?: { ok: boolean; sessionId: string | null; savedAt: string | null; closedAt?: string } | null;
  proxyReply?: { id: string; status: string; errorCode?: string; error?: string; sentBy?: { deviceId: string | null } } | null;
  stoppedOn?: Stop;
}
/** A searchDmMessages row; `queue` is on the rows the send queue writes (auto-sns-agent 8d9fea2be2 moved every DM writer there on 10-30). */
export interface DmRow { _id: string; _creationTime: number; status: string; errorCode?: string; lastError?: string; orgId: string; queue?: { transport?: string; lastAttemptAt?: number } }
export interface DeviceRow { _id: string; orgId: string; updatedAt?: number; unregistered?: { platformUserId: string; username: string | null; reason: string }[] }
export interface Build { sha: string; loaded: "store" | "dev"; dirty: string[]; sameFiles: boolean; version: string }
/** The sender's row in the world's org, as Connections reads it: today's sends and the effective daily limit (warm-up and override). */
export interface Sender { username: string; sentToday: number; dailyLimit: number }

export const senderFits = (sender: Sender): boolean => sender.dailyLimit - sender.sentToday >= SENDS_PER_RUN;

export interface DutyData {
  now: number;
  build?: Build;
  /** Which crawler world and endpoint each test account came from. */
  accounts?: string;
  autopair?: AutopairEvidence;
  sender?: Sender;
  e2e?: E2eEvidence;
  e2eExit?: number;
  /** Time spent waiting for another copy of this precheck or a rig, and what it waited on. */
  waited?: { ms: number; on: string[] };
  rows?: { messages: DmRow[]; devices: DeviceRow[]; truncated: boolean };
  errors: { source: Source; message: string }[];
}

const check = (evidence: AutopairEvidence | undefined, prefix: string): Check | undefined => evidence?.checks?.find(c => c.name.startsWith(prefix));

/** Each of the four parts, held or not, with the evidence that decided it. */
export function parts(autopair: AutopairEvidence | undefined, e2e: E2eEvidence | undefined): Record<Part, { ok: boolean; why: string }> {
  const pair = check(autopair, "2 ");
  // Owner, 2026-11-03: an account links to a workspace only from the popup's Link button, so "found" needs the offer and the press.
  const offer = check(autopair, "3 ");
  const popup = check(autopair, "3a ");
  const listed = check(autopair, "3b ");
  const first = e2e?.firstOutreach;
  const reply = e2e?.replyInStore;
  const firstThread = first?.finalThreadId ?? first?.threadId;
  const sameThread = Boolean(reply?.threadId && firstThread && reply.threadId === firstThread);
  return {
    pair: { ok: pair?.ok === true, why: pair ? `autopair "${pair.name}": ${JSON.stringify(pair.detail ?? null)}` : "autopair wrote no pair check" },
    found: {
      ok: offer?.ok === true && popup?.ok === true && listed?.ok === true && Boolean(e2e?.connectionsRow),
      why: `autopair Link offered ${offer?.ok ?? "no check"}, linked ${popup?.ok ?? "no check"}, Connections ${listed?.ok ?? "no check"}; e2e Connections row ${e2e?.connectionsRow ?? "none"}`,
    },
    sent: { ok: first?.status === "sent", why: first ? `row ${first.id} ${first.status}${first.errorCode ? ` ${first.errorCode}` : ""}${first.error ? `: ${first.error}` : ""}` : "no outbound row for the test DM" },
    proxy: proxyPart(e2e),
    reply: {
      ok: sameThread && e2e?.replyInInboxUi === true,
      why: !e2e?.bReply ? "the replier never answered on Instagram (the rig stopped earlier)"
        : !reply ? `reply "${e2e.bReply.text}" never reached the store`
        : `reply thread ${reply.threadId}, test DM thread ${firstThread ?? "none"}${first?.finalThreadId && first.finalThreadId !== first.threadId ? ` (${first.threadId} at its settle)` : ""}, shown in the Inbox ${e2e.replyInInboxUi === true}`,
    },
  };
}

/** The replier's answer went out in proxy mode: its session was saved, and the proxy sweep, which holds no device lease, sent the row. */
function proxyPart(e2e: E2eEvidence | undefined): { ok: boolean; why: string } {
  const mode = e2e?.proxyReplyMode;
  const row = e2e?.proxyReply;
  if (!mode) return { ok: false, why: "the replier never reached proxy mode (the rig stopped earlier)" };
  if (!mode.ok) return { ok: false, why: "the replier's extension saved no session after Proxy was picked" };
  if (!row) return { ok: false, why: `session ${mode.sessionId} saved ${mode.savedAt}, but no row for the replier's answer` };
  const device = row.sentBy?.deviceId ?? null;
  return {
    ok: SENT.has(row.status) && device === null,
    why: `row ${row.id} ${row.status}${row.errorCode ? ` ${row.errorCode}` : ""}${row.error ? `: ${row.error}` : ""}, ${device ? `sent by device ${device}, not the proxy sweep` : "sent by the proxy sweep"}, session ${mode.sessionId}`,
  };
}

export const STOP_WORDS: Readonly<Record<Exclude<Stop["kind"], "other">, string>> = {
  slow_exit: "a slow Instagram exit", exit_down: "a proxy gateway that opened no tunnel", instagram_refused: "an Instagram refusal",
};

/** The first stop of a rig run that a slow or down exit or Instagram caused. A kind outside STOP_WORDS is no exit or Instagram cause: on
 *  11-29 the autopair rig wrote its page load's kind "drawn" as stoppedOn.kind. */
export const outsideStop = (...stops: (Stop | undefined)[]): Stop | undefined => stops.find(stop => stop && Object.hasOwn(STOP_WORDS, stop.kind));

const stopWhere = (stop: Stop): string => stop.causeStep && stop.causeStep !== stop.step ? `${stop.causeStep} (it stopped at ${stop.step})` : stop.step;

/** The slice that names a rig run stopped by a slow or down Instagram exit or by Instagram refusing the account, apart from an extension failure. */
export function stopSlice(rig: "autopair" | "e2e" | "prod", stop: Stop | undefined, at: number): FlaggedSlice | undefined {
  if (!stop || !outsideStop(stop)) return undefined;
  const where = stopWhere(stop);
  const excerpt = stop.kind === "slow_exit"
    ? `the ${rig} rig failed on a slow Instagram exit at ${where}, not on the extension: ${stop.reason ?? ""}`
    : stop.kind === "exit_down"
      ? `the ${rig} rig stopped at ${where} because the account's proxy gateway opened no tunnel, not on the extension: ${stop.reason ?? ""}`
      : `the ${rig} rig stopped because Instagram refused the account at ${where}: ${stop.reason ?? ""}`;
  return { at, kind: stop.kind, item: rig, excerpt: excerpt.slice(0, 300) };
}

const lastTouch = (row: DmRow): number => row.queue?.lastAttemptAt ?? row._creationTime;

/** The extension's settle and register errors of the 24 h before `now`. */
export function errorCounts(rows: { messages: DmRow[]; devices: DeviceRow[] }, now: number) {
  const recent = rows.messages.filter(row => row.queue?.transport === "extension" && lastTouch(row) >= now - DAY);
  const maybeSent = recent.filter(row => row.status === "delivery_unknown");
  const restricted = recent.filter(row => row.errorCode === "send_restricted");
  const devices = rows.devices.filter(device => (device.updatedAt ?? 0) >= now - DAY);
  const unknown = devices
    .flatMap(device => (device.unregistered ?? []).filter(entry => entry.reason === "unknown_username").map(entry => ({ device: device._id, org: device.orgId, ...entry })));
  return { recent, devices, maybeSent, restricted, unknown };
}

/**
 * The sample size behind each metric (c249, #sw-factory-build p234): the test DM rows the run read back from staging for e2e_pass, 0 when
 * no browser opened, the staging extension DM rows of 24 h for the two send counts, and the paired Chromes that reported in 24 h for
 * unknown_username_24h. A met run on n 0 measured nothing, so lights.mjs shows the key amber, not measured.
 */
export function sampleSizes(data: DutyData): Record<string, number> {
  const counts = data.rows ? errorCounts(data.rows, data.now) : undefined;
  const sent = data.e2e?.firstOutreach ? 1 : 0;
  return { e2e_pass: sent, maybe_sent_24h: counts?.recent.length ?? 0, send_restricted_24h: counts?.recent.length ?? 0, unknown_username_24h: counts?.devices.length ?? 0 };
}

const newest = (times: number[]): string => times.length ? utc(Math.max(...times)) : "none in the table";

/**
 * The `outside_wait` item for the 24 h counts read on n = 0 from staging rows that did load. Staging's only extension traffic is this run's
 * own test DM: the world's down deletes it, and on 11-29 staging's searchDmMessages held 22 extension rows, the newest attempted on 10-30,
 * and its newest searchDmDevices report was of 11-18. So a run whose rig made no test DM has no sample, and the counts wait on the
 * next run whose rig sends. None when a source that feeds e2e_pass failed or the rig made a row the counts missed, because then the
 * precheck itself has a gap to fix.
 */
export function countsWait(data: DutyData, at: number): FlaggedSlice | undefined {
  if (!data.rows || data.e2e?.firstOutreach || data.errors.some(error => FEEDS[error.source].includes("e2e_pass"))) return undefined;
  const n = sampleSizes(data);
  const waiting = FEEDS["staging rows"].filter(key => n[key] === 0);
  if (!waiting.length) return undefined;
  const extension = data.rows.messages.filter(row => row.queue?.transport === "extension");
  const why = data.sender && !senderFits(data.sender) ? "the sending rig did not run (sender_daily_limit)" : "the rig stopped before it (see e2e_pass)";
  return {
    at, kind: OUTSIDE_WAIT,
    excerpt: `staging had no extension DM in 24 h (newest ${newest(extension.map(lastTouch))}) and ${n.unknown_username_24h} Chromes reported (newest ${newest(data.rows.devices.map(device => device.updatedAt ?? 0).filter(Boolean))}). ` +
      `The only such traffic is this run's test DM and ${why}, so ${waiting.join(", ")} wait on the next run that sends`,
  };
}

/** How many of the parts held, or undefined when the run did not measure the extension: no rig ran, a source the walk needs failed, or
 *  the sender was at its daily limit. */
export function partsHeld(data: DutyData): number | undefined {
  const ran = (data.autopair || data.e2e) && !(data.sender && !senderFits(data.sender)) && !data.errors.some(error => FEEDS[error.source].includes("e2e_pass"));
  return ran ? Object.values(parts(data.autopair, data.e2e)).filter(part => part.ok).length : undefined;
}

/**
 * The light of an end-to-end walk: how many of its `of` steps held, green only when all did, amber "not measured" for an undefined `held`.
 * A walk that a test account's exit or Instagram stopped stays red and names that stop in its value, so the run's job swaps the account
 * through Crawler guy or measures the exit instead of debugging the extension.
 */
export function stepsLight(label: string, held: number | undefined, of: number, stop?: Stop): Light {
  const one: Light = { ...light(label, held, ">=", of, ` of ${of} steps`), target: `all ${of} steps` };
  const outside = outsideStop(stop);
  if (!outside || one.color === "amber") return one;
  return { ...one, value: `${one.value}, stopped on ${STOP_WORDS[outside.kind as keyof typeof STOP_WORDS]} at ${stopWhere(outside)}` };
}

/** The staging light of the duty; `data` is undefined for a run that left staging out. */
export const stagingLight = (data: DutyData | undefined): Light =>
  stepsLight("today's build on staging: pair, link, send, proxy reply, reply", data && partsHeld(data), Object.keys(PARTS).length, outsideStop(data?.autopair?.stoppedOn, data?.e2e?.stoppedOn));

export function report(data: DutyData): PrecheckOutput & { n: Record<string, number> } {
  const at = data.now;
  const flagged: FlaggedSlice[] = [];
  const metrics: Record<string, number> = {};
  const unmeasured = new Set<string>();
  for (const error of data.errors) {
    for (const key of FEEDS[error.source]) unmeasured.add(key);
    flagged.push({ at, kind: "source_error", excerpt: `${error.source}: ${error.message}`.slice(0, 300) });
  }
  if (data.build) {
    const { sha, loaded, dirty, sameFiles, version } = data.build;
    flagged.push({ at, kind: "build", excerpt: `${version} from auto-sns-agent ${sha.slice(0, 10)}: ${loaded === "dev" ? "the store zip lists no staging host, so the run loaded the dev zip of the same tree" : "the run loaded the store zip"}${sameFiles ? ", same files in both zips" : "; the store and dev zips hold DIFFERENT files"}${dirty.length ? `; uncommitted in apps/dm-extension: ${dirty.join(", ")}` : ""}`.slice(0, 300) });
  }
  if (data.accounts) flagged.push({ at, kind: "accounts", excerpt: data.accounts.slice(0, 300) });
  if (data.waited) flagged.push({ at, kind: "waited", excerpt: `waited ${Math.round(data.waited.ms / 1000)} s for another run on this box before its own work: ${data.waited.on.join("; ")}`.slice(0, 300) });
  const blocked = data.sender !== undefined && !senderFits(data.sender);
  if (data.sender && blocked) {
    const { username, sentToday, dailyLimit } = data.sender;
    unmeasured.add("e2e_pass");
    flagged.push({ at, kind: "sender_daily_limit", excerpt: `sender @${username} had sent ${sentToday} of its daily limit of ${dailyLimit} in the world's org, and a run sends ${SENDS_PER_RUN}, so the sending rig did not run and the e2e parts are not measured` });
  }
  if (!blocked && (data.autopair || data.e2e)) {
    const held = parts(data.autopair, data.e2e);
    metrics.e2e_pass = Object.values(held).every(part => part.ok) ? 1 : 0;
    const stops = [data.autopair?.stoppedOn, data.e2e?.stoppedOn];
    for (const [rig, stop] of [["autopair", stops[0]], ["e2e", stops[1]]] as const) {
      const slice = stopSlice(rig, stop, at);
      if (slice) flagged.push(slice);
    }
    const stop = outsideStop(...stops);
    const cause = stop ? ` The run stopped on ${STOP_WORDS[stop.kind as keyof typeof STOP_WORDS]} (${stop.kind} slice).` : "";
    for (const [part, { ok, why }] of Object.entries(held) as [Part, { ok: boolean; why: string }][])
      if (!ok) flagged.push({ at, kind: "e2e_part", item: part, excerpt: `${PARTS[part]}: NO.${cause} ${why}. Evidence: ${OUT}`.slice(0, 300) });
    const failedChecks = (data.autopair?.checks ?? []).filter(c => !c.ok && !/^[23][ab]? /.test(c.name)).map(c => c.name);
    if (failedChecks.length) flagged.push({ at, kind: "autopair_check", excerpt: `other autopair checks that failed: ${failedChecks.join("; ")}`.slice(0, 300) });
    const card = data.e2e?.inboxCard;
    if (card && card.sent === false) flagged.push({ at, kind: "inbox_card", excerpt: `the Inbox DM window (?outreach=1) did not send (not one of the four parts): ${card.error ?? card.text ?? ""}`.slice(0, 300) });
    if (data.e2eExit && metrics.e2e_pass === 1) flagged.push({ at, kind: "e2e_tail", excerpt: `staging-real-ig.mjs exited ${data.e2eExit} after the four parts held: the Inbox reply step after them failed; see ${OUT}/e2e.log`.slice(0, 300) });
  }
  if (data.rows) {
    const { maybeSent, restricted, unknown } = errorCounts(data.rows, at);
    metrics.maybe_sent_24h = maybeSent.length;
    metrics.send_restricted_24h = restricted.length;
    metrics.unknown_username_24h = unknown.length;
    const rowList = (rows: DmRow[]) => rows.map(row => `${row._id} ${row.orgId} ${row.errorCode ?? ""} ${utc(lastTouch(row))}`).join(", ");
    if (maybeSent.length) flagged.push({ at, kind: "maybe_sent", excerpt: `${maybeSent.length} staging extension DMs settled delivery_unknown in 24 h: ${rowList(maybeSent)}`.slice(0, 300) });
    if (restricted.length) flagged.push({ at, kind: "send_restricted", excerpt: `${restricted.length} staging extension DMs hit send_restricted in 24 h: ${rowList(restricted)}`.slice(0, 300) });
    if (unknown.length) flagged.push({ at, kind: "unknown_username", excerpt: `${unknown.length} accounts a paired Chrome reported in 24 h are unregistered for unknown_username: ${unknown.map(entry => `${entry.platformUserId} on device ${entry.device} (${entry.org})`).join(", ")}`.slice(0, 300) });
    const wait = countsWait(data, at);
    if (wait) flagged.push(wait);
    if (data.rows.truncated) flagged.push({ at, kind: "rows_truncated", excerpt: `searchDmMessages returned the ${ROWS_LIMIT} newest rows, the CLI's most; older rows attempted in 24 h are not counted. Read by index instead.` });
  }
  for (const key of unmeasured) delete metrics[key];
  return { metrics, flagged, n: sampleSizes(data) };
}

// ---- I/O ----

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

const sh = (file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}) => new Promise<string>((resolve, reject) => {
  const child = execFile(file, args, { cwd: options.cwd ?? REPO, env: options.env ?? process.env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) =>
    error ? reject(new Error(`${[file, ...args.slice(0, 3)].join(" ")}: ${error.message.split("\n")[0]} ${String(stderr).trim().slice(-300)}`)) : resolve(stdout));
  if (options.input !== undefined) child.stdin?.end(options.input);
});

/** Runs one command with its output in `log`, and resolves its exit code. */
const logged = (args: string[], log: string, env: NodeJS.ProcessEnv) => new Promise<number>((resolve, reject) => {
  const out = createWriteStream(log);
  const child = spawn(args[0]!, args.slice(1), { cwd: REPO, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  child.on("error", reject);
  child.on("close", code => { out.end(); resolve(code ?? 1); });
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The two zips from the checkout, and the folder of the one that can pair with staging, unpacked. */
export async function build(tmp: string): Promise<{ build: Build; dir: string }> {
  const zipAt = async (dev: boolean) => {
    const out = join(tmp, dev ? "dev.zip" : "store.zip");
    const files = (await sh("node", ["apps/dm-extension/scripts/package.mjs", ...(dev ? ["--dev"] : []), "--out", out])).split("\n").slice(1).map(line => line.trim()).filter(Boolean);
    return { out, files };
  };
  const [store, dev] = [await zipAt(false), await zipAt(true)];
  const manifest = JSON.parse(await sh("unzip", ["-p", store.out, "manifest.json"])) as { version: string; host_permissions?: string[] };
  const loaded = manifest.host_permissions?.includes(STAGING_HOST) ? "store" : "dev";
  const dir = join(tmp, "extension");
  await sh("unzip", ["-q", loaded === "store" ? store.out : dev.out, "-d", dir]);
  const sha = (await sh("git", ["rev-parse", "HEAD"])).trim();
  const dirty = (await sh("git", ["status", "--porcelain", "--", "apps/dm-extension"])).split("\n").filter(Boolean).map(line => line.slice(3));
  return { build: { sha, loaded, dirty, sameFiles: store.files.join() === dev.files.join(), version: manifest.version }, dir };
}

/** A logged-in test account leaves only through a GeoNode host, never our own servers (owner rule c229, 11-20). The crawler
 *  hands out proxy.geonode.io and, when that is dark, premium-residential.geonode.com (crawler-v3 331bf62222). */
export function isGeoNodeHost(host: string): boolean {
  return ["geonode.io", "geonode.com"].some(domain => host === domain || host.endsWith(`.${domain}`));
}

/** One account's saved session and the exit a browser drives it through now, as the crawler answers it (BROWSER_JAR). */
export interface BrowserJar { world: string; username: string; ig_user_id: string | null; cookies: { name: string; value: string }[] | null; user_agent: string; valid: boolean; proxy_url: string }

/** The Instagram id a jar is signed in as: its ig_user_id, else its session's ds_user_id cookie, as the rigs read it
 *  (apps/dm-extension/tests/lib/real-world.mjs). */
export function jarIgUserId(jar: BrowserJar): string {
  const id = jar.ig_user_id ?? jar.cookies?.find(cookie => cookie.name === "ds_user_id")?.value;
  if (!id) throw new Error(`@${jar.username} has no ig_user_id and its jar no ds_user_id cookie`);
  return String(id);
}

/** The role a rig's browser drives an account in. A read with hold=<role> makes the crawler keep that account from outreach,
 *  pool keeper loans and canary refills, and frees the account the role held before (crawler-v3 engage/browser_jar.py). */
export type HoldRole = "dm-extension-sender" | "dm-extension-replier" | "dm-extension-store-a" | "dm-extension-store-b";
/** Reads the BrowserJar of one handle; `hold` names the role a rig drives it in. */
export type ReadJar = (username: string, hold?: HoldRole) => Promise<BrowserJar>;

/** The BROWSER_JAR reader with `key`. A non-200, or a jar whose exit is not GeoNode, throws before any browser opens. */
export function jarReader(key: string, fetcher: typeof fetch = fetch): ReadJar {
  return async (username, hold) => {
    const query = new URLSearchParams({ username, ...(hold ? { hold } : {}) });
    const response = await fetcher(`${BROWSER_JAR}?${query}`, { headers: { "X-API-Key": key }, signal: AbortSignal.timeout(SOURCE_DEADLINE_MS) });
    const body = await response.text();
    if (!response.ok) throw new Error(`browser-jar @${username} answered ${response.status}: ${body.slice(0, 300)}`);
    const jar = (JSON.parse(body) as { data: BrowserJar | null }).data;
    if (!jar) throw new Error(`no crawler world holds @${username}`);
    const host = new URL(jar.proxy_url).hostname;
    if (!isGeoNodeHost(host)) throw new Error(`@${username} exit ${host} is not GeoNode`);
    return jar;
  };
}

/** jarReader with the staging crawler key, which the repo's staging-proof spec reads the same way
 *  (auto-sns-agent apps/search/scripts/ig-peer-jar.mjs). */
export async function crawlerJars(): Promise<ReadJar> {
  return jarReader((await sh("npx", ["dotenvx", "get", "CRAWLER_API_KEY", "-f", "apps/ci/specs/.env.staging"])).trim());
}

/** The two accounts as the crawler answers them and the rigs' jar files (mode 600). Prints no cookie or exit credential. */
export async function jars(tmp: string, read: ReadJar): Promise<{ accounts: string; notes: string[]; files: { sender: string; senderIgId: string; replier: string } }> {
  const notes: string[] = [];
  const file = async (jar: BrowserJar) => {
    const path = join(tmp, `jar-${jar.username}.json`);
    await writeFile(path, JSON.stringify(jar), { mode: 0o600 });
    if (!jar.valid) notes.push(`${jar.world} @${jar.username} has a jar the crawler marked invalid`);
    return path;
  };
  const sender = await read(SENDER, "dm-extension-sender");
  const replier = await read(REPLIER, "dm-extension-replier");
  const describe = (role: string, jar: BrowserJar) => `${role} @${jar.username} is ${jar.world} on exit ${new URL(jar.proxy_url).host}`;
  const accounts = `${describe("sender", sender)}; ${describe("replier", replier)}`;
  return { accounts, notes, files: { sender: await file(sender), senderIgId: jarIgUserId(sender), replier: await file(replier) } };
}

type OutreachAccount = { platformUserId: string | null; username: string; sentToday: number; dailyLimit: number };

/** The accounts in call.mjs's printed answer to listOutreach. call.mjs prints `{status: "error", errorMessage}` and exits 0 when the
 * function throws, so an answer without `status: "success"` throws with that message. */
export function outreachAccounts(stdout: string): OutreachAccount[] {
  const out = JSON.parse(stdout) as { status?: string; errorMessage?: string; value?: { accounts?: OutreachAccount[] } };
  if (out.status !== "success" || !Array.isArray(out.value?.accounts)) {
    throw new Error(`${LIST_OUTREACH} answered ${out.status ?? "no status"}: ${out.errorMessage ?? stdout.slice(0, 300)}`);
  }
  return out.value.accounts;
}

/** The sender's row in the world's org from Connections' own read (search/dmSenders:listOutreach), as an admin of that org. The read
 * passes requireOrgScope only while the world is up, because a torn-down world's org row carries deletedAt (convex/lib/functions.ts
 * heldByMirror). */
async function senderCount(igUserId: string): Promise<Sender> {
  const env = await sh("node", ["scripts/dev/search-clean-world.mjs", "env", "--name", WORLD]);
  const org = /^export E2E_ORG_ID="(.+)"$/m.exec(env)?.[1];
  if (!org) throw new Error(`search-clean-world env --name ${WORLD} names no E2E_ORG_ID`);
  const identity = JSON.stringify({ tokenIdentifier: `dm-extension-duty|${org}`, subject: "dm-extension-duty", orgId: org, orgRole: "org:admin" });
  const accounts = outreachAccounts(await sh("node", ["scripts/repo/convex/call.mjs", STAGING_DEPLOYMENT, "query", LIST_OUTREACH, "{}", identity]));
  const row = accounts.find(account => account.platformUserId === igUserId);
  if (!row) throw new Error(`Connections of the world's org ${org} lists no account ${igUserId} after autopair`);
  return { username: row.username, sentToday: row.sentToday, dailyLimit: row.dailyLimit };
}

/**
 * The `pgrep -af node` lines of another copy of the duty's helper or a real-Instagram rig, leaving out this run and its parents, and a copy of
 * the helper that started after this run (`startedAt` orders pids by their start, `ownStart` is this run's). Two copies that each waited on the
 * other waited for good: on 11-24 a manual run from 15:27:27Z and the d1 rerun from 15:31:30Z each sat in this wait for 47 min.
 */
export function otherRuns(pgrepLines: string, own: ReadonlySet<number>, startedAt: (pid: number) => number = () => 0, ownStart = Infinity): string[] {
  return pgrepLines.split("\n").filter(line => {
    const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1]);
    if (!Number.isInteger(pid) || own.has(pid)) return false;
    return RIG.test(line) || (DUTY_RUN.test(line) && startedAt(pid) < ownStart);
  });
}

/** A process's start in clock ticks since boot (/proc/<pid>/stat field 22) plus pid / 1e7, so two runs started in one tick still order
 *  (Linux pids stay under 2^22), or Infinity when it is gone. */
function startTicks(pid: number): number {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) + pid / 1e7;
  } catch {
    return Infinity;
  }
}

/** This process and its parents, so a run started through `sh -c '... dm-extension.ts'` does not wait on its own shell. */
async function ownPids(): Promise<Set<number>> {
  const pids = new Set<number>();
  for (let pid = process.pid; pid > 1 && !pids.has(pid);) {
    pids.add(pid);
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  return pids;
}

/**
 * Waits while another copy of the duty's helper or a real-Instagram rig runs on this box, so two browsers never drive
 * one account at once and two runs never share OUT and the dm-ext-duty world. Resolves the ms it waited and what it waited on.
 */
export async function waitForOtherRuns(): Promise<{ ms: number; on: string[] }> {
  const start = Date.now();
  const own = await ownPids();
  const on = new Set<string>();
  for (;;) {
    const others = otherRuns(await sh("pgrep", ["-af", "node"]).catch(() => ""), own, startTicks, startTicks(process.pid));
    if (!others.length) return { ms: Date.now() - start, on: [...on] };
    for (const line of others) on.add(line.replace(/^\s*\d+\s+/, "").replace(REPO + "/", "").slice(0, 80));
    // measured: one rig run took 56 s (autopair) to 278 s (staging-real-ig) on 10-30, so a look every 30 s adds little to the wait.
    await sleep(30_000);
  }
}

/** The convex CLI env file for the self-hosted staging backend, from call.mjs's own table and admin key row, written into the run's
 *  mode 700 temp folder so the checkout's .env.local never decides, as search-clean-world.mjs does for a staging world. */
async function stagingEnvFile(cwd: string): Promise<string> {
  const call = await import(pathToFileURL(join(REPO, "scripts/repo/convex/call.mjs")).href) as {
    SELF_HOSTED: Record<string, { url: string }>; selfHostedAdminKey: (deployment: string) => string;
  };
  const file = join(cwd, "convex-staging.env");
  await writeFile(file, `CONVEX_SELF_HOSTED_URL=${call.SELF_HOSTED[STAGING_DEPLOYMENT]!.url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${call.selfHostedAdminKey(STAGING_DEPLOYMENT)}\n`, { mode: 0o600 });
  return file;
}

async function staging(table: string, limit: number, cwd: string): Promise<unknown[]> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^CONVEX_(DEPLOYMENT|SELF_HOSTED|URL)/.test(key)));
  const out = await sh(join(REPO, "node_modules/.bin/convex"), ["data", table, "--limit", String(limit), "--format", "jsonl", "--env-file", await stagingEnvFile(cwd)], { cwd, env });
  return out.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as unknown);
}

/**
 * The time the precheck keeps after its rigs end, for the staging row reads and the world's down.
 * measured: run 8 on 10-31 read its rows and took its world down in 61 s after the e2e rig ended (09:41:01Z to 09:42:02Z).
 */
export const TAIL_MS = 61_000;

/** The time by which the rigs must end their Instagram waits, so the run ends near its budget: the run's start plus
 *  BUDGET_MS, less the tail. The rigs read it as DM_RIG_DEADLINE (apps/dm-extension/tests/lib/ig-load.mjs ceilingMs). */
export const rigDeadline = (start: number, budgetMs: number): number => start + budgetMs - TAIL_MS;

export async function measure(now: number, budgetMs: number): Promise<DutyData> {
  const data: DutyData = { now, errors: [] };
  const step = async <T>(source: Source, run: () => Promise<T>): Promise<T | undefined> => {
    try { return await run(); } catch (error) { data.errors.push({ source, message: message(error) }); return undefined; }
  };
  const tmp = await mkdtemp(join(tmpdir(), "dm-extension-duty-"));
  await chmod(tmp, 0o700);
  const world = ["node", "scripts/dev/search-clean-world.mjs"];
  let up = false;
  try {
    // Before OUT is cleared, so a run still going keeps its evidence.
    const waited = await waitForOtherRuns();
    if (waited.ms >= 1_000) data.waited = waited;
    await rm(OUT, { recursive: true, force: true });
    await mkdir(OUT, { recursive: true });
    const built = await step("build", () => build(tmp));
    if (built) data.build = built.build;
    const jarFiles = await step("jars", async () => jars(tmp, await crawlerJars()));
    if (jarFiles) data.accounts = jarFiles.accounts;
    if (jarFiles?.notes.length) data.errors.push({ source: "jars", message: jarFiles.notes.join("; ") });
    const files = jarFiles?.files;
    if (built && files) {
      // A rig a job started while this run built and fetched the jars.
      const again = await waitForOtherRuns();
      if (again.ms >= 1_000) data.waited = { ms: (data.waited?.ms ?? 0) + again.ms, on: [...new Set([...(data.waited?.on ?? []), ...again.on])] };
      await logged([...world, "down", "--name", WORLD], join(OUT, "world-down-before.log"), process.env);
      const upCode = await logged([...world, "up", "--target", "staging", "--name", WORLD, "--allow-features", "instagramDm", "--owner-pid", String(process.pid)], join(OUT, "world-up.log"), process.env);
      up = upCode === 0;
      if (!up) data.errors.push({ source: "world", message: `search-clean-world up --target staging exited ${upCode}; see ${OUT}/world-up.log` });
      else {
        const env = { ...process.env, DM_EXTENSION_DIR: built.dir, DM_RIG_DEADLINE: String(rigDeadline(now, budgetMs)) };
        // `run` starts its command in apps/search, so the rig path is absolute.
        const run = (rig: string, args: string[], name: string) => logged([...world, "run", "--name", WORLD, "--", "node", join(REPO, "apps/dm-extension/tests", rig), ...args, "--out", join(OUT, name)], join(OUT, `${name}.log`), env);
        await run("autopair-real-ig.mjs", ["--a", files.sender], "autopair");
        const autopair = await step("autopair", async () => JSON.parse(await readFile(join(OUT, "autopair/evidence.json"), "utf8")) as AutopairEvidence);
        if (autopair) data.autopair = autopair;
        const sender = await step("sender", () => senderCount(files.senderIgId));
        if (sender) data.sender = sender;
        if (!sender || senderFits(sender)) {
          // --accept-first, because a new replier's first DM to the sender waits as a request the sender never accepted (11-20).
          // --proxy-reply sends the replier's one DM of the day in proxy mode with its Chrome closed (owner 10-28, "send from resi proxy mode").
          data.e2eExit = await run("staging-real-ig.mjs", ["--a", files.sender, "--b", files.replier, "--accept-first", "--one-dm", "--proxy-reply"], "e2e");
          const e2e = await step("e2e", async () => JSON.parse(await readFile(join(OUT, "e2e/evidence.json"), "utf8")) as E2eEvidence);
          if (e2e) data.e2e = e2e;
        }
        // The rigs' Chromium profiles hold the accounts' Instagram cookies, so none stays on disk.
        for (const name of ["autopair", "e2e"]) for (const entry of await readdir(join(OUT, name)).catch(() => [])) if (entry.startsWith("profile-")) await rm(join(OUT, name, entry), { recursive: true, force: true });
      }
    }
    const rows = await step("staging rows", async () => {
      const messages = (await staging("searchDmMessages", ROWS_LIMIT, tmp)) as DmRow[];
      const devices = (await staging("searchDmDevices", ROWS_LIMIT, tmp)) as DeviceRow[];
      return { messages: messages.filter(row => row.queue), devices, truncated: messages.length >= ROWS_LIMIT };
    });
    if (rows) data.rows = rows;
  } finally {
    if (up) await logged([...world, "down", "--name", WORLD], join(OUT, "world-down.log"), process.env).catch(() => 1);
    await rm(tmp, { recursive: true, force: true });
  }
  return data;
}
