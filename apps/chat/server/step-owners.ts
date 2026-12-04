/**
 * Tells each chat what nobody owns on its board: its open steps nobody moves, by the rule the Chat system duty (d9) counts them with
 * (legacy/prime/user-history/src/apps-step-owners.ts), as today's chat service tells a Prime chat its unmoved steps (`Chats.unmoved`).
 * A chat is told when such a step appears and again each live window while the same steps stay. A notice is built at the tick
 * that starts its turn and never waits in the chat's queue, so it names only what nobody owns when the chat reads it. Until 11-03 the :5184
 * check-in only said "move each open step", and d9 found vent's p126 and chrome extension's p20 each waiting with no wake and no job, which
 * no part of the app had named to its chat.
 */
import { appsOwnerReads, appsSessionIndex, appsStuckSteps, type AppsChat, type AppsOwnerReads, type AppsSessionIndex } from "../../../legacy/prime/user-history/src/apps-step-owners.ts";
import { BRIEF_ITEMS } from "../../../legacy/prime/user-history/src/shared/brief-cap.ts";
import { unmovedLine } from "../../../legacy/prime/user-history/src/unmoved-steps.ts";
import type { PlanItem } from "../web/src/lib/api/shared/types.ts";
import type { AgentSummary } from "../web/src/lib/api/types.ts";
import { liveWindowMs } from "../../../legacy/prime/user-history/src/checkin-steps.ts";
import type { Boards } from "./boards.ts";
import { isBusy } from "./host/types.ts";
import { yieldLoop } from "./threads.ts";

const TOLD_CACHE = "step-owners";

/**
 * The turn a chat gets for its open steps nobody moves, with the moves the stuck rule credits: a job named in the step's job field, a
 * board.wake of the chat whose note names the step, the other chat's step that carries the wait, an open For you todo, or closing the step.
 */
function ownerNotice(steps: readonly PlanItem[], reads: AppsOwnerReads, windowMs: number): string {
  const lines = steps.map(step => unmovedLine(step, reads));
  const rest = lines.length - BRIEF_ITEMS;
  const listed = [...lines.slice(0, BRIEF_ITEMS), ...rest > 0 ? [`and ${rest} more`] : []];
  const minutes = Math.round(windowMs / 60_000);
  return `[board] Nobody moved these in the last ${minutes} min, so the Chat system duty (d9) counts them stuck: ${listed.join("; ")}. ` +
    `You are told again every ${minutes} min while they stay this way. Give each one a live owner this turn. ` +
    "When a step names a job that went quiet, check it and steer it, and start another job only when it stopped. " +
    "For other work, start a job and put its name in the step's job field. For a wait on another chat, a release or a box, set a board.wake on the thing " +
    "it waits for (check=, run= or at=) with the step id in its note, such as note=\"p12: release owner ships 1159418d29\". When another chat's open " +
    "step carries the wait, write it as \"<chat name>'s p123\" in waitFor. Link a wait on the owner to its open For you todo, and when that todo " +
    "is on another chat's board, start waitFor with \"<chat name>'s t8\". Otherwise close the step with its evidence.";
}

/** One read of what the stuck rule shares between boards (`StepOwners.shared`). */
export interface StuckShared {
  now: number; listed: readonly AgentSummary[]; others: ReadonlyMap<string, Awaited<ReturnType<Boards["board"]>>>; chats: readonly { id: string; name: string }[];
  sessions: ReturnType<Boards["threads"]["conversations"]>; wakes: Awaited<ReturnType<Boards["owedWakes"]>>; index: AppsSessionIndex;
}

export class StepOwners {
  /** What each chat was last told and when, kept across restarts, so a release does not tell the same gaps again inside their window. */
  private readonly told: Map<string, { key: string; at: number }>;
  private running = false;

  constructor(private readonly boards: Boards, private readonly log: (line: string) => void = () => {}) {
    this.told = new Map(Object.entries(boards.store.cache<Record<string, { key: string; at: number }>>(TOLD_CACHE, {})));
  }

