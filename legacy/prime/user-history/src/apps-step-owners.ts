import type { ChatBoard, PlanItem } from "./shared/types.ts";
import { type OwnerReads, stepSessions, unmovedSteps, type WaitLinks, withDescendantActivity } from "./unmoved-steps.ts";
import type { Wake } from "./wakes.ts";

/**
 * Who owns each open step of a chat of the new chat app (apps/chat on :5184). The app's own clock tells each chat what nobody owns and
 * GET /api/agents/:id/steps counts it by these rules (apps/chat server/step-owners.ts), and fable auditor's sweep reads a step's wakes with
 * `wokenStep`. Until 11-03 only the Chat system duty (d9, scripts/duties/chat-system.ts) read them: at 09:03Z it counted vent's p126
 * waiting on the release owner and chrome extension's p20 waiting on mac-management, each with no wake and no job, and no part of :5184
 * had told either chat.
 */

/** One job of a chat as `GET /api/agents/:id/agents` lists it: its name, whether it works now, its session and its last write. */
export interface AppsJobRow { name: string; state: string; sessionId?: string; sender?: string; lastActivityAt?: string }
export interface AppsChat {
  id: string; name: string; board: ChatBoard | null; jobs: AppsJobRow[];
  /** The chat's own work thread, whether it works now and when it last wrote, as `GET /api/agents` lists it. */
  thread?: string; working?: boolean; updatedAt?: number;
  /** Its check-in interval (`GET /api/agents/:id/check-in`), which sets the live window its steps' owners get, as a Prime chat's does. */
  everyMs?: number;
}
/** One thread or job as `GET /api/conversations` lists it: its id (`<thread>` or `<thread>:<conversation>`), name, state, last write and parent. */
export interface AppsSession { id: string; name?: string; status?: string; lastActivityAt?: number; parent?: string }

/**
 * A :5184 wake's session (`<thread>--<conversation>`, server/wakes.ts `wakeSession`) as the app's job rows name it: the thread alone for its
 * first conversation, a root job or the chat itself, and `<thread>:<conversation>` for a subagent in it.
 */
export const wakeRowSession = (session: string): string => {
  const at = session.lastIndexOf("--");
  const conversation = at > 0 ? Number(session.slice(at + 2)) : NaN;
  if (!Number.isInteger(conversation)) return session;
  return conversation === 1 ? session.slice(0, at) : `${session.slice(0, at)}:${conversation}`;
};


/**
 * What `appsOwnerReads` reads from every session of the app, whatever the chat: when each session last wrote, raised to the newest write
 * below it (`withDescendantActivity`), each session's parent, and for each session the named sessions below it at any depth, by their place
 * in `sessions`. One pass over many chats builds it once (apps/chat server/step-owners.ts `tick`): on 11-29, with 5,354 sessions and 22
 * chats, building all of it again for each chat took 15 ms a chat at the median and 33 ms for the largest, as one 300 to 490 ms hold of the
 * server's loop (~/work/p155-sweep/rig-split.md).
 */
export interface AppsSessionIndex {
  sessions: readonly AppsSession[];
  now: number;
  activity: ReadonlyMap<string, number>;
  parents: ReadonlyMap<string, string>;
  below: ReadonlyMap<string, readonly number[]>;
  /** The sessions on a box that is away (`onAwayBox`), and every session above one. */
  away: ReadonlySet<string>;
}

/**
 * Whether a session's run sits on a box the chat server has no link to: its status reads "away" (apps/chat server/host/types.ts
 * `statusOf`), which a run gets that worked or slept when the link dropped. It resumes when the box answers, so its step waits on the box
 * and has an owner, as a step whose job sleeps on a board.wake has. At 10:33 KST on 11-29 fable auditor's sweep listed 5180 designer's p20
 * as a step nobody moves and started a Fable turn for it, and GET /steps counted it stuck, while its job "5180 home after brand added" sat
 * on the owner's Mac, asleep since 06:13 KST. Every reader of a step's owners asks this one rule: `appsOwnerReads`, and the sweep for the
 * jobs it reads itself.
 */
export const onAwayBox = (status: string | undefined): boolean => status === "away";

/** `sessions` and every session above one of them (`parents`, child to parent, at any depth). */
function withAncestors(sessions: Iterable<string>, parents: ReadonlyMap<string, string>): Set<string> {
  const out = new Set<string>();
  for (const session of sessions) {
    for (let up: string | undefined = session; up !== undefined && !out.has(up); up = parents.get(up)) out.add(up);
  }
  return out;
}

