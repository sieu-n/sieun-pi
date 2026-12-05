/**
 * Svelte 5 live stores over the one /api/live socket. Global stores (`me`, `sidebar`, `agents`, `jobs`, `conversations`, `forYou`) start on
 * first use; per-view stores (`timeline`, `replies`, `boardStore`) start with their factory call and stop with `close()`.
 * Every item update is an upsert by id, so a turn's new entries replace the item in place.
 * A send shows at once as the owner's message `r:<requestId>` (sending, then sent), as in Slack, and the real message replaces it when it
 * lands; nothing waits on the network before the composer takes the next message. An attached image shows from its preview while its
 * upload ends, and the post names the uploaded ref.
 */
import { afterOwnCalls, api, ApiError, attach, attachedFacts, dropAhead, isSoloRoom, reads, reportNotDelivered, roomOf, shownRef, takeOver, type Attached, type Read, type Wait } from "./client.ts";
import { heldBoards, kept, restoreKept, STORED as KEPT_CACHE, type Kept } from "./kept.svelte.ts";
import { agentStatusAfter } from "./agent-status.ts";
import { heldImages } from "./held-images.ts";
import { dropPreview, keepPreview } from "./sent-previews.svelte.ts";
import { pageDb, type KeptPage } from "./page-db.ts";
import { PageStore, patchCache, type Paged } from "./page-store.ts";
import { heldSends, type HeldSend } from "./held-sends.ts";
import { holdReload, releaseReload } from "./reload.ts";
import { live, UNCHANGED } from "./live.svelte.ts";
import { answerTag } from "./shared/answer-tag.ts";
import { ReadAhead, type Ahead } from "./read-ahead.ts";
import { noteOpened, OPENED_CACHE, openedRooms, pickAhead, restoreOpened } from "./opened.ts";
import { bucketsDiffering, HELLO_BUCKET_CACHE, HeldList, heldNow, keepBuckets, keepMark, keptLists, keptMark, OLD_RECORD, type HelloHeld, type KeptMark } from "./hello-keep.ts";
import { Burst } from "./list-burst.ts";
import { IndexedList } from "./indexed-list.svelte.ts";
import { RowGroups } from "./row-groups.ts";
import { timeOnto, withTime } from "./shared/row-times.ts";
import { linksOnto, type BoxLinks } from "./shared/host-links.ts";
import { bucketOf, markParam, mergeBuckets, mergeHello, untimed, type PartialList, type ThreadTimes, type Timed } from "./shared/hello-buckets.ts";
import { boardAfterDelta, boardKey, boardsParam } from "./shared/board-delta.ts";
import { sidebarAfter } from "./shared/sidebar-rows.ts";
import { applyDelta, ENTRY_PARAM, entryDigests, PART_PARAM, partDigest } from "./shared/hello-parts.ts";
import { AwayJobs } from "./away-threads.ts";
import { OlderJobs, OlderRows } from "./older-jobs.svelte.ts";
import { SvelteMap } from "svelte/reactivity";
import type {
  AgentId, AgentSummary, AwayBox, BoardOp, BoardView, ConversationHeader, ConversationId, ConversationSummary, ImageRef, Item, Me,
  LiveEvent, OpenedPage, RunStatus, SendRequest, SendResult, Sidebar, TurnPlace, WaitingAgent,
} from "./types.ts";

const byTime = (a: Item, b: Item) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type SendOpts = { images?: Attached[]; mentions?: AgentId[]; threadRoot?: string; whenBusy?: "steer" | "followUp" };
/** A send as the page holds it: a `SendRequest` whose images may still be uploading. */
type SendDraft = Omit<SendRequest, "images"> & { images?: Attached[] };
/**
 * Tries after the first of a send's image uploads when the chat server cannot be reached. The waits double from 400 ms, so 5 tries wait
 * 12.4 s in all. A release restart leaves :5184 closed from its stop until the new server listens, which took 1.3 to 3.0 s over the 14
 * restarts on 11-03 and 11-04 (journal: Started to "apps/chat on"), longer than the 2.8 s that 3 tries waited. The send itself carries its
 * requestId, so client.ts tries it again (`RIDE_OUT_MS`).
 */
const UPLOAD_RETRIES = 5;
/** A real owner message replaces a pending send with its text only if it is no older than this before it, so history never does. */
const LAND_SLACK_MS = 60_000;
const isPending = (item: Item): boolean => item.id.startsWith("r:");
/** A DM room (`dm_<slug>`): its items are stored posts, and an owner post's delivery to the agent's work thread is its send line. */
const isRoom = (id: ConversationId): boolean => id.startsWith("dm_");
/** A channel, a DM or a Solo room, whose posts start threads: its timeline shows root posts, and each reply lives in its root's thread. */
const threaded = (id: ConversationId): boolean => id.startsWith("ch_") || isRoom(id) || isSoloRoom(id);
const sameText = (a: string, b: string): boolean => a.trim() === b.trim();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A send as its own message until the real one lands: sending, or Not delivered with `failed`, as a kept send shows after a reload. */
function optimistic(request: SendDraft, failed?: { at: number; error: string }): Item {
  return {
    kind: "message", id: `r:${request.requestId}`, at: failed?.at ?? Date.now(), author: global.me?.owner ?? { id: "owner", kind: "owner", name: "You", avatar: { initials: "Me", hue: 210 } },
    text: request.text, images: (request.images ?? []).filter(image => image.preview).map(image => shownRef(image.preview, image)),
    mentions: request.mentions ?? [], deliveries: [], pending: true, requestId: request.requestId,
    ...(failed ? { send: "failed" as const, sendError: failed.error } : { send: "sending" as const }),
    ...(request.threadRoot ? { threadRoot: request.threadRoot, ...(request.alsoInChannel ? { alsoInChannel: { rootText: "" } } : {}) } : {}),
  };
}

/**
 * A DM owner post's delivery as the line under it: Sending… while the chat server has not handed it to the work thread, Not delivered once
 * that failed, and nothing once delivered. The delivery leaves `deliveries`, whose notes are for channel mentions.
 */
function roomPost(item: Item): Item {
  if (item.kind !== "message" || item.author.id !== "owner" || isPending(item)) return item;
  const delivery = item.deliveries[0];
  const { send: _send, sendError: _error, ...rest } = item;
  return {
    ...rest,
    deliveries: [],
    ...(delivery?.state === "queued" ? { send: "sending" as const } : delivery?.state === "failed" ? { send: "failed" as const } : {}),
    ...(delivery?.error ? { sendError: delivery.error } : {}),
    ...(delivery?.queue ? { queue: delivery.queue } : {}),
  };
}

/** A post as a thread pane of conversation `id` shows it: a DM owner post with its send line. */
const threadPost = (id: ConversationId, item: Item): Item => (isRoom(id) ? roomPost(item) : item);

/**
 * Upserts items by id, oldest first. A pending send never steps back from sent to sending and never comes back once it landed, and the
 * owner's real message (a post with its requestId, or an input with its text) replaces the pending send it came from. The real message
 * keeps the server's urls, so IndexedDB keeps them too, and an image of that send draws from its preview until the server's sized copy is
 * decoded (sent-previews.svelte.ts).
 */
function merge(items: readonly Item[], incoming: readonly Item[], landed: Set<string>, removed: readonly string[] = []): Item[] {
  for (const id of removed) landed.add(id);
  const next = items.filter(item => !removed.includes(item.id));
  for (const arrived of incoming) {
    let item = arrived;
    const index = next.findIndex(i => i.id === item.id);
    const old = index >= 0 ? next[index] : undefined;
    if (isPending(item)) {
      if (landed.has(item.id)) continue;
      if (old?.kind === "message" && item.kind === "message" && old.send === "sent" && item.send === "sending") continue;
      if (old?.kind === "message" && item.kind === "message" && old.images.length === item.images.length) item = { ...item, images: old.images };
    } else if (item.kind === "message" && item.author.id === "owner") {
      const real = item;
      const pending = next.findIndex(i => i.kind === "message" && isPending(i) &&
        (real.requestId ? i.id === `r:${real.requestId}` : sameText(i.text, real.text) && real.at >= i.at - LAND_SLACK_MS));
      if (pending >= 0) {
        const sent = next[pending]!;
        if (sent.kind === "message" && sent.images.length === real.images.length) {
          for (const [i, image] of real.images.entries()) {
            const preview = sent.images[i]!.url;
            if (!preview.startsWith("blob:")) continue;
            if (image.mimeType.startsWith("image/")) keepPreview(image.url, preview);
            else dropPreview(preview);
          }
        }
        landed.add(sent.id);
        next.splice(pending, 1);
      }
    }
    const at = next.findIndex(i => i.id === item.id);
    if (at >= 0) next[at] = item;
    else next.push(item);
  }
  return next.sort(byTime);
}

/**
 * Runs the sends of one conversation one after the other, in the order of his Enters, so a text sent while the image send before it still
 * uploads reaches the server after it. A send that failed does not hold the next.
 */
const tails = new Map<ConversationId, Promise<unknown>>();
function inOrder<T>(conversation: ConversationId, run: () => Promise<T>): Promise<T> {
  const result = (tails.get(conversation) ?? Promise.resolve()).then(run);
  const tail = result.catch(() => undefined);
  tails.set(conversation, tail);
  void tail.then(() => {
    if (tails.get(conversation) === tail) tails.delete(conversation);
  });
  return result;
}

/** The refs of a send's images, each upload tried again while the chat server cannot be reached; a refused upload throws at once. */
async function uploaded(draft: SendDraft): Promise<ImageRef[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await Promise.all((draft.images ?? []).map(image => image.ref()));
    } catch (error) {
      const unreachable = !(error instanceof ApiError) || error.status >= 500;
      if (!unreachable || attempt >= UPLOAD_RETRIES) throw error;
      await sleep(400 * 2 ** attempt);
    }
  }
}

/**
 * Posts a send once its images are uploaded; client.ts sends it again with the same requestId while the chat server cannot be reached. The
 * send is kept in localStorage (held-sends.ts) until it lands, so a reload cannot lose it: with its images' refs once they are uploaded, and
 * before that as `Sends.send` kept it, with their bytes.
 */
async function post(conversation: ConversationId, draft: SendDraft, wait?: Wait): Promise<SendResult> {
  const images = await uploaded(draft);
  if (!heldSends.hasRefs(draft.requestId)) {
    const { images: _files, ...rest } = draft;
    heldSends.keep({ ...rest, conversation, images, at: Date.now() });
    void heldImages.drop(draft.requestId);
  }
  return api.send(conversation, { ...draft, images }, wait);
}

/**
 * An image of a kept send whose upload had not ended (`HeldSend.uploading`): its bytes come back from held-images.ts and upload again when
 * the send asks for the ref. Bytes that did not reach IndexedDB before the page went fail the send at once, so it shows Not delivered with
 * the reason and never goes out without its image.
 */
function heldImage(files: Promise<Blob[] | undefined>, index: number): Attached {
  let again: Promise<Attached> | undefined;
  const ref = (): Promise<ImageRef> => (again ??= files.then(list => {
    const file = list?.[index];
    if (!file) throw new ApiError(400, "Its image was not kept before the page reloaded");
    return attach(file);
  })).then(image => image.ref());
  return { preview: "", mimeType: "image/png", file: new Blob(), ref };
}

/** A kept send as the page holds it again: its images already uploaded, or their bytes read back from `files`. */
const draftOf = (held: HeldSend, files: Promise<Blob[] | undefined>): SendDraft => ({
  text: held.text, requestId: held.requestId,
  images: held.uploading
    ? Array.from({ length: held.uploading }, (_, index) => heldImage(files, index))
    : held.images.map(ref => ({ preview: ref.url, mimeType: ref.mimeType, file: new Blob(), ref: () => Promise.resolve(ref), ...(ref.name === undefined ? {} : { name: ref.name, size: ref.size ?? 0 }) })),
  ...(held.mentions ? { mentions: held.mentions } : {}), ...(held.threadRoot ? { threadRoot: held.threadRoot } : {}),
  ...(held.alsoInChannel ? { alsoInChannel: true } : {}),
  ...(held.whenBusy ? { whenBusy: held.whenBusy } : {}),
});

/** The requestIds a live view shows, so a second view of the same conversation does not show or send them again. */
const shownSends = new Set<string>();

/**
 * The optimistic side of sending, shared by a timeline and a channel thread: requests by id, landed ids, and failure marks. Each send holds
 * the page's reload after a release (reload.ts) while it is on its way.
 */
class Sends {
  readonly requests = new Map<string, SendDraft>();
  readonly landed = new Set<string>();
  private readonly flying = new Set<string>();
  private closed = false;

  constructor(
    private readonly conversation: ConversationId, private readonly read: () => Item[], private readonly write: (items: Item[]) => void,
    private readonly threadRoot?: string,
  ) {}

  /**
   * Shows the sends an earlier page or a closed view of this conversation kept and no live view shows: Not delivered ones with Retry, and
   * the ones that were on their way are returned, for the view to send again.
   */
  restore(): string[] {
    const resend: string[] = [];
    for (const held of heldSends.of(this.conversation, this.threadRoot)) {
      if (shownSends.has(held.requestId)) continue;
      shownSends.add(held.requestId);
      const files = held.uploading ? heldImages.get(held.requestId) : Promise.resolve(undefined);
      const draft = draftOf(held, files);
      this.requests.set(held.requestId, draft);
      this.merge([optimistic(draft, { at: held.at, error: held.error ?? "Not sent before the page reloaded" })]);
      void files.then(list => {
        if (list) this.patch(`r:${held.requestId}`, { images: list.map(file => shownRef(URL.createObjectURL(file), attachedFacts(file))) });
      });
      if (held.error === undefined) resend.push(`r:${held.requestId}`);
    }
    return resend;
  }

  merge(incoming: readonly Item[], removed: readonly string[] = []): void {
    this.write(merge(this.read(), incoming, this.landed, removed));
    for (const id of this.landed) {
      const requestId = id.slice(2);
      if (this.requests.delete(requestId)) this.settle(requestId);
    }
  }

