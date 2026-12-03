import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { readdirSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { DutyStore } from "../../src/chat-duty-store.ts";
import { ownerChats } from "../../src/owner-chats.ts";
import { type CutSpan, cutWords, readCut, readCutSpans, tailLines, type CutCause } from "../../src/cut-end.ts";
import { activePause, checkInSettings } from "../../src/checkin-settings.ts";
import { BoardStore } from "../../src/chat-board-store.ts";
import { OPEN, walk } from "../../src/checkin-steps.ts";
import { type PoolQueue, readPoolQueue, slotParkOf } from "../../src/slot-park.ts";
import { stepSessions, unmovedSteps } from "../../src/unmoved-steps.ts";
import { waitHolds } from "../../src/checkin-end-state.ts";
import type { ChatBoard, MemoryGroupId, PlanItem } from "../../src/shared/types.ts";
import { type AgentLine, type AsideTabs, FEED_OWNERS, type HostUsable, type JobRig, type KernelRig, LINGER_MS, type LingerLine, isLinuxReading, parseLinuxReading, readWatch, type StrayServerLine, type IdlePm2Line, type TestBrowserLine, UNREAD_AT_STOP, unusable, type UsableReading, type WaitingTree, type WatchLine, type WorkerLine, type WorkerTree } from "../../src/mac-usable-watch.ts";
import { QUIET_MINUTES, QUIET_TARGET_GB, quietMinutes } from "../../src/quiet-minutes.ts";
import { type HungCall, PROGRESS_CORES } from "../../src/hung-calls.ts";
import type { StoppedCall } from "../../src/hung-stop.ts";
import { chatDataDir } from "../../src/owner-ok.ts";
import { beatStale, type CacheBeat, pendingWakes, readBeat, treeSessions, treeWakes } from "../../src/wakes.ts";
import { processEvidence } from "../../src/proc-evidence.ts";
import { blockedChat, harnessSlow, slowChat, workerMisses } from "../../src/harness-slow.ts";
import { blameSupervisorStalls, chatNamer, type DaemonFault, type SessionOwner, sessionOwners, faultWords, type ListedSession, listedSessions, type QueueOverrun, readQueueOverruns, readReopenedSends, readServiceFaults, readSupervisorFaults, readSupervisorStalls, SLOW_MS } from "../../src/daemon-faults.ts";
import { readRecords } from "../../src/orphan-services.ts";
import { type HostFiles, hostUpdateSpans, readUpdateSpans, type UpdateSpan } from "../../src/prime-update.ts";
import { deliveryCandidates, outboxLandings, readSessionMarks, type SlotWaitTimeout, splitSlotWaits } from "../../src/slot-wait-timeouts.ts";
import { CHECK_IN_DUTY_ID, type DutyRunRecord, type FlaggedSlice, HOST_AWAY, type PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { effectiveRun, metricStreaks, missStreak, newestReading, stillMissed } from "../../src/shared/duty-streak.ts";
import { type PrimeEvent, primeWords, readCallLogs, readPrimeEvents } from "./prime-call-logs.ts";
import { missedKeys, parseDutyLink } from "../../src/shared/duty-fixes.ts";
import { boardMetricsClean } from "../../src/checkin-findings.ts";
import { dutyHold, type NamedChat, withLinkedBoards } from "../../src/shared/todo-hold.ts";
import type { HostHold } from "../../src/shared/host-hold.ts";
import { readsTheShare } from "./duty-fleet.ts";
import type { PrimeCall, PrimeCallOutcome } from "../../src/prime-calls.ts";
import { type Host, listHostDir, loadHosts, readHostFile } from "../../src/hosts.ts";
import { peerReach, readTailscaleStatus } from "../../src/host-reach.ts";

/** One box's numbers in a watch line: the box that wrote the line, then each other box it read through that box's relay (HostWatchLine). */
export interface HostView { name: string; usable: HostUsable | null; workers: number; workerGb: number; top: readonly WorkerLine[]; serviceGb?: number; agents?: AgentLine; error?: string;
  /** Tailscale read the box offline that minute (HostWatchLine.offline). */
  offline?: true;
  /** The Playwright or Puppeteer browsers agents ran on the box that minute; only the Mac's helper lists them (HostWatchLine.testBrowsers). */
  testBrowsers?: readonly TestBrowserLine[];
  /** The stray stdio MCP servers the box's footprint read stopped that minute (HostWatchLine.strayServers). */
  strayServers?: readonly StrayServerLine[];
  /** The pm2 God Daemons on the box that minute that run no process or have a relative home (HostWatchLine.idlePm2). */
  idlePm2?: readonly IdlePm2Line[];
  /** Every worker of the box that minute (WatchLine.byWorker); absent on lines written before 10-20. */
  byWorker?: readonly WorkerTree[];
  /** The box's loaded sessions idle past the unload window that minute (HostWatchLine.lingering). */
  lingering?: readonly LingerLine[];
  /** The Mac's open Aside tabs and how many agents opened that minute (HostWatchLine.asideTabs). */
  asideTabs?: AsideTabs;
  /** The box's job rigs that minute (HostWatchLine.jobRigs). */
  jobRigs?: readonly JobRig[];
  /** The box's sessions by what their commands held that minute (HostWatchLine.kernelRigs). */
  kernelRigs?: readonly KernelRig[];
  /** The swap in use on the box that minute in GB (HostWatchLine.swapGb). */
  swapGb?: number }
/** Lines written before 10-18 04:5xZ name no box, and the Mac wrote every one of them. */
export const UNNAMED_HOST = "mac";
/**
 * The name of a line with no box whose own reading is a Linux one, which the Mac never writes. From 20:11:16Z to 20:13:28Z on 10-29
 * release-516eb84 read no hosts.json, since its Mac entry carried a role it threw on, and wrote us-metal02's readings with no box; d1 counted the
 * 20:11Z line, at 2.16 runnable a core, as a red Mac minute while the Mac was offline.
 */
export const UNNAMED_LINUX_HOST = "a Linux box with no name";
/** The box that wrote `line`: its `host`, else the Mac for a Mac reading or none, else UNNAMED_LINUX_HOST. */
export const lineHost = (line: Pick<WatchLine, "host" | "usable">): string =>
  line.host ?? (line.usable && isLinuxReading(line.usable) ? UNNAMED_LINUX_HOST : UNNAMED_HOST);

/** A Linux reading a line kept from before host-stats.ts read the CPU set, or a malformed one, is no reading (`parseLinuxReading`). */
export const OLD_LINUX_READING = "an old-format or invalid Linux reading";
const checked = (usable: HostUsable | null | undefined): { usable: HostUsable | null; error?: string } =>
  !usable || !isLinuxReading(usable) || parseLinuxReading(usable) ? { usable: usable ?? null } : { usable: null, error: OLD_LINUX_READING };

/**
 * Whether `box` read usable in the watch line just before [from, to) and in the one just after, each within a minute of it. A chat service that
 * stops while a relay read is out writes that box as unread (UNREAD_AT_STOP), which says the harness restarted, not that the box was in doubt:
 * at 14:12:29Z on 10-19 a release's stop wrote the Mac unread, the Mac read usable at 14:11:30Z and 14:13:30Z, and d7 counted 14:12Z unknown.
 * A stop next to a minute Tailscale read the box offline counts offline instead (`offlineAround`): at 20:46:25Z on 10-23 a release's stop
 * wrote the Mac unread, Tailscale read it offline 20:22Z to 20:45Z and 20:47Z to 20:51Z, and d7 counted 20:46Z unknown, 29 of 30 clean.
 */
export function usableAround(watch: readonly WatchLine[], box: string, from: number, to: number): boolean {
  const viewOf = (line: WatchLine): HostView | undefined => hostViews(line).find(candidate => candidate.name === box);
  const reads = (line: WatchLine | undefined): boolean => {
    const view = line && viewOf(line);
    return !!view?.usable && !unusable(view.usable).length;
  };
  // A line the same stop wrote unread is skipped: at 06:34:04Z on 12-03 a stop wrote the Mac unread for 06:33Z and again in its own sample
  // for 06:34Z, the Mac read usable at 06:32:30Z and 06:34:30Z, and d7 counted 06:33Z unknown, 29 of 30 clean.
  const judged = (line: WatchLine): boolean => viewOf(line)?.error !== UNREAD_AT_STOP;
  return reads(watch.findLast(line => { const at = Date.parse(line.at); return at < from && at >= from - MINUTE && judged(line); }))
    && reads(watch.find(line => { const at = Date.parse(line.at); return at >= to && at < to + MINUTE && judged(line); }));
}

/**
 * The reading `box` took itself in [from, to), carried by a later line whose relay read reached it (mac-usable-watch.ts `LateReading`), or
 * null. A box that read itself that minute was up, so its own reading judges the minute: from 05:31Z to 05:44Z on 12-03 the relay could not
 * reach the Mac in 4 minutes over Tailscale's hkg DERP relay while its pressure feed stayed fresh, and d7 counted them unknown, 25 of 30 clean.
 */
export function lateReading(watch: readonly WatchLine[], box: string, from: number, to: number): HostUsable | null {
  for (const line of watch) {
    if (Date.parse(line.at) < to) continue;
    const late = line.hosts?.find(host => host.name === box)?.late?.find(read => { const at = Date.parse(read.at); return at >= from && at < to; });
    if (late) return checked(late.usable).usable;
  }
  return null;
}

/**
 * Whether `view`'s swap shrank since the box's view in the last watch line before `line`, read within 2 minutes (mac-usable-watch.ts
 * `unusable`'s `swapFell`): at 10:27Z on 11-25 the Mac's swap went from 12.3 to 9.2 GB in a 7,690 swapouts a second minute at pressure 1.
 */
export function swapFellAt(lines: readonly WatchLine[]): (line: WatchLine, view: HostView) => boolean {
  return (line, view) => {
    const at = Date.parse(line.at);
    const before = lines.findLast(candidate => Date.parse(candidate.at) < at);
    if (view.swapGb === undefined || !before || at - Date.parse(before.at) > 2 * MINUTE) return false;
    const then = hostViews(before).find(candidate => candidate.name === view.name)?.swapGb;
    return then !== undefined && view.swapGb < then;
  };
}

/**
 * A relay read that failed on the network, with no answer from the box at all. A relay that answered, even with a 500, says the box was up.
 */
export const UNREACHED = /^(?:fetch failed|The operation was aborted due to timeout)/;

/**
 * Whether Tailscale read `box` offline within OFFLINE_LAG_READS watch lines before [from, to) or after it, each line within LINE_REACH_MS of
 * the one before, with every line between them unreached (UNREACHED) or unread at a stop. A box the relay could not reach next to such a minute was
 * falling asleep, waking or flapping, so that minute is offline too. On 10-23 Tailscale read the Mac offline 13:53Z to 13:55Z and 13:57Z to
 * 14:22Z, its relay read "fetch failed" at 13:56Z, and d7 counted the minute unknown; at 14:29Z, between offline stretches, the same read came
 * with 2 handshake timeouts to the Mac and d7 counted the minute dirty. Of the Mac's 233 unreached reads from 10-01 to 10-23, 8 sat next to an
 * offline read, 5 of them between two. A Mac that read a flat battery (`flatBattery`) just before counts the same, because it is shutting down:
 * on 11-08 it read 1% on battery from 16:32Z to 16:39Z, the relay timed out at 16:40:30Z, and d7's 16:41:19Z run came before Tailscale read it
 * offline at 16:42:30Z, so it counted 16:40Z unknown, 29 of 30 clean.
 */
export function offlineAround(watch: readonly WatchLine[], box: string, from: number, to: number): boolean {
  const view = (line: WatchLine) => hostViews(line).find(candidate => candidate.name === box);
  const unreached = (line: WatchLine): boolean => { const read = view(line); return !!read && !read.usable && (UNREACHED.test(read.error ?? "") || read.error === UNREAD_AT_STOP); };
  for (const back of [true, false]) {
    let edge = back ? from : to;
    for (let step = 0; step < OFFLINE_LAG_READS; step++) {
      const line = back ? watch.findLast(entry => { const at = Date.parse(entry.at); return at < edge && at >= edge - LINE_REACH_MS; })
        : watch.find(entry => { const at = Date.parse(entry.at); return at >= edge && at < edge + LINE_REACH_MS; });
      if (!line) break;
      if (view(line)?.offline || (back && flatBattery(view(line)?.usable ?? null))) return true;
      if (!unreached(line)) break;
      edge = back ? Date.parse(line.at) : Date.parse(line.at) + 1;
    }
  }
  return false;
}

/**
 * How many watch lines an unreached box may sit from Tailscale's offline read and still count offline (`offlineAround`). On 10-28 the relay
 * could not reach the Mac at 01:38:30Z (timeout), 01:39:27Z (unread at a chat stop) and 01:40:30Z (fetch failed), with 9 handshake timeouts
 * to its sessions, and Tailscale first read it offline at 01:41:30Z, last seen 1 min before; d7 counted 01:38Z and 01:39Z dirty.
 */
const OFFLINE_LAG_READS = 3;

/**
 * How far `offlineAround` looks for the next watch line. The watch writes a line every minute, a few ms late each time: from 11-10 to 11-18,
 * 5,530 of 12,566 gaps between lines ran 60.0 to 60.7 s, so a reach of exactly a minute broke the chain at nearly half the lines. On 11-18 the
 * relay timed out on the Mac at 02:56:30.014Z, read "fetch failed" at 02:57:30.016Z, and Tailscale read it offline at 02:58:30.020Z, 60.004 s
 * after the line before, so d7 counted 02:56Z unknown, 29 of 30 clean. Half a minute past the cadence reaches the next line and never two.
 */
const LINE_REACH_MS = 90_000;

/**
 * A Mac on battery at this charge or less is out of service that minute, like a box Tailscale reads offline, so its daemon calls are left
 * out. On 11-02 the MacBook Pro ran on battery from 10:54Z, read 7% at 13:58Z with its workers running smoothly and 4% at 14:01:13Z (its pmset
 * log), both its Prime workers' event loops stalled 5 to 38 s with no span from 14:01:51Z, opens to it took 50 to 57 s at 14:05Z and 14:06Z,
 * and the stalls ended when it took AC at 14:07:39Z, at 2%.
 */
export const FLAT_BATTERY_PCT = 4;
export const flatBattery = (usable: HostUsable | null): UsableReading["battery"] => {
  const battery = usable && !isLinuxReading(usable) ? usable.battery : undefined;
  return battery && !battery.ac && battery.pct <= FLAT_BATTERY_PCT ? battery : undefined;
};

/** The boxes of a watch line, the writer first. Since 04:20Z on 10-18 the chat runs on us-metal02 and reads the Mac through its relay. */
export function hostViews(line: WatchLine): HostView[] {
  const own = checked(line.usable);
  return [
    { name: lineHost(line), usable: own.usable, workers: line.workers, workerGb: line.workerGb, top: line.top,
      ...line.serviceGb === undefined ? {} : { serviceGb: line.serviceGb }, ...line.agents ? { agents: line.agents } : {}, ...own.error ? { error: own.error } : {},
      ...line.testBrowsers ? { testBrowsers: line.testBrowsers } : {}, ...line.strayServers ? { strayServers: line.strayServers } : {}, ...line.idlePm2 ? { idlePm2: line.idlePm2 } : {}, ...line.byWorker ? { byWorker: line.byWorker } : {},
      ...line.lingering ? { lingering: line.lingering } : {}, ...line.kernelRigs ? { kernelRigs: line.kernelRigs } : {} },
    ...(line.hosts ?? []).map(host => {
      const read = checked(host.usable);
      const error = host.error ?? read.error;
      return { name: host.name, usable: read.usable, workers: host.workers, workerGb: host.workerGb, top: host.top,
        ...host.agents ? { agents: host.agents } : {}, ...error ? { error } : {}, ...host.offline ? { offline: true as const } : {}, ...host.testBrowsers ? { testBrowsers: host.testBrowsers } : {},
        ...host.strayServers ? { strayServers: host.strayServers } : {}, ...host.idlePm2 ? { idlePm2: host.idlePm2 } : {},
        ...host.byWorker ? { byWorker: host.byWorker } : {}, ...host.lingering ? { lingering: host.lingering } : {}, ...host.asideTabs ? { asideTabs: host.asideTabs } : {},
        ...host.jobRigs ? { jobRigs: host.jobRigs } : {}, ...host.kernelRigs ? { kernelRigs: host.kernelRigs } : {}, ...typeof host.swapGb === "number" ? { swapGb: host.swapGb } : {} };
    }),
  ];
}

const feedGroups = (usable: HostUsable | null): Partial<Record<MemoryGroupId, number>> | undefined => usable && !isLinuxReading(usable) ? usable.groups : undefined;

/**
 * An unusable minute is the harness's when agent sessions hold the largest share of the box's memory that minute, or of its growth since the
 * line before, by the groups the Mac's pressure feed sums every owner into (`groups`); a reading with no groups (a Linux box, or a Mac line
 * written before 10-18 01:40Z) is never the harness's. Agent sessions take
 * at least the Prime workers' footprint the watch measures itself plus the chat service, since each chat tree is its own feed owner and most
 * fall below the 8 largest, and they take the agents' share of Aside from Browsers (`agentAsideGb`). Whether a minute is unusable at all comes only from the box's reading (`unusable`). A fixed 16 GB line, and before it a
 * 14-turn line, sent minutes with 22 to 26 job turns at work to the apps' side (01:10Z and 01:24Z on 10-18).
 */
export function memoryShares(view: HostView): Map<MemoryGroupId, number> {
  const shares = new Map<MemoryGroupId, number>();
  for (const [id, gb] of Object.entries(feedGroups(view.usable) ?? {})) shares.set(id as MemoryGroupId, gb);
  // The harness's share holds the agent services too, which the feed groups apart from Agent sessions since 10-21.
  shares.set("agents", Math.max((shares.get("agents") ?? 0) + (shares.get("services") ?? 0), view.workerGb + (view.serviceGb ?? 0)));
  shares.delete("services");
  const tabs = agentAsideGb(view);
  if (tabs > 0) {
    shares.set("agents", shares.get("agents")! + tabs);
    shares.set("browsers", Math.max(0, (shares.get("browsers") ?? 0) - tabs));
  }
  let rigs = jobRigGb(view);
  shares.set("agents", shares.get("agents")! + rigs);
  for (const id of RIG_GROUPS) {
    const taken = Math.min(rigs, shares.get(id) ?? 0);
    if (taken > 0) shares.set(id, (shares.get(id) ?? 0) - taken);
    rigs -= taken;
  }
  return shares;
}

/**
 * The feed groups a job rig's processes fall in: the feed names a process no chat, pm2, browser or Docker owner holds by its script or app
 * (`other:<name>`), and a dev server name such as vite or next-server reads Dev (host-stats.ts `groupOf`).
 */
export const RIG_GROUPS: readonly MemoryGroupId[] = ["other", "dev"];

/**
 * What the Mac's job rigs held that minute in GB (HostView.jobRigs, worker-footprint.py `job_rigs`): the processes jobs started under
 * ~/scratch/<session id>/ or ~/work/<job>/ outside every worker tree. They are the harness's, taken from the groups the feed put them in
 * (`RIG_GROUPS`). 0 on a Linux box, whose rigs read by cgroup (rig-cpu.ts). From 14:48Z to 14:57Z on 11-03 Crawler VP's small model classify
 * job ran MPS model runs it started over ssh, the feed named them other:run_mps_bench.sh at 30.81 GB, and d7 booked the minutes to the owner.
 */
export function jobRigGb(view: HostView): number {
  if (!view.usable || isLinuxReading(view.usable)) return 0;
  return Math.round(100 * (view.jobRigs ?? []).reduce((sum, rig) => sum + rig.gb, 0)) / 100;
}

/** Who a rig dir belongs to: the chat and job its session or job name reads as; undefined when nothing names it. */
export type RigOwner = (dir: string) => SessionOwner | undefined;

/** `RigOwner` from the chats, their jobs and the catalog copies' sessions: `scratch/<session id>` by its session, `work/<job>` by its job name. */
export function rigOwners(...known: Parameters<typeof sessionOwners>): RigOwner {
  const { bySession, byJob } = sessionOwners(...known);
  return dir => {
    const [kind, id = ""] = dir.split("/", 2);
    return kind === "scratch" ? bySession(id) : byJob(id);
  };
}

/** A rig's owner in the flag's words: `<chat>, job <job>`, else its short session id or job name. */
export const rigOwnerWords = (dir: string, owner: RigOwner): string => {
  const named = owner(dir);
  if (named) return named.job ? `${named.chat}, job ${named.job}` : named.chat;
  const [kind, id = ""] = dir.split("/", 2);
  return kind === "scratch" ? `session ${id.slice(0, 8)}` : `job ${id}`;
};

/** The Mac's job rigs in the flag's words, the 3 largest each by its chat and job, its dir and its largest command; empty when they hold none. */
export function jobRigWords(view: HostView, owner: RigOwner): string {
  const gb = jobRigGb(view);
  if (!(gb > 0)) return "";
  const rigs = view.jobRigs!.slice(0, 3).map(rig => `${rigOwnerWords(rig.dir, owner)} ${rig.gb} GB in ~/${rig.dir.slice(0, 50)}${rig.command ? ` (${rig.command.slice(0, 60)})` : ""}`);
  return `; job rigs ${gb} GB: ${rigs.join(", ")}`;
}

/**
 * What the Mac's sessions' commands held that minute in GB (HostView.kernelRigs): what jobs started under their kernels, in whatever dir. The
 * feed already counts them in their chat's owner, so they stay in the agents' share as they are. 0 on a Linux box, whose rigs read by cgroup.
 */
export function kernelRigGb(view: HostView): number {
  if (!view.usable || isLinuxReading(view.usable)) return 0;
  return Math.round(100 * (view.kernelRigs ?? []).reduce((sum, rig) => sum + rig.gb, 0)) / 100;
}

/** A session's commands' owner in the flag's words: `chat <tree>, job <job>`, or `chat <tree>` for a chat's own kernel. */
const kernelRigOwner = (rig: KernelRig): string => `chat ${rig.tree}${rig.job ? `, job ${rig.job}` : ""}`;

/** The Mac's sessions whose commands held the most in the flag's words, the 3 largest each with its largest command; empty when none held any. */
export function kernelRigWords(view: HostView): string {
  const gb = kernelRigGb(view);
  if (!(gb > 0)) return "";
  return `; job commands ${gb} GB: ${view.kernelRigs!.slice(0, 3).map(rig => `${kernelRigOwner(rig)} ${rig.gb} GB${rig.command ? ` (${rig.command.slice(0, 60)})` : ""}`).join(", ")}`;
}

/** A minute's largest rig to steer: a rig dir outside every worker tree or a session's commands, by what it held. */
interface HeldRig { key: string; owner: SessionOwner | undefined; who: string; where: string; gb: number; command: string }
export function heldRig(view: HostView, owner: RigOwner): HeldRig | undefined {
  const dir = view.jobRigs?.[0], session = view.kernelRigs?.[0];
  if (session && session.gb > (dir?.gb ?? 0)) {
    const named: SessionOwner = { chat: session.tree, ...session.job ? { job: session.job } : {} };
    return { key: `session:${session.session}`, owner: named, who: kernelRigOwner(session), where: "in its commands", gb: session.gb, command: session.command };
  }
  if (!dir) return undefined;
  return { key: rigOwnerWords(dir.dir, owner), owner: owner(dir.dir), who: `The ${rigOwnerWords(dir.dir, owner)} that owns ~/${dir.dir}`, where: `under ~/${dir.dir}`, gb: dir.gb, command: dir.command };
}

/**
 * The part of Aside's footprint the agents' tabs hold, by their share of its open tabs (HostView.asideTabs), in GB; 0 with no tab count or no
 * Aside owner among the feed's largest. The feed sums every Aside process into one browser:aside owner in Browsers, beside the owner's Chrome and
 * Helium, so from 19:05Z to 19:17Z on 10-29 Aside grew from 5.17 to 10.22 GB with 15 of its 17 tabs opened by live 5180 jobs, and d7 put 7 of
 * the 8 kernel_task minutes on the owner's side. A tab count is the split the Mac can read: Aside names no tab of a renderer process.
 */
export function agentAsideGb(view: HostView): number {
  const usable = view.usable, tabs = view.asideTabs;
  if (!usable || isLinuxReading(usable) || !tabs?.agent || !tabs.all) return 0;
  const aside = usable.owners?.find(owner => owner.owner === "browser:aside")?.gb ?? 0;
  return Math.round(100 * aside * tabs.agent / tabs.all) / 100;
}

/** The agents' Aside tabs of a Mac minute in the flag's words, empty when they hold none. */
export function asideWords(view: HostView): string {
  const gb = agentAsideGb(view);
  return gb > 0 ? `; agents' Aside tabs ${view.asideTabs!.agent} of ${view.asideTabs!.all}, about ${gb} GB` : "";
}

/** A holder of a Mac minute's memory in the flag's words and its GB. */
export interface MemoryHolder { words: string; gb: number }

/**
 * A Mac minute's memory holders by key: the feed's largest owners (`chat:<root>`, `browser:<name>` and so on), each chat tree the feed left out
 * of them by its workers' footprint (HostView.byWorker, which reads within 0.2 GB of the feed's chat owner), and each job rig by `rig:<dir>`.
 * Empty for a Linux reading or one with no feed owners.
 */
export function memoryHolders(view: HostView, owner: RigOwner): Map<string, MemoryHolder> {
  const out = new Map<string, MemoryHolder>();
  const usable = view.usable;
  if (!usable || isLinuxReading(usable) || !usable.owners?.length) return out;
  for (const feed of usable.owners) out.set(feed.owner, { words: feed.owner.startsWith("chat:") ? `chat ${feed.label}` : feed.label, gb: feed.gb });
  const trees = new Map<string, MemoryHolder>();
  for (const worker of view.byWorker ?? []) {
    const known = trees.get(`chat:${worker.root}`);
    trees.set(`chat:${worker.root}`, { words: `chat ${worker.tree}`, gb: (known?.gb ?? 0) + worker.gb });
  }
  for (const [key, tree] of trees) if (!out.has(key)) out.set(key, tree);
  for (const rig of view.jobRigs ?? []) out.set(`rig:${rig.dir}`, { words: `job rig ${rigOwnerWords(rig.dir, owner)} in ~/${rig.dir.slice(0, 50)}`, gb: rig.gb });
  return out;
}

const gbRound = (gb: number): number => Math.round(100 * gb) / 100;

/** The session of chat `root` whose commands grew the most from `then` to `now`, when any grew. */
function grownRig(root: string, now: readonly KernelRig[] = [], then: readonly KernelRig[] = []): KernelRig | undefined {
  let top: { rig: KernelRig; growth: number } | undefined;
  for (const rig of now) {
    const growth = rig.gb - (then.find(old => old.session === rig.session)?.gb ?? 0);
    if (rig.root === root && growth > (top?.growth ?? 0)) top = { rig, growth };
  }
  return top?.rig;
}

/** The smallest of a Mac reading's feed owners when the feed listed FEED_OWNERS of them, else 0: the most a feed owner left off its list held. */
const feedFloor = (view: HostView): number => {
  const listed = view.usable && !isLinuxReading(view.usable) ? view.usable.owners ?? [] : [];
  return listed.length >= FEED_OWNERS ? Math.min(...listed.map(feed => feed.gb)) : 0;
};

/**
 * A Mac minute's cause in the flag's words: the holder whose memory changed the most either way since the same box in the line before, with its
 * GB before and after and the swap's change; the agents' Aside tabs (`asideWords`) when that line is missing, over 2 minutes older or has no
 * feed owners, or when nothing changed. A feed owner missing from one of the two lines held at most that line's smallest owner, or nothing when
 * the feed listed fewer than FEED_OWNERS; a chat tree or job rig missing from one held nothing. At 07:21Z on 11-04 a `pnpm check` (tsgo with an
 * 8 GB heap) that a sep launch!! job started at 07:20:55Z took that chat from 0.55 to 7.52 GB and swap from 11.5 to 13.3 GB, while one agent tab
 * opened in Aside, and d7 named only "agents' Aside tabs 1 of 4, about 0.83 GB". A chat that jumped names the session in it whose commands grew
 * the most (`KernelRig`), with its largest command, so the run can steer that job. At 05:57Z on 11-20 the owner's Helium went from 13.04 to
 * 1.29 GB and swap from 15.5 to 10.5 GB in a 6,433 swapouts a second minute, and d7 named "Aside +0.25 GB", the largest rise.
 */
export function jumpWords(lines: readonly WatchLine[], owner: RigOwner): (line: WatchLine, view: HostView) => string {
  const previous = new Map(lines.map((line, at) => [line, lines[at - 1]] as const));
  return (line, view) => {
    const before = previous.get(line);
    const gap = before ? Date.parse(line.at) - Date.parse(before.at) : Infinity;
    const same = gap <= 2 * MINUTE ? hostViews(before!).find(candidate => candidate.name === view.name) : undefined;
    const then = same ? memoryHolders(same, owner) : new Map<string, MemoryHolder>();
    if (!then.size) return asideWords(view);
    const now = memoryHolders(view, owner);
    const missing = (key: string, floor: number): number => key.startsWith("chat:") || key.startsWith("rig:") ? 0 : floor;
    const [thenFloor, nowFloor] = [feedFloor(same!), feedFloor(view)];
    let top: { key: string; words: string; from: number; to: number } | undefined;
    for (const key of new Set([...now.keys(), ...then.keys()])) {
      const from = then.get(key)?.gb ?? missing(key, thenFloor);
      const to = now.get(key)?.gb ?? missing(key, nowFloor);
      if (Math.abs(to - from) > (top ? Math.abs(top.to - top.from) : 0)) top = { key, words: (now.get(key) ?? then.get(key))!.words, from, to };
    }
    if (!top) return asideWords(view);
    const swap = same!.swapGb !== undefined && view.swapGb !== undefined ? `, swap ${same!.swapGb} to ${view.swapGb} GB` : "";
    const since = clock(Date.parse(before!.at));
    if (top.to < top.from) {
      return `; the largest change since ${since} was ${top.words} -${gbRound(top.from - top.to)} GB (${gbRound(top.from)} to ${gbRound(top.to)} GB, ` +
        `it quit, restarted or released memory)${swap}`;
    }
    const grown = top.key.startsWith("chat:") ? grownRig(top.key.slice(5), view.kernelRigs, same!.kernelRigs) : undefined;
    const words = grown?.job ? `${top.words}, job ${grown.job}` : top.words;
    return `; the largest jump since ${since} was ${words} +${gbRound(top.to - top.from)} GB (${gbRound(top.from)} to ${gbRound(top.to)} GB` +
      `${grown?.command ? `, ${grown.command.slice(0, 60)}` : ""})${swap}` +
      (top.key === "browser:aside" ? asideWords(view) : "");
  };
}

/**
 * A Mac minute's largest memory holders in the flag's words: the HOLDERS largest by GB (`memoryHolders`), each with its growth since the
 * oldest reading of the same box in the hour before (`lines`, oldest first), so a slow climb that a one-minute jump misses names its owner. At
 * 00:43Z on 11-20 the Mac swapped out 8,020 pages a second while the largest jump since 00:42Z was Aside +0.09 GB; over the hour before,
 * Google Chrome went from 21.51 to 22.85 GB and Helium from 6.98 to 10.13 GB, and d7 named neither. Empty for a Linux reading or one with no holders.
 */
export function holderWords(lines: readonly WatchLine[], owner: RigOwner): (line: WatchLine, view: HostView) => string {
  return (line, view) => {
    const now = [...memoryHolders(view, owner)].sort(([, a], [, b]) => b.gb - a.gb).slice(0, HOLDERS);
    if (!now.length) return "";
    const at = Date.parse(line.at);
    const base = lines.find(entry => {
      const time = Date.parse(entry.at);
      return time >= at - HOUR - MINUTE && time < at - MINUTE && hostViews(entry).some(candidate => candidate.name === view.name && memoryHolders(candidate, owner).size);
    });
    const baseView = base && hostViews(base).find(candidate => candidate.name === view.name);
    const then = baseView ? memoryHolders(baseView, owner) : undefined;
    const listed = baseView?.usable && !isLinuxReading(baseView.usable) ? baseView.usable.owners ?? [] : [];
    const floor = listed.length >= FEED_OWNERS ? Math.min(...listed.map(feed => feed.gb)) : 0;
    const words = now.map(([key, holder], index) => {
      if (!then) return `${holder.words} ${gbRound(holder.gb)} GB`;
      const growth = gbRound(holder.gb - (then.get(key)?.gb ?? (key.startsWith("chat:") || key.startsWith("rig:") ? 0 : floor)));
      const since = index === 0 ? ` since ${clock(Date.parse(base!.at))}` : "";
      return `${holder.words} ${gbRound(holder.gb)} GB (${growth >= 0 ? "+" : ""}${growth} GB${since})`;
    });
    return `; the largest holders were ${words.join(", ")}`;
  };
}

const leads = (shares: ReadonlyMap<MemoryGroupId, number>): boolean => {
  const agents = shares.get("agents") ?? 0;
  return agents > 0 && [...shares].every(([id, gb]) => id === "agents" || gb < agents);
};

/**
 * Whose minute an unusable reading of `view` is. On the Mac it is the harness's when agent sessions hold the largest footprint of the box, or
 * the largest growth since `previous` (the same box in the line before) when that line is at most 2 minutes older. On a Linux box it is the
 * harness's when a CPU miss came with the harness's cgroups using the most cores (host-stats.ts `cpuSides`), and CI's when CI's guests used
 * the most (`ciWords` names their ramp; CI outranks the dev box by the owner's t68 answer, deploy/linux/README.md layer 1). A reading with nothing to
 * compare is unknown, never the apps': a Mac line with no groups, a Linux line from before cpuCores, or a Linux memory-only miss. d7 at 06:21Z
 * on 10-18 put all 11 CPU minutes on us-metal02 on the app and owner side, since Linux readings never carry the Mac's memory groups. A Linux
 * memory stall (`MEMORY_STALL_PCT`) goes to the group that held the most memory (AgentLine `largest`), whoever used the most cores, and Jobs'
 * servers, builds and tests count as the harness's there as their CPU does (host-stats.ts `cpuSides`).
 */
export function minuteSide(view: HostView, previous?: { view: HostView; gapMs: number }): MinuteSide {
  const usable = view.usable;
  if (usable && isLinuxReading(usable)) {
    const largest = view.agents?.largest;
    if (memoryStalled(usable) && largest) return largest === "agents" || largest === "services" || largest === "jobs" ? "harness" : largest === "ci" ? "ci" : "other";
    if (!usable.cpuCores || !unusable(usable).includes("cpu")) return "unknown";
    const { harness, ...rest } = usable.cpuCores;
    if (harness > 0 && Object.values(rest).every(cores => cores <= harness)) return "harness";
    const { ci } = usable.cpuCores;
    return ci > 0 && Object.values(usable.cpuCores).every(cores => cores <= ci) ? "ci" : "other";
  }
  if (!feedGroups(usable)) return "unknown";
  const now = memoryShares(view);
  if (leads(now)) return "harness";
  if (!previous || !feedGroups(previous.view.usable) || previous.gapMs > 2 * MINUTE) return "other";
  const before = memoryShares(previous.view);
  const growth = new Map([...now].map(([id, gb]) => [id, gb - (before.get(id) ?? 0)] as const));
  return (growth.get("agents") ?? 0) > 0 && leads(growth) ? "harness" : "other";
}
export type MinuteSide = "harness" | "ci" | "other" | "unknown";

/** How far back `ciWords` looks for the low CI's cores rose from. */
export const CI_RAMP_MS = 5 * 60_000;

/**
 * A minute CI's side led, in the flag's words: CI's cores and, when they at least doubled within CI_RAMP_MS on the same box, the low they rose
 * from. At 00:08Z on 11-01 the chat's event loop stalled 1.4 s on us-metal02 while CI rose from 2.48 cores at 00:05Z to 43.3 as guests cig-22,
 * cig-37 and cig-29 started, and d7 named only the harness's 23.32 cores and booked the minute on the app or owner side.
 */
export function ciWords(lines: readonly WatchLine[]): (line: WatchLine, view: HostView) => string {
  return (line, view) => {
    const usable = view.usable;
    if (!usable || !isLinuxReading(usable) || !usable.cpuCores) return "";
    const at = Date.parse(line.at);
    let low: { cores: number; at: number } | undefined;
    for (const before of lines) {
      const when = Date.parse(before.at);
      if (when >= at || when < at - CI_RAMP_MS) continue;
      const same = hostViews(before).find(candidate => candidate.name === view.name)?.usable;
      if (same && isLinuxReading(same) && same.cpuCores && (!low || same.cpuCores.ci < low.cores)) low = { cores: same.cpuCores.ci, at: when };
    }
    const ci = usable.cpuCores.ci;
    return `; CI ${ci} of ${usable.allowedCpus} cores${low && low.cores * 2 <= ci ? `, up from ${low.cores} at ${clock(low.at)}` : ""}`;
  };
}

/**
 * A Linux CPU miss's harness cores in the flag's words: its own work and the rigs jobs started (rig-cpu.ts), with the 3 owners whose rigs used
 * the most, each by its chat and job. Empty for any other miss or a reading without the split. Asked on 10-18 after us-metal02's 10 unusable
 * minutes from 11:23Z to 11:32Z, when scratch chat services, test rigs and iso builds of jobs held most of the harness's cores.
 */
export function rigWords(view: HostView, name: (fault: DaemonFault) => string | undefined): string {
  const usable = view.usable;
  if (!usable || !isLinuxReading(usable) || !usable.harnessSplit || !unusable(usable).includes("cpu")) return "";
  const { own, rigs, top } = usable.harnessSplit;
  const owners = top.slice(0, 3).map(line => {
    const [root = "", job] = line.owner.split("/", 2);
    const chat = /^[0-9a-f]{8}$/.test(root) ? name({ at: 0, host: view.name, session: root, what: "rig" }) ?? `chat ${root}` : root;
    return `${job ? `${chat}, job ${job}` : chat} ${line.cores} (${line.command})`;
  });
  return `; harness ${Math.round(100 * (own + rigs)) / 100} cores, ${own} its own and ${rigs} in job rigs${owners.length ? `: ${owners.join(", ")}` : ""}`;
}

/**
 * Memory full stall (avg10) from which a Linux minute reads as a memory stall. On 10-26 us-metal02 read 0.5 to 3.7% in every minute from 02:14Z
 * to 02:40Z but five, and 13.5 to 41.4% in those five, 02:22Z to 02:26Z, when CI and RepoOps' job processes grew to 231 GB, swap read 80 of
 * 80 GB, swap-outs ran 20,208 to 60,614 a second and the chat's event loop stalled 1.6 to 6.4 s. d7 read them as CPU minutes, since the
 * box's CPU miss is all a Linux reading names under LINUX_USABLE's 70%, and booked two of them to the apps by cores.
 */
export const MEMORY_STALL_PCT = 10;
const memoryStalled = (usable: HostUsable): boolean => isLinuxReading(usable) && usable.memFullAvg10 >= MEMORY_STALL_PCT;

/** A Linux memory stall in the flag's words: the stall, the swap-outs, the group that held the most, the worker tree whose work held the most and the session whose commands held the most. */
export function memoryWords(view: HostView): string {
  const usable = view.usable;
  if (!usable || !isLinuxReading(usable) || !memoryStalled(usable)) return "";
  const most = view.top.reduce<WorkerLine | null>((top, worker) => (worker.workGb ?? 0) > (top?.workGb ?? 0) ? worker : top, null);
  const session = view.kernelRigs?.[0];
  return `; memory full ${usable.memFullAvg10}% of the last 10 s with ${usable.swapoutsPerS} swap-outs a second` +
    (view.agents?.largest ? `, the ${view.agents.largest} group held the most memory` : "") + (most?.workGb ? `, the job processes of ${most.tree} ${most.workGb} GB` : "") +
    (session ? `, the most of them ${kernelRigOwner(session)} ${session.gb} GB${session.command ? ` (${session.command.slice(0, 60)})` : ""}` : "");
}

/**
 * Swap-outs a second from which a Linux minute reads as a swap storm. Over us-metal02's 40,417 watch minutes from 10-31 to 11-28, a Prime stall
 * of 5 s or more or a chat loop stall of 1 s or more came in 1.6% of the minutes at 1,000 to 2,000 swap-outs a second, 5.7% at 2,000 to 4,000,
 * and 22 to 31% from 4,000 up (84 minutes). Three of those stalls came at a memory full stall under MEMORY_STALL_PCT, so d7 named no memory
 * cause: a worker 5.4 s at 15,958 a second and 9.1% on 11-26 at 03:06Z, the supervisor 8.0 s at 9,770 and 2.77% that day at 07:17Z, and a
 * worker 17.2 s at 16,412 and 6.98% on 11-28 at 18:12Z, while the chat's loop stalled 24.3 s in the minute after.
 */
export const SWAP_STORM_PER_S = 4000;

/**
 * A Linux swap storm under the memory stall line in the flag's words: the swap-outs, and the groups that grew since the same box in the line
 * before, within 2 minutes, with the holder in each that grew the most, since the group that grew pushed the others' pages out. A line with
 * no groups (AgentLine.groups, from 11-29) names the agents' swap and the file cache instead. Empty for any other reading and for a memory stall,
 * which `memoryWords` names. At 18:12Z on 11-28 d7 named only the Prime stall.
 */
export function stormWords(lines: readonly WatchLine[], name: (fault: DaemonFault) => string | undefined): (line: WatchLine, view: HostView) => string {
  const previous = new Map(lines.map((line, at) => [line, lines[at - 1]] as const));
  return (line, view) => {
    const usable = view.usable;
    if (!usable || !isLinuxReading(usable) || (usable.swapoutsPerS ?? 0) < SWAP_STORM_PER_S || memoryStalled(usable)) return "";
    const before = previous.get(line);
    const same = before && Date.parse(line.at) - Date.parse(before.at) <= 2 * MINUTE ? hostViews(before).find(candidate => candidate.name === view.name) : undefined;
    const storm = `; a swap storm of ${usable.swapoutsPerS} swap-outs a second`;
    if (!same) return storm;
    const since = clock(Date.parse(before!.at));
    const now = view.agents?.groups, then = same.agents?.groups;
    if (!now?.length || !then?.length) {
      const change = (label: string, from?: number, to?: number) => from !== undefined && to !== undefined ? [`${label} ${from} to ${to} GB`] : [];
      const words = [...change("the agents' swap", same.agents?.swapGb, view.agents?.swapGb), ...change("the file cache", same.agents?.cacheGb, view.agents?.cacheGb)];
      return `${storm}${words.length ? ` since ${since}, ${words.join(" and ")}` : ""}, with no memory groups in the line to name what grew`;
    }
    const holder = (label: string) => /^[0-9a-f]{8}$/.test(label) ? name({ at: 0, host: view.name, session: label, what: "rig" }) ?? `chat ${label}` : label;
    const grown = now.map(group => {
      const old = then.find(entry => entry.id === group.id);
      const top = group.top.map(entry => ({ ...entry, growth: entry.gb - (old?.top.find(prior => prior.label === entry.label)?.gb ?? 0) }))
        .reduce<{ label: string; gb: number; growth: number } | undefined>((most, entry) => entry.growth > (most?.growth ?? 0) ? entry : most, undefined);
      return { id: group.id, growth: gbRound(group.gb - (old?.gb ?? 0)), gb: group.gb, top };
    }).filter(group => group.growth >= 1).sort((a, b) => b.growth - a.growth).slice(0, 2);
    if (!grown.length) return `${storm}, and no memory group grew 1 GB or more since ${since}`;
    return `${storm}, the groups that grew since ${since} ` + grown.map(group => `${group.id} +${group.growth} GB to ${group.gb} GB` +
      (group.top ? ` (${holder(group.top.label)} +${gbRound(group.top.growth)} GB to ${group.top.gb} GB)` : "")).join(" and ");
  };
}

/**
 * Whether a reading's harness cores went mostly to job rigs (rig-cpu.ts), or on the Mac whether job rigs held most of the harness's memory: the
 * rig dirs outside every worker tree (`jobRigGb`) and the commands sessions run under their kernels (`kernelRigGb`), as a Linux box counts the
 * commands kernels run as rigs.
 */
export const rigsLead = (view: HostView): boolean => {
  const usable = view.usable;
  if (usable && !isLinuxReading(usable)) { const rigs = jobRigGb(view) + kernelRigGb(view); return rigs > 0 && 2 * rigs > (memoryShares(view).get("agents") ?? 0); }
  return !!usable && isLinuxReading(usable) && !!usable.harnessSplit && usable.harnessSplit.rigs > usable.harnessSplit.own;
};

/** `minuteSide` for each box of a line of `lines`, judged against the same box in the line before it there. */
export function sideOf(lines: readonly WatchLine[]): (line: WatchLine, view: HostView) => MinuteSide {
  const previous = new Map(lines.map((line, at) => [line, lines[at - 1]] as const));
  return (line, view) => {
    const before = previous.get(line);
    const same = before && hostViews(before).find(candidate => candidate.name === view.name);
    return minuteSide(view, same ? { view: same, gapMs: Date.parse(line.at) - Date.parse(before.at) } : undefined);
  };
}

/**
 * The Whole system duty's precheck (`node --import tsx scripts/duties/whole-system.ts`), run every 30 minutes on the owner's 10-15 ask
 * ("reorganize duties have a 30 minute trigger that checks all this", mva1wt2h). It reads files the chat service and pi-pool already write and
 * makes no daemon call: the usable watch, whose lines carry each box's pi-pool limits and queue, service.log, and every chat's duty
 * runs. The headline is how many of the last 30 minutes ran clean (clean_min_30): a minute is clean when the watch read every box that Tailscale read online usable (a CPU miss counts
 * only when the harness itself was slow in it, src/harness-slow.ts, and is a busy_minutes detail line otherwise), no start, wake or parked
 * job had waited over HOLD_MS, and no turn sat queued while pi-pool had a slot it was allowed to give it (`freeSlotWait`), and no open, status read, send or worker start
 * failed or ran over 30 s on any box (src/daemon-faults.ts), leaving out a timed-out send or status read whose session waited for a pi-pool
 * slot and went through, which is a slot_wait_timeout detail line (src/slot-wait-timeouts.ts), and a call inside a Prime update restart its
 * box's coordinator recorded, which is a prime_update detail line (src/prime-update.ts `updateSpan`), no Prime worker or supervisor event loop
 * stalled 5 s or more and no session rename took over 1 s (prime-call-logs.ts), and the watch line named no hung tool call (src/hung-calls.ts).
 * One supporting metric is queue holds. The other is what Settings > Hosts reads for Agent sessions once no session has worked for the quiet window
 * (`quietAgents`, owner c92 and his words of 10-19: "when everybody's asleep it should drop ram"). The rest is detail, with each
 * harness process far above its normal size (`oversized`).
 * A job whose last turn was cut (`cutEnd`) and that got no new input since is a start that waits too: after the restart at 00:19:57Z on 10-16 the
 * fleet budget logged a continue for local agents checks, local agents recovery and daily code health report at 00:21:17Z, none reached its
 * session, and the check-in read them as moving or gone while the agents panel showed done. A cut job with a later input, such as a continue
 * that waits in pi-pool's queue, is not cut, so ordinary queueing never counts here.
 */

export const WINDOW_MS = 30 * 60_000;
const MINUTE = 60_000;

/**
 * cpu-protect.py's status file (sieun-pi deploy/linux/cpu): each 2 s pass writes how many scope starts and moves systemd or the kernel refused.
 * From 04:01Z on 11-26 to 12-03 systemd --user held prime-agent-tools.scope as failed and refused every start, and the Prime kernels ran in
 * agents.slice at weight 10000 for 7 days with no line anywhere. A detail line, not a metric: this duty keeps one headline and 3 more (c75).
 */
export const CPU_PROTECT_STATUS = "/run/cpu-protect/status.json";
/** cpu-protect writes the file every 2 s, so one older than this names a stopped service. */
const CPU_PROTECT_STALE_MS = 5 * 60_000;

interface CpuProtectStatus { at: number; since: number; refused_10min: number; start_refused: number; move_refused: number;
  last_refusal: { at: number; kind: string; what: string; error: string } | null }

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : undefined;

/** The status file's fields, or none when the file is no JSON object with each count a number. */
function parseCpuProtect(text: string): CpuProtectStatus | undefined {
  let fields: Record<string, unknown> | undefined;
  try {
    fields = record(JSON.parse(text));
  } catch {
    return undefined;
  }
  const { at, since, refused_10min, start_refused, move_refused } = fields ?? {};
  if (typeof at !== "number" || typeof since !== "number" || typeof refused_10min !== "number" || typeof start_refused !== "number" ||
    typeof move_refused !== "number") return undefined;
  const last = record(fields?.last_refusal);
  return { at, since, refused_10min, start_refused, move_refused, last_refusal: last && typeof last.at === "number"
    ? { at: last.at, kind: String(last.kind), what: String(last.what), error: String(last.error) } : null };
}

/** The cpu_protect detail line, or none when the status file is fresh and names no refusal in its last 10 minutes. */
export function cpuProtectSlice(text: string | null, now: number): FlaggedSlice | undefined {
  const fix = "journalctl -u cpu-protect, sieun-pi deploy/linux/cpu/README";
  if (text === null) return { kind: "cpu_protect", excerpt: `${CPU_PROTECT_STATUS} is missing, so cpu-protect.service is stopped or runs code from before 12-03, ` +
    `and nothing shows whether the Prime kernels reach prime-agent-tools.scope (${fix})` };
  const status = parseCpuProtect(text);
  if (!status) return { kind: "cpu_protect", excerpt: `${CPU_PROTECT_STATUS} does not hold cpu-protect's status fields (${fix})` };
  const age = now - status.at * 1000;
  if (age > CPU_PROTECT_STALE_MS) return { kind: "cpu_protect", excerpt: `cpu-protect last wrote ${CPU_PROTECT_STATUS} ${Math.round(age / 60_000)} min ago, ` +
    `so the service is stopped or stuck (${fix})` };
  if (!status.refused_10min) return undefined;
  const last = status.last_refusal;
  return { kind: "cpu_protect", excerpt: `cpu-protect had ${status.refused_10min} scope starts or moves refused in the last 10 min ` +
    `(${status.start_refused} starts and ${status.move_refused} moves since ${clock(status.since * 1000)})` +
    (last ? `; the last, at ${clock(last.at * 1000)}: ${last.kind} ${last.what}: ${last.error}` : "") + ` (${fix})` };
}
const HOUR = 60 * MINUTE;
/** How many of a Mac minute's largest memory holders its dirty line names (`holderWords`). */
const HOLDERS = 3;
/** A start, wake or parked job waiting longer than this is a hold: the owner's line on 10-15, when 38 jobs' wakes sat held 3,374 times. */
export const HOLD_MS = 10 * MINUTE;
/** Free slots that make a queued turn a queue fault: two, so one slot a release just freed is not counted. */
export const FREE_SLOTS = 2;
/** A queued turn counts against free slots only once the oldest one waited this long, past pi-pool's admit poll. */
export const QUEUED_WAIT_S = 120;
/** The resume rule's look-back (resume_paused.py --since-minutes defaults to 1440): a job cut longer ago than this is left to its chat. */
export const CUT_LOOKBACK_MS = 24 * 60 * MINUTE;
/**
 * Job folders read at once by `findCutJobs`. At 06:48Z on 10-16 a one-at-a-time walk of 3,458 job folders, with each folder's rlm-subagent.json
 * read before its age check, took 106 s under load and the precheck hit its 60 s limit.
 */
const WALK_AT_ONCE = 16;
/**
 * When a cut job starts to wait on nobody: at its cut, or at the slot pi-pool gave its provider error, since until then it waits in pi-pool's
 * queue, the ordinary queueing this duty leaves out, and a continue meets the same refusal (`Cut.slotAt`).
 */
export const heldFrom = (job: Pick<CutJob, "at" | "slotAt">): number => Math.max(job.at, job.slotAt ?? job.at);
/** The sessions of the cut jobs the chat's interrupted pass left because pi-pool held their tree (src/chat-resume.ts), from service.log's lines. */
export function poolHeldCuts(lines: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const line of lines) {
    const found = /^job .+: held by pi-pool until .*, ([0-9a-f]{8}-[0-9a-f-]{27})(?: on \S+)?\)$/.exec(line);
    if (found) out.add(found[1]!);
  }
  return out;
}
/** About 3 h of service.log at 10-16's rate (1.7 MB an hour, most of it held wakes), so a hold that began before the window is seen whole. */
const LOG_TAIL_BYTES = 6_000_000;

