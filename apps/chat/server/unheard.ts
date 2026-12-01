/**
 * The owner's posts in a channel or Solo room that no agent heard. On 11-30 #ops-playground had no agent member: his p1 named devops guy,
 * which answered there and got his replies in that thread, and his p13, a new root post that named nobody, and p14 under it went to no
 * agent and sat 14 hours with nothing on the page (~/work/p480-account-wait/no-agent-heard.md).
 *
 * One rule serves the page's line under such a post (group-rooms.ts `item`), the posts a new member gets when it joins (group-rooms.ts
 * `hand`) and d1's count (scripts/duties/relay-posts.ts `unheardPosts`).
 */
import type { RoomPost } from "./agent-store.ts";

/** A post the channel itself shows: a root post, or a thread reply also sent to the channel. */
export const inChannel = (post: RoomPost): boolean => !post.threadRoot || post.alsoInChannel === true;

const threadOf = (post: RoomPost): string => post.threadRoot ?? post.id;

/**
 * Whether `post` is the owner's and no agent heard it: it has no delivery, and no later post brought it to an agent. A later post of its
 * thread did when an agent wrote it or it reached an agent, since that agent is in the thread and its input holds the thread so far. In
 * a channel, a later channel post that reached an agent did too, since its input carries the channel posts before it that the agent had
 * not had (group-rooms.ts `missed`). A deleted post and a job's test send are never his to be heard. `without` reads the room as if those
 * posts were not there, for the posts one new post ends this for.
 */
export function unheard(posts: readonly RoomPost[], post: RoomPost, kind: "channel" | "solo", without?: ReadonlySet<string>): boolean {
  if (post.author !== "owner" || post.testSend || post.deletedAt !== undefined || post.deliveries?.length) return false;
  const carried = kind === "channel" && inChannel(post);
  return !posts.some(later => {
    if (later.seq <= post.seq || without?.has(later.id)) return false;
    const reached = !!later.deliveries?.length;
    return threadOf(later) === threadOf(post) ? reached || later.author !== "owner" : carried && reached && inChannel(later);
  });
}