  /**
   * Shows the send at once and posts it behind, after the sends before it (`inOrder`); the promise settles when the chat server has it or
   * it failed. A send with images is kept at once with their bytes, so a reload while they upload sends it again. Every send's timing
   * line counts from `since`, his Enter, to the painted bubble (`Wait.shownMs`).
   */
  async send(request: SendDraft, show = true, since = performance.now()): Promise<SendResult | undefined> {
    this.requests.set(request.requestId, request);
    shownSends.add(request.requestId);
    const files = request.images ?? [];
    const wait: Wait = { since };
    if (show) this.merge([optimistic(request)]);
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(() => (wait.shownMs = performance.now() - since)));
    if (files.length) {
      const { images: _files, ...rest } = request;
      heldSends.keep({ ...rest, conversation: this.conversation, images: [], uploading: files.length, at: Date.now() });
      void heldImages.put(request.requestId, files.map(image => image.file));
    }
    return this.fly(request.requestId, () => inOrder(this.conversation, () => post(this.conversation, request, wait)), `r:${request.requestId}`);
  }

  private async fly(requestId: string, call: () => Promise<SendResult>, id: string): Promise<SendResult | undefined> {
    this.flying.add(requestId);
    holdReload(`send:${requestId}`);
    try {
      const result = await call();
      this.settle(requestId);
      return result;
    } catch (error) {
      this.fail(id, requestId, error);
      return undefined;
    } finally {
      this.flying.delete(requestId);
      if (this.closed) shownSends.delete(requestId);
      if (heldSends.has(requestId) || !this.requests.has(requestId) || this.closed) releaseReload(`send:${requestId}`);
    }
  }

  /** The send landed or was discarded: nothing keeps it any more. */
  private settle(requestId: string): void {
    if (heldSends.has(requestId)) void heldImages.drop(requestId);
    heldSends.drop(requestId);
    releaseReload(`send:${requestId}`);
  }

  private patch(id: string, change: Partial<Extract<Item, { kind: "message" }>>): void {
    this.write(this.read().map(item => (item.id === id && item.kind === "message" ? { ...item, ...change } : item)));
  }

  /** Marks the send Not delivered, keeps the error with the kept send, and tells the server's log why (`reportNotDelivered`). */
  private fail(id: string, requestId: string, error: unknown): void {
    this.patch(id, { send: "failed", sendError: message(error) });
    heldSends.fail(requestId, message(error));
    reportNotDelivered(this.conversation, error instanceof ApiError ? error.status : 0, message(error));
  }

  /**
   * Sends a failed message again: from the request the page still holds, or through the server after a reload or once it is a stored
   * DM post, by its requestId.
   */
  async retry(id: string): Promise<SendResult | undefined> {
    const item = this.read().find(i => i.id === id);
    const requestId = (item?.kind === "message" && item.requestId) || id.slice(2);
    this.patch(id, { send: "sending", sendError: undefined });
    const request = this.requests.get(requestId);
    return this.fly(requestId, () => inOrder(this.conversation, () => (request ? post(this.conversation, request) : api.retrySend(this.conversation, requestId))), id);
  }

  discard(id: string): void {
    const requestId = id.slice(2);
    const shown = this.read().find(item => item.id === id);
    if (shown?.kind === "message") for (const image of shown.images) dropPreview(image.url);
    this.requests.delete(requestId);
    this.settle(requestId);
    shownSends.delete(requestId);
    this.merge([], [id]);
    void api.discardSend(this.conversation, requestId).catch(() => undefined);
  }

  /**
   * The view closed: its kept sends show in the next view that opens, and a send on its way still lands or fails here. A failed send that
   * was never kept is gone from the screen with the view, so it no longer holds the reload.
   */
  close(): void {
    this.closed = true;
    for (const requestId of this.requests.keys()) {
      if (this.flying.has(requestId)) continue;
      shownSends.delete(requestId);
      releaseReload(`send:${requestId}`);
    }
  }
}

/** Replaces the summary with the same id in place, or puts a new one first, so the newest stays on top. */
const upsert = (list: AgentSummary[], next: AgentSummary): AgentSummary[] =>
  list.some(a => a.id === next.id) ? list.map(a => (a.id === next.id ? next : a)) : [next, ...list];

/** The list with `item` swapped for a copy that has `status`, or the same list when there is no change. */
const withStatus = <T extends { status: RunStatus }>(list: T[], item: T | undefined, status: RunStatus): T[] =>
  item && item.status !== status ? list.map(x => (x === item ? { ...x, status } : x)) : list;

/**
 * The longest a row from a `job` or `conversation` event waits for the lists' next build while such events keep coming
 * (`Global.settleSoon`). One build of both lists at 5,000 rows each, with the redraw it starts, took 12 to 33 ms in list-burst.spec.ts on
 * 11-29 (us-metal02, load 220 to 300), which is a frame or more: with a build at each frame a post inside a burst of 2,005 events showed
 * 180, 209 and 947 ms after the burst began, and with this wait 58 to 78 ms in 5 of 6 runs (355 ms in one, 1 to 8 builds).
 */
const LIST_BUILD_GAP_MS = 100;

/**
 * How long after an event changed the lists the page puts the buckets it changed into IndexedDB (`Global.keepHeld`). Until 12-02 only a
 * hello wrote them, so a load after a long quiet socket named the digests of its last hello and got every change since again: a box page
 * that sat 25 min on live :5184 got a 3.24 MB hello at its reload, and a tailnet page 2.91 MB after the 01:12Z release on 12-02
 * (~/work/d2-box-hellos/summary.md). Live changed 259 buckets in those 25 min, about 10 a minute, so a load now gets at most this long's
 * changes, about 5 buckets. One keep digests the lists' changed buckets in 20 to 35 ms at 5,940 jobs and 8,368 conversations
 * (us-metal02 at load 300, keep-bench.mts there), so it runs at most once in this time.
 */
const LIST_KEEP_GAP_MS = 30_000;

const indexBy = <T extends { id: string }>(list: readonly T[]): Map<string, T> => new Map(list.map(item => [item.id, item]));
/** The server's order of the job list (threads.ts `newestFirst`), which a hello's merged buckets keep. */
const newestFirst = (a: AgentSummary, b: AgentSummary): number => b.updatedAt - a.updatedAt;

/** The hello's timed lists as the page holds them, with their bucket digests (hello-keep.ts). */
type HeldLists = { jobs: HeldList<Timed<AgentSummary>>; conversations: HeldList<Timed<ConversationSummary>> };

/**
 * The hello snapshot and its live updates. The lists are raw state, replaced whole on each change: on 11-03 the hello held 349 jobs and
 * 485 conversations (363 KB), and deep proxies over them made each message row's job and agent lookups cost up to 1.1 s of a thread open.
 */
class Global {
  me = $state<Me | null>(null);
  sidebar = $state.raw<Sidebar | null>(null);
  agents = $state.raw<AgentSummary[]>([]);
  /**
   * The threads of the jobs on a box the chat server has no link to, kept by the jobs that change (away-threads.ts), and a count of its
   * changes, which `awayBox` reads so its readers run again.
   */
  private readonly awayJobs: AwayJobs<AgentSummary> = new AwayJobs(() => this.jobList.rows, () => (this.awayMoved = ++this.awaySeen));
  private awayMoved = $state(0);
  private awaySeen = 0;
  /** Each agent's jobs in the jobs list's order, which the list's changes keep by their rows (row-groups.ts). */
  private readonly jobGroups = new RowGroups<AgentSummary>((job) => job.agent?.id, "first");
  /** The jobs and the conversations with their rows by id, which take an event's change by its ids (indexed-list.svelte.ts). */
  private readonly jobList = new IndexedList<AgentSummary>(this.jobGroups, this.awayJobs);
  private readonly conversationList = new IndexedList<ConversationSummary>();
  readonly agentsById = $derived(indexBy(this.agents));
  get jobs(): AgentSummary[] {
    return this.jobList.rows;
  }
  /** A whole list, as a hello or a box's link change brings it. A change of a few rows goes through `jobList` and builds no Map. */
  set jobs(list: AgentSummary[]) {
    this.jobList.set(list);
  }
  get conversations(): ConversationSummary[] {
    return this.conversationList.rows;
  }
  set conversations(list: ConversationSummary[]) {
    this.conversationList.set(list);
  }
  get jobsById(): ReadonlyMap<string, AgentSummary> {
    return this.jobList.byId;
  }
  get conversationsById(): ReadonlyMap<string, ConversationSummary> {
    return this.conversationList.byId;
  }
  /** The threads of the agents on an away box, about 30 rows walked at each change of the agents, and the same Map while they read the same. */
  private readonly awayAgents = $derived.by(() => {
    const away = new Map<string, AwayBox>();
    for (const run of this.agents) if (run.hostState === "away") away.set(run.thread, { box: run.host, seenAt: run.hostSeenAt });
    const held = this.awayAgentsHeld;
    const same = held.size === away.size && [...away].every(([thread, box]) => held.get(thread)?.box === box.box && held.get(thread)?.seenAt === box.seenAt);
    return same ? held : (this.awayAgentsHeld = away);
  });
  private awayAgentsHeld = new Map<string, AwayBox>();
  /**
   * The box of a thread on a box the chat server has no link to (`hostState` away), with when the box last answered: its jobs' box, else
   * its agent's, as one map of both gave it. The box answers no read of the thread, so the page asks for none until the box is back.
   *
   * Until 12-02 that map was a `$derived` that walked the agents and every job at each change of either, and the agents change at each
   * agent, status and times event: 37 walks a minute over 5,604 jobs on a page of live :5184 that nobody touched
   * (~/work/p466-mac-memory/webkit/left.md, run p466wk-who). test/channel/away-threads.spec.ts counts the walks.
   */
  awayBox(thread: string): AwayBox | undefined {
    void this.awayMoved;
    return this.awayJobs.get(thread) ?? this.awayAgents.get(thread);
  }
  /** The jobs of one agent. It reads `jobs`, so what reads it runs again when the list changes; an agent whose jobs did not change keeps its array. */
  jobsOf(agent: string): readonly AgentSummary[] {
    return this.jobGroups.get(agent, this.jobs);
  }
  forYouCount = $state(0);
  ready = $state(false);
  private started = false;

  /**
   * The timed lists of the last hello with their bucket digests, as IndexedDB keeps them (hello-keep.ts); none before the first hello or a
   * restore.
   */
  private lastHello: HeldLists | undefined;
  /**
   * The timed lists whose digests the last try to open the socket named (`heldNow`), which the hello's buckets go into. Until 12-01 a try
   * named the last hello's digests, so the hello sent again every bucket that changed since it, though the events had brought each change
   * already: a page that kept its socket 1.5 to 4 h got 2.8 to 4.5 MB of hello at the next release hand-over (walks after-2 and after-3,
   * ~/work/d2-reload-open/handover). A try now names the lists the page holds, built from the events, so the hello sends what the events
   * missed.
   */
  private offered: (HeldLists & { times?: ThreadTimes }) | undefined;
  /** The sidebar, agents and thread times whose digests the last try named, which a hello's `same` stands for (shared/hello-parts.ts). */
  private offeredParts: { sidebar: Sidebar; agents: AgentSummary[]; times: ThreadTimes } | undefined;
  /**
   * The server's boot and the `n` of the last row event the page took after a hello, or the hello's own, which a socket open names as
   * `?n=` so the hello carries only the rows changed since in each bucket that differs (shared/hello-buckets.ts `markParam`).
   */
  private heard: { boot: string; n: number } | undefined;
  /** The mark the last page load kept with its lists, which this load's first try names (`restoreLists`). */
  private restored: KeptMark | undefined;
  /** Each box's link as the last hello or `hosts` event gave it, which the page puts on the rows a hello or `buckets` brings without it. */
  private links: BoxLinks | undefined;
  /** The last hello's lists with its thread times, and the ids an event named since, from which `heldNow` digests only what changed. */
  private sinceHello: { held: HelloHeld<AgentSummary, ConversationSummary>; touched: Set<string> } | undefined;
  /** The lists `heldNow` last made and the lists it made them from, so tries without a list change in between digest nothing again. */
  private heldMemo: { jobs: readonly AgentSummary[]; conversations: readonly ConversationSummary[]; held: HelloHeld<AgentSummary, ConversationSummary> } | undefined;
  /** The next `keepHeld`, set while an event changed the lists since the last one. */
  private keepTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * A big hello and the items of its `list_part` messages so far, with the number still to come (server/app.ts `helloMessages`). The lists,
   * and `ready`, wait for the last part, so no count shows a list that is half there.
   */
  private parts: { hello: Extract<LiveEvent, { type: "hello" | "lists" }>; left: number; jobs: Timed<AgentSummary>[]; conversations: Timed<ConversationSummary>[] } | undefined;

  /**
   * Set while the lists are a hello's first cut (`rest`): the page asks for the whole lists once his own calls are done (`afterOwnCalls`),
   * so the 600 KB they were on the wire on 12-01 never share his link with the first screen's calls. A later hello that holds the lists, or
   * the `lists` answer, ends it.
   */
  restDue = $state(false);

  /** The job and conversation rows that events changed since the lists were last built (list-burst.ts). */
  private readonly jobBurst = new Burst<AgentSummary>("first");
  private readonly conversationBurst = new Burst<ConversationSummary>("last");
  /** Whether a build of the lists is on its way (`settleSoon`). */
  private settling = false;
  /** What runs after each build of the lists from a burst (`onSettled`). */
  private readonly settled = new Set<() => void>();

  /**
   * Builds the lists with the rows that `job`, `job_removed` and `conversation` events brought since the last build, each list once, then
   * reads the live jobs ahead and tells what follows the lists, as each event did on its own until 11-29.
   */
  settle(): void {
    // Before the first whole hello the page holds no list for an event's row to go into, and that hello is newer than the row: the
    // server sends a socket its events from the moment it joins and builds the hello after, and the hello came 101 to 358 ms after the
    // open in 5 opens of live on 11-29. A list built from one such `job` event made a card with two jobs read "1 job, 1 working".
    if (!this.ready) return;
    if (!this.jobBurst.size && !this.conversationBurst.size) return;
    if (this.jobBurst.size) {
      this.jobList.apply(this.jobBurst);
      liveJobsAhead(this.jobs);
    }
    if (this.conversationBurst.size) this.conversationList.apply(this.conversationBurst);
    for (const listener of this.settled) listener();
  }

  /** The list events taken so far, which tells a frame whether one came since the frame before it. */
  private arrived = 0;
  /** Whether an event that waits for no quiet frame came since the last build (`settleSoon`). */
  private prompt = false;

