import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { getAgentDir, SettingsManager } from "prime-agent";
import { piHostJobsFile } from "./checkin-load.ts";
import { sharedDataDir } from "./shared-data-dir.ts";
import { defaultDaemonSocketPath, onPiHost } from "./daemon-sdk.ts";
import { BoardStore } from "./chat-board-store.ts";
import { AGENTS_FILE, Catalog } from "./chat-catalog.ts";
import type { HostCatalogs } from "./host-catalogs.ts";
import { ChatLabels } from "./chat-labels.ts";
import { ChatReadState } from "./chat-read-state.ts";
import { ThreadHub } from "./chat-threads.ts";
import { FirstPages } from "./first-page.ts";
import { SessionAutoCompact } from "./session-autocompact.ts";
import { IdleSleepHold } from "./chat-awake.ts";
import { checkInRecord, JOB_CLEANUP_EVERY_MS } from "./chat-checkin.ts";
import { checkInSettings } from "./checkin-settings.ts";
import { checkInDuties } from "./checkin-findings.ts";
import { CLEAN_ROOM_CHATS_FILE, CLEAN_ROOM_CORRECTIONS_FILE, CorrectionLedger } from "./chat-corrections.ts";
import { routedTell, trialSources } from "./clean-room-subjects.ts";
import { claudeReader, leadSessions, markOwnerTurn, poolAdmits, pooledProviders, poolHoldsTree, poolQueueNow, readPoolClasses, readPoolStatus, setPoolPriority, treeAccountWaits, treeFreeAt } from "./chat-pool.ts";
import { leadNow, leadStore, leadWriter, relayStats } from "./chat-hosts.ts";
import { boardQueueRead, hostsQueueRead, queueReader } from "./chat-turn-queue.ts";
import { readCallHandles, readFootprints, startMacUsableWatch } from "./mac-usable-watch.ts";
import { CallWatch } from "./hung-calls.ts";
import { CallStopper, interruptCell, pidAlive } from "./hung-stop.ts";
import { HostReach } from "./host-reach.ts";
import { relayRecent, relayWatch } from "./hosts.ts";
import { closeWriters, keyedRequest } from "./daemon-write.ts";
import type { PromptCapture } from "./prompt-capture.ts";
import { readHostCapture } from "./prompt-host-capture.ts";
import { artifactsRoot, dryLeftoverSource, hostLeftovers, leftoverSource, sshLeftovers } from "./job-leftovers.ts";
import { chatPoolPriority, dutyJobIds, dutyJobPriority, PoolPriorities } from "./chat-pool-priority.ts";
import { agentQueue, type AgentQueue, type IdleEviction } from "./chat-agent-queue.ts";
import { POOL_LOG, TURN_HISTORY_FILE, turnHistory } from "./turn-history.ts";
import { briefCheckRecord, deletedJobRecord, heldNoticeRecord, jobRegistry, checkRecord, quietJobRecord, relayRecord } from "./chat-sources.ts";
import { jobResumes } from "./job-resume.ts";
import { cutJobs, interruptedRuns } from "./chat-resume.ts";
import { cutPasses, resumesNow, tailLines } from "./cut-end.ts";
import { IdleUnloader, parkChanges, providerWaits, SWEEP_EVERY_MS, takesKillOrigin, unloadRequest } from "./idle-unload.ts";
import { cellHold, messageHold, parkedUntil, readRowSlotPark } from "./slot-park.ts";
import { handOff, handoffSend, handsOffRow, systemPorts } from "./detached-handoff.ts";
import { unfinishedHandoffs } from "./orphan-services.ts";
import { readHeldTurns, readTurnSince, threadTurnSince, writeResumePending } from "./held-turns.ts";
import { routes as piHostRoutes, sendAlert, sendHeld, sendNotice, threadEntries, threadFaultCall, threadNames } from "./pi-thread-message.ts";
import { recordUnloaded, writeReceipt } from "./unloaded.ts";
import { quietMinutes } from "./quiet-minutes.ts";
import { startTmpSweep } from "./tmp-sweep.ts";
import { everyOutsideTakeover } from "./takeover-quiet.ts";
import { Chats, UNKNOWN_ACTIVE } from "./chats.ts";
import { chatDisk } from "./chat-disk.ts";
import { extensionBuild, loadRecord } from "./chat-brief.ts";
import { Duties } from "./chat-duty-run.ts";
import { primeUpdateRunning } from "./prime-update.ts";
import { treeWait } from "./duty-tree-wait.ts";
import { fixLiveReader } from "./shared/duty-fixes.ts";
import { stalledCalls } from "./shared/stalled-calls.ts";
import { archiveDutyJob, dutyJobHost, liveFolder, savedChat } from "./chat-duty-job.ts";
import { ArchiveQueue } from "./chat-archive-queue.ts";
import { DutyStore } from "./chat-duty-store.ts";
import { IdIndex } from "./id-index.ts";
import { newChatStore, type NewChatStore } from "./chat-new-chat.ts";
import { ThreadOrigins } from "./thread-origin.ts";
import { isThinkingLevel, type ChatDefaults, type ChatDefaultsInput, type IdleEvictionMinutes } from "./shared/types.ts";
import { grafanaOtel, sessionRates } from "./usage/otel.ts";
import { grafanaStore, Usage } from "./usage/store.ts";
import { cacheWatch, pendingWakes, readRunState, runStamp, startWakes, wakeLabel, waking } from "./wakes.ts";
import { BRIEFS_DIR, primeWorkers, recordModel, serviceBriefs, startBriefKeeper, unstartedJobs } from "./brief-keeper.ts";
import { opsOwner, readOwnersFor, readSetStates, startAlertBridge } from "./alert-bridge.ts";
import { startBridgeWatch } from "./alert-bridge-health.ts";
import { startAlertPoll } from "./alert-poll.ts";
import { startUptimeWatch } from "./uptime-watch.ts";
import { promptView, sessionFileFor } from "./prompt-view.ts";
import { boxSessionFile, sessionFileOf, targetStateOf, type TargetState, treeFilesOf } from "./send-once.ts";
import { AgentOutbox, spentText, stopRecords } from "./agent-outbox.ts";
import { noticeOutbox } from "./notice-outbox.ts";
import { relayHops, rowSubagent } from "./subagent-relay.ts";
import { OwnerOutbox } from "./owner-outbox.ts";
import type { AgentKind } from "./outbox.ts";
import { adoptMoved, REOPENABLE, reopenSession, sendReopening } from "./reopen-send.ts";
import { prStates } from "./pr-states.ts";
import { JOB_CANCELS_FILE, jobCancelRecord } from "./job-cancels.ts";
import { SERVICE_ARCHIVES_FILE, serviceArchiveRecord } from "./service-archives.ts";
import type { PromptView } from "./shared/prompt-view.ts";

/** The Prime Agent defaults for new sessions. The only reader and writer of settings.json in this service. */
export interface ChatDefaultsStore extends IdleEviction {
  read(): ChatDefaults;
  write(next: ChatDefaultsInput): Promise<void>;
}

