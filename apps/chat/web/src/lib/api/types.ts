/**
 * Every shape the chat server sends and takes. The server imports this file too, so a field changes in one place.
 * apps/chat/API.md describes each endpoint and event in words.
 */
import type { BoardOp, ChatBoard, CheckInPause, CheckInView, ChatAgent, OwnerTodo, PlanStatus, AccountsView, MachineView } from "./shared/types.ts";
import type { DutyInput, DutySchedule, LightColor } from "./shared/duty.ts";
import type { DutyCardRow } from "./shared/duty-card.ts";
import type { BoardDelta } from "./shared/board-delta.ts";
import type { SkillScan } from "./shared/skills.ts";
import type { ReviewEvent } from "./shared/skills-review.ts";
import type { SavedSettings } from "./shared/owner-settings.ts";
import type { ThreadTimes, Timed } from "./shared/hello-buckets.ts";
import type { HelloPart, PartDelta } from "./shared/hello-parts.ts";
import type { EventsSent } from "./shared/event-marks.ts";
import type { JobFilter } from "./shared/agent-jobs.ts";
import type { SidebarRows } from "./shared/sidebar-rows.ts";
import type { ItemsDelta } from "./shared/item-delta.ts";
import type { RowTimes } from "./shared/row-times.ts";
import type { BoxLinks } from "./shared/host-links.ts";

export type { BoardOp, ChatBoard, CheckInPause, CheckInView, ChatAgent, OwnerTodo, PlanItem, PlanStatus, AccountsView, MachineView } from "./shared/types.ts";
export type { DutyRow } from "./shared/duty.ts";
export type { DutyCardRow } from "./shared/duty-card.ts";

/** Epoch milliseconds. */
export type Ms = number;

/**
 * A conversation id names one timeline.
 * An agent's DM room is `dm_<slug>`, a root thread is its pi-host thread id, a job inside a thread is `<thread>:<conversation>`, and a
 * channel is `ch_<id>` and a Solo room `so_<id>`. `/api/c/<thread id>` opens a work thread's or job's transcript.
 */
export type ConversationId = string;
/** An agent is `ag_<slug>`. A job keeps its conversation id, and a root thread that no agent record holds yet keeps its thread id. */
export type AgentId = string;
/** A room the chat server stores: `dm_<slug>` for an agent's DM, `ch_<id>` for a channel and `so_<id>` for a Solo room. */
export type RoomId = string;

export type ConversationKind = "solo" | "dm" | "channel" | "job";
/**
 * A thread's or job's run state. pi-host says idle, running, sleeping or failed, and the server names running "working". A run that worked
 * or slept when the chat server lost its link to the run's box reads "away" until the box is back (server/host/types.ts `statusOf`).
 */
export type RunStatus = "working" | "idle" | "sleeping" | "failed" | "away";

/** Who wrote an item: the owner, a chat (a root thread) or a job (a child conversation or a root a chat started). */
export interface Principal {
  id: "owner" | AgentId;
  kind: "owner" | "chat" | "job";
  name: string;
  /** Two letters and a color seed for the avatar; the shell draws it. */
  avatar: { initials: string; hue: number };
  /** A job's parent agent id. */
  parent?: AgentId;
}

export interface ModelRef { provider: string; id: string; label: string }
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export interface ModelInfo extends ModelRef { family: string; levels: ThinkingLevel[] }
export interface ModelCatalog { models: ModelInfo[]; default: { model: string; thinkingLevel: ThinkingLevel } }

/**
 * A part an agent plays for every other agent, kept once on its record (`PUT /api/agents/:id/roles`). `platform` is the agent that owns
 * sw factory itself, apps/chat and pi-host: the other agents bring it the owner's feedback on how agents write, pi-host tells it of a failed
 * run, the skills review sends it folds, it owns sieun-pi's skills, and its Area review runs the web, spec, kernel and test checks.
 */
export type AgentRole = "platform";

/** One card on the Agents page and one row of the @ typeahead. */
export interface AgentSummary {
  id: AgentId;
  /** The roles its record holds (`AgentRole`); absent when it holds none. */
  roles?: AgentRole[];
  /** A walk's test agent, which only `GET /api/agents?test=1` lists. */
  test?: true;
  /** Its tool calls and tool output stay out of every search (`PUT /api/agents/:id/private-tools`); absent for every other agent. */
  privateTools?: true;
  kind: "chat" | "job";
  name: string;
  avatar: Principal["avatar"];
  model: ModelRef | null;
  /** An agent whose current `model` the owner set himself from his page, and when; absent for a model an agent, a job or a script set. */
  modelSet?: { by: "owner"; at: Ms };
  thinkingLevel: ThinkingLevel | null;
  status: RunStatus;
  parent: { id: AgentId; name: string } | null;
  thread: string;
  /** The conversation inside the thread file; 1 is the root. */
  conversation: number;
  archived: boolean;
  createdAt: Ms;
  updatedAt: Ms;
  /** The newest text it wrote, one line. */
  preview: string;
  /** The channels and Solo rooms it is a member of. */
  rooms: RoomId[];
  host: string;
  /** An agent's DM room, `dm_<slug>`. */
  room?: RoomId;
  /** An agent's home: the project folder its work thread and comm threads run in, which `PATCH /api/c/:id {cwd}` moves. */
  home?: string;
  /** For a job: the registered agent it works for, even when its `parent` is another job. */
  agent?: { id: AgentId; name: string };
  /**
   * An agent's comm threads, one per room (agent-model.md phase 4): the thin thread that talks in that room, reads the work thread's state
   * and hands it work. A comm thread is never an agent, a job or a solo chat, so no list shows it as one.
   */
  comm?: { room: RoomId; thread: string; status: RunStatus; retrying?: string }[];
  /**
   * pi-host's "retrying since HH:MM: <error kind>" (KST) while its own turn, or a comm thread's in `comm`, has retried a transient error past
   * 5 minutes. The retry goes on; the room's working line and the Jobs list show it.
   */
  retrying?: string;
  /**
   * "away" on an agent, a job or a thread while the chat server has no live link to its box (`host`), so the box answers no read of it. An
   * agent on a linked box of a server with several boxes reads "up".
   */
  hostState?: AgentHostState;
  /** While `hostState` is "away": when the box last answered. */
  hostSeenAt?: Ms;
  /**
   * An agent's jobs that are not archived, the count its card shows. A hello lists only recent jobs (server/hello-lists.ts `helloJobs`),
   * so no page counts them from its list.
   */
  jobCount?: number;
}

/** Whether the chat server has a live link to a box's agent relay. */
export type AgentHostState = "up" | "away";
/** A box the chat server has no link to, and when it last answered. */
export interface AwayBox { box: string; seenAt?: Ms | undefined }
/** One box agents can run on, as `GET /api/agent-hosts` lists it; `since` is when its link last changed state. */
export interface AgentHost {
  box: string; label: string; self: boolean; state: AgentHostState; since?: Ms;
  /** The box's home folder and project checkouts, once its relay said hello, and the checkout most of its real agents run in, when any does. */
  home?: string; projects?: string[]; usualProject?: string;
}
export interface AgentHostList { hosts: AgentHost[] }

/** One row of the conversation directory, which the sidebar, search and the # typeahead read. */
export interface ConversationSummary {
  id: ConversationId;
  kind: ConversationKind;
  name: string;
  status: RunStatus;
  archived: boolean;
  lastActivityAt: Ms;
  preview: string;
  /** The owner's unread items; for a channel only posts that mention him. */
  unread: number;
  /** New posts since his read mark, or new replies in a thread of a channel or a Solo room, for a row's bold. */
  hasNew: boolean;
  /** A channel or a Solo room: the root post of each thread with replies he has not read, oldest such reply first. */
  newThreads?: string[];
  /** The top-level post he marked unread, while the room reads unread from it (server/keep-unread.ts). */
  unreadFrom?: string;
  /** Agents working in it now. */
  working: { id: AgentId; name: string }[];
  /** For a dm or job: the agent it belongs to. */
  agent?: AgentId;
  /** For a job: its parent conversation. */
  parent?: ConversationId;
  /** For a dm whose agent has a comm thread: that thread's state, so the room shows typing dots while it answers. */
  commStatus?: RunStatus;
  /** For a Solo room (`so_<id>`, kind solo): its agenda. An untitled root chat in the Solo group has none. */
  agenda?: string;
  /** For a closed Solo room: when the owner closed it; the sidebar folds it under "Done". */
  closedAt?: Ms;
  /** For a channel or Solo room: the emoji the owner picked as its icon. */
  emoji?: string;
  /** The owner starred it, so the sidebar lists it under Starred (server/sidebar-prefs.ts). */
  starred?: true;
  /** The owner muted it: new posts make no bold and a DM shows no count, while a mention in a channel still counts. */
  muted?: true;
  /** Out of the sidebar: a DM he closed or that has no posts yet, until a new post comes, or a channel he left, until he posts there or joins. */
  hidden?: "closed" | "left";
}

