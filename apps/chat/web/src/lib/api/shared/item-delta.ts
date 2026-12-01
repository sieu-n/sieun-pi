/**
 * A change to an item as what changed in it, for a reader that holds the item before the change. A running turn is one item that holds
 * every step so far, and until 12-01 each new step sent that item whole to every page that watched its thread, which then wrote it whole
 * to IndexedDB: in 10 minutes left on #sw-factory-build on 11-30 the turn items of four job threads were 8.1 MB of the 10.2 MB the page
 * wrote, 59 to 147 times each at 12 to 34 KB (~/work/p466-mac-memory/p466-fix-kept-answers/report.md, run p466-idb-after2), and the same
 * text came over the socket first.
 *
 * The server makes a change with `itemsDelta` and numbers each list it sends (server/threads.ts `liveList`), and the page applies it with
 * `LiveItems` (live.svelte.ts), which asks for the list whole when it does not hold the one a change follows. page-store.ts writes an
 * item's change to IndexedDB with `itemDelta` and folds it back with `itemAfter`. test/server/turn-steps.test.ts runs a turn on a fixture
 * server and compares what a page folds with the whole list at each step.
 */
import type { ConversationId, Item } from "../types.ts";

/**
 * What changed in one item. A text or list change names the length it follows (`was`), so a change applied to another version of the
 * item than the one it was made from is refused and never leaves a hole.
 */
export interface ItemDelta {
  id: string;
  /** Fields with a new value, each whole. */
  set?: Record<string, unknown>;
  /** Fields the item holds no more. */
  unset?: string[];
  /** Text fields that grew at their end, as the length before and the characters added. */
  text?: Record<string, [was: number, added: string]>;
  /** List fields, as the length before, the length now and each element that is new or differs, by its place. */
  list?: Record<string, { was: number; length: number; at: [place: number, value: unknown][] }>;
}

type Fields = Record<string, unknown>;
/** Anything with an id changes as an item does: a timeline item, and a kept page's item of any cache (page-store.ts). */
type Listed = { readonly id: string };

/** Whether two JSON values are equal. A field that is undefined counts as absent, as JSON writes it. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let at = 0; at < a.length; at++) if (!sameJson(a[at], b[at])) return false;
    return true;
  }
  const left = a as Fields;
  const right = b as Fields;
  let fields = 0;
  for (const key in left) {
    if (left[key] === undefined) continue;
    if (!sameJson(left[key], right[key])) return false;
    fields += 1;
  }
  for (const key in right) if (right[key] !== undefined) fields -= 1;
  return fields === 0;
}

/** What changed from `before` to `after`, two versions of one item; undefined when they are equal. */
export function itemDelta<T extends Listed>(before: T, after: T): ItemDelta | undefined {
  const was = before as unknown as Fields;
  const now = after as unknown as Fields;
  const delta: ItemDelta = { id: after.id };
  for (const key in now) {
    const value = now[key];
    const old = was[key];
    if (value === undefined || sameJson(old, value)) continue;
    if (typeof old === "string" && typeof value === "string" && old && value.startsWith(old)) (delta.text ??= {})[key] = [old.length, value.slice(old.length)];
    else if (Array.isArray(old) && Array.isArray(value)) {
      const at: [number, unknown][] = [];
      for (let place = 0; place < value.length; place++) if (place >= old.length || !sameJson(old[place], value[place])) at.push([place, value[place]]);
      (delta.list ??= {})[key] = { was: old.length, length: value.length, at };
    } else (delta.set ??= {})[key] = value;
  }
  for (const key in was) if (was[key] !== undefined && now[key] === undefined) (delta.unset ??= []).push(key);
  return delta.set || delta.unset || delta.text || delta.list ? delta : undefined;
}

/**
 * The item after `delta`, or undefined when `before` is not the version the change was made from, as far as the change can tell. Every
 * field and list element the change leaves alone is the same object as before, so a reader that compares them sees no change.
 */