  private remember(chat: string, entry: { key: string; at: number } | null): void {
    if (entry) this.told.set(chat, entry);
    else if (!this.told.delete(chat)) return;
    this.boards.store.saveCache(TOLD_CACHE, Object.fromEntries(this.told));
  }

  /** Each chat of the app (not archived, its box up) as d9 reads it through `GET /api/agents/:id/...`. */
  async chats(summaries: readonly AgentSummary[] = this.boards.threads.allSummaries()): Promise<AppsChat[]> {
    const chats: AppsChat[] = [];
    // One chat a turn of the loop: each read picks the chat's jobs out of every summary.
    for (const agent of this.listed()) {
      chats.push(await this.listedChat(agent, summaries));
      await yieldLoop();
    }
    return chats;
  }

  private listed(): AgentSummary[] {
    return this.boards.threads.agents().filter(agent => agent.kind === "chat" && !agent.archived && agent.hostState !== "away");
  }

  /** One chat's read; `summaries` is one list of every summary, shared by all the chats of a pass (`Boards.chatAgents`). */
  private async listedChat(agent: AgentSummary, summaries: readonly AgentSummary[] = this.boards.threads.allSummaries()): Promise<AppsChat> {
    const jobs = this.boards.chatAgents(agent.id, summaries);
    return {
      id: agent.id, name: agent.name, board: await this.boards.board(agent.id), thread: agent.thread, working: agent.status === "working", updatedAt: agent.updatedAt,
      jobs, everyMs: this.boards.checkIn(agent.id).everyMs,
    };
  }

  /**
   * The open steps of one board that nobody moves, by the rule d9 counts with (`appsStuckSteps`): a step is moved while one of its owners
   * works, wrote within the live window, sleeps on a board.wake or waits for a pi-pool slot, while a wake of the chat's own thread names it, or
   * while its wait hands it to another chat's open step, and held while an open For you todo or an owner correction holds it. GET /steps and
   * the check-in precheck read this one rule: until 11-24 the check-in credited only a working job named in the step's job field, and d5's first
   * run counted 15 stuck steps where this rule finds fewer, such as Crawler guy's six steps that wait on its work thread's prod-lanes wake.
   */
  async stuck(id: string, now = Date.now(), summaries: readonly AgentSummary[] = this.boards.threads.allSummaries(), shared?: StuckShared): Promise<PlanItem[]> {
    const read = shared ?? await this.shared(now);
    if (read.now !== now) throw new Error("StepOwners.stuck: the shared read is of another time");
    const agent = read.listed.find(each => each.id === id);
    const chat = agent ? await this.listedChat(agent, summaries) : await this.rootChat(id, summaries);
    return appsStuckSteps(chat, appsOwnerReads(chat, read.sessions, read.wakes, now, read.index), now, { self: chat.id, others: read.others, chats: read.chats });
  }

  /**
   * What the stuck rule reads the same for every board at `now`: each chat's board and name, every session of the app with its index, and
   * the wakes still owed. Until 11-29 `stuck` built all of it for each call, with the jobs of every chat (`chats`) to read
   * one: GET /steps took 73 ms a call at the median, and 17 calls at once from the agent boards precheck, or a page's panels, queued behind
   * each other (47 lines 100 to 311 ms late at 00:40:53Z on 11-29). The parts take a turn of the loop each.
   */
  async shared(now = Date.now()): Promise<StuckShared> {
    const listed = this.listed();
    const boards = await Promise.all(listed.map(async agent => [agent.id, await this.boards.board(agent.id)] as const));
    const wakes = await this.boards.owedWakes(now);
    await yieldLoop();
    const sessions = this.boards.threads.conversations();
    await yieldLoop();
    const index = appsSessionIndex(sessions, now);
    return { now, listed, others: new Map(boards), chats: listed.map(agent => ({ id: agent.id, name: agent.name })), sessions, wakes, index };
  }

