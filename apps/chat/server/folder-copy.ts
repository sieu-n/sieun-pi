/**
 * A copy of an agent's folder on another box than the agent's own, for the threads of the agent that run there.
 *
 * An agent's folder (`agent-folder.ts`) lives on the agent's box, and pi-host reads brief.md, working-memory.md and the memory store from
 * the `agent.ref` dir on the box of the thread. Until 11-30 every thread of an agent got the path on the agent's box. 5180 designer lives on
 * the owner's Mac, and its duty and check-in jobs run on us-metal02 (`boards.ts` `startDutyJob`), where `/Users/sieunpark` is a symlink to
 * `/home/sieun`: its 12 job threads there read no brief and no working memory, and their kernels wrote 30 memory entries into a second store
 * that no Mac thread read, while the Mac's store held 20 others (~/work/p477-common-designer/gap/trace.md).
 *
 * So a thread on another box gets that box's copy of the folder as its ref dir (`Agents.folderDirOn`), and a round here brings the copy and
 * the agent's own folder to the same state: brief.md, working-memory.md and each memory entry by id. The agent's folder on its own box stays
 * the one store. The copy is what a job on the other box reads, and it holds that job's writes until a round carries them over, so it works
 * as the queue while the agent's box is away. pi-host and the kernel read and write the copy as they would any agent folder.
 *
 * A round compares each item on the agent's box (H), in the copy (C) and as both last agreed (B, kept in the copy's `folder-copy.json`):
 * a side that differs from B changed, and its value goes to the other side. When both changed, an edit wins over a delete and the later of two
 * edits wins, with the loser's text appended to `folder-copy-conflicts.jsonl`. Each write is a put or a delete by id, so a round that runs
 * again after a stop between a write and the save of B finds H equal to C and writes nothing: a queued write lands once.
 */
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { MemoryAnswer, MemoryRequest } from "../../../packages/pi-harness/src/core/memory-store.ts";
import type { HarnessEntry } from "../../../packages/pi-harness/src/core/store.ts";
import { AgentFolders, agentFolderDir, harnessPath, testScratchNames, type BoxFiles, type FolderFile } from "./agent-folder.ts";
import type { AgentRecord } from "./agent-store.ts";
import { ownFolder } from "../../../packages/pi-host/src/durable/own-ledger.ts";
import { isSealed } from "./disk.ts";

export const COPY_STATE_FILE = "folder-copy.json";
export const COPY_CONFLICTS_FILE = "folder-copy-conflicts.jsonl";
/** The folder's files a copy carries beside the memory store. */
export const COPY_FILES = ["brief.md", "working-memory.md"] as const;
/**
 * The time between two rounds of every copy. A round is two `file_get` calls and one `memory` page on the agent's box, which for 5180
 * designer is 22 KB of brief, 3 KB of working memory and about 50 entries; prime-sync runs each box's sync at the same pace.
 */
export const COPY_ROUND_MS = 60_000;
/** One page that holds a whole store, so a round compares one consistent list; SQLite's LIMIT takes a 32-bit count. */
const WHOLE_STORE = 2 ** 31 - 1;

/** What the copy and the agent's own folder last agreed on: a hash per file and a stamp per memory id. */
export interface CopyState {
  v: 1;
  agent: string;
  home: { box: string; dir: string };
  /** When a round last found or made the two sides equal after a change. */
  agreedAt: number | null;
  files: Record<string, string>;
  memory: Record<string, string>;
}

/** One round's result: what went to the agent's box, what came to the copy, and which items both sides had changed. */
export interface CopyRound {
  agent: string;
  box: string;
  dir: string;
  at: number;
  ok: boolean;
  error?: string;
  toHome: string[];
  toCopy: string[];
  conflicts: string[];
}

/** A copy as `GET /api/agents/:id/folder-copy` shows it. */
export interface CopyStatus {
  box: string;
  dir: string;
  home: { box: string; dir: string; up: boolean };
  agreedAt: number | null;
  /** What the copy holds that the agent's box did not have at the last agreement, so it goes there in the next round that reaches it. */
  waiting: string[];
  last?: CopyRound;
}

type Move = "none" | "toHome" | "toCopy";

/**
 * Which side's value the other takes, from each side's stamp and the base; undefined is an item that is not there. `homeLater` answers
 * whether the agent's box holds the later of two edits.
 */
