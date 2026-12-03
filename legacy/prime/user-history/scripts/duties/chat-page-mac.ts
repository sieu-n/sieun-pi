// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { tailLines } from "../../src/cut-end.ts";
import { credentialWaitAt } from "../../src/shared/credential-wait.ts";
import { parseStartSkill, startMessage } from "../../src/shared/start-skill.ts";
import { asideRepl } from "./aside-repl.ts";
import { dutyChat } from "./duty-chat.ts";
import { browseInAside } from "./chat-page-mac-probe.ts";
import { MAC_HOST, macAway, macSilent } from "./mac-reach.ts";

/**
 * The Chat page from the Mac duty's precheck (`node --import tsx scripts/duties/chat-page-mac.ts`): whether the box's chat page on :5182 feels
 * fast from the owner's MacBook Pro and never breaks (owner 10-18, goal p16). It sends nothing outside and never touches the live service
 * process (c106). Four numbers:
 * - `cold_tab_switch_ms` and `cold_load_s` come from chat-page-mac-probe.ts, which drives background tabs of the owner's Aside on the Mac
 *   over one `ssh mac` running `aside mcp` (c177, c103) against the page's tailnet URL: each cold load is a new tab, timed until the chat's
 *   lines show; each tab switch opens a chat that page has not opened yet and reads the app's own `thread-paint:<id>` measure, as p50
 *   measured it (median 46 ms on 10-18). Each switch also says whether the sidebar's prefetch had brought the chat's first frame back before
 *   the click, and when that request ran, since an unprimed switch waits one round trip for the feed's snapshot: the 10-27 00:20Z run right
 *   after the Mac woke read 217 ms and could not say why. Until 10-27 a headless Chromium on the Mac timed them, with a new browser context
 *   per load; an Aside tab can take the app's assets from Aside's cache, so each load says how many it did.
 * - `mac_chat_reply_extra_rtt`: a scratch thread on the Mac's daemon, made and archived here, gets up to `SENDS` no-op prompts through the
 *   chat service, the path the page uses. The first rides on the create call and is timed from before that POST; it waits on the Mac's
 *   worker start too, so it is listed and left out of the value, which is the median of the follow-ups, or the create send's own
 *   reading as their upper bound when none went. Those go only when the first turn
 *   ended without pi-pool's retry, since a new thread can wait 15 min and more for its slot (10-19 15:17Z). Per send, the extra wait is the
 *   time from the send to the first reply frame on the box, less the Mac's own time from its user entry to its reply entry in the session
 *   file, in Mac-to-box round trips (the chat's own daemon calls to the Mac during the sends, `daemonRoundTrip`). The reply is "ok", so the Mac's reply entry lands a few ms after its first token.
 *   The target is 1.5: one round trip is the network floor (the prompt's half trip out and the reply's half trip back), and the layer tap
 *   of 10-20 01:49Z read a 193 ms round trip, about 55 ms on the Mac's daemon before its user entry, and 0 ms in the bridge and relay filters.
 * - `release_breaks_24h`: releases (systemd stops and reloads of sieun-pi-chat) in 24 h after which the chat exits with an error within
 *   `RELEASE_WINDOW_MS`, which leaves the owner's page with no chat to answer it.
 * A Mac that Tailscale lists offline leaves the three Mac numbers out with a `host_away` item (mac-reach.ts), and the runner reruns the duty
 * once Tailscale reads it online. A source that cannot be read leaves its metric out with a `source_error` item, so the run says not measured
 * instead of a miss.
 */

const MAC = process.env.MAC_SSH_HOST || "mac";
const DATA_DIR = process.env.CHAT_DATA_DIR || join(homedir(), ".prime/agent/browser-chat");
const MODEL = { provider: "anthropic", modelId: "claude-opus-5-5" };
/** 10 samples each, as the p16 brief asked of job mac feel check on 10-19. */
const LOADS = 10;
const SWITCHES = 10;
/** One create send and three follow-ups, so the value is a median of three. */
const SENDS = 4;
/** pi-pool can hold a new thread's first turn with no frame at all: over 2 min on the Mac at 15:41Z on 10-19, while at 15:17Z it answered an error in 3 s. */
const FIRST_REPLY_MS = 10 * 60_000;
/** How long the follow-ups wait for the new thread's pi-pool slot. The precheck's 15 min is a soft target (chat-duty-run.ts `precheckHardStopMs`). */
const POOL_SLOT_WAIT_MS = 30 * 60_000;
/** The Mac's catalog copy, which this box's chat writes (src/host-catalogs.ts `copyPath`) and d7's sessions_off_high reads. */
const MAC_COPY = join(homedir(), ".cache/sieun-pi/hosts/mac.sessions.json");

/**
 * A probe thread's name: the id of its first marker and the host and pid of the run that made it, so a later run tells a thread whose run
 * died from one a live run still uses (`probeLeftovers`). The daemon refuses a rename to a name any saved root has, and until 11-24 the name
 * was "chat page probe HH:MM": the daily run at 22:06Z met the name an earlier day's run took in the same minute, so 18 of the 125 probe
 * threads in the Mac's catalog copy that day had no name, such as 01a20f99, whose rename prime-calls.jsonl logs refused at 22:07:48.872Z.
 */
export const probeName = (tag: string, host = hostname(), pid = process.pid): string => `chat page probe ${tag} ${host}:${pid}`;
const PROBE_NAME = /^chat page probe [0-9a-f]{8} (\S+):(\d+)$/;
const PROBE_FIRST = /chat page probe [0-9a-f]{8}\. Reply with exactly: ok/;

/**
 * The live probe threads in a catalog copy whose run is gone. A name from `probeName` says which run made the thread, and `alive` says whether
 * that run still lives. A thread with an older probe name, or with none and the probe's first message, has no run that could still use it.
 * The hand-over of a release kills a running precheck before its own archive (fenceHandedOver in src/chat-handoff.ts): at 22:07:50Z on 11-24
 * that left 01a20f99 live at thinking off, and d7 counted it in sessions_off_high at 22:14Z.
 */