export interface Hold { what: string; from: number; to: number }
/** A continue or wake the fleet budget let through for a session (`starts after N s`): proof the start was admitted. */
export interface Grant { kind: string; session: string; at: number; waitS: number }
export interface LogFacts { holds: Hold[]; grants?: Grant[]; firstAt?: number }
/**
 * A job session whose turn was cut (`cutEnd`), found in a live chat's tree: either it got no input since, or `resumedAt` is when its next input
 * came. A resumed cut still held its minutes up to that input.
 */
export interface CutJob { session: string; name: string; chat: string; at: number; cause: CutCause; resumedAt?: number; root?: { session: string; name: string }; proof?: string;
  /** The slot pi-pool gave its provider error (`Cut.slotAt`): until then it waits in pi-pool's queue, which is not a hold (`heldFrom`). */
  slotAt?: number;
  /** A later session in the same chat that carries the job's name: the work went to that replacement. */
  replacedBy?: string }

/**
 * When the Prime daemon stopped work nobody asked to stop, from its logs: each supervisor restart window (from DAEMON_RESTART_LEAD_MS before the
 * old supervisor's last line to the new one's "listening" line) and each worker SIGTERM. The same rules as resume_paused.py's daemon_restarts
 * and worker_shutdowns, which lost agent resumes owns.
 */
export interface DaemonStops { restarts: readonly (readonly [number, number])[]; sigterms: readonly number[] }
const DAEMON_LINE = /^\[(\S+Z)\] /;
const SUPERVISOR_LISTENING = /^\[\S+Z\] supervisor: Prime Agent daemon supervisor \S+ listening/;
const WORKER_SIGTERM = /^\[\S+Z\] supervisor: Session worker \w+ stderr: received SIGTERM/;
export const DAEMON_RESTART_LEAD_MS = 5_000;
/** An abort this close to its worker's SIGTERM line is the shutdown's: they came 0.002 s before to 0.049 s after it (resume_paused.py). */
export const SIGTERM_MATCH_MS = 1_000;

/** The restart windows and worker SIGTERMs in one daemon log's lines. */
export function readDaemonStops(lines: readonly string[]): DaemonStops {
  const restarts: [number, number][] = [];
  const sigterms: number[] = [];
  let previous: number | undefined;
  for (const line of lines) {
    const stamp = DAEMON_LINE.exec(line);
    if (!stamp) continue;
    const at = Date.parse(stamp[1]!);
    if (!Number.isFinite(at)) continue;
    if (SUPERVISOR_LISTENING.test(line) && previous !== undefined && previous <= at) restarts.push([previous - DAEMON_RESTART_LEAD_MS, at]);
    if (WORKER_SIGTERM.test(line)) sigterms.push(at);
    previous = at;
  }
  return { restarts, sigterms };
}

/** A supervisor start on the box's own socket, /tmp/prime-agent-<uid>/daemon.sock; a rig's daemon logs to the same folder on its own socket. */
const LIVE_SUPERVISOR_LISTENING = /^\[(\S+Z)\] supervisor: Prime Agent daemon supervisor \S+ listening on \/tmp\/prime-agent-\d+\/daemon\.sock$/;

/** When the box's own daemon supervisor started listening, from its log lines: a restart, an update's handoff or the first start after a boot. */
export function readDaemonStarts(lines: readonly string[]): number[] {
  return lines.flatMap(line => {
    const at = Date.parse(LIVE_SUPERVISOR_LISTENING.exec(line)?.[1] ?? "");
    return Number.isFinite(at) ? [at] : [];
  });
}

/**
 * How long after its daemon starts a box's quiet_agent_gb gives no reading. No worker can read quiet until the quiet window after it loads, so
 * the box reads near 0 while the restore and the resumes fill pi-pool's queue: after the 12:56:40Z start on 10-27 the queue grew from 39 runs
 * at 12:57Z to 166 at 13:19Z, and after the 16:48:55Z start that day d7 read 0 GB at 16:49Z while 124 runs queued by 16:54Z.
 */
export const RESTART_SETTLE_MS = 30 * MINUTE;

