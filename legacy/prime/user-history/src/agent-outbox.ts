import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { CLEAN_ROOM_CHATS_FILE } from "./chat-corrections.ts";
import type { PeerReach } from "./host-reach.ts";
import { type UpdateWindow, windowEnded } from "./prime-update.ts";
import type { WriteSlot } from "./daemon-write.ts";
import { type AgentKind, type Bundled, Closed, MAX_BACKOFF_MS, type Obsolete, Outbox, type Sending, type Stored } from "./outbox.ts";
import { isSendTimeout, messageAt, QUEUED_PREFIX, sendKey, type TargetState } from "./send-once.ts";
import { relayNote, type StoppedSubagent, stoppedSubagent } from "./subagent-relay.ts";
import { slotParkWords, type SlotPark } from "./slot-park.ts";
import { moveOf } from "./worker-move.ts";

/*
 * Every agent message the service sends (wakes, spawn briefs, alerts, the bridge watchdog) waits on disk here until the daemon takes it, so
 * the callers move on at once and a slow or restarting daemon never drops or doubles one. The service waits 30 s for the daemon to confirm
 * a send_message (src/chat-backend.ts) and then raises, but the worker still delivers it when it is free (p334): 10-16 one board.wake reached a job 3
 * times and one Grafana alert reached its owner 11 times. So a send that timed out is looked for (landed in the target's file, or queued in
 * its worker) before it goes again, and while the target is busy and the copy is in neither place, it is not sent again, until an agent
 * message lands in the target's file after the send began: the worker then takes messages, so the copy was lost and it goes again.
 *
 * A message that waited is dropped only on proof that it is needless, and is then kept on disk as "obsolete" with the proof and one log line.
 * The proofs are the same text in the target's file since it was queued, a wake for the same run or set time in that file since it was queued,
 * the cleanup's delete of the target job, the owner's archive of the target chat for a wake or a retry (an archived chat still answers a new
 * message, `Chats.archive`), and a newer report with the same replaceable key (`[replaceable: <key>]`, which its sender sets on purpose)
 * waiting behind it for the same target. Its age, a later message of another kind, or a turn the target ended since never drops one, and every
 * other message goes in order, headed with its age once it waited (`agedText`). The sender names the kind when it queues (`AgentKind`).
 * On 10-18 the Mac was offline from about 13:10Z to 19:42Z, and its return sent 221 held messages 1.7 h to 7.4 h after they were queued,
 * among them a 13:20Z time wake to 01a14b8d-c276, which the owner had archived at 07:22Z.
 *
 * A lane's head takes the queued messages behind it into its one send_message, in order, up to the daemon's length limit (`merge`), since
 * a target takes its messages one per freed pending slot and each separate one cuts its running turn. On 10-19 targets that waited in the
 * account pool filled their daemon queue to 20 of 20, and the messages held here then cost 1453 min (249 min of pending-limit wait and 1204 min
 * behind the head of the same lane); ops guy's lane held 17 messages behind one refused head for 32 min. A message joins only when it is
 * queued, never tried, of the same root and not proved needless; one proved needless is ended with its proof, and the first that does not fit
 * goes in the next send. The head keeps every message it carries (`Stored.bundle`) and its text becomes their rendering (`bundleText`); its
 * new text is written with `sentAt` before the request, and only then are the others ended as "obsolete" with a note that names the head, so
 * a crash between the two writes may send one of them twice but never loses one. A copy of any of them sent again while the head waits finds
 * the head (`keepOne`).
 */

