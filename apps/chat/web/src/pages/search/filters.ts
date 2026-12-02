/**
 * The search filters as one state, which the chip bar under the Cmd K box, the typed operators (operators.ts) and the full results
 * page's address all read and write (owner p115, msg mwomrz5y: "search에서 filter 직관적으로 할수 있어야됨 ... 일단 큰 소스 (by which
 * agent/user), in root message, in thread, diggen in some internal tool call"). A search looks in channels and DMs unless he says
 * otherwise (owner p284, msg mx28sns5: "i usually only want to search from either DM or Channel (also dont separate Channel and thread why
 * the fuck would you)"). The server's contract is GET /api/search with `from` and `place` as lists that it ORs
 * (~/work/p474-search-filters/contract.md).
 */
import type { SearchHas, SearchPlace } from "../../lib/api/types.ts";
import { shortDay, type Hit } from "./hit-view.ts";
import { dayString, nextDay } from "./operators.ts";

/** The places the page filters by. A reply is part of its room's place, so the server's `threads` is no place here. */
export type PagePlace = Exclude<SearchPlace, "threads">;

/**
 * The places in the bar's order, and where each one sits: a pill in the row, or a checkbox in the menu of the chip at the row's end
 * (FilterBar.svelte). Every hit sits in exactly one of them (server/search.ts SEARCH_PLACES).
 */
export const PLACES: readonly { id: PagePlace; label: string; detail: string; icon: string; at: "row" | "menu" }[] = [
  { id: "channels", label: "Channels", detail: "Posts and thread replies in channels", icon: "hash", at: "row" },
  { id: "dms", label: "DMs", detail: "Posts and thread replies in agents' DMs", icon: "messages", at: "row" },
  { id: "solo", label: "Solo", detail: "Solo rooms and your own chats", icon: "chat", at: "menu" },
  { id: "jobs", label: "Jobs", detail: "What agents did and said inside their work", icon: "robot", at: "menu" },
  { id: "tools", label: "Tool calls", detail: "Commands agents ran and their output", icon: "terminal", at: "menu" },
];
export const ROW_PLACES = PLACES.filter(place => place.at === "row");
export const MENU_PLACES = PLACES.filter(place => place.at === "menu");

/** The Has chip's choices, in the order its menu lists them, with the typed operator each one stands for. */
export const MARKS: readonly { id: SearchHas; label: string; short: string; typed: string }[] = [
  { id: "link", label: "Has a link", short: "Link", typed: "has:link" },
  { id: "reaction", label: "Has a reaction", short: "Reaction", typed: "has:reaction" },
  { id: "pin", label: "Pinned", short: "Pinned", typed: "has:pin" },
  { id: "saved", label: "Saved", short: "Saved", typed: "is:saved" },
];

/**
 * `from` holds `owner`, `agents` (anyone but the owner) or agent ids, OR-ed. `place` holds the lit places in the bar's order, OR-ed; with
 * none lit a search looks where `searchPlaces` says. `in` is a conversation id; `after` and `before` are YYYY-MM-DD days in KST.
 */
export type Filters = {
  from: readonly string[]; place: readonly PagePlace[]; in?: string | undefined; after?: string | undefined; before?: string | undefined;
  /** The Has chip's marks in MARKS order, AND-ed. */
  has: readonly SearchHas[];
};

export const NO_FILTERS: Filters = { from: [], place: [], has: [] };

export const hasFilters = (filters: Filters): boolean => !!(filters.from.length || filters.place.length || filters.in || filters.after || filters.before || filters.has.length);

const MARK_ORDER: readonly SearchHas[] = MARKS.map(mark => mark.id);
const isMark = (value: string): value is SearchHas => (MARK_ORDER as readonly string[]).includes(value);

export function toggleMark(filters: Filters, mark: SearchHas): Filters {
  const next = filters.has.includes(mark) ? filters.has.filter(one => one !== mark) : [...filters.has, mark];
  return { ...filters, has: MARK_ORDER.filter(one => next.includes(one)) };
}

const PLACE_ORDER: readonly PagePlace[] = PLACES.map(place => place.id);
const isPlace = (value: string): value is PagePlace => (PLACE_ORDER as readonly string[]).includes(value);
const inMenu = (place: PagePlace): boolean => MENU_PLACES.some(one => one.id === place);

