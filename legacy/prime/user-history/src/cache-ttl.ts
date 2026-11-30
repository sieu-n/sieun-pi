/**
 * Which Prime sessions write their Anthropic prompt cache for 5 min instead of 1 h, and the payload with that TTL.
 * PI_CACHE_RETENTION=long makes Prime mark every breakpoint `ttl: "1h"`, a write at 2x the input price against 1.25x for 5 min. In
 * ai_usage.model_calls for client prime from 11-23 to 11-30, a 5 min cache in these sessions saved $132 a day net of the extra misses, since
 * their calls are a median 3 to 7 s apart. Chats and other root jobs wake after 5 to 60 min, and 5 min would have cost them $2,133 more that
 * week. The table and its script are in ~/work/cache-ttl-261201/.
 */
export type CacheTop = "chat" | "duty" | "other" | null;

/** A duty job, every session under one, and every session at depth 2 or more under a chat. */
export function shortCache(input: { depth: number; dutyJob: boolean; top: CacheTop }): boolean {
  if (input.depth === 0) return input.dutyJob;
  return input.top === "duty" || (input.top === "chat" && input.depth >= 2);
}

type Marked = { cache_control?: { type?: unknown; ttl?: unknown } };

const fiveMinute = <T>(block: T): T => {
  const control = (block as Marked | null)?.cache_control;
  if (!control || control.ttl !== "1h") return block;
  const { ttl: _ttl, ...rest } = control;
  return { ...block, cache_control: rest };
};

const blocks = <T>(list: readonly T[]): T[] | undefined => {
  let changed = false;
  const next = list.map(block => { const out = fiveMinute(block); if (out !== block) changed = true; return out; });
  return changed ? next : undefined;
};

/** The Anthropic payload with each `ttl: "1h"` breakpoint (system, tools, message blocks) set to the 5 min default; undefined when none has it. */
export function withShortCache(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const body = payload as { system?: unknown; tools?: unknown; messages?: unknown };
  const out: Record<string, unknown> = {};
  if (Array.isArray(body.system)) { const system = blocks(body.system); if (system) out.system = system; }
  if (Array.isArray(body.tools)) { const tools = blocks(body.tools); if (tools) out.tools = tools; }
  if (Array.isArray(body.messages)) {
    let changed = false;
    const messages = body.messages.map((message: { content?: unknown }) => {
      if (!Array.isArray(message?.content)) return message;
      const content = blocks(message.content);
      if (!content) return message;
      changed = true;
      return { ...message, content };
    });
    if (changed) out.messages = messages;
  }
  return Object.keys(out).length ? { ...body, ...out } : undefined;
}
