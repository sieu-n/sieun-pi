/**
 * The account pool as the account chips show it, one answer per thread and model, shared by every chip that shows it. A chip that asks
 * while a read of its thread is on its way takes that read, and one that asks within `READ_AGAIN_MS` of the last read takes its answer:
 * the server answers from the view it kept and sends an `accounts` event when its read behind the answer finds a change, and the chips'
 * own timers read it again. The chips asked for in one task go out as one call: a channel
 * header shows one chip per agent member, and on 11-28 an open of #1124-cost-management read GET /api/accounts three times at once, and
 * a walk of live :5184 read it 12 times in 3 min (work/p324-dup-reads/live/r3). The calls go through client.ts, so each writes its timing
 * line, a first read as his wait and a read behind a shown chip as a refresh.
 */
import { get, type Wait } from "$lib/api/client";
import { READ_AGAIN_MS } from "$lib/api/read-ahead";
import type { AccountsView } from "$lib/api/shared/types.ts";

export type PoolOf = { thread: string | null; model: string | null };

/** One thread's answer: when its last read left the page (`performance.now()`), the answer, and the read on its way. */
type Entry = { left: number; value?: AccountsView; flight?: Promise<AccountsView> };
type Asked = { of: PoolOf; shown: boolean; resolve: (view: AccountsView) => void; reject: (error: unknown) => void };

const entries = new Map<string, Entry>();
/**
 * The threads whose pool answered once, so a read of one after its answer left `entries` still goes as a refresh behind a shown chip. A key
 * costs bytes, and the answer it replaces about 44 K characters: a page on live :5184 kept 14 answers, 621 K characters, after 40 thread opens
 * (p466, run p466wk-dose2).
 */
const answered = new Set<string>();
let asked: Asked[] = [];

const param = (name: string, value: string | null) => `${name}=${encodeURIComponent(value ?? "")}`;
/** The one-thread path as the chip read it before, with no empty parameter. */
const onePath = ({ thread, model }: PoolOf): string => {
  const parts = [...(thread ? [param("thread", thread)] : []), ...(model ? [param("model", model)] : [])];
  return `/api/accounts${parts.length ? `?${parts.join("&")}` : ""}`;
};

/** The pool for `of`; `fresh` reads it again however new the last answer is, as after the owner changed the thread's account. */
export function accountsView(of: PoolOf, fresh = false): Promise<AccountsView> {
  const key = `${of.thread ?? ""}\u0000${of.model ?? ""}`;
  const now = performance.now();
  for (const [held, { left, flight }] of entries) if (!flight && now - left >= READ_AGAIN_MS) entries.delete(held);
  let entry = entries.get(key);
  if (!entry) entries.set(key, (entry = { left: -Infinity }));
  if (entry.flight) return entry.flight;
  if (!fresh && entry.value && now - entry.left < READ_AGAIN_MS) return Promise.resolve(entry.value);
  const mine = entry;
  mine.left = now;
  const shown = answered.has(key);
  const flight: Promise<AccountsView> = new Promise<AccountsView>((resolve, reject) => {
    if (!asked.length) queueMicrotask(send);
    asked.push({ of, shown, resolve, reject });
  }).then(view => {
    mine.value = view;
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
  if (entry && !entry.flight) entry.value = view;
}

/** How many threads the page keeps an answer or a read for, and the characters of JSON its answers hold (test/accounts/views-held.test.ts). */
export function heldViews(): { entries: number; chars: number } {
  let chars = 0;
  for (const { value } of entries.values()) chars += value ? JSON.stringify(value).length : 0;
  return { entries: entries.size, chars };
}

/** Sends what the chips asked in this task: one thread as GET /api/accounts, several as GET /api/accounts/views. */
function send(): void {
  const batch = asked;
  asked = [];
  const wait: Wait | undefined = batch.every(one => one.shown) ? { background: "shown" } : undefined;
  if (batch.length === 1) {
    const [one] = batch;
    get<AccountsView>({ path: onePath(one!.of) }, wait).then(one!.resolve, one!.reject);
    return;
  }
  const path = `/api/accounts/views?${batch.map(({ of }) => `${param("thread", of.thread)}&${param("model", of.model)}`).join("&")}`;
  get<{ views: AccountsView[] }>({ path }, wait).then(({ views }) => {
    batch.forEach((one, i) => (views[i] ? one.resolve(views[i]!) : one.reject(new Error("The pool did not answer for this thread"))));
  }, (error: unknown) => batch.forEach(one => one.reject(error)));
}