/** The owner's choices for one room, in the server's state.json under `sidebar`: the sidebar's, and a room's Open threads filter. */
export interface ConversationPrefs {
  starred?: true;
  muted?: true;
  hidden?: { kind: "closed" | "left"; at: Ms };
  /** A channel or Solo room shows only its open threads, from its header's Open threads button (`ConversationHeader.openOnly`). */
  openOnly?: true;
}

/** `PUT /api/c/:id/prefs`: each given field sets or clears that choice; `hidden: null` puts the room back in the sidebar. */
export interface PrefsPatch {
  starred?: boolean;
  muted?: boolean;
  hidden?: "closed" | "left" | null;
  openOnly?: boolean;
}


/**
 * Where a room read from before Mark all as read, which its Undo puts back: `seq` 0 when he had read nothing, `from` the post he marked
 * unread, and for a channel or a Solo room where its threads read from (server/store.ts `ReadMark`).
 */
export interface ReadPoint { room: ConversationId; seq: number; from?: string; threads?: Record<string, number>; threadsFrom?: number }
/** `POST /api/read`: Mark all as read on `rooms`, answered with their read points, or its Undo with the points to `restore`. */
export type ReadAllRequest = { rooms: ConversationId[] } | { restore: ReadPoint[] };

export interface Sidebar {
  /** Solo rooms (`so_<id>`, with `agenda`), open ones first, each newest first. */
  solo: ConversationSummary[];
  /** Channels he is a member of, by name. */
  channels: ConversationSummary[];
  /** One DM room per agent (`dm_<slug>`), newest first; jobs and work threads never sit here. */
  dms: ConversationSummary[];
  /** Open For you todos across every chat. */
  forYou: number;
  /** The owner's sections, placements, sorts and folds, the same in every browser; absent until he sets one (PUT /api/sidebar/layout, app.ts `setSidebarLayout`). */
  layout?: SavedLayout;
}

/** The sidebar's built-in sections, each of which folds on its own. */
export type BuiltinSection = "starred" | "solo" | "channels" | "dms";
/** A section the owner made, `sec_<id>`. */
export type SectionId = `sec_${string}`;
/** The sections whose rows the owner can sort and drag: his own, Channels and Direct messages. */
export type SectionKey = SectionId | "channels" | "dms";
/** How a section orders its rows, as Slack's section menu sets it: by name, newest activity first, or the order he dragged them into. */
export type SectionSort = "name" | "recent" | "custom";

/** A section the owner made, holding the channels and DMs he moves there. */
export interface CustomSection {
  id: SectionId;
  name: string;
  collapsed: boolean;
  sort: SectionSort;
  /** The emoji the owner picked, shown before the name. */
  emoji?: string;
}

/** Everything the owner set about sidebar sections, which the server keeps in state.json under `sidebarLayout`. */
export interface SidebarLayout {
  /** His sections in the order the sidebar draws them, above Channels. */
  sections: CustomSection[];
  /** A channel or DM id to the section it sits in; a room with no entry sits in Channels or Direct messages. */
  placement: Record<ConversationId, SectionId>;
  collapsed: Record<BuiltinSection, boolean>;
  sort: { channels: SectionSort; dms: SectionSort };
  /** Each section's dragged order of room ids, used while its sort is `custom`; a room missing from it follows by name. */
  order: Partial<Record<SectionKey, ConversationId[]>>;
}

/** The layout as the server keeps and sends it; `rev` counts its saves, so a browser tells a newer one from its own edit in flight. */
export type SavedLayout = SidebarLayout & { rev: number };

/**
 * An attached file as POST /api/uploads answered it. An image/* type draws as an image; any other type is a file the post shows as a card
 * with its `name` and `size` in bytes (server/files.ts).
 */
export interface ImageRef { url: string; mimeType: string; width?: number; height?: number; name?: string; size?: number }

/**
 * The width and height of each box image a post's text links by its absolute or `~/` path, keyed by that path as written, so the page
 * draws its box at the final size before the bytes arrive (server/image-size.ts `localImageSizes`).
 */
export type LocalImageSizes = Record<string, { width: number; height: number }>;

/**
 * Where a conversation's run stands in pi-pool's turn queue: working (kind owner, ahead, slot and so on), queued at a position, marked as
 * the owner's turn and not started yet, or none (no run asks for a slot).
 */
export type TurnPlace =
  | { state: "working"; kind: string }
  | { state: "queued"; position: number; total: number }
  | { state: "marked" }
  | { state: "none" };

/**
 * Why a turn that was asked for has not started, and since when: pi-pool has no model account for it yet (server/turn-waits.ts). It is no
 * place in the turn queue (`TurnPlace`), no retry and no sleep until a wake. The page counts the minutes from `since` itself.
 */
export interface TurnWait { for: "account"; since: Ms }
/** An agent whose turn for a room waits (`TurnWait`), as the room's waiting line names it. */
export interface WaitingAgent extends TurnWait { agent: AgentId; name: string }

/**
 * An owner send the chat server holds until the agent has it: sending (pi-host has not taken it yet), sent (pi-host took it, maybe as a
 * steer that waits for the running turn) or failed (pi-host refused it for good, or the page could not reach the chat server).
 */
export type SendState = "sending" | "sent" | "failed";

export type DeliveryState = "queued" | "delivered" | "read" | "answered" | "no_reply" | "stopped" | "failed";
export interface Delivery {
  target: AgentId; name: string; state: DeliveryState; at: Ms; answer?: string; error?: string;
  /** While the target's run waits for a working slot: its place in pi-pool's turn queue. */
  queue?: TurnPlace;
}

/** One emoji under a room post and who put it there, the owner or agents (server/reactions.ts), in the order each emoji first came. */
export interface Reaction { emoji: string; by: Principal[] }

/**
 * Why a message is on an agent's For list (server/for-me.ts): a post in its DM, a post that names it, a group room post delivered to it as
 * a member, a reply in a channel thread it posted in, or someone's reaction on its own post.
 */
export type ForMeReason = "dm" | "mention" | "member" | "thread" | "reaction";
export type ForMeStatus = "pending" | "completed";
/** One message an agent is involved in, as its For <agent> tab and its `list_for_me_messages` tool show it. */
export interface ForMeItem {
  /** `<room id>/<post id>`, the messageId `mark_message` takes. */
  id: string;
  room: RoomId;
  roomKind: "dm" | "channel" | "solo";
  /** `#name` for a channel, the Solo room's name, or `DM`. */
  roomName: string;
  post: string;
  /** Channels: the root post of the thread the post is in. */
  threadRoot?: string;
  author: Principal;
  text: string;
  at: Ms;
  /** The newest time someone other than the agent touched the item: the post itself, or a reaction on the agent's own post. */
  activityAt: Ms;
  reasons: ForMeReason[];
  reactions?: Reaction[];
  /** The done flag of the post's thread, on its root (server/thread-done.ts); absent while the thread is open. */
  done?: ThreadDone;
  /** The agent's own save of the post (server/later-agents.ts); absent when it has no open save of it. */
  later?: LaterMark;
  status: ForMeStatus;
  /** When the agent marked it completed; absent on a completed item from before the list existed. */
  completedAt?: Ms;
}
/** `GET /api/agents/:id/for-me`: the agent's items, newest activity first, and its counts. */
export interface ForMeList { agent: AgentId; items: ForMeItem[]; pending: number; completed: number }

/** Save for later (server/later.ts): Slack's In progress is `open`, its Archived is `archived` and its Completed is `done`. */
export type LaterState = "open" | "archived" | "done";
/**
 * One Later item of a principal, the owner or an agent (`by`), stored in `<data dir>/later/<by>.json`: a room post saved for later, or a
 * reminder the owner wrote himself with /remind, which names no post.
 */
export type LaterItem = PostLaterItem | NoteLaterItem;
/** A saved room post: its id is `<room id>:<post id>`, such as `ch_1a2b3c4d:p12`, one item per saved post. */
export interface PostLaterItem extends LaterFields { room: RoomId; post: string; note?: never }
/** A /remind reminder or a saved wiki page: its id is `note:<random>` and `note` is its text. With no `remindAt` it is a to-do in Later. */
export interface NoteLaterItem extends LaterFields { note: string; room?: never; post?: never }
interface LaterFields {
  id: string;
  by: "owner" | AgentId;
  savedAt: Ms;
  state: LaterState;
  /** When it was checked off; present only while done. */
  doneAt?: Ms;
  /** When it was put away in Archived; present only while archived. */
  archivedAt?: Ms;
  /** Remind me: when the reminder is due, and when it fired. A new `remindAt` clears `notifiedAt`. */
  remindAt?: Ms;
  notifiedAt?: Ms;
  /**
   * Keep unread: the owner marked the post unread (server/keep-unread.ts). It sits pinned atop In progress until he replies, reacts or checks
   * it off, and its reminder marks the room unread from it again.
   */
  unread?: true;
  /** The owner's own words about the item, which he writes on the Saved page or as he saves it; plain text, never empty. */
  memo?: string;
}
/** A Later item with what its row shows: a post's room, author and text, or a /remind reminder's text under the owner's name. */
export type LaterRow = PostLaterRow | NoteLaterRow;
/** A reminder's row: the owner wrote it, `text` is its note and `at` when he set it. */
export interface NoteLaterRow extends NoteLaterItem { author: Principal; text: string; at: Ms; images: 0; roomKind?: never; roomName?: never; threadRoot?: never; gone?: never; test?: never }
/** A saved post's row. `gone` is a post that was deleted or whose room is gone, which has no text. */
export interface PostLaterRow extends PostLaterItem {
  roomKind: "dm" | "channel" | "solo";
  /** `#name` for a channel, the Solo room's name, or the agent's name for its DM. */
  roomName: string;
  /** Absent on a post that is gone. */
  author?: Principal;
  text: string;
  /** When the post was written. */
  at: Ms;
  images: number;
  /** Channels: the root post of the thread the post is in. */
  threadRoot?: string;
  gone?: true;
  /** A post in a `test: true` room. */
  test?: true;
}
/**
 * Why a new post is for the owner (server/notices.ts): `dm` in a DM or Solo room, and in a channel `mention` (it names him), `reply` (it
 * answers his post), `thread` (it replies in a thread he wrote in) or `post` (any other).
 */
