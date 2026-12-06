/**
 * The new chat (apps/chat, :5184) as a durable thread's chat tools reach it: the thread's board, its check-in, its agents and the owner's
 * For you list, over the chat server's HTTP API on loopback (apps/chat/server/http.ts). The chat server is the board's one writer: it applies
 * an agent's ops with its reducer (`Boards.apply`, actor `agent`) to the thread's `chat.board` document in pi-host and tells its pages, as
 * Prime's chat service does for a Prime chat's `chat_board` (legacy/prime/user-history/src/agent-board.ts `agentOpsViaService`).
 */
import type { CheckInSetting, CheckInSettings } from "../../../../legacy/prime/user-history/src/checkin-settings.ts";
import type { ChatAgent, ChatBoard, OwnerTodo } from "../../../../legacy/prime/user-history/src/shared/types.ts";
import type { ForMeItem, ForMeList, ForMeStatus, SearchResult } from "../../../../apps/chat/web/src/lib/api/types.ts";
import { ChatNoAnswer, platformAgentOf, type PlatformAgent } from "./agent-profile.ts";
import type { LaterChange } from "./later.ts";
import type { PostImages } from "./post-images.ts";

export const CHAT_URL_ENV = "PI_HOST_CHAT_URL";
export const DEFAULT_CHAT_URL = "http://127.0.0.1:5184";

/** apps/chat's CheckInView (web/src/lib/api/types.ts): `everyMs` is the interval it runs at, and `planEveryMs` the setting while a board with no open step runs daily. */
export interface CheckInView { everyMs: number; planEveryMs?: number; paused: boolean; pausedUntil: number | "forever" | null; nextAt: number | null; lastAt: number | null }
export interface OtherAsk { chat: string; id: string; text: string; at: string }
/** What apps/chat holds of one image file a post embeds by path (apps/chat box-images.ts `LocalImageState`). */
export type LocalImageState =
  | { path: string; state: "here" }
  | { path: string; state: "missing"; error: string }
  | { path: string; state: "copy"; have?: { size: number; mtimeMs: number } };
/** apps/chat's answer to a speak (rooms.ts `SpeakAnswer`). */
export type SpeakAnswer = { kind: "posted"; room: string; id: string } | { kind: "held"; text: string } | { kind: "unknown" };

/**
 * How long a cross-box agent message keeps trying while it gets no answer or a box's link to apps/chat is down (`ChatApp.agentMessage`):
 * twice the longest gap from a drop to the next link while the Mac was awake on 12-03, 91 s.
 */
export const AGENT_MESSAGE_WAIT_MS = 180_000;

/** apps/chat's answer to an agent message: `submission` once the target's pi-host took it, `queued` with a plain line while apps/chat keeps it. */
export interface AgentMessageAnswer { thread: string; name: string; box: string; submission?: number; queued?: string }

/** A cross-box agent message whose tries all ended with no answer or a down link, and at least one of them may have arrived. */
export class AgentMessageUnconfirmed extends Error {}

export class ChatApp {
  constructor(readonly base: string = process.env[CHAT_URL_ENV] || DEFAULT_CHAT_URL, private readonly timeoutMs = 15_000) {}

