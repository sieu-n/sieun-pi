/**
 * The chat server's own small state in its data dir: thread kinds and read marks. Agents and every room (DMs, channels and Solo rooms) with
 * their post logs are agent-store.ts, duties and check-ins boards.ts. pi-host owns every thread's entries; nothing here copies them. One process writes these files.
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { sealedFor } from "./disk.ts";
import { dirname, join } from "node:path";
import { readLatest, writeJsonLater } from "./disk.ts";
import type { AgentId, ConversationId, ConversationPrefs, SavedLayout, ThinkingLevel } from "../web/src/lib/api/types.ts";
import type { SavedSettings } from "../web/src/lib/api/shared/owner-settings.ts";
import { ChatRecords, type Doc } from "./chat-records.ts";
import { STATE } from "./record-kinds.ts";
import type { Kept } from "./kept-json.ts";

export interface ThreadMeta { kind: "chat" | "job"; parent?: AgentId }
/**
 * The owner's read point in a conversation. `from` is the top-level post he marked unread, which counts as unread whoever wrote it, until a
 * read of the room or his handling of the post (keep-unread.ts) clears it. In a channel or a Solo room a thread reply reads with its own
 * thread, not with the room (#sw-factory-build p282): `threads` is the seq he read each thread to, by its root post, and `threadsFrom` the
 * seq every thread is read to, which Mark as read on the room moves.
 */
export interface ReadMark { at: number; seq?: number; from?: string; threads?: Record<string, number>; threadsFrom?: number }

/** The seq he read the thread of the root post `root` to. */
export const threadRead = (mark: ReadMark | undefined, root: string): number => Math.max(mark?.threads?.[root] ?? 0, mark?.threadsFrom ?? 0);

/** A mark's thread read points alone, which a move of the room's own read point keeps. */
export function threadMarks(mark: Pick<ReadMark, "threads" | "threadsFrom"> | undefined): Pick<ReadMark, "threads" | "threadsFrom"> {
  return { ...(mark?.threads ? { threads: mark.threads } : {}), ...(mark?.threadsFrom !== undefined ? { threadsFrom: mark.threadsFrom } : {}) };
}

/**
 * The read point that reading to `seq`, or to the newest post when absent, leaves; `unreadFrom` puts it just before that post instead and
 * keeps the post as `from`, so it counts as unread even when it is the owner's own. A thread reply marked unread leaves the room's read
 * point where it was, as Slack marks only its thread unread; its Keep unread item in Later stands for the thread. The thread read points
 * of `current` stay.
 */
export function readMark(
  posts: readonly { id: string; seq: number; threadRoot?: string }[], seq: number | undefined, unreadFrom: string | undefined, room: string, current?: ReadMark,
): ReadMark {
  const last = posts.at(-1)?.seq ?? 0;
  if (unreadFrom !== undefined) {
    const post = posts.find(p => p.id === unreadFrom);
    if (!post) throw new Error(`No post ${unreadFrom} in ${room}.`);
    if (post.threadRoot) return current ?? { at: Date.now(), seq: 0 };
    return { at: Date.now(), seq: post.seq - 1, from: post.id, ...threadMarks(current) };
  }
  return { at: Date.now(), seq: Math.min(seq ?? last, last), ...threadMarks(current) };
}

export interface StateFile {
  v: 1;
  threads: Record<string, ThreadMeta>;
  reads: Record<ConversationId, ReadMark>;
  /** Jobs inside a thread the owner archived, with when: pi-host has no archive of its own for a conversation inside a thread. */
  archivedJobs?: Record<ConversationId, number>;
  /** The owner's star, mute and close or leave per room (sidebar-prefs.ts). */
  sidebar?: Record<ConversationId, ConversationPrefs>;
  /** The owner's sidebar sections, placements, sorts and folds, so every browser and the desktop app show the same sidebar. */
  sidebarLayout?: SavedLayout;
  /** The owner's status, notification setting and recent searches, the same in every browser and the desktop app (owner-settings.ts). */
  ownerSettings?: SavedSettings;
}

export function writeJson(path: string, value: unknown): void {
  if (sealedFor(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`);
  renameSync(tmp, path);
}
export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readLatest(path) ?? "") as T;
  } catch {
    return fallback;
  }
}

/**
 * What a save of the agent records or of the state changed, for the thread list (`Threads.saved`): the id of each agent whose record
 * changed in a field every thread of the agent reads (its name, its archive, its test flag), and the id of each thread whose own alias,
 * kind, comm map, job list, job archive or read mark changed. "all" is for a save that can name none, such as a migration's.
 */
export type Changed = readonly string[] | "all";

export class Store {
  /** state.json, or its rows in chat.sqlite once the server keeps the state kind there (chat-records.ts); `state` is its value. */
  private readonly stateDoc: Doc<StateFile>;

  constructor(readonly dir: string, readonly records: ChatRecords = ChatRecords.standalone(dir)) {
    mkdirSync(dir, { recursive: true });
    this.stateDoc = records.doc(STATE);
  }

  get state(): StateFile {
    return this.stateDoc.value;
  }
  set state(value: StateFile) {
    this.stateDoc.value = value;
  }

  /**
   * The caches as rows of chat.sqlite (kept-json.ts), which the App sets when APPS_CHAT_DB_KINDS names the cache kind; without it each
   * cache is its JSON file under cache/.
   */
  caches?: Kept;

  /** A copy of what pi-host last said, such as the thread list, so pages render while pi-host starts. */
  cache<T>(name: string, fallback: T): T {
    if (this.caches) return (this.caches.read(`cache/${name}.json`) as T | undefined) ?? fallback;
    return readJson<T>(join(this.dir, "cache", `${name}.json`), fallback);
  }
  /** Whether a cache of that name was ever saved, read without its parse. */
  hasCache(name: string): boolean {
    return this.caches ? this.caches.has(`cache/${name}.json`) : readLatest(join(this.dir, "cache", `${name}.json`)) !== undefined;
  }
  saveCache(name: string, value: unknown): void {
    if (this.caches) void this.caches.write(`cache/${name}.json`, value);
    else writeJsonLater(join(this.dir, "cache", `${name}.json`), value);
  }

  /** Counts the saves of state.json; what reads the thread kinds keys its caches on it. */
  version = 0;
  /** Hears each counted save of state.json with what it changed; the thread list drops the summaries that read it (`Threads.saved`). */
  onState: (changed: Changed) => void = () => {};

  /**
   * Saves state.json after a change a thread's summaries or rows read: a thread's kind, a job's archive or a thread's read mark. `changed`
   * names each thread the change is about, so the thread list builds only their summaries again.
   */
  saveState(changed: Changed): void {
    this.version += 1;
    this.stateDoc.save();
    this.onState(changed);
  }

  /**
   * Saves state.json after a change no thread summary reads: a room's read mark, the sidebar's layout and prefs, the owner's settings.
   * The save count stays. Until 11-29 each such save counted, so each room the owner opened (its read mark) dropped every thread's
   * summaries, 5,300 threads built and compared again at the next thread list read (~/work/p155-sweep/rig-split.md).
   */
  saveMarks(): void {
    this.stateDoc.save();
  }

  imagePath(name: string): string {
    return join(this.dir, "images", name);
  }
}

export type { ThinkingLevel };