export function decide(home: string | undefined, copy: string | undefined, base: string | undefined, homeLater: () => boolean): { move: Move; conflict: boolean } {
  if (home === copy) return { move: "none", conflict: false };
  if (copy === base) return { move: "toCopy", conflict: false };
  if (home === base) return { move: "toHome", conflict: false };
  if (home === undefined) return { move: "toHome", conflict: false };
  if (copy === undefined) return { move: "toCopy", conflict: false };
  return { move: homeLater() ? "toCopy" : "toHome", conflict: true };
}

/** An entry's `updated_at` as a time; Prime's kernel writes `+00:00` with microseconds and refine writes `Z` with milliseconds. */
const timeOf = (entry: HarnessEntry | undefined): number => Date.parse(entry?.updated_at ?? "") || 0;
const hash = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);
/** A file's stamp; a blank file is no file, as a blank brief is no brief. */
export const fileStamp = (file: FolderFile): string | undefined => (file.exists && file.text?.trim() ? hash(file.text) : undefined);
/** An entry's stamp: its dates and version as its writer set them, and its text, so two entries that read the same are the same. */
export const entryStamp = (entry: HarnessEntry): string => `${entry.updated_at}#${entry.version}#${hash(`${entry.title}\0${entry.content}\0${entry.path}`)}`;

const emptyState = (agent: AgentRecord, homeDir: string): CopyState => ({ v: 1, agent: agent.id, home: { box: agent.host, dir: homeDir }, agreedAt: null, files: {}, memory: {} });

function parseCopyState(text: string | undefined, agent: AgentRecord, homeDir: string): CopyState {
  try {
    const raw = text === undefined ? undefined : JSON.parse(text) as Partial<CopyState>;
    // A state written for another agent, or for the folder the agent had on another box before a move, is no base for this pair.
    if (raw?.v !== 1 || raw.agent !== agent.id || raw.home?.box !== agent.host || raw.home.dir !== homeDir) return emptyState(agent, homeDir);
    return { v: 1, agent: agent.id, home: raw.home, agreedAt: typeof raw.agreedAt === "number" ? raw.agreedAt : null, files: { ...raw.files }, memory: { ...raw.memory } };
  } catch {
    return emptyState(agent, homeDir);
  }
}

export interface CopyDeps {
  /** Where agent folders live on a box, when this server knows it: its own config, or the box's relay hello. */
  agentsDir(box: string): string | undefined;
  /** Where the agent's own folder lives on its box (`Agents.agentsDirOf`). */
  homeAgentsDir(agent: AgentRecord): string;
  /** File and memory access on a box: this box's disk, or the box's relay. */
  files(box: string): BoxFiles;
  /** Whether this server reaches the box now. */
  up(box: string): boolean;
  /** The agents that may need a copy, and the boxes other than its own that run a thread of an agent. */
  agents(): AgentRecord[];
  boxes(agent: AgentRecord): string[];
  /** Each archived test agent with the boxes other than this one that may hold its folder or a copy of it (`Agents.spentTests`). */
  spentTests(): { agent: AgentRecord; boxes: string[] }[];
  log(line: string): void;
}