  /**
   * Builds the lists at the first frame with no list event since the frame before it, so a single event shows at the next frame and a
   * burst is built once it is through. When the events keep coming, it builds `LIST_BUILD_GAP_MS` after the burst's first event. A page
   * that draws no frames, hidden or behind another window, builds on that timer alone. A `prompt` event, a row's status, waits for no
   * quiet frame: the lists are built at the next frame, the one that would have shown it when a status built them at once.
   */
  private settleSoon(prompt = false): void {
    this.arrived += 1;
    if (prompt) this.prompt = true;
    if (this.settling) return;
    this.settling = true;
    let frame = 0;
    const build = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      this.settling = false;
      this.prompt = false;
      this.settle();
    };
    const atQuietFrame = (seen: number) => {
      frame = requestAnimationFrame(() => (this.prompt || this.arrived === seen ? build() : atQuietFrame(this.arrived)));
    };
    atQuietFrame(this.arrived);
    const timer = setTimeout(build, LIST_BUILD_GAP_MS);
  }

  /** Runs `listener` after each build of the lists from a burst, until the returned function runs. */
  onSettled(listener: () => void): () => void {
    this.settled.add(listener);
    return () => this.settled.delete(listener);
  }

  /**
   * This store for a read outside a draw, such as a socket listener's: the rows of the burst go into the lists first, so the read gets
   * what the last event left. A draw reads the lists as last built and draws again after the next build.
   */
  get now(): this {
    if (!$effect.tracking()) this.settle();
    return this;
  }

  /** Takes the hello's whole lists, from one message or joined from its parts. */
  private takeHello(event: Extract<LiveEvent, { type: "hello" }>): void {
    this.takeLists(event, !event.rest);
    this.heard = event.n === undefined ? undefined : { boot: event.events.boot, n: event.n };
    this.restored = undefined;
    // The kept lists hold every row event up to the hello's (hello-keep.ts `keepMark`); a first cut is not kept.
    if (this.heard && !event.rest) keepMark({ ...this.heard, times: event.times, ...this.keptParts() });
    this.ready = true;
    liveJobsAhead(this.jobs);
    this.restDue = !!event.rest;
    if (this.restDue) afterOwnCalls(() => {
      if (this.restDue) live.askLists();
    });
  }

  /** Takes the whole lists a `lists` command brought after a first cut. */
  private takeRest(event: Extract<LiveEvent, { type: "lists" }>): void {
    if (!this.restDue) return;
    this.restDue = false;
    this.offered = undefined;
    this.takeLists(event, true);
    // The whole lists are newer than every row event the page took, so they hold the mark it heard (hello-keep.ts `keepMark`).
    if (this.heard) keepMark({ ...this.heard, times: event.times, ...this.keptParts() });
    liveJobsAhead(this.jobs);
    for (const listener of this.settled) listener();
  }

  /**
   * Merges the hello's buckets into the held lists. Only the buckets it changed lose their digests, and those buckets go to IndexedDB later,
   * in idle time (hello-keep.ts), so this task digests and copies nothing. A bucket the hello sent as `rows` takes the rows changed since
   * the page's `?n=`, and when its digest then still differs from the server's the page asks for it whole (`buckets`).
   */
  private takeLists(event: Pick<Extract<LiveEvent, { type: "hello" }>, "jobs" | "conversations" | "times" | "partial" | "rows" | "gone" | "hosts">, keep: boolean): void {
    // The hello's lists are newer than any row an event before it brought.
    this.jobBurst.clear();
    this.conversationBurst.clear();
    const last = this.offered;
    const stored = this.lastHello;
    const merged = <T extends { id: string }>(name: PartialList, held: HeldList<Timed<T>> | undefined, items: Timed<T>[]): { list: HeldList<Timed<T>>; changed?: number[]; differ: number[] } => {
      const whole = event.partial?.[name];
      const rows = event.rows?.[name] ?? {};
      const patched = Object.keys(rows).map(Number);
      if (!held || (!whole && !patched.length)) return { list: new HeldList(items), differ: [] };
      const changed = [...(whole ?? []), ...patched];
      const next = patched.length && last?.times
        ? mergeHello(name, held.items, last.times, items, event.times, whole ?? [], patched, event.gone?.[name] ?? [])
        : mergeBuckets(held.items, changed, items);
      const list = held.next(next, changed);
      return { list, changed, differ: patched.filter(bucket => list.digestOf(bucket) !== rows[bucket]) };
    };
    const jobs = merged<AgentSummary>("jobs", last?.jobs, event.jobs);
    const conversations = merged<ConversationSummary>("conversations", last?.conversations, event.conversations);
    if (jobs.differ.length || conversations.differ.length) live.askBuckets({ jobs: jobs.differ, conversations: conversations.differ });
    this.lastHello = { jobs: jobs.list, conversations: conversations.list };
    this.offered = undefined;
    this.sinceHello = { held: { jobs: jobs.list, conversations: conversations.list, times: event.times }, touched: new Set() };
    // IndexedDB holds the buckets of the hello before, so a bucket the events changed since goes there too.
    // A first cut stays out of IndexedDB, so a load before its rest came opens with a first cut again.
    if (keep) {
      keepBuckets("jobs", jobs.list, jobs.changed && stored ? bucketsDiffering(stored.jobs, jobs.list, jobs.changed) : undefined);
      keepBuckets("conversations", conversations.list, conversations.changed && stored ? bucketsDiffering(stored.conversations, conversations.list, conversations.changed) : undefined);
    }
    if (event.hosts) this.links = event.hosts;
    this.jobs = this.linked(untimed("jobs", jobs.list.items, event.times)).sort(newestFirst);
    this.conversations = untimed("conversations", conversations.list.items, event.times);
  }

  /** The job rows with each box's link on them, as the server's rows carry it; a hello's and a `buckets` answer's items come without it. */
  private linked(jobs: AgentSummary[]): AgentSummary[] {
    return this.links ? linksOnto(jobs, this.links, "job").list : jobs;
  }

  /**
   * Swaps the rows of the buckets a `buckets` answer carries for its items, over the lists the events since the hello left. The answer
   * follows those events, so its rows are newer.
   */
  private takeBuckets(event: Extract<LiveEvent, { type: "buckets" }>): void {
    this.settle();
    const swap = <T extends { id: string }>(name: PartialList, held: T[], items: Timed<T>[]): T[] => {
      const want = new Set(event.buckets[name] ?? []);
      if (!want.size) return held;
      const fresh = untimed(name, items, event.times);
      for (const row of held) if (want.has(bucketOf(row.id))) this.sinceHello?.touched.add(row.id);
      for (const row of fresh) this.sinceHello?.touched.add(row.id);
      return [...held.filter(row => !want.has(bucketOf(row.id))), ...fresh];
    };
    this.jobs = this.linked(swap<AgentSummary>("jobs", this.jobs, event.jobs)).sort(newestFirst);
    this.conversations = swap<ConversationSummary>("conversations", this.conversations, event.conversations);
    liveJobsAhead(this.jobs);
    for (const listener of this.settled) listener();
    this.keepSoon();
  }

  /**
   * Takes the timed lists and digests the last page load's hellos left in IndexedDB, so this load's first hello carries only the buckets
   * that changed since. A whole hello was 2.5 MB of JSON on 11-25 (2,716 jobs, 3,006 conversations), and a release reloads the page.
   */
  restoreLists(pages: readonly KeptPage[]): void {
    const kept = keptLists(pages);
    if (this.lastHello || !kept) return;
    // The kept items are what an earlier hello sent, so they are in its Timed form, under the kept mark's times when there is one.
    this.restored = keptMark(pages);
    this.lastHello = { ...(kept as unknown as HeldLists), ...(this.restored ? { times: this.restored.times } : {}) };
  }

  /**
   * The timed lists a try to open the socket names: before this page's first hello the ones the last page load kept, and after it the lists
   * the events keep current, in their timed form under the times the jobs give, as the server makes them (server/hello-lists.ts).
   */
  private heldNow(): HeldLists | undefined {
    return this.ready ? this.heldCurrent() : this.lastHello;
  }

  /** The lists the page holds now in their timed form, with their thread times (hello-keep.ts `heldNow`). */
  private heldCurrent(): HelloHeld<AgentSummary, ConversationSummary> {
    this.settle();
    const memo = this.heldMemo;
    if (memo?.jobs === this.jobs && memo.conversations === this.conversations) return memo.held;
    const held = heldNow(this.sinceHello?.held, this.sinceHello?.touched ?? new Set(), this.jobs, this.conversations);
    this.heldMemo = { jobs: this.jobs, conversations: this.conversations, held };
    return held;
  }

  private keepSoon(): void {
    if (this.keepTimer === undefined) this.keepTimer = setTimeout(() => this.keepHeld(), LIST_KEEP_GAP_MS);
  }

  /**
   * Puts the buckets the events changed since the last hello or keep into IndexedDB, so the next page load names the lists as they are
   * now. The lists it keeps become the base the next socket open digests from, and the lists IndexedDB holds for the next hello.
   */
  private keepHeld(): void {
    this.keepTimer = undefined;
    const stored = this.lastHello;
    if (!this.ready || this.restDue || !stored || !this.sinceHello?.touched.size) return;
    const held = this.heldCurrent();
    keepBuckets("jobs", held.jobs, bucketsDiffering(stored.jobs, held.jobs, []));
    keepBuckets("conversations", held.conversations, bucketsDiffering(stored.conversations, held.conversations, []));
    if (this.heard) keepMark({ ...this.heard, times: held.times, ...this.keptParts() });
    this.lastHello = held;
    this.sinceHello = { held, touched: new Set() };
  }

  /** The sidebar and the agents the page holds now, which a keep puts beside its mark so the next load names them (hello-keep.ts `KeptMark`). */
  private keptParts(): Pick<KeptMark, "sidebar" | "agents"> {
    return this.sidebar ? { sidebar: this.sidebar, agents: this.agents } : {};
  }

  /** The kept lists' read, which the socket's first open waits for so it names them (`restorePages`); a view that starts the lists before it ends waits too. */
  private listsRead: Promise<void> | undefined;

  openAfter(read: Promise<void>): void {
    this.listsRead = read.catch(() => undefined);
    live.waitForHolding();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.listsRead) void this.listsRead.then(() => this.open());
    else this.open();
  }

  private open(): void {
    live.holding(() => {
      // A page that holds no lists, or only a first cut, asks for the first screen's rows first, with the threads its address opens.
      const lists = (this.offered = this.restDue ? undefined : this.heldNow());
      // Lists the events keep current hold every row event up to the last one the page took.
      // So do the lists the last page load kept, up to the mark it kept with them (hello-keep.ts `keepMark`).
      const heard = this.ready ? this.heard : this.restored;
      const mark: Record<string, string> = lists && heard ? { n: markParam(heard.boot, heard.n) } : {};
      // The sidebar, the agents and the thread times as the page holds them, which the hello leaves out when the server's are the same.
      const times = this.offered?.times;
      // Before this load's first hello they are the ones the last load kept with its mark.
      const held = this.ready ? (this.sidebar ? { sidebar: this.sidebar, agents: this.agents } : undefined)
        : this.restored?.sidebar && this.restored.agents ? { sidebar: this.restored.sidebar, agents: this.restored.agents } : undefined;
      const parts = (this.offeredParts = times && held ? { ...held, times } : undefined);
      // The agents and the times go entry by entry, so the hello carries only the entries that changed (shared/hello-parts.ts `partDelta`).
      const digests = parts
        ? {
          [PART_PARAM.sidebar]: partDigest("sidebar", parts.sidebar), [ENTRY_PARAM.agents]: entryDigests("agents", parts.agents).join(""),
          [ENTRY_PARAM.times]: entryDigests("times", parts.times).join(""),
        }
        : {};
      return { ...(lists ? { jobs: lists.jobs.held(), conversations: lists.conversations.held(), ...mark, ...digests } : { first: "1", open: openedThreads() }), boards: boardsParam(heldBoards()) };
    });
    live.filling(hello => {
      const parts = this.offeredParts;
      if (!parts) return hello;
      const filled = { ...hello };
      for (const part of hello.same ?? []) Object.assign(filled, { [part]: parts[part] });
      if (hello.delta?.agents) filled.agents = applyDelta("agents", parts.agents, hello.delta.agents);
      if (hello.delta?.times) filled.times = applyDelta("times", parts.times, hello.delta.times);
      return filled;
    });
    live.on(event => {
      // A row event before this socket's hello may follow a gap in which events went to no socket of this page.
      if (live.greeted && this.heard && (event.type === "job" || event.type === "job_removed" || event.type === "conversation" || event.type === "status"
        || event.type === "times" || event.type === "hosts") && event.n !== undefined) this.heard = { boot: this.heard.boot, n: event.n };
      switch (event.type) {
        case "hello":
          this.me = event.me;
          document.body.dataset.wiki = event.me.wikiBase;
          this.sidebar = event.sidebar;
          syncMarked(event.sidebar);
          this.agents = event.agents;
          this.forYouCount = event.sidebar.forYou;
          roomsAhead(event.sidebar);
          boardsAhead(this.agents);
          this.parts = event.parts ? { hello: event, left: event.parts, jobs: [...event.jobs], conversations: [...event.conversations] } : undefined;
          if (!this.parts) this.takeHello(event);
          break;
        case "list_part": {
          const parts = this.parts;
          if (!parts) break;
          for (const job of event.jobs) parts.jobs.push(job);
          for (const conversation of event.conversations) parts.conversations.push(conversation);
          if (--parts.left > 0) break;
          this.parts = undefined;
          if (parts.hello.type === "lists") this.takeRest({ ...parts.hello, jobs: parts.jobs, conversations: parts.conversations });
          else this.takeHello({ ...parts.hello, jobs: parts.jobs, conversations: parts.conversations });
          break;
        }
        case "buckets":
          this.takeBuckets(event);
          break;
        case "lists":
          this.parts = event.parts ? { hello: event, left: event.parts, jobs: [...event.jobs], conversations: [...event.conversations] } : undefined;
          if (!this.parts) this.takeRest(event);
          break;
        case "sidebar":
          this.sidebar = event.sidebar;
          syncMarked(event.sidebar);
          this.forYouCount = event.sidebar.forYou;
          roomsAhead(event.sidebar);
          break;
        case "sidebar_rows": {
          // The rows of a change, put on the sidebar this socket's hello and its events since left here. The server sends none before the hello.
          if (!this.sidebar) break;
          const next = sidebarAfter(this.sidebar, event);
          this.sidebar = next;
          syncMarked(next);
          this.forYouCount = next.forYou;
          roomsAhead(next);
          break;
        }
        case "agent":
          this.agents = upsert(this.agents, event.agent);
          boardsAhead(this.agents);
          roomsAhead();
          break;
        case "agent_removed":
          this.agents = this.agents.filter(a => a.id !== event.id);
          boardsAhead(this.agents);
          roomsAhead();
          break;
        case "job":
          this.sinceHello?.touched.add(event.job.id);
          olderJobs.forget(event.job.id);
          this.jobBurst.put(event.job, this.jobsById);
          this.settleSoon();
          break;
        case "job_removed":
          this.sinceHello?.touched.add(event.id);
          olderJobs.forget(event.id);
          this.jobBurst.remove(event.id);
          this.settleSoon();
          break;
        case "conversation":
          this.sinceHello?.touched.add(event.conversation.id);
          olderConversations.forget(event.conversation.id);
          this.conversationBurst.put(event.conversation, this.conversationsById);
          this.settleSoon();
          break;
        case "times": {
          // The time of these rows moved and nothing else of them (shared/row-times.ts), so each takes it where its whole row would go.
          const agents = withTime(this.agents, event);
          if (agents !== this.agents) {
            this.agents = agents;
            boardsAhead(agents);
            roomsAhead();
          }
          // Before the first whole hello the page holds no job or conversation row to put a time on, and that hello carries it (`settle`).
          if (!this.ready) break;
          for (const id of event.ids) this.sinceHello?.touched.add(id);
          timeOnto(this.jobBurst, this.jobsById, "updatedAt", event);
          timeOnto(this.conversationBurst, this.conversationsById, "lastActivityAt", event);
          if (this.jobBurst.size || this.conversationBurst.size) this.settleSoon();
          break;
        }
        case "hosts": {
          this.links = event.boxes;
          // A box's link changed (shared/host-links.ts): each row of the box takes it as if it had come whole, so `awayBox`, the box badge
          // and a paused run's status read it. Before the first whole hello the page holds no list, and that hello's rows carry the links.
          if (!this.ready) break;
          this.settle();
          const agents = linksOnto(this.agents, event.boxes, "agent");
          if (agents.ids.length) {
            this.agents = agents.list;
            boardsAhead(agents.list);
            roomsAhead();
          }
          const jobs = linksOnto(this.jobs, event.boxes, "job");
          if (jobs.ids.length) {
            for (const id of jobs.ids) this.sinceHello?.touched.add(id);
            this.jobs = jobs.list;
            liveJobsAhead(this.jobs);
          }
          break;
        }
        case "status": {
          const { conversation: id, status } = event;
          this.sinceHello?.touched.add(id);
          // A split agent's DM status counts its comm thread too, so only its work thread's own status moves the agent's.
          const agent = this.agents.find(a => a.id === id || a.thread === id || (a.room === id && !a.comm?.length));
          if (!agent) {
            // A row's status goes onto the lists at the next frame, with the rows the events around it changed (`settleSoon`), and
            // `settle` then reads the live jobs ahead. Until 12-02 it built both lists at once and copied each of them once more to put
            // the status in: 31.6 whole-list copies a minute on a page of live :5184 that nobody touched, at 5,566 jobs and 7,880
            // conversations (~/work/p466-mac-memory/webkit, run p466wk-push). The thread he watches reads its status from the event
            // itself (`Timeline`), and what reads the lists outside a draw builds them first (`now`, `heldNow`).
            // test/channel/status-burst.spec.ts counts the lists made and times the status to the screen.
            const job = this.jobBurst.row(id, this.jobsById);
            const conversation = this.conversationBurst.row(id, this.conversationsById);
            const moved = (job !== undefined && job.status !== status) || (conversation !== undefined && conversation.status !== status);
            if (job && job.status !== status) this.jobBurst.put({ ...job, status }, this.jobsById);
            if (conversation && conversation.status !== status) this.conversationBurst.put({ ...conversation, status }, this.conversationsById);
            if (moved) this.settleSoon(true);
            boardsAhead(this.agents);
            break;
          }
          // An agent's status reads its jobs at once, so it goes onto the lists as the events before it left them.
          this.settle();
          this.agents = withStatus(this.agents, agent, agentStatusAfter(status, agent.id, this.jobs));
          const job = this.jobsById.get(id);
          if (job && job.status !== status) this.jobList.swap(job, { ...job, status });
          const conversation = this.conversationsById.get(id);
          if (conversation && conversation.status !== status) this.conversationList.swap(conversation, { ...conversation, status });
          boardsAhead(this.agents);
          if (this.jobsById.has(id)) liveJobsAhead(this.jobs);
          break;
        }
        case "for_you":
          this.forYouCount = event.count;
          break;
        default:
          break;
      }
      if (this.sinceHello?.touched.size) this.keepSoon();
    });
    live.start();
  }
}

