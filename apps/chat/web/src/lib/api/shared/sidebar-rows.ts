/**
 * A sidebar change as the rows that changed, for a page that holds the sidebar before it. Until 11-30 every change sent the whole sidebar
 * to every open page: on live :5184 a socket that watched nothing got 35 `sidebar` events of 18 KB in one minute, 640 KB, and each
 * differed from the one before in 1 to 4 rows and only in `status`, `working` and `commStatus`
 * (~/work/p466-mac-memory/sidebar-rows/measure.md). The page parsed each one and replaced its whole sidebar.
 *
 * The server makes the change with `sidebarRows` and the page applies it with `sidebarAfter` (server/app.ts `sidebarNow`,
 * stores.svelte.ts). test/server/sidebar-rows.test.ts applies each change a fixture server sends and compares the result with
 * `GET /api/sidebar`.
 */
import type { ConversationId, ConversationSummary, SavedLayout, Sidebar } from "../types.ts";

/** The sidebar's lists of rows. A room sits in one of them, the one its kind names. */
export const SIDEBAR_LISTS = ["solo", "channels", "dms"] as const;
export type SidebarList = (typeof SIDEBAR_LISTS)[number];

export interface SidebarRows {
  /** The rows that changed or came new, each whole. */
  rows?: ConversationSummary[];
  /** Each list a row joined, left or moved in, as its ids in their new order. A row its list names no more is gone. */
  order?: Partial<Record<SidebarList, ConversationId[]>>;
  /** The open For you count, when it changed. */
  forYou?: number;
  /** The owner's layout, when he saved one. On 11-30 his was 1.8 KB of the sidebar's 17.8 KB. */
  layout?: SavedLayout;
}

const sameIds = (left: readonly ConversationSummary[], right: readonly ConversationSummary[]): boolean =>
  left.length === right.length && left.every((row, index) => row.id === right[index]!.id);

/** Every field of a sidebar a change has no name for, as text: none on 11-30, and a field added later goes whole until a change names it. */
const restOf = ({ solo: _solo, channels: _channels, dms: _dms, forYou: _forYou, layout: _layout, ...rest }: Sidebar): string => JSON.stringify(rest);

/**
 * What changed from `before` to `after`, with no field when they are equal. Null when only the whole sidebar says it: a field a change
 * has no name for differs, the layout is gone, which the server never does, or a sidebar lists one room twice.
 */
export function sidebarRows(before: Sidebar, after: Sidebar): SidebarRows | null {
  if (restOf(before) !== restOf(after) || (before.layout && !after.layout)) return null;
  const was = new Map<ConversationId, string>();
  for (const list of SIDEBAR_LISTS) for (const row of before[list]) was.set(row.id, JSON.stringify(row));
  if (was.size !== SIDEBAR_LISTS.reduce((count, list) => count + before[list].length, 0)) return null;
  const seen = new Set<ConversationId>();
  const rows: ConversationSummary[] = [];
  const order: Partial<Record<SidebarList, ConversationId[]>> = {};
  for (const list of SIDEBAR_LISTS) {
    for (const row of after[list]) {
      if (seen.has(row.id)) return null;
      seen.add(row.id);
      if (was.get(row.id) !== JSON.stringify(row)) rows.push(row);
    }
    if (!sameIds(before[list], after[list])) order[list] = after[list].map(row => row.id);
  }
  return {
    ...(rows.length ? { rows } : {}),
    ...(Object.keys(order).length ? { order } : {}),
    ...(before.forYou !== after.forYou ? { forYou: after.forYou } : {}),
    ...(after.layout && JSON.stringify(before.layout) !== JSON.stringify(after.layout) ? { layout: after.layout } : {}),
  };
}

/** Whether a change names nothing, so the two sidebars it was made from are equal. */
export const noSidebarChange = (change: SidebarRows): boolean => !change.rows && !change.order && change.forYou === undefined && !change.layout;

/**
 * The sidebar after `change`, for the sidebar the change was made from. A row and a list the change leaves alone are the same objects as
 * before, so a reader that compares them sees no change.
 */
export function sidebarAfter(before: Sidebar, change: SidebarRows): Sidebar {
  const changed = new Map((change.rows ?? []).map(row => [row.id, row]));
  const held = change.order ? new Map(SIDEBAR_LISTS.flatMap(list => before[list]).map(row => [row.id, row])) : undefined;
  const list = (name: SidebarList): ConversationSummary[] => {
    const ids = change.order?.[name];
    if (ids) return ids.flatMap(id => changed.get(id) ?? held?.get(id) ?? []);
    return before[name].some(row => changed.has(row.id)) ? before[name].map(row => changed.get(row.id) ?? row) : before[name];
  };
  return {
    ...before, solo: list("solo"), channels: list("channels"), dms: list("dms"),
    ...(change.forYou !== undefined ? { forYou: change.forYou } : {}), ...(change.layout ? { layout: change.layout } : {}),
  };
}