/** Whether a box minute falls within RESTART_SETTLE_MS after one of that box's daemon starts. */
export const settling = (starts: readonly { host: string; at: number }[], host: string, at: number): boolean =>
  starts.some(start => start.host === host && start.at <= at && at < start.at + RESTART_SETTLE_MS);

/**
 * The proof that an archived cut was an interruption: its archive or abort fell inside a supervisor restart window or at a worker SIGTERM.
 * Undefined when there is none, which is a deliberate stop (a parent's rlm.delete_subagent, the parker, a person) or work replaced since.
 */
export function interruptionProof(cut: { at: number; archivedAt?: number }, stops: DaemonStops): string | undefined {
  const moments = [cut.archivedAt, cut.at].filter((at): at is number => at !== undefined && Number.isFinite(at));
  const window = stops.restarts.find(([from, to]) => moments.some(at => from <= at && at <= to));
  if (window) return `archived inside the supervisor restart from ${clock(window[0])} to ${clock(window[1])}`;
  const sigterm = stops.sigterms.find(stamp => moments.some(at => Math.abs(at - stamp) <= SIGTERM_MATCH_MS));
  return sigterm === undefined ? undefined : `aborted at its worker's SIGTERM at ${new Date(sigterm).toISOString().slice(11, 19)}Z`;
}
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const TIME = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;
/** A due wake the service could not send this tick: held by the old fleet budget, or a send the daemon failed. */
const WAKE_HELD = /^wakes: wake ([\w-]+) for .*; tried again next tick$/;
/**
 * A run wake whose run read failed this tick. On 10-18 the CI cache answered "not in the cache" for three slack-green runs every 2 min for 60
 * to 71 h, and the jobs that set those wakes were never woken, while queue_holds_30 read 0.
 */
const RUN_UNREADABLE = /^wakes: run (\d+): /;
const STARTED_AFTER = /^fleet budget: (\S+) (.+) starts after (\d+) s$/;
/** Lines of one wake held this far apart are one hold; the wake loop tries each held wake every tick. */
const HOLD_GAP_MS = 5 * MINUTE;

/** The holds in service.log lines from `since` on; a hold may start before `since`, so the caller reads back far enough. */
export function readServiceLog(lines: readonly string[]): LogFacts {
  const wakes = new Map<string, Hold>();
  const runs = new Map<string, Hold>();
  const holds: Hold[] = [];
  const extend = (open: Map<string, Hold>, key: string, what: string, at: number) => {
    const hold = open.get(key);
    if (hold && at - hold.to <= HOLD_GAP_MS) hold.to = at;
    else { const fresh = { what, from: at, to: at }; open.set(key, fresh); holds.push(fresh); }
  };
  const grants: Grant[] = [];
  let at = NaN;
  for (const raw of lines) {
    const match = TIME.exec(raw);
    if (match) at = Date.parse(match[1]!);
    if (!Number.isFinite(at)) continue;
    const text = match ? match[2]! : raw;
    let found: RegExpExecArray | null;
    if ((found = WAKE_HELD.exec(text))) extend(wakes, found[1]!, `wake of ${found[1]}`, at);
    else if ((found = RUN_UNREADABLE.exec(text))) extend(runs, found[1]!, `wake on unreadable run ${found[1]}`, at);
    else if ((found = STARTED_AFTER.exec(text))) {
      holds.push({ what: `${found[1]} ${found[2]}`, from: at - Number(found[3]) * 1000, to: at });
      if ((found[1] === "continue" || found[1] === "wake") && SESSION_ID.test(found[2]!)) grants.push({ kind: found[1], session: found[2]!, at, waitS: Number(found[3]) });
    }
  }
  const first = lines.find(line => TIME.test(line));
  return { holds, grants, ...(first ? { firstAt: Date.parse(TIME.exec(first)![1]!) } : {}) };
}

/**
 * A tree pi-pool refused while `room` named accounts that took its class, from the first such refusal to its next account or `now`. `cell` is
 * true when every such refusal waited for a cell (R5 wait, `backoff: false`): since pi-pool 42884712 `room` names only accounts the rules let
 * the tree enter but for a cell, so the tree waited its turn at R4's pace behind trees of its priority or higher, and no slot was free.
 */
export interface PoolHold { session: string; from: number; to: number; room: readonly string[]; cell: boolean }
/**
 * pi-pool.log on us-metal02 grew 24.2 MB from 00:00Z to 19:20Z on 10-21, about 1.25 MB an hour, so this tail holds about 6.4 h, past the window
 * and a wait for a 5h window's reset.
 */
const POOL_LOG_TAIL_BYTES = 8_000_000;
const POOL_LOG = join(process.env.PI_POOL_DIR || join(homedir(), ".config", "pi-pool"), "pi-pool.log");

/**
 * The pool's refusals that held a tree while the pool had accounts for it, from pi-pool.log's `parked` lines (one per refused request, with
 * `room`, the accounts that take the tree's class on their last read) and `unparked` lines (its first account after a wait). A hold opens at the
 * first refusal with room and ends at the tree's next account, at a refusal with no room, or at `now`. On 10-18 01a14eaf was refused at
 * 15:55Z on a backoff draw for 16:45Z and got no account until 16:38Z, while claude12, krenerd77 and claude3 took its class, and queue_holds_30 and
 * queued_free_slot_min_30 both read 0.
 */
export function readPoolLog(lines: readonly string[], now: number): PoolHold[] {
  const open = new Map<string, PoolHold>();
  const holds: PoolHold[] = [];
  for (const line of lines) {
    if (!line.includes('"parked"') && !line.includes('"unparked"')) continue;
    let entry: { event?: unknown; session?: unknown; at?: unknown; slot_at?: unknown; room?: unknown; backoff?: unknown };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (typeof entry.session !== "string" || typeof entry.at !== "number") continue;
    const at = entry.at * 1000;
    const hold = open.get(entry.session);
    const room = entry.event === "parked" && Array.isArray(entry.room) ? entry.room.filter((name): name is string => typeof name === "string") : [];
    // A refusal holds the tree until the slot it names; a tree that asks no more after its slot passed is no longer held by the pool. At 17:24Z
    // on 10-18 four trees given a cell under 2 min ahead asked no more, and the first reader held them open up to the run.
    const until = typeof entry.slot_at === "number" ? Math.max(at, entry.slot_at * 1000) : at;
    // pi-pool dropped the random backoff draw on 10-21 and writes no backoff field since; a line without one waited for a cell.
    const cell = entry.backoff !== true;
    if (room.length) {
      if (hold) { hold.to = Math.max(hold.to, until); hold.cell &&= cell; continue; }
      const fresh = { session: entry.session, from: at, to: until, room, cell };
      open.set(entry.session, fresh);
      holds.push(fresh);
    } else if (hold) {
      hold.to = Math.min(hold.to, at);
      open.delete(entry.session);
    }
  }
  for (const hold of holds) hold.to = Math.min(hold.to, now);
  return holds;
}

/** The owner's t86 answer on 10-21: "just make it work smooth". Chat head runs and parked trees, from pi-pool.log, for d7's two smoothness numbers. */
export interface Smoothness {
  /**
   * Each chat head run pi-pool admitted in the window, with its queue wait, and whether a job run started from the queue while it waited: the
   * queue's order at fault, since chat heads go first (pi-pool lead). A head that waited with no such start waited for the box's slot count.
   */
  headWaits: { session: string; waitedS: number; passed: boolean; at: number }[];
  /**
   * Per park that ended in the window: minutes it stayed parked after a tree of its priority or lower that parked later got an account, less the
   * minutes its tree's box read offline (`offline`, set when there were any) and the minutes its tree asked pi-pool nothing after the cell it
   * was given came due (`asleep`, set when there were any).
   */
  overtaken: { session: string; minutes: number; offline?: number; asleep?: number; end: number }[];
}

/** How long a tree's box read offline in [from, to) (`treeOffline`); absent: every tree's box read online throughout. */
export type TreeOffline = (session: string, from: number, to: number) => number;

/**
 * How long Tailscale read `box` offline within [from, to) by the watch lines: a line that reads it offline covers the time to the next line,
 * at most OFFLINE_SPAN_MS. A watch line is written each minute.
 */
export function offlineMs(watch: readonly WatchLine[], box: string, from: number, to: number): number {
  let total = 0;
  for (const [i, line] of watch.entries()) {
    const at = Date.parse(line.at);
    const next = i + 1 < watch.length ? Date.parse(watch[i + 1]!.at) : at + MINUTE;
    const end = Math.min(next, at + OFFLINE_SPAN_MS, to);
    if (end <= from || at >= to || !hostViews(line).some(view => view.name === box && view.offline)) continue;
    total += end - Math.max(at, from);
  }
  return total;
}
const OFFLINE_SPAN_MS = 2 * MINUTE;

/**
 * The offline time of each tree's box (`offlineMs`), by the box its catalog copy lists (`copyHosts`). A tree on a sleeping box asks pi-pool
 * nothing, so pi-pool cannot unpark it: sep launch!! (01a15427), on the owner's Mac, parked at 00:43:56Z on 10-30 in a dark wake, the Mac slept
 * until 01:13:42Z, and d7 read it as passed for 27.9 min.
 */
export function treeOffline(watch: readonly WatchLine[], hosts: ReadonlyMap<string, string>): TreeOffline {
  return (session, from, to) => {
    const box = hosts.get(session);
    return box ? offlineMs(watch, box, from, to) : 0;
  };
}

/**
 * The box of each pi-pool tree that asks from another box, by the address pi-pool's state.json keeps for it (`host`) and the hosts.json box with
 * that address. No catalog copy lists a pi-durable tree, so before 11-28 its box never read offline: pi-durable:4f9dad47, on the owner's Mac, read
 * as passed for 55.5 min at 18:12Z on 11-28 while the watch read the Mac offline from 16:37:30Z to 18:11:30Z but for one line at 17:15:30Z.
 */
export function poolHosts(state: unknown, boxes: readonly { name: string; address: string }[]): Map<string, string> {
  const sessions = typeof state === "object" && state !== null ? (state as { sessions?: unknown }).sessions : undefined;
  const out = new Map<string, string>();
  if (typeof sessions !== "object" || sessions === null) return out;
  for (const [session, record] of Object.entries(sessions)) {
    const address = typeof record === "object" && record !== null ? (record as { host?: unknown }).host : undefined;
    const box = boxes.find(candidate => candidate.address === address);
    if (box) out.set(session, box.name);
  }
  return out;
}
const POOL_STATE = join(process.env.PI_POOL_DIR || join(homedir(), ".config", "pi-pool"), "state.json");
const POOL_CONFIG = join(process.env.PI_POOL_DIR || join(homedir(), ".config", "pi-pool"), "config.json");
/** pi-pool's tree_working_max from its config.json (`limits` in packages/pi-pool/pool/turns.py); absent when the file holds no number. */
export function poolTreeMax(config: unknown): number | undefined {
  const value = typeof config === "object" && config !== null ? (config as { tree_working_max?: unknown }).tree_working_max : undefined;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
const RANK: Readonly<Record<string, number>> = { high: 0, normal: 1, low: 2 };
/** pi-pool's WAIT_STALE_SEC (packages/pi-pool/pool/sched.py): a wait whose cell passed this long ago with no ask gives up its cell. */
const CELL_STALE_MS = 15 * MINUTE;
/** How old a park's latest refusal may be for its room to say which accounts it could enter (`readSmoothness`); 72ba1ed2 asked every 1.7 s on 11-29. */
const ROOM_FRESH_MS = MINUTE;
const KST_MS = 9 * 60 * MINUTE;

/**
 * pi-pool stamps `ts` in its writer's local time, and on 10-21 about 45,000 of the lines since 10-19 were KST. `at` on parked and unparked lines is
 * epoch seconds, so each other line takes whichever of its `ts` read as UTC or as KST lies nearer the last `at` before it.
 */
export function readSmoothness(lines: readonly string[], heads: ReadonlySet<string>, from: number, to: number, offline?: TreeOffline, treeMax?: number): Smoothness {
  const headWaits: Smoothness["headWaits"] = [];
  // Each working run's tree, from its turn_admitted line to its turn_released, turn_swept or failed turn_wake line, and each tree's count of
  // them. pi-pool's admit pass skips a queued run whose tree holds tree_working_max (`treeMax`, the owner's number in pi-pool's config.json)
  // working runs, so a job run of another tree that starts meanwhile does not pass a head of that tree. The chat head 01a19f38 queued at
  // 19:01:50Z on 11-29 and started after 102.8 s, while its tree 72ba1ed2 held 30 of 30, and d7 read it as passed by a job run.
  const working = new Map<string, string>();
  const treeRuns = new Map<string, number>();
  const treeOf = new Map<string, string>();
  const stop = (session: string): void => {
    const tree = working.get(session);
    if (tree === undefined) return;
    working.delete(session);
    treeRuns.set(tree, (treeRuns.get(tree) ?? 1) - 1);
  };
  const capped = (session: string): boolean => {
    const tree = treeOf.get(session);
    return treeMax !== undefined && tree !== undefined && (treeRuns.get(tree) ?? 0) >= treeMax;
  };
  // Each head run in line, from its turn_queued line on, and whether a job run started from the queue since. pi-pool logs each turn.lock
  // holder's lines right after it lets go, so the log's order is the queue's: on 10-22 at 15:16:00Z a job run took the slot 01a11a24's ending
  // run let go, and the head's next run queued the same second after it, which the old second-stamped reading counted as a pass.
  const inLine = new Map<string, boolean>();
  // A park's rank is its tree's priority at each refusal, since a chat moves its jobs between low and normal: 01a1642b, low from
  // 20:04Z on 10-22, read as passed for 427 min by 01a164b6, a normal tree that entered claude19 at 20:13Z, because its last refusal said normal.
  // `from` is when a park that ran on its own account got a 429 there, so the tree is held from then on. 01a11d25 parked at 21:12:02Z on 10-28
  // for claude-virev5 with vend claude5, its turn ran on claude5 and ended, and it asked nothing until claude5 refused it at 00:19:29Z; d7 read
  // it as passed for 186 min from 21:14Z.
  // `held` is whether R6, the move budget, held the tree on its own account at each refusal (the parked line's `budget`): such a tree waits
  // outside R5's order across accounts, so a later tree that entered another account meanwhile did not pass it. 01a17e52, out of moves,
  // parked for claude-virev12's 20:10Z reset at 19:15Z on 10-29 and read as passed for 23.5 min by trees that entered claude22.
  // `slot` is the cell the tree's latest refusal gave it, and `asleep` each span from such a cell to the tree's next ask: pi-pool admits only a
  // tree that asks, so a tree that slept past its own cell waited on itself. SEO guy (01a11a24), low, was given claude16's 09:15:30Z cell on
  // 11-01 at 09:14:40Z, asked nothing until 09:25:42Z, and d7 read it as passed for 11.2 min by 01a19659, low, which entered at 09:14:31Z.
  // `rooms` is the accounts pi-pool could give the tree at each refusal (the parked line's `room`, sched.Wait's admissible candidates, absent
  // on a line without one) beside the account whose cell it waits for (the line's `account`), and an ended park's `account` the account its
  // unparked line entered. A later tree that entered an account that was neither did not pass it:
  // pi-durable:72ba1ed2, a Fable 5.2 tree, parked with room [] from 17:55Z to 18:53Z on 11-29 and read as passed for 55.9 min by trees that
  // entered claude16, whose Fable window read 100%.
  const parks = new Map<string, { start: number; last: number; from?: number; ranks: { at: number; rank: number }[]; held: { at: number; budget: boolean }[];
    rooms: { at: number; room: string[] | undefined; account: string | undefined }[]; manual: boolean; served?: boolean; slot: number | undefined; asleep: [number, number][] }>();
  const ended: { session: string; start: number; from: number; end: number; ranks: { at: number; rank: number }[]; held: { at: number; budget: boolean }[];
    rooms: { at: number; room: string[] | undefined; account: string | undefined }[]; account: string | undefined; led: boolean; served: boolean; asleep: [number, number][] }[] = [];
  const woke = (park: { slot: number | undefined; asleep: [number, number][] }, at: number): void => {
    if (park.slot !== undefined && at > park.slot) park.asleep.push([park.slot, at]);
  };
  // Whether each session's latest wait line named an account the hook vends meanwhile (`vend`, sched.Wait): such a tree's requests go out on
  // its own account while it waits for a better one, so it is served, and only a 429 on it (a `limited` line) leaves it unserved. At 00:59:37Z
  // on 10-24 the ops guy chat 01a11af8 parked for claude-virev7 at 01:00Z with vend claude20 (left budget_overrun), its head's turn ran on
  // claude20 and ended at 00:59:57Z, and its tree asked again only at 01:12:26Z, when a job run of it left the turn queue after 1,114 s with
  // 12 of 12 slots busy; d7 read it as passed for 12.5 min.
  const vends = new Map<string, boolean>();
  // Whether each session's latest turn was a chat head's or an owner's, which pi-pool's turn queue starts before every job run. Such a tree
  // asks for its account first by design, so it passes no parked job tree: at 13:52Z on 10-23 all 12 parks read as passed for 22 to 29 min
  // had been passed by 01a1301d and 01a11af8, chat heads, or 01a168dd, an owner turn, while the job trees sat behind 97 runs whose turn
  // places dated from 09:18Z to 11:05Z.
  const led = new Map<string, boolean>();
  let anchor: number | undefined;
  for (const line of lines) {
    if (!line.includes('"turn_admitted"') && !line.includes('"turn_queued"') && !line.includes('"turn_dropped"') && !line.includes('"parked"') &&
      !line.includes('"unparked"') && !line.includes('"vend"') && !line.includes('"wait"') && !line.includes('"limited"') && !line.includes('"priority"') &&
      !line.includes('"turn_lead_set"') && !line.includes('"cell_opened"') && !line.includes('"turn_released"') && !line.includes('"turn_swept"') &&
      !line.includes('"turn_wake"') && !line.includes('"turn_renewed_after_lapse"')) continue;
    let entry: { ts?: unknown; event?: unknown; session?: unknown; at?: unknown; waited_s?: unknown; priority?: unknown; provider?: unknown; reason?: unknown; manual?: unknown;
      vend?: unknown; budget?: unknown; slot_at?: unknown; since?: unknown; lead?: unknown; lead_s?: unknown; led?: unknown; unled?: unknown;
      booked?: unknown; cells?: unknown; tree?: unknown; part?: unknown; woke?: unknown; room?: unknown; account?: unknown };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    // A run leads from the moment pi-pool marks it (`mark_led` in packages/pi-pool/pool/turns.py): its turn_queued line says `lead` when its
    // session was on the lead list as it queued, and a turn_lead_set line names the queued runs it put on the list (`led`) or took off
    // (`unled`). d7's 14:18Z run on 11-03 took the lead list of that moment as the heads, which held 46 pi-host comm threads added from
    // 14:10:16Z, and read 3 of their runs queued from 13:37Z as heads held behind job runs; its 14:37Z run read 5 alert triage job runs queued
    // from 13:48Z the same way, after the chat service put their jobs on the list at 14:31:32Z.
    if (entry.event === "turn_lead_set") {
      const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
      for (const session of ids(entry.led)) if (!inLine.has(session)) inLine.set(session, false);
      for (const session of ids(entry.unled)) if (!heads.has(session)) inLine.delete(session);
      continue;
    }
    // A booked line (vending.book_line) gives each tree in it a new cell, named in `cells` from 11-22, which no parked line shows until
    // the tree asks again. Claude3's 04:43:47Z reset on 11-22 booked 01a0cc38, a Mac tree, into claude3 at once; no wake reaches a Mac
    // session, it asked next at 05:00:02Z, and d7 read it as passed for 16.5 min by 01a10810, which took the 04:44:00Z cell booked after it.
    if (entry.event === "cell_opened") {
      if (entry.booked !== true || entry.provider !== "anthropic" || typeof entry.cells !== "object" || entry.cells === null) continue;
      for (const [session, at] of Object.entries(entry.cells)) {
        const park = parks.get(session);
        if (park && typeof at === "number") park.slot = at * 1000;
      }
      continue;
    }
    if (typeof entry.session !== "string") continue;
    if (typeof entry.tree === "string" && (entry.event === "turn_queued" || entry.event === "turn_admitted")) treeOf.set(entry.session, entry.tree);
    // turns.py ends a working run with turn_released, a sweep of its slot (turn_swept, part working) or a wake that did not take (turn_wake
    // other than timer or park, which puts the slot back in line); turn_renewed_after_lapse starts one with no turn_admitted line.
    if (entry.event === "turn_released" || (entry.event === "turn_swept" && entry.part === "working") ||
      (entry.event === "turn_wake" && entry.woke !== "timer" && entry.woke !== "park")) {
      stop(entry.session);
      continue;
    }
    if (entry.event === "turn_swept" || entry.event === "turn_wake") continue;
    if (entry.event === "turn_renewed_after_lapse") {
      if (typeof entry.tree === "string") {
        stop(entry.session);
        working.set(entry.session, entry.tree);
        treeRuns.set(entry.tree, (treeRuns.get(entry.tree) ?? 0) + 1);
      }
      continue;
    }
    const head = heads.has(entry.session) || (entry.event === "turn_queued" && entry.lead === true) ||
      (entry.event === "turn_admitted" && typeof entry.lead_s === "number");
    const lineAt = () => {
      const local = typeof entry.ts === "string" ? Date.parse(`${entry.ts}Z`) : NaN;
      return anchor === undefined || Math.abs(local - anchor) <= Math.abs(local - KST_MS - anchor) ? local : local - KST_MS;
    };
    // A chat moves its jobs between priorities while they wait, and pi-pool ranks a waiter by its priority now. 01a18453 went normal at
    // 21:23:27Z on 10-28 and read as passed for 164 min by 01a17edb, a high tree that entered at 21:24:00Z, since its parked lines said high.
    if (entry.event === "priority") {
      parks.get(entry.session)?.ranks.push({ at: lineAt(), rank: RANK[String(entry.priority)] ?? 1 });
      continue;
    }
    if (entry.event === "turn_queued") {
      if (head) inLine.set(entry.session, false);
      continue;
    }
    if (entry.event === "turn_dropped") {
      inLine.delete(entry.session);
      continue;
    }
    if (entry.event === "turn_admitted") {
      const kind = (entry as { kind?: unknown }).kind;
      led.set(entry.session, head || kind === "owner" || kind === "ahead");
      const at = lineAt();
      // Only a run the queue started counts as passing a head: an owner run or a run its owner turn moved ahead never waits in line.
      // A head whose own tree held tree_working_max runs could not start, so this run did not pass it.
      if (!head && (entry as { kind?: unknown }).kind === "slot") for (const session of inLine.keys()) if (!capped(session)) inLine.set(session, true);
      if (typeof entry.tree === "string") {
        stop(entry.session);
        working.set(entry.session, entry.tree);
        treeRuns.set(entry.tree, (treeRuns.get(entry.tree) ?? 0) + 1);
      }
      if (head) {
        const passed = inLine.get(entry.session) ?? false;
        inLine.delete(entry.session);
        const waited = heads.has(entry.session) ? entry.waited_s : entry.lead_s;
        if (typeof waited === "number" && at >= from && at < to) headWaits.push({ session: entry.session, waitedS: waited, passed, at });
      }
      continue;
    }
    // pi-pool logs the vend right after the unparked line of the same request: a Manual pin's vend takes its tree out of Auto's order, so its park
    // neither passes nor is passed. From 05:43Z to 07:40Z on 10-22, 24 of 69 parks read as passed had been passed by trees pinned to sieunpark77.
    if (entry.event === "vend") {
      const last = ended.at(-1);
      if (last?.session === entry.session && (entry.reason === "session_pin" || entry.reason === "pool_pin")) ended.pop();
      // A vend with no unparked line before it means pi-pool had dropped the tree's wait (PLACE_KEEP_SEC after its slot), so the park was over.
      // 01a15ede parked at 01:50Z on 10-22, asked nothing until 15:41Z, entered claude19 at 16:28Z with no unparked line, and read as passed
      // for 1,060 min when its next park ended at 17:52Z.
      parks.delete(entry.session);
      continue;
    }
    if ((entry.event === "wait" || entry.event === "limited") && entry.provider === "anthropic") {
      const served = entry.event === "wait" && typeof entry.vend === "string";
      vends.set(entry.session, served);
      const park = parks.get(entry.session);
      if (park?.served && entry.event === "limited") park.from = park.last;
      if (park) park.served = served && park.served !== false;
      continue;
    }
    if (typeof entry.at !== "number" || entry.provider !== "anthropic") continue;
    const at = entry.at * 1000;
    anchor = at;
    // A pinned tree back on its own account writes no vend line, so pi-pool marks its parked and unparked lines `manual` since 10-22: 01a11ba8,
    // pinned to claude8, waited from 15:19Z for its 16:30Z reset and read as passed for 70 min by Auto trees that entered claude19.
    const manual = entry.manual === true;
    if (entry.event === "parked") {
      const park = parks.get(entry.session) ?? { start: at, last: at, ranks: [], held: [], rooms: [], manual, slot: undefined, asleep: [] };
      // pi-pool ranks a waiter by its wait start, which each parked line names as `since` from 11-08. The first parked line in this
      // tail is later for a park that began before the tail: at 23:27Z on 11-07 the 8 MB tail began at about 20:40Z, and 9 trees
      // waiting since 19:15Z to 20:37Z read as passed for 91 to 116 min by trees waiting since 18:52Z.
      if (typeof entry.since === "number") park.start = entry.since * 1000;
      woke(park, at);
      park.slot = typeof entry.slot_at === "number" ? entry.slot_at * 1000 : undefined;
      park.last = at;
      park.ranks.push({ at, rank: RANK[String(entry.priority)] ?? 1 });
      park.held.push({ at, budget: entry.budget === true });
      park.rooms.push({ at, room: Array.isArray(entry.room) ? entry.room.filter((name): name is string => typeof name === "string") : undefined,
        account: typeof entry.account === "string" ? entry.account : undefined });
      park.manual ||= manual;
      parks.set(entry.session, park);
    } else if (entry.event === "unparked") {
      const park = parks.get(entry.session);
      parks.delete(entry.session);
      if (park) woke(park, at);
      if (park && !park.manual && !manual) {
        ended.push({ session: entry.session, start: park.start, from: park.from ?? park.start, end: at, ranks: park.ranks, held: park.held, rooms: park.rooms,
          account: typeof entry.account === "string" ? entry.account : undefined, led: led.get(entry.session) ?? false,
          served: park.served ?? vends.get(entry.session) ?? false, asleep: park.asleep });
      }
    }
  }
  const rankAt = (park: (typeof ended)[number], at: number) => (park.ranks.findLast(step => step.at <= at) ?? park.ranks[0])?.rank ?? 1;
  const heldAt = (park: (typeof ended)[number], at: number) => (park.held.findLast(step => step.at <= at) ?? park.held[0])?.budget ?? false;
  // A tree that entered after pi-pool dropped the cell of the park's sleeping tree (WAIT_STALE_SEC past it) did not pass it, since the
  // park held no cell then and pi-pool admits only a tree that asks. 01a1b6e6, normal, was given a 16:54Z cell on 11-07, asked nothing
  // until 19:19Z, and read as passed for 84.8 min by 01a1a3bd, normal, which entered at 18:17Z, though no tree of its class entered from
  // 19:19Z until its own entry at 23:15Z.
  const asleepAt = (park: (typeof ended)[number], at: number) => park.asleep.some(([a, b]) => a + CELL_STALE_MS <= at && at < b);
  // Whether the account `other` entered was in the park's room, or was the account it waited for, at its latest parked line before `other`
  // ended. A line with no room field, an unparked line with no account, or a latest line over ROOM_FRESH_MS before `other` ended keeps the
  // old reading: an account can open to the park after a refusal, and on 10-24 01a1692f entered claude12 at 01:06:46Z, which 01a11af8's room
  // had not named at its last refusal at 00:59:54Z.
  // An older line still settles it when the park's next refusal after `other` ended leaves the account out too, since pi-pool shut it to
  // the park on both sides. A tree with no live model record keeps the Fable cap (registry.session_models), so on 11-30 01a2291c, waiting
  // since 11-29, asked at 19:46:13Z and 19:50:07Z with room [] while the Opus tree pi-durable:499bf349 entered claude-virev14, whose Fable
  // window read 100%, at 19:50:04Z, and d7 read it as passed for 59.9 min.
  const shut = (step: (typeof ended)[number]["rooms"][number] | undefined, account: string): boolean =>
    step?.room !== undefined && account !== step.account && !step.room.includes(account);
  const inRoom = (park: (typeof ended)[number], other: (typeof ended)[number]) => {
    const step = park.rooms.findLast(line => line.at <= other.end);
    if (step?.room === undefined || other.account === undefined) return true;
    if (other.end - step.at <= ROOM_FRESH_MS) return !shut(step, other.account);
    return !(shut(step, other.account) && shut(park.rooms.find(line => line.at > other.end), other.account));
  };
  const overtaken = ended.filter(park => park.end >= from && park.end < to).map(park => {
    if (park.served) return { session: park.session, minutes: 0, end: park.end };
    const passed = ended.find(other => !other.led && other.end < park.end && other.end > park.from && other.start > park.start &&
      rankAt(other, other.end) >= rankAt(park, other.end) && !heldAt(park, other.end) && !asleepAt(park, other.end) && inRoom(park, other));
    if (!passed) return { session: park.session, minutes: 0, end: park.end };
    const away = offline?.(park.session, passed.end, park.end) ?? 0;
    // A span the box read offline counts once, as offline.
    const asleep = park.asleep.reduce((sum, [a, b]) => {
      const from = Math.max(a, passed.end), to = Math.min(b, park.end);
      return to > from ? sum + to - from - (offline?.(park.session, from, to) ?? 0) : sum;
    }, 0);
    const tenths = (ms: number) => Math.round(ms / MINUTE * 10) / 10;
    return { session: park.session, end: park.end, minutes: tenths(Math.max(0, park.end - passed.end - away - asleep)), ...away > 0 ? { offline: tenths(away) } : {},
      ...asleep > 0 ? { asleep: tenths(asleep) } : {} };
  });
  return { headWaits, overtaken };
}

/**
 * The parks whose box read offline while they waited, and the parks that read as held over HOLD_MS only with the minutes their tree slept past
 * its own cell, minutes that left the count (`readSmoothness`); "" when none.
 */
const offlineWords = (overtaken: Smoothness["overtaken"]): string => {
  const slept = overtaken.filter(park => park.offline);
  const late = overtaken.filter(park => park.asleep && (park.minutes + park.asleep) * MINUTE > HOLD_MS);
  return (slept.length ? ` Left out as their box read offline: ${slept.slice(0, 5).map(park => `${treeName(park.session)} ${park.offline} min`).join(", ")}.` : "") +
    (late.length ? ` Left out as their tree asked pi-pool nothing after its own cell came due: ${late.slice(0, 5).map(park => `${treeName(park.session)} ${park.asleep} min`).join(", ")}.` : "");
};
/** A tree's short name for a line a person reads: its first 8 characters, after the "pi-durable:" prefix, which d7's 18:35Z run on 11-28 printed as "pi-durab". */
const treeName = (session: string): string => session.replace(/^pi-durable:/, "").slice(0, 8);

/**
 * A chat head run that waits longer than this in pi-pool's turn queue counts in queue_holds_30. With heads first, a replay of the 10-20 and 10-21
 * runs gave chat head runs a p90 wait of 4 to 9 s, against 139 s and 426 s in arrival order (~/work/pool-smooth/BASELINE.md).
 */
export const HEAD_WAIT_S = 30;

const p90 = (values: readonly number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)]! : 0;
};