  private async call<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const response = await fetch(new URL(path, this.base), {
      method,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    if (!response.ok) {
      const error = (parsed as { error?: unknown } | null)?.error;
      throw Object.assign(new Error(typeof error === "string" && error ? error : `The chat server answered ${response.status}.`), { status: response.status });
    }
    return parsed as T;
  }

  private thread(id: string, rest: string): string {
    return `/api/threads/${encodeURIComponent(id)}/${rest}`;
  }

  async board(thread: string, signal?: AbortSignal): Promise<ChatBoard | null> {
    return (await this.call<{ board?: ChatBoard | null }>("GET", this.thread(thread, "board"), undefined, signal)).board ?? null;
  }

  /** The agent's ops, applied all or none; the answer carries each op's summary line. */
  async apply(thread: string, ops: unknown, signal?: AbortSignal): Promise<{ board: ChatBoard | null; summaries: string[] }> {
    const body = await this.call<{ board?: ChatBoard | null; summaries?: string[] }>("POST", this.thread(thread, "board"), { ops, actor: "agent" }, signal);
    return { board: body.board ?? null, summaries: Array.isArray(body.summaries) ? body.summaries : [] };
  }

  checkIn(thread: string, signal?: AbortSignal): Promise<CheckInView> {
    return this.call<CheckInView>("GET", this.thread(thread, "check-in"), undefined, signal);
  }

  setCheckIn(thread: string, patch: { everyMs?: number; pause?: "1h" | "tomorrow" | "forever" | null }, signal?: AbortSignal): Promise<CheckInView> {
    return this.call<CheckInView>("POST", this.thread(thread, "check-in"), patch, signal);
  }

  /** The wakes set on a conversation of this thread that have not gone out yet (`GET /api/threads/:id/wakes`). */
  async wakes(thread: string, conversation: number, signal?: AbortSignal): Promise<unknown[]> {
    const body = await this.call<{ wakes?: unknown }>("GET", this.thread(thread, `wakes?conversation=${conversation}`), undefined, signal);
    return Array.isArray(body?.wakes) ? body.wakes : [];
  }

  /** Deletes the wakes set on a conversation of this thread that have not gone out (`DELETE /api/threads/:id/wakes`); returns how many. */
  async dropWakes(thread: string, conversation: number, signal?: AbortSignal): Promise<number> {
    const body = await this.call<{ dropped?: unknown }>("DELETE", this.thread(thread, `wakes?conversation=${conversation}`), undefined, signal);
    return typeof body?.dropped === "number" ? body.dropped : 0;
  }

  async agents(thread: string, signal?: AbortSignal): Promise<ChatAgent[]> {
    const body = await this.call<{ agents?: unknown }>("GET", this.thread(thread, "agents"), undefined, signal);
    return Array.isArray(body.agents) ? body.agents as ChatAgent[] : [];
  }

  /** An agent's work thread by its id, from apps/chat's agent list (`GET /api/agents`, and `?test=1` for a walk's throwaway agent). */
  async agentWork(agent: string, signal?: AbortSignal): Promise<string | undefined> {
    for (const query of ["", "?test=1"]) {
      const rows = await this.call<unknown>("GET", `/api/agents${query}`, undefined, signal);
      const found = Array.isArray(rows) ? (rows as { id?: unknown; thread?: unknown }[]).find(row => row.id === agent) : undefined;
      if (typeof found?.thread === "string" && found.thread) return found.thread;
    }
    return undefined;
  }

  /** A real agent's work thread, name and box, from apps/chat's agent list (`GET /api/agents`); undefined for an id the list lacks. */
  async agentRow(agent: string, signal?: AbortSignal): Promise<{ thread: string; name: string; host?: string } | undefined> {
    const rows = await this.call<unknown>("GET", "/api/agents", undefined, signal);
    const found = Array.isArray(rows) ? (rows as { id?: unknown; thread?: unknown; name?: unknown; host?: unknown }[]).find(row => row.id === agent) : undefined;
    if (typeof found?.thread !== "string" || !found.thread) return undefined;
    return { thread: found.thread, name: typeof found.name === "string" && found.name ? found.name : agent, ...(typeof found.host === "string" && found.host ? { host: found.host } : {}) };
  }

  /** Each skill row of the skills DB with its owner and source (`GET /api/skills`, apps/chat skills-db.ts), the fields a skill route reads. */
  async skillRows(signal?: AbortSignal): Promise<{ owner?: { kind?: string; id?: string }; source?: { kind?: string; repo?: string; path?: string }; rules?: string[] }[]> {
    const body = await this.call<{ skills?: unknown }>("GET", "/api/skills", undefined, signal);
    if (!Array.isArray(body?.skills)) throw new Error("GET /api/skills answered no skills list");
    return (body.skills as unknown[]).flatMap(raw => {
      const row = raw as { owner?: unknown; source?: unknown; rules?: unknown } | null;
      if (!row || typeof row !== "object") return [];
      const owner = row.owner as { kind?: unknown; id?: unknown } | undefined;
      const source = row.source as { kind?: unknown; repo?: unknown; path?: unknown } | undefined;
      return [{
        ...(owner && typeof owner.kind === "string" ? { owner: { kind: owner.kind, ...(typeof owner.id === "string" ? { id: owner.id } : {}) } } : {}),
        ...(source && typeof source.kind === "string" ? { source: { kind: source.kind, ...(typeof source.repo === "string" ? { repo: source.repo } : {}), ...(typeof source.path === "string" ? { path: source.path } : {}) } } : {}),
        ...(Array.isArray(row.rules) ? { rules: row.rules.filter((rule): rule is string => typeof rule === "string") } : {}),
      }];
    });
  }

  /**
   * A test agent's work and comm threads, from apps/chat's list of test agents (`GET /api/agents?test=1`), and its job threads
   * (`GET /api/agents/:id/jobs`, whose child jobs sit in one of those threads); none for an agent the list does not hold.
   */
  async agentThreads(agent: string, signal?: AbortSignal): Promise<string[]> {
    const rows = await this.call<unknown>("GET", "/api/agents?test=1", undefined, signal);
    const found = Array.isArray(rows) ? (rows as { id?: unknown; thread?: unknown; comm?: unknown }[]).find(row => row.id === agent) : undefined;
    if (!found) return [];
    const comm = Array.isArray(found.comm) ? (found.comm as { thread?: unknown }[]).map(row => row?.thread) : [];
    const jobs = await this.call<{ jobs?: unknown }>("GET", `/api/agents/${encodeURIComponent(agent)}/jobs`, undefined, signal);
    const jobIds = Array.isArray(jobs?.jobs) ? (jobs.jobs as { id?: unknown }[]).map(job => (typeof job?.id === "string" ? job.id.split(":")[0] : undefined)) : [];
    return [...new Set([found.thread, ...comm, ...jobIds].filter((id): id is string => typeof id === "string" && id !== ""))];
  }

  /**
   * The agent whose record holds the platform role, from apps/chat's agent list (`GET /api/agents`); throws the line that says why not, as
   * a `ChatNoAnswer` when the chat server gave no HTTP answer at all.
   */
  async platformAgent(signal?: AbortSignal): Promise<PlatformAgent> {
    let rows: unknown;
    try {
      rows = await this.call<unknown>("GET", "/api/agents", undefined, signal);
    } catch (error) {
      if ((error as { status?: unknown }).status !== undefined) throw error;
      throw new ChatNoAnswer(`the chat server at ${this.base} gave no answer to GET /api/agents: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return platformAgentOf(rows);
  }

  /**
   * A root's agent message to a thread on another box (`POST /api/threads/:id/agent-message`), which apps/chat submits on that box through
   * its relay: the target thread, its box and the submission, or `{ missing }` with apps/chat's 404 text when no thread has that id or name.
   * Since p615 apps/chat keeps a message the box has not taken, as while the box is away, and answers `queued` with a line that says so.
   *
   * A try that gets no answer, or finds a box's link to apps/chat down, goes again with the same requestId until an answer comes or
   * `waitMs` passes. pi-host answers a repeated requestId with the first submission, so a try that did arrive is not doubled. On 12-03 a
   * send from the Mac reached its target at 05:33:57Z while its sender got "did not answer", and one at 05:42Z got "the link to the chat
   * server closed" and was lost: the Mac's link dropped 19 times in 1.8 awake hours that day, and was back within 91 s each time.
   */
  async agentMessage(thread: string, input: { to: string; text: string; requestId: string; whenBusy: "steer" | "followUp"; test?: true }, signal?: AbortSignal, waitMs = AGENT_MESSAGE_WAIT_MS):
    Promise<AgentMessageAnswer | { missing: string }> {
    const began = Date.now();
    let tries = 0, unknown = 0, pause = 1_000;
    for (;;) {
      tries += 1;
      try {
        return await this.call<AgentMessageAnswer>("POST", this.thread(thread, "agent-message"), input, signal);
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        if (status === 404) return { missing: (error as Error).message };
        if (signal?.aborted || (status !== undefined && status !== 502 && status !== 503)) throw error;
        // No answer, or the relay's 502 for a link that closed under the call: the message may have arrived. A 503 says this try was not sent.
        if (status !== 503) unknown += 1;
        if (Date.now() - began + pause > waitMs) {
          if (!unknown) throw error;
          throw new AgentMessageUnconfirmed(`The message to ${JSON.stringify(input.to)} is not confirmed: ${tries} tries over ${Math.round((Date.now() - began) / 1000)} s got no answer ` +
            `from apps/chat at ${this.base} or found a box's link to it down (last: ${error instanceof Error ? error.message : String(error)}). It may have arrived; ` +
            `the tries carried one id, ${input.requestId}, so it arrived at most once.`);
        }
        await new Promise(resolve => setTimeout(resolve, pause));
        pause = Math.min(pause * 2, 10_000);
      }
    }
  }

  /** The agent messages from this thread that apps/chat still keeps for a box that has not taken them (`GET /api/threads/:id/agent-messages`). */
  async agentMessagesWaiting(thread: string, signal?: AbortSignal): Promise<unknown[]> {
    const body = await this.call<{ waiting?: unknown }>("GET", this.thread(thread, "agent-messages"), undefined, signal);
    return Array.isArray(body?.waiting) ? body.waiting : [];
  }

  /** Puts this thread's agent's reaction on a room post or takes it off; the answer's `text` is one line that names the post and its reactions. */
  async react(thread: string, change: { message: string; emoji: string; on: boolean }, signal?: AbortSignal): Promise<{ text: string }> {
    const body = await this.call<{ text?: unknown }>("POST", this.thread(thread, "reactions"), change, signal);
    return { text: typeof body?.text === "string" ? body.text : `${change.emoji} is ${change.on ? "on" : "off"} ${change.message}.` };
  }

  /**
   * Replaces the text of one of this thread's agent's own room posts (`POST /api/threads/:id/edits`); the answer's `text` names the post
   * and `room` is the post's room, which the edit count of a hand-over reads (`comm.ts` `RoomEditsDoc`).
   */
  async editPost(thread: string, change: { message: string; text: string }, signal?: AbortSignal): Promise<{ text: string; room?: string }> {
    const body = await this.call<{ text?: unknown; room?: unknown }>("POST", this.thread(thread, "edits"), change, signal);
    return { text: typeof body?.text === "string" ? body.text : `Edited ${change.message}.`, ...(typeof body?.room === "string" && body.room ? { room: body.room } : {}) };
  }

  /**
   * Posts a speaking call of this thread while the call runs, after apps/chat's read-before-send check (`POST /api/threads/:id/speak`,
   * apps/chat rooms.ts `speakNow`): the post's room and id, the note that held it, or `unknown` when apps/chat's feed has no such call.
   */
  speak(thread: string, call: string, signal?: AbortSignal): Promise<SpeakAnswer> {
    return this.call<SpeakAnswer>("POST", this.thread(thread, "speak"), { call }, signal);
  }

  /** Adds an agent to a channel or Solo room or removes it (`POST /api/threads/:id/members`); the answer's `text` is the tool's result line. */
  async roomMember(thread: string, change: { room: string; agent: string; member: boolean }, signal?: AbortSignal): Promise<{ text: string }> {
    const body = await this.call<{ text?: unknown }>("POST", this.thread(thread, "members"), change, signal);
    return { text: typeof body?.text === "string" ? body.text : `${change.agent} is ${change.member ? "in" : "out of"} ${change.room}.` };
  }

  /** The image files `text` embeds by path, as apps/chat holds them for this thread's box (`POST /api/threads/:id/local-images`, `local-images.ts`). */
  async localImages(thread: string, text: string, signal?: AbortSignal): Promise<LocalImageState[]> {
    const body = await this.call<{ files?: unknown }>("POST", this.thread(thread, "local-images"), { text }, signal);
    return Array.isArray(body?.files) ? body.files as LocalImageState[] : [];
  }

  /** One part of such a file's bytes, as base64, for apps/chat's copy of it (`POST /api/threads/:id/local-image`). */
  async localImagePart(thread: string, part: { path: string; size: number; mtimeMs: number; offset: number; data: string }, signal?: AbortSignal): Promise<void> {
    await this.call("POST", this.thread(thread, "local-image"), part, signal);
  }

  /** Sets this thread's agent's Later item for a post (`POST /api/threads/:id/later`); the answer's `text` is the tool's result line. */
  async later(thread: string, change: LaterChange, signal?: AbortSignal): Promise<{ text: string }> {
    const body = await this.call<{ text?: unknown }>("POST", this.thread(thread, "later"), change, signal);
    return { text: typeof body?.text === "string" ? body.text : `Saved ${change.message}.` };
  }

  /** One post and its thread as this thread's agent reads it (`GET /api/threads/:id/post`), for the read_post tool. */
  async readPost(thread: string, message: string, signal?: AbortSignal): Promise<{ text: string }> {
    const body = await this.call<{ text?: unknown }>("GET", this.thread(thread, `post?message=${encodeURIComponent(message)}`), undefined, signal);
    return { text: typeof body?.text === "string" ? body.text : `No text came back for ${message}.` };
  }

  /**
   * The owner posts with images that `text` names or that entered this thread under one of the message ids in `ids`, each with its files'
   * paths (`POST /api/threads/:id/post-images`, apps/chat `post-images.ts`), for the line `post-images.ts` adds to a hand-over or a job brief.
   */
  async postImages(thread: string, input: { text: string; ids: string[] }, signal?: AbortSignal): Promise<PostImages[]> {
    const body = await this.call<{ posts?: unknown }>("POST", this.thread(thread, "post-images"), input, signal);
    return Array.isArray(body?.posts) ? body.posts as PostImages[] : [];
  }

  /**
   * The bytes of one image file a `postImages` path names, by its file name (`GET /api/threads/:id/post-image`), for the copy a thread on
   * another box than the chat server opens (`post-images.ts` `onThisBox`).
   */
  async postImage(thread: string, file: string, signal?: AbortSignal): Promise<Buffer> {
    const body = await this.call<{ data?: unknown }>("GET", this.thread(thread, `post-image?file=${encodeURIComponent(file)}`), undefined, signal);
    if (typeof body?.data !== "string" || !body.data) throw new Error(`The chat server gave no bytes for ${file}.`);
    return Buffer.from(body.data, "base64");
  }

  /** This thread's agent's Later list with `state`, written as the agent reads it (`GET /api/threads/:id/later`). */
  async laterList(thread: string, state: "open" | "done", signal?: AbortSignal): Promise<{ text: string }> {
    const body = await this.call<{ text?: unknown }>("GET", this.thread(thread, `later?state=${state}`), undefined, signal);
    return { text: typeof body?.text === "string" ? body.text : "No saved messages." };
  }

  /** The owner's Cmd K search with the filters in `query` (`GET /api/search`), as the search_messages tool reads it (`search-messages.ts`). */
  search(query: URLSearchParams, signal?: AbortSignal): Promise<SearchResult> {
    return this.call<SearchResult>("GET", `/api/search?${query}`, undefined, signal);
  }

  /**
   * The open todos the owner's other chats asked him, which tell_owner's same-ask check reads (Prime's `otherAsks`). `own` is the caller's
   * board key as apps/chat's For you list names it (`Boards.chatId`): its agent's id, else a root chat's thread id.
   */
  async otherAsks(own: string, signal?: AbortSignal): Promise<OtherAsk[]> {
    const body = await this.call<{ items?: { chatId: string; todo: OwnerTodo }[] }>("GET", "/api/for-you", undefined, signal);
    return (body.items ?? []).filter(item => item.chatId !== own && !item.todo.done && item.todo.from === "agent")
      .map(item => ({ chat: item.chatId, id: item.todo.id, text: item.todo.text, at: item.todo.at }));
  }

  /** The For list of this thread's agent (`GET /api/agents/:id/for-me`): its items with `status`, newest activity first, and both counts. */
  forMe(thread: string, status: ForMeStatus | "all", signal?: AbortSignal): Promise<ForMeList> {
    return this.call<ForMeList>("GET", `/api/agents/${encodeURIComponent(thread)}/for-me?status=${status}`, undefined, signal);
  }

  /** Marks an item of this thread's agent's For list completed or pending again; the server's mark is idempotent. */
  markForMe(thread: string, change: { messageId: string; completed: boolean }, signal?: AbortSignal): Promise<{ item: ForMeItem; pending: number }> {
    return this.call<{ item: ForMeItem; pending: number }>("POST", `/api/agents/${encodeURIComponent(thread)}/for-me`, change, signal);
  }

  /** Marks several items of this thread's agent's For list the same way in one call; the answer lists the ids it changed and those off the list. */
  markManyForMe(thread: string, change: { messageIds: string[]; completed: boolean }, signal?: AbortSignal): Promise<{ changed: string[]; missing: string[]; pending: number }> {
    return this.call<{ changed: string[]; missing: string[]; pending: number }>("POST", `/api/agents/${encodeURIComponent(thread)}/for-me`, change, signal);
  }

  /**
   * The thread's check-in as Prime's setting store, so Prime's own `chatCheckIn` and `checkInLine` judge and word it. apps/chat keeps no
   * `pausedBy`, so every pause reads as the owner's, which an agent may not lift (Prime's rule for a pause with no author).
   */
  checkInSettings(signal?: AbortSignal): CheckInSettings {
    const setting = (view: CheckInView): CheckInSetting => ({ everyMs: view.planEveryMs ?? view.everyMs, ...(view.paused && view.pausedUntil !== null ? { pausedUntil: view.pausedUntil } : {}) });
    return {
      all: async () => ({}),
      get: async id => setting(await this.checkIn(id, signal)),
      update: async (id, change) => {
        const current = setting(await this.checkIn(id, signal));
        const next = change(current);
        if (next === current) return current;
        const patch: { everyMs?: number; pause?: "1h" | "tomorrow" | "forever" | null } = {};
        if (next.everyMs !== current.everyMs) patch.everyMs = next.everyMs;
        if (next.pausedUntil !== current.pausedUntil) {
          // apps/chat takes Prime's pause words, not a time: Prime's pauseEnd gives "1h" an hour from now and "tomorrow" the next 09:00.
          patch.pause = next.pausedUntil === undefined ? null : next.pausedUntil === "forever" ? "forever" : next.pausedUntil - Date.now() <= 61 * 60_000 ? "1h" : "tomorrow";
        }
        return setting(await this.setCheckIn(id, patch, signal));
      },
    };
  }
}