export type NoticeReason = "dm" | "mention" | "reply" | "thread" | "post";
/** What raises a system notification on the page (lib/notices.svelte.ts): a new post, or a For you ask whose Remind me came due. */
export type Notice = PostNotice | AskNotice;
/** A new post someone else wrote. */
export interface PostNotice {
  kind: "post";
  room: ConversationId;
  roomKind: "dm" | "channel" | "solo";
  /** `#name` for a channel, the Solo room's name, or the agent's name for its DM. */
  roomName: string;
  post: string;
  threadRoot?: string;
  author: Principal;
  /** The post's text on one line, cut to 300 characters. */
  text: string;
  images: number;
  reason: NoticeReason;
  at: Ms;
}
/** An open For you ask whose Remind me came due (server/boards.ts), so it is back on For you. */
export interface AskNotice { kind: "ask"; chatId: string; chatName: string; todo: string; text: string; at: Ms }
/** `GET /api/later?state=open|archived|done&test=1`: the owner's rows, newest first, with each tab's count; `test=1` keeps posts in test rooms. */
export interface LaterList { items: LaterRow[]; open: number; archived: number; done: number }
/** What a room post shows its reader about the reader's own save; absent when the reader has no open save of it. */
export interface LaterMark { saved: boolean; remindAt?: Ms; /** Kept unread: the owner marked it unread and has not handled it. */ unread?: true }
/** `POST /api/later`: saves a post, where saving a saved post keeps its one item, or sets a /remind reminder of the owner's own text. */
export type LaterRequest = { room: RoomId; post: string; remindAt?: Ms; memo?: string } | { note: string; remindAt?: Ms; memo?: string };
/** `PATCH /api/later/:id`: check off, archive or reopen, set or clear (`null`) the reminder, and set or clear (`null` or blank) the memo. */
export interface LaterPatch { state?: LaterState; remindAt?: Ms | null; memo?: string | null }

/** A job a turn spawned, drawn as a thread pill under that turn. */
export interface JobRef { conversation: ConversationId; name: string; status: RunStatus; replies: number; lastAt: Ms }

export type Step =
  | { kind: "thinking"; text: string }
  /** A turn's own text when the agent talks through send_message: a private working note, shown only in the fold. */
  | { kind: "note"; text: string }
  | { kind: "tool"; id: string; name: string; summary: string; status: "running" | "done" | "error"; outputRef?: StepOutputRef; job?: ConversationId };

/**
 * Where a tool step's output is: `GET /api/c/<conversation>/output/<entry>` reads it when the owner opens it, so a page carries no output
 * text. On 11-03 a job's 277-step turn made a 450 KB page, 305 KB of it output the fold hides.
 */
export interface StepOutputRef { conversation: ConversationId; entry: number }

/**
 * One row of a timeline. Every item has a stable id, and a live update replaces the item with the same id.
 * In a thread, `message` is an input (the owner's or another agent's), `turn` is the agent's answer to it with every model call and tool step,
 * and `system` is a note such as a compaction. In a channel every post is a `message`, and replies sit in `thread`.
 */
export type Item =
  | {
      kind: "message"; id: string; at: Ms; author: Principal; text: string; images: ImageRef[]; mentions: AgentId[];
      imageSizes?: LocalImageSizes;
      /** A test agent's post with its own /tmp: its id, which the page sends as `from` so its /tmp paths read that folder (server/local-image.ts). */
      imageFrom?: string;
      /** Channel posts: the post's place in the channel log. */
      seq?: number;
      /** Channel posts: the root of the Buzz-style thread this reply is in. */
      threadRoot?: string;
      /** A thread reply also sent to the channel: the channel shows it with a "replied to a thread" line naming the root's first line. */
      alsoInChannel?: { rootText: string };
      /** Agent posts in a DM, a channel or a Solo room: the owner post this one answers, which the page draws apart from the agent's other answers. */
      answers?: string;
      /** Channel root posts: the thread's size and last reply. */
      /**
       * A root post's thread: `lastSeq` is its newest reply's seq, which a read of a DM covers (stores.svelte.ts `markRead`), and `unread`
       * how many replies of a channel's or a Solo room's thread he has not read, which its pill shows until he opens it.
       */
      thread?: { replies: number; lastAt: Ms; lastSeq?: number; authors: Principal[]; unread?: number };
      deliveries: Delivery[];
      /**
       * The owner's post in a channel or Solo room that reached no agent, and that no later post brought to one (server/unheard.ts). The
       * page says so under it and offers the member picker; a member that joins gets the post, and the mark goes.
       */
      unheard?: true;
      /** An owner send `r:<requestId>` that has not shown as an entry yet. */
      pending?: boolean;
      /** A pending send's state; the page shows Sending…, nothing once sent, and Not delivered with Retry when failed. */
      send?: SendState;
      /** Why a send failed, or why its delivery keeps retrying. */
      sendError?: string;
      /** The send's request id: on a pending send and on the owner's channel posts, so the page swaps its own copy for it. */
      requestId?: string;
      /** A pending send's place in pi-pool's turn queue; the live `queue` event updates it. */
      queue?: TurnPlace;
      /** DM agent posts: the `why` of the tell_owner call (answer, done, decision, blocker, update). */
      why?: string;
      /** DM agent posts: "Show work" opens this conversation at `around` (`e<entry>`), the turn that holds the call. */
      work?: { conversation: ConversationId; around: string };
      /** DM agent posts: the jobs the post's turn started, drawn as job pills. */
      jobs?: JobRef[];
      /** A post or input a job typed into the owner's composer to test it: `author` is that job, and the page says it was a test send. */
      testSend?: { by: Principal; reason: string };
      /** Room posts: the emoji the owner and agents put under the post. */
      reactions?: Reaction[];
      /** Room posts the owner saved for later (server/later.ts); absent when he has no open save of it. */
      later?: LaterMark;
      /** Room posts: when the owner last edited his post; the page shows "(edited)". */
      editedAt?: Ms;
      /** Room posts: the owner deleted it, so it has no text; the page drops it, or shows a stub on a channel root with replies. */
      deleted?: true;
      /** A thread's root post the owner marked done (server/thread-done.ts); absent while the thread is open. */
      done?: ThreadDone;
      /** Room posts the owner pinned to the room (server/pins.ts); absent while the post is not pinned. */
      pinned?: PostPin;
      /** Room posts that forward another post, as Slack's Forward message does: its quote card goes under the text. */
      forward?: ForwardedPost;
    }
  | {
      kind: "turn"; id: string; at: Ms; author: Principal; text: string; live: boolean; steps: Step[]; images: ImageRef[]; jobs: JobRef[];
      imageSizes?: LocalImageSizes;
      /**
       * Set when the agent talks through send_message: each call's text, one bubble each, and `text` is them joined. Empty on a quiet turn,
       * which shows only its fold. Absent on a turn from before the conversation's first send_message call, whose `text` is the bubble.
       */
      sent?: string[];
      stop?: "aborted" | "error"; error?: string; model?: string;
      usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
    }
  | { kind: "system"; id: string; at: Ms; text: string; avatars: Principal[] };

/** `GET /api/unfurl?url=`: what a web page's <head> states, drawn as a Slack-style card under a post that links it (server/unfurl.ts). */
export interface LinkPreview {
  url: string;
  site: string;
  title: string;
  description?: string;
  /** The https image the page names, as this server's thumbnail of it: `/api/unfurl/image?src=<the image>`, never the site's own file. */
  image?: string;
}

export interface TimelinePage {
  items: Item[];
  /** Pass as `before` to read the page above; absent at the start. */
  older?: string;
  /** Pass as `after` to read the page below; absent at the end. */
  newer?: string;
  /** With `around`: the item that holds the asked id. */
  focus?: string;
}

/**
 * A conversation's first page and header, which `POST /api/rooms` and `POST /api/agents` send with the new room, so its first open shows
 * from the page's cache. On 11-20 the owner's first open of a channel and of an agent's DM he had just made waited 212 and 197 ms for an
 * empty page (requests/2026-11-20.jsonl).
 */
export interface OpenedPage { page: TimelinePage; header: ConversationHeader }