export interface AgentOutboxDeps {
  /**
   * One send_message to the daemon of `host` (`AgentOutbox.hostFor`, null for this box); "gone" when that daemon knows no such session, even
   * after a reopen from its file. Throws on any other failure.
   */
  send: (session: string, text: string, host: string | null, write?: WriteSlot) => Promise<"sent" | "gone">;
  /** The target's worker on `host`: its queued texts and whether it is busy; idle and empty when it has no worker, null when the daemon did not answer. */
  target: (session: string, host: string | null) => Promise<TargetState | null>;
  /** The target's session file, or null. */
  fileOf: (session: string) => Promise<string | null>;
  /** Starts a tree's root from its file, for a target the daemon does not find. */
  startRoot?: (root: string) => Promise<void>;
  /** The box whose list holds the session, null for this box and an unlisted id; the outbox lines name another box, so the Whole system precheck books them there. */
  hostOf?: (session: string) => string | null;
  /**
   * True once every box listed its sessions in this service's run, so an id no box lists is on none. A target on another box is dropped only
   * then; before it, the message waits.
   */
  synced?: () => boolean;
  /**
   * The target as a subagent from its row on any box's list (`rowSubagent`), for a target whose file has no spawn record on this disk: this
   * box's copy of a Mac file has none, and all 27 "not a session the daemon has" drops from 10-18 to 10-20 were to sessions of Mac trees,
   * among them wakes to the live jobs 01a152a6, 01a15312 and 01a153b7 of frontend bro, which a relay through their parent reaches.
   */
  subagentOf?: (session: string) => Promise<StoppedSubagent | null>;
  /** Whether that box is up (src/host-reach.ts); a message to a session on a box that reads offline waits with no try until it is back. */
  reach?: (host: string) => Promise<PeerReach>;
  /**
   * The session's pi-pool slot wait (src/slot-park.ts), or null. A message to a session that waits for its slot waits here with no try, no relay
   * and no continue, and goes once the wait clears: a turn ran, or Prime's wake wrote provider_quota_resume, which since load.2 can drop the park
   * with no turn, so the held message is what starts it again. On 10-28 relays and continues reached parked jobs and read as stopped ones.
   */
  slotPark?: (session: string) => Promise<SlotPark | null>;
  /** Records a message sent to a stopped subagent through its parent (`RelayRecord`), so the job cleanup keeps the subagent until it runs. */
  relayed?: (session: string, at: number) => Promise<void>;
  /** The record that stopped the target (`stopRecords`), or null. */
  stopped?: (session: string, file: string | null) => Promise<Stop | null>;
  /**
   * Opens a target that has no worker from its file (`reopenSession`); true when it opened one. The daemon can leave get_state and send_message
   * for such a root unanswered: on us-metal02 on 10-18 the 22:15Z wakes to "metal box owner" (01a11d24) timed out, every get_state of it hung
   * after that, and its lane held every later send for an hour, while a daemon create opened it in 1.6 s at 23:18Z and a send then went at once.
   */
  open?: (session: string) => Promise<boolean>;
  /** The daemon's update window a failed send met (`ThreadHub.updateWindow`), or null when the failure is no such window. */
  updateWindow?: (host: string | null, error: unknown) => Promise<UpdateWindow | null>;
  /**
   * Submits `text` to `session` through pi-host with the entry's id as its request id when it is a live pi-host thread (src/pi-thread-message.ts
   * `sendHeld`); false when it is none. Prime's daemon knows no pi-host thread (c93), so a message for one that reached this outbox failed on
   * every try: on 11-30 four alert bridge tells to the threads of vent, API portal, Crawler guy and devops guy had 1,098 to 6,943 tries.
   */
  thread?: (session: string, text: string, entry: string) => Promise<boolean>;
  /** An entry ended as "failed" after MAX_MISSES failed tries or MAX_UNKNOWN_MS of unknown looks (`OutboxDeps.spent`). */
  spent?: (entry: Stored, reason: string) => void;
  log: (line: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The failed tries after which a message ends as "failed" (`OutboxDeps.maxMisses`), about 8 days at the 245 tries a day of a target no box
 * has. The most failed tries of a message that still landed were 721 (m-42a4c40d, 10-18, the Mac offline for 6 h at a try each 30 s) and 347
 * (m-ba332681 to frontend bro on the Mac, 10-23 09:53Z to 10-26 03:21Z). On 11-30 five messages had 1,098 to 6,943 tries each, the oldest
 * queued on 11-03, with a log line per try and nobody told.
 */
export const MAX_MISSES = 2_000;

/**
 * How long a send that may have gone stays unknown (no file shows it and the daemon does not answer get_state) before it ends as "failed": the
 * MAX_MISSES looks at one each MAX_BACKOFF_MS, about 16.7 h. Such looks were no failed try, so on 12-04 the :5183 canary still looked up two
 * targets no box had, every 30 s: m-11674d32 to vent (230bbdbf, queued 11-04, 2,750 tries) and m-23cf6954 to devops guy (76b58e4d, queued 11-26,
 * 795 tries). Each look ran a find over 12,435 roots in session-artifacts, 2.3 s of CPU, about 3.4 CPU-hours a day.
 */
export const MAX_UNKNOWN_MS = MAX_MISSES * MAX_BACKOFF_MS;

/** What the box's owner thread reads when a message ended at MAX_MISSES or MAX_UNKNOWN_MS (`AgentOutboxDeps.spent`): its target, its age, why, and how it starts. */
export function spentText(entry: Pick<Stored, "id" | "threadId" | "at" | "kind" | "text">, reason: string): string {
  const start = entry.text.replace(/\s+/g, " ").trim();
  return `[outbox] The chat service's agent outbox ended ${entry.kind ?? "message"} ${entry.id} to ${entry.threadId} as failed, and nothing sends it again: ${reason.replace(/\.?$/, ".")} ` +
    `It was queued at ${new Date(entry.at).toISOString().slice(0, 16)}Z and starts "${start.slice(0, 200)}${start.length > 200 ? "..." : ""}". ` +
    "If the target should have taken it, find who sent it to an id that no box has and fix the id there.";
}

/** The daemon knows no such target, its root did not bring it back, and it is no stopped subagent to reach through its parent. */
class Gone extends Error {}

/** The target still holds as many unfinished messages as the daemon takes, so nothing was sent. */
class Full extends Error {}

/** The target's worker is stopping or starting, so nothing was sent. */
class Moving extends Error {}

/** The send met the daemon's update window and waited it out, so it goes again at once, with the outbox's checks of a new try. */
class UpdateWaited extends Error {}

/** The counts a pending-limit refusal names ("Target session has too many pending messages: 21 unfinished, limit is 20"). */
export function pendingCounts(error: unknown): { pending: number; limit: number } | undefined {
  const found = /too many pending messages: (\d+) unfinished, limit is (\d+)/.exec(error instanceof Error ? error.message : String(error));
  return found ? { pending: Number(found[1]), limit: Number(found[2]) } : undefined;
}

/** The pending message limit of prime-agent 0.9.8's send_message, which every refusal on 10-18 named; the target when a queued send names none. */
export const DAEMON_PENDING_LIMIT = 20;

/**
 * The longest text prime-agent 0.9.8's send_message takes. On 10-19 it refused a 17019-char alert escalation to ops guy (01a11af8) on every
 * try from 15:46Z ("Agent session message is too long: 17019 chars exceeds 16384"), and that one entry held every later message to the chat.
 */
export const DAEMON_MESSAGE_LIMIT = 16_384;

/** Room a text leaves under the limit for the age line `agedText` may put over it. */
const PART_ROOM = 512;
/** Room a part's body leaves for its part line, so a part fits whole and is never split again. */
const PART_LINE = 160;

/**
 * The text as the parts the daemon takes, in order, each opening with its place ("[part 2 of 3; ...]"); a text that fits is one part as it is.
 * A part ends at the last line break in its second half, else at its room, never inside a surrogate pair.
 */
export function messageParts(text: string, limit = DAEMON_MESSAGE_LIMIT): string[] {
  if (text.length <= limit - PART_ROOM) return [text];
  const room = limit - PART_ROOM - PART_LINE;
  const bodies: string[] = [];
  let rest = text;
  while (rest.length > room) {
    const lineEnd = rest.lastIndexOf("\n", room - 1);
    let end = lineEnd >= room / 2 ? lineEnd + 1 : room;
    if (end === room && /[\uD800-\uDBFF]/.test(rest[end - 1]!)) end--;
    bodies.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  if (rest) bodies.push(rest);
  return bodies.map((body, index) => `[part ${index + 1} of ${bodies.length}; the chat service split one message the daemon takes only up to ${limit} chars of]\n\n${body}`);
}

/**
 * An agent_message.send the daemon refused for the target's pending message limit, which the sender's kernel hands to the outbox instead of
 * raising (message-limit-check.py, owner c98: a limit is a target, never a refusal).
 */
export interface QueuedSend {
  session: string;
  text: string;
  /** The sender, whom the delivered text names, since the daemon heads a message from the chat service with the service's client id only. */
  from: { id: string; name: string };
  /** The receiver_role the sender used. */
  role: "child" | "parent" | "sibling";
  /** The refusal's counts; absent for a send that only follows an earlier queued one (`behind`). */
  pending?: number;
  limit?: number;
  /** Queue it only while an earlier message to the session still waits here, so the sender's messages keep their order; else "clear". */
  behind?: boolean;
  root?: string;
}

export interface QueuedReceipt {
  deliveryStatus: "queued" | "clear";
  id?: string;
  /** The target's unfinished messages when the send came, when known. */
  pending?: number;
  target: number;
  /** Messages to the session that wait here ahead of this one. */
  ahead: number;
}

/** The delivered text: who sent it and how to answer, then the message. */
export function queuedText(from: QueuedSend["from"], role: QueuedSend["role"], text: string): string {
  const who = role === "child" ? "your parent" : role === "parent" ? "your job" : "sibling";
  const answer = role === "child" ? 'receiver_role="parent"' : `receiver_role="${role === "parent" ? "child" : "sibling"}", receiver_name=${JSON.stringify(from.id)}`;
  return `[message from ${who} ${from.name} (${from.id}), held in the chat service's outbox while this session's queue was full; answer with ` +
    `agent_message.send(text, ${answer})]\n\n${text}`;
}

/** The opener a sender puts on its own line in a report that a newer report with the same key replaces, such as a check-in's report. */
export const replaceableLine = (key: string): string => `[replaceable: ${key}]`;

/** The key of a replaceable report (`replaceableLine`) anywhere in the text's headers, else undefined. */
export function replaceableKey(text: string): string | undefined {
  return /^\[replaceable: ([^\]\n]+)\]$/m.exec(text)?.[1];
}

/** What a wake is about, its run id or the time it was set for; two wakes with one identity are the same wake. */
export function wakeOf(text: string): string | undefined {
  const found = /^\[wake\] (?:Run (\d+)\b|It is [^,\n]+, the time you set with board\.wake \(([^)\n]+)\))/.exec(text);
  return found?.[1] ? `run ${found[1]}` : found?.[2] ? `time ${found[2]}` : undefined;
}

const AGED = /^\[queued [^\]\n]* ago at [^\]\n]*\]\n\n/;
const clock = (at: number, now: number): string => {
  const iso = new Date(at).toISOString();
  return `${iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? "" : iso.slice(5, 10) + " "}${iso.slice(11, 16)}Z`;
};
const ago = (ms: number): string => ms < 3_600_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3_600_000).toFixed(1)} h`;

/**
 * The text as it goes: a message queued at `at` that waited past the longest wait between two tries opens with its age, its queue time and
 * `why` it waited, like "[queued 4.8 h ago at 13:13Z; ...]", so the target reads it as old news. One that went at once goes as it is. On 11-09
 * the Crawler VP's job read "held it until the target could take it" on a wake held 60 min while its own session waited for a pi-pool slot,
 * and a job spent its turn finding that the outbox had held it for that wait (`AgentOutbox.waited`).
 */
export function agedText(text: string, at: number, now: number, why = "until the target could take it"): string {
  if (now - at < MAX_BACKOFF_MS) return text;
  return `[queued ${ago(now - at)} ago at ${clock(at, now)}; the chat service's outbox held it ${why}]\n\n${text}`;
}