/**
 * The tree of a turn queued QUEUED_WAIT_S or longer that pi-pool was allowed to admit and did not, by its own rule (`admit_pass` in
 * pool/turns.py): the machine under working_max slots and the turn's tree under tree_working_max, each with FREE_SLOTS to spare, since a
 * waiter takes a slot a release just freed on its next 1 s poll. A turn its tree's cap holds is pi-pool's limit at work: at 04:30Z on 10-18
 * metal-management's turns waited 167 s at 8 of 8 while the box held 12 of 16 slots, and the old machine-only test called it a free slot.
 * A line written before the watch recorded pi-pool's limits and slots is not judged. A parked turn is no waiter here (`QueueLine` in
 * src/mac-usable-watch.ts), since pi-pool starts it only by a wake and its session's ask.
 */
export function freeSlotWait(line: WatchLine): WaitingTree | undefined {
  const queue = line.queue;
  if (!queue?.waiting || queue.workingMax === undefined || queue.treeWorkingMax === undefined || queue.slots === undefined) return undefined;
  if (queue.slots > queue.workingMax - FREE_SLOTS) return undefined;
  return queue.waiting.find(tree => tree.oldestWaitS >= QUEUED_WAIT_S && tree.slots <= queue.treeWorkingMax! - FREE_SLOTS);
}

/**
 * A harness process is far above its normal size at FAR_ABOVE times its kind's median over the last day of watch lines: on 10-17 at 23:45Z
 * workers holding one idle session read 145 to 360 MB, a 2.5x spread, so 3x the median sits past ordinary variation.
 */
export const FAR_ABOVE = 3;
const DAY_MS = 24 * 60 * MINUTE;

const median = (values: readonly number[]): number | undefined => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : undefined;
};

/**
 * A worker's own footprint for each session it hosts: the worker tree less what its sessions' work holds (`workGb`, src/mac-usable-watch.ts
 * `workBytes`), so a waste check reads Prime's memory and not a job's. Prime runs a chat and every job it spawns in one worker, so a whole
 * worker grows with the chat's fan-out. At 06:21Z on 10-18 worker 1811158 held 7.79 GB for VP of CI's 28 sessions, 20 of them jobs at work
 * whose kernels held 7.2 GB of CI history and pandas frames, and the day's whole-worker median flagged every busy chat (Crawler VP in 74 of
 * 112 lines). At 07:30Z both flagged workers held work: 1.19 GB of 852974's 1.7 GB was a release's svelte-check, and 3.6 GB of Mac worker
 * 4111's 3.91 GB was a job's kernel at work. A line written before `workGb` counts the whole tree.
 */
const perSession = (line: WorkerLine): number => (line.gb - (line.workGb ?? 0)) / Math.max(line.sessions, 1);

/**
 * The harness processes in the newest watch line over FAR_ABOVE times their kind's median in `day` on the same box: Prime workers by their
 * own footprint per hosted session (`perSession`), and the chat service.
 */
/** A harness process far above its kind's normal size: the box it runs on, a Prime worker's pid (null for the chat service) and the finding. */
export interface Oversized { host: string; pid: number | null; text: string }

export function oversized(latest: WatchLine | undefined, day: readonly WatchLine[]): Oversized[] {
  if (!latest) return [];
  const found: Oversized[] = [];
  const dayViews = day.flatMap(hostViews);
  for (const view of hostViews(latest)) {
    const own = dayViews.filter(candidate => candidate.name === view.name);
    const session = median(own.flatMap(candidate => candidate.top.filter(line => line.sessions > 0).map(perSession)));
    if (session !== undefined) for (const line of view.top) if (perSession(line) > FAR_ABOVE * session) found.push({ host: view.name, pid: line.pid, text: `${view.name}: Prime worker ${line.pid} (${line.tree || "no tree"}) holds ${line.gb} GB for ${line.sessions} sessions${line.workGb ? `, ${line.workGb} GB of it their work` : ""}, ${perSession(line).toFixed(2)} GB each of its own, over ${FAR_ABOVE}x the day's median there of ${session.toFixed(2)} GB per session` });
    const service = median(own.flatMap(candidate => candidate.serviceGb === undefined ? [] : [candidate.serviceGb]));
    if (service !== undefined && view.serviceGb !== undefined && view.serviceGb > FAR_ABOVE * service) found.push({ host: view.name, pid: null, text: `${view.name}: the chat service holds ${view.serviceGb} GB, over ${FAR_ABOVE}x its day's median of ${service.toFixed(2)} GB` });
  }
  return found;
}

/** An agent's Playwright or Puppeteer browser on the Mac: the chat tree and session that started it ("" when unknown) and the finding. */
export interface TestBrowser { root: string; session: string; text: string }

/** How long a pm2 God Daemon may run no process before `idlePm2` flags it, so a `pm2 start` between its daemon and its first app is not caught. */
export const PM2_IDLE_MS = 10 * MINUTE;

/**
 * Each pm2 God Daemon in the newest watch line that has run no process for `PM2_IDLE_MS`, or whose home is relative, with the chat tree and session
 * whose env it carries. Any pm2 command starts an empty daemon in the home it reads when none runs there: on 10-22 a job's
 * `PM2_HOME=~/.pm2 npx pm2 jlist` left one in ~/.pm2, and on 10-26 a `PM2_HOME=.cache/pm2-dev pm2 ...` run in apps/virev-demo left one in that
 * app's folder. Each held 50 MB on the Mac until 10-28.
 */
export function idlePm2(latest: WatchLine | undefined, now: number): TestBrowser[] {
  if (!latest) return [];
  return hostViews(latest).flatMap(view => (view.idlePm2 ?? []).filter(daemon => !daemon.home.startsWith("/") || daemon.started === null || daemon.started * 1000 < now - PM2_IDLE_MS)
    .map(daemon => ({ root: daemon.root, session: daemon.session,
      text: `${view.name}: pm2 God Daemon pid ${daemon.pid} in ${daemon.home}${daemon.started === null ? "" : ` since ${clock(daemon.started * 1000)}, up ${Math.round(now / 1000 / 3600 - daemon.started / 3600)} h,`} runs ` +
        `${daemon.apps ? `${daemon.apps} process${daemon.apps === 1 ? "" : "es"}` : "no process"} (${daemon.mb} MB)` +
        `${daemon.home.startsWith("/") ? "" : `, and its PM2_HOME is relative, so its folder is its starter's cwd (lsof -a -p ${daemon.pid} -d cwd)`}, started by ` +
        `${daemon.session ? `${daemon.tree || daemon.root} session ${daemon.session}` : "no agent session its env names (a duty, a script or an ssh command)"}` })));
}

/**
 * Every Chrome for Testing or chrome-headless-shell main process in the newest watch line, which only the Mac's helper lists, since agent
 * browsers run on us-metal02 (skills/aside-browser/SKILL.md, c103). At 16:35Z on 10-19 a 'teams green add-on' job's rig ran one on the Mac
 * and frontend bro had to ask whose it was.
 */
export function testBrowsers(latest: WatchLine | undefined): TestBrowser[] {
  if (!latest) return [];
  return hostViews(latest).flatMap(view => (view.testBrowsers ?? []).map(browser => ({ root: browser.root, session: browser.session,
    text: `${view.name}: ${browser.command.includes("chrome-headless-shell") ? "chrome-headless-shell" : "Chrome for Testing"} pid ${browser.pid}` +
      `${browser.started === null ? "" : ` since ${clock(browser.started * 1000)}`}, started by ${browser.session ? `${browser.tree || browser.root} session ${browser.session}` : "no agent session its env names (a duty or an ssh command)"}; ` +
      `agents browse only through Aside (c177)` })));
}

/**
 * Each box's loaded sessions idle past the unload window in the newest watch line (`LingerLine`), the boxes whose read failed or that were
 * offline left out. The idle unload stops a finished session within the quiet window on every box, and this count shows when it stops doing so
 * on any of them. At 03:12Z on 10-28 a hand count of the Mac's archived rows read 56 finished sessions in its workers, though none was loaded.
 */
export function lingering(latest: WatchLine | undefined): { host: string; sessions: readonly LingerLine[] }[] {
  if (!latest) return [];
  return hostViews(latest).filter(view => !view.offline && !view.error).map(view => ({ host: view.name, sessions: view.lingering ?? [] }));
}

/**
 * Each stdio MCP server (`aside mcp`, cua-guard.ts) a box's footprint read stopped in [`from`, `to`) because its kernel was gone
 * (worker-footprint.py `stray_servers`), once per box, pid and start. At 07:30 KST on 10-28 the Mac held an `aside mcp` 5 days past its kernel, at 42 MB,
 * which Aside's own exit on stdin end and its 30 s orphan check had missed. The read stops each one, and the count stays on the board so a
 * spawner that leaks them every minute shows.
 */
export function strayServers(watch: readonly WatchLine[], from: number, to: number): string[] {
  const seen = new Map<string, string>();
  for (const line of watch) {
    const at = Date.parse(line.at);
    if (at < from || at >= to) continue;
    for (const view of hostViews(line)) for (const stray of view.strayServers ?? [])
      seen.set(`${view.name} ${stray.pid} ${stray.started}`, `${view.name}: stray ${stray.command.slice(0, 60)} pid ${stray.pid}${stray.started === null ? "" : ` since ${clock(stray.started * 1000)}`}, ` +
        `${stray.mb} MB, its kernel gone; ${stray.signal ? `stopped with ${stray.signal} at ${clock(at)}` : `gone before its stop at ${clock(at)}`}`);
  }
  return [...seen.values()];
}

/**
 * A box's Agent sessions in one watch minute that sat past the quiet window: no session of the box had worked (src/agent-states.ts, a retry or
 * pool wait is no work) in any line for `quietMs`, so the box should have dropped its agents' memory by then. `since` is the first line of
 * that quiet stretch, at or after the last turn's end.
 */
export interface QuietMinute { host: string; at: number; since: number; agents: AgentLine & { gb: number } }

/** A gap between a box's lines past this breaks its quiet stretch, since a turn may have run unseen in it. */
const QUIET_GAP_MS = 2 * MINUTE;

/**
 * Every minute in [`from`, `to`) where a box had sat quiet for `quietMs`, read from each box's `agents` (absent on lines before 10-19). A
 * stretch starts at the first line after one with a session or a sw factory thread at work (`threadsWorking`), after a line with no `agents` or no `gb`, or after a gap over
 * QUIET_GAP_MS; lines from before `from` count toward it, so the caller reads back at least `quietMs` further.
 */
export function quietAgents(lines: readonly WatchLine[], from: number, to: number, quietMs: number): QuietMinute[] {
  const since = new Map<string, number | null>();
  const last = new Map<string, number>();
  const found: QuietMinute[] = [];
  for (const line of lines) {
    const at = Date.parse(line.at);
    if (!(at < to)) continue;
    for (const view of hostViews(line)) {
      const agents = view.agents;
      const before = last.get(view.name);
      last.set(view.name, at);
      if (!agents || agents.gb === null || agents.working > 0 || agents.threadsWorking) { since.set(view.name, null); continue; }
      const start = before !== undefined && at - before <= QUIET_GAP_MS ? since.get(view.name) ?? at : at;
      since.set(view.name, start);
      if (at >= from && at - start >= quietMs) found.push({ host: view.name, at, since: start, agents: { ...agents, gb: agents.gb } });
    }
  }
  return found;
}

/**
 * A worker in one watch minute whose sessions had not worked for the quiet window: its pid, lead chat tree, GB and the first line of that
 * stretch, and `workGb` when part of its GB is its sessions' commands, which used too little CPU to count as work, such as a dev server nobody uses.
 */
export interface QuietTree { pid: number; root: string; tree: string; gb: number; since: number; workGb?: number }
/**
 * One box's quiet memory in one watch minute: `gb` sums the workers in `trees`, or is the whole box's Agent sessions when no session of the box
 * had worked for the quiet window (`whole`, from `quietAgents`).
 */
export interface QuietReading { host: string; at: number; gb: number; trees: QuietTree[]; whole?: QuietMinute }

/**
 * Whether a worker's commands used PROGRESS_CORES or more since the box's line before (`WorkerTree.workCpuS`), as a tool call's commands do
 * while they make progress (src/hung-calls.ts). A session idle between turns while its own command runs is at work: at 10:56Z on 11-09 the
 * worker of "korean sign-up staging metal" read 5.08 GB with no session working since 10:39Z, 4.38 GB of it a svelte-check its job
 * ko-last-english had started and still ran, and quiet_agent_gb read 6.68 GB for it; the tree fell to 0.67 GB at 11:00Z when the check ended.
 * CPU seconds that fell (a kernel or a process left the tree) say nothing, so the worker counts as no work then.
 */
const commandsAtWork = (worker: WorkerTree, before: { at: number; seconds: number } | undefined, at: number): boolean =>
  worker.workCpuS !== undefined && before !== undefined && at > before.at && (worker.workCpuS - before.seconds) * 1000 / (at - before.at) >= PROGRESS_CORES;

/**
 * Every box minute in [`from`, `to`) with the workers (WatchLine.byWorker) none of whose sessions had worked in any line for `quietMs`. Prime
 * runs a chat and all its jobs in one worker, so a worker is a tree, and a quiet tree should have dropped its memory by then while the rest of
 * the box works. A worker's stretch starts at its first line with no session working and no command at work (`commandsAtWork`), and breaks on
 * a line where one works, on a line with no `byWorker`, and on a gap over QUIET_GAP_MS; lines from before `from` count toward it. A command
 * that uses no CPU, as a leftover dev server, leaves the tree quiet and counts in its GB. A box minute with `byWorker` gives a reading even with
 * no quiet tree (0 GB), so d7 reads one every run while autonomous jobs work day and night. At 17:52Z on 10-19 us-metal02 ran 119 sessions
 * working over 71 workers and had not gone 15 min with none since 14:29Z.
 */
export function quietTrees(lines: readonly WatchLine[], from: number, to: number, quietMs: number): QuietReading[] {
  const stretches = new Map<string, Map<number, number>>();
  const cpu = new Map<string, Map<number, { at: number; seconds: number }>>();
  const last = new Map<string, number>();
  const found: QuietReading[] = [];
  for (const line of lines) {
    const at = Date.parse(line.at);
    if (!(at < to)) continue;
    for (const view of hostViews(line)) {
      const before = last.get(view.name);
      last.set(view.name, at);
      if (!view.byWorker) { stretches.delete(view.name); cpu.delete(view.name); continue; }
      const near = before !== undefined && at - before <= QUIET_GAP_MS;
      const held = near ? stretches.get(view.name) ?? new Map<number, number>() : new Map<number, number>();
      const heldCpu = near ? cpu.get(view.name) : undefined;
      const next = new Map<number, number>();
      const nextCpu = new Map<number, { at: number; seconds: number }>();
      for (const worker of view.byWorker) {
        if (worker.workCpuS !== undefined) nextCpu.set(worker.pid, { at, seconds: worker.workCpuS });
        if (worker.working === 0 && !commandsAtWork(worker, heldCpu?.get(worker.pid), at)) next.set(worker.pid, held.get(worker.pid) ?? at);
      }
      stretches.set(view.name, next);
      cpu.set(view.name, nextCpu);
      if (at < from) continue;
      const trees = view.byWorker.flatMap((worker): QuietTree[] => {
        const since = next.get(worker.pid);
        return since !== undefined && at - since >= quietMs ? [{ pid: worker.pid, root: worker.root, tree: worker.tree, gb: worker.gb, since, ...worker.workGb ? { workGb: worker.workGb } : {} }] : [];
      }).sort((a, b) => b.gb - a.gb);
      found.push({ host: view.name, at, gb: Math.round(100 * trees.reduce((sum, tree) => sum + tree.gb, 0)) / 100, trees });
    }
  }
  return found;
}

/**
 * Each box minute's quiet reading: the whole box's Agent sessions where the box sat quiet (`quietAgents`), else the GB of its quiet trees
 * (`quietTrees`).
 */
export function quietReadings(lines: readonly WatchLine[], from: number, to: number, quietMs: number): QuietReading[] {
  const whole = new Map(quietAgents(lines, from, to, quietMs).map(minute => [`${minute.host} ${minute.at}`, minute] as const));
  const readings = quietTrees(lines, from, to, quietMs).map(reading => {
    const box = whole.get(`${reading.host} ${reading.at}`);
    whole.delete(`${reading.host} ${reading.at}`);
    return box ? { ...reading, gb: box.agents.gb, whole: box } : reading;
  });
  for (const box of whole.values()) readings.push({ host: box.host, at: box.at, gb: box.agents.gb, trees: [], whole: box });
  return readings.sort((a, b) => a.at - b.at);
}

/**
 * The hung tool calls (src/hung-calls.ts) in the newest watch line of the window that judges them, or undefined when no line in the window was
 * written by a watch that judges calls (lines before 10-19 12Z carry neither `calls` nor `hung`, and agents.hung).
 */
export function hungNow(lines: readonly WatchLine[], from: number): { at: number; calls: HungCall[] } | undefined {
  const line = lines.findLast(entry => Date.parse(entry.at) >= from && entry.agents?.hung !== undefined);
  return line ? { at: Date.parse(line.at), calls: line.hung ?? [] } : undefined;
}

/** The hung calls the watch stopped (src/hung-stop.ts) in the lines from `from` on, oldest first, each with its line's time. */
export function stoppedSince(lines: readonly WatchLine[], from: number): { at: number; call: StoppedCall }[] {
  return lines.filter(line => Date.parse(line.at) >= from).flatMap(line => (line.stopped ?? []).map(call => ({ at: Date.parse(line.at), call })));
}

export interface Inputs {
  now: number;
  /** Where the window ends (`windowEnd`); absent, at the start of now's minute. */
  windowEnd?: number;
  /** The quiet window (src/quiet-minutes.ts) in ms; absent, QUIET_MINUTES. */
  quietMs?: number;
  /** Each box's daemon supervisor starts (`readDaemonStarts`); quiet readings within RESTART_SETTLE_MS after one are void. */
  daemonStarts?: readonly { host: string; at: number }[];
  watch: readonly WatchLine[];
  /** The last day of watch lines, for each harness process's normal size (`oversized`); absent, no process is judged. */
  day?: readonly WatchLine[];
  log: LogFacts;
  /** Trees pi-pool refused while an account took their class (`readPoolLog`). */
  pool?: readonly PoolHold[];
  /** Chat head queue waits and parks overtaken by later trees in the window (`readSmoothness`); absent, neither number is written. */
  smooth?: Smoothness;
  /** Every chat's duty runs, newest first, with its active duty ids (the check-in included unless paused), and whether its check-in is paused. */
  chats: readonly { id: string; name: string; duties: readonly { id: string; name: string; metrics?: readonly { key: string }[] }[]; runs: readonly DutyRunRecord[]; everyMs?: number; paused?: boolean }[];
  /** Jobs in live chats whose last turn was cut and that got no input since (`cutEnd`). */
  cut?: readonly CutJob[];
  /** The cut jobs whose continue pi-pool held until its tree's accounts served again (`poolHeldCuts`). */
  poolHeldJobs?: ReadonlySet<string>;
  /** Each chat's live board, for a check-in whose snapshot is older than the board's last write (`liveStuck`). */
  boards?: ReadonlyMap<string, ChatBoard | null>;
  /** When each session that owns an open step last wrote its transcript, ms. */
  ownerActivity?: ReadonlyMap<string, number>;
  /** Sessions that own an open step and sleep on a board.wake, they or a subagent below them (`treeWakes`): a live owner, as for check-ins (80cbdd1). */
  waking?: ReadonlySet<string>;
  /**
   * Sessions that own an open step and whose last turn ended waiting for a pi-pool slot (`endsOnPoolWait`): a live owner that goes on when its
   * slot comes, as the check-in reads one (`poolWait`).
   */
  poolWaiting?: ReadonlySet<string>;
  /** Per chat, each job name with the sessions of its jobs that are not deleted (`jobSessions`), for a step whose session id is an old copy's. */
  named?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** Opens, status reads, sends and worker starts that failed or ran over SLOW_MS, from service.log and the supervisor's log (src/daemon-faults.ts). */
  daemonFaults?: readonly DaemonFault[];
  /** The handoffs this box's records hold that have not reached `unloaded` (src/orphan-services.ts), with when each began. */
  openHandoffs?: readonly { session: string; state: string; at: number }[];
  /** Timed-out sends and status reads the session's file showed waiting for a pi-pool slot and going through, left out of daemonFaults. */
  slotWaits?: readonly SlotWaitTimeout[];
  /** When the supervisor's poll of a worker went unanswered on this box (src/harness-slow.ts `workerMisses`). */
  workerMisses?: readonly number[];
  /** When this box's chat service started listening, from service.log (`readChatStarts`). */
  chatStarts?: readonly number[];
  /** Sends that met a target over the daemon's pending message limit and waited in the agent outbox: detail, never a dirty minute (owner c98). */
  queueOverruns?: readonly QueueOverrun[];
  /** The sessions those faults name as the boxes' catalog copies list them, to name each one's chat (`listedSessions`). */
  listed?: ReadonlyMap<string, ListedSession>;
  /** The CI cache poller's heartbeat on this box (`readBeat`); absent or null, no CI cache line. */
  ciCache?: CacheBeat | null;
  /** The Prime update restarts each box's coordinator recorded (src/prime-update.ts `readUpdateSpans`), by that box's name. */
  primeUpdates?: readonly (UpdateSpan & { host: string })[];
  /** This box's Prime stalls of 5 s or more and renames over 1 s from its daemon call logs (prime-call-logs.ts), each a dirty minute. */
  prime?: { host: string; events: readonly PrimeEvent[] };
  /** The chat service's daemon calls to other boxes (`readHostCalls`), so a minute both the relay and the daemon calls lost a box counts offline. */
  hostCalls?: readonly HostCall[];
}

/**
 * The stuck steps of a check-in snapshot still stuck on the live board. A snapshot taken before the board's last write is out of date: at 04:48Z
 * on 10-18 d7 counted chat-057a's steps from its 04:32Z check-in, taken before the chat moved to us-metal02, while its board had moved on to rev
 * 217 with every open step owned by a live box job. A flagged step counts only while it is still open on the live board and its owner session
 * has not written since the snapshot; a step the chat closed, removed, or gave to a job that is working drops out. An up-to-date snapshot counts as read.
 */
export function liveStuck(value: number, at: number, flagged: readonly FlaggedSlice[] | undefined, board: ChatBoard | null | undefined,
  activity: ReadonlyMap<string, number>, waking: ReadonlySet<string> = new Set()): number {
  return !board || Date.parse(board.updatedAt) <= at ? value : liveStuckIds(at, flagged, board, activity, waking).length;
}

/**
 * The ids of the steps a check-in snapshot flagged stuck that `liveStuck` still counts: all of them while the snapshot is up to date, unless
 * `always` asks for the open and owner checks on an up-to-date one too, as a step held on a box that is back needs (`planCounts`).
 */
export function liveStuckIds(at: number, flagged: readonly FlaggedSlice[] | undefined, board: ChatBoard | null | undefined,
  activity: ReadonlyMap<string, number>, waking: ReadonlySet<string> = new Set(), always = false): string[] {
  const items = [...new Set((flagged ?? []).filter(slice => slice.kind === "stuck_steps" && slice.item).map(slice => slice.item!))];
  if (!board || (!always && Date.parse(board.updatedAt) <= at)) return items;
  const open = new Map<string, { sessionId?: string }>();
  walk(board.plan, item => { if (OPEN.has(item.status)) open.set(item.id, item); });
  return items.filter(id => {
    const step = open.get(id);
    if (!step) return false;
    if (step.sessionId && waking.has(step.sessionId)) return false;
    const wrote = step.sessionId ? activity.get(step.sessionId) : undefined;
    return wrote === undefined || wrote <= at;
  });
}

/**
 * The metrics of a red duty that have a live fix now: each metric with an open step on the chat's live board linked to it (`<dutyId>/<metric>`),
 * whose owner sleeps on a board.wake or wrote its transcript after the newest run was measured, as `liveStuck` reads a step owner. Each metric
 * needs its own step (c75): until 12-03 one live step covered the whole duty, so at 15:01Z on 12-02 d9 read Prospect feature bro's d1 as fixed
 * through p402 on prod_capacity_pages_day while fleet_ig_killed_pct read 20% with no step of its own.
 * A run's `fixes[].live` is frozen when it ran: at 07:25Z on 10-18 d7 flagged launch main bro's d1 and d3 from 05:21Z runs while deep walks 99
 * (p125), hand run lanes autoscale (p145) and undesigned hand writes cause (p146) slept on CI run wakes, and Crawler VP's d1 from its 07:13Z
 * run while census canary run (p364) slept on one. A step's owner is its session and every live job of the chat that carries its job's name
 * (`stepSessions`). With no board read, the run's own record is all there is.
 */
export function liveFixKeys(run: DutyRunRecord, dutyId: string, board: ChatBoard | null | undefined, activity: ReadonlyMap<string, number>,
  waking: ReadonlySet<string>, named: ReadonlyMap<string, readonly string[]> = new Map()): Set<string> {
  if (!board) return new Set(Object.entries(run.fixes ?? {}).filter(([, fix]) => fix.live).map(([key]) => key));
  const measuredAt = run.after?.at ?? run.at;
  const live = new Set<string>();
  walk(board.plan, item => {
    const link = item.duty ? parseDutyLink(item.duty) : null;
    if (!link || link.duty !== dutyId || live.has(link.metric) || !OPEN.has(item.status)) return;
    if (stepSessions(item, named).some(session => waking.has(session) || (activity.get(session) ?? 0) > measuredAt)) live.add(link.metric);
  });
  return live;
}

