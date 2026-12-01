/**
 * Drops for good each walk test agent that stayed archived with no change in `DROP_TEST_MS` (72 h): its record, its aliases, its DM
 * room and each archived test room whose members are all gone, their posts, feed cursors and feed marks, its threads' agent refs and host
 * routes, and the read marks of its threads and rooms. Owner rule c164: data only test accounts use gets wiped, not migrated.
 *
 * On 11-30 the live chat.sqlite held 2,393 agent records, 2,363 of them archived test agents, and 3,515 test rooms of 3,576. Every start
 * read them all, with 5,238 of 6,535 agent ref rows and about 10,476 of 13,192 host route rows that belonged to their threads, while the
 * successor of a release held the port: about 0.4 s of the start's 1.0 s of state read on CPU.
 *
 * pi-host keeps the threads, so their ids stay in one cache row, `cache/dropped-tests.json`, which the start reads into the agent store
 * (`droppedThreads`, `droppedIds`). The thread list leaves those threads out (`Threads.spent`), the box rows leave them out
 * (`MultiHost.dropped`), and every test check reads them as test ids (`AgentStore.isTest`, `hiddenThreads`).
 */
import type { AgentId } from "../web/src/lib/api/types.ts";
import type { AgentRecord, AgentStore, RoomId, RoomRow } from "./agent-store.ts";
import type { StateFile, Store } from "./store.ts";
import { parseConversationId, type Threads } from "./threads.ts";

/**
 * How long a test agent's record, rooms and posts stay after its threads' last change: 72 h. Its threads leave the thread list at
 * `SPENT_TEST_MS` (6 h), but agent factory's blind jobs grade a test agent's posts from chat.sqlite after its archive, and on 11-30 account
 * waits put that grading 4 to 9 hours later (agent factory, 11-30).
 */
export const DROP_TEST_MS = 72 * 3_600_000;

/** The cache row that keeps the dropped ids. */
export const DROPPED_CACHE = "dropped-tests";
interface DroppedCache { v: 1; threads: string[]; ids: string[] }

/**
 * The first run, a minute after the loops start: a start's busy part is its first minute, which the journal's "first minute" line
 * measures (d6c3ee519). Then one run an hour, as walks archive about 200 test agents a day (2,151 at 18:00Z on 11-29, 2,363 at 00:41Z
 * on 11-30).
 */
const FIRST_MS = 60_000;
const EVERY_MS = 3_600_000;
/**
 * Records or rooms per slice and per pick turn; each runs in one turn of the event loop. On copies of the live data of 11-30 at box load
 * 140 to 230 the first run dropped 2,211 agents, 3,308 rooms and 4,900 threads in 18 slices, and its longest slice took 8 to 17 ms in 6 of
 * 7 runs and 81 ms in one (~/work/release-wait/purge-bench.mts).
 */
const SLICE = 200;

/** What one slice or one run drops: the records and their ids, the rooms, and every thread of the records. */
export interface Drop {
  records: AgentRecord[];
  agents: Set<AgentId>;
  rooms: Set<RoomId>;
  threads: Set<string>;
}

/** Reads the dropped ids into the agent store; the App calls it before anything reads a test id. */
export function readDropped(state: Pick<Store, "cache">, store: AgentStore): void {
  const kept = state.cache<Partial<DroppedCache>>(DROPPED_CACHE, {});
  if (kept.v === 1) {
    store.droppedThreads = new Set(kept.threads ?? []);
    store.droppedIds = new Set(kept.ids ?? []);
  }
  store.saveTestThreads();
}

/** An agent's threads: its work thread, each thread aliased to it and each comm thread. */
function threadsOf(store: AgentStore, record: AgentRecord): string[] {
  return [...new Set([record.workThread, ...store.aliasedTo(record.id), ...Object.values(record.comm ?? {})])];
}

/** An archived test room whose agent or members are all gone, or an archived test channel or Solo room with no member made over `DROP_TEST_MS` ago. */
function spentRoom(row: RoomRow, gone: (id: AgentId) => boolean, now: number): boolean {
  if (!row.test || !row.archived) return false;
  if (row.kind === "dm") return gone(row.agent);
  return row.members.length ? row.members.every(m => gone(m.agent)) : now - row.createdAt > DROP_TEST_MS;
}

/**
 * The test agents to drop: archived, with a work thread the thread list left out as spent (`Threads.spentThreads`) or a run that a stop
 * cut short dropped, and no thread the list still holds, and the rooms that go with them. A member with no record counts as gone, since an
 * earlier run dropped it.
 */
export async function pickSpent(store: AgentStore, threads: Pick<Threads, "spentThreads" | "thread">, now = Date.now()): Promise<{ slices: Drop[]; longest: number }> {
  const owned = new Map<AgentRecord, string[]>();
  const records = store.agents.agents;
  let longest = 0;
  for (let i = 0; i < records.length; i += SLICE) {
    if (i) await new Promise(resolve => setImmediate(resolve));
    const at = performance.now();
    for (const record of records.slice(i, i + SLICE)) pickOne(record);
    longest = Math.max(longest, performance.now() - at);
  }
  await new Promise(resolve => setImmediate(resolve));
  const at = performance.now();
  const slices = cut(store, owned, now);
  return { slices, longest: Math.max(longest, performance.now() - at) };

  function pickOne(record: AgentRecord): void {
    if (record.test !== true || !record.archived) return;
    const lastAt = threads.spentThreads.get(record.workThread);
    if (!store.droppedThreads.has(record.workThread) && (lastAt === undefined || now - lastAt <= DROP_TEST_MS)) return;
    const own = threadsOf(store, record);
    if (own.every(thread => threads.thread(thread) === undefined)) owned.set(record, own);
  }
}

