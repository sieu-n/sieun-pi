/**
 * The system prompt with every line that names the session's own id moved into one block after the rest, a block with no cache breakpoint.
 * Prime writes "Conversation log: <path with the session id>" about 450 tokens into the system prompt, and a chat job's guidance names its own
 * scratch folder, so the cached system block of two sibling sessions differed and each first call read only the 1.6k-token tools prefix. From
 * 12-01 19:39Z to 12-02 19:39Z, 808 first calls wrote 21.2M cache tokens, 1.5 points of the 24 h cache read share; once these lines move, a
 * sibling's first call on the same account reads the rest of the system prompt, which the lines were the only difference in.
 */
export const SESSION_LINES_HEADING = "# This session";
/** A session id shorter than this would match lines it does not name. */
const MIN_ID = 8;

type TextBlock = { type?: unknown; text?: unknown; cache_control?: unknown };
const isText = (block: unknown): block is TextBlock & { text: string } =>
  typeof block === "object" && block !== null && (block as TextBlock).type === "text" && typeof (block as TextBlock).text === "string";
const isSessionBlock = (block: unknown): boolean => isText(block) && block.text.startsWith(`${SESSION_LINES_HEADING}\n`);

/** The Anthropic payload with the system lines that hold `sessionId` in one trailing uncached block; undefined when no line holds it. */
export function withSessionLinesLast(payload: unknown, sessionId: string): unknown {
  if (typeof payload !== "object" || payload === null || sessionId.length < MIN_ID) return undefined;
  const body = payload as { system?: unknown };
  if (!Array.isArray(body.system)) return undefined;
  const moved: string[] = [];
  const system: unknown[] = [];
  for (const block of body.system) {
    if (!isText(block) || isSessionBlock(block) || !block.text.includes(sessionId)) { system.push(block); continue; }
    const kept = block.text.split("\n").filter(line => {
      if (!line.includes(sessionId)) return true;
      moved.push(line);
      return false;
    }).join("\n");
    if (kept.trim()) system.push({ ...block, text: kept });
  }
  if (!moved.length) return undefined;
  system.push({ type: "text", text: `${SESSION_LINES_HEADING}\n\n${moved.join("\n")}` });
  return { ...body, system };
}