/**
 * Messages that go in one send (`Stored.bundle`): one line that says how many and in what order, then each under its place and queue time.
 * A bundle that grows is rendered again from its messages, so headers never nest; one message goes as it is.
 */
export function bundleText(parts: readonly Pick<Bundled, "at" | "text">[], now: number): string {
  if (parts.length === 1) return parts[0]!.text;
  return [`[${parts.length} messages the chat service's outbox held for this session go together in this one send, oldest first]`,
    ...parts.map((part, index) => `[${index + 1} of ${parts.length}, queued ${clock(part.at, now)}]\n\n${part.text}`)].join("\n\n");
}

/** An entry as one message of a bundle. */
const partOf = (entry: Stored): Bundled => ({ id: entry.id, at: entry.at, kind: entry.kind ?? "message", fingerprint: entry.fingerprint, text: entry.text,
  ...entry.setAt === undefined ? {} : { setAt: entry.setAt } });

/** A queued message a send proved needless on the way, with its proof. */
interface Settled { id: string; note: string }

/** What a send carries beyond its entry as it is (`AgentOutbox.merge`): the new text and bundle, the entries it takes in, and the ones it ends. */
interface Merge { change?: Sending; joined: Stored[]; settled: Settled[] }

/** The text without the age header `agedText` put on it. */
export const unaged = (text: string): string => text.replace(AGED, "");