export function itemAfter<T extends Listed>(before: T, delta: ItemDelta): T | undefined {
  if (before.id !== delta.id) return undefined;
  const next: Fields = { ...(before as unknown as Fields) };
  for (const key of delta.unset ?? []) delete next[key];
  Object.assign(next, delta.set);
  for (const [key, [was, added]] of Object.entries(delta.text ?? {})) {
    const old = next[key];
    if (typeof old !== "string" || old.length !== was) return undefined;
    next[key] = old + added;
  }
  for (const [key, change] of Object.entries(delta.list ?? {})) {
    const old = next[key];
    if (!Array.isArray(old) || old.length !== change.was) return undefined;
    const list: unknown[] = old.slice(0, change.length);
    for (const [place, value] of change.at) {
      if (place > list.length || place >= change.length) return undefined;
      list[place] = value;
    }
    if (list.length !== change.length) return undefined;
    next[key] = list;
  }
  return next as unknown as T;
}

/**
 * What changed in a list of items: `ids` names every item of the list now, in order, when an item came, left or moved; `items` holds
 * each that is new, whole; and `deltas` what changed in each of the others. An item neither holds is as before.
 */
export interface ItemsChange { ids?: string[]; items?: Item[]; deltas?: ItemDelta[] }
/** A change from the list a server numbered `base` to the one it numbers `rev`. */
export type ItemsDelta = ItemsChange & { base: number; rev: number };

/** What changed from the list `before` to the list `after`; undefined when they are equal. */
export function itemsDelta(before: readonly Item[], after: readonly Item[]): ItemsChange | undefined {
  const was = new Map(before.map(item => [item.id, item]));
  const items: Item[] = [];
  const deltas: ItemDelta[] = [];
  for (const item of after) {
    const old = was.get(item.id);
    if (!old || old.kind !== item.kind) items.push(item);
    else {
      const delta = itemDelta(old, item);
      if (delta) deltas.push(delta);
    }
  }
  const moved = before.length !== after.length || before.some((item, at) => item.id !== after[at]!.id);
  if (!moved && !items.length && !deltas.length) return undefined;
  return { ...(moved ? { ids: after.map(item => item.id) } : {}), ...(items.length ? { items } : {}), ...(deltas.length ? { deltas } : {}) };
}

/**
 * The live items a page holds of each thread it watches, as the socket brought them: the list a watch answered, numbered, and each change
 * since. A change that follows the list the page holds gives the changed items whole. Any other change follows a list the page missed, so
 * the page asks for the list whole (`ask`) and drops the changes that come before the answer, which holds them all: the server sends a
 * socket its events in order, and it numbers the answer after them.
 */
export class LiveItems {
  private readonly held = new Map<ConversationId, { rev: number; items: Map<string, Item> }>();

  constructor(private readonly ask: (conversation: ConversationId) => void) {}

  /** The whole list the server numbered `rev`. */
  whole(conversation: ConversationId, rev: number, items: readonly Item[]): void {
    this.held.set(conversation, { rev, items: new Map(items.map(item => [item.id, item])) });
  }

  /**
   * The items `change` changed, each whole and the others not named. Undefined when the page holds no list the change follows: it then
   * waits for a list it asked for, now or at an earlier change, or for its watch's answer.
   */
  changed(conversation: ConversationId, change: ItemsDelta): Item[] | undefined {
    const held = this.held.get(conversation);
    if (!held) return undefined;
    const ids = change.ids ?? [...held.items.keys()];
    const changed = change.base === held.rev ? this.fold(held.items, change, ids) : undefined;
    if (!changed) {
      this.held.delete(conversation);
      this.ask(conversation);
      return undefined;
    }
    this.held.set(conversation, { rev: change.rev, items: new Map(ids.map(id => [id, changed.get(id) ?? held.items.get(id)!])) });
    return [...changed.values()];
  }

  /** The changed items by id, or undefined when the held list lacks an item the change needs. */
  private fold(held: ReadonlyMap<string, Item>, change: ItemsChange, ids: readonly string[]): Map<string, Item> | undefined {
    const changed = new Map((change.items ?? []).map(item => [item.id, item]));
    for (const delta of change.deltas ?? []) {
      const old = held.get(delta.id);
      const item = old && itemAfter(old, delta);
      if (!item) return undefined;
      changed.set(item.id, item);
    }
    return ids.every(id => changed.has(id) || held.has(id)) ? changed : undefined;
  }

  /** The page watches the thread no more. */
  forget(conversation: ConversationId): void {
    this.held.delete(conversation);
  }

  /** The socket opened again: each watch answers its list whole. */
  clear(): void {
    this.held.clear();
  }
}
