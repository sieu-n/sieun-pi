/**
 * Prime 429s of the last 24 h on accounts the pool already held as limited, for agent factory's Area review (area-review.ts `OWN_CHECKS`),
 * from pi-pool's log on this box (~/.config/pi-pool/pi-pool.log):
 *   prime_429s_on_held_24h: the `limited` and `limited_spooled` lines of a Prime session (a session id that does not start with
 *     "pi-durable:") whose account the pool held as limited, from a report more than 60 s earlier that no `limit_dropped` line ended.
 *     The target is 0. A 429 within 60 s of the hold is a request that was already in flight when the hold began.
 *
 * Before sieun-pi 984d91008 (p545, live 12-03 02:01Z) the hook handed a waiting Prime session the token of an account the pool held as
 * limited, and each slot wake sent one 429 per woken session: 2,268 of 2,751 Prime 429s in the 7 days to 12-02 hit such an account. After
 * the install the count was 0 an hour.
 *
 * Usage: node <apps/chat>/scripts/duties/pool-429s.ts [--log <pi-pool.log>] [--hours 24]
 * It prints the count with every line behind it. It runs with plain node (type stripping) and imports only node: modules and files beside
 * it, as area-review.ts does.
 */
import { closeSync, existsSync, openSync, readSync, statSync, createReadStream } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { light } from "./light.ts";
import { isMain } from "./main-module.ts";
import type { Light } from "../../web/src/lib/api/shared/duty.ts";

/** One Prime 429 on a held account: when, the session, the account, and since when the pool held it. */
export interface Held429 { at: number; session: string; account: string; heldSince: number }
/** The lines of the window, how many log lines the window held, or why the log could not be read. */
export interface Pool429s { onHeld: Held429[]; lines: number; notMeasured?: string }
interface Flag { kind: string; sig: string; excerpt: string }

const DAY_MS = 86_400_000;
/** A weekly hold lasts up to 7 days, so the read starts this long before the window to know which holds stood at its start. */
const HOLD_LOOKBACK_MS = 8 * DAY_MS;
/** A 429 this soon after the hold began came from a request already in flight. */
export const IN_FLIGHT_MS = 60_000;
const POOL_LOG = (): string => join(homedir(), ".config/pi-pool/pi-pool.log");
const QUOTED = 3;
const stamp = (ts: unknown): number => (typeof ts === "string" ? Date.parse(`${ts}Z`) : NaN);

/** A counter fed the log's JSON lines in order: lines before `since` only build the holds, and `result` gives the window's count. */
export function held429Counter(since: number): { add: (line: string) => void; result: () => Pool429s } {
  const holds = new Map<string, { since: number; until: number }>();
  const onHeld: Held429[] = [];
  let inWindow = 0;
  const add = (line: string): void => {
    if (!line.startsWith("{")) return;
    const isReport = line.includes('"event": "limited') || line.includes('"event": "limit_dropped"');
    if (!isReport) {
      if (line.length > 25 && stamp(line.slice(8, 27)) >= since) inWindow += 1;
      return;
    }
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const at = stamp(event.ts);
    if (!Number.isFinite(at)) return;
    if (at >= since) inWindow += 1;
    const key = `${String(event.provider ?? "anthropic")} ${String(event.account ?? "")}`;
    if (event.event === "limit_dropped") {
      holds.delete(key);
      return;
    }
    // A drained spool report writes `limited` again with its spool id; its `limited_spooled` line already counted it.
    if (event.event === "limited" && event.spool !== undefined) return;
    if (event.event !== "limited" && event.event !== "limited_spooled") return;
    const held = holds.get(key);
    const standing = held && held.until > at ? held : undefined;
    const session = String(event.session ?? "");
    if (at >= since && standing && at - standing.since > IN_FLIGHT_MS && !session.startsWith("pi-durable:")) {
      onHeld.push({ at, session, account: String(event.account ?? ""), heldSince: standing.since });
    }
    const until = stamp(event.until);
    if (Number.isFinite(until)) holds.set(key, { since: standing?.since ?? at, until: Math.max(until, standing?.until ?? 0) });
  };
  return { add, result: () => ({ onHeld, lines: inWindow }) };
}