const global = new Global();

/** The owner, this box and whether the server runs in fixture mode. */
export const me = {
  get value() {
    global.start();
    return global.me;
  },
};

/** The conversation and the side thread the page's address opens (`#/c/<id>?thread=<job>`), which a first cut of the lists carries. */
function openedThreads(): string[] {
  const route = /^#\/c\/([^?/]+)(?:\?(.*))?/.exec(location.hash);
  if (!route) return [];
  const thread = new URLSearchParams(route[2] ?? "").get("thread");
  return [decodeURIComponent(route[1]!), ...(thread && !/^p\d+$/.test(thread) ? [thread] : [])];
}

/** Solo threads, channels and DMs for the sidebar, live. */
export const sidebar = {
  get value() {
    global.start();
    return global.sidebar;
  },
  get ready() {
    global.start();
    return global.ready;
  },
};

/** Registered agents (`ag_<slug>`), newest first, live: the Agents cards and every agent picker. Archived ones come from `reads.allAgents()`. */
export const agents = {
  get list() {
    global.start();
    return global.agents;
  },
  byId(id: AgentId): AgentSummary | undefined {
    global.start();
    return global.agentsById.get(id);
  },
  /**
   * The conversation that opens for an agent: its DM room, from its summary or, before the page has it, from its id. Any other id (a root
   * thread no agent owns, a job) opens as itself.
   */
  room(id: AgentId): ConversationId {
    global.start();
    return global.agentsById.get(id)?.room ?? roomOf(id);
  },
  get ready() {
    global.start();
    return global.ready;
  },
};

/** The jobs the hello left out, read one at a time (older-jobs.svelte.ts). */
const olderJobs = new OlderJobs(api);

/**
 * Each job that works for a registered agent, newest first, live: every run that is not idle and each idle job changed in the last 72 h
 * (server/hello-lists.ts `helloJobs`). A job shows only inside its agent; archived ones come from `api.jobs({ archived: true })`. A view
 * that names one job reads an older one with `find`, `load` or `named`, and an agent's card counts its jobs from the agent's `jobCount`.
 */
export const jobs = {
  get list() {
    global.start();
    return global.now.jobs;
  },
  /** A job of the live list. */
  byId(id: AgentId): AgentSummary | undefined {
    global.start();
    return global.now.jobsById.get(id);
  },
  /** Any job by id: a row of the live list, else the server's row, read at the first ask and drawn when it comes. */
  find(id: string): AgentSummary | undefined {
    global.start();
    return global.now.jobsById.get(id) ?? olderJobs.row(id);
  },
  /** Any job by id, for a caller that waits on it. */
  async load(id: string): Promise<AgentSummary | undefined> {
    global.start();
    return global.now.jobsById.get(id) ?? olderJobs.load(id);
  },
  /** The newest job named `name`, of `agent` first when one is given: a row of the live list, else the server's. */
  async named(name: string, agent?: AgentId): Promise<AgentSummary | undefined> {
    global.start();
    const live = global.now.jobs.filter((job) => job.name === name);
    const own = agent ? live.find((job) => job.agent?.id === agent) : live[0];
    return own ?? (await olderJobs.named(name, agent)) ?? live[0];
  },
  /** The names of every job of `agent` that is not archived as the server listed them, read at the first ask; the live list adds new ones. */
  olderNames(agent: AgentId): readonly string[] | undefined {
    return olderJobs.namesOf(agent);
  },
  /** The jobs of one registered agent, nested ones included. */
  of(agent: AgentId): readonly AgentSummary[] {
    global.start();
    return global.now.jobsOf(agent);
  },
  /**
   * Whether the list holds every job the server lists: false before the hello and while a fresh page holds a hello's first cut (`restDue`),
   * so a count of jobs shows only once it is the server's.
   */
  get whole(): boolean {
    global.start();
    return global.ready && !global.restDue;
  },
};

/** The job conversations the hello left out, read one at a time (older-jobs.svelte.ts). */
const olderConversations = new OlderRows<ConversationSummary>((id) => api.conversation(id));

/**
 * Every DM, channel, Solo room and root chat, and the job rows the hello keeps: those of runs that are not idle and of idle jobs changed in
 * the last 72 h (server/hello-lists.ts `helloConversations`). A view that names one conversation that may be an older job reads it with `find`.
 */
export const conversations = {
  get list() {
    global.start();
    return global.now.conversations;
  },
  /** A row of the live list. */
  byId(id: ConversationId): ConversationSummary | undefined {
    global.start();
    return global.now.conversationsById.get(id);
  },
  /** Any conversation by id: a row of the live list, else the server's row, read at the first ask and drawn when it comes. */
  find(id: ConversationId): ConversationSummary | undefined {
    global.start();
    return global.now.conversationsById.get(id) ?? olderConversations.row(id);
  },
};

/** Whether the live socket is open. */
export const connection = {
  get connected() {
    return live.connected;
  },
};

/**
 * The last page each thread showed, kept so the next open shows it at once and reads it again behind, and the read a thread pill click
 * starts before the pane mounts. `warm` fills it before the first open: on 11-19 the owner, 197 ms from the box, waited 403 to 455 ms for
 * a room's first page and 648 ms for a thread's replies, each time with nothing on the screen. It keeps the newest `keep` pages: a job
 * page measured 434 KB on 11-03 (work/fast-thread/before.md), so the 60 timelines hold under 27 MB.
 *
 * Each kept page also goes to IndexedDB under the cache's `name` (page-db.ts), and `restore` brings them back on a page load, so the
 * room and the thread a reload opens show at once too. An open view's page is kept each time what it shows changes. A write started as the
 * page goes away never lands: on 11-20 every release reload of #sw-factory-build, which came while the owner was away and agents posted,
 * showed the page kept when he last switched away, and its read waited 400 to 590 ms to bring the newer posts (requests/2026-11-20.jsonl).
 */
class PageCache<Raw, Shown extends Paged> {
  private readonly shown = new Map<string, Shown>();
  /** What IndexedDB holds of each page, which writes a page only when it changed and then only what changed (page-store.ts). */
  private readonly store: PageStore<Shown>;
  /** `listed` marks a read ahead of a row a list shows, which a newer list may drop (`drop`). */
  private readonly reads = new Map<string, { read: Promise<Raw>; at: number; wait?: Wait; listed?: boolean }>();
  private readonly views = new Map<string, number>();
  /** The effect that keeps each open view's page as it changes, by key; it ends when the last view of the key closes. */
  private readonly keeping = new Map<string, () => void>();

  /**
   * `stored` gives a page as IndexedDB keeps it, and with none the pages live in memory only. A page `held` names stays when the cache is
   * full, and the oldest page it does not name goes instead.
   */
  constructor(readonly name: string, readonly keep: number, private readonly stored?: (page: Shown) => Shown, private readonly held: (key: string) => boolean = () => false) {
    this.store = new PageStore<Shown>(name, pageDb);
  }

  /** Takes the pages a page before this one kept, the oldest first; a page this one already holds stays. */
  restore(pages: readonly KeptPage[]): void {
    const mine = this.store.restore(pages);
    const extra = Math.max(0, mine.length - this.keep);
    for (const page of mine.slice(0, extra)) this.store.forget(page.key);
    const fresh = new Map(this.shown);
    this.shown.clear();
    for (const page of mine.slice(extra)) if (!fresh.has(page.key)) this.shown.set(page.key, page.value);
    for (const [key, value] of fresh) this.shown.set(key, value);
  }

  /** Starts the read now; the store that opens this thread next takes it instead of reading again. */
  prefetch(key: string, read: () => Promise<Raw>): void {
    const pending = read();
    pending.catch(() => undefined);
    this.reads.set(key, { read: pending, at: Date.now() });
  }

  /**
   * Reads a page nobody has opened yet and keeps it as the page to show, unless a view of it is open or a read of it is on its way.
   * Its calls are logged as ahead of any view, until a view takes the read while it runs and so waits on it. A `first` read is of what
   * the owner looks at now, which the lane sends before the rest (`Wait.first`). A `listed` one is of a row a list shows, which `drop`
   * may cancel, unless a read ahead that is not listed asked for the same page meanwhile.
   */
  warm(key: string, read: (wait: Wait) => Promise<Raw>, show: (raw: Raw) => Shown, opts: { first?: boolean; listed?: boolean } = {}): Promise<void> {
    const pending = this.reads.get(key);
    if (pending && !opts.listed) pending.listed = false;
    if (pending?.wait && opts.first) pending.wait.first = true;
    if (this.views.has(key) || pending) return Promise.resolve();
    const wait: Wait = opts.first ? { background: "ahead", first: true } : { background: "ahead" };
    const entry = { read: read(wait), at: Date.now(), wait, listed: opts.listed ?? false };
    this.reads.set(key, entry);
    return entry.read.then(raw => {
      if (wait.background && !this.views.has(key)) this.remember(key, show(raw));
    }, () => undefined).finally(() => {
      if (this.reads.get(key) === entry) this.reads.delete(key);
    });
  }

  /**
   * The prefetched or warming read, or a new one, with the `Wait` its line is logged by, which the view clears when the answer changed
   * what it showed. `wait` says what the view shows as it asks. A prefetched read counts for 2 s: the slowest click to pane mount measured
   * 817 ms on 11-03 (work/fast-thread/before.md), and an older one may miss changes made since. A read ahead still on its way counts
   * however long it waited, since its calls leave the lane and go out now if they had not (`takeOver`).
   */
  take(key: string, wait: Wait, read: () => Promise<Raw>): { read: Promise<Raw>; wait: Wait } {
    const prefetched = this.reads.get(key);
    this.reads.delete(key);
    if (!prefetched || (!prefetched.wait && Date.now() - prefetched.at >= 2_000)) return { read: read(), wait };
    // A read ahead a view takes over counts as that view's read: a wait, or a refresh behind the page it already shows.
    if (prefetched.wait?.background === "ahead" && wait.first) prefetched.wait.first = true;
    if (prefetched.wait) takeOver(prefetched.wait, wait.background);
    return { read: prefetched.read, wait: prefetched.wait ?? wait };
  }