export function probeLeftovers(copy: string, alive: (host: string, pid: number) => boolean): string[] {
  let rows: unknown;
  try { rows = (JSON.parse(copy) as { rows?: unknown }).rows; } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const out: string[] = [];
  for (const row of rows as { lifecycle?: unknown; sessionId?: unknown; sessionName?: unknown; firstMessage?: unknown }[]) {
    if (row.lifecycle !== "live" || typeof row.sessionId !== "string") continue;
    const name = typeof row.sessionName === "string" ? row.sessionName.trim() : "";
    const run = PROBE_NAME.exec(name);
    if (run ? !alive(run[1]!, Number(run[2])) : name ? name.startsWith("chat page probe ") : typeof row.firstMessage === "string" && PROBE_FIRST.test(row.firstMessage)) {
      out.push(row.sessionId);
    }
  }
  return out;
}

/** Whether the run `probeName` names still lives: a run on another box cannot, since only the chat's box reads configuration.json. */
function runAlive(host: string, pid: number): boolean {
  if (host !== hostname()) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Archives each probe thread a gone run left live (`probeLeftovers`) through the chat service, and returns their ids. */
export async function archiveLeftovers(config: ChatConfig, copyFile = MAC_COPY, alive = runAlive): Promise<string[]> {
  const ids = probeLeftovers(await readFile(copyFile, "utf8").catch(() => ""), alive);
  const post = chatPost(config);
  const done = await Promise.all(ids.map(id => post(`api/threads/${encodeURIComponent(id)}/archive`, { by: "service_cleanup" }).then(() => id, (error: Error) => {
    process.stderr.write(`archive of the probe leftover ${id}: ${error.message}\n`);
    return null;
  })));
  return done.filter((id): id is string => id !== null);
}

/** A POST to the chat service's API, as the page sends it. */
function chatPost(config: ChatConfig): (route: string, body: unknown) => Promise<Record<string, unknown>> {
  const origin = `http://127.0.0.1:${config.port}`;
  const base = `${origin}/${config.capability}/`;
  return async (route, body) => {
    const res = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", "X-Chat-Token": config.csrfToken, Origin: origin },
      body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${route} ${res.status} ${text.slice(0, 200)}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
}

/** On 10-19 the 01:14:15Z release crash-looped from 7 s after it to past 01:18:52Z (p72), so a break up to 10 min after a release is its break. */
export const RELEASE_WINDOW_MS = 10 * 60_000;

/**
 * `via` says how `shown` was read: "watch" saw the lines arrive, "first paint" found them painted when the watcher went in. `cachedAssets`
 * and `fetchedAssets` count the app's scripts and styles that came from the browser's cache and over the network, read once `complete`
 * (the load event passed). All four are absent in output from the headless probe before 10-27.
 */
export interface BrowserLoad { shown?: number | null; via?: string | null; complete?: boolean; banner?: string | null; cachedAssets?: number; fetchedAssets?: number; error?: string }
/** The clicked thread's first-frame prefetch, in ms from the click (negative is before it): started, sent past the page's queue, first byte, done. */
export interface SwitchFrame { startMs: number; sentMs: number; firstByteMs: number; endMs: number }
/**
 * `primed` says whether the thread's first frame had come back before the click, so it painted from the prefetch; `frame` is null when no
 * prefetch of it finished by the paint. Both are absent in output from a probe before 10-27.
 */
export interface BrowserSwitch { id: string; ms: number | null; lines?: number; primed?: boolean | null; frame?: SwitchFrame | null }
/** `settle`: the prefetches back when the probe's settle ended and its clicks began, and their median time. */
export interface BrowserTabs { switches: BrowserSwitch[]; banner?: string | null; settle?: { frames: number; medianMs: number | null } }
/**
 * `late`: the probe ran past `BROWSE_BUDGET_MS`, as it does when the Mac drops off mid-run, so `runAway` counts it as a failed Mac read.
 * `retried`: the first browse lost the Mac's ssh, and these are the second browse's readings.
 */
export interface BrowserOutput { loads: BrowserLoad[]; tabs: BrowserTabs | { error: string }; load?: number; ms?: number; error?: string; late?: boolean; retried?: boolean }
/** `create` is the send that rides on the create call, which also waits on the Mac's worker start. */
export interface SendTiming { marker: string; sentAt: number; firstTokenAt: number; create?: boolean }
export interface Reading { value?: number; flagged: FlaggedSlice[]; lastEventAt?: number }

export const median = (values: readonly number[]): number | undefined => {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/** The daemon calls `get_queue` that `daemonRoundTrip` times: a read the Mac's daemon answers from memory, sent after each prompt. */
const ROUND_TRIP_METHOD = "get_queue";
/** Fewer calls in the send window leave the round trip unread instead of resting on one or two. */
const ROUND_TRIP_MIN_CALLS = 3;
/** About 6 h of prime-calls.jsonl at its busiest hour (whole-system.ts), so the send window is always in the tail. */
const PRIME_CALLS_TAIL_BYTES = 4_000_000;

/**
 * The Mac-to-box round trip during the sends: the median time of the chat service's own `get_queue` calls to `host`'s daemon that ended from
 * `from` to `to` (prime-calls.jsonl), over the same relay tunnel the prompts and replies take. Until 12-03 it was `ping -c 5` from the Mac,
 * which ran beside the Aside page loads: at 05:12Z on 12-03 it read 1447 ms while these calls took 232 to 238 ms, and at 05:20Z it lost 2 of 5
 * replies with 348 to 538 ms on the rest, so the run's 700 ms extra read as 0.48 round trips.
 */
export function daemonRoundTrip(lines: readonly string[], host: string, from: number, to: number): { ms: number; calls: number } | undefined {
  const times = lines.flatMap(text => {
    if (!text.includes(`"${ROUND_TRIP_METHOD}"`)) return [];
    let call: Record<string, unknown>;
    try { call = JSON.parse(text) as Record<string, unknown>; } catch { return []; }
    const at = typeof call.ts === "string" ? Date.parse(call.ts) : Number.NaN;
    return call.method === ROUND_TRIP_METHOD && call.host === host && call.outcome === "ok" && typeof call.ms === "number" && at >= from && at <= to ? [call.ms] : [];
  });
  const ms = times.length >= ROUND_TRIP_MIN_CALLS ? median(times) : undefined;
  return ms === undefined ? undefined : { ms, calls: times.length };
}

/** The error aside-repl.ts gives when the Mac's ssh ends with 255, as it does when the Mac sleeps or wakes mid-browse. */
const SSH_DROPPED = "aside mcp exited with code 255";

/** Whether a load or the tab run of this browse lost the Mac's ssh. */
export function sshDropped(output: Partial<BrowserOutput> | null): boolean {
  const tabs = output?.tabs && "error" in output.tabs ? output.tabs.error : undefined;
  return [...(output?.loads ?? []).map(sample => sample.error), tabs].some(error => error?.includes(SSH_DROPPED));
}

/**
 * Cold load and cold tab switch from the Mac probe's JSON line. A switch with no paint measure counts as `timeoutMs`. A browse whose ssh dropped,
 * or that a chat release (`releasedAt`) cut into, gives neither number, since its loads are no sample of the page: on 12-03 at 05:53Z the one
 * load before the drop read 1.86 s, and at 06:00Z a run with a release from 06:00:38Z read 2.46 s, while runs that day read 0.49 to 0.55 s.
 */
export function browserReadings(output: BrowserOutput, at: number, timeoutMs: number, releasedAt?: number): { load: Reading; tabs: Reading } {
  const load: Reading = { flagged: [] };
  const tabs: Reading = { flagged: [] };
  const cut = sshDropped(output) ? `the link to the Mac dropped mid-browse (${SSH_DROPPED})`
    : releasedAt !== undefined ? `the chat restarted for a release at ${new Date(releasedAt).toISOString()} mid-browse` : null;
  if (cut) {
    load.flagged.push({ at, kind: "source_error", excerpt: `${cut}, so tab switch and cold load are not measured` });
    return { load, tabs };
  }
  if (output.retried) load.flagged.push({ at, kind: "browse_retried", excerpt: `the first browse lost the Mac's ssh (${SSH_DROPPED}), so these numbers come from a second browse on a new connection` });
  const shown = output.loads.map(sample => sample.shown).filter((ms): ms is number => typeof ms === "number" && ms > 0);
  const failed = output.loads.filter(sample => !(typeof sample.shown === "number" && sample.shown > 0));
  const loadMedian = median(shown);
  if (loadMedian !== undefined) load.value = Math.round(loadMedian / 10) / 100;
  const counted = output.loads.filter(sample => typeof sample.cachedAssets === "number");
  const cached = counted.length ? `; ${counted.filter(sample => sample.cachedAssets! > 0 && !sample.fetchedAssets).length} of ${counted.length} took every app asset from the ` +
    `browser's cache, ${counted.filter(sample => sample.fetchedAssets! > 0).length} fetched some` : "";
  const firstPaint = output.loads.filter(sample => sample.via === "first paint").length;
  const read = firstPaint ? `; ${firstPaint} read at the first paint, since the lines had shown before the watcher went in` : "";
  load.flagged.push({ at, kind: "cold_load", excerpt: `${shown.length} of ${output.loads.length} cold loads showed the chat, median ${loadMedian === undefined ? "none" : Math.round(loadMedian)} ms, ` +
    `worst ${shown.length ? Math.round(Math.max(...shown)) : "none"} ms; Mac 1-min load ${output.load?.toFixed(1) ?? "unknown"}${cached}${read}` });
  for (const sample of failed) load.flagged.push({ at, kind: "cold_load_failed", excerpt: (sample.error ?? "the chat's lines never showed").slice(0, 600) });
  const banners = [...output.loads.map(sample => sample.banner), "switches" in output.tabs ? output.tabs.banner : null].filter((text): text is string => Boolean(text));
  for (const text of new Set(banners)) load.flagged.push({ at, kind: "banner_now", excerpt: `the page showed a red banner: ${text}`.slice(0, 600) });
  if (!("switches" in output.tabs)) {
    tabs.flagged.push({ at, kind: "source_error", excerpt: `the tab switches did not run: ${output.tabs.error}`.slice(0, 600) });
    return { load, tabs };
  }
  const times = output.tabs.switches.map(sample => sample.ms ?? timeoutMs);
  const switchMedian = median(times);
  if (switchMedian !== undefined) tabs.value = Math.round(switchMedian);
  const known = output.tabs.switches.filter(sample => typeof sample.primed === "boolean");
  const primed = known.length ? `; ${known.filter(sample => sample.primed).length} of ${known.length} chats primed before the click` : "";
  const settle = output.tabs.settle;
  const settled = settle ? `; ${settle.frames} first frames back when the clicks began, median ${settle.medianMs ?? "none"} ms each` : "";
  tabs.flagged.push({ at, kind: "tab_switch", excerpt: `${times.length} cold tab switches, median ${switchMedian === undefined ? "none" : Math.round(switchMedian)} ms, ` +
    `worst ${times.length ? Math.round(Math.max(...times)) : "none"} ms${primed}${settled}` });
  for (const sample of output.tabs.switches.filter(sample => sample.ms === null)) tabs.flagged.push({ at, kind: "tab_switch_stuck", item: sample.id, excerpt: `chat ${sample.id} did not paint within ${timeoutMs} ms` });
  for (const sample of output.tabs.switches.filter(sample => sample.primed === false)) {
    tabs.flagged.push({ at, kind: "tab_switch_unprimed", item: sample.id, excerpt: `chat ${sample.id} painted in ${sample.ms === null ? "no" : Math.round(sample.ms)} ms from its feed's snapshot: ${unprimedCause(sample.frame ?? null)}` });
  }
  return { load, tabs };
}

/** Why a clicked chat had no prefetched first frame: never fetched by its paint, or fetched too late, with where the request's time went. */
export function unprimedCause(frame: SwitchFrame | null): string {
  if (!frame) return "no first-frame prefetch of it came back by the paint";
  const when = (ms: number) => ms < 0 ? `${-ms} ms before the click` : `${ms} ms after the click`;
  return `its prefetch started ${when(frame.startMs)} and came back ${when(frame.endMs)}: ${frame.sentMs - frame.startMs} ms before the page sent it, ` +
    `${frame.firstByteMs - frame.sentMs} ms to the first byte, ${frame.endMs - frame.firstByteMs} ms to the last`;
}

interface SessionEntry { type?: string; timestamp?: string; message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string; diagnostics?: unknown } }

/**
 * When a failed turn's pool slot comes: Prime's credential wait marker, or pi-pool's "waits for its slot at <iso>" in the error text, which
 * the Mac's Prime wrote on 11-12 and 11-13 ("API key for provider ... temporarily unavailable ...: pi-pool: this session waits for its slot
 * at 2026-11-12T18:19:30.000Z") with no marker, so the reading named a slot wait as a failed reply.
 */
export function poolSlotAt(message: { errorMessage?: unknown; diagnostics?: unknown }): number | null {
  const marked = credentialWaitAt(message);
  if (marked !== null) return marked;
  const said = typeof message.errorMessage === "string" ? /waits for its slot at (\d{4}-\d\d-\d\dT[\d:.]+Z)/.exec(message.errorMessage) : null;
  const at = said ? Date.parse(said[1]!) : Number.NaN;
  return Number.isFinite(at) ? at : null;
}

/**
 * Extra round trips per send: the box's wait from the send to the first reply frame, less the Mac's own wait from its user entry to its reply
 * entry, over the round trip. A reply that is an error, such as pi-pool's slot wait, still crossed the same path, so it is timed and listed;
 * a send whose entries are missing is listed and left out. The create send is listed and left out of the median, since its wait holds the
 * Mac's worker start, which a message to a chat that runs never has; with no follow-up timed it is the value, as their upper bound.
 */
export function replyExtra(sends: readonly SendTiming[], macSession: string, rttMs: number, at: number): Reading {
  const reading: Reading = { flagged: [] };
  const entries = macSession.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as SessionEntry).filter(entry => entry.type === "message");
  const counts: number[] = [];
  let createCount: number | undefined;
  for (const send of sends) {
    const user = entries.findIndex(entry => entry.message?.role === "user" && JSON.stringify(entry.message.content).includes(send.marker));
    const reply = user < 0 ? undefined : entries.slice(user + 1).find(entry => entry.message?.role === "assistant");
    if (!reply) { reading.flagged.push({ at, kind: "reply_unmatched", excerpt: `${send.marker}: the Mac's session file has no ${user < 0 ? "user entry" : "reply"} for it` }); continue; }
    // A dhx.3 Prime ends a turn the pool holds on its credential wait marker, a wait for the slot and no failed reply.
    const waitAt = reply.message?.stopReason === "error" ? poolSlotAt(reply.message) : null;
    if (waitAt !== null) reading.flagged.push({ at, kind: "reply_pool_wait", excerpt: `${send.marker}: the Mac's turn waits for its pi-pool slot until ${new Date(waitAt).toISOString()}, timed as its reply` });
    else if (reply.message?.stopReason === "error") reading.flagged.push({ at, kind: "reply_error", excerpt: `${send.marker}: the Mac's turn ended in an error, timed as its reply: ${reply.message.errorMessage ?? "no message"}`.slice(0, 600) });
    const own = Date.parse(reply.timestamp ?? "") - Date.parse(entries[user]!.timestamp ?? "");
    const seen = send.firstTokenAt - send.sentAt;
    const extra = seen - own;
    if (!send.create) counts.push(extra / rttMs);
    else createCount = extra / rttMs;
    reading.flagged.push({ at, kind: send.create ? "reply_new_thread" : "reply", excerpt: `${send.marker}: first reply frame on the box ${seen} ms after the send, the Mac's own turn ${own} ms, extra ${extra} ms = ` +
      `${(extra / rttMs).toFixed(2)} round trips of ${Math.round(rttMs)} ms` });
  }
  // A pool slot past the probe's bound leaves only the create send, as in 4 of 4 runs from 11-12 19:36 to 11-15 07:06 (1.37 to 1.62 round
  // trips each). It also holds the Mac's worker start, so it reads at or above its follow-ups (10-27 to 11-09: create 0.97 to 3.68 against
  // follow-up medians of 0.9 to 1.8), and it stands in as their upper bound instead of leaving the metric unread.
  const createOnly = counts.length === 0 ? createCount : undefined;
  if (createOnly !== undefined) reading.flagged.push({ at, kind: "reply_create_only", excerpt: `no follow-up was timed, so the new-thread send's ${createOnly.toFixed(2)} round trips, which hold the Mac's worker start too, stand in as the upper bound` });
  const value = median(counts) ?? createOnly;
  if (value !== undefined) reading.value = Math.round(value * 10) / 10;
  return reading;
}

const timeOf = (line: string): number => Date.parse(line.slice(0, line.indexOf(" ")));

/** The first stop, reload or start of the chat from `from` to `to` in `journal`, the lines a release writes, or none. */
export function releaseDuring(journal: string, from: number, to: number): number | undefined {
  return journal.split("\n").filter(line => /^\d{4}-\d\d-\d\dT/.test(line) && /(Stopping|Reloading|Starting|Started) sieun-pi-chat\.service/.test(line))
    .map(timeOf).find(time => time >= from && time <= to);
}

/**
 * The exit status systemd gives a start that failed in its own setup before the command ran (systemd.exec(5), "Process Exit Codes": 200
 * EXIT_CHDIR to 245 EXIT_BPF). On 11-08 at 09:29:13Z the release's start failed to attach to its cgroup (219/CGROUP), and the rollback start
 * 0.4 s later served from 09:29:18Z, so the page waited 11.5 s from the stop, as long as a slow release, and saw no chat that crashed.
 */
const setupFailure = (status: number): boolean => status >= 200 && status <= 245;

/**
 * Releases in the 24 h before `now` from `journalctl --user -u sieun-pi-chat -o short-iso-precise`, and the ones with a break. A release is a
 * stop of the unit or, since the hand-over of 11-08 14:56Z, a reload (scripts/release-chat.mjs). Its break is a "Main process exited" after
 * the release's restart, or after the reload itself, and before the next release or `RELEASE_WINDOW_MS`: on 11-08 at 21:55:14Z the chat
 * that was handing over threw EACCES 3 s after the reload, its successor ended with it, and the port went unanswered for 14 s. A start that
 * failed in systemd's setup (`setupFailure`) is no break when the next start after it runs to the window's end, since the page met no chat
 * that crashed. The owner outbox keeps a send on disk and retries it across restarts, so a release loses no page message by itself; the agent
 * outbox's "message ... dropped" lines are sends to sessions that are gone, 9 in the 24 h to 10-19 15:30Z and 4 of them away from any release,
 * so they do not count. `lastEventAt` is the newest broken release's time, which the 24 h window keys on, or with no break the newest
 * release's, and none with no release in 24 h. AI harness d9 read the count as a lagging window on 10-23 because it had none.
 */
export function releaseBreaks(journal: string, now: number): Reading {
  const reading: Reading = { flagged: [] };
  const since = now - 24 * 3_600_000;
  const lines = journal.split("\n").filter(line => /^\d{4}-\d\d-\d\dT/.test(line));
  const releases = lines.flatMap(line => {
    const kind = line.includes("Stopping sieun-pi-chat.service") ? "stop" : line.includes("Reloading sieun-pi-chat.service") ? "reload" : null;
    const at = timeOf(line);
    return kind && at >= since ? [{ kind, at }] : [];
  });
  const starts = lines.filter(line => /Start(?:ing|ed) sieun-pi-chat\.service/.test(line)).map(timeOf);
  const exits = lines.filter(line => line.includes("Main process exited"))
    .map(line => ({ at: timeOf(line), status: Number(/status=(\d+)/.exec(line)?.[1]), text: line.slice(line.indexOf("Main process")) }));
  let broken = 0;
  releases.forEach((release, index) => {
    const end = Math.min(releases[index + 1]?.at ?? Infinity, release.at + RELEASE_WINDOW_MS);
    const restart = release.kind === "reload" ? release.at : starts.find(at => at >= release.at) ?? release.at;
    const inWindow = exits.filter(exit => exit.at > restart && exit.at < end);
    const found = inWindow.filter(exit => {
      if (!setupFailure(exit.status)) return true;
      const next = starts.find(at => at > exit.at && at < end);
      return next === undefined || inWindow.some(later => later.at > next);
    });
    if (!found.length) return;
    broken++;
    reading.lastEventAt = release.at;
    reading.flagged.push({ at: release.at, kind: "release_break", item: new Date(release.at).toISOString(),
      excerpt: `the release at ${new Date(release.at).toISOString()} (${release.kind}): ${found.length} break${found.length > 1 ? "s" : ""}, first ${found[0]!.text}`.slice(0, 600) });
  });
  reading.value = broken;
  if (!broken && releases.length) reading.lastEventAt = Math.max(...releases.map(release => release.at));
  reading.flagged.push({ at: now, kind: "releases", excerpt: `${releases.length} chat releases in 24 h, ${broken} with a break` });
  return reading;
}

type Exec = (file: string, args: readonly string[], options?: { input?: string; timeoutMs?: number; cwd?: string }) => Promise<string>;
const exec: Exec = (file, args, options = {}) => new Promise((resolve, reject) => {
  const child = execFile(file, [...args], { encoding: "utf8", timeout: options.timeoutMs ?? 30_000, maxBuffer: 256 * 1024 * 1024, cwd: options.cwd },
    (error, stdout, stderr) => error ? reject(new Error(`${file} ${args.slice(0, 3).join(" ")}: ${(stderr || error.message).trim().slice(0, 300)}`)) : resolve(stdout));
  if (options.input !== undefined) child.stdin!.end(options.input);
});
/**
 * The Mac's sshd hung up before login. On 10-30 at 11:13Z and 11:15Z, while the Mac woke with a 1-min load of 72 and every duty's host-back
 * run reached it at once, it dropped this probe's session read ("Connection closed by ... port 22") and ping ("kex_exchange_identification:
 * read: Connection reset by peer"), and the same ssh answered right after. sshd's default MaxStartups drops new connections that way.
 */
export const droppedBeforeLogin = (message: string): boolean =>
  /kex_exchange_identification|Connection (reset by peer|closed by \S+ port)/.test(message);
const sshOnce = (command: string, seconds: number, input?: string): Promise<string> =>
  exec("timeout", [String(seconds), "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", MAC, command], { timeoutMs: (seconds + 5) * 1000, ...(input === undefined ? {} : { input }) });
/** One ssh to the Mac, bounded on the box, since the Mac has no `timeout` command, sent again once when sshd dropped it before login. */
const onMac = (command: string, seconds: number, input?: string): Promise<string> =>
  sshOnce(command, seconds, input).catch((error: Error) => droppedBeforeLogin(error.message) ? sshOnce(command, seconds, input) : Promise.reject(error));

export interface ChatConfig { port: number; capability: string; csrfToken: string; publicOrigin?: string }

const SWITCH_TIMEOUT_MS = 10_000;
/** The old headless probe's bound (`timeout 190` on its ssh); the browser part runs before the sends, whose new-thread bound is 10 of the precheck's 15 min. */
const BROWSE_BUDGET_MS = 190_000;

/** The Mac's 1-minute load from `sysctl -n vm.loadavg`, such as "{ 5.98 9.31 11.52 }". */
export function parseLoadavg(text: string): number | undefined {
  const match = /^\{\s*([\d.]+)/.exec(text.trim());
  return match ? Number(match[1]) : undefined;
}

/**
 * The page URL the probe opens. `?t=<chat>` is the query the page's boot script would otherwise add with a reload before the timed document.
 * `background` makes the page's thread feeds background ones (client/feeds.ts), so the probe's opens and clicks wake no dormant chat and
 * restart no chat's idle clock: until 11-09 each run woke about 4 dormant chats (vent, slack green guy, AI harness VP, metal-management),
 * each then held loaded 15 min (c92). The page paints from the same first frames either way, since a wake attaches only after the paint.
 */
export const probeUrl = (origin: string, capability: string, chatId: string): string =>
  `${origin}/${capability}/?t=${encodeURIComponent(chatId)}&background=1#${chatId}`;

/**
 * Cold loads and tab switches in the owner's Aside on the Mac (chat-page-mac-probe.ts), over one `aside mcp` that runs there through ssh on
 * its own connection, so it never rides a shared mux master that died unnoticed. A browse whose ssh dropped runs once more on a new
 * connection: on 12-03 from 05:35Z to 05:56Z the Mac's Tailscale link to the box's DERP region timed out or reset 5 times while the Mac was
 * awake and in use, and each drop ended every ssh to it with 255.
 */
async function browse(config: ChatConfig, chatId: string): Promise<BrowserOutput> {
  if (!config.publicOrigin) throw new Error("configuration.json has no publicOrigin, so the Mac has no URL for the page");
  const first = await browseOnce(probeUrl(config.publicOrigin, config.capability, chatId));
  if (!sshDropped(first)) return first;
  return { ...await browseOnce(probeUrl(config.publicOrigin, config.capability, chatId)), retried: true };
}

async function browseOnce(url: string): Promise<BrowserOutput> {
  const repl = asideRepl("ssh", ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ControlPath=none", MAC, "exec $HOME/.local/bin/aside mcp"]);
  let over = false;
  const stop = setTimeout(() => { over = true; repl.stop(); }, BROWSE_BUDGET_MS);
  try {
    const output = await browseInAside(repl, { url, loads: LOADS, switches: SWITCHES, loadTimeoutMs: 20_000, switchTimeoutMs: SWITCH_TIMEOUT_MS, clickTimeoutMs: 5000,
      settleMs: 3000, gapMs: 300 });
    const late = `the Aside probe ran past ${BROWSE_BUDGET_MS / 1000} s`;
    const loads = over ? output.loads.map(sample => sample.error ? { error: late } : sample) : output.loads;
    const tabs = over && "error" in output.tabs ? { error: late } : output.tabs;
    const load = await onMac("sysctl -n vm.loadavg", 40).then(parseLoadavg, () => undefined);
    return { ...output, loads, tabs, ...(load === undefined ? {} : { load }), ...(over ? { late: true } : {}) };
  } finally {
    clearTimeout(stop);
    repl.stop();
  }
}

/**
 * `firstReplyMs` bounds the new thread's first turn, and `slotWaitMs` its wait once pi-pool holds it for a slot; tests make both short. `startSkill` is the New chat box's start
 * skill (new-chat.json), which the page puts before the owner's first message (startMessage), so the new-thread send takes his path.
 */
export async function sendProbe(config: ChatConfig, firstReplyMs = FIRST_REPLY_MS, startSkill: string | null = null, slotWaitMs = POOL_SLOT_WAIT_MS): Promise<{ id: string; sends: SendTiming[] }> {
  const origin = `http://127.0.0.1:${config.port}`;
  const base = `${origin}/${config.capability}/`;
  const post = chatPost(config);
  type Message = { role?: string; content?: unknown; stopReason?: string; errorMessage?: unknown; diagnostics?: unknown };
  type Frame = { event?: string; sub?: number; data?: { type?: string; event?: { type?: string; message?: Message }; snapshot?: { messages?: Message[]; streaming?: boolean } } };
  const ws = new WebSocket(`${base.replace("http", "ws")}api/ws?token=${config.csrfToken}`, { headers: { Origin: origin } });
  const frames: { at: number; frame: Frame }[] = [];
  ws.on("message", data => { try { frames.push({ at: Date.now(), frame: JSON.parse(data.toString()) as Frame }); } catch { /* a frame that is not JSON is no thread event */ } });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  const until = async (from: number, test: (frame: Frame) => boolean, timeoutMs: number, what: string): Promise<{ at: number; index: number }> => {
    const deadline = Date.now() + timeoutMs;
    for (let index = from; ; ) {
      for (; index < frames.length; index++) if (test(frames[index]!.frame)) return { at: frames[index]!.at, index };
      if (Date.now() > deadline) throw new Error(`no ${what} within ${timeoutMs / 1000} s`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  const marker = (tag = randomUUID().slice(0, 8)) => `chat page probe ${tag}.`;
  const tag = randomUUID().slice(0, 8);
  const firstText = marker(tag);
  // The New chat box asks the Mac for a spare session while the owner writes (ThreadHub.prewarm), and his writing takes longer than the spare's
  // start, so the send is timed once the spare is ready, as his is.
  await post("api/new-chat/prewarm", { host: "mac", cwd: "/Users/sieunpark", ...MODEL, thinkingLevel: "off" });
  const createdAt = Date.now();
  const created = await post("api/threads", { requestId: randomUUID().replaceAll("-", ""), host: "mac", cwd: "/Users/sieunpark", kind: "thread", ...MODEL, thinkingLevel: "off",
    name: probeName(tag), message: startMessage(`${firstText} Reply with exactly: ok`, startSkill) });
  const id = String(created.id);
  const sends: SendTiming[] = [];
  try {
    ws.send(JSON.stringify({ type: "subscribe", sub: 1, feed: "thread", id }));
    const mine = (frame: Frame) => frame.event === "thread" && frame.sub === 1;
    const kind = (frame: Frame) => frame.data?.type === "event" ? frame.data.event?.type : undefined;
    const reply = (frame: Frame) => mine(frame) && ["message_update", "message_end"].includes(kind(frame) ?? "") && frame.data!.event!.message?.role === "assistant";
    const first = await until(0, frame => reply(frame) || (mine(frame) && frame.data?.type === "snapshot" && (frame.data.snapshot?.messages ?? []).some(message => message.role === "assistant")),
      firstReplyMs, "first reply frame");
    sends.push({ marker: firstText, sentAt: createdAt, firstTokenAt: first.at, create: true });
    // The page's subscribe can answer after the first turn already ended, since the first message leaves with the create: its snapshot then
    // holds the reply and streams nothing, and no agent_end follows. On 10-20 at 06:46Z that read as "no first turn end within 300 s" and
    // left p93's metric unread, while the turn had ended in the slot-wait error 2 s after the send.
    // A snapshot ended the turn only when it says so: nothing streams, no retry waits, and its last reply is no error. A slot wait that outlasts
    // the bound leaves the follow-ups unsent and the new-thread send still read.
    const snap = frames[first.index]!.frame.data?.type === "snapshot" ? frames[first.index]!.frame.data!.snapshot as { streaming?: unknown; retry?: unknown; messages?: { role?: string; stopReason?: string }[] } : null;
    const ended = snap !== null && "retry" in snap && snap.retry === null && !snap.streaming &&
      (snap.messages ?? []).filter(message => message.role === "assistant").at(-1)?.stopReason !== "error";
    const end = ended ? first : await until(first.index, frame => mine(frame) && (kind(frame) === "agent_end" || kind(frame) === "auto_retry_start"),
      Math.max(1, createdAt + firstReplyMs - Date.now()), "first turn end").catch(() => null);
    if (!end) return { id, sends };
    // A first turn that ended in an error, such as pi-pool's slot wait, goes into a retry after its agent_end, and a follow-up sent then waits
    // behind it: on 10-20 at 05:49Z the follow-up got no user message in 120 s. So the follow-ups wait for a turn that ends with no error,
    // within the new thread's bound; at 05:52Z the slot came after about 1 min, and a probe that sent none left p93's metric unread.
    // The newest assistant outcome in the frames decides, a snapshot's last assistant message included: at 06:05Z on 10-20 the subscribe
    // answered with a snapshot that already held the slot-wait error, and follow-ups sent behind its retry read up to 89 round trips.
    const failed = (from: number, to: number) => {
      let error = false;
      let slotAt: number | null = null;
      for (const { frame } of frames.slice(from, to + 1)) {
        if (!mine(frame)) continue;
        const message = frame.data?.type === "snapshot" ? (frame.data.snapshot?.messages ?? []).filter(message => message.role === "assistant").at(-1)
          : kind(frame) === "message_end" && frame.data?.event?.message?.role === "assistant" ? frame.data.event.message : undefined;
        if (message) {
          error = message.stopReason === "error";
          slotAt = error ? poolSlotAt(message) : null;
        }
        // A retry that starts holds the turn, whatever its last message said; the turn after it decides.
        else if (kind(frame) === "auto_retry_start") error = true;
      }
      return { error, slotAt };
    };
    // Once the pool holds the turn, the follow-ups wait for its slot up to `slotWaitMs` instead of the first frame's bound: on 12-03 at 05:15Z
    // and 05:27Z the slot moved from 05:24Z to 05:26Z, and from 05:36Z through two token hook errors to a reply at 05:37:45Z, 10 s before the
    // 10 min bound, so both runs timed only the new-thread send.
    let bound = createdAt + firstReplyMs;
    for (let from = first.index, turn = end.index; ; ) {
      const { error, slotAt } = failed(from, turn);
      if (!error) break;
      if (slotAt !== null) bound = Math.max(bound, createdAt + slotWaitMs);
      // A slot past the bound cannot come in this probe: on 11-12 at 10:36Z the Mac's pool named 18:19Z, and the probe sat its whole 10 min.
      if (slotAt !== null && slotAt > bound) return { id, sends };
      const left = bound - Date.now();
      const next = left > 0 ? await until(turn + 1, frame => mine(frame) && kind(frame) === "agent_end", left, "turn after the slot wait").catch(() => null) : null;
      if (!next) return { id, sends };
      from = turn + 1;
      turn = next.index;
    }
    for (let count = 1; count < SENDS; count++) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      const text = marker();
      const from = frames.length;
      const sentAt = Date.now();
      await post(`api/threads/${encodeURIComponent(id)}/prompt`, { requestId: randomUUID().replaceAll("-", ""), message: `${text} Reply with exactly: ok`, mode: "followUp", images: [] });
      const user = await until(from, frame => mine(frame) && kind(frame) === "message_start" && frame.data!.event!.message?.role === "user" && JSON.stringify(frame.data!.event!.message.content).includes(text), Math.min(120_000, firstReplyMs), "user message");
      const token = await until(user.index + 1, reply, 300_000, "reply frame");
      sends.push({ marker: text, sentAt, firstTokenAt: token.at });
      const done = await until(token.index, frame => mine(frame) && (kind(frame) === "agent_end" || kind(frame) === "auto_retry_start"), 300_000, "turn end");
      if (kind(frames[done.index]!.frame) === "auto_retry_start") break;
    }
  } finally {
    await post(`api/threads/${encodeURIComponent(id)}/archive`, { by: "service_cleanup" }).catch(() => undefined);
    ws.close();
  }
  return { id, sends };
}

const settle = <T>(promise: Promise<T>): Promise<T | Error> => promise.catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));

/**
 * The `host_away` item for this run: Tailscale's read before the Mac reads (`away`), else, when a Mac read failed, the item `silent` gives for
 * a Mac that answers no tailscale ping after it. On 11-04 at 01:06Z and 01:13Z the Mac read online, then slept during the run: Aside's ssh
 * exited 255, the ping ssh and the sends timed out, and the run read "the precheck failed" instead of a rerun once the Mac is back. A browse
 * that ran past its budget fails too: on 11-09 at 02:55Z the Mac dropped off mid-browse, 9 of 10 loads ran past 190 s and the one load
 * before the drop (1.76 s) became cold_load_s, a miss, while runs with the Mac up read 0.32 to 0.45 s. A browse whose ssh dropped fails too,
 * however fast it ended: on 12-03 at 05:53Z 9 of 10 loads and the tab run read `aside mcp exited with code 255` well inside the budget.
 */
export async function runAway(away: FlaggedSlice | undefined, reads: readonly unknown[], silent: () => Promise<FlaggedSlice | undefined>): Promise<FlaggedSlice | undefined> {
  const failed = (read: unknown) => read instanceof Error || (read as Partial<BrowserOutput> | null)?.late === true || sshDropped(read as Partial<BrowserOutput> | null);
  return away ?? (reads.some(failed) ? silent() : undefined);
}

export async function measure(chatId: string): Promise<PrecheckOutput> {
  const at = Date.now();
  const config = JSON.parse(await readFile(join(DATA_DIR, "configuration.json"), "utf8")) as ChatConfig;
  const away = await macAway(MAC, "tab switch, cold load and the Mac chat reply wait are", at);
  const offline = away?.excerpt;
  const skipped = Promise.resolve(new Error(offline));
  const browseFrom = Date.now();
  const browser = await (offline ? skipped : settle(browse(config, chatId)));
  const browseTo = Date.now();
  // After the browse, so a release that cut into it is in the journal.
  const journal = await settle(exec("journalctl", ["--user", "-u", "sieun-pi-chat", "--since", `@${Math.floor((at - 25 * 3_600_000) / 1000)}`, "-o", "short-iso-precise", "--no-pager"], { timeoutMs: 60_000 }));
  const silent = () => macSilent(MAC, "tab switch, cold load and the Mac chat reply wait are", at);
  const early = await runAway(away, [browser], silent);
  const startSkill = await readFile(join(DATA_DIR, "new-chat.json"), "utf8").then(text => parseStartSkill((JSON.parse(text) as { startSkill?: unknown }).startSkill ?? null), () => null);
  const sendsFrom = Date.now();
  const replies = early ? new Error(early.excerpt) : await settle(sendProbe(config, FIRST_REPLY_MS, startSkill));
  const sendsTo = Date.now();
  // After this run's own archive, so the leftovers of a run the hand-over cut go at the next run, its rerun included.
  if (!early) await archiveLeftovers(config).catch((error: Error) => { process.stderr.write(`probe leftovers: ${error.message}\n`); });
  const macSession = replies instanceof Error ? replies : await settle(onMac(`cat .prime/agent/sessions/${replies.id.replace(/[^0-9a-f-]/g, "")}.jsonl`, 40));
  const gone = early ?? await runAway(undefined, [replies, macSession], silent);
  const metrics: Record<string, number> = {};
  const flagged: FlaggedSlice[] = [];
  const sourceError = (excerpt: string) => flagged.push({ at, kind: "source_error", excerpt: excerpt.slice(0, 600) });
  const lastEventAt: Record<string, number> = {};
  const take = (key: string, reading: Reading) => {
    if (reading.value !== undefined) metrics[key] = reading.value;
    if (reading.lastEventAt !== undefined) lastEventAt[key] = reading.lastEventAt;
    flagged.push(...reading.flagged);
  };

  if (gone) flagged.push(gone);
  else {
    if (browser instanceof Error) sourceError(`the Aside page on the Mac did not run, so tab switch and cold load are not measured: ${browser.message}`);
    else {
      const released = journal instanceof Error ? undefined : releaseDuring(journal, browseFrom, browseTo);
      const { load, tabs } = browserReadings(browser, at, SWITCH_TIMEOUT_MS, released);
      take("cold_tab_switch_ms", tabs);
      take("cold_load_s", load);
    }
    if (replies instanceof Error) sourceError(`the Mac chat sends did not finish: ${replies.message}`);
    else if (macSession instanceof Error) sourceError(`the Mac's session file for ${replies.id} could not be read: ${macSession.message}`);
    else {
      const calls = await tailLines(join(DATA_DIR, "prime-calls.jsonl"), PRIME_CALLS_TAIL_BYTES).catch(() => []);
      const trip = daemonRoundTrip(calls, MAC_HOST, sendsFrom, sendsTo);
      if (trip === undefined) sourceError(`prime-calls.jsonl holds fewer than ${ROUND_TRIP_MIN_CALLS} ${ROUND_TRIP_METHOD} calls to the Mac's daemon during the sends, so the round trip is not measured`);
      else {
        flagged.push({ at, kind: "reply_round_trip", excerpt: `${trip.calls} ${ROUND_TRIP_METHOD} calls from the chat to the Mac's daemon during the sends, median ${Math.round(trip.ms)} ms` });
        take("mac_chat_reply_extra_rtt", replyExtra(replies.sends, macSession, trip.ms, at));
      }
    }
  }

  if (journal instanceof Error) sourceError(`journalctl for sieun-pi-chat: ${journal.message}`);
  else take("release_breaks_24h", releaseBreaks(journal, at));
  return { metrics, flagged, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}

async function main(): Promise<void> {
  const chatId = dutyChat(process.env, process.argv[2]);
  const text = JSON.stringify(await measure(chatId), null, 2) + "\n";
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, text);
  else process.stdout.write(text);
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