export function appsSessionIndex(sessions: readonly AppsSession[], now: number): AppsSessionIndex {
  const activity = new Map<string, number>();
  for (const row of sessions) {
    const at = row.status === "working" ? now : row.lastActivityAt ?? NaN;
    if (Number.isFinite(at) && at > (activity.get(row.id) ?? -Infinity)) activity.set(row.id, at);
  }
  const parents = new Map(sessions.flatMap(row => row.parent ? [[row.id, row.parent] as const] : []));
  const away = withAncestors(sessions.filter(row => onAwayBox(row.status)).map(row => row.id), parents);
  const below = new Map<string, number[]>();
  sessions.forEach((row, place) => {
    if (!row.name) return;
    const seen = new Set<string>();
    for (let up = row.parent; up !== undefined && !seen.has(up); up = parents.get(up)) {
      seen.add(up);
      const list = below.get(up);
      if (list) list.push(place);
      else below.set(up, [place]);
    }
  });
  return { sessions, now, activity: withDescendantActivity(activity, parents), parents, below, away };
}

/**
 * A :5184 chat's owner reads, as `rowOwnerReads` builds a Prime chat's from its catalog row: the chat and each job wrote at its last activity,
 * or now while it works, each job's name and sender name its session, and a session asleep on a wake the app still owes is live. A session
 * on a box that is away is live too (`onAwayBox`), with every session above it, by a job row's state or a session's status. `index`
 * is `appsSessionIndex(sessions, now)`, which a caller that reads many chats builds once.
 */
export function appsOwnerReads(chat: AppsChat, sessions: readonly AppsSession[], wakes: readonly Wake[], now: number,
  index: AppsSessionIndex = appsSessionIndex(sessions, now)): AppsOwnerReads {
  if (index.sessions !== sessions || index.now !== now) throw new Error("appsOwnerReads: the index is of other sessions or another time");
  // Every thread and job of the app is in the index, so a step owned by a root job (a solo thread no chat row lists) reads its job's last write.
  const activity = new RaisedActivity(index.activity);
  const named = new Map<string, string[]>();
  // A write of the chat or of one of its jobs also raises every session above it: a job waiting on its own subagents moves its step while
  // they work (`withDescendantActivity`).
  const wrote = (session: string, at: number) => {
    if (!Number.isFinite(at)) return;
    const seen = new Set<string>();
    for (let up: string | undefined = session; up !== undefined && !seen.has(up); up = index.parents.get(up)) {
      seen.add(up);
      if (at > (activity.get(up) ?? -Infinity)) activity.set(up, at);
    }
  };
  if (chat.thread) wrote(chat.thread, chat.working ? now : chat.updatedAt ?? NaN);
  for (const job of chat.jobs) {
    if (job.sessionId === undefined) continue;
    wrote(job.sessionId, job.state === "working" ? now : Date.parse(job.lastActivityAt ?? ""));
    for (const name of new Set([job.name, job.sender])) if (name && !named.get(name)?.includes(job.sessionId)) named.set(name, [...named.get(name) ?? [], job.sessionId]);
  }
  // A subagent of a job, at any depth below the chat, names its session too. At 09:16Z on 11-03 d9 counted agent factory's p72 and p73 stuck while
  // "fast agents list" and "fast accounts and usage", subagents of its d2 duty job, worked on them, since the chat's job rows list no subagent of a root job.
  const places = new Set([chat.id, ...chat.thread ? [chat.thread] : []].flatMap(root => index.below.get(root) ?? []));
  for (const place of [...places].sort((a, b) => a - b)) {
    const row = sessions[place]!;
    if (row.name && !named.get(row.name)?.includes(row.id)) named.set(row.name, [...named.get(row.name) ?? [], row.id]);
  }
  const threadWakes = chat.thread ? wakes.filter(wake => wake.session.startsWith(`${chat.thread}--`)) : [];
  const awayJobs = withAncestors(chat.jobs.flatMap(job => job.sessionId !== undefined && onAwayBox(job.state) ? [job.sessionId] : []), index.parents);
  return { activity, live: new Set([...wakes.map(wake => wakeRowSession(wake.session)), ...index.away, ...awayJobs]), named, threadWakes };
}

/**
 * The index's last writes with one chat's own over them. Each chat's reads copied the whole map until 11-29: with 7,300 sessions and a
 * copy per chat at each board clock pass, that and `appsStuckSteps`'s list of every entry were 2 MB of the 11.6 MB a second the live
 * :5184 server allocated with nobody on a page (GET /api/debug/heap?allocated=60, ~/work/p155-sweep/rig-split.md).
 */