  /** Drops a listed read ahead of the page that a newer list no longer shows, unless its calls went out (`dropAhead`). */
  drop(key: string): void {
    const entry = this.reads.get(key);
    if (entry?.listed && entry.wait?.background === "ahead") dropAhead(entry.wait);
  }

  last(key: string): Shown | undefined {
    return this.shown.get(key);
  }

  /** Every page the cache keeps now, by key. */
  pages(): IterableIterator<[string, Shown]> {
    return this.shown.entries();
  }

  has(key: string): boolean {
    return this.shown.has(key) || this.reads.has(key);
  }

  /**
   * A view of the page opened; while it is open the view keeps the page current, so `warm` leaves it alone. `showing` reads what the view
   * shows, or undefined when that is what it gave last time, and the page is kept each time it changes.
   */
  open(key: string, showing?: () => Shown | undefined): void {
    this.views.set(key, (this.views.get(key) ?? 0) + 1);
    if (!showing) return;
    this.keeping.get(key)?.();
    this.keeping.set(key, $effect.root(() => {
      $effect(() => {
        const value = showing();
        if (value !== undefined) this.remember(key, value);
      });
    }));
  }

  /** The view closed and leaves the page it showed. */
  close(key: string, value?: Shown): void {
    const left = (this.views.get(key) ?? 1) - 1;
    if (left > 0) this.views.set(key, left);
    else {
      this.views.delete(key);
      this.keeping.get(key)?.();
      this.keeping.delete(key);
    }
    if (value !== undefined) this.remember(key, value);
  }

  viewing(key: string): boolean {
    return this.views.has(key);
  }

  remember(key: string, value: Shown): void {
    this.shown.delete(key);
    this.shown.set(key, value);
    if (this.stored) this.store.save(key, this.stored(value));
    for (const oldest of this.shown.keys()) {
      if (this.shown.size <= this.keep) break;
      if (this.held(oldest)) continue;
      this.shown.delete(oldest);
      if (this.stored) this.store.forget(oldest);
    }
  }
}

type TimelineRead = { page: Awaited<ReturnType<typeof api.items>>; header: ConversationHeader };
/** `limit` is set on a short page read ahead (`JOB_PAGE`), so its open refreshes it at that size. */
type TimelineShown = { items: Item[]; older: string | undefined; header: ConversationHeader; limit?: number; focus?: string };
/**
 * The header reads on their way, by conversation, which a second reader joins (`headerInFlight`). On 11-28 each open of a walk's test room
 * read its header twice in the same millisecond, the timeline's read and the sidebar's test room check (work/p324-dup-reads/live/r4).
 */
const headerFlights = new Map<ConversationId, Promise<ConversationHeader>>();
function readHeader(id: ConversationId, wait?: Wait): Promise<ConversationHeader> {
  const read = api.header(id, wait);
  headerFlights.set(id, read);
  const done = () => void (headerFlights.get(id) === read && headerFlights.delete(id));
  read.then(done, done);
  return read;
}
/** The page's read of `id`'s header on its way, if one is. */
export const headerInFlight = (id: ConversationId): Promise<ConversationHeader> | undefined => headerFlights.get(id);
/**
 * The header of `id`'s timeline the page holds, if it holds one. On 11-28 each load of a walk's test room read its header again over HTTP
 * when the sidebar came with the socket's hello, 1.7 s after the timeline read it (work/p324-dup-reads/live/r5).
 */
export const heldHeader = (id: ConversationId): ConversationHeader | undefined => timelinePages.last(id)?.header;
const readTimeline = async (id: ConversationId, around?: string, wait?: Wait, limit?: number): Promise<TimelineRead> => {
  const [page, header] = await Promise.all([api.items(id, around ? { around } : limit ? { limit } : {}, wait), readHeader(id, wait)]);
  return { page, header };
};
/**
 * How many rooms (opened.ts `pickAhead`) and how many job pills of the open timeline are read ahead; the cache keeps both sets. On 12-02 his
 * sidebar held 44 rooms (27 channels, 17 DMs), and a week of his opens named under 20 rooms.
 */
const ROOMS_AHEAD = 60;
const JOBS_AHEAD = 20;
/**
 * The rooms the socket follows (`follow`) stay kept when job pages fill the cache, since their read ahead never reads one again until it
 * shows newer activity. On 11-23 a reload walk at a 200 ms round trip opened 12 work threads, whose jobs read ahead 101 job pages, and all
 * 9 channels it opened next waited 210 to 387 ms for a page the client had read and dropped (work/p215-opens).
 */
const timelinePages = new PageCache<TimelineRead, TimelineShown>("timeline", ROOMS_AHEAD + JOBS_AHEAD, page => page, key => followed.has(key));

/** A channel thread reply that shows only in its thread, not one also sent to the channel. */
const threadOnly = (item: Item): boolean => item.kind === "message" && !!item.threadRoot && !item.alsoInChannel;

/** A page's items as a timeline of `id` shows them: a channel without its thread-only replies, a DM's owner posts with their send line. */
/**
 * What a read's `fresh` items change on a screen that shows `shown`, or "" when nothing: `+id` for an item the screen lacks, `id:field+field`
 * for one it shows differently, and `-id` for each of `gone`, which the answer holds no more. The owner waited for a read that changes
 * the screen, and its timing line names the change (`Wait.why`).
 */
const changed = (shown: readonly Item[], fresh: readonly Item[], gone: Iterable<string> = []): string => {
  const old = new Map(shown.map(item => [item.id, item as Record<string, unknown>]));
  const parts = [...gone].map(id => `-${id}`);
  for (const item of fresh as readonly Record<string, unknown>[]) {
    const was = old.get(String(item.id));
    if (!was) parts.push(`+${String(item.id)}`);
    else if (JSON.stringify(was) !== JSON.stringify(item)) {
      const fields = Object.keys({ ...was, ...item }).filter(key => JSON.stringify(was[key]) !== JSON.stringify(item[key]));
      parts.push(`${String(item.id)}:${fields.join("+")}`);
    }
  }
  return parts.join(",").slice(0, 200);
};

const shownItems = (id: ConversationId, items: readonly Item[]): Item[] => {
  const visible = threaded(id) ? items.filter(item => !threadOnly(item)) : items;
  return merge([], isRoom(id) ? visible.map(roomPost) : visible, new Set());
};

type RepliesRead = Awaited<ReturnType<typeof api.replies>>;
type RepliesShown = { root: Item | null; items: Item[] };
/**
 * The page around one message, by conversation and message, for the search hits Cmd K lists: two pages of 20 hits. They stay in memory
 * only, since a page load lists no hit.
 */
const aroundPages = new PageCache<TimelineRead, TimelineShown>("around", 40);
const aroundKey = (id: ConversationId, message: string) => `${id}\u0000${message}`;
/**
 * How many threads of each room are read ahead, the newest first, and how many threads the cache keeps in all. With one cache of 20 for
 * every room, on 11-21 at 21:33 UTC the 18 threads of #sw-factory-build that its open read pushed out the threads of the room he opened
 * next, whose p34 then waited 208 ms (requests/2026-11-21.jsonl). The newest 20 threads of each of his 22 rooms came to 38 threads and
 * 224 KB of JSON that evening, 4.1 KB at the median, so 200 kept threads hold about 1 MB.
 */
const THREADS_AHEAD = 20;
const repliesPages = new PageCache<RepliesRead, RepliesShown>("replies", 200, page => page);

/**
 * Brings back the pages the last page load kept, before the first view mounts (main.ts), and then opens the socket with the page's lists
 * listening, so its first hello names the kept pages and reaches them (live.svelte.ts `on`).
 */
export async function restorePages(): Promise<void> {
  // The kept hello lists only name what the socket's first open holds; no view draws from them. They are every job and conversation, 10.1 MB
  // of JSON on live on 12-04 and about 1 MB more each day, against 2.2 MB for every other kept page. Read with the pages, they held the mount
  // until the biggest read ended; now the mount waits only for the pages, and the socket opens once the lists are in (`Global.start`).
  global.openAfter(pageDb.all([HELLO_BUCKET_CACHE, OLD_RECORD]).then(lists => global.restoreLists(lists)));
  const pages = await pageDb.all([timelinePages.name, patchCache(timelinePages.name), repliesPages.name, patchCache(repliesPages.name), KEPT_CACHE, OPENED_CACHE]);
  restoreOpened(pages);
  timelinePages.restore(pages);
  repliesPages.restore(pages);
  restoreKept(pages);
  global.start();
}
const repliesKey = (channel: ConversationId, root: string) => `${channel}\u0000${root}`;

/** The kept pages of channels, DMs and Solo rooms and of their threads, which Cmd K matches before the server answers (pages/search/kept-index.ts). */
export function* keptRoomPages(): Generator<{ conversation: ConversationId; items: readonly Item[]; root?: Item | null }> {
  for (const [key, page] of timelinePages.pages()) if (threaded(key)) yield { conversation: key, items: page.items };
  for (const [key, page] of repliesPages.pages()) yield { conversation: key.slice(0, key.indexOf("\u0000")), items: page.items, root: page.root };
}

/**
 * Starts reading a side thread on the click that opens it, so the read runs while the router, the side panel and the pane mount: a
 * channel post's replies with `channel`, else the job's or thread's newest page and header.
 */
export function prefetchThread(channel: ConversationId | null, key: string, root?: Item): void {
  if (channel) {
    const thread = repliesKey(channel, key);
    if (repliesPages.has(thread)) return;
    // A post with no replies yet opens its thread with the root alone, which is all its read would bring: on 11-21 his first replies to
    // three posts each waited one round trip, 207 to 216 ms, for an empty thread (requests/2026-11-21.jsonl).
    if (root?.kind === "message" && !root.thread?.replies) repliesPages.remember(thread, { root, items: [] });
    else repliesPages.prefetch(thread, () => api.replies(channel, key));
  } else if (!timelinePages.has(key)) timelinePages.prefetch(key, () => readTimeline(key));
}

/**
 * Reads a conversation's newest page ahead and keeps it as the page to show; `limit` is the page size, the server's own when absent, and
 * `opts` say whether the owner looks at it now (`PageCache.warm`).
 */
const warmTimeline = (limit?: number, opts: { first?: boolean; listed?: boolean } = {}) => ({ id }: Ahead): Promise<void> => {
  const arrived: Arrived[] = [];
  return timelinePages.warm(id, wait => {
    const left = performance.now();
    arrivedAhead.set(id, arrived);
    return readTimeline(id, undefined, wait, limit).then(read => (readWhileFollowed(id, left), read));
  },
    ({ page, header }) => {
      sawHeader(header);
      const items = arrived.reduce((held, event) => merge(held, shownItems(id, event.items), new Set(), event.removed), shownItems(id, page.items));
      return { items, older: page.older, header, ...(limit ? { limit } : {}) };
    }, opts).finally(() => void (arrivedAhead.get(id) === arrived && arrivedAhead.delete(id)));
};
const viewingTimeline = (id: string): boolean => timelinePages.viewing(id);
/**
 * The ones a read ahead can ask for: not a thread or a job on an away box, whose every read answers 503 until the box is back. On 11-29
 * each page load read the work thread and the job of 5180 designer on the sleeping Mac and logged those 503s to the console.
 */
const awayBoxOf = (id: ConversationId): AwayBox | undefined => global.awayBox(id.split(":")[0]!);
const reachable = <T extends { id: ConversationId }>(list: readonly T[]): T[] => list.filter(item => !awayBoxOf(item.id));

/** A panel to keep read: the reads it shows when it opens (`reads` in client.ts). */
type PanelAhead = Ahead & { reads: Read<unknown>[] };
/** One read of a panel, queued by its path with its panel's activity. */
type KeptAhead = Ahead & { read: Read<unknown> };
const panelQueues = new Map<string, ReadAhead<KeptAhead>>();

/**
 * Keeps the panels of one screen read ahead, the first one first, each read kept in kept.svelte.ts; `screen` names the list, and a new
 * list replaces the last one of that screen. Each read is queued on its own, since its kept answer says when it may be read again
 * (`Kept.ahead`) and a panel's reads leave the lane at different times: a read held then goes again alone once its hold ends.
 */
export function panelsAhead(screen: string, list: PanelAhead[]): void {
  let queue = panelQueues.get(screen);
  if (!queue) {
    queue = new ReadAhead<KeptAhead>(({ read }) => kept(read).ahead(), () => false, path => readOnce(path));
    panelQueues.set(screen, queue);
  }
  queue.want(list.flatMap(({ reads, ...panel }) => reads.map(read => {
    panelReads.set(read.path, read);
    return { ...panel, id: read.path, read };
  })));
}
/** Each panel read a queue was given, by path, for `readOnce`. */
const panelReads = new Map<string, Read<unknown>>();
/**
 * A panel read no event keeps current is read ahead once a page, and again only when its panel opens (kept.svelte.ts `Kept.open`) or the
 * socket came back (`Kept.missed`). Until 12-03 each was read again `READ_AGAIN_MS` after its agent's newest activity moved: on live
 * release-4d8b1ea a page re-read the check-in and jobs panels of the 7 agents at rest every 99 to 101 s, 597 of its 832 calls in 27 min,
 * and contact finder's check-in came back the same 581 bytes 47 times (~/work/p466-mac-memory/webkit/ahead/alloc2/read-ahead-by-room.md).
 * A `live` read (the board and the duties) stays current from the socket's events, and `Kept.ahead` reads nothing while it is.
 */
const readOnce = (path: string): boolean => {
  const read = panelReads.get(path);
  return !!read && !read.live && kept(read).readThisPage;
};

/**
 * What a chat's board shows when it opens: the board and the duties, which every room of the chat also reads for its board id chips, then
 * the check-in and the jobs. On 11-20 the four were 47 KB, and 142, 54, 0.1 and 55 KB before brotli, for ag_vent, the largest of 8 agents.
 */