const clock = (at: number): string => new Date(at).toISOString().slice(11, 16) + "Z";
/** A box's AgentLine in the flag's words: its GB as Settings > Hosts shows them, then its sessions by state. */
const agentWords = (agents: AgentLine): string => `${agents.gb === null ? "an unread number of" : agents.gb} GB` +
  (agents.swapGb ? ` (${agents.swapGb} GB of it in swap)` : "") + (agents.cacheGb !== undefined ? ` with ${agents.cacheGb} GB of file cache beside it` : "") +
  (agents.servicesGb !== undefined ? ` and ${agents.servicesGb} GB in Agent services (the chat service, relay, pi-pool and Prime supervisor), counted apart` : "") +
  `, with ${agents.working} sessions working${agents.threadsWorking ? `, ${agents.threadsWorking} sw factory threads working` : ""}, ${agents.retry} waiting on the provider or the pool, ${agents.children} on their subagents` +
  (agents.hung ? `, ${agents.idle} idle and ${agents.hung} in a hung tool call` : ` and ${agents.idle} idle`);
/**
 * A box minute's quiet trees in the flag's words: their GB, the 5 largest by tree, pid, GB and the time their stretch began, and the workers
 * still at work beside them.
 */
function quietTreeWords(reading: QuietReading, quietWords: number): string {
  const named = reading.trees.slice(0, 5).map(tree => `${tree.tree || tree.root.slice(0, 8) || "no live session"} (pid ${tree.pid}, ${tree.gb} GB${tree.workGb ? `, ${tree.workGb} GB of it its sessions' commands` : ""}, quiet since ${clock(tree.since)})`);
  const rest = reading.trees.length - named.length;
  return `${reading.host}'s ${reading.trees.length} ${reading.trees.length === 1 ? "tree" : "trees"} with no session working for ${quietWords} min or more held ${reading.gb} GB ` +
    `at ${clock(reading.at)}${named.length ? `: ${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}` : ""}. The rest of the box had a session at work, so its whole ` +
    `Agent sessions reading is no quiet number. The target is under ${QUIET_TARGET_GB} GB for what quiet trees hold.`;
}
const minutes = (ms: number): number => Math.round(ms / MINUTE);
/** What `planCounts` reads: the chats with their duty runs, their live boards and the owners of their open steps. */
export type PlanInputs = Pick<Inputs, "now" | "chats" | "boards" | "ownerActivity" | "waking" | "poolWaiting" | "named"> & {
  /** The boxes of hosts.json that Tailscale reads offline now (`awayHosts`); absent: every box reads online, so a held step counts by its job again. */
  away?: ReadonlySet<string>;
  /** The box each session and chat runs on, by the catalog copy that lists it (`copyHosts`); absent: every one runs on this box. */
  hosts?: ReadonlyMap<string, string>;
  /** Each box Tailscale reads offline (`hostHolds`); absent: no box is held. */
  holds?: ReadonlyMap<string, HostHold>;
  /**
   * The chats a step's wait can name, the :5184 chats among them, with the boards of those the waits name (`linkedAppsBoards`), so a wait on a
   * :5184 chat's open For you todo holds a red metric's fix step as a Prime chat's todo does. Absent: the Prime chats and their boards. On 12-03
   * Prospect feature bro's d1/fleet_ig_killed_pct waited on Crawler guy's t8, a :5184 todo.
   */
  linked?: { chats: readonly NamedChat[]; boards: ReadonlyMap<string, ChatBoard | null> };
};
/**
 * An open step a check-in held on an offline box (`host_held`), or a red duty of a chat that runs there: its chat, step or duty id and the box.
 */
export interface HostHeldStep { chat: PlanInputs["chats"][number]; id: string; host: string;
  /** The held step this one's wait names (`waitHolds`); absent: its own job runs on the box. */
  waitsOn?: string;
  /** The red duty's name when the held item is a duty of a chat on the box; absent: a plan step. */
  duty?: string }
/** A red duty whose missed windowed counts give no `lastEventAt` (`unreadWindows`): d9 reads them as lagging and asks the chat to add the field. */
export interface LaggingDuty { chat: string; duty: string; keys: string[]; line: string }
/** A red duty with no live fix: its chat, id, the missed metrics that owe a fix job (`owedKeys`, none when its run gave no missed key) and d9's line. */
export interface RedDutyNoFix { chat: string; duty: string; keys: string[]; line: string }
/** One chat's open steps that nobody moves (`liveStuck`), with the ids of those its check-in flagged. */
export interface StuckSteps { chat: PlanInputs["chats"][number]; value: number; at: number | undefined; items: string[] }

/**
 * A metric that counts events over a trailing window, like false_reds_24h or repeat_corrections_7d; a share, a ratio or a volume over a window
 * is no count. Nor is a count of things in a state now for longer than an age (`_over_24h`, `_overdue_1d`, `_waiting_24h`): Crawler VP's
 * prod_alerts_over_24h counts alert kinds firing now for over 24 h, which drop out when they stop firing, and on 10-22 d9 asked the chat to add
 * a lastEventAt it cannot have.
 */
export const WINDOW_COUNT = /^(?!.*(?:_pct|_ratio|_p\d\d|_[kmgt]b|_over|_overdue|_waiting)_\d+[mhd]$).*_\d+[mhd]$/;

/**
 * The missed windowed metrics of a duty's newest reading whose precheck gives no `lastEventAt`: the runner cannot tell whether a new event
 * raised them or old events only wait to leave the window. On 10-20 CI and RepoOps' d5 held false_reds_24h at 4 for 8 runs from ci02 reds of
 * 10-19 17:05Z, after their fix went live at 03:28Z, and 11 other red windowed counts in 6 chats gave no lastEventAt either.
 * A metric is windowed when its key reads as a windowed count (`WINDOW_COUNT`) or its precheck names its window (`windowMs`), whatever its
 * name: public-page-scrapers' crawler_shed_min names a 24 h window, and d9 read a red one as a miss owing a fix job.
 */
export function unreadWindows(missed: readonly string[], metrics: DutyRunRecord["metrics"]): string[] {
  // Only a count capped from above waits for old events to leave: a count that must reach a floor, like report_days_7d, misses on too few.
  return missed.filter(key => (WINDOW_COUNT.test(key) || metrics[key]?.windowMs !== undefined) && metrics[key]?.op !== ">=" &&
    metrics[key]?.lastEventAt === undefined);
}

/**
 * The missed metrics of a red duty that still owe a fix job, newest run first in `runs`. Three kinds owe none, as the duty runner reads them.
 * A count over a trailing window with no new event since the run before (`MetricStreak.quietSince`) only waits for old events to leave the
 * window, and the duty job's brief says to start no job for it (`missLine`): frontend bro's d1 restarts_24h read 3 from a 14:07Z stop on 10-19
 * and its d6 repeated_design_notes_24h 14 from a 17:33Z note, and d9 counted both as stuck from 03:29Z to 06:16Z on 10-20. A windowed count
 * with no `lastEventAt` reads as such a lagging window too (`unreadWindows`), and d9's push asks its chat to add the field. A check-in's
 * stuck_steps owes none once none of the steps it flagged is stuck on the live board (`liveStuck`, which stuck_steps_all reads): launch main
 * bro's and CI and RepoOps' check-ins counted at 03:29Z and 03:52Z while stuck_steps_all read 0. Nor does a board metric the live board reads
 * clean (`boardMetricsClean`), the keys `liveClean` holds. Nor does a metric a newer run of any verdict measured on target (`stillMissed`).
 */
export function owedKeys(missed: readonly string[], runs: readonly DutyRunRecord[], liveClean: ReadonlySet<string>): string[] {
  const quiet = new Set(metricStreaks(runs).filter(streak => streak.quietSince !== undefined).map(streak => streak.key));
  const newest = newestReading(runs);
  const unread = new Set(newest ? unreadWindows(missed, effectiveRun(newest).metrics) : []);
  return stillMissed(missed, runs).filter(key => !quiet.has(key) && !unread.has(key) && !liveClean.has(key));
}

/**
 * The check-in run whose stuck_steps reading counts, newest first in `runs`: the newest run that carries one, unless that run was skipped behind a
 * check-in job still at work, with only skipped runs since that job's run. Then the job's run counts, which holds every step it flagged until its
 * after-job measure, as a newest run whose job works does. On 10-27 at 07:03Z d9 read stuck_steps_all 4 from sep launch!!'s 06:49Z skipped run
 * while its 06:33Z check-in job waited 61st of 113 in pi-pool's turn queue; that job steered the steps' jobs at 07:10Z, and its after-job measure
 * at 07:11Z read 0. In 24 of d9's 45 nonzero readings from 10-19 to 10-27, every chat it counted came from such a skipped run.
 */
export function stuckReading(runs: readonly DutyRunRecord[]): DutyRunRecord | undefined {
  const checkIns = runs.filter(entry => entry.duty === CHECK_IN_DUTY_ID);
  const run = checkIns.find(entry => entry.verdict !== "error" && entry.metrics?.stuck_steps !== undefined);
  if (run?.verdict !== "skipped") return run;
  const before = checkIns.slice(checkIns.indexOf(run) + 1).find(entry => entry.verdict !== "skipped");
  return before?.job && (!before.after || before.after.at >= run.at) ? before : run;
}

/**
 * The open steps nobody moves in each chat and the red duties with no live fix, which the Chat system duty (d9) counts as stuck_steps_all and
 * stuck_duties. They moved there from this duty (d7) on 10-19 (owner msg mvfb7zt0). A red duty whose owed metrics' fix steps all wait on an
 * open For you todo (`dutyHold`) waits on the owner and is no red duty here; `ownerHeld` lists each duty with such a metric and its todo.
 */
export function planCounts(input: PlanInputs): { stuck: StuckSteps[]; redDuties: RedDutyNoFix[]; lagging: LaggingDuty[]; hostHeld: HostHeldStep[];
  ownerHeld: { chat: string; duty: string; line: string }[] } {
  const hostHeld: HostHeldStep[] = [];
  // Each chat's newest measured check-in, only while it is under one check-in interval old, read after its job when that job has finished: the
  // check-in job gives an ended job's step a new owner or a close in the same run, so the run's own count is the board before that work. On 10-17
  // VP of CI's 19:36Z run measured 26 and its after-job measure at 20:09Z read 1, and its next run at 20:04Z (skipped behind that job) read 0.
  // On 10-18 d7 at 02:13Z counted frontend bro's p197, whose job had ended, though that chat's check-in job had set a live job on it. A count
  // older than the interval is left out: after no check-in ran from 00:05Z on 10-17, 20 h old counts read as current.
  // A fix step's owner asleep on a board.wake or waiting for its pi-pool slot is live: at 16:33Z on 10-18 d7 flagged Vent's check-in while
  // p8's job vent cutover train had ended its last turn on "pi-pool: this session waits for its slot at 2026-10-18T16:45".
  const live = new Set([...input.waking ?? [], ...input.poolWaiting ?? []]);
  const stuck = input.chats.map(chat => {
    // A chat whose check-in is paused runs no check-in to count from, so its board and step owners are read here (`unmovedSteps`). On 10-24 the
    // owner had paused the check-ins of SEO guy, frontend bro, ops guy and metal-management, and stuck_steps_all read 0 while ops guy's p506
    // named a job unloaded 23 h before with no wake.
    // A step whose owners all run on an offline box waits for that box (`pausedHold`), as a check-in's host_held slice does: at 10:03Z on
    // 10-24 frontend bro's p330 and p332 counted while their jobs sat on the Mac, off Tailscale.
    if (chat.paused) {
      // Its waits read the open todos of the other chats they name (`withLinkedBoards`), wherever those chats run: at 08:19Z on 10-25 SEO guy's
      // p101 waited on "01a15427-145f-751d-ba15-d27b6c30f65f t30", an open todo of sep launch!!, and counted as stuck.
      const own = input.boards?.get(chat.id);
      const board = own ? withLinkedBoards(own, chat.id, input.boards!, input.chats) : own;
      const items = unmovedSteps(board, input.now, chat.everyMs, { activity: input.ownerActivity ?? new Map(), live, named: input.named?.get(chat.id) ?? new Map() },
        { self: chat.id, others: input.boards ?? new Map(), chats: input.chats.map(each => ({ id: each.id, name: each.name })) }).map(item => item.id);
      const held = new Map<string, HostHold>();
      const unmoved: PlanItem[] = [];
      walk(board?.plan ?? [], item => {
        if (!items.includes(item.id)) return;
        unmoved.push(item);
        const hold = pausedHold(item, chat.id, input.named?.get(chat.id), input.hosts, input.holds);
        if (hold) held.set(item.id, hold);
      });
      // A step whose wait names such a held step waits on the same box (`waitHolds`): at 11:25Z on 10-24 frontend bro's p333, whose job
      // ran on us-metal02, counted while it waited for p332 to push its commit from the offline Mac.
      const waits = waitHolds(unmoved, held);
      hostHeld.push(...[...held].map(([id, hold]) => ({ chat, id, host: hold.host })),
        ...[...waits].map(([id, wait]) => ({ chat, id, host: wait.hold.host, waitsOn: wait.on })));
      for (const id of waits.keys()) held.set(id, waits.get(id)!.hold);
      const left = items.filter(id => !held.has(id));
      return { chat, value: left.length, at: input.now, items: left };
    }
    // A run skipped because the job before it still worked measured the board all the same, so it counts when it carries the metric, unless the
    // check-in job it was skipped behind still works or measured after it (`stuckReading`): frontend bro's 23:15:37Z run on 10-18 read 0 stuck
    // steps, while d7 at 00:41Z still took 2 from its 23:13Z run. A skip with no metrics measured nothing.
    const run = stuckReading(chat.runs);
    const after = run?.after?.metrics?.stuck_steps;
    // A check-in whose job still works (it has a job and no after-job measure yet) is the live owner of every step it flagged, so none is stuck
    // until that job ends and its after-job count says what it left: at 06:54Z on 10-18 d7 read 27, 26 of them ops guy's Grafana rule steps
    // that its 06:49Z check-in job was giving jobs, and that chat's after-job measure at 06:55Z read 0.
    const at = run === undefined ? undefined : after ? Math.max(run.at, run.after!.at) : run.at;
    const fresh = at !== undefined && (chat.everyMs === undefined || input.now - at <= chat.everyMs);
    const board = input.boards?.get(chat.id);
    // A step the check-in held on an offline box (`host_held`) waits for that box while it stays offline, and counts as stuck again once
    // the box reads online and its owner has not written since the snapshot, as `liveStuckIds` reads a stuck one.
    const onHost = fresh ? hostHeldSlices(run!.flagged, board) : [];
    const back = onHost.filter(slice => !input.away?.has(slice.host!)).map(slice => slice.item!);
    hostHeld.push(...onHost.filter(slice => input.away?.has(slice.host!)).map(slice => ({ chat, id: slice.item!, host: slice.host! })));
    if (run?.job && !run.after) return { chat, value: 0, at: run.at, items: [] as string[] };
    const read = fresh ? (after ?? run!.metrics.stuck_steps)?.value ?? 0 : 0;
    const value = read > 0 ? liveStuck(read, at!, run!.flagged, board, input.ownerActivity ?? new Map(), input.waking) : 0;
    const returned = back.length ? liveStuckIds(at!, back.map(item => ({ kind: "stuck_steps", excerpt: "", item })), board, input.ownerActivity ?? new Map(), input.waking, true) : [];
    return { chat, value: value + returned.length, at,
      items: [...value > 0 ? liveStuckIds(at!, run!.flagged, board, input.ownerActivity ?? new Map(), input.waking) : [], ...returned] };
  }).filter(entry => entry.value > 0);
  const lagging: LaggingDuty[] = [];
  const linkBoards = input.linked ? new Map([...input.boards ?? [], ...input.linked.boards]) : input.boards ?? new Map();
  const ownerHeld: { chat: string; duty: string; line: string }[] = [];
  const redDuties = input.chats.flatMap(chat => chat.duties.flatMap(duty => {
    // A duty that reads the fleet's share (d9) misses only as the other duties miss, and this count judges each of those on its own line, as
    // `readsTheShare` keeps it out of the share. Counted in, it needed a standing fix step on its own roll-up, which is a zombie step: d9 named
    // itself as a red duty with no live fix in 7 of its 63 detail files from 10-20 16:40Z to 10-23 19:40Z, the last two at 18:41Z and 19:40Z.
    if (duty.metrics && readsTheShare({ metrics: duty.metrics })) return [];
    const own = chat.runs.filter(run => run.duty === duty.id);
    // The duty is judged on its newest reading by the time it was taken (`newestReading`), as the duty runner's push and the fleet's green
    // share judge it, so a skipped run older than another run's after-job measure no longer reads a green duty as red.
    const newest = newestReading(own);
    // A red duty needs a live fix from its first miss (c75: every missed metric gets a live fix job each run). Until 10-20 a duty was left out
    // until 3 missed runs in a row, so at 02:30Z frontend bro d4, metal-management d2, CI and RepoOps d2 and Crawler VP d6 and d8
    // sat red with no fix step and no push. The duty's own run job still at work is left out by the precheck (`withoutWorkingRuns`).
    if (!newest || effectiveRun(newest).verdict !== "missed" || missStreak(own) < 1) return [];
    const unread = unreadWindows(missedKeys(effectiveRun(newest)), effectiveRun(newest).metrics);
    if (unread.length) lagging.push({ chat: chat.id, duty: duty.id, keys: unread, line: `${chat.name}: ${duty.name} misses ${unread.join(" and ")}, ` +
      `${unread.length === 1 ? "a count" : "counts"} over a trailing window with no lastEventAt, so d9 reads ${unread.length === 1 ? "it" : "them"} as a lagging window. ` +
      `Add lastEventAt, the time in ms of the newest event each count counts, to the duty's precheck output, so a count no new event raised reads quiet and a fresh one reads live` });
    const missed = missedKeys(effectiveRun(newest));
    const fresh = chat.everyMs === undefined || input.now - (newest.after?.at ?? newest.at) <= chat.everyMs;
    const board = input.boards?.get(chat.id);
    // A check-in's no_done_line and plan_risks read the board, so the live board answers them now: at 02:25Z on 10-29 d9 owed CI and RepoOps a
    // fix for the no_done_line 1 of its 02:21Z after-job measure while every open goal on its board had a "Done when" line.
    const liveClean = duty.id !== CHECK_IN_DUTY_ID ? new Set<string>() : new Set([...fresh && !stuck.some(entry => entry.chat.id === chat.id) ? ["stuck_steps"] : [],
      ...boardMetricsClean(board)]);
    const owed = owedKeys(missed, own, liveClean);
    if (missed.length && !owed.length) return [];
    // Each owed metric whose open fix step an open For you todo or the owner's own sign-in prompt holds (`dutyHold`) waits on the owner and leaves the line: at 11:25Z on 10-24
    // d9 named d5/owner_fixes, whose p919 waited on t97, beside d5/skills_or_tools_to_fix, the one miss nobody owned.
    const linked = board ? withLinkedBoards(board, chat.id, linkBoards, input.linked?.chats ?? input.chats) : undefined;
    const holds = owed.map(key => ({ key, hold: dutyHold(duty.id, [key], linked) }));
    const waits = holds.filter(entry => entry.hold).map(entry => `${entry.key} waits on the owner (${entry.hold})`).join(", ");
    if (waits) ownerHeld.push({ chat: chat.id, duty: duty.id, line: `${chat.name}: ${duty.name} (${duty.id}) ${waits}, so it owes no fix job` });
    const left = holds.filter(entry => !entry.hold).map(entry => entry.key);
    if (owed.length && !left.length) return [];
    // A red run that names no missed metric is fixed by a live step on any of its metrics.
    const fixed = liveFixKeys(newest, duty.id, board, input.ownerActivity ?? new Map(), live, input.named?.get(chat.id));
    const unfixed = left.filter(key => !fixed.has(key));
    if (left.length ? !unfixed.length : fixed.size > 0) return [];
    // A chat that runs on an offline box gets no duty job and no push until the box answers: from 00:30Z on 10-26 slack green guy's d1 read
    // red on the Mac's chat, every run's start read "the catalog does not list the chat", and d9 counted it as the one stuck duty. It waits for the box as a step whose job runs there does (`host_held`).
    // A duty whose newest run since that reading could not measure because a box it reads is offline waits for that box too (`awayRunHold`).
    const box = input.hosts?.get(chat.id);
    const hold = (box === undefined ? undefined : input.holds?.get(box)) ?? awayRunHold(own, input.holds);
    if (hold) { hostHeld.push({ chat, id: duty.id, host: hold.host, duty: duty.name }); return []; }
    const links = unfixed.map(key => `${duty.id}/${key}`);
    return [{ chat: chat.id, duty: duty.id, keys: unfixed, line: `${chat.name}: ${duty.name} read off target in ${missStreak(own) === 1 ? "its last run" : `its last ${missStreak(own)} runs`}, and no open step linked to it ` +
      `(duty field ${links.length ? links.join(" or ") : `${duty.id}/<metricKey>`}) has a live owner now${waits ? `, while ${waits}` : ""}` }];
  }));
  return { stuck, redDuties, lagging, hostHeld, ownerHeld };
}

/**
 * The hold of a red duty whose newest non-skipped run, newer than its newest reading, recorded no measure because it reads a box Tailscale reads
 * offline now (`DutyRunRecord.hostAway`, or its after-job measure's); undefined otherwise. Such a red waits on that box as a held step does, and
 * counts as stuck again once the box answers. On 11-30 metal-management's d1 tool_rows_off read 1 at 10:45Z, the box's claude was fixed and its
 * fix step p290 closed, and every d1 run from 13:00Z read `verdict: error` with hostAway mac, so the 21:40Z d9 run counted it as the one stuck duty.
 */
export function awayRunHold(runs: readonly DutyRunRecord[], holds: ReadonlyMap<string, HostHold> | undefined): HostHold | undefined {
  const reading = newestReading(runs);
  const readAt = reading ? reading.after?.at ?? reading.at : -Infinity;
  const newest = runs.filter(run => run.verdict !== "skipped").reduce<DutyRunRecord | undefined>((best, run) => !best || run.at > best.at ? run : best, undefined);
  const box = newest && newest.at > readAt ? newest.after?.hostAway ?? newest.hostAway : undefined;
  return box === undefined ? undefined : holds?.get(box);
}

/**
 * The hold on a paused chat's step whose owners (`stepSessions`) all run on a box in `holds`, or, with no owner, whose chat does. A session no
 * catalog copy lists runs on its chat's box: frontend bro's p332 named 01a164b0, which the Mac's copy no longer listed on 10-24.
 */
export function pausedHold(item: { sessionId?: string; job?: string }, chat: string, named: ReadonlyMap<string, readonly string[]> | undefined,
  hosts: ReadonlyMap<string, string> | undefined, holds: ReadonlyMap<string, HostHold> | undefined): HostHold | undefined {
  if (!hosts || !holds?.size) return undefined;
  const sessions = stepSessions(item, named ?? new Map());
  const boxes = (sessions.length ? sessions : [chat]).map(session => hosts.get(session) ?? hosts.get(chat));
  return boxes.every(box => box !== undefined && holds.has(box)) ? holds.get(boxes[0]!) : undefined;
}

/**
 * The box of each session and chat in the boxes' catalog copies (`catalogCopyFiles`), this box's copy first, so a session both list runs here.
 * `self` names this box.
 */
export function copyHosts(copies: readonly { host: string | null; rows: readonly { sessionId?: string }[] }[], self: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const copy of [...copies].sort((a, b) => Number(a.host !== null) - Number(b.host !== null))) {
    for (const row of copy.rows) if (row.sessionId && !out.has(row.sessionId)) out.set(row.sessionId, copy.host ?? self);
  }
  return out;
}

/** The box of each session and chat in every box's catalog copy and mirror (`copyHosts`), as the Chat system duty reads it; `self` names this box. */
export async function sessionHosts(dataDir: string, self: string, copies?: readonly { host: string | null; text: string }[]): Promise<Map<string, string>> {
  const parsed = (copies ?? await catalogCopyFiles(dataDir)).map(copy => {
    try { return { host: copy.host, rows: (JSON.parse(copy.text) as { rows?: { sessionId?: string }[] }).rows ?? [] }; } catch { return { host: copy.host, rows: [] }; }
  });
  return copyHosts([...parsed, ...await mirroredSessions()], self);
}

/**
 * Each other box's sessions whose files or job folders this box keeps copies of (`mirrorPath` in src/host-catalogs.ts), as a copy with that box's
 * name, for `copyHosts` to read after the catalog copies. The chat service prunes them after each full list, so only a box that listed the session
 * leaves one. At 08:25Z on 10-25 the Mac's catalog copy held 2 test fixture rows, so d9 placed none of frontend bro's, ops guy's and SEO guy's steps
 * on the offline Mac and read stuck_steps_all 5, while this box still kept the copy of frontend bro's chat file.
 */
export async function mirroredSessions(dir = join(homedir(), ".cache/sieun-pi/hosts")): Promise<{ host: string; rows: { sessionId: string }[] }[]> {
  const hosts = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name);
  return Promise.all(hosts.map(async host => {
    const ids = new Set<string>();
    for (const path of await readdir(join(dir, host), { recursive: true }).catch(() => [] as string[])) {
      const name = basename(path).replace(/\.jsonl$/, "");
      if (SESSION_ID.test(name)) ids.add(name);
    }
    return { host, rows: [...ids].map(sessionId => ({ sessionId })) };
  }));
}

/** The `host_held` slices of a check-in snapshot whose step is still open on the live board, each once. */
export function hostHeldSlices(flagged: readonly FlaggedSlice[] | undefined, board: ChatBoard | null | undefined): FlaggedSlice[] {
  const open = new Set<string>();
  walk(board?.plan ?? [], item => { if (OPEN.has(item.status)) open.add(item.id); });
  const seen = new Set<string>();
  return (flagged ?? []).filter(slice => {
    if (slice.kind !== "host_held" || !slice.item || !slice.host || seen.has(slice.item) || (board && !open.has(slice.item))) return false;
    seen.add(slice.item);
    return true;
  });
}

/** Minute starts, oldest first, as runs of whole minutes: "15:40Z to 16:09Z, 16:12Z". */
const spans = (starts: readonly number[]): string => {
  const runs: [number, number][] = [];
  for (const at of starts) { const last = runs.at(-1); if (last && at - last[1] === MINUTE) last[1] = at; else runs.push([at, at]); }
  return runs.map(([from, to]) => from === to ? clock(from) : `${clock(from)} to ${clock(to)}`).join(", ");
};

/**
 * A hung worker's faults named by the tree this box's watch lines list for its pid, with how far it grew, since the supervisor's line names
 * only the worker id (src/daemon-faults.ts `readWorkerHangs`).
 */
export function nameHungWorkers(faults: readonly DaemonFault[], watch: readonly WatchLine[]): DaemonFault[] {
  return faults.map(fault => {
    if (fault.pid === undefined) return fault;
    const hungAt = Math.min(...faults.filter(other => other.pid === fault.pid).map(other => other.at));
    const seen = watch.flatMap(line => (line.byWorker ?? []).filter(worker => worker.pid === fault.pid).map(worker => ({ at: Date.parse(line.at), worker })));
    if (!seen.length) return fault;
    const before = seen.findLast(entry => entry.at <= hungAt)?.worker.gb, most = Math.max(...seen.map(entry => entry.worker.gb));
    const grew = before !== undefined && most > before ? `, after it grew from ${before} to ${most} GB` : "";
    return { ...fault, title: seen.at(-1)!.worker.tree, what: fault.what + grew };
  });
}

/**
 * Whether the call failed on the chat service's own Tailscale read of its box (src/host-catalogs.ts `away`), so it never dialed the box. The
 * service keeps a box read offline for MAX_BACKOFF_MS (src/host-reach.ts), so such a call can land in the first minute the watch reads the box
 * online: at 00:20:10.042Z on 10-27 two resumes of Mac chats failed with "mac is offline (Tailscale last seen 0 min ago)", 0.55 s before the
 * service read the Mac back, and d7 counted 00:20Z dirty; 14:27Z on 10-26 was the same.
 */