/** A room member; `archived` marks an archived agent, which stays a member but gets no posts until it is unarchived. */
export interface Member { principal: Principal; role: "owner" | "member"; wakeOn: "all" | "none"; status?: RunStatus; archived?: true }

export interface ConversationHeader {
  summary: ConversationSummary;
  members: Member[];
  model: ModelRef | null;
  thinkingLevel: ThinkingLevel | null;
  /** A thread's root agent, for a solo or dm conversation. */
  agent?: AgentSummary;
  /** A DM: the agent's work thread, which "Open work thread" opens. */
  workThread?: ConversationId;
  /** While the conversation's run waits for a working slot: its place in pi-pool's turn queue. */
  queue?: TurnPlace | null;
  /** The agents whose turn for the room waits for a model account now, each since when; absent when none does. */
  waits?: WaitingAgent[];
  /** Channels: the chat whose board the side panel shows. */
  homeChat?: string;
  purpose?: string;
  /** Channels and Solo rooms: when the owner made the room, which channel details shows. */
  createdAt?: Ms;
  /** Solo rooms: the agenda, pinned on top. */
  agenda?: string;
  /** A closed Solo room: it takes no posts until the owner reopens it. */
  closedAt?: Ms;
  /** Channels and Solo rooms: the member agents whose boards the side panel shows. */
  boards?: AgentId[];
  readSeq?: number;
  /** DMs, channels and Solo rooms: the pinned posts, newest pin first, which the header's Pinned button lists (server/pins.ts). */
  pins?: Item[];
  /**
   * Channels and Solo rooms: how many open threads the room holds, root posts he has not marked done (server/thread-done.ts
   * `isOpenThread`). The header's Open threads button shows it, and each `items` event of the room brings it again.
   */
  openThreads?: number;
  /** Channels and Solo rooms: he turned the Open threads filter on, so the room opens with only its open threads (`GET /api/c/:id/open-threads`). */
  openOnly?: true;
  /** A walk's throwaway room (`POST /api/rooms {test: true}`), whose member picker lists test agents too. */
  test?: true;
}

export interface SendRequest {
  text: string;
  /** Refs POST /api/uploads answered: the composer uploads an image when it is attached, so the send itself carries no image bytes. */
  images?: ImageRef[];
  mentions?: AgentId[];
  /** Channel thread replies. */
  threadRoot?: string;
  /** A channel thread reply that shows in the channel too, from the thread composer's "Also send to #channel" box. */
  alsoInChannel?: boolean;
  /** A retried send with the same id lands once. */
  requestId: string;
  /** For a busy thread: steer the running turn (default) or wait for it to end. */
  whenBusy?: "steer" | "followUp";
  /** Slack's Forward message: the post this send quotes under its text, which may then be empty. */
  forward?: PostRef;
}
/** One room post: its room and its `p<seq>` id. */
export interface PostRef { room: ConversationId; post: string }
/**
 * A forwarded post as it read when forwarded, drawn as a quote card under the forward: its room and that room's name then, its author, text
 * and images, and its thread root when it was a thread reply, so View message opens the thread.
 */
export interface ForwardedPost {
  room: ConversationId; roomName: string; post: string; threadRoot?: string; author: Principal; text: string; images: ImageRef[]; at: Ms;
}
export interface SendResult { item: Item; deliveries: Delivery[]; queue?: TurnPlace | null }
/** `POST /api/c/:id/posts/:post/reactions`: the owner adds (`on`, the default) or takes off his own `emoji` on a room post. */
export interface ReactionRequest { emoji: string; on?: boolean }
/** When the owner marked a thread done, on its root post. */
export interface ThreadDone { at: Ms }
/** `POST /api/c/:id/posts/:post/done`: the owner marks the thread of a post done, or reopens it. */
export interface ThreadDoneRequest { done: boolean }
/** Who pinned a room post and when. */
export interface PostPin { by: Principal; at: Ms }
/** `POST /api/c/:id/posts/:post/pin`: the owner pins a room post, or with `pinned` false un-pins it. */
export interface PinRequest { pinned: boolean }

/**
 * A channel (`ch_<id>`) or a Solo room (`so_<id>`), as `/api/rooms` returns it (agent-model.md phase 5). `agenda` is a Solo room's agenda
 * and a channel's purpose. A DM is a room too, but it is listed by agent (`/api/dms`), never here.
 */
export interface Room {
  id: RoomId; kind: "channel" | "solo"; name: string; agenda: string; homeChat?: string; createdAt: Ms; archived: boolean; closedAt?: Ms;
  members: Member[]; lastSeq: number;
  /** The emoji the owner picked as the room's icon, which the sidebar and header show in place of its `#`. */
  emoji?: string;
  /** A walk's throwaway room, which only `GET /api/rooms?test=1` lists. */
  test?: true;
}
/**
 * `DELETE /api/rooms/:id/members/:agent`: the room, and when the agent was a member, the wakeOn it had, so an Undo adds it back as it was
 * even when the page showed a kept answer from before a change of it.
 */
export interface RoomAfterRemove extends Room { removed?: { wakeOn: Member["wakeOn"] } }
/** `POST /api/rooms`. A Solo room needs an agenda and at least one agent, and its name defaults to the agenda's start; a channel needs a name. */
export interface RoomInput {
  kind: "channel" | "solo"; name?: string; agenda?: string; members?: AgentId[]; homeChat?: string;
  /** A walk's throwaway room: no owner list, live event or badge shows it; `GET /api/rooms?test=1` lists it. */
  test?: boolean;
}
/** `PATCH /api/rooms/:id`. `closed` closes or reopens a Solo room, and `test: true` makes a walk's room a test room for good, out of every owner list. */
export interface RoomPatch {
  name?: string; agenda?: string; closed?: boolean; archived?: boolean; homeChat?: string | null; test?: true;
  /** The room's icon: an emoji or its Slack name, or null to go back to `#`. */
  emoji?: string | null;
}

/**
 * `cwd` moves a root thread to another project folder; its next request runs there. `test` turns an agent, named by its DM room or work
 * thread, or a channel or Solo room into a walk's test one, which no owner list shows.
 */
export interface ConversationPatch { name?: string; archived?: boolean; model?: string; thinkingLevel?: ThinkingLevel; cwd?: string; test?: true }

/**
 * `GET /api/projects`: the project checkouts on this box a new agent can run in and the home folder the server refuses. `default` is the
 * folder the Create agent dialog starts on: the one most real agents of the box run in, and null on the live server when none runs in a
 * listed folder. `POST /api/agents` has no default there: a real agent names its folder.
 */
export interface ProjectFolder { path: string; name: string }
export interface ProjectList { projects: ProjectFolder[]; default: string | null; home: string }

/**
 * Where a search hit sits: a top-level post or root-chat message (`root`), a reply in a channel thread (`thread`), or inside an agent's
 * work (`tool`): every entry of a work thread or job, and the tool output of a root chat.
 */
export type SearchWhere = "root" | "thread" | "tool";

/**
 * The places GET /api/search's `place` takes (server/search.ts SEARCH_PLACES): the posts of channels, DMs and Solo rooms with the replies
 * in their threads (`solo` also holds a root chat's own words), the replies alone in any room's threads, the entries of agents' jobs and
 * work threads, and tool output. Every hit sits in exactly one of them, `threads` aside.
 */
export type SearchPlace = "channels" | "dms" | "solo" | "threads" | "jobs" | "tools";
/** What GET /api/search's `has` keeps, as Slack's `has:link`, `has:reaction`, `has:pin` and `is:saved` do. */
export type SearchHas = "link" | "reaction" | "pin" | "saved";

export interface SearchHit {
  id: string;
  where: SearchWhere;
  /** For `where: "thread"`: the thread's root post and its first words, so a row reads "reply in <title>". */
  thread?: { root: string; title: string };
  /**
   * The web hash route that opens the hit, built once on the server: `#/c/<room>?m=<post>` for a post, `#/c/<room>?thread=<root>&m=<reply>`
   * for a thread reply, and `#/c/<conversation>?m=e<entry>` for a thread entry.
   */
  link: string;
  /** Where it was said: a channel, a solo chat, a DM or a job, with the agent a job or DM belongs to as `parent`. */
  conversation: { id: ConversationId; kind: ConversationKind; name: string; parent?: { id: ConversationId; name: string }; archived?: boolean };
  /** `e<entry>` for a thread hit and `p<n>` for a post: open `/api/c/<conversation>/items?around=<messageId>`, whose `focus` is the item that holds it. */
  messageId: string;
  /** The owner, an agent, or for a system note (a check-in, a job report, a board change) `system` with the note's label as its name. */
  author: { id: string; name: string; kind: "owner" | "agent" | "system" };
  /** A job's test send typed into the owner's DM: `author` is that job. */
  testSend?: { reason: string };
  at: Ms;
  kind: "message" | "turn" | "tool" | "post";
  /**
   * What holds the match: the owner's or an agent's own words, a tool's call or output (`tool` names it, and `inCall` says the match sits
   * in the call's arguments), or a system note.
   */
  role: "owner" | "agent" | "tool" | "system";
  tool?: string;
  inCall?: boolean;
  /** A channel reply: the root post of its thread. Same as `thread.root`, which replaces it once the search pages read `thread`. */
  threadRoot?: string;
  /** Escaped text with only <mark> tags around matches, about 36 words of the human text; tool output comes cleaned of JSON punctuation. */
  snippet: string;
  /** The longer text "Show more" opens, up to 2,000 characters in the same form, only when it holds more than the snippet. */
  text?: string;
  /** A post's reactions as agents read them (server/reactions.ts `reactionsLine`), such as `[reactions: 👀 vent · 👍 Sieun (owner)]`. */
  reactionsLine?: string;
}
/**
 * A box whose threads a search could not read, such as a Mac that is offline, with the line the page shows. For an offline box, `since` is
 * when it last answered, which the page adds to the line in the viewer's own time.
 */