export const boardReads = (chat: string): Read<unknown>[] => [reads.board(chat), reads.duties(chat), reads.checkIn(chat), reads.chatAgents(chat)];
/** As many chats as kept.svelte.ts holds the four reads of beside the Agents page's own (its `KEEP` says how they add up). */
const BOARDS_AHEAD = 20;
/** The home chats of the channels whose headers the page read, which no agent's summary names. */
const homeChats = new Set<string>();

/** A header the page read: a channel's names its home chat, whose board the channel's board pane shows. */
function sawHeader(header: ConversationHeader): void {
  if (!header.homeChat || homeChats.has(header.homeChat)) return;
  homeChats.add(header.homeChat);
  boardsAhead();
}

/** The chats whose boards `boardsAhead` last asked for, as a sorted list. */
let boardsAsked = "";
/**
 * Every registered agent's board panel and each channel's home chat's, the agent that worked last first. The list goes to the queue only
 * when its chats change: an agent's activity alone reads nothing again (`readOnce`), and on 12-02 a page that rebuilt it at each agent's
 * status made 195 copies of it a minute.
 */
function boardsAhead(agents: readonly AgentSummary[] = global.agents): void {
  const chats = agents.filter(agent => agent.kind === "chat" && !agent.archived).sort((a, b) => b.updatedAt - a.updatedAt)
    .map(agent => ({ id: agent.id, at: agent.updatedAt, status: agent.status }));
  const homes = [...homeChats].filter(chat => !chats.some(agent => agent.id === chat)).map((chat): Ahead => ({ id: chat, at: 0, status: "idle" }));
  const wanted = [...chats, ...homes].slice(0, BOARDS_AHEAD);
  const asked = wanted.map(chat => chat.id).sort().join(" ");
  if (asked === boardsAsked) return;
  boardsAsked = asked;
  panelsAhead("boards", wanted.map(chat => ({ ...chat, reads: boardReads(chat.id) })));
}

/**
 * The rooms he is likely to open (opened.ts `pickAhead`): unread ones, the ones he opened in the last week, which may be work threads or
 * jobs, starred ones and the sidebar rows that came on the screen. Every other room reads at its first open.
 */
const rooms = new ReadAhead(warmTimeline(), viewingTimeline, id => current.has(id));
/** The sidebar rows that came on the screen since the page loaded (`sidebarRowShown`). */
const rowsShown = new Set<ConversationId>();
/** Whether the rooms read ahead name a job or work thread, whose activity the jobs and agents lists carry (`liveJobsAhead`). */
let aheadJobs = false;
function roomsAhead(sidebar: Sidebar | null = global.sidebar): void {
  // Before the socket's hello a read could not be kept current (`readWhileFollowed`), and the hello reads ahead itself.
  if (!sidebar || !live.greeted) return;
  const rows = new Map([...sidebar.solo, ...sidebar.channels, ...sidebar.dms].map(room => [room.id, room]));
  const ahead = (id: ConversationId): Ahead | undefined => {
    const room = rows.get(id) ?? global.conversationsById.get(id);
    if (room) return { id, at: room.lastActivityAt, status: room.status };
    const job = global.jobsById.get(id) ?? global.agents.find(agent => agent.thread === id);
    return job && !job.archived ? { id, at: job.updatedAt, status: job.status } : undefined;
  };
  const wanted = reachable(pickAhead([...rows.values()], openedRooms(), rowsShown, ROOMS_AHEAD).flatMap(id => ahead(id) ?? []));
  aheadJobs = wanted.some(room => !rows.has(room.id));
  rooms.want(wanted);
  follow("rooms", wanted.map(room => room.id));
}

let aheadSoon = false;
/** Runs `roomsAhead` once after this task, outside any draw, for all the rows that came on the screen in one frame or a view's open. */
function roomsAheadSoon(): void {
  if (aheadSoon) return;
  aheadSoon = true;
  queueMicrotask(() => {
    aheadSoon = false;
    roomsAhead();
  });
}
/** A sidebar row came on the screen (MessagesSidebar.svelte): its room reads ahead from now on. */
export function sidebarRowShown(id: ConversationId): void {
  if (rowsShown.has(id)) return;
  rowsShown.add(id);
  roomsAheadSoon();
}

/**
 * The sidebar rooms and work threads read ahead, each watched on the socket for as long as it is in that list, so the page kept for each
 * one and for each kept thread of a channel takes every post and reply as it lands, and an open shows them in the first frame. On 11-20 the owner's opens
 * of rooms that got posts after the page last read them waited one round trip, 197 to 259 ms, for those posts (requests/2026-11-20.jsonl):
 * a room an agent works in is not read ahead again until it goes idle. A watch also brings the posts after the newest one the kept page
 * holds, so a page load catches up a kept room before it opens.
 */
const followed = new Map<ConversationId, () => void>();
let following = false;
/**
 * The followed rooms and jobs whose kept page the socket has kept current since its last read: the read left while the room was followed
 * and the socket open, and the socket has not opened again since. Such a page is not read ahead again, and its open reads only its header,
 * over the socket. In a live walk at a 200 ms round trip on 11-28 the page read agent factory's work thread every 100 s and each room it
 * opened again, 4 to 6 times in 3 min, while the socket brought every post (work/p324-dup-reads/live/r3).
 */
const current = new Set<ConversationId>();
/** Marks `id` current when its read, which left at `left` (`performance.now()`), answered. */
function readWhileFollowed(id: ConversationId, left: number): void {
  if (followed.has(id) && live.openedAt <= left && live.connected) current.add(id);
}
/** What each list wants followed, by list name; a new list of one name replaces its last one. */
const followLists = new Map<string, readonly ConversationId[]>();

function follow(list: string, ids: readonly ConversationId[]): void {
  followLists.set(list, ids);
  if (!following) {
    following = true;
    live.on(event => (event.type === "items" && followed.has(event.conversation) ? keepArrived(event.conversation, event.items, event.removed ?? []) : undefined));
    // Events sent while the socket was down are lost, so a page kept before a reopen is read again.
    live.onOpen(() => current.clear());
  }
  const wanted = new Set([...followLists.values()].flat());
  for (const [id, stop] of followed) {
    if (wanted.has(id)) continue;
    stop();
    followed.delete(id);
    current.delete(id);
  }
  for (const id of wanted) if (!followed.has(id)) followed.set(id, live.watch(id, () => timelinePages.last(id)?.items.findLast(item => !isPending(item))?.id));
}

type Arrived = { items: readonly Item[]; removed: readonly string[] };
/**
 * What the socket brought for a room while a read ahead of it was on its way, the oldest first. The server may have built the read's answer
 * before those posts, and the answer replaces the kept page, so they go into it (`warmTimeline`). Without that the post was gone from a
 * room the socket keeps current, whose open reads nothing: on 11-30 a forward into Vent's DM that landed during the DM's read ahead never
 * showed there (~/work/send-scroll-red/runs/folder-channel-3.log, forced in test/channel/forward.spec.ts).
 */
const arrivedAhead = new Map<ConversationId, Arrived[]>();

/** Puts posts and replies the socket brought into the pages kept for a room and its threads that no view shows now. */
function keepArrived(id: ConversationId, items: readonly Item[], removed: readonly string[]): void {
  arrivedAhead.get(id)?.push({ items, removed });
  const page = timelinePages.viewing(id) ? undefined : timelinePages.last(id);
  if (page) timelinePages.remember(id, { ...page, items: merge(page.items, shownItems(id, items), new Set(), removed) });
  if (!threaded(id)) return;
  for (const item of items) {
    if (item.kind !== "message") continue;
    const key = repliesKey(id, item.threadRoot ?? item.id);
    const thread = repliesPages.viewing(key) ? undefined : repliesPages.last(key);
    if (!thread) continue;
    const shown = threadPost(id, item);
    repliesPages.remember(key, item.threadRoot ? { ...thread, items: merge(thread.items, [shown], new Set()) } : { ...thread, root: shown });
  }
}

/** Keeps the first page a create call sent with a new room or agent DM (`OpenedPage`), so its first open shows it with no read in front. */
export function keepOpened(id: ConversationId, opened: OpenedPage | undefined): void {
  if (opened) timelinePages.remember(id, { items: shownItems(id, opened.page.items), older: opened.page.older, header: opened.header });
}

/**
 * What the Cmd K palette lists, which the owner is about to pick one of: each conversation and each message hit the page holds no page
 * of is read now, a hit as the page around its message. The lane sends them before the sidebar's reads, the top row first, and a new list
 * drops the queued reads of the rows it no longer shows. On 11-20 a 200 ms walk waited 231 ms for a room picked there that
 * the sidebar's read ahead had not reached (work/p107-opens), and a hit's page around its message was never kept, so every hit waited
 * one round trip. The server's page of 40 entries was 8.1 to 16.9 KB as brotli for three jobs that day, so a list of 20 hits reads
 * under 340 KB.
 */
let listedPages: { pages: PageCache<TimelineRead, TimelineShown>; key: string }[] = [];
export function listedAhead(listed: readonly { conversation: ConversationId; messageId?: string }[]): void {
  const next = listed.map(({ conversation: id, messageId }) =>
    (messageId ? { pages: aroundPages, key: aroundKey(id, messageId) } : { pages: timelinePages, key: id }));
  for (const old of listedPages) if (!next.some(row => row.pages === old.pages && row.key === old.key)) old.pages.drop(old.key);
  listedPages = next;
  for (const { conversation: id, messageId } of reachable(listed.map(row => ({ ...row, id: row.conversation })))) {
    if (!messageId) {
      if (!timelinePages.has(id)) void warmTimeline(undefined, { first: true, listed: true })({ id, at: 0, status: "idle" });
    } else if (!aroundPages.has(aroundKey(id, messageId))) {
      void aroundPages.warm(aroundKey(id, messageId), wait => readTimeline(id, messageId, wait),
        ({ page, header }) => ({ items: shownItems(id, page.items), older: page.older, header, ...(page.focus ? { focus: page.focus } : {}) }),
        { first: true, listed: true });
    }
  }
}

/**
 * The jobs whose pills the open timeline shows, the newest `JOBS_AHEAD` first, each as a short page of its newest 10 entries. On 11-20
 * that page was 2.1 to 5.4 KB as brotli for three jobs, where the server's own page of 40 entries was 8.1 to 16.9 KB. A pill's open
 * shows the short page and refreshes it at the same size; the entries above it load when the owner scrolls up.
 */
const JOB_PAGE = 10;
const jobPills = new ReadAhead(warmTimeline(JOB_PAGE, { first: true }), viewingTimeline);
/**
 * The job pills on the screen now (`jobShown`), which `jobsAhead` reads ahead. Only a pill he can see is one he can click next: on 11-28 a
 * pick into agent factory's work thread read the pages of all its 20 newest pills (work/p324-dup-reads).
 */
const shownJobs = new Map<ConversationId, Ahead>();
const jobsWanted = () => jobPills.want(reachable([...shownJobs.values()].sort((a, b) => b.at - a.at).slice(0, JOBS_AHEAD)));
/** A job pill came onto the screen or left it (ThreadPill.svelte `onshown`). */
export function jobShown(job: { conversation: ConversationId; lastAt: number; status: RunStatus }, shown: boolean): void {
  if (shown) shownJobs.set(job.conversation, { id: job.conversation, at: job.lastAt, status: job.status });
  else shownJobs.delete(job.conversation);
  jobsWanted();
}
function jobsAhead(items: readonly Item[]): void {
  // A pill on the screen takes its job's newest activity from the page's items.
  for (const item of items) for (const job of item.kind === "turn" ? item.jobs : item.kind === "message" ? item.jobs ?? [] : []) {
    if (shownJobs.has(job.conversation)) shownJobs.set(job.conversation, { id: job.conversation, at: job.lastAt, status: job.status });
  }
  jobsWanted();
}

/**
 * The jobs list changed: a job or work thread he opened this week reads ahead with its newest activity. With none such the pick is left
 * alone, since a job's change moves no sidebar row: on 12-02 a page that ran the pick at every list change made 297 of its Maps a minute.
 */
function liveJobsAhead(_list: readonly AgentSummary[]): void {
  if (aheadJobs) roomsAhead();
}

/** The seq of the newest thread reply that the root posts among `items` show in their pills, or -1 when they show none. */
export const newestReply = (items: readonly Item[]): number =>
  items.reduce((max, item) => (item.kind === "message" && item.thread?.lastSeq !== undefined ? Math.max(max, item.thread.lastSeq) : max), -1);

/** A channel root post's thread as its pill shows it; a change means the kept replies are old. */
const threadMark = (item: Item): string | undefined => (item.kind === "message" && item.thread?.replies ? `${item.thread.replies}:${item.thread.lastAt}` : undefined);
const warmedThreads = new Map<string, string>();

/**
 * Reads the replies of each thread a channel page shows, so its pill opens with the replies on the screen. The reads go out together, for the
 * newest threads the cache keeps: the replies handler took 1.2 ms on 11-19, and on one HTTP/2 connection they share the round trip.
 */
function warmReplies(channel: ConversationId, items: readonly Item[]): void {
  const threads = items.filter(item => threadMark(item) !== undefined).slice(-THREADS_AHEAD);
  for (const item of threads) {
    const mark = threadMark(item)!;
    const key = repliesKey(channel, item.id);
    if (warmedThreads.get(key) === mark || repliesPages.viewing(key)) continue;
    warmedThreads.set(key, mark);
    const shown = (one: Item) => threadPost(channel, one);
    void repliesPages.warm(key, wait => api.replies(channel, item.id, wait), page => ({ root: shown(page.root), items: merge([], page.items.map(shown), new Set()) }), { first: true });
  }
}

/**
 * The posts the owner marked unread, keyed by room, or by `<room>:<root>` for a thread reply, whose mark leaves the channel read. While a
 * room is here its open view draws the New line over that post and posts no /read of its own, as in Slack, until he scrolls back to the
 * bottom or opens the room again. The server's summaries keep it in step (`syncMarked`): its 9:00 reminder puts a room back, and a reply,
 * a reaction or Mark complete in any tab takes it out.
 */
export const markedUnread = new SvelteMap<string, string>();
/** The marks on their way to the server, which a summary from before the mark must not undo. */
const marking = new Set<string>();

export const threadMarkKey = (room: ConversationId, root: string): string => `${room}:${root}`;