export function failedOffline(fault: DaemonFault): boolean {
  return fault.what.includes(`${fault.host} is offline (Tailscale last seen `);
}

/** A daemon call that lost its link to the box, in `faultReason`'s words, as against one the box's daemon answered late or refused. */
const LOST_LINK = /the daemon connection closed|the handshake timed out|the daemon did not connect|Prime Agent daemon is not connected/;

/** How the watch read `box` in the minute from `from`, with the line that read it. */
function viewIn(watch: readonly WatchLine[], box: string, from: number): { line: WatchLine; view: HostView } | undefined {
  const line = watch.findLast(entry => { const at = Date.parse(entry.at); return at >= from && at < from + MINUTE; });
  const view = line && hostViews(line).find(candidate => candidate.name === box);
  return line && view ? { line, view } : undefined;
}

/**
 * Whether `box` counts offline in the minute from `from`, the way `measure` reads each box: Tailscale's read, a flap, a dropped link, a dark
 * uplink or a flat battery.
 */
function offlineIn(watch: readonly WatchLine[], box: string, from: number, calls: readonly HostCall[]): boolean {
  const read = viewIn(watch, box, from);
  return !!read && (!!read.view.offline || flapped(watch, read.view, from) || droppedLink(calls, read.view, from) || !!read.line.uplinkDark || !!flatBattery(read.view.usable));
}

/**
 * A box unreached, unread at a stop or answered with no reading next to Tailscale's offline read (`offlineAround`). At 20:43:30Z on 11-03 the
 * Mac's relay answered with usable null and no error between offline reads at 20:42Z and a timeout at 20:44Z, two calls lost their link to it,
 * and d7 counted 20:43Z dirty, 27 of 30 clean; it was the only such read in the Mac's 24,300 from 10-18 to 11-04.
 */
const flapped = (watch: readonly WatchLine[], view: HostView, from: number): boolean => !view.offline && !view.usable &&
  (UNREACHED.test(view.error ?? "") || view.error === UNREAD_AT_STOP || !view.error) && offlineAround(watch, view.name, from, from + MINUTE);

/** A daemon call the chat service made to another box through its bridge socket (src/prime-calls.ts `PrimeCall`), stamped when it ended. */
export interface HostCall { at: number; host: string; method: string; outcome: PrimeCallOutcome }

const OUTCOMES: ReadonlySet<string> = new Set<PrimeCallOutcome>(["ok", "refused", "timeout", "closed", "error"]);
const isOutcome = (value: unknown): value is PrimeCallOutcome => typeof value === "string" && OUTCOMES.has(value);

/** The calls to other boxes that ended at or after `since`, from the lines of the chat service's prime-calls.jsonl. */
export function readHostCalls(lines: readonly string[], since: number): HostCall[] {
  return lines.flatMap(text => {
    if (!text.includes('"host":')) return [];
    let call: Partial<Record<keyof PrimeCall, unknown>>;
    try { call = JSON.parse(text) as Partial<Record<keyof PrimeCall, unknown>>; } catch { return []; }
    const at = typeof call.ts === "string" ? Date.parse(call.ts) : NaN;
    return typeof call.host === "string" && typeof call.method === "string" && isOutcome(call.outcome) && at >= since
      ? [{ at, host: call.host, method: call.method, outcome: call.outcome }] : [];
  });
}

/**
 * About 6 h of prime-calls.jsonl at its busiest hour from 11-12 to 11-20 (630 KB, 11-13 13Z), so the window's calls are always in the tail.
 */
const PRIME_CALLS_TAIL_BYTES = 4_000_000;

/** A call that never reached the box's daemon: its handshake timed out, or the bridge socket was closed or not connected. */
const lostLinkCall = (call: HostCall): boolean => call.outcome === "closed" || (call.method === "hello" && call.outcome === "timeout");

/**
 * Whether the relay could not reach the box in the minute from `from`, and every daemon call to it that minute lost its link (`lostLinkCall`),
 * none answered. Two separate paths to the box failed together, so the link to the box was down and it counts offline that minute. At 07:16:30Z
 * on 11-20 the relay read the Mac "fetch failed" between usable reads at 07:15:30Z and 07:17:30Z (8% on battery), 14 handshakes to it timed out
 * from 07:15:54Z to 07:16:52Z, 12 of them in 07:16Z, and a detach found it not connected, and Tailscale did not read it offline until 07:21Z, so d7 counted 07:16Z
 * unknown, 29 of 30 clean. A minute whose relay failed while a daemon call to the box answered is a relay fault and stays unknown.
 */
function droppedLink(calls: readonly HostCall[], view: HostView, from: number): boolean {
  if (view.offline || view.usable || !UNREACHED.test(view.error ?? "")) return false;
  const here = calls.filter(call => call.host === view.name && call.at >= from && call.at < from + MINUTE);
  return here.length > 0 && here.every(lostLinkCall);
}

/**
 * Whether the call lost its link to a box that read usable in the call's minute and counts offline the next minute, so the box was falling
 * asleep under it. A minute the relay could not read is `offlineAround`'s to judge, within its OFFLINE_LAG_READS. At 20:34:18Z on 11-03
 * the service read the Mac back after 8 min offline, the watch read it usable at 20:34:30Z, and at 20:34:48Z the wake and pin of 01a11b0b and
 * the background full list answered "Connection to the Prime Agent daemon closed"; from 20:34:56Z the relay did not answer in 10 s, the watch
 * read "fetch failed" at 20:35:30Z and offline from 20:36:30Z, and d7 counted 20:34Z dirty, 29 of 30 clean. A lost link to a box that reads
 * online the next minute stays a fault.
 */
export function failedAsleep(watch: readonly WatchLine[], fault: DaemonFault, calls: readonly HostCall[]): boolean {
  const from = Math.floor(fault.at / MINUTE) * MINUTE;
  return LOST_LINK.test(fault.what) && !!viewIn(watch, fault.host, from)?.view.usable && offlineIn(watch, fault.host, from + MINUTE, calls);
}

/** Whether a watch read of a box is final on its own, with no later line to wait for: `flapped` and `droppedLink` judge only the others. */
const settled = (view: HostView): boolean => !!view.offline || !!view.usable || (!!view.error && !UNREACHED.test(view.error) && view.error !== UNREAD_AT_STOP);

/** How far back `windowEnd` may end measure's window: a minute's read can wait on the next line and OFFLINE_LAG_READS unreached lines past it. */
export const WINDOW_LAG_MIN = 1 + OFFLINE_LAG_READS;

/**
 * Where measure's window ends: the latest minute start, at most WINDOW_LAG_MIN before now's, whose watch line reads every box `settled`, so
 * the window's last minute is judged on the lines after it; else WINDOW_LAG_MIN back. The watch writes a minute's line at its middle, up to a
 * minute late. d7's run at 18:26:29Z on 11-26 had no 18:26Z line yet, a detach and a list to the Mac lost their link at 18:25:57Z after it
 * read usable at 18:25:30Z, and `failedAsleep` found no next minute and counted 18:25Z dirty, 29 of 30; the watch read the Mac unreached at
 * 18:26:30Z and offline at 18:27:30Z, and a rerun at 18:28Z read 30 of 30.
 */
export function windowEnd(watch: readonly WatchLine[], now: number): number {
  const latest = Math.floor(now / MINUTE) * MINUTE;
  for (let end = latest; end > latest - WINDOW_LAG_MIN * MINUTE; end -= MINUTE) {
    const line = watch.findLast(entry => { const at = Date.parse(entry.at); return at >= end && at < end + MINUTE; });
    if (line && (line.uplinkDark || hostViews(line).every(settled))) return end;
  }
  return latest - WINDOW_LAG_MIN * MINUTE;
}

/**
 * Whether the call began in a minute its box counted offline and ended within SLOW_MS after the last such minute, so it waited for the box
 * to come back. The service stamps a worker start when it begins and logs it when it ends: at 00:51:31Z on 11-04 a resume of 01a11b0b went
 * to the Mac, which Tailscale read offline 00:43Z to 01:05Z, and it answered in 893.6 s at 01:06:25Z, 25 s after the Mac read back; at
 * 01:10:24Z a get_state to the Mac timed out after 30 s, begun in the offline minute 01:09Z. d7 counted both minutes dirty, 26 of 30 clean.
 */
export function waitedOffline(watch: readonly WatchLine[], fault: DaemonFault, calls: readonly HostCall[]): boolean {
  if (fault.from === undefined) return false;
  for (let minute = Math.floor(fault.at / MINUTE) * MINUTE; minute >= Math.floor(fault.from / MINUTE) * MINUTE; minute -= MINUTE)
    if (offlineIn(watch, fault.host, minute, calls)) return fault.at - (minute + MINUTE) <= SLOW_MS;
  return false;
}

/**
 * How long after the chat service starts listening its slow read or loop stall is the start's own work, which d7 books on the harness side and
 * names, still dirty (c172). From 11-02 00:00Z to 11-03 07:40Z, 7 of us-metal02's 37 chat starts were followed by a dirty minute, each 5 to 62 s
 * after the start. At 18:59Z on 11-03 the loop stalled 1.2 s 10 s after a start whose CPU profile spent 9.5 s in fileOrigin and 4.0 s in
 * scanFirst, because systemd had killed the last run's stop and its saved heads were gone; the line had no cpuCores, and d7 read no cause.
 */
export const CHAT_START_MS = 90_000;
const CHAT_LISTENING = /^(\S+Z) serve: listening /;

/** When this box's chat service started listening, from service.log's lines. */
export function readChatStarts(lines: readonly string[]): number[] {
  return lines.flatMap(line => { const at = Date.parse(CHAT_LISTENING.exec(line)?.[1] ?? ""); return Number.isFinite(at) ? [at] : []; });
}

/** The swap ceiling d7 holds the owner's Mac to (goal p1616, c110): over it, idle browser tabs and agents have pushed the Mac out of memory. */
export const SWAP_GB_MAX = 15;

/** The largest swap each remote box read in a watch line of the window and the minute of that line; a box with no reading has no entry. */
export function swapPeaks(watch: readonly WatchLine[], from: number, to: number): Map<string, { gb: number; at: number }> {
  const peaks = new Map<string, { gb: number; at: number }>();
  for (const line of watch) {
    const at = Date.parse(line.at);
    if (!(at >= from && at < to)) continue;
    for (const view of hostViews(line)) {
      if (view.swapGb === undefined || (peaks.get(view.name)?.gb ?? -1) >= view.swapGb) continue;
      peaks.set(view.name, { gb: Math.round(view.swapGb * 100) / 100, at });
    }
  }
  return peaks;
}

