/**
 * The answers of the panel reads (`reads` in client.ts), kept by path for as long as the page lives and in IndexedDB for the next page
 * load (page-db.ts). A panel shows the kept answer the moment it opens and reads it again behind, and `ahead` fills it before the first
 * open. A page load used to wait on the open room's board pane: on 11-21 its board read, 42 KB, held GET /api/later about 575 ms on a
 * connection whose window had gone back to slow start (~/work/p155-readahead/lane-summary.md); a kept board makes that read a refresh,
 * which waits in the lane behind his calls (client.ts). The owner reads :5184 from Korea: in the 24 h to
 * 11-20 09:03 KST his board and duties calls took 203 and 213 ms at p50 and up to 1,040 and 947 ms (requests/2026-11-19.jsonl), while the
 * server answered them in 2 to 7 ms, and each panel stayed empty for that long on every open.
 *
 * Each call's line says what the screen did (client.ts `Wait`): `ahead` for a read no panel shows yet, `shown` for a refresh behind a
 * panel that already showed the kept answer and got the same one back, and a wait for a first read or a refresh that changed the panel.
 */
import { untrack } from "svelte";
import { afterWrite, get, laneTask, reads, takeOver, type Read, type Wait } from "./client.ts";
import { live, UNCHANGED } from "./live.svelte.ts";
import { answerTag } from "./shared/answer-tag.ts";
import { pageDb, type KeptPage } from "./page-db.ts";
import { READ_AGAIN_MS } from "./read-ahead.ts";
import { withAsks, withRow } from "./shared/board-lists.ts";
import { boardAfterDelta, boardKey, boardsParam } from "./shared/board-delta.ts";
import type { BoardView, LiveEvent } from "./types.ts";