/** Mark unread (server/keep-unread.ts): the room reads unread from `post` in every tab and the app, and the post stays in Later's Keep unread stack. */
export async function markUnread(room: ConversationId, post: string, threadRoot?: string): Promise<void> {
  const key = threadRoot ? threadMarkKey(room, threadRoot) : room;
  markedUnread.set(key, post);
  marking.add(key);
  try {
    await api.markUnread(room, post);
  } catch (error) {
    if (markedUnread.get(key) === post) markedUnread.delete(key);
    throw error;
  } finally {
    marking.delete(key);
  }
}

/** Keeps the room marks in step with the server's summaries, so a mark set or cleared elsewhere shows in this tab. */
function syncMarked(sidebar: Sidebar): void {
  for (const row of [...sidebar.solo, ...sidebar.channels, ...sidebar.dms]) syncMark(row);
}

/** One room's mark as its summary says, from the sidebar or from the room's own header, which also covers rooms the sidebar leaves out. */
function syncMark(row: Pick<ConversationSummary, "id" | "unreadFrom">): void {
  if (marking.has(row.id)) return;
  if (row.unreadFrom) {
    if (markedUnread.get(row.id) !== row.unreadFrom) markedUnread.set(row.id, row.unreadFrom);
  } else if (markedUnread.has(row.id)) markedUnread.delete(row.id);
}

/** One conversation's timeline: the newest page, older pages on demand, live upserts, status, send and Stop. Nothing streams. */
export class Timeline {
  /** Raw state: each change replaces the list, and a job page measured 434 KB on 11-03, too big to proxy deeply. */
  items = $state.raw<Item[]>([]);
  older = $state<string | undefined>(undefined);
  header = $state.raw<ConversationHeader | null>(null);
  status = $state<RunStatus>("idle");
  /** While the run waits for a working slot: its place in pi-pool's turn queue ("queued, 3 of 7"); null once it works. */
  queue = $state<TurnPlace | null>(null);
  /** The agents whose turn for this room waits for a model account, each since when; the room's waiting line counts the minutes. */
  waits = $state.raw<WaitingAgent[]>([]);
  loading = $state(true);
  loadingOlder = $state(false);
  error = $state<string | null>(null);
  /**
   * The away box that holds this thread or job, if one does. The view asks that box for nothing: it shows its kept page, and `followBox`
   * reads the thread once the box is back.
   */
  get awayBox(): AwayBox | null {
    return awayBoxOf(this.id) ?? null;
  }
  private boxWasAway = false;
  private opened: { around?: string; root?: string } = {};
  /** With `around`: the item that holds the asked message, to scroll to. */
  focus = $state<string | undefined>(undefined);
  private stopWatch: (() => void) | undefined;
  private stopListen: (() => void) | undefined;
  private stopOpen: (() => void) | undefined;
  private stopSettled: (() => void) | undefined;
  readonly isChannel: boolean;
  readonly isRoom: boolean;
  private readonly sends: Sends;
  /** The newest delivery time seen per DM owner post, so a send answer that lands after a newer live update cannot roll it back. */
  private readonly deliveredAt = new Map<string, number>();
  /** The newest item when the page last posted /read. */
  private marked: Item | undefined;
  /** The newest thread reply's seq when the page last posted /read. */
  private markedReply = -1;
  /** The first post after the read point this view opened at, which the New line marks, as Slack's does, for as long as the view is open. */
  openedUnread = $state<string | undefined>(undefined);
  /** Ends when the view's own read of the room lands, so the first /read cannot move the read point before the view saw where it was. */
  private readonly loaded: Promise<void>;
  /** The post marked unread when the view opened, which its first read clears, as opening a room in Slack does; a mark after that holds. */
  private openedFrom: string | undefined;

  /** `root` is the thread the address opens beside `around`, whose root the room's kept page may hold when the reply is not in it. */
  constructor(readonly id: ConversationId, opts: { around?: string; root?: string } = {}) {
    this.isChannel = id.startsWith("ch_");
    this.isRoom = isRoom(id);
    this.sends = new Sends(id, () => this.items, items => (this.items = items));
    this.stopListen = live.on(event => {
      if (event.type === "items" && event.conversation === id) {
        this.upsert(event.items, event.removed);
        // A channel's or Solo room's event names its count of open threads after the change, which the header's Open threads button shows.
        if (event.openThreads !== undefined && this.header && this.header.openThreads !== event.openThreads) this.header = { ...this.header, openThreads: event.openThreads };
      } else if (event.type === "status" && event.conversation === id) this.status = event.status;
      else if (event.type === "queue" && event.conversation === id) this.queue = event.place;
      else if (event.type === "waits" && event.conversation === id) this.waits = event.waits;
      else if (event.type === "room" && event.room.id === id) void this.refreshHeader();
      else if (event.type === "agent" || event.type === "hello" || event.type === "list_part") this.followBox();
      if (event.type === "hello") this.settle();
    });
    this.stopOpen = live.onOpen(() => this.missed());
    // A job row that says the box is back may wait in a burst when its event comes, so the lists' next build asks again.
    this.stopSettled = global.onSettled(() => this.followBox());
    timelinePages.open(id, () => this.showing());
    if (noteOpened(id)) roomsAheadSoon();
    this.openedFrom = markedUnread.get(id);
    this.opened = opts;
    this.boxWasAway = !!this.awayBox;
    this.loaded = this.load(opts.around, opts.root);
    for (const id of this.sends.restore()) this.retrySend(id);
  }

  /** Reads the thread when its box's link came back, after the lists took the event that says so (the lists listen first). */
  private followBox(): void {
    const away = !!this.awayBox;
    const back = this.boxWasAway && !away;
    this.boxWasAway = away;
    if (!back) return;
    this.stopWatch?.();
    this.stopWatch = undefined;
    this.error = null;
    this.loading = !this.items.length;
    void this.load(this.opened.around, this.opened.root);
  }

  private around: string | undefined;
  /** The size of the short page this view opened from, kept with the page it leaves. */
  private limit: number | undefined;

  /**
   * The message an address names that the room's kept newest page holds, `around` or else the thread's `root`. On 11-23 his open of a
   * Later row at a reply in a room the page had read 10 min before waited a round trip for the page around it (work/p278-thread-open).
   */
  private keptAround(around: string, root: string | undefined): string | undefined {
    if (aroundPages.last(aroundKey(this.id, around))) return undefined;
    const items = timelinePages.last(this.id)?.items;
    return [around, root].find(id => id !== undefined && !!items?.some(item => item.id === id));
  }

  private async load(named?: string, root?: string): Promise<void> {
    // A message the kept newest page holds opens that page at it, and its refresh reads the newest page behind it.
    const held = named ? this.keptAround(named, root) : undefined;
    const around = held ? undefined : named;
    this.around = around;
    const pages = around ? aroundPages : timelinePages;
    const key = around ? aroundKey(this.id, around) : this.id;
    const last = pages.last(key);
    if (last) {
      this.focus = held ?? last.focus;
      this.header = last.header;
      this.status = last.header.summary.status;
      this.items = last.items;
      this.older = last.older;
      this.loading = false;
    }
    if (this.awayBox) {
      this.loading = false;
      return;
    }
    try {
      // With the kept page on the screen, this read is a refresh behind it, unless it changes what the screen shows.
      const asked: Wait = last ? { background: "shown", first: true } : {};
      this.limit = last?.limit;
      this.headerAt = performance.now();
      // A followed page the socket kept current reads only its header, over the socket, named by the tag of the kept one.
      // Before the socket's hello the socket answers behind it, so the open reads over HTTP at once (live.svelte.ts `greeted`).
      if (last && !around && current.has(this.id) && live.greeted && (await this.openKept(last))) return;
      const left = performance.now();
      const taken = pages.take(key, asked, () => readTimeline(this.id, around, asked, last?.limit));
      // The threads and jobs of the kept page queue now, behind this read, not one round trip later when its refresh lands.
      if (last && threaded(this.id)) warmReplies(this.id, last.items);
      if (last && !this.isChannel) jobsAhead(last.items);
      const { wait } = taken;
      const { page, header } = await taken.read;
      const readSeq = header.readSeq;
      if (readSeq !== undefined) this.openedUnread = page.items.find(i => i.kind === "message" && !i.threadRoot && (i.seq ?? 0) > readSeq)?.id;
      this.header = header;
      this.headerMark = wait.events;
      syncMark(header.summary);
      sawHeader(header);
      this.status = header.summary.status;
      this.queue = header.queue ?? null;
      this.waits = header.waits ?? [];
      // The kept page may hold more than the read's page: the posts the socket brought since, or older pages he scrolled up to. Only an item
      // inside the read's page that the read lacks is gone, and the older ones stay with the kept page's cursor. On 11-21 every open of
      // dm_agent-factory after its agent posted counted its oldest kept post as gone and waited a round trip (work/p157-opens).
      let older = page.older;
      if (last) {
        const kept = new Set(page.items.map(item => item.id));
        const oldest = page.items[0];
        const joined = last.items.some(item => kept.has(item.id));
        const above = (item: Item) => !!page.older && !!oldest && joined && byTime(item, oldest) < 0;
        const gone = new Set(last.items.filter(item => !kept.has(item.id) && !above(item)).map(item => item.id));
        if (last.items.some(above)) older = last.older;
        const why = changed(this.items, shownItems(this.id, page.items), gone);
        if (why) {
          wait.background = undefined;
          wait.why = why;
        }
        this.items = this.items.filter(item => !gone.has(item.id));
      }
      this.upsert(page.items);
      this.older = older;
      this.focus = held ?? page.focus;
      if (!around) readWhileFollowed(this.id, left);
      this.stopWatch = live.watch(this.id, () => this.items.findLast(i => !isPending(i))?.id);
    } catch (error) {
      this.error = message(error);
    } finally {
      this.loading = false;
    }
  }

  /**
   * Opens a kept page the socket kept current: its posts are all there, so only the header is read, over the socket, which answers no body
   * when the kept header is the server's (shared/answer-tag.ts). False when no socket answers, and the open reads as before.
   */
  private async openKept(last: TimelineShown): Promise<boolean> {
    const answer = await live.read(`/api/c/${encodeURIComponent(this.id)}`, answerTag(last.header)).catch(() => undefined);
    if (answer === undefined) return false;
    const header = answer === UNCHANGED ? last.header : (answer as ConversationHeader);
    const readSeq = header.readSeq;
    if (readSeq !== undefined) this.openedUnread = this.items.find(i => i.kind === "message" && !i.threadRoot && (i.seq ?? 0) > readSeq)?.id;
    this.header = header;
    syncMark(header.summary);
    sawHeader(header);
    this.status = header.summary.status;
    this.queue = header.queue ?? null;
    this.waits = header.waits ?? [];
    if (threaded(this.id)) warmReplies(this.id, this.items);
    if (!this.isChannel) jobsAhead(this.items);
    this.stopWatch = live.watch(this.id, () => this.items.findLast(i => !isPending(i))?.id);
    return true;
  }

  /** When the view last read its header (`performance.now()`), so a hello after that read finds nothing missed. */
  private headerAt = -Infinity;

  /**
   * The socket opened again and may have missed this view's events: a rename, which only the header shows, or a post in a room whose view
   * held none, since the watch names the newest post held and the server sends only what came after it. In the wake walk on 11-22
   * (scripts/wake-walk.mjs) a renamed room kept its old name after a reconnect, and a message sent to an empty room never showed. Both
   * reads go over the socket, whose connection is new, and over HTTP when it fails.
   */
  private missed(): void {
    if (this.loading || this.headerAt >= live.openedAt) return;
    // The page's first socket says in its hello whether the header's answer missed an event (`settle`).
    if (live.opens === 1) this.unsettled = true;
    else this.readHeaderAgain();
    if (this.around || this.awayBox || this.items.some(item => !isPending(item))) return;
    const items = () => api.items(this.id, {}, { background: "shown" });
    live.read(`/api/c/${encodeURIComponent(this.id)}/items`).then(page => page as Awaited<ReturnType<typeof api.items>>, items).then(page => this.upsert(page.items), () => undefined);
  }

  /** The server's count of sent events as it began the header this view read over HTTP (`Wait.events`); unset for one the socket brought. */
  private headerMark: string | undefined;
  /** From the first socket's open until its hello settles whether the header is read again. */
  private unsettled = false;

  /**
   * The first socket's hello came: once the view's own read landed, the header stays as it is when the server sent no `room` event since
   * it began the header's answer (live.svelte.ts `holds`), and is read again when it did. A `room` event is the one this view reads its
   * header again for, and a watch brings the status and the queue place at its start. Until 11-29 each load read the open room's header
   * over HTTP and again over the socket with its tag, about 240 ms later (~/work/p431-lists-twice/summary.md).
   */
  private settle(): void {
    if (!this.unsettled) return;
    this.unsettled = false;
    void this.loaded.then(() => {
      if (this.headerAt < live.openedAt && !live.holds(this.headerMark, ["room"])) this.readHeaderAgain();
    });
  }

  /** Reads the header over the socket, whose connection is new, and over HTTP when that fails. */
  private readHeaderAgain(): void {
    this.headerAt = performance.now();
    // With the kept header's tag an unchanged header comes back with no body: each load at a 200 ms round trip on 11-28 read the open room's
    // header again when the socket opened (work/p324-dup-reads/live/r4).
    const kept = this.header;
    live.read(`/api/c/${encodeURIComponent(this.id)}`, kept ? answerTag(kept) : undefined).then(
      header => (header === UNCHANGED ? undefined : this.showHeader(header as ConversationHeader)),
      () => this.refreshHeader({ background: "shown" }),
    );
  }

  private showHeader(header: ConversationHeader, mark?: string): void {
    this.header = header;
    this.headerMark = mark;
    syncMark(header.summary);
  }

  /** Reads the header again, after a room's name, agenda, members or closed state changed. */
  async refreshHeader(wait: Wait = {}): Promise<void> {
    this.headerAt = performance.now();
    try {
      this.showHeader(await readHeader(this.id, wait), wait.events);
    } catch (error) {
      this.error = message(error);
    }
  }

  /**
   * Stores his choice to see only the room's open threads (the header's Open threads button): on the header this view and the kept page
   * hold, so the room's next open starts as he left it, and on the server, for every browser and the Mac app.
   */
  openOnly(on: boolean): Promise<unknown> {
    if (this.header) {
      const { openOnly: _was, ...rest } = this.header;
      this.header = on ? { ...rest, openOnly: true } : rest;
    }
    return api.setPrefs(this.id, { openOnly: on });
  }

