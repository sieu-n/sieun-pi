/**
 * The owner posts with images that a text names, with the paths of their files, for the line pi-host adds to a comm thread's hand-over
 * and to a job's brief (pi-host `post-images.ts`, `POST /api/threads/:id/post-images`).
 *
 * A post's image goes to its comm thread as an image block with no path, so a hand-over could only describe it. Of 47 owner asks with an
 * image that a comm thread handed on in the 14 days to 11-30, 42 hand-overs described the image in words, 0 passed its path and a work
 * thread or job opened the file in 3 (~/work/p454-ask-definition/C.md; owner c259 and c260, #1128-api-portal-v2-dev p66 and p67).
 *
 * A text names a post in one of three ways, each exact:
 * 1. The room's id or a channel's `#name` with post ids right after it, such as `ch_1a2b3c4d/p12`, `dm_vent p7` or `#dev p12, p14 and p15`.
 *    A bare `p12` names nothing, since a board step reads the same.
 * 2. The post's message id, the base-36 time its input entered an agent thread (`RoomPost.inputs`), anywhere in the text.
 * 3. A message id in `ids`, which pi-host reads from the calling comm thread's own run. It also names the post whose delivery to that thread
 *    spans its time, and the posts bundled with it, since a bundle is one input.
 */
import type { ImageRef } from "../web/src/lib/api/types.ts";
import type { RoomDelivery, RoomId, RoomPost } from "./agent-store.ts";
import { isModelImage } from "./files.ts";

/** One owner post with images: `where` is `#<channel name>` or the room's id, and `box` is set when the files sit on another box than the asking thread. */
export interface PostImages { room: RoomId; post: string; where: string; paths: string[]; box?: string }

/** One room the asking agent is in: its id, its name when it is a channel, and its posts. */
export interface ImageRoom { id: RoomId; channel?: string; posts: readonly RoomPost[] }

const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A run of post ids after a room's name: `/p12`, ` p12`, `, p14 and p15`, each with an optional note in brackets after it. */
const RUN = String.raw`((?:\s*[,/:;&]?\s*(?:and\s+)?(?:posts?\s+)?p\d+\b(?:\s*\([^)\n]*\))?)+)`;

/** The post numbers `text` names right after `label`, a room id or `#name`. */
function seqsAfter(text: string, label: string): number[] {
  const out: number[] = [];
  for (const match of text.matchAll(new RegExp(`${escaped(label)}(?![\\w-])${RUN}`, "g"))) {
    for (const id of match[1]!.replace(/\([^)\n]*\)/g, " ").matchAll(/\bp(\d+)\b/g)) out.push(Number(id[1]));
  }
  return out;
}

const deliveries = (post: RoomPost): RoomDelivery[] => [...(post.delivery ? [post.delivery] : []), ...(post.deliveries ?? [])];

/**
 * The owner posts with images in `rooms` that `text` names or that a message id in `ids` names for `thread`, in room and post order.
 * `pathOf` gives a stored image's file path, or undefined for one that is no file on this box.
 */
export function namedImages(
  input: { text: string; ids: readonly string[]; thread: string }, rooms: readonly ImageRoom[], pathOf: (ref: ImageRef) => string | undefined,
): PostImages[] {
  const words = new Set(input.text.match(/\b[0-9a-z]{8}\b/g) ?? []);
  const own = new Set(input.ids);
  const times = input.ids.map(id => parseInt(id, 36)).filter(Number.isFinite);
  const out: PostImages[] = [];
  for (const room of rooms) {
    const shown = room.posts.filter(post => post.author === "owner" && post.images.some(isModelImage));
    if (!shown.length) continue;
    const seqs = new Set([...seqsAfter(input.text, room.id), ...(room.channel ? seqsAfter(input.text, `#${room.channel}`) : [])]);
    const named = new Set<string>();
    for (const post of shown) {
      const sent = deliveries(post).filter(d => d.thread === input.thread);
      const entered = post.inputs?.some(i => own.has(i.at.toString(36))) || sent.some(d => d.state === "delivered" && times.some(at => post.at <= at && at <= d.at));
      if (entered) for (const member of [post.id, ...sent.flatMap(d => d.bundle?.members ?? [])]) named.add(member);
      else if (seqs.has(post.seq) || post.inputs?.some(i => words.has(i.at.toString(36)))) named.add(post.id);
    }
    for (const post of shown) {
      if (!named.has(post.id)) continue;
      const paths = post.images.filter(isModelImage).flatMap(ref => pathOf(ref) ?? []);
      if (paths.length) out.push({ room: room.id, post: post.id, where: room.channel ? `#${room.channel}` : room.id, paths });
    }
  }
  return out;
}
