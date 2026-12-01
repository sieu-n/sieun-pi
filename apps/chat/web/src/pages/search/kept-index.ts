/**
 * The posts of the rooms and threads the page keeps (stores.svelte.ts `keptRoomPages`) as Cmd K hits, which local-index.ts matches beside the
 * feed of recent messages before the server answers (p488). The feed is read once per opening, so a post that landed while Cmd K was closed
 * is missing from it until that read's round trip ends, and the kept page of the room the owner just read already holds it.
 */
import type { ConversationSummary, Item } from "../../lib/api/types.ts";
import type { Hit } from "./hit-view.ts";
import { entryOf, type LocalEntry } from "./local-index.ts";

/** One kept page of a channel, DM or Solo room, or of one of its threads with that thread's root post. */
export type KeptPage = { conversation: string; items: readonly Item[]; root?: Item | null | undefined };

/** A thread's title in a reply's row, as server/search.ts `threadTitle` cuts it: the root's first words, near 60 characters. */
function threadTitle(text: string): string {
  const plain = text.replace(/```[\s\S]*?```/g, " ").replace(/[`*_#>|[\]]/g, "").replace(/\s+/g, " ").trim();
  if (plain.length <= 60) return plain;
  const cut = plain.slice(0, 60);
  const space = cut.lastIndexOf(" ");
  return `${space > 30 ? cut.slice(0, space) : cut}…`;
}

/** The route that opens a post, as server/search.ts `hitLink` builds it: a reply opens its thread pane at the reply. */
const linkOf = (conversation: string, post: string, root?: string): string =>
  `#/c/${encodeURIComponent(conversation)}?${new URLSearchParams(root ? { thread: root, m: post } : { m: post })}`;

type Place = Pick<ConversationSummary, "id" | "kind" | "name" | "archived">;

/** A kept post as the server's hit of it (server/search.ts `postHit`), or nothing for a send on its way, a deleted post or a job's test send. */
export function keptHit(place: Place, item: Item, root?: string): Hit | undefined {
  if (item.kind !== "message" || item.pending || item.deleted || item.testSend || item.id.startsWith("r:") || !item.text.trim()) return undefined;
  const owner = item.author.id === "owner";
  const kind = place.kind === "dm" ? "dm" : place.kind === "solo" ? "solo" : "channel";
  const thread = item.threadRoot ? { root: item.threadRoot, title: threadTitle(root ?? item.alsoInChannel?.rootText ?? "") } : undefined;
  return {
    id: `${place.id}/${item.id}`,
    conversation: { id: place.id, kind, name: place.name, ...(place.archived ? { archived: true } : {}) },
    messageId: item.id,
    author: { id: item.author.id, name: item.author.name, kind: owner ? "owner" : "agent" },
    at: item.at,
    kind: "post",
    role: owner ? "owner" : "agent",
    where: thread ? "thread" : "root",
    ...(thread ? { thread } : {}),
    link: linkOf(place.id, item.id, item.threadRoot),
    snippet: item.text,
    text: item.text,
  };
}

/**
 * Each kept post's entry, once per hit id, read once per item object: a page that changes gets new item objects, and the old ones' entries
 * go with them. A post `known` names, one the feed holds, is skipped before its text is read, since the feed's copy of it wins: on 12-01 a
 * first read of 4,194 kept posts that the feed did not hold took 160 ms on us-metal02, and the feed held every post of live's rooms then.
 * A conversation the sidebar does not list, such as a walk's test room or a job, gives none.
 */
export class KeptIndex {
  private readonly cache = new WeakMap<Item, LocalEntry | null>();

  entries(pages: Iterable<KeptPage>, place: (id: string) => Place | undefined, known: (id: string) => boolean = () => false): LocalEntry[] {
    const out: LocalEntry[] = [];
    const seen = new Set<string>();
    for (const page of pages) {
      const room = place(page.conversation);
      if (!room || room.kind === "job") continue;
      const rootText = page.root?.kind === "message" ? page.root.text : undefined;
      for (const item of page.root ? [page.root, ...page.items] : page.items) {
        const id = `${room.id}/${item.id}`;
        if (seen.has(id) || known(id)) continue;
        seen.add(id);
        let entry = this.cache.get(item);
        if (entry === undefined) {
          const hit = keptHit(room, item, rootText);
          entry = hit ? entryOf(hit) : null;
          this.cache.set(item, entry);
        }
        if (entry) out.push(entry);
      }
    }
    return out;
  }
}