/** Counts the Prime 429s on held accounts in `lines`, the log's JSON lines in order, from `since` on. Earlier lines only build the holds. */
export function countHeld429s(lines: Iterable<string>, since: number): Pool429s {
  const counter = held429Counter(since);
  for (const line of lines) counter.add(line);
  return counter.result();
}

/** The byte offset of the first line at or after `since` in a log whose lines start with `{"ts": "<ISO time>"`, by binary search. */
export function offsetAt(path: string, since: number): number {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4096);
    const lineTime = (at: number): { start: number; time: number } | undefined => {
      const read = readSync(fd, buffer, 0, buffer.length, at);
      const text = buffer.subarray(0, read).toString("utf8");
      const start = at === 0 ? 0 : text.indexOf("\n") + 1;
      if (at !== 0 && start === 0) return undefined;
      const time = stamp(text.slice(start + 8, start + 27));
      return Number.isFinite(time) ? { start: at + start, time } : undefined;
    };
    let low = 0;
    let high = statSync(path).size;
    while (high - low > 4096) {
      const mid = Math.floor((low + high) / 2);
      const found = lineTime(mid);
      if (found && found.time < since) low = mid;
      else high = mid;
    }
    return low;
  } finally {
    closeSync(fd);
  }
}

/** Reads pi-pool's log on this box from HOLD_LOOKBACK_MS before the window. A log that is not there gives a reason and no count. */
export async function readPool429s(now = Date.now(), log = POOL_LOG(), windowMs = DAY_MS): Promise<Pool429s> {
  if (!existsSync(log)) return { onHeld: [], lines: 0, notMeasured: `pi-pool's log ${log} is not on this box` };
  const since = now - windowMs;
  const lines = createInterface({ input: createReadStream(log, { start: offsetAt(log, since - HOLD_LOOKBACK_MS) }), crlfDelay: Infinity });
  const counter = held429Counter(since);
  for await (const line of lines) counter.add(line);
  return counter.result();
}

/** What the count adds to an Area review: its metric and light, and one item when it is above 0 with its first lines. */
export function pool429Review(agentId: string, read: Pool429s, command = `node ${join(homedir(), ".local/share/sieun-pi-apps-chat/current/apps/chat/scripts/duties/pool-429s.ts")}`): { metrics: Record<string, number>; flagged: Flag[]; lights: Light[] } {
  const label = "Prime 429s on held accounts, 24 h";
  if (read.notMeasured) {
    return { metrics: {}, lights: [light(label, undefined, "<=", 0)], flagged: [{ kind: "source_error", sig: `${agentId}:prime_429s_on_held:not_measured`, excerpt: `prime_429s_on_held_24h was not measured: ${read.notMeasured}` }] };
  }
  const count = read.onHeld.length;
  const flagged: Flag[] = [];
  if (count) {
    const quote = read.onHeld.slice(0, QUOTED).map(one => `${new Date(one.at).toISOString()} ${one.session} on ${one.account}, held since ${new Date(one.heldSince).toISOString()}`).join("; ");
    flagged.push({
      kind: "prime_429s_on_held", sig: `${agentId}:prime_429s_on_held`,
      excerpt: `${count} Prime 429${count === 1 ? "" : "s"} in the last 24 h hit an account the pool already held as limited, each a request the pool should not have sent. ` +
        `${count > QUOTED ? `The first ${QUOTED}` : "In full"}: ${quote}. Find which caller got that account's token while it was held. \`${command}\` prints every line.`,
    });
  }
  return { metrics: { prime_429s_on_held_24h: count }, lights: [light(label, count, "<=", 0, "", read.lines)], flagged };
}

if (isMain(import.meta.url)) {
  const { values } = parseArgs({ options: { log: { type: "string" }, hours: { type: "string" } } });
  const read = await readPool429s(Date.now(), values.log ?? POOL_LOG(), Number(values.hours ?? 24) * 3_600_000);
  process.stdout.write(`${JSON.stringify({ ...pool429Review("cli", read), ...read }, null, 1)}\n`);
}
