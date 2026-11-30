/**
 * The channels a search can be put In, which the In chip's dropdown (FilterBar.svelte) and the typed `in:` operator (search-model.ts,
 * SearchDialog.svelte) both read, so the two always offer the same rooms. The owner, #sw-factory-build p285 (mx28swn8): "and In should be
 * channels only how the fuck am i supposed to know this". A DM is reached with the DMs pill and From, and a job with its own "Search in"
 * row, which sets `in` without this list.
 */
export type InRoom = { id: string; kind: string; name: string; lastActivityAt?: number | undefined; archived?: boolean | undefined };

/** The rows a list of channels shows before its "Show all N channels" control (owner rule c123). */
export const IN_ROWS = 10;

/** A channel's name as the sidebar's row writes it: the name alone, with the hash drawn as the row's icon. */
export const channelName = (room: Pick<InRoom, "name">): string => room.name.replace(/^#/, "");

/** The channels alone, live before archived and the most recent activity first within each. */
export function inChannels<T extends InRoom>(conversations: readonly T[]): T[] {
  return conversations
    .filter(room => room.kind === "channel")
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
}

/** The id of the one channel a typed `in:` value names, by its id or its name with or without the hash. */
export function namedChannel(conversations: readonly InRoom[], value: string): string | undefined {
  const needle = value.replace(/^#/, "").toLowerCase();
  const found = inChannels(conversations).filter(room => room.id.toLowerCase() === needle || channelName(room).toLowerCase() === needle);
  return found.length === 1 ? found[0]!.id : undefined;
}