export interface ChatBackend {
  catalog: Catalog;
  threads: ThreadHub;
  readState: ChatReadState;
  labels: ChatLabels;
  defaults: ChatDefaultsStore;
  /** `<dataDir>/new-chat.json`: the New chat box's start skill. */
  newChat: NewChatStore;
  chats: Chats;
  /** `<dataDir>/boards/<id>.json`: each chat's board. Changes from either writer reach the open thread as a board event. */
  boards: BoardStore;
  /** `<dataDir>/threads.json`: every thread `POST api/threads` created, both kinds. A listed id is `origin: "user"`. */
  created: IdIndex;
  /** Settings > Usage and the Throughput line: every host's and client's model calls, read from the usage store. Absent in tests that fake a backend. */
  usage?: Usage;
  /** `<dataDir>/duties/`: each chat's standing duties and their runs; the runner ticks every 30 s. Absent in tests that fake a backend. */
  duties?: Duties;
  /** Each live root's pool class (`pi-pool priority`), synced every 30 s and after a priority label change. Absent in tests that fake a backend. */
  poolPriorities?: PoolPriorities;
  /** Settings > This Mac > Agent queue: `pi-pool queue --json`, the queue switch and its two limits, and the daemon's idle unload time. Absent in tests that fake a backend. */
  agentQueue?: AgentQueue;
  /** This box's hung tool calls from the watch's newest minute (src/hung-calls.ts), which Settings > Hosts counts as hung. Absent in tests that fake a backend. */
  calls?: CallWatch;
  /**
   * `GET api/threads/<id>/prompt?via=<parent ids>`: the prompt any session's model gets (src/prompt-view.ts), a thread, a job or a subagent the
   * daemon no longer lists (`sessionFileFor`); null for a session with no session file. Absent in tests that fake a backend.
   */
  prompt?: (id: string, via?: readonly string[]) => Promise<PromptView | null>;
  /** `<dataDir>/outbox/`: the owner's sends from the composer, on disk until the daemon takes them (src/owner-outbox.ts). */
  outbox: OwnerOutbox;
  /** `<dataDir>/agent-outbox/`: every agent message the service sends, on disk until the daemon takes it (src/agent-outbox.ts). */
  messages: AgentOutbox;
  /**
   * A notice to a session: through pi-host when a live pi-host thread has the id (`sendNotice`), else through the agent outbox. The alert
   * bridge, its watchdog, the uptime watch and `api/agent/notice` send this way; absent in tests that fake a backend.
   */
  notice?: (session: string, text: string, root?: string) => Promise<"delivered" | "queued">;
  /** Stops the wake ticker and the agent outbox and waits for its disk writes; the service runs it before it closes its daemon links. */
  drainSends?: () => Promise<void>;
  /**
   * Stops everything that acts (sends, wakes, duties, check-ins, sweeps, alerts) and waits for the sends out, and keeps what answers reads:
   * the catalog, the threads, the watch and the board watch. A chat that hands over to its successor (src/chat-handoff.ts) runs it before
   * that process starts its own.
   */
  quiesce?: () => Promise<void>;
  close(): Promise<void>;
}

/**
 * The daemon's idleEvictionMinutes from the global settings file, parsed again only when the file changed (its inode, size or mtime). Prime
 * writes the file with an atomic rename, so a read needs no lock. `SettingsManager.create` takes proper-lockfile's lock, a mkdir and an rmdir
 * in ~/.prime/agent, and the idle unload, the tmp sweep, job cleanup and the rest clock read this value on the main thread at each pass. On
 * 11-04 on us-metal02 that mkdir held the chat's main thread 2.9 s at 04:28:55Z and 1.0 s at 02:39:08Z, and 15 of the CPU profiles' sample gaps
 * of 0.4 s or more on 11-03 and 11-04 sat in it; a stat writes nothing and takes no journal handle.
 */
export function idleEvictionReader(agentDir: string): () => IdleEvictionMinutes {
  const file = join(agentDir, "settings.json");
  let known: { key: string; value: IdleEvictionMinutes } | undefined;
  return () => {
    const key = fileKey(file);
    if (known?.key === key) return known.value;
    const value = SettingsManager.inMemory(settingsOf(file)).getIdleEvictionMinutes();
    known = { key, value };
    return value;
  };
}

function fileKey(file: string): string {
  try { const stat = statSync(file); return `${stat.ino}:${stat.size}:${stat.mtimeMs}`; } catch { return "missing"; }
}

/** The file's settings object; an unreadable or bad file reads as no settings, as `SettingsManager.create` loads it. */
function settingsOf(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch { return {}; }
}

/**
 * Every call builds a fresh SettingsManager, as the daemon does per session, because native sessions write the same file when a thread's model changes.
 * `agentDir` doubles as `cwd` so no project-level `.prime/agent/settings.json` shadows the global value. The idle time takes the unlocked
 * reader (`idleEvictionReader`).
 */
export function chatDefaultsStore(agentDir: string): ChatDefaultsStore {
  const manager = () => SettingsManager.create(agentDir, agentDir);
  const idleEviction = idleEvictionReader(agentDir);
  return {
    read() {
      const settings = manager();
      const level = settings.getDefaultThinkingLevel();
      return { provider: settings.getDefaultProvider() ?? null, modelId: settings.getDefaultModel() ?? null, thinkingLevel: isThinkingLevel(level) ? level : null };
    },
    async write(next) {
      const settings = manager();
      settings.setDefaultModelAndProvider(next.provider, next.modelId);
      if (next.thinkingLevel) settings.setDefaultThinkingLevel(next.thinkingLevel);
      await settings.flush();
      const failure = settings.drainErrors("global")[0];
      if (failure) throw failure.error;
    },
    idleEviction,
    async setIdleEviction(value) {
      const settings = manager();
      settings.setIdleEvictionMinutes(value);
      await settings.flush();
      const failure = settings.drainErrors("global")[0];
      if (failure) throw failure.error;
    },
  };
}

/**
 * `ownChatsOnly`: this serve does not own the live chats, so it acts only on the chats it created (`CheckInSource.owned`).
 * `scratch`: a serve on a copy of the live data dir, such as a CPU profile. Its wakes, spawn briefs, archive queue and duties are the live
 * service's, so it starts none of the loops that send, prompt, reopen, archive or write the pool, and it acts only on its own chats. On 10-18 a
 * profile serve on a copy woke 3 jobs and relayed 2 wakes through their parents at 08:25Z, which the live service also sent.
 * `replay`: a scratch serve on a recorded fake daemon (`serve --replay-daemon`), whose threads attach as a live serve's do.
 * `hosts`: the other boxes in hosts.json, whose sessions join the catalog and whose commands go to their own daemons.
 * `copyFile`: where this box's session copy is kept across restarts (`SessionPeer`), so a restart serves the sidebar before any list.
 * `saveAgents`: the chats' agents go to AGENTS_FILE in the data dir at the stop, so the next start answers agents reads before its first projection.
 * `listInWorker`: each full list of this box's and the other boxes' sessions runs in a worker thread (`Catalog.listsInWorker`, `HostCatalogs.listsInWorker`).
 * `watchFrom`: the minute watch starts when it resolves: a start that takes over from a running chat (src/chat-handoff.ts) leaves the watch to
 * that chat until it answers the port, so one process writes each minute's line.
 */