  /** Adds or replaces items by id and drops `removed`. A pending send drops when the real message it became lands. */
  upsert(incoming: Item[], removed: string[] = []): void {
    const shown = threaded(this.id) ? incoming.filter(item => !threadOnly(item)) : incoming;
    if (threaded(this.id)) warmReplies(this.id, shown);
    if (!this.isChannel) jobsAhead(this.items.concat(shown));
    this.sends.merge(this.isRoom ? shown.filter(item => this.newest(item)).map(roomPost) : shown, removed);
  }

  private newest(item: Item): boolean {
    const at = item.kind === "message" && item.author.id === "owner" ? item.deliveries[0]?.at : undefined;
    if (at === undefined) return true;
    if (at < (this.deliveredAt.get(item.id) ?? -Infinity)) return false;
    this.deliveredAt.set(item.id, at);
    return true;
  }

  async loadOlder(wait?: Wait): Promise<void> {
    if (!this.older || this.loadingOlder || this.awayBox) return;
    this.loadingOlder = true;
    try {
      const page = await api.items(this.id, { before: this.older }, wait);
      this.upsert(page.items);
      this.older = page.older;
    } catch (error) {
      this.error = message(error);
    } finally {
      this.loadingOlder = false;
    }
  }

  /**
   * Sends text and images; mentions route as agent messages. The message shows at once as sending and the call returns; the post runs
   * behind with retries, and a send that cannot reach the chat server stays on screen as failed, with Retry and Discard.
   */
  send(text: string, opts: SendOpts = {}, since?: number): Promise<void> {
    const request: SendDraft = { text, requestId: crypto.randomUUID(), ...opts };
    // His own post answers what was new, so the New line goes, as in Slack.
    if (!opts.threadRoot) {
      this.openedUnread = undefined;
      markedUnread.delete(this.id);
    }
    void this.sends.send(request, !opts.threadRoot, since).then(result => this.sent(result, request));
    return Promise.resolve();
  }

  private sent(result: SendResult | undefined, request: SendDraft): void {
    if (!result) return;
    if (result.queue !== undefined) this.queue = result.queue;
    if (!request.threadRoot) this.upsert([result.item]);
  }

  /** Retry on a failed send. */
  retrySend(id: string): void {
    const request = this.sends.requests.get(id.slice(2));
    void this.sends.retry(id).then(result => this.sent(result, request ?? { text: "", requestId: id.slice(2) }));
  }

  /** Discard on a failed send. */
  discardSend(id: string): void {
    this.sends.discard(id);
  }

  stop(): Promise<unknown> {
    return api.abort(this.id);
  }

  /** Set once a mark made while the view is open shows, so clearing it leaves no line rather than bringing back the line from the open. */
  private markShown = false;

  /** The post the New line goes over: the one he marked unread, else the first unread one when the view opened, until a send or a cleared mark. */
  get newLine(): string | undefined {
    const held = markedUnread.get(this.id);
    if (held !== undefined) {
      if (held !== this.openedFrom) this.markShown = true;
      return held;
    }
    return this.markShown ? undefined : this.openedUnread;
  }

  /**
   * Mark as read from the room's New messages bar or Esc: the room reads to its newest post and the New line goes, as in Slack. A channel
   * or a Solo room reads its threads too, whose replies its own read point leaves new.
   */
  readNow(): Promise<unknown> {
    this.openedUnread = undefined;
    this.markShown = true;
    this.marked = undefined;
    markedUnread.delete(this.id);
    const room = this.markRead(true);
    return threaded(this.id) && !this.isRoom ? room.then(() => api.readAll([this.id])) : room;
  }

  /**
   * Marks the conversation read up to its newest item, once per item. The server marks it read when it stores an owner send, so after the
   * open's first mark the page posts nothing while the newest item is the owner's own, and a send posts /read at most once, for the reply.
   * After Mark unread only the owner's own scroll to the bottom (`byUser`) reads past the post he marked.
   */
  async markRead(byUser = false): Promise<unknown> {
    await this.loaded;
    const held = markedUnread.get(this.id);
    if (held !== undefined && held !== this.openedFrom) {
      if (!byUser) return;
      markedUnread.delete(this.id);
      this.marked = undefined;
    }
    const newest = this.items.at(-1);
    const own = newest?.kind === "message" && newest.author.id === "owner";
    // The newest reply of a thread whose pill shows counts as read too, so an agent's answer in a DM thread clears the DM's unread count.
    const replySeq = newestReply(this.items);
    const newReply = replySeq > this.markedReply;
    if (!newest || (!newReply && (newest === this.marked || (own && this.marked)))) return Promise.resolve();
    this.marked = newest;
    this.markedReply = replySeq;
    this.openedFrom = undefined;
    const last = this.items.findLast(i => i.kind === "message" && i.seq !== undefined);
    const seq = last?.kind === "message" ? Math.max(last.seq!, replySeq) : replySeq >= 0 ? replySeq : undefined;
    // The page this view keeps reads to here too, so the All unreads page draws from it what is still new (UnreadsPage.svelte).
    return api.read(this.id, seq).then(answer => {
      if (seq !== undefined && this.header && (this.header.readSeq ?? -1) < seq) this.header = { ...this.header, readSeq: seq };
      return answer;
    }, error => {
      if (this.marked === newest) this.marked = undefined;
      this.markedReply = -1;
      throw error;
    });
  }

  /** The page this view leaves for the next open, unless it shows the page around one message or failed. */
  private page(): TimelineShown | undefined {
    if (this.around || !this.header || this.error) return undefined;
    return { items: this.items.filter(item => !isPending(item)), older: this.older, header: this.header, ...(this.limit ? { limit: this.limit } : {}) };
  }

  private keptOf: { items: Item[]; header: ConversationHeader | null } | undefined;
  /** `page()`, or undefined when the view shows what it showed the last time this was asked. */
  private showing(): TimelineShown | undefined {
    if (this.keptOf?.items === this.items && this.keptOf.header === this.header) return undefined;
    const page = this.page();
    // A view that shows no page yet, still loading or failed, records nothing, so its first page is kept when it comes.
    if (page) this.keptOf = { items: this.items, header: this.header };
    return page;
  }

  close(): void {
    this.stopWatch?.();
    this.stopListen?.();
    this.stopOpen?.();
    this.stopSettled?.();
    this.sends.close();
    const keep = this.page();
    timelinePages.close(this.id, keep);
    if (keep) {
      rooms.seen(this.id);
      jobPills.seen(this.id);
    }
  }
}

export const timeline = (id: ConversationId, opts: { around?: string; root?: string } = {}): Timeline => new Timeline(id, opts);

/** A room's newest page as the cache keeps it: what its open shows first. */
export type RoomPage = Pick<TimelineShown, "items" | "older" | "header">;

/**
 * A room's newest page for the All unreads page: the page the cache keeps, to show at once, and a read of it behind that the cache takes
 * when it kept none. `waited` says the read changed what the page showed, so its line counts as a wait. On 11-23 the page read each unread
 * room as his call, and stepping through the sidebar's views with Alt+Down logged 8 of his 17 waits for rooms that the page had read
 * 8 s to 6 min before (work/p278-thread-open/census.md).
 */
export function roomPage(id: ConversationId): { kept: RoomPage | undefined; fresh: Promise<RoomPage>; waited: () => void } {
  const kept = timelinePages.last(id);
  const asked: Wait = kept ? { background: "shown", first: true } : {};
  const taken = timelinePages.take(id, asked, () => readTimeline(id, undefined, asked, kept?.limit));
  const fresh = taken.read.then(({ page, header }) => {
    sawHeader(header);
    const shown = { items: shownItems(id, page.items), older: page.older, header };
    if (!kept && !timelinePages.viewing(id)) timelinePages.remember(id, shown);
    return shown;
  });
  return { kept, fresh, waited: () => void (taken.wait.background = undefined) };
}

/** A channel thread (root post and replies), live. A reply shows at once as sending, as in the main timeline. */
export class Replies {
  root = $state.raw<Item | null>(null);
  items = $state.raw<Item[]>([]);
  loading = $state(true);
  error = $state<string | null>(null);
  private stopWatch: (() => void) | undefined;
  private stopListen: (() => void) | undefined;
  private readonly sends: Sends;

  constructor(readonly channel: ConversationId, readonly rootId: string) {
    this.sends = new Sends(channel, () => this.items, items => (this.items = items), rootId);
    this.stopListen = live.on(event => {
      if (event.type !== "items" || event.conversation !== channel) return;
      const root = event.items.find(item => item.id === rootId);
      if (root) this.root = threadPost(channel, root);
      this.merge(event.items.filter(item => item.kind === "message" && item.threadRoot === rootId), event.removed ?? []);
    });
    this.stopWatch = live.watch(channel);
    const key = repliesKey(channel, rootId);
    const last = repliesPages.last(key);
    repliesPages.open(key, () => this.showing());
    if (last) {
      this.root = last.root;
      this.items = last.items;
      this.loading = false;
    }
    // With the kept replies on the screen, this read is a refresh behind them, unless it changes what the screen shows.
    const asked: Wait = last ? { background: "shown", first: true } : {};
    const { read, wait } = repliesPages.take(key, asked, () => api.replies(channel, rootId, asked));
    void read.then(page => {
      // The screen shows each reply as threadPost draws it, so the answer is drawn the same way before the two are compared.
      const fresh = merge([], page.items.map(item => threadPost(channel, item)), new Set());
      const left = this.items.filter(item => !isPending(item) && !page.items.some(one => one.id === item.id)).map(item => item.id);
      const why = last ? changed(this.items, fresh, left) : "";
      if (why) {
        wait.background = undefined;
        wait.why = why;
      }
      this.root = threadPost(channel, page.root);
      if (last) {
        const kept = new Set(page.items.map(item => item.id));
        this.items = this.items.filter(item => isPending(item) || kept.has(item.id) || !last.items.some(old => old.id === item.id));
      }
      this.merge(page.items);
    }).catch(error => (this.error = message(error))).finally(() => {
      this.loading = false;
    });
    for (const id of this.sends.restore()) this.retrySend(id);
  }

  send(text: string, opts: { images?: Attached[]; mentions?: AgentId[]; alsoInChannel?: boolean } = {}): Promise<void> {
    const request: SendDraft = { text, requestId: crypto.randomUUID(), threadRoot: this.rootId, ...opts };
    void this.sends.send(request).then(result => {
      if (result) this.merge([result.item]);
    });
    return Promise.resolve();
  }

  retrySend(id: string): void {
    void this.sends.retry(id).then(result => {
      if (result) this.merge([result.item]);
    });
  }

  private merge(items: readonly Item[], removed: readonly string[] = []): void {
    this.sends.merge(items.map(item => threadPost(this.channel, item)), removed);
  }

  /**
   * The replies he has not read, as the root's pill counts them (`thread.unread`, which only a channel's or a Solo room's root holds), with
   * the newest reply's seq; "" when the thread holds nothing new. The open pane reads the thread when this changes.
   */
  get unread(): string {
    const thread = this.root?.kind === "message" ? this.root.thread : undefined;
    return thread?.unread ? `${thread.unread}:${thread.lastSeq ?? 0}` : "";
  }

  /** Reads the thread to its newest reply, which clears its pill and the room's sidebar row in every tab. */
  read(): Promise<unknown> {
    return api.readThread(this.channel, this.rootId);
  }

  discardSend(id: string): void {
    this.sends.discard(id);
  }

  close(): void {
    this.stopWatch?.();
    this.stopListen?.();
    this.sends.close();
    repliesPages.close(repliesKey(this.channel, this.rootId), this.page());
  }

  private page(): RepliesShown | undefined {
    return !this.loading && !this.error ? { root: this.root, items: this.items.filter(item => !isPending(item)) } : undefined;
  }

  private keptOf: { root: Item | null; items: Item[] } | undefined;
  private showing(): RepliesShown | undefined {
    const page = this.page();
    if (this.keptOf?.root === this.root && this.keptOf.items === this.items) return undefined;
    // While the replies load, root and items may already be the ones the first page brings, so nothing is recorded until it shows.
    if (page) this.keptOf = { root: this.root, items: this.items };
    return page;
  }
}

export const replies = (channel: ConversationId, root: string): Replies => new Replies(channel, root);

/** One chat's board as a view holds it until `close()`: the kept answer (kept.svelte.ts), which the socket's board events keep current. */
export class BoardStore {
  private readonly kept: Kept<BoardView>;
  private readonly leave: () => void;

  constructor(readonly chatId: string) {
    this.kept = kept(reads.board(chatId));
    this.leave = this.kept.open();
  }

  get view(): BoardView | null {
    return this.kept.value;
  }

  get loading(): boolean {
    return this.kept.loading;
  }

  get error(): string | null {
    return this.kept.error;
  }

  refresh(): Promise<void> {
    return this.kept.read();
  }

  apply(ops: BoardOp[]): Promise<void> {
    return applyBoard(this.chatId, ops);
  }

  close(): void {
    this.leave();
  }
}
export const boardStore = (chatId: string): BoardStore => new BoardStore(chatId);

/**
 * The owner's board ops on `chatId`, whose answer goes into the kept board with no read. A page that shows the board names it, and the answer
 * is then what changed: on 11-23 a whole board answer was 70 KB, three round trips at his 200 ms. The socket's board event may have brought
 * this write or a later one first, so the answer replaces only an older board; a change that cannot be placed reads the board again, and a
 * read on its way takes the answer on top of its own (`Kept.change`).
 */
export async function applyBoard(chatId: string, ops: BoardOp[]): Promise<void> {
  const entry = kept(reads.board(chatId));
  const shown = entry.value?.board;
  const answer = await (shown ? api.boardOpsAfter(chatId, boardKey(shown), ops) : api.boardOps(chatId, ops));
  if (entry.value === null) {
    if ("board" in answer) entry.set(answer);
    return;
  }
  entry.change(view => {
    if ("board" in answer) return (view.board?.rev ?? -1) > (answer.board?.rev ?? -1) ? view : answer;
    const board = boardAfterDelta(view.board, answer.delta);
    return board === view.board ? view : board && { board, awaitingGo: answer.awaitingGo };
  });
}

/** Open todos across every chat, for the sidebar count; the For you page shows the kept answer of `reads.forYou()`. */
export const forYou = {
  get count() {
    global.start();
    return global.forYouCount;
  },
};