/** The picked records' rooms and the rooms whose members are all gone, cut into slices. */
function cut(store: AgentStore, owned: ReadonlyMap<AgentRecord, string[]>, now: number): Drop[] {
  const records = [...owned.keys()];
  const agents = new Set(records.map(record => record.id));
  const gone = (id: AgentId): boolean => agents.has(id) || !store.agentOf(id);
  const rooms = new Set(store.rooms.rooms.filter(row => spentRoom(row, gone, now)).map(row => row.id));
  const slices: Drop[] = [];
  for (let i = 0; i < records.length; i += SLICE) {
    const part = records.slice(i, i + SLICE);
    slices.push({
      records: part, agents: new Set(part.map(record => record.id)), rooms: new Set(part.map(record => record.room).filter(room => rooms.has(room))),
      threads: new Set(part.flatMap(record => owned.get(record)!)),
    });
  }
  const dms = new Set(records.map(record => record.room));
  const others = [...rooms].filter(room => !dms.has(room));
  for (let i = 0; i < others.length; i += SLICE) slices.push({ records: [], agents: new Set(), rooms: new Set(others.slice(i, i + SLICE)), threads: new Set() });
  return slices;
}

/** Deletes the thread kinds of `threads` and the read marks, job archives and sidebar prefs of `rooms` and of conversations in `threads`. */
function dropMarks(file: StateFile, rooms: ReadonlySet<RoomId>, threads: ReadonlySet<string>): boolean {
  let changed = false;
  for (const thread of threads) {
    if (!(thread in file.threads)) continue;
    delete file.threads[thread];
    changed = true;
  }
  for (const marks of [file.reads, file.archivedJobs, file.sidebar]) {
    if (!marks) continue;
    for (const key of Object.keys(marks)) {
      if (!rooms.has(key) && !threads.has(parseConversationId(key).thread)) continue;
      delete marks[key];
      changed = true;
    }
  }
  return changed;
}

export interface SpentDeps {
  store: AgentStore;
  state: Pick<Store, "state" | "saveMarks" | "saveCache">;
  threads: Pick<Threads, "spentThreads" | "thread">;
  /** Forget what the rest of the server keeps of a run's drops and save it, one step per turn: agent refs, host routes and feed marks. */
  forget: readonly ((drop: Drop) => void)[];
  log: (line: string) => void;
}

export class SpentTests {
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;
  /** Set by `stop`: a run going ends at its next slice. */
  private stopped = false;

  constructor(private readonly deps: SpentDeps) {}

  /** Runs a minute after the loops start and then once an hour, until `stop`. */
  start(firstMs = FIRST_MS, everyMs = EVERY_MS): void {
    this.stopped = false;
    clearTimeout(this.timer);
    const tick = (): void => {
      void this.run().catch(error => this.deps.log(`spent test agents: the drop failed: ${error instanceof Error ? error.message : String(error)}`));
      this.timer = setTimeout(tick, everyMs);
      this.timer.unref();
    };
    this.timer = setTimeout(tick, firstMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * Drops every spent test agent, one slice of records or rooms per turn of the event loop, then forgets the rest and saves each kind once,
   * and answers how many agents it dropped. One run at a time.
   */
  run(): Promise<number> {
    this.running ??= this.runOnce().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async runOnce(): Promise<number> {
    const began = performance.now();
    const { store, state, threads } = this.deps;
    const { slices, longest: pick } = await pickSpent(store, threads);
    if (!slices.length) return 0;
    let longest = 0;
    let done = 0;
    for (const slice of slices) {
      await new Promise(resolve => setImmediate(resolve));
      if (this.stopped) break;
      const at = performance.now();
      // The ids go to the cache before any save can write the records without them, so a thread never outlives both.
      store.drop(slice.agents, slice.rooms, slice.threads);
      state.saveCache(DROPPED_CACHE, { v: 1, threads: [...store.droppedThreads], ids: [...store.droppedIds] } satisfies DroppedCache);
      longest = Math.max(longest, performance.now() - at);
      done += 1;
    }
    // A stop leaves the saves to the next run: the ids are kept, so it picks the same records again (`pickSpent`).
    if (this.stopped || !done) return 0;
    const made = slices.slice(0, done);
    const all: Drop = {
      records: made.flatMap(slice => slice.records), agents: new Set(made.flatMap(slice => [...slice.agents])),
      rooms: new Set(made.flatMap(slice => [...slice.rooms])), threads: new Set(made.flatMap(slice => [...slice.threads])),
    };
    // Each save below compares or renders every row left, so each runs once per run, after the drops made the rows few, in a turn of its own.
    const saves: number[] = [];
    const turn = async (step: () => void): Promise<void> => {
      await new Promise(resolve => setImmediate(resolve));
      const at = performance.now();
      step();
      saves.push(Math.round(performance.now() - at));
    };
    await turn(() => {
      if (dropMarks(state.state, all.rooms, all.threads)) state.saveMarks();
      for (const thread of all.threads) threads.spentThreads.delete(thread);
    });
    for (const step of this.deps.forget) await turn(() => step(all));
    await turn(() => store.saveDrops());
    this.deps.log(`spent test agents: dropped ${all.records.length} agents, ${all.rooms.size} rooms and ${all.threads.size} threads in ${done} of ${slices.length} slices, ` +
      `${Math.round(performance.now() - began)} ms; the longest pick turn took ${Math.round(pick)} ms, the longest slice ${Math.round(longest)} ms, and the saves ${saves.join(", ")} ms`);
    return all.records.length;
  }
}
