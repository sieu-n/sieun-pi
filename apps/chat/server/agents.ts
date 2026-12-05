/**
 * Agents as the chat server keeps them (apps/chat/docs/agent-model.md, phase 2): each `AgentRecord` in `agents.json` joined with its work
 * thread's live row into the `AgentSummary` the pages see, the thread ids that belong to each agent, new agents with their work thread and DM
 * room, and the `agent.ref` doc that points each of an agent's threads at its folder (phase 3, `agent-folder.ts`). A root chat becomes an
 * agent only through `POST /api/agents` or the migrate CLI (`scripts/migrate-agents.ts`); the server never registers one on its own.
 *
 * Phase 4 splits an agent into its work thread and one comm thread per room (`ensureComm`): the comm thread takes the room's posts and talks
 * in the room, and the work thread does the work. The server makes it for the agent's DM and each room it joins after each thread list read
 * (`App.ensureComms`), and a delivery that comes first makes it then, a DM's as a channel's or a Solo room's (phase 5, group-rooms.ts).
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentId, AgentSummary, RunStatus, ThinkingLevel } from "../web/src/lib/api/types.ts";
import { AGENT_REF_DOC, agentFolderDir, agentRef, commRef, removeLocalScratch, removeTree, sameRef, testScratchNames, type AgentRef } from "./agent-folder.ts";
import { removeEgressLog } from "../../../packages/pi-host/src/durable/fence-log.ts";
import { ownFolder } from "../../../packages/pi-host/src/durable/own-ledger.ts";
import { freeSlug, isGroupRoom, isUntitled, storedRulesAt, type AgentRecord, type AgentRole, type AgentStore, type RoomId, type RulesAt, type StoredRulesAt, type TakenOver } from "./agent-store.ts";
import type { Overlay } from "../../../packages/pi-host/src/durable/fence.ts";
import type { Caller } from "./caller-thread.ts";
import { DEFAULT_MODEL, DEFAULT_THINKING, type Config } from "./config.ts";
import type { LinkState } from "./host/relay-host.ts";
import { statusOf, type CreateOptions, type DurableThread, type Host, type TreeNode } from "./host/types.ts";
import { isSealed } from "./disk.ts";
import type { Store } from "./store.ts";

/** How many entries of a root thread `fileSpawned` reads for its first input; the input follows a few setup entries. */
const FIRST_INPUT_SCAN = 20;

export const isAgentId = (id: string): boolean => id.startsWith("ag_");

/**
 * The model and thinking level an agent's comm threads run on: the work thread's own, so an agent the owner put on another model, such as a
 * Fable 5.2 advisor, answers on it too; Opus 5.5 at high thinking (c31) when the row is unknown. Its duty and check-in jobs name no model and
 * run the host's job default (pi-host models.ts `jobDefaults`, p483).
 */
export const threadModel = (work: DurableThread | undefined): { model: string; thinkingLevel: string } =>
  work?.provider && work.modelId ? { model: `${work.provider}/${work.modelId}`, thinkingLevel: work.thinkingLevel || DEFAULT_THINKING } : { model: DEFAULT_MODEL, thinkingLevel: DEFAULT_THINKING };
/**
 * The id of an agent's comm thread in `room`, a uuid (version 5 layout) from a SHA-1 of its work thread id and the room, so every try to make
 * it names one thread and pi-host makes it once. On 11-23 a comm thread create timed out in a pi-host loop freeze, and its three tries made
 * three threads.
 */