/** The lit places with the menu's ones taken off, as the x on the menu's chip does. */
export const withoutMenuPlaces = (filters: Filters): Filters => ({ ...filters, place: filters.place.filter(place => !inMenu(place)) });

/**
 * The places a search asks the server for, which the request (`filterQuery`) and the page's own keystroke rows (`passes`) both read: the
 * lit ones; with none lit, one conversation whole when `in` names it, such as a job opened with "Search in this conversation", and
 * channels and DMs otherwise. An empty list asks for no place, which the server reads as every place.
 */
export function searchPlaces(filters: Filters): readonly PagePlace[] {
  if (filters.place.length) return filters.place;
  return filters.in ? [] : ROW_PLACES.map(place => place.id);
}

export function toggleFrom(filters: Filters, id: string): Filters {
  return { ...filters, from: filters.from.includes(id) ? filters.from.filter(one => one !== id) : [...filters.from, id] };
}

export function togglePlace(filters: Filters, place: PagePlace): Filters {
  const next = filters.place.includes(place) ? filters.place.filter(one => one !== place) : [...filters.place, place];
  return { ...filters, place: PLACE_ORDER.filter(one => next.includes(one)) };
}

/**
 * The place a hit sits in, by the rule the server filters with: a tool's output is `tools`, the rest of agents' work `jobs`, and a post or a
 * reply in a thread the place of its room.
 */
export function hitPlace(hit: Pick<Hit, "where" | "kind" | "conversation">): PagePlace {
  if (hit.where === "tool") return hit.kind === "tool" ? "tools" : "jobs";
  return hit.conversation.kind === "channel" ? "channels" : hit.conversation.kind === "dm" ? "dms" : "solo";
}

/**
 * The filter Backspace at the start of an empty field takes back, rightmost first in the bar's order: the place pills, From, In, Date, Has,
 * then the menu's places.
 */
