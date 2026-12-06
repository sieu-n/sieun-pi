import { LIVE_GAP_MS } from "../../src/checkin-steps.ts";
import { turnError } from "../../src/shared/credential-wait.ts";
import { poolSlot } from "../../src/shared/chat-feed.ts";
import { turnErrorCause } from "../../src/turn-error.ts";

/**
 * The Prime chats and jobs whose turns all fail, for the Chat system duty (d9, chat-system.ts) metric `turns_failing_30m`. From 12-04 16:55Z to
 * 12-06 15:55Z slack green guy failed 393 turns on its Manual pi-pool account claude-virev11, which had lost its Team seat, and no duty
 * flagged it: d9 read a transcript only for a chat on its push list, and its board read as owned. This reads every Prime chat and every job
 * that worked in the last RECENT_MS.
 */

/** How long a run of failed turns with one cause lasts before it counts: LIVE_GAP_MS, 30 min. */
export const FAILING_MS = LIVE_GAP_MS;
/** A run counts only while its last failure is this recent, d9's 2 h period, so a session that stopped and nobody asks again drops out. */
export const RECENT_MS = 2 * 60 * 60_000;
/** How much of a transcript's end the read covers: a failed turn writes a few KB, so 1 MB holds hundreds of them. */
export const FAILING_TAIL_BYTES = 1_000_000;

/** A run of failed turns at a transcript's end: first and last failure, how many, the last error text and its cause in words. */
export interface FailingRun { since: number; last: number; turns: number; error: string; cause: string }

/** A Prime chat or job whose turns fail (`failingRun`): the chat it belongs to, its session id and name, and whether it is a job. */
export interface FailingSession extends FailingRun { chat: string; session: string; name: string; job: boolean }

const ms = (iso: string | undefined): number => { const at = Date.parse(iso ?? ""); return Number.isFinite(at) ? at : 0; };

/**
 * The failed model turns at the end of a transcript's lines that share one cause (`turnErrorCause`), when the first of them is FAILING_MS old
 * or older and the last is at most RECENT_MS old. A turn that did not fail ends the run, and so does a pi-pool slot wait, since Prime sleeps
 * until the slot and d7 counts that wait. A new cause starts a new run.
 */
export function failingRun(lines: readonly string[], now: number): FailingRun | undefined {
  let run: FailingRun | undefined;
  for (const line of lines) {
    if (!line.includes('"role":"assistant"')) continue;
    let entry: { type?: string; timestamp?: string; message?: { role?: string; stopReason?: string; errorMessage?: unknown; diagnostics?: unknown } };
    try { entry = JSON.parse(line) as typeof entry; } catch { continue; }
    if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
    const error = entry.message.stopReason === "error" ? turnError(entry.message) ?? "error" : undefined;
    if (error === undefined || poolSlot(error) !== null || /waiting for an account slot/i.test(error)) { run = undefined; continue; }
    const at = ms(entry.timestamp);
    const cause = turnErrorCause(error);
    run = run && run.cause === cause ? { ...run, last: at, turns: run.turns + 1, error } : { since: at, last: at, turns: 1, error, cause };
  }
  return run && now - run.since >= FAILING_MS && now - run.last <= RECENT_MS ? run : undefined;
}

const minute = (at: number): string => `${new Date(at).toISOString().slice(0, 16)}Z`;

/** The flagged line of one failing session: what it is, its session id, since when, how many turns and the cause. */
export const failingLine = (entry: FailingSession, chatName: string): string =>
  `turns_failing: ${entry.job ? `job "${entry.name}" of ${chatName}` : `chat ${chatName}`} (${entry.session}) has failed every turn since ` +
  `${minute(entry.since)} on one error, ${entry.turns} failed ${entry.turns === 1 ? "turn" : "turns"}, the last at ${minute(entry.last)}: ${entry.cause}`;