export interface SearchMissing { box: string; note: string; since?: Ms }
/**
 * `missing` names each box whose threads are not in `hits` or `total`. `pending`, only in a `local=1` answer, names the boxes whose hits
 * and count are still to come, so `total` is not final until the same request without `local=1` answers. `partial` marks an answer the
 * server read from memory while its search index did not answer, with a `missing` line that says so.
 */
export interface SearchResult { hits: SearchHit[]; total: number; nextCursor?: string; missing?: SearchMissing[]; partial?: boolean }

/** A wiki page as GET /api/pages lists it (server/wiki/pages.ts); `path` opens it in the viewer as `wiki:<path>`. */
export interface WikiPageRow { path: string; title: string; description: string | null; updated: string }
/**
 * With `q`, `pages` are the matches with a title match first and `favorites` is empty; without it, the favorites and the pages updated last,
 * from the server's last read of them. `refreshing` says the server is reading the list again behind this answer, so asking again in a
 * moment brings the pages written since.
 */
export interface WikiPages { query: string; favorites: WikiPageRow[]; pages: WikiPageRow[]; refreshing: boolean }
/** A post that links a wiki page, as GET /api/pages/shared lists it (server/wiki/shared.ts), newest first. */
export interface WikiShare { room: string; post: string; threadRoot?: string; author: string; at: number; snippet: string }
/**
 * `from` takes many values, each `owner`, `agents` (anyone but the owner), an agent id or an agent name, and `place` many of the six
 * SearchPlace values, all six when absent. Many values of one filter are OR-ed, and filters are AND-ed. `in` is a conversation id, a
 * channel or Solo room name (with or without `#`) or an agent name for its DM; `after` and `before` are YYYY-MM-DD in KST.
 */
export interface SearchQuery {
  q: string; from?: string | string[]; in?: string; place?: SearchPlace | readonly SearchPlace[]; after?: string; before?: string; sort?: "relevance" | "recent";
  limit?: number; cursor?: string;
  /** Room posts with a link, a reaction, the owner's pin or an open save in Later, AND-ed; a search with no words but a filter lists newest first. */
  has?: readonly SearchHas[];
  /** Leaves each hit's `text` out, for rows that show only the snippet. */
  brief?: boolean;
}

export interface JobNode { id: ConversationId; parent: ConversationId | null; name: string; depth: number; status: RunStatus; model: string | null; createdAt: Ms | null }

/** Board: a plan step that waits for the owner's go carries `awaitingGo`. */
export interface BoardView { board: ChatBoard | null; awaitingGo: string[] }
/**
 * The answer to the owner's board ops: what changed when the request named the board it shows (`base`, `boardKey`) and the server's board
 * before the ops was that one, else the whole board. A whole board measured 70 KB on 11-23, three round trips at his 200 ms.
 */
export type BoardWrite = BoardView | { delta: BoardDelta; awaitingGo: string[] };
/** `chatId` is the agent id (or a thread id that no agent holds yet), and `chatName` the agent's name. */
export interface ForYouItem { chatId: string; chatName: string; todo: OwnerTodo; step?: { id: string; text: string; status: PlanStatus } }
export interface BoardRow {
  chatId: string; chatName: string; rev: number; progress: { done: number; total: number }; openAsks: number; needsGo: number;
  checkIn?: { nextAt: Ms | null; paused: boolean }; duties: { id: string; name: string; nextAt: Ms | null; color: LightColor | null }[];
  /** The owner hid it from All boards and the Board sidebar. */
  hidden?: true;
}
/**
 * A change to a board's duties. `set` takes a duty as a person writes it and adds it, or updates the duty its `id` names, else the duty
 * with the same name; `remove` deletes a duty with its runs and its helper's state; `run` starts a run now; the rest name a duty by id.
 */
export type DutyAction =
  | { action: "run" | "pause" | "resume" | "remove"; duty: string }
  | { action: "schedule"; duty: string; schedule: DutySchedule }
  | { action: "set"; duty: DutyInput };
/** `pause` is a preset, or `{ until }` for the owner's own date and time, which must be ahead of now. */
export interface CheckInPatch { everyMs?: number; pause?: CheckInPause | { until: Ms } | null }

/**
 * One host, client, agent, thread and model's sums over the range. `client` names the chat client (pi-host, prime, claude-code, codex, aside,
 * vent and more) and `agent` the agent when the client knows it, else "". A client with no threads names its session as the thread.
 */
export interface UsageRow {
  thread: string; threadName: string; host: string; client: string; agent: string; model: string; turns: number;
  /** The turns whose client recorded no cost and whose model has no price, which count in the tokens and not in the cost. */
  unpriced: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}
/** The span the Usage page reads, as Prime's chat Usage page offers it, ending with the bucket that holds now (shared/usage-range.ts). */
export type UsageRange = "1h" | "24h" | "7d" | "30d" | "90d";
/** What one chart bar sums. A minute and an hour start on the clock, and a day starts at the owner's local midnight. */
export type UsageBucket = "minute" | "hour" | "day";
/** One bucket's sums: turns, unpriced turns, and tokens and cost of each kind. */
export interface UsageBucketSum {
  start: Ms; turns: number; unpriced: number;
  tokens: UsageRow["tokens"]; cost: UsageRow["cost"];
}
/** What the chart's stacks split by: each model, each chat client or each host. */
export type UsageSplit = "model" | "client" | "host";
/**
 * One model's or client's values per bucket, in bucket order: dollars, tokens of all four kinds, and output tokens. A report sends these
 * columns for its own split only: per-bucket maps of every model and client made 24h by minute 1.1 MB.
 */
export interface UsageSeries {
  key: string; cost: number[]; tokens: number[]; output: number[];
  /** How many models or clients past the chart's colors this one series sums (shared/usage-range.ts `USAGE_CHART_SERIES`). */
  others?: number;
}
/** `buckets` holds every bucket of the range, empty ones too, and its sums equal the sums of `rows` (c191). */
export interface UsageReport {
  at: Ms; since: Ms; until: Ms; range: UsageRange; bucket: UsageBucket; rows: UsageRow[]; buckets: UsageBucketSum[];
  /** How many chats past the 50 costliest fold into rows with no thread or agent, one per host, client and model. */
  otherChats: number;
  /** The chart's stacks, costliest first: one series per model or per client, as `split` says. */
  split: UsageSplit; series: UsageSeries[];
  /** When the server last read the usage store, while the store has not answered since; the numbers are then as of that time. */
  staleSince?: Ms;
  /** The live rate as of the answer, which GET /api/usage adds so the chart's tokens per second readout opens with no second round trip. */
  live?: UsageLive;
}
/**
 * `GET /api/usage/live`: tokens per second over the minute that ends at `at` (a 10 s tick), for output and for all four kinds, and that rate
 * every 10 s over the 10 min before, 61 points oldest first, the last one `perSecond`, as Prime's chat usage card reads it.
 */
export interface UsageLive {
  at: Ms; perSecond: { output: number; total: number }; spark: { output: number[]; total: number[] };
  /** When the sums were last read, while the usage store has not answered since: the rate is then unknown, not 0. */
  staleSince?: Ms;
}

/** `test` marks a thread of a walk's test agent or test room (agent-store.ts `isTest`), which the Hosts page leaves out unless asked. */
export interface HostThread { id: string; name: string; status: RunStatus; model: string | null; updatedAt: Ms; children: number; test?: true }
/**
 * The chat server's link to a box's agent relay (`/v2/agents`), as its `RelayHost` holds it in memory: up or away since when, the last pong
 * to its 15 s liveness ping, what the relay's last `hello` said, and the feed cursor the server saved for the box.
 */
