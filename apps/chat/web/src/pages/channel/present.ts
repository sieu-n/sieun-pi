import type { AgentSummary, Attached, Delivery, Item, PickerAgent, Room, RunStatus, Step, TurnPlace } from "$lib/api";
import type { MarkdownContext } from "$lib/ui/markdown";
import { offlineText } from "../agents/host-badge.ts";
import type { PickerItem } from "$lib/ui/types";
import { OWNER_NAME } from "../../lib/owner.ts";

export type TurnItem = Extract<Item, { kind: "turn" }>;
export type MessageItem = Extract<Item, { kind: "message" }>;

/** The line a step disclosure shows while folded: "Thought, ran bash, read", "Notes" when it holds only private notes, or "3 steps". */
export function stepsSummary(steps: readonly Step[]): string {
  const tools = steps.filter((step): step is Extract<Step, { kind: "tool" }> => step.kind === "tool");
  const thought = steps.some(step => step.kind === "thinking");
  const names = [...new Set(tools.map(tool => tool.name))];
  const ran = names.length === 0 ? "" : names.length <= 3 ? `ran ${names.join(", ")}` : `ran ${tools.length} tools`;
  const parts = [thought ? "Thought" : "", ran].filter(Boolean);
  if (!parts.length && steps.length && steps.every(step => step.kind === "note")) return "Notes";
  const text = parts.join(", ");
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : `${steps.length} steps`;
}

/** A finished turn of an agent that talks through send_message and sent nothing: its fold is all it shows. */
export const QUIET_TURN = "Worked quietly";

export function runningTool(steps: readonly Step[]): string | null {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step?.kind === "tool" && step.status === "running") return step.name;
  }
  return null;
}

/**
 * What a channel post's delivery shows under it; delivered and answered show nothing, since the reply shows itself. A waiting delivery says
 * why the post woke the agent: the post names it, it is in the post's thread, or it is a member and the post is a root post.
 */
export function deliveryText(delivery: Delivery, post: { mentions: readonly string[]; threadRoot?: string }): string | null {
  switch (delivery.state) {
    case "queued": {
      const why = post.mentions.includes(delivery.target) ? "was mentioned" : post.threadRoot ? "is in this thread" : "is a member";
      const offline = offlineText(delivery.error);
      // A queued delivery with no turn-queue place is still being handed to pi-host; on 11-23 one sat 11 min that way behind a stalled
      // pi-host loop while the old text said it waited for a working slot, and no pool queue held it.
      const place = placeText(delivery.queue ?? null);
      return offline ? `${delivery.name} ${why}. ${offline}.` : place ? `${delivery.name} ${why} and ${place}.` : `${delivery.name} ${why}; handing the post over.`;
    }
    case "read": return `${delivery.name} is reading.`;
    case "no_reply": return `${delivery.name} read it and ended its turn with no reply.`;
    case "stopped": return "Stopped after 6 agent-to-agent hops with no post from you. Post or mention to continue.";
    case "failed": return `Could not reach ${delivery.name}${delivery.error ? `: ${delivery.error}` : "."}`;
    default: return null;
  }
}

/**
 * Under the owner's post in a channel or Solo room that reached no agent (Item `unheard`), as Slackbot says under a mention of someone
 * outside the channel and offers to add them. Its button opens the room's member picker, and an agent he adds there gets the post.
 */
export const NO_AGENT_HEARD = { text: "No agent heard this", action: "Add an agent" } as const;

/** Mention targets for Markdown: every agent and channel by lower-case name, and the owner as the lime self chip. */
export function mentionContext(agents: readonly AgentSummary[], channels: readonly Pick<Room, "id" | "name">[], ownerName: string): MarkdownContext["mentions"] {
  const map = new Map<string, { id: string; kind: "person" | "agent" | "channel"; self?: boolean }>();
  for (const channel of channels) map.set(channel.name.toLowerCase(), { id: channel.id, kind: "channel" });
  for (const agent of agents) map.set(agent.name.toLowerCase(), { id: agent.id, kind: "agent" });
  map.set("owner", { id: "owner", kind: "person", self: true });
  if (ownerName) map.set(ownerName.toLowerCase(), { id: "owner", kind: "person", self: true });
  return map;
}

export const isOwn = (item: Item): boolean => item.kind !== "system" && item.author.id === "owner";

/** Who an avatar draws: a principal, a search hit's author or a For list's author. Only the owner's kind is "owner". */
type Who = { id: string; kind: string; name: string };