export async function createChatBackend(options: { socketPath?: string; dataDir?: string; agentDir?: string; ownChatsOnly?: boolean; scratch?: boolean; replay?: boolean; hosts?: HostCatalogs | null; copyFile?: string | null; saveAgents?: boolean; listInWorker?: boolean; watchFrom?: Promise<void> } = {}): Promise<ChatBackend> {
  const scratch = options.scratch === true;
  // A replay serve runs the loops a live start runs whose only effects are daemon commands, which all reach the recorded fake daemon, and
  // writes in its data dir copy. Whatever reaches past those (job leftovers, GitHub, the spawn ledger, Grafana, duty measures,
  // compaction) stays off or dry. `quiet` is a scratch serve without it.
  const replay = scratch && options.replay === true;
  const quiet = scratch && !replay;
  const ownChatsOnly = options.ownChatsOnly === true || scratch;
  const socketPath = options.socketPath ?? defaultDaemonSocketPath();
  const agentDir = options.agentDir ?? getAgentDir();
  const dataDir = options.dataDir ?? join(agentDir, "browser-chat");
  const treeWorker = primeWorkers(join(agentDir, "daemon-workers"));
  const readState = new ChatReadState(join(dataDir, "read-state.json"));
  const labels = new ChatLabels(join(dataDir, "labels.json"));
  const defaults = chatDefaultsStore(agentDir);
  const newChat = newChatStore(join(dataDir, "new-chat.json"));
  await readState.snapshot().catch(() => null);
  const index = new IdIndex(join(dataDir, "chats.json"), "Chat index");
  const created = new IdIndex(join(dataDir, "threads.json"), "Thread index");
  let chats: Chats;
  // While a chat or one of its jobs works, the service keeps the Mac from idle sleep (10-05: a battery sleep stopped every chat and job).
  const awake = new IdleSleepHold(line => process.stderr.write(`${new Date().toISOString()} ${line}\n`));
  const cleanRoomChats = new IdIndex(join(dataDir, CLEAN_ROOM_CHATS_FILE), "Clean-room chat index");
  const dutyLog = (line: string) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  const relays = relayRecord(join(dataDir, "relayed.json"));
  if (options.hosts) options.hosts.listsInWorker = options.listInWorker === true;
  const catalog = new Catalog(socketPath, readState, labels, { ids: () => chats.ids(), checkIns: () => chats.checkIns(), links: (id, name) => chats.links(id, name), briefs: () => chats.briefs(), archivedIds: () => chats.archivedIds(), roster: children => { if (!quiet) void relayHops(relays, [...children.values()].flat(), dutyLog).catch(error => dutyLog(`relay: hops: ${error instanceof Error ? error.message : String(error)}`)); return chats.roster(children); } }, new ThreadOrigins(created, cleanRoomChats), options.hosts ?? null, options.copyFile ?? null, options.saveAgents ? join(dataDir, AGENTS_FILE) : null);
  catalog.listsInWorker = options.listInWorker === true;
  const boards = new BoardStore(dataDir);
  const corrections = new CorrectionLedger(sharedDataDir(dataDir));
  const threads = new ThreadHub(socketPath, catalog, () => defaults.read(), async id => (await chats.ids()).has(id) ? boards.read(id) : undefined,
    { minutes: () => defaults.idleEviction(), held: async (id: string): Promise<boolean> => (await duties.view(id)).some(duty => duty.running),
      file: join(dataDir, "idle-clocks.json") }, new FirstPages(join(dataDir, "first-pages")), quiet, join(dataDir, "saved-archive-queue.json"));
  // Prime writes owner_stop or owner_archive for every archive the service sends, so the service's own archives carry their reason here.
  if (!quiet) threads.serviceArchives = serviceArchiveRecord(join(dataDir, SERVICE_ARCHIVES_FILE));
  const registry = jobRegistry(join(dataDir, "chat-jobs.json"));
  const poolPriorities = new PoolPriorities({ rows: () => catalog.rows(), duties: rows => dutyJobIds(rows, registry), read: readPoolClasses, set: setPoolPriority,
    log: line => process.stderr.write(`${new Date().toISOString()} ${line}\n`) });
  // Each chat's duties: every run starts one duty job linked to the chat. The standing ones are scheduled here; the built-in check-in duty is
  // scheduled and measured in Chats and handed here, and its card edits the check-in setting.
  const settings = checkInSettings(join(dataDir, "check-in-settings.json"));
  // A finished duty job's archive runs in the background with retries, so a slow daemon never holds up the next job's start.
  const archives = new ArchiveQueue({ path: join(dataDir, "duty-archive-queue.json"), archive: archiveDutyJob(threads, () => catalog.rows(), () => primeUpdateRunning(agentDir, socketPath)), log: dutyLog, ...quiet ? { tickMs: 0 } : {} });
  const queueReading = boardQueueRead;
  // A Mac chat's jobs wait in the Mac's pool, so its check-in, its agents and its duties read every box's queue (`hostsQueueRead`).
  const hostsReading = hostsQueueRead(queueReading, () => catalog.remoteHosts().map(({ host }) => () => relayStats(host)));
  const queued = queueReader(hostsReading);
  const poolWaiting = async (): Promise<Set<string>> => {
    const pool = await hostsReading().catch(() => null);
    return new Set([...pool?.working ?? [], ...pool?.queued ?? []].map(entry => entry.session));
  };
  /** A session's queued input and whether its worker is busy, from the daemon's get_state; null when the daemon did not answer. */
  const workerQueue = async (session: string, host?: string | null): Promise<TargetState | null> => {
    const client = await (host ? catalog.hostClient(host) : catalog.daemonFor(session)).catch(() => null);
    const response = client && await client.request({ type: "get_state", activeSessionId: session }, 30_000, { recoverable: false }).catch(() => null);
    if (!response) return null;
    if (!response.success) return REOPENABLE.test(response.error) ? { queued: [], busy: false } : null;
    return targetStateOf(response.data);
  };
  // The sessions in one tool call past STALL_MS on every box, with the process this box's watch (`calls`) sees under each, for the duty
  // runner's fix steps and the check-in's owners (src/shared/stalled-calls.ts).
  const stalls = (now: number) => stalledCalls([...catalog.daemonRows(), ...catalog.remoteHosts().flatMap(({ rows }) => rows)], now, session => calls.process(session));
  const fileOfSession = (id: string) => boxSessionFile(id, { agentDir, elsewhere: session => !!catalog.hostOf(session),
    copy: async session => { const summary = await catalog.summary(session); return summary ? catalog.localFile(summary) : null; },
    listed: async session => (await catalog.summary(session))?.sessionFile });
  const dutyJobs = dutyJobHost({ threads, archives, rows: () => catalog.rows(), refresh: () => catalog.refresh(), registry,
    saved: async id => { const file = await fileOfSession(id); return file ? savedChat(file) : null; }, sessionFile: fileOfSession,
    treeFiles: id => treeFilesOf(id, agentDir),
    ...quiet ? {} : { briefs: serviceBriefs(join(dataDir, BRIEFS_DIR), fileOfSession) },
    schedules: () => catalog.schedulesNow(), held: () => chats.poolHeldSessions(), queue: hostsReading,
    waking: async id => { const owed = (await pendingWakes(join(dataDir, "wakes"), Date.now())).filter(wake => wake.session === id || wake.root === id); return owed.length ? `waits on ${wakeLabel(owed)}` : null; },
    treeWait: (id, scheduled) => treeWait(id, { sessions: tree => catalog.tree(tree), queue: workerQueue, relay: sessions => agentOutbox.outbox.pending(entry => sessions.has(entry.threadId) || (entry.root !== undefined && sessions.has(entry.root))),
      wakes: () => pendingWakes(join(dataDir, "wakes"), Date.now()), held: () => chats.poolHeldSessions() }, scheduled),
    board: id => join(boards.dir, id + ".json"), log: dutyLog,
    started: async (id, chat, name) => poolPriorities.set(id, dutyJobPriority(name, chatPoolPriority((await labels.snapshot()).threads[chat.id]?.priority ?? 0))) });
  const duties = new Duties(new DutyStore(dataDir), { isChat: async id => (await chats.ids()).has(id), log: dutyLog, ...quiet ? { tickMs: 0 } : {},
    ...replay ? { precheckCommand: () => ["/bin/sh", "-c", 'printf \'{"metrics":{}}\' > "$OUTPUT_FILE"'] } : {},
    board: id => boards.read(id), chats: async () => catalog.rows(), applyBoard: async (id, ops) => { await boards.apply(id, ops, "agent"); },
    fixLive: fixLiveReader({ rows: () => catalog.rows(), asleep: async now => (await pendingWakes(join(dataDir, "wakes"), now)).map(wake => wake.session),
      pool: poolWaiting, held: () => chats.poolHeldSessions(),
      stalls }),
    priority: async id => chatPoolPriority((await labels.snapshot()).threads[id]?.priority ?? 0),
    // `reach` is made below with the watch's; the runner asks it only from its first tick on.
    hostOnline: async name => catalog.remoteHosts().some(({ host }) => host.name === name) && (await reach.reach(name)).online,
    jobs: dutyJobs, poolAdmits, poolHolds: tree => poolHoldsTree(tree),
    writerFreeAt: async tree => { const provider = defaults.read().provider; return provider && (pooledProviders as readonly string[]).includes(provider) ? treeFreeAt(tree, provider) : null; },
    updating: () => primeUpdateRunning(agentDir, socketPath), tell: routedTell(trialSources(dataDir, { archived: () => chats.archivedIds(), rows: () => catalog.rows(), runs: (id): Promise<readonly { job?: { id: string } }[]> => duties.store.runs(id) }),
      { notice: (id, text) => chats.notice(id, text), job: (session, text) => agentOutbox.deliver(session, text, session) }, dutyLog),
    message: (session, tree, text) => agentOutbox.deliver(session, text, tree),
    checkIn: { view: id => chats.checkInView(id), run: (id, trigger, rerunOf) => chats.runCheckIn(id, trigger, rerunOf), measure: id => chats.measureCheckIn(id),
      set: async (id, change, actor) => { const view = await chats.setCheckIn(id, change, actor); if (view) await catalog.notify(); return view; } } });
  // A gone job's leftovers end on the box whose daemon runs its folder's session; a replay serve stops nothing anywhere.
  const jobEnds = hostLeftovers({ local: replay ? dryLeftoverSource : leftoverSource, remote: replay ? undefined : sshLeftovers, self: () => catalog.selfHostName(),
    hostNamed: name => catalog.remoteHosts().find(({ host }) => host.name === name)?.host ?? null, online: async host => (await reach.reach(host.name)).online,
    hostOf: id => { const name = catalog.hostOf(id); return name ? catalog.remoteHosts().find(({ host }) => host.name === name)?.host ?? null : null; } });
  // Only the serve that owns the live chats writes the turn queues' lead lists: each box gets the chats it runs, this one locally, the others
  // through their relays.
  const lead = ownChatsOnly ? null : leadWriter({ hostOf: id => catalog.hostOf(id), remotes: () => catalog.remoteHosts().map(({ host }) => host), local: leadSessions, log: dutyLog,
    current: host => leadNow(host, poolQueueNow), store: leadStore(join(dataDir, "lead-written.json")) });
  const writeLead = (ids: readonly string[], every?: boolean) => lead!(ids, every);
  // The server's notices to chats wait on disk until the daemon takes them (src/notice-outbox.ts); a scratch serve keeps its own folder.
  const notices = noticeOutbox(join(dataDir, quiet ? "notice-outbox-scratch" : "notice-outbox"), threads, dutyLog, {
    held: async entry => { const host = catalog.hostOf(entry.threadId); return !!host && !(await reach.reach(host)).online; } });
  // The job sweep's place, so a pass a chat restart cut is picked up by the next one (InterruptedRuns.journal).
  if (!replay) interruptedRuns.journal = join(dataDir, "resume-journal.json");
  let stopping = (_session: string): Promise<boolean> | undefined => undefined;
  chats = new Chats(index, threads, id => catalog.summary(id), extensionBuild(), loadRecord(join(dataDir, "extension-loads.json")),
    { board: id => boards.read(id), rows: () => catalog.rows(), memory: checkInRecord(join(dataDir, "check-ins.json")), registry,
      correctionChecks: checkRecord(join(dataDir, "correction-checks.json")),
      briefChecks: briefCheckRecord(join(dataDir, "brief-checks.json")), deletedJobs: deletedJobRecord(join(dataDir, "deleted-jobs.json")), quietJobs: quietJobRecord(join(dataDir, "quiet-jobs.json")),
      heldNotices: heldNoticeRecord(join(dataDir, "held-notices.json")), notices, cancels: jobCancelRecord(join(dataDir, JOB_CANCELS_FILE)),
      leftovers: (dir, session) => jobEnds.leftovers(dir, session),
      deletedLeftovers: (chat, away) => jobEnds.deleted(chat, away),
      waking: session => waking(join(dataDir, "wakes"), session), unloading: session => stopping(session), relayed: relays, updating: () => primeUpdateRunning(agentDir, socketPath), wakes: now => pendingWakes(join(dataDir, "wakes"), now), stalls,
      resumes: { store: jobResumes(join(dataDir, "job-resumes")), applyBoard: (id, ops) => boards.apply(id, ops, "agent") },
      // resume_paused.py hands its continues to the live chat service's agent outbox, so a replay serve only reads the cut jobs.
      interrupted: replay ? async () => { await cutJobs(dataDir, [...await chats.ids()], artifactsRoot()); return null; } : async (isJob, owners) => interruptedRuns.resumeJobs(isJob, id => threads.reopenFailed(id), owners, cut => writeResumePending(dataDir, cut, Date.now()),
        await cutJobs(dataDir, [...await chats.ids()]), async id => {
          await threads.abort(id);
          await threads.settled(id);
          // A native abort holds the session's input until the next human prompt; reopen it so the continue gets through (as Resume does).
          await threads.resumeQueue(id).catch(() => {});
        }),
      held: now => readHeldTurns(dataDir, now), artifacts: id => chatDisk(catalog, id), ...onPiHost ? { piHostJobs: piHostJobsFile(agentDir) } : {},
      // `reach` is made below with the watch's; the check-in asks it only from its first tick on.
      hostAway: async name => {
        const host = catalog.remoteHosts().find(({ host }) => host.name === name)?.host;
        const read = host ? await reach.reach(name) : null;
        return host && read && !read.online ? { name, ...read.lastSeen ? { lastSeen: read.lastSeen } : {} } : null;
      },
      unstarted: async now => unstartedJobs(join(dataDir, BRIEFS_DIR), now, treeWorker),
      settings, claude: claudeReader(), poolAdmits, poolHeldFile: join(dataDir, "pool-held.json"), queue: queued,
      awake: working => awake.update(working), corrections: () => corrections.read(), duty: duties,
      cleanRoom: async id => (await cleanRoomChats.ids()).includes(id) ? new CorrectionLedger(dataDir, CLEAN_ROOM_CORRECTIONS_FILE).read() : null, duties: id => checkInDuties(duties.store, id, async other => (await chats.ids()).has(other)),
      noDuties: async id => (await duties.store.read(id)).noDuties,
      dutyJobs: async id => (await duties.store.runs(id)).flatMap(run => run.job ? [run.job.id] : []),
      dutyRuns: id => duties.store.runs(id), prs: replay ? async () => new Map() : prStates(),
      archived: new IdIndex(join(dataDir, "archived-chats.json"), "Archived chat index"), cleanRoomChats,
      ...(lead ? { lead: ids => writeLead(ids, true) } : { owned: new IdIndex(join(dataDir, "own-chats.json"), "Own chat index") }), ...quiet ? { tickMs: 0 } : {} },
    line => process.stderr.write(line + "\n"));
  chats.briefChanged = () => { void catalog.notify().catch(() => {}); };
  // A chat that quiesced to hand over acts no more: its successor's catalog sees the same cuts and supervisor changes.
  let quiesced = false;
  catalog.onCut(cut => {
    if (quiesced) return;
    const now = Date.now();
    if (resumesNow(cut, now)) for (const at of cutPasses(cut, now)) chats.interruptedAt(at);
  });
  catalog.onSupervisorChange(() => {
    if (quiesced) return;
    dutyLog("chats: the Prime daemon has a new supervisor; the pass over interrupted jobs runs soon");
    chats.interruptedSoon();
  });
  const unwatchBoards = boards.watch((id, board) => {
    threads.setBoard(id, board);
    if (!quiet && !quiesced) void duties.boardChanged(id, board).catch(error => dutyLog(`duties: board change of ${id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
  },
    error => process.stderr.write(`boards: ${error instanceof Error ? error.message : String(error)}\n`));
  // A chat over 100 MB is compacted after its Prime compaction, in a child process (src/session-autocompact.ts). Another box's chat is left to that box.
  const autoCompact = new SessionAutoCompact({ socketPath, log: dutyLog });
  const unobserveCompaction = scratch ? () => {} : threads.observe({ live: () => {}, children: () => {}, idle: () => {},
    compacted: (id, file) => {
      if (catalog.hostOf(id) !== null) return;
      void chats.ids().then(ids => ids.has(id) ? autoCompact.compacted(id, file) : null).catch(error => dutyLog(`session compact ${id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
    } });
  // Settings > Usage reads every host's and client's calls from the usage store (src/usage/store.ts), the Agents card's per-session tok/s
  // reads Prime's own counters in prod otel (src/usage/otel.ts); neither is queried until a page subscribes or the Agents card asks for rates.
  const grafana = join(sharedDataDir(dataDir), "grafana-alerts.json");
  const usage = new Usage(grafanaStore(grafana), Date.now, line => process.stderr.write(`${line}\n`));
  catalog.ratesSource = sessionRates(grafanaOtel(grafana));
  catalog.queueSource = async () => (await queued()).queued;
  catalog.accountWaitSource = (asks, now) => treeAccountWaits(asks, now);
  catalog.wakesSource = now => pendingWakes(join(dataDir, "wakes"), now);
  catalog.linkSessions = (id, links) => boards.linkSessions(id, links)
    .catch(error => { process.stderr.write(`boards: ${id}: ${error instanceof Error ? error.message : String(error)}\n`); });
  // Which other boxes Tailscale reads offline (src/host-reach.ts), for the watch and the outbox, which leave such a box alone until it is back.
  const reach = options.hosts?.reach ?? new HostReach({ addressOf: name => catalog.remoteHosts().find(({ host }) => host.name === name)?.host.address, log: dutyLog });
  // One watch line a minute with this box's numbers and, through each relay, every other box's (src/mac-usable-watch.ts HostWatchLine). Each
  // line names its box, by the short hostname when hosts.json does not: release-516eb84 read no hosts.json from 20:11Z to 20:13Z on 10-29, wrote
  // us-metal02's lines with no box, and d1 read them as the Mac's.
  const calls = new CallWatch();
  // A hung call's bash() commands, or else its cell, get stopped so the call returns, on a live serve only; the session hears why through the
  // outbox, which is made below and first used once a call has been silent an hour.
  const stop = new CallStopper({ handles: readCallHandles, kill: (pid, signal) => { process.kill(pid, signal); }, interrupt: interruptCell, alive: pidAlive,
    log: dutyLog,
    tell: (session, root, text) => agentOutbox.deliver(session, text, root) });
  const startWatch = () => startMacUsableWatch({ dataDir, rows: () => catalog.daemonRows(), chats: () => chats.ids(), title: id => catalog.title(id),
    idleClock: id => threads.idleClock(id), holds: id => threads.jobsHold(id),
    queue: queueReading, log: dutyLog, calls, ...scratch ? {} : { stop }, host: catalog.selfHostName() ?? hostname().split(".")[0]!.toLowerCase(),
    remotes: () => catalog.remoteHosts().map(({ host, rows }) => ({ name: host.name, rows, read: pids => relayWatch(host, pids), recent: since => relayRecent(host, since), reach: () => reach.reach(host.name) })) });
  const stopWatch = ownChatsOnly && !replay ? async () => {} : options.watchFrom ? startLater(options.watchFrom, startWatch) : startWatch();
  // Every agent message the service sends waits on disk until the daemon takes it, and one that may have gone is looked for before it goes
  // again (src/agent-outbox.ts). A scratch serve keeps its own folder, so it never delivers the live service's messages.
  /** The root session pi-pool keys a session's tree by: its topmost listed parent. */
  const poolRoot = async (session: string): Promise<string> => {
    let id = session;
    for (let depth = 0; depth < 8; depth++) {
      const parent = (await catalog.summary(id))?.parentSessionId;
      if (!parent || parent === id) break;
      id = parent;
    }
    return id;
  };
  const agentOutbox = new AgentOutbox(join(dataDir, quiet ? "agent-outbox-scratch" : "agent-outbox"), { log: dutyLog, hostOf: session => catalog.hostOf(session), reach: host => reach.reach(host),
    slotPark: async session => {
      const summary = await catalog.summary(session);
      const park = (await readRowSlotPark(summary)).park;
      const provider = summary?.model?.provider;
      // Past its slot, a message to a session on this box waits while pi-pool lets its tree in at no open cell (src/slot-park.ts cellHold).
      return messageHold(park, session, Date.now(), await queued()) ?? (catalog.hostOf(session) || !provider ? null :
        await cellHold(park, async () => poolAdmits(await poolRoot(session), provider, (threads, options) => readPoolStatus(threads, { ...options, maxAgeMs: 30_000 }))));
    },
    synced: () => catalog.hostsSynced(), subagentOf: async session => rowSubagent(await catalog.summary(session)),
    relayed: (session, at) => relays.add(session, at), stopped: stopRecords(dataDir),
    updateWindow: (host, error) => threads.updateWindow(host, error),
    thread: async (session, text, entry) => sendHeld(await piHostRoutes(), session, text, entry),
    // A message that ended at MAX_MISSES is told to owners.json's fallback owner, except one to that owner, whose notice would end the same way.
    spent: (entry, reason) => {
      void owners().then(opsOwner).then(ops => entry.threadId === ops.session ? undefined : noticeTo(ops.session, spentText(entry, reason), ops.session))
        .catch(error => dutyLog(`outbox: notice of ${entry.id}: ${error instanceof Error ? error.message : String(error)}`));
    },
    // Each try goes with the command id of the try before it whose answer never came, so the daemon runs the send once (src/daemon-write.ts).
    send: async (session, text, host, write = {}) => {
      const response = await sendReopening(session, async target => keyedRequest(await (host ? catalog.hostClient(host) : catalog.daemonFor(session)), { type: "send_message", targetActiveSessionId: target, message: text }, write, 30_000),
        id => reopenSession(catalog, { agentDir, ...replay ? {} : { adopt: (root: string) => adoptMoved(root, agentDir) } }, id), dutyLog);
      if (response.success) return "sent";
      // A subagent still unreachable after the reopen is relayed through its parent (AgentOutbox).
      if (REOPENABLE.test(response.error)) return "gone";
      throw new Error(response.error);
    },
    target: workerQueue,
    // Another box's session reads this box's relay copy of its file, since the path on that box does not open here: until 10-19 every landed
    // and obsolete check of a Mac target read nothing, and a lost head to 01a15427 held 15 messages for over an hour.
    fileOf: async session => {
      if (!catalog.hostOf(session)) return await sessionFileFor(session, { listed: async id => (await catalog.summary(id))?.sessionFile, dataDir, agentDir }) ?? sessionFileOf(session, agentDir);
      const summary = await catalog.summary(session);
      return (summary && await catalog.localFile(summary)) ?? null;
    },
    open: async session => {
      const summary = await catalog.summary(session);
      return !!summary && !summary.workerState && await reopenSession(catalog, { agentDir }, session);
    },
    startRoot: async root => {
      if (!await reopenSession(catalog, { agentDir }, root)) throw new Error(`no session file for root ${root.slice(0, 8)}`);
    } });
  const agentMessage = { deliver: (session: string, text: string, root?: string, kind?: AgentKind, setAt?: number) => agentOutbox.deliver(session, text, root, kind, setAt) };
  const cacheStale = cacheWatch(dutyLog);
  const stopWakes = quiet ? () => {} : startWakes({ dir: join(dataDir, "wakes"), runState: replay ? (async () => ({ done: false })) : (on => readRunState(on, undefined, cacheStale)),
    stamp: runStamp, log: dutyLog, ...agentMessage });
  const stopBriefs = quiet ? () => {} : startBriefKeeper({ dir: join(dataDir, BRIEFS_DIR), worker: treeWorker, log: dutyLog, ...agentMessage,
    restart: async (record, text) => {
      const chat = await dutyJobs.chat(record.root);
      if (!chat) throw new Error(`no chat ${record.root.slice(0, 8)}`);
      return (await dutyJobs.start(chat, record.name || record.id, text(chat.name), undefined, recordModel(record))).id;
    } });
  // The bridge's escalations, tells, watchdog lines and uptime pages go to a pi-host thread through pi-host and to a Prime session through the
  // agent outbox: owners.json's fallback owner has been devops guy's pi-host thread since 11-26. While pi-host does not answer, the notice
  // waits in the agent outbox, which hands it to pi-host once the thread is listed again (`AgentOutboxDeps.thread`).
  const noticeTo = async (session: string, text: string, root?: string): Promise<"delivered" | "queued"> => {
    const direct = await sendNotice(await piHostRoutes(), session, text).catch((error: unknown) => {
      dutyLog(`notice to ${session.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}; the agent outbox holds it`);
      return false;
    });
    if (direct) return "delivered";
    await agentOutbox.deliver(session, text, root);
    return "queued";
  };
  const notice = { deliver: async (session: string, text: string, root?: string): Promise<void> => { await noticeTo(session, text, root); } };
  const grafanaConfig = join(sharedDataDir(dataDir), "grafana-alerts.json");
  // auto-sns-agent's ops/alert-relay/owners.json: every alert route, and its `fallback` owner, who gets escalations and watchdog lines.
  const owners = () => readOwnersFor(grafanaConfig, homedir());
  const statusFile = join(homedir(), ".cache/virev/alert-bridge-status.json");
  const alertPoll = ownChatsOnly ? null : startAlertPoll({ grafanaConfig, sessionsDir: join(agentDir, "sessions"), statusFile }, dutyLog);
  const stopAlerts = !alertPoll ? () => {} : startAlertBridge({ file: join(dataDir, "alert-bridge.json"),
    alerts: () => alertPoll.alerts(),
    owners, routing: error => alertPoll.owners(error), hasBoard: async session => (await boards.read(session)) !== null,
    // A pi-host thread's duties are its agent's in apps/chat, which Prime's duty store does not hold.
    firingCall: async chatId => {
      const own = await duties.store.list(chatId);
      if (!own.length) return (await threadNames(await piHostRoutes())).has(chatId) ? threadFaultCall(chatId) : null;
      const duty = own.find(duty => duty.status === "active" && duty.firingCall);
      return duty?.firingCall ? { command: duty.firingCall, cwd: liveFolder(duty.precheck.cwd) } : null;
    },
    threads: { list: async () => threadNames(await piHostRoutes()), send: async (thread, text, requestId) => sendAlert(await piHostRoutes(), thread, text, requestId),
      turn: async (thread, since) => threadTurnSince(await threadEntries(await piHostRoutes(), thread), since, provider => treeFreeAt(`pi-durable:${thread}`, provider), Date.now()) },
    jobTurn: async (job, since) => {
      const file = await sessionFileFor(job.id, { listed: async id => (await catalog.summary(id))?.sessionFile, dataDir, agentDir }) ?? await sessionFileOf(job.id, agentDir);
      return file ? readTurnSince(file, since) : { ran: false };
    },
    held: async session => messageHold((await readRowSlotPark(await catalog.summary(session))).park, session, Date.now(), await queued()) !== null,
    setStates: alert => readSetStates(grafanaConfig, alert),
    log: dutyLog, ...notice });
  const stopBridgeWatch = !alertPoll ? () => {} : startBridgeWatch({ health: alertPoll.health, statusFile, configFile: grafanaConfig,
    ops: async () => opsOwner(await owners()), alerting: alerting => alertPoll.alerting(alerting), log: dutyLog, ...notice });
  // The off-box page for crawler.virev.ai and api.virev.ai, which needs neither us-metal01 nor obs.virev.ai (src/uptime-watch.ts).
  const stopUptime = ownChatsOnly ? () => {} : startUptimeWatch({ stateFile: join(dataDir, "uptime-watch.json"), overrideFile: join(dataDir, "uptime-targets.json"),
    owners, log: dutyLog, ...notice });
  // An idle root job, dormant chat or subagent stops after the quiet window, a session that ended its task after ENDED_MS, a job or chat
  // asleep in Prime's provider retry once pi-pool holds its tree past POOL_LEAD_MS, and a job or chat in Prime's quota park at once,
  // since Prime's own sweeps fail under load and count a retry as work. A quiet worker that grew past RECYCLE_OWN_BYTES is recycled. Each sweep starts its stops at once and does not wait for a slow kill
  // (src/idle-unload.ts IdleUnloader). Every box's idle sessions stop from here, since the chat service is the one place that knows which chats
  // a tab or the pool holds.
  const unloader_ = new IdleUnloader({
    rows: () => [...catalog.daemonRows(), ...catalog.remoteRows()],
    localRows: () => catalog.daemonRows(),
    remoteBoxes: () => catalog.remoteHosts().map(({ host, rows }) => ({ host: host.name, rows, recycles: takesKillOrigin(catalog.helloOf(host.name) ?? {}) })),
    // The one quiet window (src/quiet-minutes.ts, 15 min by default) that d7's quiet_agent_gb judges; idle eviction off stops none.
    idleMs: () => defaults.idleEviction() === "off" ? null : quietMinutes(dataDir) * 60_000,
    // The daemon's wake scan reads the sessions root for schedules, so a heartbeat job there loads again for its next tick after a stop.
    sessionsDir: join(agentDir, "sessions"),
    chats: () => chats.ids(),
    dormant: id => threads.isDormant(id),
    updating: () => primeUpdateRunning(agentDir, socketPath),
    pool: () => poolWaiting(),
    waking: async now => new Set((await pendingWakes(join(dataDir, "wakes"), now).catch(() => [])).map(wake => wake.session)),
    // A session asleep in Prime's provider retry stops when its transcript ends on the failed reply and pi-pool serves its tree (keyed by the
    // root session) only past POOL_LEAD_MS. Only this box's sessions: another box's pool decides for its own. The job sweep's resume
    // pass continues a job once the pool or the token hook lets its tree in (resume_paused.py unload_stop_holds), and a chat's revive reopens
    // the chat once pi-pool admits it (Chats.revive).
    held: (rows, now, idleMs) => providerWaits(rows, now, idleMs, { all: catalog.daemonRows(), local: row => !catalog.hostOf(row.sessionId),
      tail: async file => (await tailLines(file, 64 * 1024)).join("\n"), read: threads => readPoolStatus(threads, { maxAgeMs: 60_000 }) }),
    // A session in Prime's quota or slot park stops at once: its durable quota-resume job or pi-pool loads it again (src/slot-park.ts
    // parkedUntil). Only this box's sessions, whose transcripts this box holds.
    parked: async (rows, now) => new Map((await Promise.all(rows.filter(row => !catalog.hostOf(row.sessionId) && row.sessionFile).map(async row => {
      const until = parkedUntil(await readRowSlotPark(row), now);
      return until === null ? [] : [[row.sessionId, until] as const];
    }))).flat()),
    release: id => threads.restAsleep(id),
    attaching: id => threads.attaching(id),
    own: async (pids, host) => {
      const remote = host === undefined ? undefined : catalog.remoteHosts().find(box => box.host.name === host)?.host;
      if (host !== undefined && !remote) return new Map();
      const footprints = remote ? (await relayWatch(remote, pids)).footprints ?? { workers: {} } : await readFootprints([...pids]);
      return new Map(Object.entries(footprints.workers).map(([pid, worker]) => [Number(pid), worker.own ?? 0] as const));
    },
    restNow: (id, quietMs) => threads.restNow(id, quietMs),
    title: id => catalog.title(id),
    // Only a file on this box can be rewritten as active after a bare kill, so another box's session is never killed by a daemon without
    // kill_origin (src/idle-unload.ts NO_BARE_KILL).
    request: (row, type) => unloadRequest(catalog.clientFor(row.activeSessionId!), row.activeSessionId!, type, !catalog.hostOf(row.sessionId)),
    stopped: async (row, isChat, since) => {
      await recordUnloaded(dataDir, [row.sessionId], Date.now()).catch(error => dutyLog(`idle unload: record ${row.sessionId}: ${error instanceof Error ? error.message : String(error)}`));
      // The daemon's kill writes the archived state, which would hide the session from agent_message and the list. Every session it stopped
      // is rewritten as active, not only chats and threads.json threads: on 10-18 the jobs 'parity prod promote 12' and 'meta ads advertisers
      // push' stayed archived after the 12:53:07Z sweep. A chat he archived stays archived, and so does a thread an archive reached since `since`.
      const listed = isChat || !(await chats.archivedIds()).has(row.sessionId);
      if (listed) await threads.keepListed(row.sessionId, since).catch(error => dutyLog(`idle unload: keep listed ${row.sessionId}: ${error instanceof Error ? error.message : String(error)}`));
    },
    receipt: entry => writeReceipt(dataDir, entry),
    // A root session on this box whose daemon lists detached_handoff hands its detached services to systemd scopes of their own, and then its
    // kernel is freed (src/detached-handoff.ts `handsOffRow`). Every other session keeps the old rule.
    handsOff: row => handsOffRow(row, { local: !catalog.hostOf(row.sessionId), hello: catalog.helloOf(null) }),
    handOff: async (row, resume) => {
      const outcome = await handOff(row, systemPorts(catalog.clientFor(row.sessionId), undefined, handoffSend(catalog.socketPathFor(null))), resume);
      return outcome === null ? null : outcome.done ? { done: true } : { done: false, error: outcome.error };
    },
    unfinishedHandoffs: () => unfinishedHandoffs(),
    log: dutyLog,
    now: () => Date.now(),
  });
  stopping = session => unloader_.stopping(session);
  let unloading = false;
  const unloader = ownChatsOnly && !replay ? undefined : everyOutsideTakeover(() => {
    if (unloading) return;
    unloading = true;
    void unloader_.sweep().catch(error => dutyLog(`idle unload: ${error instanceof Error ? error.message : String(error)}`)).finally(() => { unloading = false; });
  }, SWEEP_EVERY_MS);
  unloader?.unref();
  // A row that reads parked on its provider quota between sweeps is planned for at once, so the session stops seconds after its park.
  const parkSeen = new Map<string, string>();
  // A chat that moves box leaves or joins this box's rows, so each row change splits the chat list again and writes the two boxes it changed.
  const stopLeadWatch = !lead ? () => {} : catalog.onDaemonRows(() => { void chats.ids().then(ids => writeLead([...ids])).catch(() => {}); });
  const stopQuietWatch = !unloader ? () => {} : catalog.onDaemonRows(() => { void unloader_.quieted(parkChanges(parkSeen, catalog.daemonLiveRows())); });
  // /tmp is a tmpfs on Linux, so what nobody holds or names there is RAM or swap that no work uses (src/tmp-sweep.ts).
  const stopTmpSweep = ownChatsOnly || process.platform !== "linux" ? () => {} : startTmpSweep({ rows: () => catalog.daemonRows(),
    waking: async () => new Set((await pendingWakes(join(dataDir, "wakes"), Date.now()).catch(() => [])).map(wake => wake.session)),
    idleMs: () => { const minutes = defaults.idleEviction(); return minutes === "off" ? null : minutes * 60_000; }, log: dutyLog, everyMs: JOB_CLEANUP_EVERY_MS });
  const prioritySync = quiet ? undefined : setInterval(() => { void poolPriorities.sync(); }, 30_000);
  prioritySync?.unref();
  if (!quiet) void poolPriorities.sync();
  // An owner send to a session on this box marks its turn in this box's pi-pool; another box's relay marks its own (ThreadHub.prompt `owner`).
  threads.markOwnerTurn = id => markOwnerTurn(id).catch(error => { dutyLog(`turn queue: owner turn for ${id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`); });
  // A scratch serve's data dir is a copy of the live one, so it keeps its own outbox: the live service delivers the sends in "outbox".
  const outbox = new OwnerOutbox(join(dataDir, scratch ? "outbox-scratch" : "outbox"), { threads, chats, catalog }, dutyLog);
  // A session on another box has its capture on that box, where its worker's user-history extension writes it, so the Prompt view reads it
  // through that box's relay. On 10-22 frontend bro on the Mac showed "rebuilt" here while its Mac capture was 2 minutes old.
  // The read starts at once, beside the copy of the session file that `catalog.summary` brings up to date, so the two relay reads overlap:
  // the row comes from the other box's list, which needs no copy.
  const hostCapture = async (id: string): Promise<{ read: Promise<PromptCapture | null> } | null> => {
    const name = catalog.hostOf(id);
    const host = name ? catalog.hostEntry(name) : undefined;
    if (!host) return null;
    const summary = catalog.remoteRows().find(row => row.sessionId === id) ?? await catalog.summary(id);
    const path = summary && catalog.daemonPath(summary);
    if (!path) return null;
    return { read: readHostCapture(host, path, id).catch(error => {
      dutyLog(`prompt: capture of ${id} on ${host.name}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }) };
  };
  // A stop or a hand-over saves the Agent queue chart's hours for the next start (TURN_HISTORY_FILE) when it quiesces.
  const turnHistoryRead = turnHistory(POOL_LOG, options.saveAgents ? join(dataDir, TURN_HISTORY_FILE) : null);
  let closed = false;
  async function quiesce(): Promise<void> {
    if (quiesced) return;
    quiesced = true;
    await outbox.close();
    await agentOutbox.close();
    await notices.close();
    clearInterval(prioritySync);
    if (unloader) clearInterval(unloader);
    stopQuietWatch();
    stopLeadWatch();
    stopTmpSweep();
    stopWakes();
    stopBriefs();
    stopAlerts();
    stopBridgeWatch();
    stopUptime();
    alertPoll?.stop();
    unobserveCompaction();
    duties.close();
    archives.close();
    chats.close();
    awake.close();
    // Before a hand-over's fence, which refuses every write under the agent dir, so the successor, which starts once this resolves, reads only
    // what came since. Saved at the stop instead, none landed: at 16:30:00Z on 11-19 the successor of release-e5c7eae read all 787 MB of
    // pi-pool.log 2 s after it took the port (turn-history.ts), and each start read again the session heads and tails (Catalog.save).
    await catalog.save();
    await turnHistoryRead.save().catch(error => dutyLog(`agent queue: saving the turn history: ${error instanceof Error ? error.message : String(error)}`));
  }
  return {
    catalog, threads, readState, labels, defaults, newChat, chats, boards, created, usage, duties, poolPriorities, calls,
    agentQueue: agentQueue(id => catalog.title(id), defaults, undefined, undefined, turnHistoryRead),
    drainSends: async () => { stopWakes(); await agentOutbox.close(); await notices.close(); },
    quiesce,
    prompt: async (id, via) => {
      const capture = hostCapture(id);
      capture.catch(() => {});
      const sessionFile = await sessionFileFor(id, { listed: async session => (await catalog.summary(session))?.sessionFile, ...(via ? { via } : {}), dataDir, agentDir });
      const title = catalog.title(id);
      const remote = await capture;
      return sessionFile ? promptView(id, { sessionFile, dataDir, agentDir, chat: (await chats.ids()).has(id), ...(title ? { title } : {}), ...(remote ? { readCapture: () => remote.read } : {}) }) : null;
    },
    outbox, messages: agentOutbox, notice: noticeTo,
    async close() {
      if (closed) return;
      closed = true;
      // First, so the line of the minute it stops in goes out while the rest closes (startMacUsableWatch).
      const watchStopped = stopWatch();
      await quiesce();
      await watchStopped;
      unwatchBoards();
      await threads.close();
      await catalog.close();
      closeWriters();
      usage.close();
    },
  };
}

/** A stop for what `start` starts once `from` resolves; a stop before then means it never starts. */
function startLater(from: Promise<void>, start: () => () => Promise<void>): () => Promise<void> {
  let stop: (() => Promise<void>) | null = null, stopped = false;
  void from.then(() => { if (!stopped) stop = start(); }, () => {});
  return async () => { stopped = true; await stop?.(); };
}