export class FolderCopies {
  /** The rounds in flight or queued, by `<agent>@<box>`, so two rounds of one copy never interleave. */
  private readonly rounds = new Map<string, Promise<CopyRound>>();
  private readonly last = new Map<string, CopyRound>();
  /** The copies whose last round failed, so a box that is away logs once and once more when rounds work again. */
  private readonly failing = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: CopyDeps) {}

  /** The agent's copy folder on `box`, or undefined on the agent's own box and on a box whose agents dir this server does not know. */
  dir(agent: AgentRecord, box: string): string | undefined {
    if (box === agent.host) return undefined;
    const agentsDir = this.deps.agentsDir(box);
    return agentsDir ? join(agentsDir, agent.slug) : undefined;
  }

  /** Runs a round of every copy now and then every `COPY_ROUND_MS`, until `stop` or until this process seals its data dir in a hand-over. */
  start(everyMs = COPY_ROUND_MS): void {
    this.timer ??= setInterval(() => void this.all(), everyMs).unref();
    void this.all();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One round of every copy whose last round ended; `onBox` keeps it to the copies that involve that box, for the moment its link comes up. */
  async all(onBox?: string): Promise<void> {
    if (isSealed()) return this.stop();
    for (const agent of this.deps.agents()) {
      if (agent.archived) continue;
      for (const box of this.deps.boxes(agent)) {
        if (onBox !== undefined && onBox !== box && onBox !== agent.host) continue;
        if (!this.rounds.has(`${agent.id}@${box}`)) await this.sync(agent, box);
      }
    }
    await this.dropSpent(onBox);
  }

  /**
   * Removes each archived test agent's folder on the other boxes that are up, as `Agents.dropTestFolder` does on this one: until p521
   * (12-02) a test agent made on the Mac kept its folder there after its archive. A box that is away keeps its folders until a round
   * that reaches it, which the link coming up starts. Each round asks again, since a turn that ends after the archive writes the folder again.
   */
  private async dropSpent(onBox?: string): Promise<void> {
    for (const { agent, boxes } of this.deps.spentTests()) {
      // Destructive on shared state: only an archived test agent's own folder, one level under the box's agents dir.
      if (!agent.test || !agent.archived || !agent.slug) continue;
      for (const box of boxes) {
        const agentsDir = this.deps.agentsDir(box);
        if ((onBox !== undefined && onBox !== box) || !agentsDir || !this.deps.up(box)) continue;
        const dir = join(agentsDir, agent.slug);
        if (dirname(dir) !== agentsDir) continue;
        const key = `drop ${agent.id}@${box}`;
        try {
          if (await this.deps.files(box).removeFolder(dir)) this.deps.log(`removed archived test agent ${agent.id}'s folder ${dir} on ${box}`);
          // The folder of its own files beside it (pi-host own-ledger.ts `ownFolder`).
          if (await this.deps.files(box).removeFolder(ownFolder(dir))) this.deps.log(`removed archived test agent ${agent.id}'s folder ${ownFolder(dir)} on ${box}`);
          // Its work and comm threads' own ~/scratch folders there, by exact name (c273).
          for (const name of testScratchNames(agent)) {
            if (await this.deps.files(box).removeScratch(name)) this.deps.log(`removed archived test agent ${agent.id}'s scratch folder ~/scratch/${name} on ${box}`);
          }
          // Its egress log, last, since a relay from before it answers the call with an error.
          if (await this.deps.files(box).removeEgressLog(agent.id)) this.deps.log(`removed archived test agent ${agent.id}'s egress log on ${box}`);
          if (this.failing.delete(key)) this.deps.log(`removing archived test agent folders on ${box} works again`);
        } catch (error) {
          if (!this.failing.has(key)) this.deps.log(`could not remove archived test agent ${agent.id}'s folder ${dir} on ${box}, each round tries again: ${error instanceof Error ? error.message : String(error)}`);
          this.failing.add(key);
        }
      }
    }
  }

  /** A round of each copy of the agent, after the rounds already queued for it; never throws. */
  async syncAgent(agent: AgentRecord): Promise<CopyRound[]> {
    return Promise.all(this.deps.boxes(agent).map(box => this.sync(agent, box)));
  }

  /** A round of the agent's copy on `box`, after the ones already queued for it. A failure is in the answer and the log, and never throws. */
  sync(agent: AgentRecord, box: string): Promise<CopyRound> {
    const key = `${agent.id}@${box}`;
    const next: Promise<CopyRound> = (this.rounds.get(key) ?? Promise.resolve()).then(() => this.round(agent, box)).then(round => {
      this.last.set(key, round);
      if (!round.ok && !this.failing.has(key)) {
        this.failing.add(key);
        this.deps.log(`folder copy of ${agent.id} on ${box}: rounds fail, each minute tries again and one more line says when they work; ${round.error}`);
      } else if (round.ok && this.failing.delete(key)) {
        this.deps.log(`folder copy of ${agent.id} on ${box}: rounds work again`);
      }
      const moved = [...round.toHome.map(item => `${item} to ${agent.host}`), ...round.toCopy.map(item => `${item} to ${box}`)];
      if (moved.length) this.deps.log(`folder copy of ${agent.id} on ${box}: ${moved.join(", ")}`);
      return round;
    }).finally(() => {
      if (this.rounds.get(key) === next) this.rounds.delete(key);
    });
    this.rounds.set(key, next);
    return next;
  }

  /** Each copy of the agent with what waits in it for the agent's box, read from the copy alone, so it answers while that box is away. */
  async status(agent: AgentRecord): Promise<CopyStatus[]> {
    const out: CopyStatus[] = [];
    for (const box of this.deps.boxes(agent)) {
      const dir = this.dir(agent, box);
      if (!dir) continue;
      const homeDir = agentFolderDir(this.deps.homeAgentsDir(agent), agent);
      const base = { box, dir, home: { box: agent.host, dir: homeDir, up: this.deps.up(agent.host) } };
      const last = this.last.get(`${agent.id}@${box}`);
      try {
        const copy = this.deps.files(box);
        const state = parseCopyState((await copy.get(join(dir, COPY_STATE_FILE))).text, agent, homeDir);
        const waiting: string[] = [];
        for (const name of COPY_FILES) if (fileStamp(await copy.get(join(dir, name))) !== state.files[name]) waiting.push(name);
        const held = new Map((await wholeStore(copy, harnessDirOf(dir))).map(entry => [entry.id, entryStamp(entry)]));
        for (const [id, stamp] of held) if (state.memory[id] !== stamp) waiting.push(`memory ${id}`);
        for (const id of Object.keys(state.memory)) if (!held.has(id)) waiting.push(`memory ${id} (deleted)`);
        out.push({ ...base, agreedAt: state.agreedAt, waiting, ...(last ? { last } : {}) });
      } catch (error) {
        out.push({ ...base, agreedAt: null, waiting: [], last: last ?? failed(agent, box, dir, error) });
      }
    }
    return out;
  }

  private async round(agent: AgentRecord, box: string): Promise<CopyRound> {
    const dir = this.dir(agent, box);
    if (!dir) return failed(agent, box, "", new Error(`this server does not know where agent folders live on ${box}`));
    for (const side of [agent.host, box]) if (!this.deps.up(side)) return failed(agent, box, dir, new Error(`${side} is away`));
    try {
      return await this.reconcile(agent, box, dir);
    } catch (error) {
      return failed(agent, box, dir, error);
    }
  }

  private async reconcile(agent: AgentRecord, box: string, dir: string): Promise<CopyRound> {
    const homeDir = agentFolderDir(this.deps.homeAgentsDir(agent), agent);
    const home = this.deps.files(agent.host);
    const copy = this.deps.files(box);
    const round: CopyRound = { agent: agent.id, box, dir, at: Date.now(), ok: true, toHome: [], toCopy: [], conflicts: [] };
    const lost: object[] = [];

    // Every read comes before the first write, so a box that drops in the middle of the reads leaves both sides as they were.
    const statePath = join(dir, COPY_STATE_FILE);
    const stateText = (await copy.get(statePath)).text;
    const state = parseCopyState(stateText, agent, homeDir);
    const files = await Promise.all(COPY_FILES.map(async name => ({ name, home: await home.get(join(homeDir, name)), copy: await copy.get(join(dir, name)) })));
    const [homeEntries, copyEntries] = await Promise.all([wholeStore(home, harnessDirOf(homeDir)), wholeStore(copy, harnessDirOf(dir))]);

    for (const file of files) {
      const stamps = { home: fileStamp(file.home), copy: fileStamp(file.copy) };
      const { move, conflict } = decide(stamps.home, stamps.copy, state.files[file.name], () => (file.home.modifiedAt ?? 0) >= (file.copy.modifiedAt ?? 0));
      if (conflict) {
        round.conflicts.push(file.name);
        lost.push({ at: round.at, item: file.name, kept: move === "toCopy" ? agent.host : box, lost: (move === "toCopy" ? file.copy : file.home).text });
      }
      if (move === "toHome") {
        await home.put(join(homeDir, file.name), stamps.copy === undefined ? null : file.copy.text!);
        round.toHome.push(file.name);
      } else if (move === "toCopy") {
        await copy.put(join(dir, file.name), stamps.home === undefined ? null : file.home.text!);
        round.toCopy.push(file.name);
      }
      const agreed = move === "toHome" ? stamps.copy : stamps.home;
      if (agreed === undefined) delete state.files[file.name];
      else state.files[file.name] = agreed;
    }

    const atHome = new Map(homeEntries.map(entry => [entry.id, entry]));
    const inCopy = new Map(copyEntries.map(entry => [entry.id, entry]));
    // Data integrity: a store with no entry at all, where the base holds some, was lost or replaced on its box, so the base is left out
    // and the other side fills it again. Read with the base, an empty side would delete every entry of the other.
    const refill = (atHome.size === 0 || inCopy.size === 0) && Object.keys(state.memory).length > 0;
    if (refill) this.deps.log(`folder copy of ${agent.id} on ${box}: ${atHome.size === 0 ? agent.host : box} lists no memory entry where ${Object.keys(state.memory).length} were agreed, so its store is filled again from the other side`);
    const base = refill ? {} : state.memory;
    const puts = { home: [] as HarnessEntry[], copy: [] as HarnessEntry[] };
    const drops = { home: [] as string[], copy: [] as string[] };
    const agreed: Record<string, string> = {};
    for (const id of new Set([...atHome.keys(), ...inCopy.keys(), ...Object.keys(base)])) {
      const h = atHome.get(id);
      const c = inCopy.get(id);
      const { move, conflict } = decide(h && entryStamp(h), c && entryStamp(c), base[id], () => timeOf(h) >= timeOf(c));
      if (conflict) {
        round.conflicts.push(`memory ${id}`);
        lost.push({ at: round.at, item: `memory ${id}`, kept: move === "toCopy" ? agent.host : box, lost: move === "toCopy" ? c : h });
      }
      const winner = move === "toHome" ? c : h;
      if (move !== "none") {
        const to = move === "toHome" ? "home" : "copy";
        if (winner) puts[to].push(winner);
        else drops[to].push(id);
        round[move].push(winner ? `memory ${id}` : `memory ${id} (deleted)`);
      }
      if (winner) agreed[id] = entryStamp(winner);
    }
    // The agent's box first: when it drops here, the copy still holds every write that waits and the next round sends them again by id.
    if (puts.home.length) await AgentFolders.boxMemory(home, harnessDirOf(homeDir), { action: "put", entries: puts.home });
    if (drops.home.length) await AgentFolders.boxMemory(home, harnessDirOf(homeDir), { action: "delete", ids: drops.home });
    if (puts.copy.length) await AgentFolders.boxMemory(copy, harnessDirOf(dir), { action: "put", entries: puts.copy });
    if (drops.copy.length) await AgentFolders.boxMemory(copy, harnessDirOf(dir), { action: "delete", ids: drops.copy });

    if (lost.length) {
      const path = join(dir, COPY_CONFLICTS_FILE);
      const before = (await copy.get(path)).text ?? "";
      await copy.put(path, before + lost.map(line => JSON.stringify(line)).join("\n") + "\n");
      this.deps.log(`folder copy of ${agent.id} on ${box}: both sides changed ${round.conflicts.join(", ")}; the later edit is kept and the other is in ${path}`);
    }
    if (state.agreedAt === null || round.toHome.length || round.toCopy.length) state.agreedAt = round.at;
    // Ids in one order, so a round that changed nothing builds the same text and writes no file.
    state.memory = Object.fromEntries(Object.entries(agreed).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const text = JSON.stringify(state, null, 1) + "\n";
    if (text !== stateText) await copy.put(statePath, text);
    return round;
  }
}

const harnessDirOf = (folder: string): string => dirname(harnessPath(folder));

const failed = (agent: AgentRecord, box: string, dir: string, error: unknown): CopyRound =>
  ({ agent: agent.id, box, dir, at: Date.now(), ok: false, error: error instanceof Error ? error.message : String(error), toHome: [], toCopy: [], conflicts: [] });

/** Every memory entry of a store as one list; an answer that holds fewer entries than it counts is no list to compare, so it throws. */
async function wholeStore(files: BoxFiles, harnessDir: string): Promise<HarnessEntry[]> {
  const request: MemoryRequest = { action: "page", limit: WHOLE_STORE };
  const answer: MemoryAnswer = await AgentFolders.boxMemory(files, harnessDir, request);
  if (answer.entries.length !== answer.count) throw new Error(`the memory store in ${harnessDir} counts ${answer.count} entries and listed ${answer.entries.length}`);
  return answer.entries;
}
