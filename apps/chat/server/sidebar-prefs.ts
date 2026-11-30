/**
 * The owner's choices per room, the same in every browser and the Mac app. Slack's row menu sets the sidebar's: Star, Mute, Close
 * conversation for a DM and Leave channel for a channel. A channel's or Solo room's header sets `openOnly`, its Open threads filter, which
 * the room's header read carries (app.ts `header`). They live in state.json under `sidebar`, and `withPrefs` marks each sidebar row with
 * the sidebar's. A closed DM comes back with its next
 * post, and every agent's DM is listed, posts or not, until the owner closes it (owner, DM msg mwr0j3it). A left channel comes back when
 * the owner posts in it or joins it again.
 */
import type { ConversationPrefs, ConversationSummary, Ms, PrefsPatch } from "../web/src/lib/api/types.ts";

type PostMark = { readonly at: Ms; readonly author: string };

/** The row with the owner's star, mute and hidden state, read against the room's posts. */
export function withPrefs(row: ConversationSummary, prefs: ConversationPrefs | undefined, posts: readonly PostMark[]): ConversationSummary {
  const hidden = hiddenAs(row, prefs, posts);
  return { ...row, ...(prefs?.starred ? { starred: true } : {}), ...(prefs?.muted ? { muted: true } : {}), ...(hidden ? { hidden } : {}) };
}

function hiddenAs(row: ConversationSummary, prefs: ConversationPrefs | undefined, posts: readonly PostMark[]): ConversationSummary["hidden"] {
  const hide = prefs?.hidden;
  if (hide?.kind === "left") return posts.some(p => p.author === "owner" && p.at > hide.at) ? undefined : "left";
  if (hide?.kind === "closed") return posts.some(p => p.at > hide.at) ? undefined : "closed";
  return undefined;
}

/** Why a prefs body is refused, or the patch it holds. */
export function parsePrefsPatch(body: unknown): PrefsPatch | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "A prefs patch is an object with starred, muted, hidden or openOnly.";
  const { starred, muted, hidden, openOnly, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length) return `A prefs patch carries only starred, muted, hidden and openOnly, not ${Object.keys(rest).join(", ")}.`;
  if (starred !== undefined && typeof starred !== "boolean") return "starred is true or false.";
  if (muted !== undefined && typeof muted !== "boolean") return "muted is true or false.";
  if (hidden !== undefined && hidden !== null && hidden !== "closed" && hidden !== "left") return 'hidden is "closed", "left" or null.';
  if (openOnly !== undefined && typeof openOnly !== "boolean") return "openOnly is true or false.";
  return {
    ...(starred !== undefined ? { starred } : {}), ...(muted !== undefined ? { muted } : {}), ...(hidden !== undefined ? { hidden } : {}),
    ...(openOnly !== undefined ? { openOnly } : {}),
  };
}

/** The prefs after a patch, or undefined when nothing is left to keep. */
export function applyPrefs(current: ConversationPrefs | undefined, patch: PrefsPatch, now: Ms): ConversationPrefs | undefined {
  const next: ConversationPrefs = { ...current };
  if (patch.starred !== undefined) {
    if (patch.starred) next.starred = true;
    else delete next.starred;
  }
  if (patch.muted !== undefined) {
    if (patch.muted) next.muted = true;
    else delete next.muted;
  }
  if (patch.hidden !== undefined) {
    if (patch.hidden) next.hidden = { kind: patch.hidden, at: now };
    else delete next.hidden;
  }
  if (patch.openOnly !== undefined) {
    if (patch.openOnly) next.openOnly = true;
    else delete next.openOnly;
  }
  return Object.keys(next).length ? next : undefined;
}
