/**
 * The account pool as the account chips show it, one answer per thread and model, shared by every chip that shows it. A chip that asks
 * while a read of its thread is on its way takes that read, and one that asks within `READ_AGAIN_MS` of the last read takes its answer:
 * the server answers from the view it kept and sends an `accounts` event when its read behind the answer finds a change, and the chips'
 * own timers read it again. The calls go through client.ts, so each writes its timing line, a first read as his wait and a read behind a
 * shown chip as a refresh.
 */
import { get, type Wait } from "$lib/api/client";
import { READ_AGAIN_MS } from "$lib/api/read-ahead";
import type { AccountsView } from "$lib/api/shared/types.ts";

export type PoolOf = { thread: string | null; model: string | null };

/** One thread's answer: when its last read left the page (`performance.now()`), the answer, and the read on its way. */
type Entry = { left: number; value?: AccountsView; flight?: Promise<AccountsView> };

const entries = new Map<string, Entry>();
/**
 * The threads whose pool answered once, so a read of one after its answer left `entries` still goes as a refresh behind a shown chip. A key
 * costs bytes, and the answer it replaces about 44 K characters: a page on live :5184 kept 14 answers, 621 K characters, after 40 thread opens
 * (p466, run p466wk-dose2).
 */
const answered = new Set<string>();

/**
 * How a chip reads: `held` takes the page's answer while it is under `READ_AGAIN_MS` old or the read on its way, `again` asks the server
 * however new that answer is, as after the live socket opened, and `fresh` has the server read the pool itself, for a chip that shows the
 * owner's own change. All but `fresh` say `kept=1`: the server answers at once the view it kept, also one from before a pool change, and
 * sends the pool's new view in an `accounts` event.
 */
export type ChipRead = "held" | "again" | "fresh";

/**
 * Whether `next` may replace `held`: it is the pool of another tree or model, or the pool gave it no earlier than `held`. `checkedAt` is
 * the views' revision, so an answer that comes after the event with a newer view, on its other connection, does not put the old one back.
 */
export const replaces = (next: AccountsView, held: AccountsView | null | undefined): boolean =>
  !held || held.sessionId !== next.sessionId || held.model?.id !== next.model?.id || !(Date.parse(next.checkedAt) < Date.parse(held.checkedAt));

const param = (name: string, value: string | null) => `${name}=${encodeURIComponent(value ?? "")}`;
/** The thread's path, with no empty parameter. */
const pathOf = ({ thread, model }: PoolOf, fresh: boolean): string => {
  const parts = [...(thread ? [param("thread", thread)] : []), ...(model ? [param("model", model)] : []), fresh ? "fresh=1" : "kept=1"];
  return `/api/accounts?${parts.join("&")}`;
};

/** The pool for `of`, read as `read` says. Only `held` joins a read on its way, which may have left before a change or the socket's open. */
export function accountsView(of: PoolOf, read: ChipRead = "held"): Promise<AccountsView> {
  const key = `${of.thread ?? ""}\u0000${of.model ?? ""}`;
  const now = performance.now();
  for (const [held, { left, flight }] of entries) if (!flight && now - left >= READ_AGAIN_MS) entries.delete(held);
  let entry = entries.get(key);
  if (!entry) entries.set(key, (entry = { left: -Infinity }));
  if (entry.flight && read === "held") return entry.flight;
  if (read === "held" && entry.value && now - entry.left < READ_AGAIN_MS) return Promise.resolve(entry.value);
  const mine = entry;
  mine.left = now;
  const wait: Wait | undefined = answered.has(key) && read !== "fresh" ? { background: "shown" } : undefined;
  const flight: Promise<AccountsView> = get<AccountsView>({ path: pathOf(of, read === "fresh") }, wait).then(view => {
    if (mine.flight === flight && replaces(view, mine.value)) mine.value = view;
    answered.add(key);
    return view;
  }).finally(() => {
    if (mine.flight === flight) mine.flight = undefined;
  });
  mine.flight = flight;
  return flight;
}

/**
 * Takes the server's `accounts` event for `of`, the pool view it read behind an answer it gave from what it kept (server/accounts.ts
 * `threadView`), as the answer a chip that asks within `READ_AGAIN_MS` gets.
 */
export function keepPushed(of: PoolOf, view: AccountsView): void {
  const entry = entries.get(`${of.thread ?? ""}\u0000${of.model ?? ""}`);
  if (entry && !entry.flight && replaces(view, entry.value)) entry.value = view;
}

/** How many threads the page keeps an answer or a read for, and the characters of JSON its answers hold (test/accounts/views-held.test.ts). */
export function heldViews(): { entries: number; chars: number } {
  let chars = 0;
  for (const { value } of entries.values()) chars += value ? JSON.stringify(value).length : 0;
  return { entries: entries.size, chars };
}