  /** A board that no agent of the app owns, such as a root chat's, read as `chats` reads an agent's. */
  private async rootChat(id: string, summaries: readonly AgentSummary[] = this.boards.threads.allSummaries()): Promise<AppsChat> {
    const thread = this.boards.threadOf(id);
    const row = this.boards.threads.thread(thread);
    const jobs = this.boards.chatAgents(id, summaries);
    return {
      id, name: this.boards.nameOf(id), board: await this.boards.board(id), thread, working: this.boards.rootRunning(thread), ...(row ? { updatedAt: row.updatedAt } : {}),
      jobs, everyMs: this.boards.checkIn(id).everyMs,
    };
  }

  /**
   * Whether the chat's own conversation runs a turn or waits for its slot, by the app's last thread list read (2 s apart). pi-host has the
   * last word (`whenBusy: "reject"`); this read keeps the app from asking it at every tick of a long turn, since pi-host ranks a harness
   * digest for each input before it refuses one.
   */
  private busy(thread: string): boolean {
    if (this.boards.rootRunning(thread)) return true;
    const row = this.boards.threads.thread(thread);
    return row?.status === "sleeping" && row.children === 0;
  }

  async tick(now = Date.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const chats = await this.chats();
      // The pass's one list of every conversation and one walk of them, each a turn of its own (`shared`), which all the chats read.
      const { sessions, wakes, index } = await this.shared(now);
      const links = { others: new Map(chats.map(chat => [chat.id, chat.board] as const)), chats: chats.map(chat => ({ id: chat.id, name: chat.name })) };
      for (const listed of chats) {
        // The loop gets a turn before each chat's read, as in the board clock's own pass (`Boards.tick`).
        await yieldLoop();
        if (this.boards.stopped) return;
        if (!listed.thread) continue;
        // The board as it is now: telling the chats before this one can take seconds each while pi-host is slow.
        const chat = { ...listed, thread: listed.thread, board: await this.boards.board(listed.id) };
        const reads = appsOwnerReads(chat, sessions, wakes, now, index);
        const steps = appsStuckSteps(chat, reads, now, { self: chat.id, ...links });
        const key = steps.map(step => step.id).join(",");
        if (!key) { this.remember(chat.id, null); continue; }
        const window = liveWindowMs(chat.everyMs ?? Infinity);
        const last = this.told.get(chat.id);
        if (last?.key === key && now - last.at < window) continue;
        // A chat is told at the first tick that finds its own conversation idle, and the notice starts that turn. A turn in progress takes
        // none (`reject`), so no notice waits in a queue and a chat never holds two.
        // From 11-26 a notice went to a busy chat as a follow-up: on 11-28 one built at 11:56:24Z and a second built at 13:12:46Z, after a
        // release at 13:12:07Z emptied the in-memory list of unanswered notices, waited 127 and 51 min in devops guy's queue and named p150,
        // which it had closed at 14:01:43Z, 2 min before they were placed. Of its 41 notices from 11-26 to 11-28, the first idle tick came
        // at most 1.7 min after the follow-up was placed. Until 11-26 a chat was told only while its thread and every duty run of it were
        // idle: on 11-25 that left devops guy none of the 124 ticks from 21:06Z to 22:08Z, while its thread alone was idle at 33 of them.
        if (this.busy(chat.thread)) continue;
        await this.boards.host.submit(chat.thread, {
          text: ownerNotice(steps, reads, window), whenBusy: "reject", requestId: `owners:${chat.id}:${now}`,
          entry: { kind: "agent.message", data: { from: "board", via: "owners" } },
        }).then(() => {
          this.remember(chat.id, { key, at: now });
          this.log(`owners: told ${chat.name} nobody owns ${key}`);
        }, error => { if (!isBusy(error)) this.log(`owners: telling ${chat.name} failed: ${String(error)}`); });
      }
    } finally {
      this.running = false;
    }
  }
}