export interface AgentRelayLink {
  state: "up" | "away"; since: Ms; lastPongAt: Ms | null; version: string | null;
  piHost: { up: boolean; version?: string; error?: string } | null;
  feedCursor: number;
}
export interface HostView {
  name: string; address: string; self: boolean;
  /** The machine relay (`/v1/host`, relayPort) that the page reads the machine figures from; `reading` until the server's first read of it lands. */
  relay: { state: "up"; pingMs: number } | { state: "unreachable"; error: string } | { state: "reading" };
  /** `socket` is set on the chat server's own box. A box with an agent relay reads pi-host from the relay's last `hello`. */
  piHost: { state: "answering"; version: string; socket?: string } | { state: "down"; error: string } | { state: "absent" };
  /** Null when the chat server dials no agent relay for the box. */
  agentRelay: AgentRelayLink | null;
  machine: MachineView | null;
  /** Every thread the box holds counted by run status, walks' test threads apart, whatever `threads` lists (c191). */
  counts: { real: RunCounts; test: RunCounts };
  /**
   * The threads the page lists: on the box `GET /api/hosts?box=` picks, else the chat server's own box, those in the `threads` status
   * (working unless asked), and test threads only with `tests=1`; empty on every other box. Until 11-23 each 2 s poll listed every thread of
   * every box, 1,315 on us-metal02 and 49 KB compressed, which took 3 round trips at the owner's 200 ms (p155-sweep/fix-hosts/notes.md).
   */
  threads: HostThread[];
}
/** How many threads hold each run status. */
export type RunCounts = Record<RunStatus, number>;
/** Which threads the Hosts page lists: one run status, or all of them. */
export type HostThreadFilter = RunStatus | "all";
export interface HostsReport { checkedAt: Ms; registryError: string | null; hosts: HostView[] }

/**
 * What a part of the setup does on a box now: `up` has a process, `down` should have one and has none, `off` is installed and switched off,
 * and `waiting` runs on a schedule or on demand and sits between runs.
 */
export type PartState = "up" | "down" | "off" | "waiting";

/** The version of a part on a box: its text, the sieun-pi commit behind it when it has one, and how far it is behind the newest. */
export interface PartVersion {
  /** What the row shows: a short sha, a version number or a release name. */
  label: string;
  /** The sieun-pi commit the part was built from, which the row links. */
  sha: string | null;
  /** The commits on main that changed the part's folder since `sha`; null when the part has no folder or the checkout lacks the sha. */
  behind: number | null;
  /** When the box built or installed this version, when its release says so. */
  installedAt: Ms | null;
  /** A newer published version, such as the newest Pi on npm, when there is one. */
  newer: string | null;
}

/** One part of the agent setup on one box, one row of the About page (server/about-catalog.ts `partsOf`). */
export interface AboutPart {
  /** The unit, launchd label, container or job the row was read from, or the tool's name; unique on its box. */
  id: string;
  name: string;
  /** What the part is for, in a few plain words. */
  purpose: string;
  /** The heading the row sits under. */
  group: string;
  /** Null for a tool or a library, which has no process of its own. */
  state: PartState | null;
  /** Since when the part is up or down. */
  since: Ms | null;
  /** The last run of a part that runs on a schedule: when, if the box records it, and whether it passed. */
  lastRun: { at: Ms | null; ok: boolean } | null;
  version: PartVersion | null;
  /** What is wrong with the part, in words; the row highlights it. */
  wrong: string | null;
}

/** A folder of the repo that no unit, agent, container or job on any box runs: what loads it, or null when nothing does. */
export interface AboutFolder { path: string; name: string; purpose: string; loadedBy: string | null }

/** One box on the About page. An away box keeps the parts of its last good read, and `readAt` says when that was. */
export interface AboutHost { box: string; state: "up" | "away"; readAt: Ms | null; parts: AboutPart[] | null; error: string | null }

/**
 * GET /api/about: every part each box runs, from the last read of the box, and the repo folders that run nowhere. `reading` says a fresh
 * read of a box runs behind this answer; `GET /api/about?wait=1` answers once it has landed.
 */
export interface AboutReport { checkedAt: Ms; reading: boolean; hosts: AboutHost[]; folders: AboutFolder[] }

/** A file the config names: where it is, whether it is there, and a short look inside. `loaded` says whether the agent's model sees it. */
export interface ConfigFile {
  label: string;
  path: string;
  exists: boolean;
  size: number | null;
  modifiedAt: Ms | null;
  /** The first lines, or the newest entries of a store. */
  preview?: string;
  /** Entries in a store, such as the memories in a harness file. */
  count?: number;
  loaded?: boolean;
  note?: string;
}