export function withoutLast(filters: Filters): Filters {
  const last = filters.place.at(-1);
  if (last && inMenu(last)) return { ...filters, place: filters.place.slice(0, -1) };
  if (filters.has.length) return { ...filters, has: filters.has.slice(0, -1) };
  if (filters.after || filters.before) return { ...filters, after: undefined, before: undefined };
  if (filters.in) return { ...filters, in: undefined };
  if (filters.from.length) return { ...filters, from: filters.from.slice(0, -1) };
  if (filters.place.length) return { ...filters, place: filters.place.slice(0, -1) };
  return filters;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const list = (value: string | undefined): string[] => [...new Set((value ?? "").split(",").map(one => one.trim()).filter(Boolean))];

/**
 * The filters an address or a stored recent search holds, `from=owner,ag_vent&place=channels,jobs&in=&after=&before=&has=link,saved`; an
 * unknown place or mark, the server's `threads` place and a malformed day are dropped.
 */
export function readFilters(params: Readonly<Record<string, string | undefined>>): Filters {
  const named = list(params.place).filter(isPlace);
  return {
    from: list(params.from),
    place: PLACE_ORDER.filter(one => named.includes(one)),
    has: MARK_ORDER.filter(one => list(params.has).filter(isMark).includes(one)),
    ...(params.in ? { in: params.in } : {}),
    ...(params.after && DAY.test(params.after) ? { after: params.after } : {}),
    ...(params.before && DAY.test(params.before) ? { before: params.before } : {}),
  };
}

/** The address params of the filters, as comma lists, with unset ones left out: only the lit places, so a plain search reads `#/search?q=relay`. */
export function filterParams(filters: Filters): { from?: string; place?: string; in?: string; after?: string; before?: string; has?: string } {
  return {
    ...(filters.from.length ? { from: filters.from.join(",") } : {}),
    ...(filters.place.length ? { place: filters.place.join(",") } : {}),
    ...(filters.in ? { in: filters.in } : {}),
    ...(filters.after ? { after: filters.after } : {}),
    ...(filters.before ? { before: filters.before } : {}),
    ...(filters.has.length ? { has: filters.has.join(",") } : {}),
  };
}

/**
 * The filters as GET /api/search takes them: lists for `from` and `place`, which the client sends as comma lists. `place` is where the
 * search looks (`searchPlaces`), so it goes out with no place lit too.
 */
export function filterQuery(filters: Filters): { from?: string[]; place?: PagePlace[]; in?: string; after?: string; before?: string; has?: SearchHas[] } {
  const places = searchPlaces(filters);
  return {
    ...(filters.from.length ? { from: [...filters.from] } : {}),
    ...(places.length ? { place: [...places] } : {}),
    ...(filters.in ? { in: filters.in } : {}),
    ...(filters.after ? { after: filters.after } : {}),
    ...(filters.before ? { before: filters.before } : {}),
    ...(filters.has.length ? { has: [...filters.has] } : {}),
  };
}

const KST_MS = 9 * 3_600_000;
/** The start of a KST day in ms, as the server reads `after` and `before` (server/search.ts `dayStart`). */
const kstDayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`) - KST_MS;

/**
 * Whether the page can tell for itself that a hit passes the filters, so the Cmd K keystroke rows (local-index.ts) show only hits the
 * server's answer could hold. It cannot tell for an agent in `from`, whose work the server matches through its threads too
 * (server/search.ts), or for a mark in `has`, which a hit does not carry, so such a hit reads as not passing and the server's answer brings it.
 * The filters are read once: a key tests every post the page holds, and reading the dialog's state proxy and building the place list for
 * each post took about a sixth of a Cmd K key's script on live on 12-02 (p495).
 */
export function passing(filters: Filters): (hit: Hit) => boolean {
  if (filters.has.length) return () => false;
  const { in: scope, after, before } = filters;
  const from = new Set(filters.from);
  const places = new Set(searchPlaces(filters));
  const afterMs = after ? kstDayStart(after) : undefined;
  const beforeMs = before ? kstDayStart(before) : undefined;
  return hit => {
    if (scope && hit.conversation.id !== scope) return false;
    if (afterMs !== undefined && hit.at < afterMs) return false;
    if (beforeMs !== undefined && hit.at >= beforeMs) return false;
    if (places.size && !places.has(hitPlace(hit))) return false;
    if (!from.size) return true;
    return hit.author.kind === "owner" ? from.has("owner") : from.has("agents");
  };
}

export type DateRange = { id: string; label: string; after?: string; before?: string };

/** The Date chip's presets, as after/before days: Any time, Today, Yesterday, Last 7 days, Last 30 days and Last 12 months. */
export function dateRanges(now: Date): DateRange[] {
  const day = (back: number) => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - back);
    return dayString(d);
  };
  return [
    { id: "any", label: "Any time" },
    { id: "today", label: "Today", after: day(0) },
    { id: "yesterday", label: "Yesterday", after: day(1), before: day(0) },
    { id: "7d", label: "Last 7 days", after: day(6) },
    { id: "30d", label: "Last 30 days", after: day(29) },
    { id: "12m", label: "Last 12 months", after: day(364) },
  ];
}

const MONTH = new Intl.DateTimeFormat("en-US", { month: "long" });
const MONTH_YEAR = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" });

/** The month a range spans when it runs from a month's first day to the next month's, as `during:november` sets it. */
function monthOf(after: string, before: string): Date | undefined {
  const [year, month, date] = after.split("-").map(Number) as [number, number, number];
  return date === 1 && before === dayString(new Date(year, month, 1)) ? new Date(year, month - 1, 1) : undefined;
}

const dayOf = (day: string, now: Date): string => {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return shortDay(new Date(year, month - 1, date), now);
};

/** The Date chip's label: a preset's name, or the days themselves, such as "Oct 1 to Oct 5", "On or after Oct 1" and "Before Oct 5". */
export function dateLabel({ after, before }: Pick<Filters, "after" | "before">, now: Date): string | undefined {
  const preset = dateRanges(now).find(range => range.id !== "any" && range.after === after && range.before === before);
  if (preset) return preset.label;
  if (after && before && before === nextDay(after)) return `On ${dayOf(after, now)}`;
  const month = after && before ? monthOf(after, before) : undefined;
  if (month) return month.getFullYear() === now.getFullYear() ? MONTH.format(month) : MONTH_YEAR.format(month);
  if (after && before) return `${dayOf(after, now)} to ${dayOf(before, now)}`;
  if (after) return `On or after ${dayOf(after, now)}`;
  return before ? `Before ${dayOf(before, now)}` : undefined;
}