/**
 * A record that stopped the target: a deleted job takes nothing more, and an archived chat takes only a message (`AgentKind`) and the wakes it
 * set after its archive (`at`, when the archive recorded its time).
 */
export interface Stop { record: "delete" | "archive"; reason: string; at?: number }

/**
 * The records that stop a target: `deleted-jobs.json` lists the jobs the cleanup deleted, by root and job folder
 * (`session-artifacts/<root>/<job>/<session>.jsonl`), and `archived-chats.json` the chats the owner archived. A clean-room test chat
 * (`clean-room-chats.json`) that is archived was torn down, so it and every session of its tree take only a message, whenever they set a wake.
 */
export function stopRecords(dataDir: string): (session: string, file: string | null) => Promise<Stop | null> {
  const read = async (name: string): Promise<unknown> => JSON.parse(await readFile(join(dataDir, name), "utf8").catch(() => "null"));
  const ids = async (name: string): Promise<unknown[]> => { const index = await read(name) as { ids?: unknown } | null; return Array.isArray(index?.ids) ? index.ids : []; };
  return async (session, file) => {
    const job = file ? /\/session-artifacts\/([0-9a-f-]{36})\/([^/]+)\/[^/]+\.jsonl$/.exec(file) : null;
    const deleted = job ? (await read("deleted-jobs.json") as Record<string, Record<string, unknown>> | null)?.[job[1]!]?.[job[2]!] : undefined;
    if (typeof deleted === "number") return { record: "delete", reason: `the cleanup deleted the target job ${job![2]} at ${new Date(deleted).toISOString()}` };
    const archived = await read("archived-chats.json") as { ids?: unknown; at?: Record<string, unknown> } | null;
    const root = treeOf(file) ?? session;
    if (Array.isArray(archived?.ids) && archived.ids.includes(root) && (await ids(CLEAN_ROOM_CHATS_FILE)).includes(root)) {
      return { record: "archive", reason: `the clean-room teardown archived the test chat ${root}` };
    }
    if (!Array.isArray(archived?.ids) || !archived.ids.includes(session)) return null;
    const at = archived.at?.[session];
    return { record: "archive", reason: "the owner archived the target chat", ...typeof at === "number" ? { at } : {} };
  };
}

/**
 * Whether the target set this wake after the owner archived it: an archived chat that still works on messages asks for its own wakes. On 10-19
 * chat-057a (01a14210), archived at 05:31:26Z, set a wake for its pool slot at 13:52Z; the outbox dropped it at 14:27:36Z as obsolete, and the
 * chat sent no request until a message woke it at 14:55:38Z, while accounts served other trees from 14:3xZ.
 */
const setAfter = (stop: Stop, part: Bundled): boolean => stop.record === "archive" && part.kind === "wake" && stop.at !== undefined && part.setAt !== undefined && part.setAt > stop.at;

/** The root of a subagent's tree from its session file (`session-artifacts/<root>/...`); undefined for a root's own file. */
export function treeOf(file: string | null): string | undefined {
  return file ? /\/session-artifacts\/([0-9a-f-]{36})\//.exec(file)?.[1] : undefined;
}

export class AgentOutbox {
  readonly outbox: Outbox;
  /**
   * Targets whose last send the daemon refused for its pending message limit, with that limit. 10-18 Mac chat 01a0cc5e ("Untitled") held 19
   * queued messages behind a turn that waited 3.2 h on a 429's retry-after, and the outbox sent again every 30 s from 11:15Z, 52 refusals that
   * made each minute of the Whole system precheck dirty. Such a target's next send waits until get_state reads room.
   */
  private readonly full = new Map<string, number>();
  /** Targets whose worker was stopping or starting at the last send, with what it was doing and since when; their sends wait on get_state. */
  private readonly moving = new Map<string, { doing: string; since: number }>();