export function measure(input: Inputs): PrecheckOutput {
  const { now } = input;
  // A call that failed inside a supported Prime update restart on its box met the update's planned stop, not a harness fault: at 20:10:21Z on
  // 10-25 the crc.1 update's prepare made an open answer "Active session 680443071bdf is recovering; retry shortly", and two outbox sends the
  // new supervisor took 30 s to answer while it restored 42 sessions landed on their first try at 20:10:53Z. A crash or hang in it stays Prime's.
  const updates = input.primeUpdates ?? [];
  // A call that began inside the span and ended after it waited on the same restart: at 15:53:43Z on 11-08 an outbox send the new supervisor
  // took 30 s to answer timed out, 16 s after the coordinator's last write at 15:53:27Z, while that supervisor still answered cron_list in 41 s.
  const updateOf = (fault: DaemonFault) => fault.prime ? undefined : updates.find(update => update.host === fault.host && fault.at >= update.from && (fault.from ?? fault.at) <= update.to);
  const allFaults = nameHungWorkers(input.daemonFaults ?? [], input.watch);
  const primeHost = input.prime?.host;
  const primeEvents = (input.prime?.events ?? []).filter(event => !updates.some(update => update.host === primeHost && event.from <= update.to && event.to >= update.from));
  const daemonFaults = allFaults.filter(fault => !updateOf(fault));
  const updateFaults = allFaults.filter(fault => updateOf(fault));
  // The 30 whole wall-clock minutes before `windowEnd` (main's `windowEnd`, else now's minute), each read by the watch line in it; the watch
  // samples at each minute's middle (`nextSampleAt`).
  const start = (input.windowEnd ?? Math.floor(now / MINUTE) * MINUTE) - WINDOW_MS;
  const flagged: FlaggedSlice[] = [];
  // A cut job whose continue pi-pool holds waits for its tree's accounts to serve again, the cell wait below: at 00:44Z on 10-20 dead-ts of CI
  // and RepoOps, cut on a provider error at 23:31Z with pi-pool holding its tree to 01:16Z, made all 30 minutes dirty while every box read usable.
  const poolCut = (input.cut ?? []).filter(job => input.poolHeldJobs?.has(job.session) && (job.resumedAt ?? now) - heldFrom(job) > HOLD_MS && (job.resumedAt ?? now) >= start);
  const cutWaiting = (input.cut ?? []).filter(job => !poolCut.includes(job));
  const queueHolds: Hold[] = [
    ...input.log.holds,
    ...cutWaiting.map(job => ({ what: `cut job ${job.name} (${job.session})`, from: heldFrom(job), to: job.resumedAt ?? now })),
  ].filter(hold => hold.to - hold.from > HOLD_MS && hold.to >= start);
  const poolHeld = (input.pool ?? []).filter(hold => hold.to - hold.from > HOLD_MS && hold.to >= start);
  // A hold that only waited for a cell is pi-pool's R4 pace at work with no slot free, like a turn its tree's cap holds (`freeSlotWait`): it
  // counts in cell_holds_30 and cell_wait_min_30, and leaves the minute clean. At 17:37Z on 10-18, after pi-pool 42884712, 26 minutes read
  // dirty from low trees whose every refusal waited for a krenerd77 or claude11 cell while higher trees took them. It stays out of
  // queue_holds_30: the owner answered t73 on 10-19 "wait for the limits to reset" for these waits on a short fleet, and at 14:52Z 10 holds
  // there were all cell waits (8 of them his duty fix subagents started at once on claude-virev4 and claude-virev5), with no slot free.
  const poolAt = (from: number, to: number, cell: boolean): PoolHold | undefined => poolHeld.find(hold => hold.cell === cell && hold.from + HOLD_MS < to && hold.to >= from);
  const cutHeld = cutWaiting.filter(job => job.resumedAt === undefined && now - heldFrom(job) > HOLD_MS);
  const heldAt = (at: number): boolean => queueHolds.some(hold => hold.from + HOLD_MS <= at && hold.to >= at - MINUTE);
  // Each box is judged on its own reading. A box with no reading that minute (a stale feed, a relay that did not answer, no line at all) is
  // unknown, never clean or dirty: a minute is dirty when a box read unusable or a hold or free-slot queue happened, else unknown when any box
  // went unread, else clean. From 04:22:55Z on 10-18 the box's lines carried usable: null, and the old loop counted each as dirty.
  // A box Tailscale read offline is offline that minute, neither unknown nor dirty, and the daemon calls that minute to it are left out, so a
  // minute is clean when every box that is online is clean. From about 14:00Z on 10-18 the MacBook Pro slept with its lid closed, and its
  // outbox handshake timeouts made every minute a daemon fault while us-metal02 read usable in all of them. A line whose box read both its
  // gateways down (`uplinkDark`, src/uplink-dark.ts) had no network, so every box in it is offline that minute: from 14:28Z to 14:42Z on 10-27
  // the provider dropped both of us-metal02's address blocks, its Tailscale still read the Mac online, and d7 counted 8 minutes dirty from
  // handshake timeouts to the Mac. A Mac on a flat battery (`flatBattery`) is offline that minute too.
  const offlineMin = new Map<string, number[]>();
  let offlineAny = 0, offlineFaults = 0;
  const flappedMin: string[] = [];
  const droppedMin: string[] = [];
  const hostCalls = input.hostCalls ?? [];
  const asleepMin: string[] = [];
  const flatMin: string[] = [];
  const darkMin: number[] = [];
  let clean = 0, usable = 0, fed = 0, unwatched = 0, unknownMin = 0, held = 0, freeSlot = 0, cellWait = 0, harness = 0, rigMin = 0, busyMin = 0, ciMin = 0, other = 0, unattributed = 0, daemonFail = 0, primeMin = 0, primeStallMin = 0, slowRenameMin = 0, hungMin = 0;
  const faultName = chatNamer(input.chats, input.named, input.listed);
  const rigOwner = rigOwners(input.chats, input.named, input.listed);
  const rigHeld = new Map<string, HeldRig & { at: number[]; box: string }>();
  const slotWaits = (input.slotWaits ?? []).filter(wait => wait.fault.at >= start && wait.fault.at < start + WINDOW_MS);
  const side = sideOf(input.watch);
  const ciAt = ciWords(input.watch);
  const jumpAt = jumpWords(input.watch, rigOwner);
  const swapFell = swapFellAt(input.watch);
  const holdersAt = holderWords(input.day ?? input.watch, rigOwner);
  const stormAt = stormWords(input.watch, faultName);
  const dirty: string[] = [];
  const busy: string[] = [];
  const unknownLines: string[] = [];
  const perHost = new Map<string, { usable: number; unusable: number; unknown: number; offline: number; late: number }>();
  const hostCount = (name: string) => { const known = perHost.get(name) ?? { usable: 0, unusable: 0, unknown: 0, offline: 0, late: 0 }; perHost.set(name, known); return known; };
  let uncleanUntil: number | undefined;
  for (let minute = 0; minute < 30; minute++) {
    const from = start + minute * MINUTE, to = from + MINUTE;
    const line = input.watch.findLast(entry => { const at = Date.parse(entry.at); return at >= from && at < to; });
    const why: string[] = [];
    const unknown: string[] = [];
    const sides = new Set<MinuteSide>();
    let rigged = false;
    const offline = new Set<string>();
    // A swap storm on a box the minute read usable, named once the minute is dirty for another cause, such as a Prime stall it caused.
    const storms: string[] = [];
    if (line?.uplinkDark) darkMin.push(from);
    if (!line) { unwatched++; unknown.push("no watch line"); }
    else for (const seen of hostViews(line)) {
      const late = seen.usable || seen.offline ? null : lateReading(input.watch, seen.name, from, to);
      const view: HostView = late ? { ...seen, usable: late } : seen;
      const count = hostCount(view.name);
      if (late) count.late++;
      const flap = flapped(input.watch, view, from);
      const flat = flatBattery(view.usable);
      const dropped = !flap && droppedLink(hostCalls, view, from);
      if (view.offline || flap || dropped || line.uplinkDark || flat) {
        count.offline++; offline.add(view.name); offlineMin.set(view.name, [...offlineMin.get(view.name) ?? [], from]);
        if (flap) flappedMin.push(`${clock(from)} ${view.name}`);
        else if (dropped) droppedMin.push(`${clock(from)} ${view.name}`);
        else if (flat && !view.offline && !line.uplinkDark) flatMin.push(`${clock(from)} ${view.name} at ${flat.pct}%`);
        continue;
      }
      if (!view.usable && view.error === UNREAD_AT_STOP && usableAround(input.watch, view.name, from, to)) { count.usable++; continue; }
      if (!view.usable) { count.unknown++; unknown.push(view.error ? `${view.name} unread (${view.error.slice(0, 80)})` : `${view.name} no reading`); continue; }
      const found = unusable(view.usable, swapFell(line, view));
      const own = view.name === lineHost(line);
      const slow = found.includes("cpu")
        ? harnessSlow({ box: view.name, own, latency: line.chat, from, to, misses: input.workerMisses ?? [], faults: daemonFaults }) : [];
      // A CPU miss the harness stayed fast through is real job work on a busy box, a detail line and no fault (harness-slow.ts).
      const miss = found.filter(kind => kind !== "cpu" || slow.length > 0);
      if (found.includes("cpu") && !slow.length) {
        busyMin++;
        const runnable = isLinuxReading(view.usable) ? ` at ${view.usable.runnablePerCore} runnable a core` : "";
        busy.push(`${clock(from)} ${view.name} busy${runnable}${rigWords(view, faultName).replace(/^; /, ", ")}`);
      }
      if (!miss.length) {
        count.usable++;
        const storm = stormAt(line, view);
        if (storm) storms.push(`${view.name} read${storm.replace(/^; a/, " a")}`);
        continue;
      }
      count.unusable++;
      // A slow read or loop stall of the chat service is the harness's own code, whoever used the most cores: at 20:32Z on 10-24
      // api/threads/<id>/agents took 2.8 s waiting for a projection at 1.09 runnable a core, and the minute went to the apps' side for their
      // 21.99 cores to the harness's 20.12; at 02:44Z on 10-30 a 975 ms major GC stalled the loop 1.3 s and went there too.
      // The flag still names CI's cores when CI led a minute booked to the harness: at 22:38Z on 11-02 a 1.5 s chat read went to the harness
      // with CI at 41.23 cores against its 28.94, the flag named only the harness, and the check-in read the stall as one at a low load.
      // The same holds within CHAT_START_MS of the chat's own start, whose work the line's stall or read waited on.
      const lineAt = Date.parse(line.at);
      const started = own && slow.some(words => words.startsWith("the chat")) ? (input.chatStarts ?? []).findLast(at => at <= lineAt && lineAt - at <= CHAT_START_MS) : undefined;
      const startWords = started === undefined ? "" : `, ${Math.round((lineAt - started) / 1000)} s after the chat started at ${new Date(started).toISOString().slice(11, 19)}Z`;
      // A CPU minute whose only slowness is the Prime supervisor's, timed-out sends or wakes and unanswered worker polls, is the harness's too:
      // from 15:09Z to 15:19Z on 11-13 the supervisor held send_message 30 s and more behind a herd of `prime-agent list --all --json` reads,
      // and d7 booked those minutes on CI's side for its 35 to 47 of 80 cores, a level that read clean for most of that afternoon.
      const daemonOnly = miss.every(kind => kind === "cpu") && slow.length > 0 && slow.every(words => !words.startsWith("the chat"));
      const led = side(line, view);
      // A chat stall spent blocked off CPU is a kernel wait in the chat's own call, unless the box was in a memory stall (`blockedChat`).
      const blocked = blockedChat(own, line.chat) !== undefined && !memoryStalled(view.usable);
      const read = found.includes("cpu") && (slowChat(own, line.chat) || blocked || started !== undefined || daemonOnly) ? "harness" : led;
      why.push(`${view.name} unusable (${miss.join(", ")}${slow.length ? `: ${slow.join(", ")}` : ""}${startWords}${memoryWords(view)}${stormAt(line, view)}${jumpAt(line, view)}${holdersAt(line, view)}${led === "ci" ? ciAt(line, view) : ""}${rigWords(view, faultName)}${jobRigWords(view, rigOwner)}${rigsLead(view) ? kernelRigWords(view) : ""})`);
      sides.add(read);
      if (read === "harness" && rigsLead(view)) {
        rigged = true;
        const top = heldRig(view, rigOwner);
        if (top) {
          const held = rigHeld.get(top.key) ?? { ...top, at: [], box: view.name };
          held.at.push(from);
          if (top.gb > held.gb) Object.assign(held, { ...top, box: view.name });
          rigHeld.set(top.key, held);
        }
      }
    }
    if (line && !unknown.length) { fed++; if (!sides.size) usable++; }
    if (sides.has("harness")) { harness++; if (rigged) rigMin++; }
    else if (sides.has("unknown")) unattributed++;
    else if (sides.has("ci")) ciMin++;
    else if (sides.size) other++;
    if (heldAt(to)) { held++; why.push("a start, wake or parked job held over 10 min"); }
    const waited = line && freeSlotWait(line);
    const parked = poolAt(from, to, false);
    if (waited || parked) freeSlot++;
    if (poolAt(from, to, true) || poolCut.some(job => heldFrom(job) + HOLD_MS < to && (job.resumedAt ?? now) >= from)) cellWait++;
    if (waited) why.push(`a turn of ${waited.tree} queued ${waited.oldestWaitS} s with free slots (${line.queue!.slots} of ${line.queue!.workingMax} in use, its tree at ${waited.slots} of ${line.queue!.treeWorkingMax})`);
    if (parked) why.push(`pi-pool refused ${parked.session.slice(0, 8)} for over 10 min while ${parked.room.join(", ")} took its class`);
    if (offline.size) offlineAny++;
    const minuteFaults = daemonFaults.filter(fault => fault.at >= from && fault.at < to);
    const asleep = minuteFaults.filter(fault => !offline.has(fault.host) && failedAsleep(input.watch, fault, hostCalls));
    for (const host of new Set(asleep.map(fault => fault.host))) asleepMin.push(`${clock(from)} ${host}`);
    const faults = minuteFaults.filter(fault => !offline.has(fault.host) && !failedOffline(fault) && !asleep.includes(fault) && !waitedOffline(input.watch, fault, hostCalls));
    offlineFaults += minuteFaults.length - faults.length;
    if (faults.length) {
      daemonFail++;
      const prime = [...new Set(faults.flatMap(fault => fault.prime ? [fault.prime] : []))];
      if (prime.length) primeMin++;
      why.push(`${prime.length ? `a Prime fault, ${prime.join(" and ")}: ` : ""}daemon calls failed or ran over ${SLOW_MS / 1000} s for ${faultWords(faults, faultName)}`);
    }
    // A Prime stall of 5 s or more, a rename over 1 s or a hung tool call is felt in the chat, so its minute is dirty (owner c133: one headline
    // read the way he checks by hand). Until 11-04 they were the separate metrics worker_stalls_24h, rename_p90_6h and hung_calls.
    const primeHere = primeHost !== undefined && !offline.has(primeHost) ? primeEvents.filter(event => event.from < to && event.to >= from) : [];
    if (primeHere.length) {
      if (primeHere.some(event => event.kind === "stall")) primeStallMin++;
      if (primeHere.some(event => event.kind === "rename")) slowRenameMin++;
      why.push(`${primeHost} ${primeWords(primeHere)}`);
    }
    const hungHere = line?.hung ?? [];
    if (hungHere.length) {
      hungMin++;
      why.push(`${hungHere.length} tool call${hungHere.length === 1 ? "" : "s"} hung (${hungHere.slice(0, 3).map(call => `${call.name} ${call.silentMin} min`).join(", ")}${hungHere.length > 3 ? ` and ${hungHere.length - 3} more` : ""})`);
    }
    if (why.length) why.push(...storms);
    if (why.length) dirty.push(`${clock(from)} ${why.join(", ")}`);
    else if (unknown.length) { unknownMin++; unknownLines.push(`${clock(from)} ${unknown.join(", ")}`); }
    else clean++;
    if (why.length || unknown.length) uncleanUntil = to;
  }
  const inWindow = updates.filter(update => update.to >= start && update.from < start + WINDOW_MS);
  const updateMin = Array.from({ length: 30 }, (_, minute) => start + minute * MINUTE)
    .filter(from => inWindow.some(update => update.from < from + MINUTE && update.to >= from)).length;
  if (inWindow.length) flagged.push({ kind: "prime_update", excerpt: inWindow.map(update => {
    const left = updateFaults.filter(fault => updateOf(fault) === update);
    return `Prime update ${update.requestId} restarted the ${update.host} daemon from ${clock(update.from)} to ${clock(update.to)}; ` +
      `${left.length} daemon call${left.length === 1 ? "" : "s"} that failed or ran over ${SLOW_MS / 1000} s inside it count as planned maintenance, not dirty` +
      (left.length ? ` (${faultWords(left, faultName)})` : "");
  }).join("; ") });
  const { stuck, redDuties } = planCounts(input);
  const quietMs = input.quietMs ?? QUIET_MINUTES * MINUTE;
  const allQuiet = quietReadings(input.watch, start, start + WINDOW_MS + MINUTE, quietMs);
  const starts = input.daemonStarts ?? [];
  const quiet = allQuiet.filter(reading => !settling(starts, reading.host, reading.at));
  // A box whose every quiet minute fell in its settle window has no reading, so the worst box is unknown and the headline gives none.
  const settlingHosts = [...new Set(allQuiet.map(reading => reading.host))].filter(host => !quiet.some(reading => reading.host === host));
  const worst = quiet.reduce<QuietReading | undefined>((top, reading) => !top || reading.gb >= top.gb ? reading : top, undefined);
  const worstByHost = new Map<string, QuietReading>();
  for (const reading of quiet) if ((worstByHost.get(reading.host)?.gb ?? -1) <= reading.gb) worstByHost.set(reading.host, reading);
  const latest = input.watch.findLast(line => Date.parse(line.at) > start);
  const oversize = oversized(latest, input.day ?? []);
  const browsers = testBrowsers(latest);
  const pm2 = idlePm2(latest, now);
  const lingered = lingering(latest);
  const lingerCount = lingered.reduce((sum, box) => sum + box.sessions.length, 0);
  const strays = strayServers(input.watch, start, start + WINDOW_MS + MINUTE);
  const hung = hungNow(input.watch, start);
  // Each idle unload sweep (every 60 s) finishes an open handoff (src/idle-unload.ts `resumeUnloaded`), so one still open a whole window later is stuck.
  const stuckHandoffs = (input.openHandoffs ?? []).filter(entry => entry.at < now - WINDOW_MS);
  // The owner's t86 answer on 10-21, "just make it work smooth": a chat head run a job run passed in the turn queue that waited over HEAD_WAIT_S,
  // and a parked tree passed by a later tree of its priority or lower for over HOLD_MS, are holds too. A head that waited with every slot busy and
  // no job run started ahead of it waited for the box's slot count, the owner's number, like a cell wait: from 02:19Z to 03:31Z on 10-22, 11
  // of 688 head runs waited over 30 s while working_max sat at 7 to 16 with about 90 runs queued, and no job run started ahead of any of them.
  const slowAll = (input.smooth?.headWaits ?? []).filter(run => run.waitedS > HEAD_WAIT_S);
  const slowHeads = slowAll.filter(run => run.passed);
  const overtakenLong = (input.smooth?.overtaken ?? []).filter(park => park.minutes * MINUTE > HOLD_MS);
  const metrics: Record<string, number> = {
    clean_min_30: clean,
    queue_holds_30: queueHolds.length + poolHeld.filter(hold => !hold.cell).length + slowHeads.length + overtakenLong.length,
    head_waits_over_30s: slowHeads.length,
    head_waits_full_box: slowAll.length - slowHeads.length,
    parked_overtaken_over_10min: overtakenLong.length,
    cell_holds_30: poolHeld.filter(hold => hold.cell).length + poolCut.length,
    stuck_steps_all: stuck.reduce((sum, entry) => sum + entry.value, 0),
    ...worst && !settlingHosts.length ? { quiet_agent_gb: worst.gb } : {},
    oversized_procs: oversize.length,
    mac_test_browsers: browsers.length,
    stray_servers_30: strays.length,
    idle_pm2_daemons: pm2.length,
    ...lingered.length ? { lingering_sessions: lingerCount } : {},
    usable_min_30: usable,
    fed_min_30: fed,
    harness_unusable_min_30: harness,
    harness_rig_unusable_min_30: rigMin,
    cpu_busy_min_30: busyMin,
    ci_unusable_min_30: ciMin,
    other_unusable_min_30: other,
    unattributed_unusable_min_30: unattributed,
    held_min_30: held,
    queued_free_slot_min_30: freeSlot,
    cell_wait_min_30: cellWait,
    daemon_fail_min_30: daemonFail,
    prime_fault_min_30: primeMin,
    prime_stall_min_30: primeStallMin,
    slow_rename_min_30: slowRenameMin,
    hung_call_min_30: hungMin,
    prime_update_min_30: updateMin,
    slot_wait_timeouts_30: slotWaits.length,
    offline_min_30: offlineAny,
    unwatched_min_30: unwatched,
    unknown_min_30: unknownMin,
    stuck_duties: redDuties.length,
    cut_jobs_held: cutHeld.length,
    ...hung ? { hung_calls: hung.calls.length } : {},
    ...latest?.services ? { handed_off_services: latest.services.count, handed_off_live: latest.services.live } : {},
    handoffs_stuck: stuckHandoffs.length,
    ...input.smooth ? { head_queue_wait_p90_s: p90(input.smooth.headWaits.map(run => run.waitedS)), parked_overtaken_min_p90: p90(input.smooth.overtaken.map(park => park.minutes)) } : {},
  };
  if (input.smooth) {
    const late = [...overtakenLong].sort((a, b) => b.minutes - a.minutes);
    const slow = [...slowAll].sort((a, b) => b.waitedS - a.waitedS);
    flagged.push({ kind: "smoothness", excerpt: `${input.smooth.headWaits.length} chat head runs started in the window, ${slow.length} of them after over ${HEAD_WAIT_S} s in pi-pool's turn queue` +
      (slow.length ? ` (${slow.slice(0, 5).map(run => `${run.session.slice(0, 8)} ${run.waitedS} s${run.passed ? " behind a job run" : ""}`).join(", ")})` : "") +
      `, ${slowHeads.length} of them passed by a job run and the rest waited for a free slot or for their own tree's runs under tree_working_max, p90 ${metrics.head_queue_wait_p90_s} s. ` +
      `${input.smooth.overtaken.length} parked trees got an account, and ${late.length} of them stayed parked over ${HOLD_MS / MINUTE} min after a tree of their priority or lower that parked later got one` +
      (late.length ? ` (${late.slice(0, 5).map(park => `${treeName(park.session)} ${park.minutes} min`).join(", ")})` : "") + `, p90 ${metrics.parked_overtaken_min_p90} min.` + offlineWords(input.smooth.overtaken) });
  }
  for (const [name, reading] of worstByHost) {
    const key = name.replace(/[^A-Za-z0-9]+/g, "_");
    metrics[`quiet_agent_gb_${key}`] = reading.gb;
    // The agent services in the same minute, a line of their own beside the quiet number, which leaves them out (host-stats.ts `leafHolder`).
    const services = reading.whole?.agents.servicesGb;
    if (services !== undefined) metrics[`quiet_services_gb_${key}`] = services;
  }
  for (const box of lingered) metrics[`lingering_sessions_${box.host.replace(/[^A-Za-z0-9]+/g, "_")}`] = box.sessions.length;
  if (lingerCount) flagged.push({ kind: "lingering_sessions", excerpt: `${lingerCount} loaded ${lingerCount === 1 ? "session" : "sessions"} sat idle past ` +
    `${LINGER_MS / MINUTE} min with no client but a chat's own attach, which the idle unload should have stopped: ` +
    lingered.filter(box => box.sessions.length).map(box => `${box.host} ${box.sessions.slice(0, 5).map(row => `${row.name || row.session.slice(0, 8)} in ${row.tree} (worker ${row.worker}, idle ${row.idleMin} min)`).join(", ")}`).join("; ") +
    `. Read the service log's "idle unload" lines on that box.` });
  for (const [name, count] of perHost) {
    const key = name.replace(/[^A-Za-z0-9]+/g, "_");
    metrics[`usable_min_30_${key}`] = count.usable;
    metrics[`unusable_min_30_${key}`] = count.unusable;
    metrics[`unknown_min_30_${key}`] = count.unknown;
    metrics[`offline_min_30_${key}`] = count.offline;
  }
  const peaks = swapPeaks(input.watch, start, start + WINDOW_MS);
  for (const [name, peak] of peaks) {
    metrics[`swap_gb_max_30_${name.replace(/[^A-Za-z0-9]+/g, "_")}`] = peak.gb;
    if (peak.gb > SWAP_GB_MAX) flagged.push({ kind: "swap_high", excerpt: `${name} read ${peak.gb} GB of swap at ${clock(peak.at)}, its most in the window and over the ${SWAP_GB_MAX} GB target.` });
  }
  // A box Tailscale reads offline now with no swap reading in the window leaves its swap metric unmeasured, so the run waits on it and reruns once
  // it is back (HOST_AWAY, `Duties.rerunHostBack`) instead of counting as a failed precheck each time the Mac sleeps.
  for (const view of latest ? hostViews(latest) : []) {
    if (view.offline && !peaks.has(view.name)) flagged.push({ kind: HOST_AWAY, host: view.name, excerpt: `${view.name} is offline on Tailscale and read no swap in the window, so swap_gb_max_30_${view.name.replace(/[^A-Za-z0-9]+/g, "_")} is not measured` });
  }
  const byHost = [...perHost].map(([name, count]) => `${name} read usable in ${count.usable}, unusable in ${count.unusable}, unknown in ${count.unknown} and offline in ${count.offline}` +
    (count.late ? `, ${count.late} of them read from the box's own reading after its relay read failed` : "")).join("; ");
  flagged.push({ kind: "minutes", excerpt: `${clean} of the last 30 minutes ran clean and ${unknownMin} are unknown. ${byHost || "No box was read"} ` +
    `(${harness} unusable minutes on the harness side, ${ciMin} on CI's side, ${other} on the app or owner side, ${unattributed} with no cause read, ${unwatched} with no watch line, and ${rigMin} harness minutes went mostly to job rigs); a start, wake or parked job was held over ` +
    `10 min in ${held}; a turn sat queued while pi-pool had ${FREE_SLOTS} or more slots it could give it, or pi-pool refused a tree for over 10 min while an account took its class, in ${freeSlot}; ` +
    `a tree waited over 10 min for a pi-pool cell at R4's pace, not counted dirty, in ${cellWait}; ` +
    `an open, status read, send or worker start failed or ran over ${SLOW_MS / 1000} s in ${daemonFail}, ${primeMin} of them a Prime fault, a worker crash or hang or a create Prime took over ${SLOW_MS / 1000} s to answer; ` +
    `a Prime worker or supervisor event loop stalled 5 s or more in ${primeStallMin}, a Prime session rename took over 1 s in ${slowRenameMin}, and a tool call sat hung in ${hungMin}.` +
    (offlineMin.size ? ` Tailscale read ${[...offlineMin].map(([name, at]) => `${name} offline in ${at.length}`).join(" and ")}, and ${offlineFaults} daemon calls to a box while it was offline are left out.` :
      offlineFaults ? ` ${offlineFaults} daemon calls that failed because the service read their box offline are left out.` : "") });
  if (input.ciCache) {
    metrics.ci_cache_age_s = Math.max(0, Math.round((now - input.ciCache.fetchedAt) / 1000));
    if (beatStale(input.ciCache, now)) flagged.push({ kind: "ci_cache_stale", excerpt: `The CI cache last read GitHub at ${clock(input.ciCache.fetchedAt)}, ` +
      `${Math.round((now - input.ciCache.fetchedAt) / MINUTE)} min ago at a ${input.ciCache.intervalSeconds} s pace${input.ciCache.error ? ` (last cycle: ${input.ciCache.error})` : ""}. ` +
      "Run wakes read GitHub with gh run view meanwhile; ci-run-status and the gh shim answer from the old cache until it is 10 min old. Read ~/.cache/virev/ci-cache.log and `docker ps -a --filter name=box-services-ci-cache-1`." });
  }
  if (stuckHandoffs.length) flagged.push({ kind: "handoff_stuck", excerpt: `${stuckHandoffs.length} detached-service handoffs stayed open over ${WINDOW_MS / MINUTE} min, ` +
    `though each idle unload sweep resumes them: ${stuckHandoffs.slice(0, 5).map(entry => `${entry.session.slice(0, 8)} ${entry.state} since ${clock(entry.at)}`).join(", ")}. ` +
    "Read ~/.prime/agent/orphan-services/<session>.json and the service log's \"idle unload: <session>\" lines." });
  if (offlineMin.size || asleepMin.length) flagged.push({ kind: "offline_minutes", excerpt: ([...offlineMin].map(([name, at]) => `${name} offline ${spans(at)}`).join("; ") +
    (flappedMin.length ? `; ${flappedMin.length} of these the relay could not read next to a minute Tailscale read offline (${flappedMin.join(", ")})` : "") +
    (droppedMin.length ? `; ${droppedMin.length} of these the link to the box dropped, relay and daemon both unreached (${droppedMin.join(", ")})` : "") +
    (darkMin.length ? `; ${darkMin.length} of these the watch's box read both its gateways down, so no box was reachable (${spans(darkMin)})` : "") +
    (flatMin.length ? `; ${flatMin.length} of these a Mac ran on battery at ${FLAT_BATTERY_PCT}% or less, which stalls its workers (${flatMin.join(", ")})` : "") +
    (asleepMin.length ? `; in ${asleepMin.length} more minute${asleepMin.length === 1 ? "" : "s"} a box read online, daemon calls lost their link to it and it read offline the next minute, so it was falling asleep and those calls are left out (${asleepMin.join(", ")})` : "")).replace(/^; /, "") });
  for (const wait of slotWaits) {
    const fault = wait.fault;
    flagged.push({ kind: "slot_wait_timeout", excerpt: `${clock(fault.at)} ${faultName(fault) ?? `session ${fault.session!.slice(0, 8)}`} on ${fault.host}: ${fault.what}, ` +
      `while it waited for a pi-pool slot from ${clock(wait.slotFrom)}, and ${wait.how === "landed" ? "the outbox found its message landed" : "its worker wrote"} ` +
      `${Math.round((wait.deliveredAt - wait.sentAt) / 1000)} s after it went; a queue wait, not a daemon fault.` });
  }
  if (dirty.length) flagged.push({ kind: "dirty_minutes", excerpt: dirty.slice(-10).join("; ") });
  const primeIn = primeEvents.filter(event => event.to >= start);
  if (primeIn.length) flagged.push({ kind: "prime_calls", excerpt: `${primeHost}'s Prime call logs (~/.prime/agent/logs/*.calls.jsonl) hold ` +
    primeIn.map(event => `${clock(event.to)} ${event.kind === "stall" ? `${event.src === "worker" ? `worker ${event.source}` : "supervisor"} stall` : `rename of ${event.target ?? "a session"}`} ${(event.ms / 1000).toFixed(1)} s`).join(", ") +
    "; a stall's line carries its CPU profile and a rename's its parts (ready, find, check, worker)." });
  // A Mac minute its job rigs held is the job's to fix, so the run steers that chat in one line.
  for (const held of rigHeld.values()) {
    const owner = held.owner;
    const who = owner ? owner.job ? `${owner.chat}'s job ${owner.job}` : owner.chat : held.who;
    flagged.push({ kind: "job_rig_minutes", excerpt: `${who} held most of the harness's memory on ${held.box} with its rigs in ${held.at.length} unusable ` +
      `${held.at.length === 1 ? "minute" : "minutes"} (${spans(held.at)}), up to ${held.gb} GB ${held.where}${held.command ? ` (${held.command.slice(0, 80)})` : ""}. ` +
      (owner && !owner.alike ? `Steer ${owner.chat} to run them with the box's memory free or on a Linux box.` : `Find its chat by that dir and steer it.`) });
  }
  if (unknownLines.length) flagged.push({ kind: "unknown_minutes", excerpt: unknownLines.slice(-10).join("; ") });
  if (busy.length) flagged.push({ kind: "busy_minutes", excerpt: `${busy.length} minutes the box was CPU-busy and the harness stayed fast, not counted dirty: ${busy.slice(-10).join("; ")}` });
  const quietWords = Math.round(quietMs / MINUTE);
  if (worst?.whole) flagged.push({ kind: "quiet_agents", excerpt: `${worst.host}'s Agent sessions held ${agentWords(worst.whole.agents)} at ${clock(worst.at)}, ` +
    `${Math.round((worst.at - worst.whole.since) / MINUTE)} min into a stretch with no session working that began by ${clock(worst.whole.since)}; ` +
    `the target is under ${QUIET_TARGET_GB} GB once ${quietWords} min pass with nobody working. ${quiet.filter(reading => reading.whole).length} box minutes in the window sat past that mark.` });
  else if (worst) flagged.push({ kind: "quiet_agents", excerpt: quietTreeWords(worst, quietWords) });
  else if (!settlingHosts.length) flagged.push({ kind: "gap", excerpt: `No box line in the last 30 minutes listed its workers or went ${quietWords} min with no session working, so quiet_agent_gb has no minute to judge` });
  if (settlingHosts.length) flagged.push({ kind: "gap", excerpt: `${settlingHosts.join(" and ")} read quiet memory only within ${RESTART_SETTLE_MS / MINUTE} min after its daemon started ` +
    `(${starts.filter(entry => settlingHosts.includes(entry.host) && entry.at < now && entry.at >= start - RESTART_SETTLE_MS).map(entry => `${entry.host} ${clock(entry.at)}`).join(", ")}), ` +
    "before its workers can sit a quiet window, so quiet_agent_gb gives no reading this run" });
  const reads = latest ? hostViews(latest).filter(view => view.agents) : [];
  if (latest && reads.length) flagged.push({ kind: "agents_now", excerpt: `At ${clock(Date.parse(latest.at))}: ${reads.map(view => `${view.name} ${agentWords(view.agents!)}`).join("; ")}.` });
  for (const entry of oversize) flagged.push({ kind: "oversized", excerpt: entry.text });
  for (const text of strays) flagged.push({ kind: "stray_server", excerpt: text });
  for (const entry of pm2) flagged.push({ kind: "idle_pm2", ...entry.root ? { chat: entry.root } : {}, ...entry.session ? { item: entry.session } : {}, excerpt: entry.text });
  for (const entry of browsers) flagged.push({ kind: "test_browser", ...entry.root ? { chat: entry.root } : {}, ...entry.session ? { item: entry.session } : {}, excerpt: entry.text });
  for (const call of hung?.calls ?? []) flagged.push({ kind: "hung_call", chat: call.root, item: call.session, excerpt: `${call.tree}: ${call.name} (${call.session}) ` +
    `has run one tool call for ${call.silentMin} min with no output${call.why === "kernel burning" ? `, its kernel burning ${call.kernelCores} cores` : `, its commands at ${call.workCores} cores`}` +
    `${call.command ? ` (${call.command})` : ""}, at ${clock(hung!.at)}.` });
  for (const { at, call } of stoppedSince(input.watch, start)) flagged.push({ kind: "hung_call_stopped", chat: call.root, item: call.session,
    excerpt: call.cell !== undefined
      ? `${call.tree}: ${call.name} (${call.session}) ran one tool call ${call.silentMin} min with no output, its kernel at ${call.kernelCores} cores, so the ` +
        `watch interrupted the cell in kernel ${call.cell} at ${clock(at)}${call.command ? ` (${call.command})` : ""}.`
      : `${call.tree}: ${call.name} (${call.session}) ran one tool call ${call.silentMin} min with no output at ${call.workCores} cores, so the watch stopped ` +
        `its bash() command at ${clock(at)} and the call returned (${call.handles.map(handle => `${handle.pid} ${handle.command.slice(0, 80)}`).join("; ")}).` });
  const overruns = (input.queueOverruns ?? []).filter(entry => entry.at >= start && entry.at < start + WINDOW_MS);
  if (overruns.length) {
    const byTarget = new Map<string, QueueOverrun[]>();
    for (const entry of overruns) byTarget.set(`${entry.session} on ${entry.host}`, [...byTarget.get(`${entry.session} on ${entry.host}`) ?? [], entry]);
    const words = [...byTarget.values()].map(list => {
      const most = Math.max(...list.map(entry => entry.pending ?? entry.limit));
      const name = faultName({ at: list[0]!.at, host: list[0]!.host, session: list[0]!.session, what: "" }) ?? `session ${list[0]!.session}`;
      return `${name} on ${list[0]!.host} at up to ${most} of ${list[0]!.limit} (${list.length} ${list.length === 1 ? "send" : "sends"} from ${clock(list[0]!.at)})`;
    });
    flagged.push({ kind: "queue_overruns", excerpt: `${byTarget.size} ${byTarget.size === 1 ? "target" : "targets"} held more pending messages than the daemon's target, and their sends waited in the agent outbox, not counted dirty: ${words.join("; ")}` });
  }
  for (const hold of queueHolds.sort((a, b) => a.from - b.from).slice(0, 12)) {
    flagged.push({ kind: "queue_hold", item: hold.what, excerpt: `${hold.what} waited ${minutes(hold.to - hold.from)} min${hold.from - (input.log.firstAt ?? -Infinity) < MINUTE ? " or more (held when the log read starts)" : ""}, ${clock(hold.from)} to ${clock(hold.to)}.` });
  }
  for (const hold of poolHeld.sort((a, b) => a.from - b.from).slice(0, 12)) {
    flagged.push({ kind: "queue_hold", item: hold.session, excerpt: `pi-pool refused ${hold.session} for ${minutes(hold.to - hold.from)} min, ${clock(hold.from)} to ${clock(hold.to)}, ` +
      (hold.cell ? `waiting for a cell of ${hold.room.join(", ")} at R4's pace while trees of its priority or higher took them.` : `while ${hold.room.join(", ")} took its class.`) });
  }
  for (const entry of stuck) flagged.push({ kind: "stuck_steps", item: entry.chat.id,
    excerpt: `${entry.chat.name}: ${entry.value} open steps nobody moves${entry.items.length ? ` (${entry.items.join(", ")})` : ""}, from its check-in at ${clock(entry.at!)}.` });
  for (const duty of redDuties) flagged.push({ kind: "stuck_duty", chat: duty.chat, excerpt: duty.line });
  for (const job of poolCut) flagged.push({ kind: "queue_hold", chat: job.chat, item: job.session, excerpt: `cut job ${job.name} (${job.session}) waited from ` +
    `${clock(heldFrom(job))}${job.resumedAt === undefined ? "" : ` to ${clock(job.resumedAt)}`} for pi-pool to admit its tree again, not counted dirty.` });
  for (const job of cutHeld.sort((a, b) => a.at - b.at)) {
    const grants = (input.log.grants ?? []).filter(grant => grant.session === job.session && grant.at >= job.at);
    const admitted = grants.map(grant => {
      const watched = input.watch.findLast(entry => Date.parse(entry.at) <= grant.at)?.queue;
      const slots = watched?.workingMax === undefined ? "" : `, pi-pool then held ${watched.slots ?? watched.working} of ${watched.workingMax} slots with ${watched.queued} queued`;
      return `the fleet budget let its ${grant.kind} start at ${clock(grant.at)} after ${grant.waitS} s${slots}`;
    });
    flagged.push({ kind: "cut_job", chat: job.chat, item: job.session, excerpt: `${job.name} (${job.session}, chat ${job.chat}) was ${cutWords(job.cause)} at ` +
      `${clock(job.at)}${job.proof ? `, ${job.proof},` : ""} and got no input in ${minutes(now - job.at)} min: ${admitted.length ? `${admitted.join("; ")}, and nothing reached the session` : "no continue or wake was let through for it"}.` });
  }
  // clean_min_30 dates its newest dirty or unknown minute by the minute's end, when a run's window first holds it, so the duty runner reads a
  // minute that only waits to leave the window as quiet (`metricStreaks`). On 11-19 the Mac's 20:33Z minute alone held the headline at 29 in
  // the 20:35Z, 20:39Z and 20:54Z runs, and the 20:54Z run read 3 misses that did not move and asked for a new root-cause job.
  // queue_holds_30 dates its newest counted event the same way: a hold's end (now for one still open), a passed head's admission and an
  // overtaken park's end. On 11-23 one park, 01a205b5 overtaken 18 min until 06:32Z, held it at 1 in d7's 06:50Z, 06:57Z and 07:05Z runs,
  // and d9 read three misses that did not move after p1649's fix a13be025 went live at 07:08:47Z.
  const holdEnds = [...queueHolds.map(hold => hold.to), ...poolHeld.filter(hold => !hold.cell).map(hold => hold.to), ...slowHeads.map(run => run.at),
    ...overtakenLong.map(park => park.end)];
  const lastEventAt = { ...uncleanUntil === undefined ? {} : { clean_min_30: uncleanUntil }, ...holdEnds.length ? { queue_holds_30: Math.max(...holdEnds) } : {} };
  return { metrics, flagged, windowMs: { clean_min_30: WINDOW_MS, queue_holds_30: WINDOW_MS }, ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}

/**
 * Every job under the live chats' session folders (`session-artifacts/<chat>/sub-*` at any depth) whose transcript changed within CUT_LOOKBACK_MS
 * and ends cut (`cutEnd`). A child the chat deleted (deleted-jobs.json) or its parent deleted with rlm.delete_subagent is left out.
 */
export async function findCutJobs(artifacts: string, chats: readonly string[], deleted: Readonly<Record<string, Readonly<Record<string, number>>>>, now: number,
  stops: DaemonStops = { restarts: [], sigterms: [] }): Promise<CutJob[]> {
  const candidates: { chat: string; chain: readonly Folder[]; path: string; end: CutSpan }[] = [];
  // Cuts that some input ended at or after this still held minutes of measure's window, which starts at most WINDOW_MS + WINDOW_LAG_MIN + 1 min before now.
  const since = now - WINDOW_MS - (WINDOW_LAG_MIN + 1) * MINUTE;
  /** Per chat, each job name read in the look-back with the latest session that carries it, for `replacedBy`. */
  const latest = new Map<string, Map<string, string>>();
  const gone = new Set(Object.values(deleted).flatMap(chat => Object.keys(chat ?? {})));
  const parents = new Map<string, Promise<Set<string>>>();
  const deletedBy = (file: string): Promise<Set<string>> => {
    if (!parents.has(file)) parents.set(file, readFile(file).then(deletedChildren, () => new Set<string>()));
    return parents.get(file)!;
  };
  const metas = new Map<string, Promise<{ sessionName?: unknown; status?: unknown } | null>>();
  const metaOf = (folder: string) => {
    if (!metas.has(folder)) metas.set(folder, readJson(join(folder, "rlm-subagent.json")) as Promise<{ sessionName?: unknown; status?: unknown } | null>);
    return metas.get(folder)!;
  };
  /** Whether this folder's job was deleted on purpose: the RLM runtime marked it deleted, the chat service deleted or parked it, or its parent's delete_subagent named it. */
  const deletedOnPurpose = async (folder: Folder): Promise<boolean> =>
    gone.has(basename(folder.dir)) || (await metaOf(folder.dir))?.status === "deleted" || (await deletedBy(folder.parentFile)).has(basename(folder.dir));
  const walk = async (chat: string, dir: string, parentFile: string, chain: readonly Folder[]): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(item => item.isDirectory() && item.name.startsWith("sub-"));
    for (let index = 0; index < entries.length; index += WALK_AT_ONCE) {
      await Promise.all(entries.slice(index, index + WALK_AT_ONCE).map(async entry => {
        const child = join(dir, entry.name);
        const file = (await readdir(child).catch(() => [] as string[])).find(name => SESSION_ID.test(name.replace(/\.jsonl$/, "")) && name.endsWith(".jsonl"));
        if (!file) return;
        const path = join(child, file);
        const here = [...chain, { dir: child, parentFile, file }];
        await walk(chat, child, path, here);
        const changed = (await stat(path).catch(() => null))?.mtimeMs ?? 0;
        if (now - changed > CUT_LOOKBACK_MS) return;
        const name = (await metaOf(child))?.sessionName;
        const session = file.slice(0, -".jsonl".length);
        if (typeof name === "string") {
          const names = latest.get(chat) ?? new Map<string, string>();
          if ((names.get(name) ?? "") < session) names.set(name, session);
          latest.set(chat, names);
        }
        // A file last written before `since` got no input since then, so only the cut it ends on can hold the window.
        const spans = changed >= since ? await readCutSpans(path, since) : [await readCut(path)].filter((cut): cut is CutSpan => cut !== null);
        for (const end of spans) if (end.resumedAt !== undefined || now - end.at <= CUT_LOOKBACK_MS) candidates.push({ chat, chain: here, path, end });
      }));
    }
  };
  for (const chat of chats) await walk(chat, join(artifacts, chat), join(artifacts, "..", "sessions", `${chat}.jsonl`), []);
  const found: CutJob[] = [];
  for (const { chat, chain, end } of candidates) {
    // An explicit delete of the job or any job above it wins over any restart or SIGTERM timing: such a delete archives and aborts too.
    if ((await Promise.all(chain.map(deletedOnPurpose))).some(Boolean)) continue;
    const proof = end.archivedAt === undefined ? undefined : interruptionProof(end, stops);
    if (end.archivedAt !== undefined && proof === undefined) continue;
    const jobOf = async (folder: Folder) => {
      const name = (await metaOf(folder.dir))?.sessionName;
      return { session: folder.file.slice(0, -".jsonl".length), name: typeof name === "string" ? name : basename(folder.dir) };
    };
    const job = await jobOf(chain.at(-1)!);
    const later = end.resumedAt === undefined ? latest.get(chat)?.get(job.name) : undefined;
    found.push({ ...job, chat, at: end.at, cause: end.cause, ...end.resumedAt === undefined ? {} : { resumedAt: end.resumedAt },
      ...end.slotAt === undefined ? {} : { slotAt: end.slotAt }, root: await jobOf(chain[0]!),
      ...(proof ? { proof } : {}), ...(later !== undefined && later > job.session ? { replacedBy: later } : {}) });
  }
  return found;
}