/** The page-db.ts cache the answers go to, so a page load shows them at once and its first read of each is a refresh behind them. */
export const STORED = "kept";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/**
 * Whether two answers hold the same data, whatever their keys' order: a board the page built from a write's delta (board-delta.ts
 * `applyBoardDelta`) orders its keys unlike the server's, and compared as JSON text the next read of it counted as a change he waited for.
 */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = (value: object) => Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined);
  const left = keys(a), right = keys(b);
  return left.length === right.length && left.every(key => same((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

/** A read on its way, with the live events' changes that came meanwhile (`Kept.change`). */
type Flight<T> = { read: Promise<void>; wait: Wait; changes: ((value: T) => T | undefined)[] };

/** One read's kept answer, shared by every panel that shows it. */
export class Kept<T> {
  /** Raw state, replaced whole by each answer that differs: a board measured 142 KB on 11-20, too big to proxy deeply. */
  value = $state.raw<T | null>(null);
  error = $state<string | null>(null);
  private flight: Flight<T> | undefined;
  private views = 0;
  /** A `live` read holds what the socket's events said since its last answer, so reading it ahead again would bring the same. */
  private current = false;
  /** When the read of the kept answer left the page (`Wait.sent`), unset for an answer the last page load kept. */
  private sent = -Infinity;
  /** The server's count of sent events as it began the kept answer (`Wait.events`), unset for an answer read over the socket. */
  private eventMark: string | undefined;
  /** Whether the page's first socket opened after the answer's read left, until its hello says whether the answer missed an event (`settle`). */
  private unsettled = false;

  constructor(private readonly of: Read<T>, value: T | null) {
    this.value = value;
  }

  get loading(): boolean {
    return this.value === null && this.error === null;
  }

  get idle(): boolean {
    return !this.views && !this.flight;
  }

  /** Whether a read of this page brought the kept answer since the socket last came back (`missed`). */
  get readThisPage(): boolean {
    return this.sent > -Infinity;
  }

  /**
   * Reads the answer for a panel that shows this one. A read ahead that is on its way serves it too, and from then on counts as what the
   * panel waits on, or as a refresh behind it when the panel already shows an answer.
   */
  read(since?: number): Promise<void> {
    return this.fetch(this.value === null ? undefined : "shown", since);
  }

  /**
   * Reads the answer before any panel shows it, unless a panel has it open, the socket keeps it current, or its read left under
   * `READ_AGAIN_MS` ago. The profile card reads an agent's config ahead at each pointer move onto its name or avatar: on 11-28 between
   * 10:18 and 10:20 UTC his page read agent factory's config, 370 KB, 7 times in 3 min, 3 of them ahead (requests/2026-11-28.jsonl).
   *
   * It resolves with 0 once the answer is current or was read, and with the ms until a read may leave when it read nothing because the
   * last one left under `READ_AGAIN_MS` ago, so a queue that knows of a change asks again then (read-ahead.ts `warm`).
   */
  ahead(): Promise<number> {
    if (this.views || (this.of.live && this.current)) return Promise.resolve(0);
    const hold = Math.ceil(this.sent + READ_AGAIN_MS - performance.now());
    return hold > 0 ? Promise.resolve(hold) : this.fetch("ahead").then(() => 0);
  }

  /**
   * `since` is when a live event that brought no answer of its own, such as for_me, said this one changed (`performance.now()`). A read
   * that left the page before then may carry the answer from before the event, so the refresh reads again. Until 11-30 it took that read:
   * with a Pending list read held in the browser while a DM post came, the post stayed off the list with no later read
   * (~/work/p445-agents-reds/cfg92/runs/fm-race-old.log).
   */
  private fetch(background: Wait["background"], since = -Infinity): Promise<void> {
    // A refresh asked as his write answered reads again, since a read on its way since before may carry the answer from before the write.
    if (this.flight && !(background !== "ahead" && (afterWrite(this.flight.wait) || (this.flight.wait.sent ?? Infinity) < since))) {
      if (background !== "ahead") takeOver(this.flight.wait, background);
      return this.flight.read;
    }
    const wait: Wait = background ? { background } : {};
    // A board or duties read ahead goes over the live socket with the kept answer's tag, so an unchanged one costs no body and a big one
    // rides no connection his calls use: WebKit sends his calls on the page's one HTTP connection, and in a walk on 11-28 at a 200 ms round
    // trip his small call took 460 ms behind two 31 KB answers and 670 to 870 ms behind two 121 KB ones (~/work/p155-own-waits/abort-*.log).
    const overSocket = background === "ahead" && !!this.of.live && live.open;
    const tag = overSocket && this.value !== null ? answerTag(this.value) : undefined;
    let unplaced = false;
    const flight: Flight<T> = {
      wait,
      changes: [],
      read: (overSocket ? laneTask<T | typeof UNCHANGED>(wait, this.of.path, () => live.read(this.of.path, tag) as Promise<T | typeof UNCHANGED>).catch(() => get(this.of, wait)) : get(this.of, wait)).then(answer => {
        if (this.flight !== flight) return;
        this.sent = wait.sent ?? -Infinity;
        this.eventMark = wait.events;
        if (answer === UNCHANGED) {
          this.error = null;
          this.current = true;
          return;
        }
        // An event that came while the read was on its way may be newer than the answer, so it goes on top of it, in order.
        let next = answer;
        for (const change of flight.changes) {
          const changed = change(next);
          if (changed === undefined) unplaced = true;
          else next = changed;
        }
        // A refresh that changed what the panel shows is one the owner waited for.
        if (same(this.value, next)) this.error = null;
        else {
          if (wait.background === "shown") wait.background = undefined;
          this.set(next);
          readBoard(this.of.path, next);
        }
        this.current = true;
      }, error => {
        if (this.value === null) this.error = message(error);
      }).finally(() => {
        if (this.flight === flight) this.flight = undefined;
        if (unplaced) void this.read();
        this.settle();
      }),
    };
    this.flight = flight;
    return flight.read;
  }

  /**
   * Brings the kept answer up to date from a live event, with no read: `change` gives the new answer, or `undefined` when the event cannot
   * be placed in it, which reads it again. An answer on its way takes the change too, since it may have left the server before the event.
   */
  change(change: (value: T) => T | undefined): void {
    this.flight?.changes.push(change);
    if (this.value === null) return;
    const next = change(this.value);
    if (next === undefined) void this.read();
    else if (!same(this.value, next)) this.set(next);
  }

  /** The answer a read, a write or a live event brought; it is kept for the next page load too. */
  set(value: T): void {
    this.value = value;
    this.error = null;
    void pageDb.put(STORED, this.of.path, value);
  }

  /**
   * A panel shows this answer until the returned function runs: it reads it again now and after each time the socket comes back. The read
   * looks at the kept answer, which must not make the derived or effect that opens it follow it: a board store made in a derived was made
   * again by each board event and each write's answer, and each new store read the board. On 11-23 at 14:23 UTC such a read waited in the
   * lane behind the owner's board write and then counted as 1,644 ms of his wait (~/work/p231-slow-calls/summary.md).
   *
   * A `live` read the socket kept current since its last answer reads nothing: its events brought every change. On 11-28 each open of
   * #sw-factory-build read agent factory's board again, 122 KB with br, and its duties, 21 KB; 50 board and duties refreshes that day
   * came back unchanged, and his read mark waited 1.5 to 1.9 s behind their bytes on 5 of 5 opens (~/work/p155-own-waits/summary.md).
   *
   * A `live` read the page keeps whose events the socket may have missed, one the last load kept or one read before the socket opened
   * again, reads over the socket with the kept answer's tag, so an unchanged one comes back with no body. In a walk of live :5184 on 11-28
   * (p324 r3, WebKit) an open of #1124-cost-management after a reconnect read three agents' boards and duties again over HTTP, about
   * 130 KB with br, and the six reads took 0.7 to 1.1 s on the network (~/work/p155-own-waits/summary.md).
   */
  open(): () => void {
    this.views += 1;
    if (this.of.live && this.value !== null && !this.current && !this.flight && live.connected) untrack(() => this.readOverSocket());
    else if (!(this.of.live && this.current)) untrack(() => void this.read());
    return () => void (this.views -= 1);
  }

  /**
   * The socket opened again, so events may have been missed: an open panel reads again, and a read ahead may run again. An answer whose read
   * left after the socket opened missed nothing, and on the page's first open so did one still waiting to leave. On a page load the panels read before the socket's hello
   * came, and the hello read each of them again: in a walk at a 200 ms round trip on 11-22 every load read /api/rooms, the board and its
   * duties twice (~/work/p189-rooms).
   *
   * The page's first socket follows no outage, so an answer read before it opened missed only an event the server sent between that answer
   * and the socket's join. For a read that names its events (`Read.fed`) the socket's hello tells (`settle`).
   */
  missed(): void {
    // After a drop, a read still waiting to leave may wait behind the owner's calls on the old HTTP connection, which TCP brings back seconds
    // after the network: in the wake walk on 11-22 a board refresh queued in the lane showed 2.6 s after the network came back while the
    // socket opened at 0.8 s (~/work/p209-wake/after7). So only a read that left after this open counts then.
    const waiting = live.opens > 1 ? -Infinity : Infinity;
    if ((this.flight ? this.flight.wait.sent ?? waiting : this.sent) >= live.openedAt) return;
    this.unsettled = live.opens === 1 && !!this.of.fed && (!!this.flight || this.sent > -Infinity);
    if (!this.unsettled) this.lapsed();
  }

  /** The kept answer may be behind: a read ahead may run again, and an open panel reads again now. */
  private lapsed(): void {
    this.current = false;
    this.sent = -Infinity;
    if (this.views) this.readOverSocket();
  }

  /**
   * Once the first socket's hello came and the answer's read landed: the answer stays as it is when the server sent no event that changes
   * it since it began the answer (live.svelte.ts `holds`), and counts as behind when it did. On 11-29 each load of #/agents on live :5184
   * read /api/rooms, /api/models and /api/agents?archived=1 over HTTP and again over the socket 1 to 6 ms later, when the socket opened
   * (~/work/p431-lists-twice/before-agents.json).
   */
  settle(): void {
    const fed = this.of.fed;
    if (!fed || !this.unsettled || this.flight || !live.greeted) return;
    this.unsettled = false;
    if (!live.holds(this.eventMark, fed)) this.lapsed();
  }

  /**
   * An open panel's read at the socket's open goes over the socket, whose connection is new: in the wake walk on 11-22 the panels' HTTP
   * reads at the open took 4.7 s behind a read ahead that the cut caught on the HTTP connection (~/work/p209-wake/after4). It reads over
   * HTTP when the socket read fails. It names the tag of the answer it keeps, unless the page keeps a part of the answer (`pick`), and the
   * server then sends no answer that equals it: on 11-28 each of the owner's 6 reopens in 30 minutes read agent factory's board, 122 KB
   * with br, again unchanged (~/work/p155-own-waits/summary.md).
   */
  private readOverSocket(): void {
    const sent = performance.now();
    live.read(this.of.path, this.value === null || this.of.pick ? undefined : answerTag(this.value)).then(answer => {
      this.sent = Math.max(this.sent, sent);
      this.current = true;
      if (answer === UNCHANGED) return void (this.error = null);
      const next = (this.of.pick ? this.of.pick(answer as never) : answer) as T;
      if (same(this.value, next)) this.error = null;
      else {
        this.set(next);
        readBoard(this.of.path, next);
      }
    }, () => void this.read());
  }
}

/**
 * How many answers the page keeps, which must stay above what one page load reads ahead: the read-ahead lists read each answer once
 * (read-ahead.ts) and count on it being kept, so one dropped here is read next by the click that opens its panel. At 100, with 18 agents
 * on 11-29, a load read 72 board panels ahead and the Agents tab 36 configs and For lists, and the page dropped the board panels it had
 * read first, those of the agents that worked last: 11 of 72 after one open of the Agents tab, and in a walk of live :5184 at a 200 ms
 * round trip 18 of 20 board opens waited, 621 ms at p50 (~/work/d2-panels/summary.md). An agent has 10 kept reads, the six read ahead and
 * its jobs, folder, prompt and prompt outline once its page is open, so 400 holds 36 agents' and 40 others. The 108 answers read ahead were
 * 4.9 MB of JSON that day, agent factory's board the largest at 409 KB.
 */
const KEEP = 400;
const entries = new Map<string, Kept<unknown>>();
/** The answers an earlier page load kept, by path, each taken by the first `kept` of its read. */
const restored = new Map<string, unknown>();
let listening = false;

/** Takes the answers the last page load kept (page-db.ts), the newest `KEEP`, before the first view mounts. */
export function restoreKept(pages: readonly KeptPage[]): void {
  const stored = pages.filter(page => page.cache === STORED);
  const gone = (key: string): boolean => GONE_PATHS.some(path => path.test(key));
  const mine = stored.filter(page => !gone(page.key));
  for (const page of stored) if (gone(page.key)) void pageDb.drop(STORED, page.key);
  const extra = Math.max(0, mine.length - KEEP);
  for (const page of mine.slice(0, extra)) void pageDb.drop(STORED, page.key);
  for (const page of mine.slice(extra)) if (!entries.has(page.key)) restored.set(page.key, page.value);
}

/**
 * A new kept answer, its state made outside the derived or effect that asked for it first. Svelte tracks no state a reaction made itself,
 * so the # typeahead, whose derived made the rooms answer, never saw the rooms arrive and listed no channel (rename.spec.ts, 11-21).
 */
function outsideReactions<T>(of: Read<T>, value: T | null): Kept<T> {
  let entry!: Kept<T>;
  $effect.root(() => {
    entry = new Kept(of, value);
  })();
  return entry;
}

const known = <T>(of: Read<T>): Kept<T> | undefined => entries.get(of.path) as Kept<T> | undefined;

/**
 * Brings a kept answer up to date from a live event, also one the last page load kept that no view of this load has opened yet: in a walk
 * at a 200 ms round trip on 11-22, a load that never opened the Board page let its kept list go stale, and the next load's Board open
 * waited 824 ms for a refresh that changed it (~/work/p213-boards). One the event cannot be placed in is dropped, so its next open reads it.
 */
function changeKept<T>(of: Read<T>, change: (value: T) => T | undefined): void {
  const entry = known(of);
  if (entry) return entry.change(change);
  if (!restored.has(of.path)) return;
  const next = change(restored.get(of.path) as T);
  if (next === undefined) {
    restored.delete(of.path);
    void pageDb.drop(STORED, of.path);
  } else if (!same(restored.get(of.path), next)) {
    restored.set(of.path, next);
    void pageDb.put(STORED, of.path, next);
  }
}

/**
 * A kept board after a board event: its whole board, or the board the page holds with the event's delta, or undefined when the delta follows
 * another board, which reads it again (`Kept.change`).
 */
function boardView(view: BoardView, event: Extract<LiveEvent, { type: "board" }>): BoardView | undefined {
  if ("board" in event) return { board: event.board, awaitingGo: event.awaitingGo };
  const board = boardAfterDelta(view.board, event.delta);
  return board === view.board ? view : board && { board, awaitingGo: event.awaitingGo };
}

const BOARD_PATH = /^\/api\/(?:agents|threads)\/([^/]+)\/board\?notes=open$/;
/** The board read's path until 11-29, when it brought every note; a page load of that week may still keep one, 409 KB for agent factory's. */
const WHOLE_BOARD_PATH = /^\/api\/(?:agents|threads)\/[^/]+\/board$/;
/** The Memory tab's read until 11-30, the whole folder with the brief and working memory the config answer also holds, 48 KB an agent. */
const WHOLE_FOLDER_PATH = /^\/api\/agents\/[^/]+\/folder$/;
/** The paths of reads the page no longer makes; an answer a page load of an older build kept under one is dropped. */
const GONE_PATHS = [WHOLE_BOARD_PATH, WHOLE_FOLDER_PATH];

/**
 * The `boardKey` of each board the page keeps, by chat, also one the last page load kept that no view opened yet. The socket names them
 * when it opens (`boards=`), so the server's board events to this page carry only what changed from them.
 */
export function heldBoards(): Map<string, string> {
  const held = new Map<string, string>();
  for (const [path, value] of [...restored, ...[...entries].map(([path, entry]) => [path, entry.value] as const)]) {
    const board = boardHeld(path, value);
    if (board) held.set(...board);
  }
  return held;
}

/** The chat and `boardKey` of a kept board read's answer, or undefined for another read's or an empty board. */
function boardHeld(path: string, value: unknown): [string, string] | undefined {
  const chat = BOARD_PATH.exec(path)?.[1];
  const board = (value as BoardView | null)?.board;
  return chat && board && reads.board(decodeURIComponent(chat)).path === path ? [decodeURIComponent(chat), boardKey(board)] : undefined;
}

/**
 * Names a board a read brought to the server over the open socket, so its next change comes as a delta: a board the page first read after
 * its socket opened came whole in the next event.
 */
function readBoard(path: string, value: unknown): void {
  const board = boardHeld(path, value);
  if (board) live.holdsBoards(boardsParam(new Map([board])));
}

/**
 * The kept answer of a read, the same object for every caller. The board and duties events carry their read's whole answer, which goes on
 * top of a read on its way and into an answer the last page load kept: a read that left before the event would bring the answer from before
 * it, and a kept copy no view opened yet would show it stale (`changeKept`).
 */
export function kept<T>(of: Read<T>): Kept<T> {
  if (!listening) {
    listening = true;
    live.onOpen(() => {
      for (const entry of entries.values()) entry.missed();
      // A board read that answered after the socket's URL was built and before it opened named itself to no socket (`readBoard`), and the
      // server then sent its next change whole: 1 of 3 runs of test/board/board-event-delta.spec.ts on release 1ecc097, 12-03.
      const held = heldBoards();
      if (held.size) live.holdsBoards(boardsParam(held));
    });
    live.on(event => {
      if (event.type === "hello") for (const entry of entries.values()) entry.settle();
      else if (event.type === "board") {
        changeKept(reads.board(event.chatId), view => boardView(view, event));
        changeKept(reads.boards(), rows => withRow(rows, event.chatId, event.row));
        changeKept(reads.forYou(), items => withAsks(items, event.chatId, event.forYou));
      } else if (event.type === "board_row") changeKept(reads.boards(), rows => withRow(rows, event.chatId, event.row));
      else if (event.type === "duties") changeKept(reads.duties(event.chatId), () => ({ duties: event.duties }));
    });
  }
  let entry = known(of);
  entries.delete(of.path);
  if (!entry) {
    const held = restored.get(of.path);
    entry = outsideReactions(of, held !== undefined && (of.fits?.(held) ?? true) ? (held as T) : null);
    restored.delete(of.path);
  }
  entries.set(of.path, entry as Kept<unknown>);
  for (const [path, oldest] of entries) {
    if (entries.size + restored.size <= KEEP) break;
    if (!oldest.idle) continue;
    entries.delete(path);
    void pageDb.drop(STORED, path);
  }
  return entry;
}

/**
 * In a component: the kept answer of `of()`, shown from the first frame when the page holds it and read again behind. It follows `of()`
 * to another read, and `null` shows nothing.
 */
export function view<T>(of: () => Read<T> | null): { readonly value: T | null; readonly error: string | null; readonly loading: boolean; set(value: T): void; refresh(since?: number): Promise<void> } {
  const entry = $derived.by(() => {
    const read = of();
    return read ? kept(read) : null;
  });
  $effect(() => {
    const shown = entry;
    return shown?.open();
  });
  return {
    get value() {
      return entry?.value ?? null;
    },
    get error() {
      return entry?.error ?? null;
    },
    get loading() {
      return entry?.loading ?? false;
    },
    set: value => entry?.set(value),
    refresh: since => entry?.read(since) ?? Promise.resolve(),
  };
}