class RaisedActivity implements ReadonlyMap<string, number> {
  private readonly own = new Map<string, number>();
  constructor(private readonly base: ReadonlyMap<string, number>) {}
  set(session: string, at: number): void {
    this.own.set(session, at);
  }
  get(session: string): number | undefined {
    const mine = this.own.get(session);
    return mine === undefined ? this.base.get(session) : mine;
  }
  has(session: string): boolean {
    return this.own.has(session) || this.base.has(session);
  }
  get size(): number {
    let size = this.base.size;
    for (const session of this.own.keys()) if (!this.base.has(session)) size += 1;
    return size;
  }
  forEach(each: (at: number, session: string, map: ReadonlyMap<string, number>) => void): void {
    this.base.forEach((at, session) => each(this.own.get(session) ?? at, session, this));
    this.own.forEach((at, session) => { if (!this.base.has(session)) each(at, session, this); });
  }
  /** Every entry as one map, in the order a copy with the chat's writes set over it has; only a test lists them. */
  private all(): Map<string, number> {
    const all = new Map(this.base);
    for (const [session, at] of this.own) all.set(session, at);
    return all;
  }
  entries() { return this.all().entries(); }
  keys() { return this.all().keys(); }
  values() { return this.all().values(); }
  [Symbol.iterator]() { return this.all()[Symbol.iterator](); }
}

/** A :5184 chat's owner reads with the wakes its own thread still owes, which hold a step their note names (`chatWakeNames`). */
export interface AppsOwnerReads extends OwnerReads { threadWakes: readonly Wake[] }

/** Whether a wake the chat's own thread still owes names the step in its note or goes off at the step's waitUntil. */
const chatWakeNames = (item: Pick<PlanItem, "id" | "waitUntil">, threadWakes: readonly Wake[]): boolean => {
  const until = Date.parse(item.waitUntil ?? "");
  const named = new RegExp(`\\b${item.id.replace(/[^\w-]/g, "")}\\b`);
  return threadWakes.some(wake => named.test(wake.note) || (wake.on.kind === "time" && wake.on.at === until));
};

/**
 * Whether a board.wake the app still owes moves a step: one of its owners (`stepSessions`) sleeps on it, or the chat's own thread owes one
 * that names the step (`chatWakeNames`), as the board skill's waits rule 2 reads it. An owner on a box that is away counts as well, since
 * `reads.live` holds it (`appsOwnerReads`). The fable auditor's sweep (apps/chat
 * scripts/duties/fable-sweep.ts) reads a step's wakes with it: at 04:08 KST on 11-24 it flagged Search product, misc.'s p96 as nobody moving
 * while its job komodo resource sync slept on a check wake whose note named p96.
 */
export function wokenStep(item: Pick<PlanItem, "id" | "job" | "sessionId" | "waitUntil">, reads: AppsOwnerReads): boolean {
  return stepSessions(item, reads.named).some(session => reads.live.has(session)) || chatWakeNames(item, reads.threadWakes);
}

/**
 * The open steps of a :5184 chat that nobody moves, read as a paused Prime chat's are (`unmovedSteps`), with its own owner reads. A blocked
 * step only waits, so its owner's last write within the live window does not move it: it moves while an owner works now, sleeps on a
 * board.wake or pool slot or sits on a box that is away (`onAwayBox`), while a wake of the chat's thread names it, or while an open For you todo or another chat's named step carries its
 * wait. Until 11-26 a blocked step whose idle job wrote within the window read as moving with nothing set to wake it, and fable auditor's
 * duty audit for the owner's c249 (#sw-factory-build p234, msg mwwklmfk) asked d5 to count such a step stuck.
 */
export function appsStuckSteps(chat: AppsChat, reads: AppsOwnerReads, now: number, links?: WaitLinks): PlanItem[] {
  const unmoved = new Set(unmovedSteps(chat.board, now, chat.everyMs, reads, links).map(item => item.id));
  const writing = new Map<string, number>();
  reads.activity.forEach((at, session) => { if (at >= now) writing.set(session, at); });
  const working: AppsOwnerReads = { ...reads, activity: writing };
  return unmovedSteps(chat.board, now, chat.everyMs, working, links)
    .filter(item => (item.status === "blocked" || unmoved.has(item.id)) && !chatWakeNames(item, reads.threadWakes));
}