export function commThreadId(workThread: string, room: RoomId): string {
  const bytes = createHash("sha1").update(`comm:${workThread}:${room}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** A DM room id, `dm_<slug>`. */
export const isRoomId = (id: string): boolean => id.startsWith("dm_");
/** A channel (`ch_<id>`) or Solo room (`so_<id>`) id (group-rooms.ts). */
export const isGroupRoomId = (id: string): boolean => /^(ch|so)_/.test(id);

const avatar = (name: string): AgentSummary["avatar"] => {
  const words = name.replace(/[^\p{L}\p{N} ]/gu, " ").trim().split(/\s+/).filter(Boolean);
  const initials = ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? words[0]?.[1] ?? "")).toUpperCase();
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return { initials, hue: hash % 360 };
};

export interface AgentRows {
  /** The work thread's row, when pi-host listed it. */
  row?: DurableThread;
  tree: TreeNode[];
  /** Rows of the root job threads aliased to the agent. */
  jobs: DurableThread[];
  /** The agent's comm threads, with each row pi-host listed. */
  comm?: { room: RoomId; thread: string; row?: DurableThread }[];
  /** Whether the chat server has no link to a row's box (`statusOf`); absent on a server with one box. */
  away?: (row: DurableThread) => boolean;
}

const rowStatus = (rows: AgentRows, row: DurableThread | undefined): RunStatus => (row ? statusOf(row.status, rows.away?.(row) ?? false) : "idle");

/**
 * pi-host's "retrying since HH:MM: <kind>" of the agent's own turn: its work thread's root conversation node, or the row while the thread
 * has no jobs, since a row's flag covers every conversation in the file.
 */
export function rootRetrying(rows: Pick<AgentRows, "row" | "tree">): string | undefined {
  const node = rows.tree.find(n => n.id === 1);
  return node ? node.retrying : rows.tree.length ? undefined : rows.row?.retrying;
}

/**
 * An agent works while its work thread, any job conversation in it, or any of its root job threads runs. A comm thread's turn does not count,
 * so the Work pill stays off while it answers; only the DM's own status counts it (rooms.ts). A failed work thread reads failed ahead of a
 * running job: on 11-23 agent factory read working all day while 11 of its own turns failed. Each run reads through `statusOf` with its
 * own thread's box, so an agent on an away box still works while a root job thread of its runs on a linked box, and reads away when
 * every run of its sits on the away box.
 *
 * The work thread's own conversation counts through the row alone, the status pi-host's status event gives the page. Its tree node says
 * running from the run's start to its end, also while the run waits for a working slot or an account and the row says sleeping. With
 * that node counted the page showed Waiting from the event, Working from the next card and Waiting again: 63 such cards in 952 s on
 * live on 11-30, Vent's for 26.5 s, and at 6 of 6 of VP of GTM's the row said sleeping and only the root node ran
 * (~/work/p445-agents-reds/flips/README.md).
 */
export function agentStatus(rows: AgentRows): RunStatus {
  const row = rows.row;
  if (row?.status === "failed") return "failed";
  const running = [...(row && (row.status === "running" || rows.tree.some(n => n.parent !== null && n.status === "running")) ? [row] : []), ...rows.jobs.filter(j => j.status === "running")];
  if (running.some(r => statusOf("running", rows.away?.(r) ?? false) === "working")) return "working";
  return running.length ? "away" : rowStatus(rows, row);
}

/** A summary's `hostState`, and for an away box when it last answered. */
export const hostFields = (link: LinkState | undefined): Pick<AgentSummary, "hostState" | "hostSeenAt"> =>
  (!link ? {} : link.state === "away" ? { hostState: "away", hostSeenAt: link.since } : { hostState: "up" });

/**
 * The agent as the pages see it: its record, with the name, model, status, preview and archived flag of its work thread. `link` is the
 * chat server's link to the agent's box, on a server with several boxes.
 */
export function agentSummary(record: AgentRecord, rows: AgentRows, extra: { model: AgentSummary["model"]; rooms: RoomId[]; link?: LinkState }): AgentSummary {
  const row = rows.row;
  const name = row?.name || record.name;
  return {
    id: record.id, ...(record.roles?.length ? { roles: [...record.roles] } : {}), kind: "chat", name, avatar: avatar(name), model: extra.model, thinkingLevel: (row?.thinkingLevel as ThinkingLevel | undefined) ?? null,
    // His record holds only for the model he set: a model pi-host took any other way, such as a job's own call to it, reads as nobody's.
    ...(record.modelSet && extra.model && record.modelSet.model === `${extra.model.provider}/${extra.model.id}` ? { modelSet: { by: record.modelSet.by, at: record.modelSet.at } } : {}),
    status: agentStatus(rows), parent: null, thread: record.workThread, conversation: 1, archived: row?.archived ?? record.archived,
    ...(record.privateTools ? { privateTools: true as const } : {}),
    createdAt: record.createdAt, updatedAt: Math.max(row?.updatedAt ?? record.createdAt, ...rows.jobs.map(j => j.updatedAt)),
    preview: row?.preview.split("\n").find(line => line.trim()) ?? "", rooms: extra.rooms, host: record.host, room: record.room, home: record.home,
    ...(rows.comm?.length ? { comm: rows.comm.map(c => ({ room: c.room, thread: c.thread, status: rowStatus(rows, c.row), ...(c.row?.retrying ? { retrying: c.row.retrying } : {}) })) } : {}),
    ...(rootRetrying(rows) ? { retrying: rootRetrying(rows)! } : {}),
    ...hostFields(extra.link),
    ...(record.test ? { test: true as const } : {}),
  };
}

type CachedRef = { host: string; ref: AgentRef };
const REFS_CACHE = "agent-refs";

export class Agents {
  /** Whether `dropUntitled` ran on this server's first thread list. */
  private cleaned = false;
  /**
   * The `agent.ref` each thread holds as this server or one before it last read or wrote it, with the box that answered, so a sweep reads a
   * thread once and not again at each start. Kept as the agent-refs cache (store.ts `cache`): on 11-22 every start read all 1,819 refs one by one in
   * its first 10 s, a count that grows with each agent made. Only a read or write that the box answered goes in. A ref counts as held only
   * on the box that answered, so a thread moved to another box reads again there, and a ref an agent change alters reads again. `verifyRefs`
   * reads every kept ref again in the background, so one that changed inside pi-host is found and written again.
   */
  private readonly refs: Map<string, CachedRef>;
  private refsChanged = false;
  /** The wait before the first background check of the kept refs, and between two checks (`verifyRefs`). */
  verifyDelayMs = 60_000;
  verifyGapMs = 500;
  private verifying?: Promise<void>;
  /** The first agent.ref writes in flight (`firstRef`), by thread. */
  private readonly writingRefs = new Map<string, Promise<boolean>>();
  /** The last agent.ref write queued per thread (`putRef`). */
  private readonly refQueue = new Map<string, Promise<boolean>>();
  private sweeping?: Promise<void>;
  /**
   * The threads whose agent.ref read or write failed, by box. A box's first failure logs and its last thread's success logs, and the
   * failures between log nothing: while the Mac slept, every 2 s sweep logged one line per thread, about 43,000 lines a day (11-22 journal).
   */
  private readonly refFailures = new Map<string, Set<string>>();
  /** The comm thread being made per `<agent id>/<room>`, so two deliveries at once make one. */
  private readonly making = new Map<string, Promise<string>>();
  /** Makes a thread and claims it before a thread list read lists it; the App sets it to `Threads.create`. */
  createThread = async (opts: CreateOptions, claim: (thread: DurableThread) => void): Promise<DurableThread> => {
    const thread = await this.host.create(opts);
    claim(thread);
    return thread;
  };
  /** The server's link to a box; undefined on a server with one box. The App sets it over its `MultiHost`. */
  link: (box: string) => LinkState | undefined = () => undefined;
  /** The box that holds a thread; undefined on a server with one box. The App sets it over its `MultiHost`. */
  threadBox: (thread: string) => string | undefined = () => undefined;
  /** The agent's copy folder on a box other than its own (folder-copy.ts), or undefined where none can live. The App sets it. */
  copyDir: (record: AgentRecord, box: string) => string | undefined = () => undefined;
  /** Ends once the agent's copy folder on `box` took one more round, which a new thread there waits for before its first input. The App sets it. */
  copyReady: (record: AgentRecord, box: string) => Promise<unknown> = () => Promise.resolve();
  /** The `from` of each unrecorded root's first input as `fileSpawned` read it, or null for an owner input, so a run reads each root once. */
  private readonly starters = new Map<string, string | null>();
  private filing?: Promise<string[]>;

  constructor(
    readonly store: AgentStore,
    readonly state: Store,
    readonly host: Host,
    readonly config: Pick<Config, "box" | "agentsDir" | "agentRefs">,
    private readonly log: (line: string) => void = () => {},
  ) {
    const kept = store.dir ? state.cache<{ v?: number; refs?: Record<string, CachedRef> }>(REFS_CACHE, {}) : {};
    this.refs = new Map(kept.v === 2 && kept.refs ? Object.entries(kept.refs) : []);
    for (const record of store.agents.agents) {
      // A test agent of another box is kept too, since only a round that reaches that box can tell whether its folder is still there.
      if (record.test && record.archived && record.slug && (record.host !== config.box || existsSync(join(config.agentsDir, record.slug)))) this.archivedTests.add(record);
    }
  }

  /** The box whose pi-host holds the agent's threads. */
  private boxOf(ref: AgentRef): string {
    return this.record(ref.agent)?.host ?? this.config.box;
  }

  private holds(thread: string, ref: AgentRef): boolean {
    const kept = this.refs.get(thread);
    return !!kept && kept.host === this.boxOf(ref) && sameRef(kept.ref, ref);
  }

  private keepRefs(): void {
    if (!this.refsChanged || !this.store.dir) return;
    this.refsChanged = false;
    this.state.saveCache(REFS_CACHE, { v: 2, refs: Object.fromEntries(this.refs) });
  }

  /**
   * Reads each kept ref again, one every `verifyGapMs`, and writes the wanted one where pi-host holds another or none, with a log line.
   * The sweep starts one pass `verifyDelayMs` after the start, past the first page reads, and another after each pass, until this process
   * seals its data dir in a hand-over.
   */
  async verifyRefs(): Promise<void> {
    for (const [thread, ref] of this.wantedRefs()) {
      if (isSealed()) return;
      if (!this.holds(thread, ref)) continue;
      try {
        const held = await this.host.docGet(thread, AGENT_REF_DOC);
        if (!sameRef(held, ref)) {
          this.refs.delete(thread);
          this.refsChanged = true;
          this.log(`agent.ref for ${thread} (${ref.agent}) read ${held ? "another ref" : "no ref"} in pi-host behind the kept one; writing it again`);
          await this.putRef(thread, ref);
        }
      } catch {
        // The box is away; the next pass reads it again.
      }
      await new Promise(resolve => setTimeout(resolve, this.verifyGapMs).unref());
    }
    this.keepRefs();
  }

  private startVerifying(): void {
    if (this.verifying || !this.config.agentRefs) return;
    this.verifying = (async () => {
      await new Promise(resolve => setTimeout(resolve, this.verifyDelayMs).unref());
      while (!isSealed()) {
        await this.verifyRefs();
        await new Promise(resolve => setTimeout(resolve, this.verifyGapMs).unref());
      }
    })();
  }


  /** Where the agent's folder lives on its box: the record's own `agentsDir` for an agent on another box, else this box's. */
  agentsDirOf(record: AgentRecord): string {
    return record.agentsDir ?? this.config.agentsDir;
  }

  /**
   * The `agent.ref` of a root job thread of the agent. pi-host reads the brief, the working memory and the memory store from the ref's dir
   * on the thread's own box, so a job on another box than the agent's gets that box's copy of the agent's folder (folder-copy.ts). Until
   * 11-30 it got the path on the agent's box: 5180 designer's 12 job threads on us-metal02 read no brief and wrote a second memory store.
   */
  jobRef(record: AgentRecord, thread: string): AgentRef {
    return { ...agentRef(this.agentsDirOf(record), record, "job"), dir: this.folderDirOn(record, this.threadBox(thread) ?? record.host) };
  }

  /** The agent's folder as a thread on `box` reads it: its own on the agent's box, and elsewhere that box's copy, when one can live there. */
  folderDirOn(record: AgentRecord, box: string = this.config.box): string {
    const copy = box === record.host ? undefined : this.copyDir(record, box);
    return copy ?? agentFolderDir(this.agentsDirOf(record), record);
  }

  /** The agent an agent id, a DM room id or one of its thread ids belongs to. */
  record(id: string): AgentRecord | undefined {
    if (isRoomId(id)) return this.store.agentByRoom(id);
    return this.store.agentOf(id);
  }

  list(): AgentRecord[] {
    return this.store.agents.agents;
  }

  /**
   * The agent that holds `role` on its record, or an error that says none or several do. Each reader of a role calls this and fails with
   * that line, since no id stands in for the record (c281).
   */
  holder(role: AgentRole): AgentRecord {
    const holders = this.list().filter(record => !record.archived && !record.test && record.roles?.includes(role));
    if (holders.length === 1) return holders[0]!;
    throw new Error(holders.length
      ? `Several agents hold the ${role} role (${holders.map(record => record.id).join(", ")}); keep it on one with PUT /api/agents/:id/roles.`
      : `No agent holds the ${role} role; set it on one with PUT /api/agents/:id/roles {"roles":["${role}"]}.`);
  }

  /** Keeps the agent's roles; a role another live agent holds is refused, so one agent at most holds each, and an empty list drops the field. */
  rolesSet(record: AgentRecord, roles: readonly AgentRole[]): void {
    for (const role of roles) {
      const other = this.list().find(agent => agent.id !== record.id && !agent.archived && !agent.test && agent.roles?.includes(role));
      if (other) throw new Error(`${other.id} holds the ${role} role; drop it there first with PUT /api/agents/${other.id}/roles.`);
    }
    if (roles.length) record.roles = [...new Set(roles)];
    else delete record.roles;
    this.store.saveAgents([record.workThread]);
  }

  /** The record whose main work thread is `thread`. */
  ofWorkThread(thread: string): AgentRecord | undefined {
    return this.store.agentByWorkThread(thread);
  }

  /**
   * The name of the agent each thread belongs to, as its work thread, one of its comm threads or a root job thread filed under it, for the
   * threads that have one. The usage collector on every box names each model call's agent with it (`POST /api/usage/agents`). A test
   * agent's thread names its maker in `agents`, the first agent up its `madeBy` line that is no test agent, and the test agent itself in
   * `tests`; with no known maker it has no key in `agents`, so its calls read as an unknown agent's.
   */
  agentNames(threads: readonly string[]): { agents: Record<string, string>; tests: Record<string, string> } {
    const agents: Record<string, string> = {};
    const tests: Record<string, string> = {};
    const nameOf = (record: AgentRecord): string => record.name || record.slug || record.id;
    for (const thread of threads) {
      const record = this.store.agentOf(thread) ?? this.store.agentByWorkThread(thread);
      if (!record) continue;
      if (!record.test) {
        agents[thread] = nameOf(record);
        continue;
      }
      tests[thread] = nameOf(record);
      const maker = this.makerOf(record);
      if (maker) agents[thread] = nameOf(maker);
    }
    return { agents, tests };
  }

  /** The agent that made the test agent `record`: up the `madeBy` line to the first agent that is no test agent, or undefined when unknown. */
  makerOf(record: AgentRecord): AgentRecord | undefined {
    const seen = new Set<AgentRecord>();
    let at: AgentRecord | undefined = record;
    while (at?.test && !seen.has(at)) {
      seen.add(at);
      at = at.madeBy?.agent ? this.record(at.madeBy.agent) : undefined;
    }
    return at?.test ? undefined : at;
  }

  /**
   * Keeps who made the test agent `record`: the pi-host thread whose process sent its create and the agent that thread belongs to, or for a
   * duty helper's create the agent whose duty it is and that agent's work thread.
   */
  madeBySet(record: AgentRecord, caller: Caller): void {
    const maker = "thread" in caller ? this.store.agentOf(caller.thread) ?? this.store.agentByWorkThread(caller.thread) : this.record(caller.agent);
    const thread = "thread" in caller ? caller.thread : maker?.workThread;
    if (!thread) return;
    record.madeBy = { thread, ...(maker ? { agent: maker.id } : {}) };
    this.store.saveAgents([record.workThread]);
  }

  /**
   * Keeps who set the work thread's model after a change of its model or thinking level: the owner's own change records him on `model`, the
   * model the thread runs after it, and a new model from any other caller drops his record.
   */
  modelSet(record: AgentRecord, change: { owner: boolean; model: string | undefined; newModel: boolean; at: number }): void {
    if (change.owner && change.model) record.modelSet = { by: "owner", at: change.at, model: change.model };
    else if (!change.owner && change.newModel && record.modelSet) delete record.modelSet;
    else return;
    this.store.saveAgents([record.workThread]);
  }

  /** Keeps the agent's home after its work thread moved to `cwd` (`App.patch`), so a comm thread made later starts there. */
  homeSet(record: AgentRecord, cwd: string): void {
    if (record.home === cwd) return;
    record.home = cwd;
    this.store.saveAgents([record.workThread]);
  }

  /** Keeps the chats the agent took over, which its Area review reads from chat.sqlite; an empty list drops the field. */
  takenOverSet(record: AgentRecord, chats: TakenOver[]): void {
    if (chats.length) record.takenOver = chats;
    else delete record.takenOver;
    this.store.saveAgents([record.workThread]);
  }

  /**
   * Sets when the agent's threads load a path-scoped rule file: "touch", "before-write", or "write", the default, which drops the field. The
   * save changes the wanted refs, so the next sweep writes the new `agent.ref` into each of its threads.
   */
  rulesAtSet(record: AgentRecord, at: RulesAt): void {
    const stored = storedRulesAt(at).rulesAt;
    if (stored) record.rulesAt = stored;
    else delete record.rulesAt;
    this.store.saveAgents([record.workThread]);
  }

  /** Keeps the agent's tool calls and tool output out of every search, or lets them back in with `on` false, which drops the field. */
  privateToolsSet(record: AgentRecord, on: boolean): void {
    if (on) record.privateTools = true;
    else delete record.privateTools;
    this.store.saveAgents([record.workThread]);
  }

  /**
   * Turns an agent into a walk's test agent, as `POST /api/agents {test: true}` makes one: every owner list leaves it out from the next
   * thread list read, the ref sweep after that read writes `test` into each thread's agent.ref, and an archived one loses its folder. Nine
   * walk agents of 10-29, 11-19 and 11-20 were made without the flag and stood in Agents > Archived and Cmd K until 11-29.
   */
  markTest(record: AgentRecord): void {
    if (record.test) return;
    record.test = true;
    if (record.archived) this.archivedTests.add(record);
    this.store.saveAgents([record.id]);
  }

  /**
   * Root job threads aliased to the agent, from the store's lookup: a scan of every alias for each agent took 60 to 80 ms of each 2 s thread
   * list read on 11-21, as every work thread's summary asked it, and stalled every request that waited behind it (p156).
   */
  jobThreads(record: AgentRecord): string[] {
    return this.store.aliasedTo(record.id).filter(thread => thread !== record.workThread);
  }

  /** The agent and room whose comm thread `thread` is. */
  ofComm(thread: string): { record: AgentRecord; room: RoomId } | undefined {
    return this.store.commOwner(thread);
  }

  isComm(thread: string): boolean {
    return this.store.commOwner(thread) !== undefined;
  }

  /** The thread the room's feed reads and the room's posts go to: the comm thread once there is one, else the work thread. */
  roomThread(record: AgentRecord, room: RoomId = record.room): string {
    return record.comm?.[room] ?? record.workThread;
  }

  /**
   * The thread `ensureComm` makes for the agent's comm thread in `room`, on its work thread's model and thinking level (`threadModel`):
   * named `<agent> · DM`, `<agent> · #<channel>` or `<agent> · Solo <name>`. A work thread answers its comm thread by that exact name, so a
   * name another root thread holds gets the room id after it. Its id comes from the work thread and the room (`commThreadId`), so a create
   * tried again after a timeout or a restart answers the thread the first try made.
   */
  private async commCreate(record: AgentRecord, room: RoomId): Promise<{ thread: string; name: string; model: string; thinkingLevel: string; cwd: string }> {
    const row = this.store.rooms.rooms.find(r => r.id === room);
    const label = !row || row.kind === "dm" ? "DM" : row.kind === "channel" ? `#${row.name}` : `Solo ${row.name}`;
    const thread = commThreadId(record.workThread, room);
    const threads = await this.host.threads().catch(() => []);
    let name = `${record.name} · ${label}`;
    if (row && row.kind !== "dm" && threads.some(t => t.name === name && t.id !== thread)) name = `${name} (${room})`;
    return { thread, name, ...threadModel(threads.find(t => t.id === record.workThread)), cwd: record.home };
  }

  /**
   * The agent's comm thread for `room`: the one the record holds, or a new thread on its work thread's model in the agent's home,
   * saved in the record before anything else. Each call then writes the comm thread's `agent.ref` and the work thread's, which names a
   * comm thread (`agentRef`), and throws while the comm thread's ref is not written, so the caller tries again before the comm thread gets an
   * input without its role.
   */
  async ensureComm(record: AgentRecord, room: RoomId = record.room): Promise<string> {
    const key = `${record.id}/${room}`;
    let thread = record.comm?.[room];
    if (!thread) {
      let making = this.making.get(key);
      if (!making) {
        // A comm thread runs on its agent's box.
        making = this.commCreate(record, room).then(create => this.createThread({ ...create, box: record.host }, created => {
          record.comm = { ...record.comm, [room]: created.id };
          this.store.saveAgents([record.workThread, created.id]);
        })).then(created => created.id).finally(() => this.making.delete(key));
        this.making.set(key, making);
      }
      thread = await making;
    }
    const wrote = await this.putRef(thread, commRef(this.agentsDirOf(record), record, room));
    await this.putRef(record.workThread, agentRef(this.agentsDirOf(record), record, "work"));
    if (!wrote) throw new Error(`The agent.ref of ${record.id}'s comm thread ${thread} is not written yet.`);
    return thread;
  }

  /**
   * A record for a work thread just made: its slug is its name's (with -2, -3 on a clash), its room is `dm_<slug>`, and its feed starts at
   * the thread's first entry. A thread on another box (`thread.box`) makes an agent of that box, whose folder lives in that box's `agentsDir`.
   * `test` makes the agent and its DM room a walk's test agent and room, which no owner list, live event or badge shows, before its first
   * `agent.ref` is written, so pi-host reads it as a test agent from the start.
   */
  add(thread: DurableThread, agentsDir?: string, test = false, overlays?: readonly Overlay[], corrections?: string, refuseHosts?: readonly string[], rulesAt?: StoredRulesAt, harnessGlobal?: string): AgentRecord {
    const known = this.ofWorkThread(thread.id);
    if (known) return known;
    const slug = freeSlug(thread.name || "agent", this.store.takenSlugs());
    const record: AgentRecord = {
      id: `ag_${slug}`, slug, name: thread.name || slug, room: `dm_${slug}`, workThread: thread.id, host: thread.box ?? this.config.box,
      ...(thread.box && thread.box !== this.config.box && agentsDir ? { agentsDir } : {}), home: thread.cwd, createdAt: thread.createdAt, archived: thread.archived, ...(test ? { test: true as const } : {}),
      ...(test && overlays?.length ? { overlays: overlays.map(o => ({ real: o.real, copy: o.copy, ...o.keep?.length ? { keep: [...o.keep] } : {}, ...o.standIns ? { standIns: true as const } : {} })) } : {}),
      ...(test && corrections ? { corrections } : {}),
      ...(test && refuseHosts?.length ? { refuseHosts: [...refuseHosts] } : {}),
      ...(test ? storedRulesAt(rulesAt) : {}),
      ...(test && harnessGlobal ? { harnessGlobal } : {}),
    };
    this.store.agents.agents.push(record);
    this.store.agents.aliases[thread.id] = record.id;
    this.store.rooms.rooms.push({ id: record.room, kind: "dm", agent: record.id, createdAt: record.createdAt, archived: record.archived, ...(test ? { test: true as const } : {}) });
    this.store.rooms.feed[record.id] = { entry: 0, open: {} };
    this.store.saveAgents([thread.id, record.id]);
    this.store.saveRooms();
    this.firstRef(thread.id, agentRef(this.agentsDirOf(record), record, "work"));
    return record;
  }

  /** Files a root job thread under the agent `parent` names (an agent id or one of its thread ids). */
  alias(thread: string, parent: string): AgentId | undefined {
    const record = this.record(parent);
    if (!record) return undefined;
    // The thread's own summaries name its agent, and the agent's summary carries the rows of its job threads, as did that of the agent
    // the thread was aliased to before.
    const before = this.store.agentOf(thread);
    this.store.agents.aliases[thread] = record.id;
    this.store.saveAgents([thread, record.workThread, ...(before && before !== record ? [before.workThread] : [])]);
    if (thread === record.workThread) this.firstRef(thread, agentRef(this.agentsDirOf(record), record, "work"));
    else {
      const box = this.threadBox(thread);
      this.firstRef(thread, this.jobRef(record, thread), box !== undefined && box !== record.host ? this.copyReady(record, box) : undefined);
    }
    return record.id;
  }

  /**
   * Writes a new thread's first agent.ref, which `refWritten` answers until it lands: a send right after POST /api/agents could otherwise start
   * a turn before pi-host reads the thread's role, so the outbox waits on it before it hands the send to pi-host. `ready` is awaited too, and
   * a failure of it holds nothing: a job on another box than its agent's starts once that box's copy of the folder took a round.
   */
  private firstRef(thread: string, ref: AgentRef, ready?: Promise<unknown>): void {
    const put = () => this.putRef(thread, ref);
    const writing: Promise<boolean> = (ready ? ready.then(put, put) : put()).finally(() => {
      if (this.writingRefs.get(thread) === writing) this.writingRefs.delete(thread);
    });
    this.writingRefs.set(thread, writing);
  }

  /** Ends once the thread's first agent.ref write ends; answers whether the thread holds it. */
  refWritten(thread: string): Promise<boolean> {
    return this.writingRefs.get(thread) ?? Promise.resolve(true);
  }

  /**
   * The `agent.ref` each thread of each agent should hold: the work thread as "work", each root job thread aliased to it as "job", and each
   * comm thread as "comm".
   */
  wantedRefs(): ReadonlyMap<string, AgentRef> {
    // Built once per change of the records or the aliases (`AgentStore.agentsShape`); a ref reads no room. Until 11-29 each sweep built it again, 2 s
    // apart: with 1,919 agents and 5,325 refs on the box that and the sweep's turn per thread were 7 MB of the 19.5 MB a second the
    // live server allocated with nobody on a page (GET /api/debug/heap?allocated=60, ~/work/p155-sweep/rig-split.md).
    const shape = this.store.agentsShape;
    if (this.wanted?.shape === shape && this.wanted.agentsDir === this.config.agentsDir) return this.wanted.refs;
    const out = new Map<string, AgentRef>();
    for (const record of this.list()) {
      const dir = this.agentsDirOf(record);
      out.set(record.workThread, agentRef(dir, record, "work"));
      for (const thread of this.jobThreads(record)) out.set(thread, this.jobRef(record, thread));
      for (const [room, thread] of Object.entries(record.comm ?? {})) out.set(thread, commRef(dir, record, room));
    }
    this.wanted = { shape, agentsDir: this.config.agentsDir, refs: out };
    return out;
  }
  private wanted?: { shape: object; agentsDir: string; refs: ReadonlyMap<string, AgentRef> };

  /** Builds the wanted refs again at the next sweep: a box said where its agent folders live, so a job there can get its copy's dir. */
  forgetWanted(): void {
    this.wanted = undefined;
  }

  /**
   * Writes `agent.ref` into every thread of every agent that pi-host lists (`listed`) and does not hold it yet, one sweep at a time. A
   * thread whose ref this run already read or wrote is skipped, and one whose read or write failed is tried again on the next sweep. The
   * server sweeps at start, after each thread list read and after the migration, so a new alias lands within one poll.
   */
  sweepRefs(listed: (thread: string) => boolean = () => true): Promise<void> {
    if (!this.config.agentRefs) return Promise.resolve();
    this.sweeping ??= (async () => {
      // A thread that holds its ref, with no write on its way, takes no turn of the write queue: nearly every thread of every sweep.
      // forEach hands out no [thread, ref] pair per thread, which was 0.5 MB a second of the sweep on live.
      const missing: [string, AgentRef][] = [];
      this.wantedRefs().forEach((ref, thread) => {
        if (listed(thread) && !(this.holds(thread, ref) && !this.refQueue.has(thread))) missing.push([thread, ref]);
      });
      for (const [thread, ref] of missing) await this.putRef(thread, ref);
      this.keepRefs();
    })().finally(() => { this.sweeping = undefined; });
    this.startVerifying();
    return this.sweeping;
  }

  /**
   * Reads the thread's `agent.ref` and writes `ref` only when it is missing or different; answers whether the thread holds it now. A failure
   * logs and never throws. With `agentRefs` off, no ref is written and every thread counts as holding it.
   */
  private putRef(thread: string, ref: AgentRef): Promise<boolean> {
    if (!this.config.agentRefs) return Promise.resolve(true);
    // One write per thread at a time, in call order, so a slow first write cannot land over a later one. On 11-23 a new agent's first
    // work ref, with no comm thread, landed after `ensureComm` wrote the one that names its DM's comm thread, and stayed until a sweep.
    const queued = (this.refQueue.get(thread) ?? Promise.resolve(true)).then(() => this.writeRef(thread, this.currentRef(thread, ref)));
    this.refQueue.set(thread, queued);
    void queued.then(() => {
      if (this.refQueue.get(thread) === queued) this.refQueue.delete(thread);
    });
    return queued;
  }

  /**
   * The ref to write when the write's turn comes: a work thread's ref names the agent's comm thread, which can be made after a caller (a
   * sweep's list, a new agent's first write) built `ref`, so it is built again from the record.
   */
  private currentRef(thread: string, ref: AgentRef): AgentRef {
    const record = ref.role === "work" ? this.record(ref.agent) : undefined;
    return record?.workThread === thread ? agentRef(this.agentsDirOf(record), record, "work") : ref;
  }

  private async writeRef(thread: string, ref: AgentRef): Promise<boolean> {
    if (this.holds(thread, ref)) return true;
    try {
      if (!sameRef(await this.host.docGet(thread, AGENT_REF_DOC), ref)) await this.host.docPut(thread, AGENT_REF_DOC, ref);
      this.refs.set(thread, { host: this.boxOf(ref), ref });
      this.refsChanged = true;
      this.refWorked(this.boxOf(ref), thread);
      return true;
    } catch (error) {
      this.refFailed(this.boxOf(ref), thread, ref, error);
      return false;
    }
  }

  private refFailed(box: string, thread: string, ref: AgentRef, error: unknown): void {
    const failing = this.refFailures.get(box);
    if (failing) {
      failing.add(thread);
      return;
    }
    this.refFailures.set(box, new Set([thread]));
    this.log(`agent.ref writes on ${box} fail, each sweep tries again and logs once more when they work; first, ${thread} (${ref.agent}): ${error instanceof Error ? error.message : String(error)}`);
  }

  private refWorked(box: string, thread: string): void {
    const failing = this.refFailures.get(box);
    if (!failing?.delete(thread) || failing.size) return;
    this.refFailures.delete(box);
    this.log(`agent.ref writes on ${box} work again`);
  }

  /**
   * Names and archived flags follow the work threads; answers whether a record changed. A walk's test agent that gets archived loses its
   * folder in this box's agents dir, which the wiki shows as `agents/<slug>/`: by 11-25, 511 of the 536 folders there belonged to test
   * agents, and the owner called the tree "full of slop" (#sw-factory-build p237). A real agent keeps its folder on archive. The test
   * rooms the test agent was in are archived with it once no member of theirs is left to answer (`archiveSpentRooms`).
   */
  follow(rows: ReadonlyMap<string, DurableThread>): boolean {
    const changed: string[] = [];
    for (const record of this.store.agents.agents) {
      const row = rows.get(record.workThread);
      if (!row) continue;
      if ((row.name && row.name !== record.name) || row.archived !== record.archived) {
        if (record.test && row.archived && !record.archived) this.archivedTests.add(record);
        record.name = row.name || record.name;
        record.archived = row.archived;
        const room = this.store.rooms.rooms.find(r => r.id === record.room);
        if (room) room.archived = row.archived;
        if (record.test && row.archived) this.archiveSpentRooms(record);
        changed.push(record.id);
      }
    }
    for (const record of this.archivedTests) {
      // A test agent brought back keeps its folder, and this box's copy of it.
      if (record.archived) this.dropTestFolder(record);
      else this.archivedTests.delete(record);
    }
    if (changed.length) {
      this.store.saveAgents(changed);
      this.store.saveRooms();
    }
    return changed.length > 0;
  }

  /**
   * Archives each test channel and test Solo room the archived test agent `record` is a member of, once no test agent in it is left unarchived: a
   * walk ends with the archive of its agents, and a test room wakes no other agent (group-rooms.ts rule 8). blind-replies.mjs archived its agent and never its
   * channel, so on 11-29 the rooms store held 405 open channels named blind-replies-*.
   */
  private archiveSpentRooms(record: AgentRecord): void {
    for (const room of this.store.rooms.rooms) {
      if (!isGroupRoom(room) || !room.test || room.archived || !room.members.some(m => m.agent === record.id)) continue;
      if (!room.members.some(m => { const member = this.record(m.agent); return member?.test === true && !member.archived; })) room.archived = true;
    }
  }

  /**
   * Test agents archived since this server started. Their folders are removed again on every thread list read, because a turn that ends
   * after the archive still writes working-memory.md, as three duty-check agents' folders showed on 11-25. The start adds each archived test
   * agent whose folder is on disk, because a late write before a restart outlived the set: blind-replies-112521573720 wrote its folder again
   * at 22:28Z on 11-25 and d7 counted it as wiki clutter after the 04:18Z restart on 11-26.
   */
  private readonly archivedTests = new Set<AgentRecord>();

  /**
   * Forgets dropped test agents (spent-tests.ts) and saves the agent refs once. Each thread list read removed their folders already
   * (`follow`), so none is looked for again: an existsSync per record took 10 to 30 ms per 200 records on a copy of the live data.
   */
  forgetDropped(records: readonly AgentRecord[], threads: ReadonlySet<string>): void {
    for (const record of records) this.archivedTests.delete(record);
    for (const thread of threads) {
      if (this.refs.delete(thread)) this.refsChanged = true;
      this.starters.delete(thread);
      for (const failing of this.refFailures.values()) failing.delete(thread);
    }
    this.keepRefs();
  }

  /** The archived test agents whose folders are removed again, here on each thread list read and on other boxes in each folder copy round. */
  spentTests(): AgentRecord[] {
    return [...this.archivedTests];
  }

  /**
   * The removal running for each archived test agent, at most one: `follow` runs on every thread list read, and no read starts another until
   * it ends. Each file goes to libuv's thread pool on its own (agent-folder.ts `removeTree`), because rmSync of these folders on the loop
   * stood it still 22 times in the 24 h to 21:30Z 12-03, up to 2,702 ms with 197 ms on CPU, at box load 300 to 700.
   */
  private readonly drops = new Map<AgentRecord, Promise<void>>();

  /** Resolves once the removals of test agents' folders running now have ended. */
  async dropped(): Promise<void> {
    await Promise.all(this.drops.values());
  }

  private dropTestFolder(record: AgentRecord): void {
    if (this.drops.has(record)) return;
    this.drops.set(record, this.removeTestFolder(record).finally(() => this.drops.delete(record)));
  }

  /** Removes a test agent's folder under this box's agents dir, where the wiki mount reads it; folder-copy.ts `dropSpent` does it on other boxes. */
  private async removeTestFolder(record: AgentRecord): Promise<void> {
    // Its work and comm threads' own ~/scratch folders on this box, by exact name (c273); a job's end removes a job's own.
    for (const name of testScratchNames(record)) {
      try {
        await removeLocalScratch(name, this.scratchHome);
      } catch (error) {
        this.log(`could not remove test agent ${record.id}'s scratch folder ~/scratch/${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    // Its egress proxy's log (pi-host fence-log.ts), under the same home.
    try {
      removeEgressLog(record.id, this.scratchHome);
    } catch (error) {
      this.log(`could not remove test agent ${record.id}'s egress log: ${error instanceof Error ? error.message : String(error)}`);
    }
    const dir = join(this.config.agentsDir, record.slug);
    if (!record.slug || dirname(dir) !== this.config.agentsDir) return;
    // Its folder and the folder of its own files beside it (pi-host own-ledger.ts `ownFolder`).
    for (const path of [dir, ownFolder(dir)].filter(existsSync)) {
      try {
        await removeTree(path);
      } catch (error) {
        this.log(`could not remove test agent ${record.id}'s folder ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /**
   * The home whose ~/scratch holds this box's thread folders: the one above `<home>/.pi/agent/agents`, the box's agents dir. A server with its
   * agents dir anywhere else, as a test's, reads the folder above that dir as its home, so it never removes a folder of the box's own ~/scratch.
   */
  private get scratchHome(): string {
    const suffix = join(".pi", "agent", "agents");
    const dir = this.config.agentsDir;
    return dir.endsWith(`/${suffix}`) ? dir.slice(0, -suffix.length - 1) : dirname(dir);
  }

  /**
   * Once per server start, on the first thread list: drops each untitled record whose work thread is still untitled, with its aliases, and
   * archives its DM room, so the thread shows again as a solo chat. The old poll-time migration made ag_new-thread on 10-29, and the composer's
   * "new chat", which called `POST /api/agents` with no name, made ag_new-thread-2 to -4. A second run finds nothing, since the record is gone.
   */
  dropUntitled(rows: ReadonlyMap<string, DurableThread>): AgentRecord[] {
    if (this.cleaned) return [];
    this.cleaned = true;
    const dropped = this.store.agents.agents.filter(record => {
      const row = rows.get(record.workThread);
      return isUntitled(record.name) && row !== undefined && isUntitled(row.name);
    });
    if (!dropped.length) return [];
    const ids = new Set(dropped.map(r => r.id));
    this.store.agents.agents = this.store.agents.agents.filter(r => !ids.has(r.id));
    for (const [thread, id] of Object.entries(this.store.agents.aliases)) if (ids.has(id)) delete this.store.agents.aliases[thread];
    for (const room of this.store.rooms.rooms) if (room.kind === "dm" && ids.has(room.agent)) room.archived = true;
    this.store.saveAgents("all");
    this.store.saveRooms();
    for (const record of dropped) this.log(`dropped ${record.id} (${record.name}): an untitled root chat the old migration made an agent; ${record.workThread} is a solo chat again`);
    return dropped;
  }

  /**
   * Files each root thread another agent's thread started under that agent, as a job. pi-host's `rlm.create_session` makes a root thread whose
   * first input is an `agent.message` from the thread that called it, and records no other parent. Until 11-20 nothing filed those, so a
   * job's own `rlm.create_session` jobs, 12 of seo's and 1 of chrome extension's, sat in the sidebar's Solo group as root chats no agent
   * holds and got check-ins of their own. The poll calls this after each thread list read. It reads each unrecorded root's first input once
   * per run, oldest root first, so a job started by a job filed earlier in the same pass is filed too. Answers the threads it filed. A call
   * while a pass runs gets that pass, because on the 11-20 release the poll and a second refresh each read and filed all 13.
   */
  fileSpawned(rows: ReadonlyMap<string, DurableThread>): Promise<string[]> {
    this.filing ??= this.fileSpawnedOnce(rows).finally(() => { this.filing = undefined; });
    return this.filing;
  }

  private async fileSpawnedOnce(rows: ReadonlyMap<string, DurableThread>): Promise<string[]> {
    const filed: string[] = [];
    const open = this.unrecorded(rows.values()).filter(t => !this.starters.has(t.id)).sort((a, b) => a.createdAt - b.createdAt);
    for (const thread of open) {
      const from = await this.starter(thread.id);
      if (from === undefined) continue;
      this.starters.set(thread.id, from);
      const record = from === null ? undefined : this.ownerOf(from);
      if (!record) continue;
      this.fileJob(thread.id, record);
      filed.push(thread.id);
      this.log(`filed ${thread.id} (${thread.name}) under ${record.id} as a job: ${from} started it`);
    }
    return filed;
  }

  /** Files a root thread under the agent as one of its jobs: its kind becomes a job with the agent as parent, and it is aliased to the agent. */
  fileJob(thread: string, record: AgentRecord): void {
    this.state.state.threads[thread] = { kind: "job", parent: record.id };
    this.state.saveState([thread]);
    this.alias(thread, record.id);
  }

  /** The agent a thread works for: as its work, comm or aliased thread, or as a root job filed under it. */
  private ownerOf(thread: string): AgentRecord | undefined {
    const id = thread.split(":")[0]!;
    const meta = this.state.state.threads[id];
    return this.record(id) ?? this.ofComm(id)?.record ?? (meta?.kind === "job" && meta.parent ? this.record(meta.parent) : undefined);
  }

  /**
   * Who sent the thread's first input: the sender of an `agent.message`, null for an owner input or a scan with no input, and undefined while
   * the thread has no entry to read yet or the read failed, so the next poll reads it again.
   */
  private async starter(thread: string): Promise<string | null | undefined> {
    try {
      const page = await this.host.entries(thread, { conversation: 1, after: 0, limit: FIRST_INPUT_SCAN });
      const first = page.entries.find(e => e.kind === "agent.message" || e.kind === "pi.user");
      if (first?.kind === "agent.message") {
        const from = (first.data as { from?: unknown } | undefined)?.from;
        return typeof from === "string" ? from : null;
      }
      return first || page.more ? null : undefined;
    } catch (error) {
      this.log(`could not read the first input of ${thread}, the next poll tries again: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** Root chats that belong to no agent: not archived, not a job, and in no record, alias or comm thread. */
  unrecorded(rows: Iterable<DurableThread>): DurableThread[] {
    return [...rows].filter(t => !t.archived && this.state.state.threads[t.id]?.kind !== "job" && !this.store.agents.aliases[t.id] && !this.ofWorkThread(t.id) && !this.isComm(t.id));
  }
}