export const avatarKind = (principal: Who): "person" | "agent" => (principal.kind === "owner" ? "person" : "agent");

/** The one owner avatar path: the owner as the top bar's "S" in his own color, anyone else as their own art. */
export const avatarOf = (principal: Who): { id: string; name: string; kind: "person" | "agent" } => ({
  id: principal.id,
  name: principal.kind === "owner" ? OWNER_NAME : principal.name,
  kind: avatarKind(principal),
});

/** What a composer hands its page on send. */
/** `alsoInChannel`: the thread composer's "Also send to #channel" box was checked. */
export type Outgoing = { text: string; mentions: string[]; images: Attached[]; alsoInChannel?: boolean };

/** A sleeping run with nothing more known of what it waits for: after the agent's name on a room's waiting line, or alone on a row. */
export const slotWaitText = (name?: string): string => (name ? `${name} waits for a model slot` : "Waiting for a model slot");

/** An agent's run status as a member row says it. */
export const STATUS_TEXT: Record<RunStatus, string> = { working: "Working now", idle: "Idle", sleeping: slotWaitText(), failed: "Last run failed", away: "Paused while its box is offline" };

/**
 * The room's line for turns that wait for a model account, from the minute the longest wait reaches: who waits, and how long as "12 min"
 * or "1 h 5 min". Two or three agents read "A, B and C wait", and more read "A, B and 2 more wait". Before that minute the room reads as
 * it does for any turn about to start, so it is null.
 */
export function accountWaitLine(waits: readonly { name: string; since: number }[], now: number): { text: string; waited: string } | null {
  const minutes = waits.length ? Math.floor((now - Math.min(...waits.map((wait) => wait.since))) / 60_000) : 0;
  if (minutes < 1) return null;
  const names = waits.map((wait) => wait.name);
  const who = names.length === 1 ? `${names[0]} waits`
    : names.length <= 3 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)} wait`
    : `${names[0]}, ${names[1]} and ${names.length - 2} more wait`;
  return { text: `${who} for a model account`, waited: minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}` };
}

/**
 * A run's place in the box's turn queue as words, or null when it is not in line. The queue lets a set number of agent turns run at once
 * (pi-pool `turns.py`), and a run past that number waits there. A run that waits for a model account is not in line: the room's account
 * line says that wait (`accountWaitLine`).
 */
export function placeText(place: TurnPlace | null | undefined): string | null {
  return place?.state === "queued" ? `waits in line for a model turn, ${place.position} of ${place.total}` : null;
}

/** The owner's newest message with no answer after it, which is the send a queue place belongs to. */
export function waitingSend(items: readonly Item[]): string | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!item || item.kind === "system") continue;
    if (item.kind === "turn" && (item.text || item.steps.length)) return null;
    if (item.kind === "message" && item.author.id === "owner") return item.id;
  }
  return null;
}

/**
 * The rows of every agent picker (channel and Solo members, a DM's To): registered agents (`ag_<slug>`) that are not archived. A job, a work
 * thread or a comm thread is never an agent, so none of them is ever a row; the owner's 10-29 complaint was a picker that listed them.
 */
export function agentPickerItems(agents: readonly PickerAgent[]): PickerItem[] {
  return agents
    .filter((a) => a.id.startsWith("ag_") && !a.archived)
    .map((a) => ({ id: a.id, label: a.name, ...(a.status === "working" ? { detail: "working now" } : {}), avatar: { name: a.name, kind: "agent" as const, seed: a.id } }));
}

/**
 * The To: list of New message, Slack's order: agents whose DM the sidebar lists, newest DM first, under "Recent", then every other
 * registered agent by name under "Agents". `dmAgents` is the sidebar's DM rows' agent ids in their order.
 */
export function recentAgentItems(agents: readonly AgentSummary[], dmAgents: readonly (string | undefined)[]): PickerItem[] {
  const items = agentPickerItems(agents);
  const rank = new Map<string, number>();
  dmAgents.forEach((id, index) => id && !rank.has(id) && rank.set(id, index));
  const recent = items.filter((item) => rank.has(item.id)).sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
  const rest = items.filter((item) => !rank.has(item.id)).sort((a, b) => a.label.localeCompare(b.label));
  return [...recent.map((item) => ({ ...item, group: "Recent" })), ...rest.map((item) => ({ ...item, group: "Agents" }))];
}