  /**
   * The send under way into each session tree, by its root. A tree's sessions share one worker, which took the 18 wakes of CI run 39124631211
   * that went into the Crawler VP tree at 12:18:05Z on 10-18 one after another while us-metal02 read 59% cpu some: 7 landed from 12:18:06Z
   * to 12:18:38Z, and the 11 still waiting at 12:18:35Z each timed out at the daemon's 30 s and counted as a fault. One send into a tree at a
   * time asks the worker for what it does anyway, so each call waits only for its own target.
   */
  private readonly trees = new Map<string, Promise<unknown>>();
  /** The keep under way for each session (`keepOne`). */
  private readonly keeping = new Map<string, Promise<unknown>>();
  /** The entries held for a box that reads offline, with when the hold began; one line when it begins and one when it ends. */
  private readonly offline = new Map<string, number>();
  /** The entries held while their target waits for a pi-pool slot (`AgentOutboxDeps.slotPark`), with when the hold began. */
  private readonly parked = new Map<string, number>();
  /** Why each entry that a hold ended waited, for its age line (`agedText`). */
  private readonly waited = new Map<string, string>();

  private readonly now: () => number;

  constructor(dir: string, private readonly deps: AgentOutboxDeps) {
    this.now = deps.now ?? Date.now;
    this.outbox = new Outbox({ dir, log: deps.log, where: session => this.where(session), ...deps.sleep ? { sleep: deps.sleep } : {}, ...deps.now ? { now: deps.now } : {},
      deliver: async (entry, sending) => {
        const session = entry.threadId;
        const host = this.hostFor(session, entry.root);
        const parts = messageParts(entry.text);
        if (parts.length > 1) {
          const ids: string[] = [];
          for (const part of parts) ids.push(await this.keepOne(session, part, entry.root, entry.kind, entry.setAt));
          return { obsolete: `it is ${entry.text.length} chars, over the daemon's ${DAEMON_MESSAGE_LIMIT}, so it goes as ${ids.join(", ")}` };
        }
        await this.room(session, entry.id, host);
        const merged = await this.merge(entry);
        if ("obsolete" in merged) return merged;
        const text = agedText(merged.change?.text ?? entry.text, entry.at, this.now(), this.waited.get(entry.id));
        this.waited.delete(entry.id);
        const go = async () => {
          await sending(merged.change);
          await this.took(entry, merged);
          return this.send(session, entry.id, entry.at, text, host, entry.write);
        };
        const daemon = async (): Promise<"taken" | "gone"> => {
          // Since Prime load.3 the send opens a stopped subagent's tree from the spawn ledger, so it goes first even to a child with no worker.
          if (await this.inTree(session, go) === "sent") return "taken";
          // A Prime before load.3 answers "gone" for a stopped subagent, which is reached through its parent's rlm handle, and a parent that is
          // gone too through its own parent.
          const child = await this.subagent(session);
          if (child) {
            await this.deliver(child.parents[0]!, relayNote(child, text), entry.root);
            await deps.relayed?.(session, this.now()).catch(error => deps.log(`relay: ${session.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
            deps.log(`relay: ${session.slice(0, 8)} (${child.name}) is stopped; its message goes through its parent ${child.parents[0]!.slice(0, 8)}`);
            return "taken";
          }
          if (entry.root && deps.startRoot) {
            await deps.startRoot(entry.root);
            await sending();
            if (await deps.send(session, text, host, entry.write) === "sent") return "taken";
          }
          if (host && deps.synced && !deps.synced()) throw new Error(`${host} has not listed its sessions in this run, so ${session.slice(0, 8)} may still be there`);
          return "gone";
        };
        const failure: unknown = await daemon().then(end => end === "taken" ? undefined : new Gone("The daemon has no such session."), (error: unknown) => error);
        if (failure === undefined || await this.toThread(entry, text, failure)) return;
        if (failure instanceof Gone) deps.log(`messages: ${session.slice(0, 8)} is not a session the daemon${host ? ` on ${host}` : ""} has or can reopen; message ${entry.id} dropped`);
        throw failure;
      },
      copy: async (entry, since) => {
        const state = await this.copyState(entry, since);
        return state === "busy" ? "unknown" : state;
      },
      final: error => error instanceof Gone ? error.message : null,
      maxMisses: MAX_MISSES,
      maxUnknownMs: MAX_UNKNOWN_MS,
      ...deps.spent ? { spent: deps.spent } : {},
      uncertain: isSendTimeout,
      // A pending-limit refusal is a wait like Full: send() logs it once with its counts, and the Whole system precheck reads that line as detail.
      quiet: error => error instanceof Full || error instanceof Moving || error instanceof UpdateWaited || pendingCounts(error) !== undefined,
      again: error => error instanceof UpdateWaited,
      held: async entry => {
        const park = deps.slotPark ? await deps.slotPark(entry.threadId).catch(() => null) : null;
        const parkedSince = this.parked.get(entry.id);
        if (park && parkedSince === undefined) {
          this.parked.set(entry.id, this.now());
          this.waited.set(entry.id, "while this session waited for a pi-pool working slot");
          deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} waits with no try while the target ${slotParkWords(park)}`);
        } else if (!park && parkedSince !== undefined) {
          this.parked.delete(entry.id);
          deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} waited ${Math.round((this.now() - parkedSince) / 1000)} s while the target waited for a slot; it goes now`);
        }
        if (park) return true;
        const host = deps.reach && this.hostFor(entry.threadId, entry.root);
        if (!host) return false;
        const away = !(await deps.reach!(host)).online;
        const since = this.offline.get(entry.id);
        if (away && since === undefined) {
          this.offline.set(entry.id, this.now());
          this.waited.set(entry.id, `while ${host} read offline`);
          deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} waits with no try while ${host} reads offline`);
        } else if (!away && since !== undefined) {
          this.offline.delete(entry.id);
          deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} waited ${Math.round((this.now() - since) / 1000)} s while ${host} read offline; it goes now`);
        }
        return away;
      },
      changed: () => {},
    });
  }

  /**
   * Keeps `text` for `session` on disk and sends it in the background; resolves once it is on disk. A copy of a message still waiting for the
   * same target, with only its ISO times changed (`sendKey`), is the same message. `root` is started when the daemon does not find the target.
   * `kind` says what the sender meant it as (`AgentKind`), and `setAt` when the session set a wake.
   */
  async deliver(session: string, text: string, root?: string, kind: AgentKind = "message", setAt?: number): Promise<void> {
    await this.keep(session, text, root, kind, setAt);
  }

  /** `deliver`, answering the id of the entry that holds the message, or its first part when it goes in parts (`messageParts`). */
  private async keep(session: string, text: string, root?: string, kind: AgentKind = "message", setAt?: number): Promise<string> {
    const ids: string[] = [];
    for (const part of messageParts(text)) ids.push(await this.keepOne(session, part, root, kind, setAt));
    return ids[0]!;
  }

  /**
   * `keepNow` after the keep before it for the same session ended, so its look for a waiting copy and its write are one step: two identical
   * submits in the same tick both went before (10-19 to 10-22: 15 groups of identical texts within 1 s, 18 extra copies).
   */
  private keepOne(session: string, text: string, root?: string, kind: AgentKind = "message", setAt?: number): Promise<string> {
    const run = (this.keeping.get(session) ?? Promise.resolve()).then(() => this.keepNow(session, text, root, kind, setAt));
    const done = run.then(() => {}, () => {});
    this.keeping.set(session, done);
    void done.then(() => { if (this.keeping.get(session) === done) this.keeping.delete(session); });
    return run;
  }

  private async keepNow(session: string, text: string, root?: string, kind: AgentKind = "message", setAt?: number): Promise<string> {
    const key = sendKey(session, text);
    const held = await this.outbox.pending(entry => entry.threadId === session && (entry.fingerprint === key || !!entry.bundle?.some(part => part.fingerprint === key)));
    if (held) return held.id;
    const id = `m-${randomUUID()}`;
    await this.outbox.submit({ id, threadId: session, text, images: [], mode: "steer", fingerprint: key, kind, ...root ? { root } : {}, ...setAt === undefined ? {} : { setAt } });
    return id;
  }

  /**
   * Keeps a send the daemon refused for its pending limit (`QueuedSend`) and delivers it once the target has room, after the messages to it that
   * wait here already. The target is marked full first, so the outbox reads get_state for room before it sends and gets no second refusal.
   */
  async queue(send: QueuedSend): Promise<QueuedReceipt> {
    const ahead = (await this.outbox.waiting(send.session)).length;
    const limit = send.limit ?? this.full.get(send.session) ?? DAEMON_PENDING_LIMIT;
    if (send.behind && !ahead) return { deliveryStatus: "clear", target: limit, ahead };
    if (send.pending !== undefined) this.full.set(send.session, limit);
    const pending = send.pending ?? (await this.deps.target(send.session, this.hostFor(send.session, send.root)).catch(() => null))?.unfinished;
    const id = await this.keep(send.session, queuedText(send.from, send.role, send.text), send.root);
    this.deps.log(`outbox ${this.where(send.session)}: queued ${id} from ${send.from.name} (${send.from.id.slice(0, 8)}) while the target held ` +
      `${pending ?? "an unknown number of"} of ${limit} pending, ${ahead} ahead of it here`);
    return { deliveryStatus: "queued", id, ...pending === undefined ? {} : { pending }, target: limit, ahead };
  }

  /**
   * The entry's send: its own messages (its bundle, else itself) less the ones proved needless, then the queued messages behind it in its lane
   * that fit with them under the daemon's limit, in order (see the rule at the top of this file). Obsolete when none of its own is left.
   */
  private async merge(entry: Stored): Promise<Obsolete | Merge> {
    const session = entry.threadId;
    const parts: Bundled[] = [];
    const proofs: string[] = [];
    for (const part of entry.bundle ?? [partOf(entry)]) {
      const proof = await this.obsolete(session, part);
      if (!proof) { parts.push(part); continue; }
      if (!entry.bundle) return proof;
      proofs.push(proof.obsolete);
      this.deps.log(`outbox ${this.where(session)}: ${part.id} inside ${entry.id} obsolete, not sent: ${proof.obsolete}`);
    }
    if (!parts.length) return { obsolete: `every message in it is needless: ${proofs.join("; ")}` };
    const now = this.now();
    const joined: Stored[] = [];
    const settled: Settled[] = [];
    const lane = await this.outbox.waiting(session);
    // A resend of a try whose answer never came goes under that try's command id, and the daemon keeps the text that try sent, so it takes in
    // nothing more (src/daemon-write.ts).
    for (const other of entry.write?.again ? [] : lane.slice(lane.findIndex(item => item.id === entry.id) + 1)) {
      if (other.state !== "queued" || other.sentAt !== undefined || other.root !== entry.root) break;
      const theirs = other.bundle ?? [partOf(other)];
      const proof = other.bundle ? undefined : await this.obsolete(session, theirs[0]!);
      if (proof) { settled.push({ id: other.id, note: proof.obsolete }); continue; }
      if (bundleText([...parts, ...theirs], now).length > DAEMON_MESSAGE_LIMIT - PART_ROOM) break;
      parts.push(...theirs);
      joined.push(other);
    }
    if (!entry.bundle && !joined.length) return { joined, settled };
    const kinds = new Set(parts.map(part => part.kind));
    return { change: { text: bundleText(parts, now), bundle: parts, kind: kinds.size === 1 ? parts[0]!.kind : "message" }, joined, settled };
  }

  /** Ends the messages a send took along or proved needless (`merge`), once the entry that carries them is on disk with its new text. */
  private async took(entry: Stored, merged: Merge): Promise<void> {
    const where = this.where(entry.threadId);
    for (const { id, note } of merged.settled) {
      this.deps.log(`outbox ${where}: ${id} obsolete, not sent: ${note}`);
      await this.outbox.settle(id, note);
    }
    if (!merged.joined.length) return;
    const count = merged.change!.bundle!.length;
    this.deps.log(`outbox ${where}: ${entry.id} carries ${count} queued messages in one send, taking in ${merged.joined.map(other => other.id).join(", ")}`);
    for (const other of merged.joined) await this.outbox.settle(other.id, `it went inside ${entry.id} with ${count - 1} ${count === 2 ? "other" : "others"}`);
  }

  /** The proof that a queued message need not go (see the rule at the top of this file), or undefined when it goes. */
  private async obsolete(session: string, part: Bundled): Promise<Obsolete | undefined> {
    const file = await this.deps.fileOf(session).catch(() => null);
    const stop = await this.deps.stopped?.(session, file).catch(() => null);
    const kind = part.kind;
    if (stop && (stop.record === "delete" || (kind !== "message" && !setAfter(stop, part)))) return { obsolete: stop.record === "delete" ? stop.reason : `${stop.reason}, and it is a ${kind}` };
    const key = replaceableKey(part.text);
    const newer = key === undefined ? undefined : (await this.outbox.waiting(session)).find(other => other.at > part.at && replaceableKey(other.text) === key);
    if (newer) return { obsolete: `the newer report ${newer.id} with the replaceable key "${key}" waits behind it` };
    if (!file) return undefined;
    const text = part.text.trim();
    const wake = wakeOf(text);
    const landed = await messageAt(file, part.at, other => { const sent = unaged(other).trim(); return sent === text || (wake !== undefined && wakeOf(sent) === wake); })
      .catch(() => null);
    if (landed === null) return undefined;
    return { obsolete: `${wake ? `a wake for the same ${wake}` : "the same message"} landed in the target's file at ${new Date(landed).toISOString()}, after it was queued` };
  }

  /**
   * One send of entry `id`, queued at `at`. Its line after a move counts only its own wait, from the refusal or its queue time if later: on
   * 10-26 a wake to reasons-fix (01a172c1) met "closing" at 05:59:53Z and went through the parent 2 s later, which left the move on record,
   * and the next wake, queued at 06:07:22.6Z and sent 0.4 s later, read "went after its target's worker was closing for 450 s".
   */
  private async send(session: string, id: string, at: number, text: string, host: string | null, write?: WriteSlot): Promise<"sent" | "gone"> {
    let sent: "sent" | "gone";
    try { sent = await this.deps.send(session, text, host, write); } catch (error) {
      const window = await this.deps.updateWindow?.(host, error).catch(() => null);
      if (window) {
        const since = this.now();
        this.deps.log(`outbox ${this.where(session)}: ${id} met the daemon's update ${window.kind}; it and the sends after it wait for it to end`);
        const end = await window.ended;
        const seconds = Math.round((this.now() - since) / 1000);
        if (!windowEnded(end)) {
          this.deps.log(`outbox ${this.where(session)}: the wait for the daemon's update ${window.kind} ${end === "gave up" ? "gave up" : "was cancelled"} after ${seconds} s; ${id} is tried again as any failed send`);
          throw error;
        }
        this.deps.log(`outbox ${this.where(session)}: the daemon's update ${window.kind} ended (${end}) after ${seconds} s; ${id} goes again`);
        throw new UpdateWaited(`the daemon's update ${window.kind} ended (${end})`);
      }
      const doing = moveOf(error);
      if (doing) {
        if (!this.moving.has(session)) {
          this.moving.set(session, { doing, since: this.now() });
          this.deps.log(`outbox ${this.where(session)}: the target's worker is ${doing}; ${id} and the sends after it wait until get_state reads it`);
        }
        throw new Moving(error instanceof Error ? error.message : String(error));
      }
      const counts = pendingCounts(error);
      if (counts && !this.full.has(session)) {
        this.full.set(session, counts.limit);
        this.deps.log(`outbox ${this.where(session)}: the target is full at ${counts.pending} of ${counts.limit} pending; ${id} and the sends after it wait until it holds fewer`);
      }
      throw error;
    }
    const moved = this.moving.get(session);
    if (moved) {
      this.moving.delete(session);
      if (sent === "sent") this.deps.log(`outbox ${this.where(session)}: ${id} went after its target's worker was ${moved.doing} for ${Math.round((this.now() - Math.max(moved.since, at)) / 1000)} s`);
    }
    return sent;
  }

  /** The session as a subagent, from the spawn record beside its file, else from its row on a box's list (`AgentOutboxDeps.subagentOf`). */
  private async subagent(session: string): Promise<StoppedSubagent | null> {
    const file = await this.deps.fileOf(session).catch(() => null);
    return (file ? await stoppedSubagent(file) : null) ?? await this.deps.subagentOf?.(session).catch(() => null) ?? null;
  }

  /** `act` once the send before it into the same tree (`treeOf`) ended. */
  private async inTree<T>(session: string, act: () => Promise<T>): Promise<T> {
    const tree = treeOf(await this.deps.fileOf(session).catch(() => null)) ?? session;
    const run = (this.trees.get(tree) ?? Promise.resolve()).then(act);
    const done = run.then(() => {}, () => {});
    this.trees.set(tree, done);
    void done.then(() => { if (this.trees.get(tree) === done) this.trees.delete(tree); });
    return run;
  }

  /**
   * The box that runs the session, null for this box: the box whose list holds it, else its tree root's, since a tree's sessions share one
   * worker. A subagent its parent deleted leaves its box's list, and on 10-20 the 08:20:09Z wake for the Mac's cs-stage (01a157d9), deleted
   * at 07:51:44Z and gone from the Mac's 08:06:15Z full list, went to this box's daemon and was dropped as unknown there.
   */
  hostFor(session: string, root?: string): string | null {
    return this.deps.hostOf?.(session) ?? (root ? this.deps.hostOf?.(root) : null) ?? null;
  }

  /**
   * Hands a message the daemon did not take to pi-host when its target is a live pi-host thread (`AgentOutboxDeps.thread`). False when it is
   * none or pi-host did not answer, so `failure` stands and the entry is tried again, and for a closed outbox, a wait or a send that timed
   * out, which only a session the daemon has can cause.
   */
  private async toThread(entry: Stored, text: string, failure: unknown): Promise<boolean> {
    if (!this.deps.thread || failure instanceof Closed || failure instanceof Full || failure instanceof Moving || failure instanceof UpdateWaited || pendingCounts(failure) !== undefined || isSendTimeout(failure)) return false;
    if (!await this.deps.thread(entry.threadId, text, entry.id).catch(() => false)) return false;
    this.deps.log(`outbox ${this.where(entry.threadId)}: ${entry.id} went through pi-host, since its target is a pi-host thread (the daemon: ${failure instanceof Error ? failure.message : String(failure)})`);
    return true;
  }

  /** The session's short id, and the box that runs it when that is another box. */
  private where(session: string): string {
    const host = this.deps.hostOf?.(session) ?? null;
    return `${session.slice(0, 8)}${host ? ` on ${host}` : ""}`;
  }

  /** Throws Full while a target the daemon refused as full still reads as full, or does not answer; a target with no worker has room. */
  private async room(session: string, id: string, host: string | null): Promise<void> {
    // The daemon refuses get_state too while the worker moves; a target that reads running or gone takes the send.
    if (this.moving.has(session) && await this.deps.target(session, host).catch(() => null) === null) throw new Moving(`the target's worker is still ${this.moving.get(session)!.doing}`);
    const limit = this.full.get(session);
    if (limit === undefined) return;
    const target = await this.deps.target(session, host).catch(() => null);
    const unfinished = target === null ? undefined : target.unfinished ?? 0;
    if (unfinished === undefined || unfinished >= limit) throw new Full(`the target holds ${unfinished ?? "an unknown number of"} unfinished messages, limit ${limit}`);
    this.full.delete(session);
    this.deps.log(`outbox ${this.where(session)}: the target has room, ${unfinished} of ${limit} unfinished; sending ${id}`);
  }

  /** Where a copy that may have gone is: in the target's file, in its worker's queue, held while the target is busy, in neither, or unknown. */
  private async copyState(entry: Stored, since: number): Promise<"landed" | "queued" | "busy" | "absent" | "unknown"> {
    const session = entry.threadId;
    const host = this.hostFor(session, entry.root);
    const file = await this.deps.fileOf(session).catch(() => null);
    const sent = (other: string) => unaged(other).trim() === entry.text.trim();
    if (file && await messageAt(file, since, sent)) return "landed";
    let target = await this.deps.target(session, host).catch(() => null);
    if (target === null && await this.deps.open?.(session).catch(() => false)) {
      this.deps.log(`outbox ${this.where(session)}: get_state did not answer for ${entry.id}, and the target had no worker; opened it from its file`);
      target = await this.deps.target(session, host).catch(() => null);
    }
    if (target === null) return "unknown";
    if (target.queued.some(item => item === entry.text || item === QUEUED_PREFIX + entry.text || item.includes(entry.text))) return "queued";
    // The worker may have written it between the file read and the queue read.
    if (file && await messageAt(file, since, sent)) return "landed";
    // On 10-16 at 10:16Z and 22:53Z such a copy was still with the supervisor after a run of timeouts, and a resend made 4 extra wake copies.
    if (!target.busy) return "absent";
    // A busy target that took a later agent message took its messages in order, so a copy in neither place was lost: on 10-19 a head to
    // 01a15427 on the Mac timed out at 16:42:47Z and never landed, 6 later messages landed at 16:44:40Z, and the head held 15 messages for an hour.
    const later = file ? await messageAt(file, since, () => true).catch(() => null) : null;
    if (later === null) return "busy";
    this.deps.log(`outbox ${this.where(session)}: ${entry.id} from the send at ${new Date(since).toISOString()} is in neither the target's file nor its queue, ` +
      `while an agent message landed after it at ${new Date(later).toISOString()}; it was lost, so it goes again`);
    return "absent";
  }

  /** Stops delivery and waits for the sends out now, which take at most the daemon's 30 s send_message timeout. */
  close(): Promise<void> { return this.outbox.close(true); }
}