/** A job folder on the walk: its folder, the transcript of the job above it and its own transcript's file name. */
interface Folder { dir: string; parentFile: string; file: string }

/**
 * The children an rlm.delete_subagent call in a parent transcript deleted: each `rlm_child_id='sub-...'` whose line is a toolResult and
 * whose call line before it calls delete_subagent, as resume_paused.py's parent_deleted reads it. A plain substring of the id missed
 * fair-self-heal (sub-6430b61d) on 10-16. One scan reads every child of the parent: a scan per child of a 68 to 114 MB chat transcript held
 * the chat's event loop 0.4 to 0.57 s at a time on us-metal02 on 10-20 (cpu-profiles, 10.7 s of 70 min). Each search stays inside the
 * marker's line and the span back to its call line: an unbounded indexOf for "delete_subagent" per spawn result read to the end of the file
 * when no later delete existed, and held the loop 1.42 s of a 1.61 s span at 09:20:25Z on 11-08.
 */
export function deletedChildren(text: Buffer): Set<string> {
  const marker = "rlm_child_id='";
  const deleted = new Set<string>();
  let line: MarkerLine = { end: -1, result: -1, deletes: false };
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + marker.length)) {
    const idAt = at + marker.length;
    const close = text.indexOf("'", idAt);
    if (close < 0) break;
    const child = text.toString("utf8", idAt, close);
    if (deleted.has(child)) continue;
    if (at > line.end) line = markerLine(text, at);
    if (line.deletes && line.result < at) deleted.add(child);
  }
  return deleted;
}

/** A line that holds a child id: where it ends, where its first "toolResult" starts (-1 for none) and whether the call before it calls delete_subagent. */
interface MarkerLine { end: number; result: number; deletes: boolean }

function markerLine(text: Buffer, at: number): MarkerLine {
  const start = text.lastIndexOf(10, at) + 1;
  const newline = text.indexOf(10, at);
  const end = newline < 0 ? text.length : newline;
  const found = text.subarray(start, end).indexOf('"toolResult"');
  const result = found < 0 ? -1 : start + found;
  const call = result < 0 ? -1 : text.lastIndexOf('"toolCall"', start);
  const deletes = call >= 0 && text.subarray(text.lastIndexOf(10, call) + 1, start).includes("delete_subagent");
  return { end, result, deletes };
}

/**
 * The cut jobs that hold owner work: an open step of the job's chat names the job or the chat's own job above it, by session id or job name.
 * A cut job no open step names waits for nobody, and a cut job of a chat whose check-in is paused is parked by the owner. At 06:27Z on 10-16 the duty counted 40 cut jobs as holds, and 37 of them sat under no open
 * step: their steps were done, or a later job had taken the work (metal-inventory, cut 10-15 08:34Z, under metal dev environment and its r2).
 */
export function cutJobsHoldingWork(cut: readonly CutJob[], boards: ReadonlyMap<string, ChatBoard | null>, paused: ReadonlySet<string> = new Set()): CutJob[] {
  const steps = new Map<string, { job?: string; sessionId?: string }[]>();
  for (const [chat, board] of boards) {
    const open: { job?: string; sessionId?: string }[] = [];
    walk(board?.plan ?? [], item => { if (OPEN.has(item.status)) open.push({ ...(item.job ? { job: item.job } : {}), ...(item.sessionId ? { sessionId: item.sessionId } : {}) }); });
    steps.set(chat, open);
  }
  return cut.filter(job => {
    // A chat whose check-in the owner paused is parked: the owner's focus pause at 23:03Z on 10-17 stopped watchlist last fixes in launch main
    // bro, and the duty counted it as a start held from 23:15Z on, 25 of the 30 minutes at 23:39Z.
    if (paused.has(job.chat)) return false;
    // A cut that a later input ended was work someone wanted back, whatever the board says now: once its step is done the board no longer names it.
    if (job.resumedAt !== undefined) return true;
    const open = steps.get(job.chat);
    if (!open) return true;
    // A later session took the work: a newer job of the same name (ci train 01a13a70 and its replacement 01a14068 on 10-16), or a step that names
    // the job and points at a later session.
    if (job.replacedBy !== undefined) return false;
    return [job, job.root ?? job].some(one => open.some(step => step.sessionId === one.session ||
      (step.job === one.name && (step.sessionId === undefined || step.sessionId <= one.session))));
  });
}

/** The lines of every daemon.sock.*.log and its rotated copies under `logs`. */
async function daemonLogs(logs: string): Promise<string[][]> {
  const names = (await readdir(logs).catch(() => [] as string[])).filter(name => name.startsWith("daemon.sock.") && name.includes(".log")).sort();
  return Promise.all(names.map(async name => (await readFile(join(logs, name), "utf8").catch(() => "")).split("\n")));
}

/** The daemon's stops in each daemon log's lines. */
function daemonStops(logs: readonly (readonly string[])[]): DaemonStops {
  const all = logs.map(readDaemonStops);
  return { restarts: all.flatMap(stops => stops.restarts), sigterms: all.flatMap(stops => stops.sigterms) };
}

/** When each session that owns an open step last wrote its transcript: a root's under sessions, a job's under its chat's session-artifacts. */
async function ownerActivity(agentDir: string, boards: ReadonlyMap<string, ChatBoard | null>, named: Inputs["named"] = new Map()): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const mtime = async (file: string) => (await stat(file).catch(() => null))?.mtimeMs;
  for (const [chat, board] of boards) {
    const owners = new Set<string>();
    walk(board?.plan ?? [], item => { if (OPEN.has(item.status)) for (const session of stepSessions(item, named.get(chat) ?? new Map())) owners.add(session); });
    if (owners.size === 0) continue;
    const subs = (await readdir(join(agentDir, "session-artifacts", chat)).catch(() => [] as string[])).filter(name => name.startsWith("sub-"));
    for (const session of owners) {
      const times = await Promise.all([join(agentDir, "sessions", `${session}.jsonl`), ...subs.map(sub => join(agentDir, "session-artifacts", chat, sub, `${session}.jsonl`))].map(mtime));
      const newest = Math.max(...times.filter((time): time is number => time !== undefined));
      if (Number.isFinite(newest)) out.set(session, newest);
    }
  }
  return out;
}

/** How much of a transcript's end `poolWaitingOwners` reads: in 1,448 job transcripts on 10-18 the last assistant line started at most 155 KB before the end. */
export const POOL_TAIL_BYTES = 1_000_000;
/**
 * A session's child sessions on this box's disk: a root's subagents sit in `session-artifacts/<root>/sub-*`, and a subagent's own subagents in
 * the `sub-*` folders inside its folder. Each session found is remembered with its folder, so a chat's jobs are found below once `below(chat)`
 * ran. A job has no `session-artifacts/<job>` folder: on 10-29 ops guy's job "staging convex io cut" sat in `<chat>/sub-f276551c/` and its
 * subagent io-contactfind in `<chat>/sub-f276551c/sub-d4d8b912/`.
 */
export function diskBelow(agentDir: string): (session: string) => string[] {
  const folders = new Map<string, string>();
  const list = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };
  return session => {
    const dir = folders.get(session) ?? join(agentDir, "session-artifacts", session);
    return list(dir).filter(name => name.startsWith("sub-")).flatMap(sub => list(join(dir, sub)).flatMap(name => {
      const id = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : "";
      if (!SESSION_ID.test(id)) return [];
      folders.set(id, join(dir, sub));
      return [id];
    }));
  };
}

/**
 * The step owners whose transcript, a root's under sessions or a job's under its chat's session-artifacts, waits for a pi-pool slot
 * (`slotParkOf` with this box's pool line, which the Mac's jobs use too). Since load.2 such a turn ends on "this run waits for a working slot,
 * place 134 of 139", which the old `POOL_WAIT` test ("waits for its slot") missed, so d9 read every parked job's steps as stuck.
 * An owner is live too while it or a session below it (`diskBelow`) holds a pi-pool turn, queued or working: at 12:04Z on 10-29 d9 counted
 * ops guy's p613, whose job "staging convex io cut" had ended its turn to wait on io-contactfind and io-brands, both queued in a full pool
 * (40 of 40 working) until 12:09:52Z and 12:10:08Z.
 */
export async function poolWaitingOwners(agentDir: string, boards: ReadonlyMap<string, ChatBoard | null>, named: Inputs["named"] = new Map(),
  readPool: () => Promise<PoolQueue | null> = readPoolQueue, now = Date.now()): Promise<Set<string>> {
  const out = new Set<string>();
  const pool = await readPool();
  const below = diskBelow(agentDir);
  const pooled = (session: string) => pool !== null && (pool.queued.has(session) || pool.working.has(session));
  for (const [chat, board] of boards) {
    const owners = new Set<string>();
    walk(board?.plan ?? [], item => { if (OPEN.has(item.status)) for (const session of stepSessions(item, named.get(chat) ?? new Map())) owners.add(session); });
    if (owners.size === 0) continue;
    below(chat);
    const subs = (await readdir(join(agentDir, "session-artifacts", chat)).catch(() => [] as string[])).filter(name => name.startsWith("sub-"));
    for (const session of owners) {
      if ([...treeSessions(session, below)].some(pooled)) { out.add(session); continue; }
      const files = [join(agentDir, "sessions", `${session}.jsonl`), ...subs.map(sub => join(agentDir, "session-artifacts", chat, sub, `${session}.jsonl`))];
      const found = (await Promise.all(files.map(async file => ({ file, at: (await stat(file).catch(() => null))?.mtimeMs })))).filter(entry => entry.at !== undefined);
      const newest = found.sort((a, b) => b.at! - a.at!)[0];
      if (newest && slotParkOf(await tailLines(newest.file, POOL_TAIL_BYTES), session, now, pool)) out.add(session);
    }
  }
  return out;
}

/**
 * The step owners that sleep on an owed board.wake, they or a subagent below them: launch main bro's deep walks 99 (p137) and hand run lanes
 * autoscale (p145) slept on CI run wakes on 10-18 and wrote nothing while they waited. Until 10-29 it looked for a job's subagents in
 * `session-artifacts/<job>`, which no job has, so a wake set by a job's subagent never made the job live (`diskBelow`).
 */
export async function wakingOwners(agentDir: string, wakesDir: string, boards: ReadonlyMap<string, ChatBoard | null>, now: number, named: Inputs["named"] = new Map()): Promise<Set<string>> {
  const wakes = await pendingWakes(wakesDir, now);
  const out = new Set<string>();
  if (!wakes.length) return out;
  const below = diskBelow(agentDir);
  for (const [chat, board] of boards) {
    below(chat);
    walk(board?.plan ?? [], item => {
      if (!OPEN.has(item.status)) return;
      for (const session of stepSessions(item, named.get(chat) ?? new Map())) if (!out.has(session) && treeWakes(session, below, wakes).length) out.add(session);
    });
  }
  return out;
}

/** Per chat, each job name with the sessions of its jobs (the `sub-*` folders right under the chat) that the runtime has not marked deleted. */
async function jobSessions(artifacts: string, chats: readonly string[]): Promise<Map<string, Map<string, string[]>>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const chat of chats) {
    const names = new Map<string, string[]>();
    const subs = (await readdir(join(artifacts, chat)).catch(() => [] as string[])).filter(name => name.startsWith("sub-"));
    const read = await Promise.all(subs.map(async sub => {
      const folder = join(artifacts, chat, sub);
      const meta = await readJson(join(folder, "rlm-subagent.json")) as { sessionName?: unknown; status?: unknown } | null;
      const file = (await readdir(folder).catch(() => [] as string[])).find(name => name.endsWith(".jsonl") && SESSION_ID.test(name.slice(0, -".jsonl".length)));
      return typeof meta?.sessionName === "string" && meta.status !== "deleted" && file ? { name: meta.sessionName, session: file.slice(0, -".jsonl".length) } : null;
    }));
    for (const job of read) if (job) names.set(job.name, [...names.get(job.name) ?? [], job.session]);
    out.set(chat, names);
  }
  return out;
}

/** This box's catalog copy (`session-copy.json`, host null) and each other box's (`MIRROR_DIR/<host>.sessions.json` in src/host-catalogs.ts). */
export async function catalogCopyFiles(dataDir: string): Promise<{ host: string | null; text: string }[]> {
  const mirror = join(homedir(), ".cache/sieun-pi/hosts");
  const files = [{ host: null, file: join(dataDir, "session-copy.json") }, ...(await readdir(mirror).catch(() => [] as string[]))
    .filter(name => name.endsWith(".sessions.json")).map(name => ({ host: name.slice(0, -".sessions.json".length), file: join(mirror, name) }))];
  return Promise.all(files.map(async ({ host, file }) => ({ host, text: await readFile(file, "utf8").catch(() => "") })));
}

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8").catch(() => "null")) as unknown;

/**
 * d2's chat page probe (chat-page-mac.ts sendProbe) opens a short thread named "chat page probe <tag> <host>:<pid>" at thinking off on
 * purpose, so its first-token time holds no thinking. It is the duty's own instrument, not a thread or job, and on 11-21 at 22:20Z and 11-23
 * at 14:11Z it was the only session sessions_off_high counted, read from the Mac's catalog copy before the probe archived it.
 */
export const PROBE_SESSION_PREFIX = "chat page probe ";

/**
 * A session a box's catalog copy lists live with its own model and effort, on another model or effort than the box's default (`effortOffDefault`),
 * and the session that started it, named so the chat that passed the effort sees itself: on 12-02 d7 named only "demo idle world eviction" at
 * medium, and the designer chat (01a11ba8) that had started 26 jobs at thinking="medium" since 10-14 read as nobody.
 */
export interface OffDefault { host: string; sessionId: string; name: string; model: string; thinking: string; parent?: { sessionId: string; name: string } }

/**
 * The live sessions each box's catalog copy lists with a loaded state (a model and a thinking level) that are not on `want`, the default
 * ~/.prime/agent/settings.json gives a new or resumed session (claude-opus-5-5 at high since c31, back on 11-13). An unloaded row lists no model,
 * and Prime wakes it on its own last thinking_level_change or else the default, so a session that wakes below high counts once it loads. A box
 * `isUnread` names (offline, or its copy unreadable) is unread, never 0 off: on 11-20 the owner saw "off effort" on slack green guy while the Mac
 * was offline, and the 318 live sessions on us-metal02 all read claude-opus-5-5/high (p1623).
 */
export function effortOffDefault(copies: readonly { host: string; text: string }[], want: { model: string; thinking: string },
  isUnread: (host: string) => boolean): { off: OffDefault[]; read: string[]; unread: string[] } {
  const off: OffDefault[] = [];
  const read: string[] = [];
  const unread: string[] = [];
  for (const copy of copies) {
    let rows: { lifecycle?: string; sessionId?: string; sessionName?: string; parentSessionId?: string; model?: string | { id?: string } | null; thinkingLevel?: string | null }[];
    try { rows = (JSON.parse(copy.text) as { rows?: typeof rows }).rows ?? []; } catch { rows = []; }
    if (!rows.length || isUnread(copy.host)) { unread.push(copy.host); continue; }
    read.push(copy.host);
    const names = new Map(rows.flatMap(row => row.sessionId ? [[row.sessionId, row.sessionName?.trim() || row.sessionId.slice(0, 8)] as const] : []));
    for (const row of rows) {
      const model = typeof row.model === "string" ? row.model : row.model?.id;
      if (row.lifecycle !== "live" || !model || !row.thinkingLevel || !row.sessionId) continue;
      if (model === want.model && row.thinkingLevel === want.thinking) continue;
      if (row.sessionName?.startsWith(PROBE_SESSION_PREFIX)) continue;
      const parent = row.parentSessionId ? { sessionId: row.parentSessionId, name: names.get(row.parentSessionId) ?? row.parentSessionId.slice(0, 8) } : undefined;
      off.push({ host: copy.host, sessionId: row.sessionId, name: row.sessionName?.trim() || row.sessionId.slice(0, 8), model, thinking: row.thinkingLevel, ...parent ? { parent } : {} });
    }
  }
  return { off, read, unread };
}

/** One off-default session for d7's flagged line, with the session that started it. */
export const offLine = (entry: OffDefault): string => `${entry.name} (${entry.host}, ${entry.sessionId.slice(0, 8)}) on ${entry.model}/${entry.thinking}` +
  (entry.parent ? `, started by ${entry.parent.name} (${entry.parent.sessionId.slice(0, 8)})` : "");

/** The model and effort a new or resumed session gets on this box, from Prime's settings (sdk.ts falls to `defaultThinkingLevel`). */
export async function sessionDefault(file = join(homedir(), ".prime/agent/settings.json")): Promise<{ model: string; thinking: string } | null> {
  const settings = await readJson(file) as { defaultModel?: string; defaultThinkingLevel?: string } | null;
  return settings?.defaultModel && settings.defaultThinkingLevel ? { model: settings.defaultModel, thinking: settings.defaultThinkingLevel } : null;
}

/**
 * The chats, live boards and step owners `planCounts` reads, from the chat service's data dir. Only the owner's chats (`ownerChats`): an archived
 * or clean-room test chat stays out of his counts and the job's messages. `names` titles a chat; one it lacks reads as its short id.
 */
export async function planInputs(dataDir: string, now: number, names: ReadonlyMap<string, string>): Promise<Required<Omit<PlanInputs, "now" | "away" | "hosts" | "holds" | "linked">> & { now: number; pausedChats: Set<string> }> {
  const ids = await ownerChats(dataDir);
  const store = new DutyStore(dataDir);
  const settings = checkInSettings(join(dataDir, "check-in-settings.json"));
  const chats: Inputs["chats"][number][] = [];
  const pausedChats = new Set<string>();
  for (const id of ids) {
    const file = await store.read(id);
    const paused = activePause(await settings.get(id), now) !== null;
    if (paused) pausedChats.add(id);
    chats.push({ id, name: names.get(id) ?? id.slice(0, 8), runs: await store.runs(id), everyMs: (await settings.get(id)).everyMs, paused,
      duties: [...paused ? [] : [{ id: CHECK_IN_DUTY_ID, name: "Check-in" }], ...file.duties.filter(duty => duty.status === "active").map(duty => ({ id: duty.id, name: duty.name, metrics: duty.metrics }))] });
  }
  const boardStore = new BoardStore(dataDir);
  const boards = new Map(await Promise.all(ids.map(async id => [id, await boardStore.read(id).catch(() => null)] as const)));
  const agentDir = join(dataDir, "..");
  const named = await jobSessions(join(agentDir, "session-artifacts"), ids);
  return { now, chats, pausedChats, boards, named, ownerActivity: await ownerActivity(agentDir, boards, named),
    waking: await wakingOwners(agentDir, join(dataDir, "wakes"), boards, now, named), poolWaiting: await poolWaitingOwners(agentDir, boards, named) };
}

/** What `otherBoxUpdates` reads: the hosts.json boxes, this box's `tailscale status --json`, and a box's relay folder list and file read. */
export interface OtherBoxReads {
  hosts: () => Promise<readonly Host[] | null>;
  tailnet: () => Promise<string | null>;
  files: (host: Host) => HostFiles;
}

const relayReads: OtherBoxReads = {
  hosts: async () => (await loadHosts().catch(() => null))?.hosts ?? null,
  tailnet: () => readTailscaleStatus().catch(() => null),
  files: host => ({ list: path => listHostDir(host, path), read: async path => (await readHostFile(host, path)).bytes.toString("utf8") }),
};

/**
 * Every other hosts.json box's update spans since `since`, read through its relay (`hostUpdateSpans`); none when hosts.json is absent. A box
 * Tailscale lists offline gets no relay call and gives no spans, as its relay timeout gave before: from 11-25 to 12-02 the Mac read offline in
 * 65% of the watch's minutes, and each d7 run waited out the relay's 15 s timeout on it, 15.0 s of a 23.3 s run at 08:00Z on 12-02.
 */
export async function otherBoxUpdates(box: string, since: number, reads: OtherBoxReads = relayReads): Promise<(UpdateSpan & { host: string })[]> {
  const others = ((await reads.hosts()) ?? []).filter(host => host.name !== box);
  if (!others.length) return [];
  const tailnet = await reads.tailnet();
  const reachable = others.filter(host => !tailnet || peerReach(tailnet, host.address).online);
  const spans = await Promise.all(reachable.map(async host => (await hostUpdateSpans("~", reads.files(host), since)).map(span => ({ ...span, host: host.name }))));
  return spans.flat();
}

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("whole-system: OUTPUT_FILE is not set\n"); process.exit(2); }
  const now = Date.now();
  const dataDir = chatDataDir();
  const agentDir = join(dataDir, "..");
  // The reads below depend on no other read, so they run at once: one after another they took 7.9 s of a 23.3 s run at 08:00Z on 12-02, besides
  // the 15.0 s relay timeout `otherBoxUpdates` now skips. The catalog copies (33 MB on this box) are read once for all three of their readers.
  const [day, supervisorLogs, serviceLines, poolLines, copies, deleted, poolState, registry, poolConfig, ownUpdates, primeCallLines, ciCache, records, want] = await Promise.all([
    readWatch(dataDir, now - DAY_MS, now), daemonLogs(join(agentDir, "logs")), tailLines(join(dataDir, "service.log"), LOG_TAIL_BYTES),
    tailLines(POOL_LOG, POOL_LOG_TAIL_BYTES), catalogCopyFiles(dataDir), readJson(join(dataDir, "deleted-jobs.json")), readJson(POOL_STATE),
    loadHosts().catch(() => null), readJson(POOL_CONFIG), readUpdateSpans(agentDir), tailLines(join(dataDir, "prime-calls.jsonl"), PRIME_CALLS_TAIL_BYTES),
    readBeat(), readRecords().catch(() => []), sessionDefault()]);
  const quietMs = quietMinutes(dataDir) * MINUTE;
  const watch = day.filter(line => Date.parse(line.at) >= now - Math.max(2 * WINDOW_MS, WINDOW_MS + quietMs + 2 * MINUTE));
  const end = windowEnd(watch, now);
  const since = end - WINDOW_MS - 2 * MINUTE;
  const box = watch.at(-1)?.host ?? hostname();
  const names = new Map<string, string>();
  for (const line of watch) for (const tree of [...line.top, ...line.trees ?? []]) if (tree.root && tree.tree) names.set(tree.root, tree.tree);
  // The cut-job walk needs only the chat ids planInputs reads (`ownerChats`), so it runs beside planInputs instead of after it.
  const live = await ownerChats(dataDir);
  const [plan, cut, otherUpdates, callLogs, copyBoxes] = await Promise.all([planInputs(dataDir, now, names),
    findCutJobs(join(agentDir, "session-artifacts"), live, (deleted ?? {}) as Record<string, Record<string, number>>, now, daemonStops(supervisorLogs)),
    otherBoxUpdates(box, since), readCallLogs(join(agentDir, "logs"), since), sessionHosts(dataDir, box, copies)]);
  const workerPolls = supervisorLogs.flatMap(workerMisses).filter(at => at >= since);
  const reopened = readReopenedSends(serviceLines);
  const allFaults = blameSupervisorStalls([...readServiceFaults(serviceLines, box), ...supervisorLogs.flatMap(lines => readSupervisorFaults(lines, box, reopened))]
    .filter(fault => fault.at >= since), supervisorLogs.flatMap(readSupervisorStalls), box);
  const queueOverruns = readQueueOverruns(serviceLines, box).filter(entry => entry.at >= since);
  const listed = listedSessions(copies.map(copy => copy.text), [...allFaults.flatMap(fault => fault.session ? [fault.session.slice(0, 8)] : []), ...queueOverruns.map(entry => entry.session),
    ...watch.flatMap(line => hostViews(line).flatMap(view => (view.jobRigs ?? []).flatMap(rig => rig.dir.startsWith("scratch/") ? [rig.dir.split("/")[1]!] : [])))]);
  const marks = await readSessionMarks(deliveryCandidates(allFaults), short => listed.get(short)?.file, box, now);
  const { faults: daemonFaults, slotWaits } = splitSlotWaits(allFaults, outboxLandings(serviceLines), fault => marks.get(fault.session!.slice(0, 8)));
  const result = measure({
    ...plan,
    windowEnd: end, watch, day, quietMs,
    daemonStarts: supervisorLogs.flatMap(readDaemonStarts).map(at => ({ host: box, at })),
    log: readServiceLog(serviceLines),
    pool: readPoolLog(poolLines, now),
    // The heads are the owner's chats, beside each run pi-pool's log marks as led from its queue or lead lines (readSmoothness). At 03:31:09Z on
    // 10-23 "three things 3" (01a1664f), a lead the owner chat list did not name, started ahead of 01a1164b and read as a job run that passed a
    // head. An archived chat still runs jobs but leads nothing: counting archived chats as heads read 01a14210's 2,330 s wait as a head held at
    // the 10:21Z run.
    smooth: readSmoothness(poolLines, new Set(live), now - WINDOW_MS, now, treeOffline(day, new Map([
      ...poolHosts(poolState, registry?.hosts ?? []), ...copyBoxes])),
      poolTreeMax(poolConfig)),
    daemonFaults,
    primeUpdates: [...ownUpdates.map(update => ({ ...update, host: box })), ...otherUpdates],
    prime: { host: box, events: readPrimeEvents(callLogs, since, now) },
    hostCalls: readHostCalls(primeCallLines, since),
    workerMisses: workerPolls,
    chatStarts: readChatStarts(serviceLines),
    queueOverruns,
    slotWaits,
    listed,
    cut: cutJobsHoldingWork(cut, plan.boards, plan.pausedChats),
    poolHeldJobs: poolHeldCuts(serviceLines),
    ciCache,
    openHandoffs: records.flatMap(record => record.handoffs.filter(handoff => handoff.state !== "unloaded")
      .map(handoff => ({ session: record.sessionId, state: handoff.state, at: Date.parse(handoff.at) }))),
  });
  // A flagged worker on this box keeps read-only evidence of what it holds beside the run's output (src/proc-evidence.ts).
  const here = watch.at(-1)?.host;
  for (const entry of oversized(watch.at(-1), day)) {
    if (entry.pid === null || entry.host !== here) continue;
    const text = await processEvidence(entry.pid);
    if (!text) continue;
    const file = `${output.replace(/\.json$/, "")}.worker-${entry.pid}.txt`;
    await writeFile(file, text);
    const slice = result.flagged?.find(item => item.kind === "oversized" && item.excerpt === entry.text);
    if (slice) slice.excerpt += `; its memory map and threads: ${file}`;
  }
  // sessions_off_high (p1623, owner 11-20 "check all threads if they are on high effort"): live sessions off the box default, per box copy.
  if (want) {
    const latestLine = watch.at(-1);
    const effort = effortOffDefault(copies.map(copy => ({ host: copy.host ?? box, text: copy.text })), want,
      host => host !== box && (!latestLine || !!hostViews(latestLine).find(view => view.name === host)?.offline || offlineAround(watch, host, now, now)));
    result.metrics.sessions_off_high = effort.off.length;
    // No sessions_off_high_unread_boxes metric: the server reads a "<metric>_*" key as work that counts soon (partLines), so the Mac's closed
    // lid started a d7 push run at 12:01Z on 11-20 that nobody could act on. The gap line below names the unread box instead.
    result.flagged ??= [];
    if (effort.off.length) result.flagged.push({ kind: "gap", excerpt: `${effort.off.length} live session${effort.off.length === 1 ? "" : "s"} not on ${want.model}/${want.thinking}: ` +
      effort.off.slice(0, 8).map(offLine).join("; ") });
    if (effort.unread.length) result.flagged.push({ kind: "gap", excerpt: `sessions_off_high reads only ${effort.read.join(" and ") || "no box"}: ${effort.unread.join(" and ")} is offline or its catalog copy is unreadable, so its sessions are unread, not 0` });
  }
  if (process.platform === "linux") {
    const slice = cpuProtectSlice(await readFile(CPU_PROTECT_STATUS, "utf8").catch(() => null), now);
    if (slice) (result.flagged ??= []).push(slice);
  }
  // The Chat system duty (d9, chat-system.ts) has counted stuck steps and stuck duties since 10-19, so this duty's job gets neither.
  delete result.metrics.stuck_steps_all;
  delete result.metrics.stuck_duties;
  if (result.flagged) result.flagged = result.flagged.filter(slice => slice.kind !== "stuck_steps" && slice.kind !== "stuck_duty");
  await writeFile(output, JSON.stringify(result, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