/** One entry of Prime's harness store (`harness_state.json`), as Prime's `rlm.harness` writes it. */
export interface HarnessEntryView {
  id: string;
  kind: "memory" | "prompt" | "skill" | "subagent";
  title: string;
  content: string;
  path: string;
  /** Who wrote it: "agent" for `rlm.harness` in a kernel, "owner" for the Agents page. */
  source: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/**
 * An agent's folder (`~/.pi/agent/agents/<slug>/`, apps/chat/docs/agent-model.md phase 3): its brief and its memory. pi-host loads both into
 * every thread of the agent, the brief as a Prime context file and the memory as the local store of Prime's harness digest.
 */
export interface AgentFolder {
  agent: AgentId;
  dir: string;
  /** `brief.md`: the agent's responsibility in the owner's words. `text` is "" when the file is missing. */
  brief: ConfigFile & { text: string };
  /**
   * `working-memory.md`: what the agent knows now across rooms. Its work thread rewrites it after each turn, and pi-host gives every comm
   * thread and job of the agent its whole text. `text` is "" when the file is missing.
   */
  workingMemory: ConfigFile & { text: string };
  /**
   * The agent's memory store, `harness/memory.sqlite`, with the prompt notes, skills and subagents of `harness/harness_state.json`. `count`
   * is every entry and `memoryCount` the memory entries alone; `entries` holds the other kinds and the newest memory page, newest
   * `updatedAt` first. GET /api/agents/:id/memory reads the rest by page and search (`MemoryPage`).
   */
  memory: ConfigFile & { count: number; memoryCount: number; entries: HarnessEntryView[] };
}

/**
 * `GET /api/agents/:id/folder?part=memory`: the folder's memory store alone, which is all the Memory tab reads of it. The Brief tab
 * reads the brief and the working memory from the agent's config, and the page keeps both answers.
 */
export type AgentMemoryFolder = Pick<AgentFolder, "agent" | "memory">;

/** GET /api/agents/:id/memory: memory entries by page (newest first) or by search (best match first), and the store's memory count. */
export interface MemoryPage { count: number; entries: HarnessEntryView[] }

/**
 * An agent's folder as its config sends it: the brief whole, and the memory store's file with its entry count but no entries. agent factory's
 * store was 432 KB of its 533 KB config on 11-22, sent on every open of its card.
 */
export type AgentFolderSummary = Omit<AgentFolder, "memory"> & { memory: ConfigFile & { count: number; memoryCount: number } };

export interface MemoryInput { title: string; content: string; path?: string }

/** The thread kinds an agent runs: its main (work) thread, a comm thread that talks in a room, and a job its main thread starts. */
export type PromptKind = "work" | "comm" | "job";

/**
 * One section of a prompt, as pi-host's builder names it (`PromptKey` in packages/pi-host/src/durable/prime-prompt.ts, plus `instructions`,
 * the role text). `text` is the place of its text in the answer's `texts`. `message` marks the harness digest of a root conversation, which
 * goes in as a message before each turn's input.
 */
export interface PromptSection { key: string; text: number; source: string; message?: true }

/**
 * `GET /api/agents/:id/prompt`: the prompt each kind of the agent's threads runs with, built by the pi-host code that runs them
 * (`agent-prompt.ts`), and the skills that prompt lists. `away` says why there are no kinds, such as an agent on another box.
 */
export interface AgentPrompt {
  agent: AgentId;
  /** The pi-host tree whose code built it, such as `~/.local/share/pi-host/release-bbc1221`. */
  builtBy: string;
  /** When the server first built this text; every call builds again, and one that made the same text answers with this time. */
  builtAt: Ms;
  kinds: { kind: PromptKind; thread: string; conversation: number; sections: PromptSection[] }[];
  /** Each distinct section text once, since the kinds share most of their sections (agent-prompt.ts `sharedTexts`). */
  texts: string[];
  skills: { name: string; description: string; path: string }[];
  away?: string;
}

/** A section as the outline lists it: its size in characters in place of its text. */
export type PromptSectionOutline = Omit<PromptSection, "text"> & { chars: number };
/**
 * `GET /api/agents/:id/prompt/outline`: the prompt answer without the sections' text, which the Prompt tab draws first and the Knowledge
 * tab reads for the skills. On 11-24 it was 3.9 KB as brotli for agent factory, against 63 KB for the whole answer.
 */
export type AgentPromptOutline = Omit<AgentPrompt, "kinds" | "texts"> & {
  kinds: (Omit<AgentPrompt["kinds"][number], "sections"> & { sections: PromptSectionOutline[] })[];
  /** The answer an earlier build stored, sent while the builder starts; `?wait=1` brings the build it started. */
  pending?: true;
};

/**
 * One row of an agent's Jobs list. A root job thread sits at the first level under the agent, or under the job it is filed under; a job
 * inside the work thread sits at its depth there, and a job inside a root job thread one deeper, under that root job.
 */
export interface AgentJob {
  id: AgentId; name: string; kind: "job" | "duty" | "root job"; status: RunStatus; createdAt: Ms | null; archived: boolean;
  /** For a job below the first level: the name of the job it runs under, which its row shows. */
  under?: string;
}
/** `GET /api/agents/:id/jobs`: every job of an agent, archived ones too, newest first, and the tag of the list (shared/agent-jobs.ts). */
export interface AgentJobList { tag: string; jobs: AgentJob[] }
/** The first screen of an agent's Jobs list: the tag of the whole list, each filter's count over it, and the first rows of the filter the list opens on. */
export interface AgentJobsFirst { tag: string; counts: Record<JobFilter, number>; shown: AgentJob[] }

/**
 * `GET /api/agents/:id/config`: one agent as a role, not a thread. Who it is and what it is for, where it runs, the data it shares with its
 * jobs (board, memory, instructions), and its swarm (the first screen of its jobs, its channels and wakes). Every field is read from where
 * it lives; see API.md. It holds no list that grows with the agent's age: the Jobs list reads its rows from `GET /api/agents/:id/jobs`, the
 * Board tab its goals from the board, the Duties tab its duties and check-in from their own reads, and the Memory tab its entries from the folder.
 */
export interface AgentConfig {
  agent: AgentSummary;
  identity: {
    /** The first input of its conversation: the owner's first message, or the brief its parent or a duty gave it. */
    purpose: { text: string; truncated: boolean; from: { id: string; name: string }; at: Ms; via?: string } | null;
    /** The system text its model runs with. */
    system: { text: string | null; source: string };
    /** The duty whose run started it, for a duty job. */
    duty: { chat: AgentId; id: string; name: string } | null;
    wakeAt: Ms | null;
  };
  runs: {
    host: string;
    /** The seam the server reads it through: pi-host, or the in-memory fixture. */
    hostKind: string;
    hostVersion: string | null;
    socket: string;
    /** Its working directory, where its tools run; a thread imported from another box can name a folder this box lacks. */
    cwd: string;
    cwdExists: boolean;
    /** False when the cwd is the home folder or above it, so no project's AGENTS.md, skills or rules load. */
    project: boolean;
    /** True for a root thread, whose cwd `PATCH /api/c/:id` can change; a job inside a thread follows its thread. */
    canMove: boolean;
    thread: string;
    conversation: number;
    /** The pi-durable file that holds its transcript, jobs and documents; null on the fixture host. */
    threadFile: ConfigFile | null;
    dataDir: string;
  };
  /** Its board's counts and open asks; the Board tab draws the goals from the board itself (`GET /api/agents/:id/board`, shared/board-goals.ts). */
  board: {
    chat: AgentId;
    chatName: string;
    /** False when the agent works on the board of the chat it belongs to. */
    own: boolean;
    doc: string;
    rev: number;
    updatedAt: string;
    steps: { open: number; done: number; total: number };
    awaitingGo: number;
    openTodos: { id: string; text: string; at: string; step?: string }[];
  } | null;
  /**
   * The folder of the agent this card belongs to, shared by its work thread and every job; null for a root chat no agent holds. Its memory
   * comes as its count; the Memory tab reads the entries with `GET /api/agents/:id/folder`.
   */
  folder: AgentFolderSummary | null;
  memory:
    | { kind: "none"; note: string; related: ConfigFile[] }
    | { kind: "agent"; note: string; related: ConfigFile[] };
  instructions: { files: ConfigFile[]; note: string };
  /** Its agent's scripts (`agent-scripts.ts`); null when the agent's folder sits on another box, which this read does not walk. */
  scripts: AgentScript[] | null;
  swarm: {
    parent: { id: AgentId; name: string } | null;
    /** The first screen of its Jobs list; `GET /api/agents/:id/jobs` has every row (shared/agent-jobs.ts). */
    jobs: AgentJobsFirst;
    /** The channels and Solo rooms it is a member of, each with whether it wakes on every post there or only on mentions. */
    rooms: { id: RoomId; kind: "channel" | "solo"; name: string; wakeOn: Member["wakeOn"] }[];
    /**
     * The room of each of its comm threads, archived ones too, so a comm thread reads by its room's name, and whether the agent is a member
     * there: an @mention reaches any registered agent (group-rooms.ts rule 5), so a comm thread can sit in a room it never joined or left.
     */
    commRooms: { id: RoomId; kind: "dm" | "channel" | "solo"; name: string; archived: boolean; membership: CommMembership }[];
    /** On a job, the agent or chat its duties and check-in belong to; null on that agent or chat itself. */
    dutiesOf: { id: AgentId; name: string } | null;
    /** The file that holds the duties, their runs and the check-in. */
    dutiesFile: ConfigFile | null;
    /** Each duty's `<duty>.state.json`: what its helper kept at its last run, which the next run's helper reads and no thread loads. */
    dutyStates: ConfigFile[];
    /** The board.wakes set on any of its threads that have not gone out yet, the soonest first and run wakes before them. */
    wakes: AgentWake[];
  };
  /**
   * The Usage page's last 7 days over every thread of the agent: its main thread with the jobs inside it, its comm threads, and the root job
   * threads filed under it, with the same sums split by those three kinds. Null when the host does not answer, and while `pending`.
   */
  usage: {
    days: number; turns: number; cost: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; scope: string;
    split: Record<ThreadKind, UsagePart>;
  } | null;
  /** Sent by a server that has not read the usage sums yet, in its first seconds after a start; `?wait=1` waits for them and brings `usage`. */
  pending?: true;
}

/** A script file the agent keeps in its folder, that its brief names, or that the helper of one of its duties runs. */
export interface AgentScript {
  path: string;
  from: { kind: "folder" } | { kind: "brief" } | { kind: "duty"; duty: string; name: string };
  /** Null for a file in a release folder, whose time is the release's build. */
  modifiedAt: Ms | null;
}

/** Whether an agent is a member of a comm thread's room, left it (its member log says so), or only got a post there through an @mention. */
export type CommMembership = "member" | "left" | "mentioned";

/** The kinds of thread an agent runs: its main thread, one comm thread per room, and root job threads. */
export type ThreadKind = "main" | "comm" | "jobs";
/** One kind's share of an agent's 7 days: what it cost, its turns, and how many of its threads ran a turn. */
export type UsagePart = { cost: number; turns: number; threads: number };

/** A board.wake that has not gone out yet: the conversation it wakes, named as the agent page names it, and what it waits on. */
export interface AgentWake {
  id: ConversationId;
  kind: ThreadKind;
  name: string;
  on: { kind: "run"; run: number; repo?: string } | { kind: "time"; at: Ms } | { kind: "check"; command: string; every: number; at: Ms };
  note: string;
  since: Ms;
}

export interface Me {
  owner: Principal; host: string; fixture: boolean; wikiBase: string; version: string;
  /** The entry script of the web build the server serves now; a page that loaded another one is stale (lib/api/stale.ts). */
  web: string | null;
}

/** Server to page, over the one WebSocket at /api/live. */
export type LiveEvent =
  /** `agents` holds registered agents only (`ag_<slug>`); `jobs` holds each job and child conversation that works for one of them. */
  /**
   * `jobs` and `conversations` are in their `Timed` form, an item whose time is its thread's without it, and `times` holds each thread's
   * time. `partial` names, per list, the buckets whose items they hold, for a page that sent the digests of what it holds
   * (shared/hello-buckets.ts); a list it does not name is whole. A big hello carries only the first part of its lists' items, and `parts`
   * is the number of `list_part` messages right after it that carry the rest (server/app.ts `helloMessages`). `events` is the server's
   * count of sent events as the socket joined, by type, which tells the page whether an answer it holds missed one (shared/event-marks.ts).
   */
  | {
    type: "hello"; me: Me; sidebar: Sidebar; agents: AgentSummary[]; jobs: Timed<AgentSummary>[]; conversations: Timed<ConversationSummary>[]; times: ThreadTimes;
    partial?: Partial<Record<"jobs" | "conversations", number[]>>; parts?: number; events: EventsSent;
    /**
     * The number of the last row event as the hello was built, which the page names as `?n=` on its next socket open, and for a page that
     * named one, each bucket whose digest differed with its digest (`rows`), its items changed since, and the ids removed since (`gone`):
     * the page keeps its other rows of those buckets (shared/hello-buckets.ts `mergeHello`, server/row-marks.ts).
     */
    n?: number;
    /**
     * Each box's link, to a page that asked with `hosts=boxes`: `jobs` and `conversations` carry no link (shared/host-links.ts
     * `withoutLinks`), so a box that went away or came back changes no bucket, and the page puts the links on its rows (`linksOnto`).
     */
    hosts?: BoxLinks;
    /**
     * The parts the page named as it holds them (`sd`, `ad`, `td`), which the server left out: live.svelte.ts puts the page's own back
     * before any listener reads the hello, so a listener always finds `sidebar`, `agents` and `times` (shared/hello-parts.ts).
     */
    same?: HelloPart[];
    /**
     * The agents and the thread times, for a page that named each entry's digest (`ae`, `te`) and holds the part otherwise: only the
     * entries it does not hold. live.svelte.ts puts the part together before any listener reads the hello (shared/hello-parts.ts `applyDelta`).
     */
    delta?: PartDelta;
    rows?: Partial<Record<"jobs" | "conversations", Record<number, string>>>;
    gone?: Partial<Record<"jobs" | "conversations", string[]>>;
    /**
     * The lists are a first cut, for a page that held none (`/api/live?first=1`): rooms, runs not at rest and the opened thread's rows. The
     * page asks for the whole lists with a `lists` command once his calls are done (server/hello-lists.ts `firstCut`).
     */
    rest?: true;
  }
  /** The whole lists a `lists` command asked for, with `parts` more `list_part` messages, as a hello carries them. */
  | { type: "lists"; jobs: Timed<AgentSummary>[]; conversations: Timed<ConversationSummary>[]; times: ThreadTimes; parts?: number }
  /** The whole items of the buckets a `buckets` command named, whose digest still differed after the hello's rows went in. */
  | { type: "buckets"; jobs: Timed<AgentSummary>[]; conversations: Timed<ConversationSummary>[]; times: ThreadTimes; buckets: Partial<Record<"jobs" | "conversations", number[]>> }
  /** More items of the hello's or the `lists` lists, in their order; the page takes the lists once the last part came. */
  | { type: "list_part"; jobs: Timed<AgentSummary>[]; conversations: Timed<ConversationSummary>[] }
  /**
   * The whole sidebar after a change, to a socket that did not ask for rows, and to every socket for a change rows can not say, which
   * the server makes none of today (shared/sidebar-rows.ts `sidebarRows`).
   */
  | { type: "sidebar"; sidebar: Sidebar }
  /**
   * A sidebar change to a socket that asked for rows (`/api/live?sidebar=rows`): its rows, each list's new order, the count and the layout, which
   * the page puts on the sidebar it holds from its hello and the events since (shared/sidebar-rows.ts `sidebarAfter`). On 11-30 a status
   * flip of one row sent every page the whole sidebar, 18 KB, 35 times in one minute.
   */
  | ({ type: "sidebar_rows" } & SidebarRows)
  /**
   * To a socket that asked for them (`/api/live?times=ids`): `at` is now the time of each agent, job and conversation row with one of
   * `ids`, and nothing else of those rows changed (shared/row-times.ts). A socket that did not ask gets each row whole, as an `agent`,
   * `job` or `conversation` event. On 12-01 such rows were 890 of the 1,174 KB those three types sent a page in 120 s.
   */
  | ({ type: "times"; n?: number } & RowTimes)
  /**
   * Each box's link, when one changed, to a socket that asked with `hosts=boxes` (shared/host-links.ts): the page puts it on the rows of
   * each box, and the rows whose link alone changed do not come whole. Until 12-01 a pi-host restart sent every job row of its box again.
   */
  | { type: "hosts"; boxes: BoxLinks; n?: number }
  /** The owner's status, notification setting or recent searches changed in some browser (server/owner-settings.ts). */
  | { type: "owner_settings"; settings: SavedSettings }
  | { type: "agent"; agent: AgentSummary }
  | { type: "agent_removed"; id: AgentId }
  /** `n` on a row event is its number among row events, to a page that the hello marks with one (`hello.n`). */
  | { type: "job"; job: AgentSummary; n?: number }
  | { type: "job_removed"; id: AgentId; n?: number }
  | { type: "conversation"; conversation: ConversationSummary; n?: number }
  /** Only for a conversation the page watches. */
  | {
      type: "items"; conversation: ConversationId; items: Item[]; /** Ids to drop, such as a pending send that landed or was discarded. */ removed?: string[];
      /** A channel's or Solo room's count of open threads after the change (`ConversationHeader.openThreads`). */
      openThreads?: number;
      /**
       * On a thread's live items, the whole list: the number the server gave this version of it, which the next `items_delta` names as
       * its `base` (server/threads.ts `liveList`).
       */
      rev?: number;
    }
  /**
   * To a socket that asked for changes (`/api/live?items=delta`): what changed in a watched thread's live items since the list numbered
   * `base`, which is now the list `rev` (shared/item-delta.ts). A running turn is one item with every step so far, and a new step comes as
   * that step. A page that holds another list than `base` sends the `items` command and gets the list whole. A socket that did not ask
   * gets each change as a whole `items` event.
   */
  | ({ type: "items_delta"; conversation: ConversationId } & ItemsDelta)
  | { type: "status"; conversation: ConversationId; status: RunStatus; n?: number }
  /** Only to tabs that watch it: the run's place in pi-pool's turn queue while it waits, then null once it works or ends. */
  | { type: "queue"; conversation: ConversationId; place: TurnPlace | null }
  /** Only to tabs that watch it: the agents whose turn for the room waits for a model account, at the watch's start and at each change. */
  | { type: "waits"; conversation: ConversationId; waits: WaitingAgent[] }
  /**
   * `row` and `forYou` are the chat's row in All boards and its asks in For you, a null row and no asks for a chat neither lists. A tab
   * that holds the board before the change, as its socket's `boards=` or the last board event said, gets what changed (`delta`), and any
   * other tab the whole board: on 11-23 agent factory's whole board was 219 KB of JSON, 80 KB on the wire, on every change to every open tab.
   */
  | ({ type: "board"; chatId: string; awaitingGo: string[]; row: BoardRow | null; forYou: ForYouItem[] } & ({ board: ChatBoard } | { delta: BoardDelta }))
  /** A chat's row in All boards changed with no board change, such as a check-in's next time or a duty's colour. */
  | { type: "board_row"; chatId: string; row: BoardRow }
  | { type: "for_you"; count: number }
  /**
   * The pool said something else than the view GET /api/accounts or /api/accounts/views answered from what the server kept for `thread`
   * and `model` as a page asked them (server/accounts.ts `threadView`): `view` is the new answer, so a chip shows it with no read.
   */
  | { type: "accounts"; thread: string | null; model: string | null; view: AccountsView }
  /** A chat's duty rows as their cards draw them, sent when a run starts or ends and when a duty is paused, resumed or rescheduled. */
  | { type: "duties"; chatId: string; duties: DutyCardRow[] }
  | { type: "room"; room: Room }
  /**
   * A principal's Later list changed (server/later.ts): `by` is owner or an agent id, `open` its In progress count, and `row` the item after
   * the write as its list shows it, or as it was when the write `removed` it, so a page changes its list with no read. A row of a walk's
   * test room (`row.test`) goes only to pages that watch `later:test`.
   */
  | { type: "later"; by: string; open: number; row: LaterRow; removed?: true }
  /** Someone else wrote a new post in a room the owner sees (server/notices.ts); one tab raises a system notification if his setting asks. */
  | { type: "notice"; notice: Notice }
  /** The owner's reminder on a saved post fell due (server/later-due.ts); every tab shows it and one of them notifies. */
  | { type: "later_due"; row: LaterRow }
  /** The skills scanner started or ended (server/skills.ts); an end comes after its inventory is parsed, so a page reads it at once. */
  | { type: "skills"; scan: SkillScan }
  /** A skills review item or the set's Mac queue changed (server/skills-review.ts); `id` is null for a queue change. */
  | ReviewEvent
  /** Only to pages that watch `for:<agent id>`: the agent's For list changed, with its new pending count. */
  | { type: "for_me"; agent: AgentId; pending: number }
  /** The answer to the page's `ping`, which tells it the socket still reaches the server (live.svelte.ts). */
  | { type: "pong" }
  /** The answer to the page's `read` with its `id`: the route's status and its body, or its error, or `same` when the body has the read's `tag`. */
  | { type: "answer"; id: number; status: number; value?: unknown; error?: string; same?: true }
  | { type: "error"; message: string };

/** Page to server. `after` is the newest item id the page holds, so a reconnect sends only what it missed. */
export type LiveCommand =
  /**
   * `conversation` may be `for:<agent id>`, which watches that agent's For list and gets its `for_me` events, or `later:test`, which gets
   * the `later` events of posts saved in walks' test rooms.
   */
  | { type: "watch"; conversation: ConversationId; after?: string }
  | { type: "unwatch"; conversation: ConversationId }
  /** Asks for a watched thread's live items whole, as an `items` event with `rev`, after an `items_delta` that follows a list the page does not hold. */
  | { type: "items"; conversation: ConversationId }
  /** Asks for a `pong`. A page that has heard nothing for a while sends it, and drops the socket when no answer comes (live.svelte.ts). */
  | { type: "ping" }
  /** The page's socket opened, from a page that asked with `greet=ask`: the server sends its hello now (server/app.ts `Client.greet`). */
  | { type: "greet" }
  /** The whole jobs and conversations lists after a hello with `rest`, answered as a `lists` event and its `list_part` messages. */
  | { type: "lists" }
  /** The whole items of these buckets, answered as a `buckets` event, after a hello whose `rows` left their digest differing. */
  | { type: "buckets"; buckets: Partial<Record<"jobs" | "conversations", number[]>> }
  /**
   * Reads a GET route over the socket; the server answers with `answer` and the same `id` (live.svelte.ts `read`). `tag` is the answer the
   * page keeps (shared/answer-tag.ts), which the server answers with `same` when its body has it.
   */
  | { type: "read"; id: number; path: string; tag?: string }
  /** Boards the page read since its socket opened, in the `boards=` form (shared/board-delta.ts `boardsParam`), so their next change is a delta. */
  | { type: "boards"; held: string };
