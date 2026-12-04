/**
 * A thread's requests, shaped so Anthropic's prompt cache charges for each prefix once.
 *
 * 1. Fold. pi-durable appends a `pi.system` entry each time a section or a tool's text changes (`planSystemEntries`), and the transcript
 *    keeps every one, so a long-lived thread carries each old copy of a changed section and of all its tools. On 11-21 comm thread
 *    5d50e997 held about 600k characters of such updates beside 102k of its first prompt, and an owner turn after the cache lapsed
 *    wrote 268k tokens. Once no request has run for COLD_MS the cache is gone and the next request writes its whole prefix anyway, so
 *    every system message before that point folds into the leading one, which then holds the current sections and tools. A later request
 *    finds the same point from the assistant timestamps, so its prefix stays the same and reads the cache.
 * 2. Breakpoint. pi-ai puts the conversation's cache breakpoint on the last block of the last message. When that message is a system update
 *    whose tools changed, the block is a `tool_addition` or `tool_removal`, and Anthropic writes no cache there: on 11-21, 84 of 125
 *    requests right after such an update sent their history as fresh input (5d50e997's entries 222, 299, 308 and 332, each 160k to 274k
 *    tokens), and the next request wrote it again. So the breakpoint moves to the last block before it that Anthropic caches.
 * 3. Lean history. A comm thread's turns before that point lose their thinking and long tool texts (`leanHistory`, comm threads only).
 * 4. Images. An image part whose bytes are no type Anthropic takes, are cut off or pass its limits goes out as a text line (`viewableImages`).
 * 5. Encode. The payload the SDK encodes holds no frozen array, which would push V8's JSON.stringify off its fast path (`thawArrays`).
 * 6. Stable first. The sections that differ between two conversations of one agent go last, after a breakpoint of their own, so a new job
 *    reads the rest of its system prompt from an earlier job's cache (`stableFirst`, `splitSystem`).
 * 7. Shared first. A context that holds the `thread` section sends what every thread of its kind on the box gets, then what every thread
 *    at its home gets, each before a breakpoint, then the agent's sections and the thread's. So a new thread reads the first two from
 *    another thread's cache, whichever agent it belongs to (`BOX_SECTIONS`, `HOME_SECTIONS`, `sharedFirst`).
 */
import { basename } from "node:path";
import { getCurrentSystemMessage, getSystemMessageText, type Message, type Provider } from "@earendil-works/pi-ai";

type ImagePart = { type: "image"; data: string; mimeType: string };

/** The image type an image's first bytes show, of the four Anthropic takes, or undefined for anything else. */
export function sniffImage(data: string): string | undefined {
  const bytes = Buffer.from(data.slice(0, 24), "base64");
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return undefined;
}

/** Hard, a vendor limit: Anthropic answers 400 to an image over 5 MB of base64 or over 8000 pixels a side. */
export const MAX_IMAGE_BASE64 = 5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 8000;

const FORMAT: Record<string, string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/gif": "GIF", "image/webp": "WebP" };
const IEND = Buffer.from("0000000049454e44ae426082", "hex");
const EOI = Buffer.from([0xff, 0xd9]);
const count = (n: number): string => n.toLocaleString("en-US");

/** The number of bytes standard base64 `data` holds. */
const byteLength = (data: string): number => Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

/** The last `n` bytes of base64 `data`, decoded from the 4-character group that holds the first of them. */
function tailBytes(data: string, n: number): Buffer {
  const from = Math.max(0, byteLength(data) - n);
  const group = Math.floor(from / 3);
  return Buffer.from(data.slice(group * 4), "base64").subarray(from - group * 3);
}

/** `bytes` without the zero bytes some writers pad a file's end with. */
function unpadded(bytes: Buffer): Buffer {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
}

/**
 * Whether a `type` image of `size` bytes reaches its format's end: PNG's IEND chunk, JPEG's end of image marker, GIF's trailer, or the length
 * WebP's RIFF header gives. A PNG or JPEG with bytes after its end, such as a phone's motion photo, is read whole once, only when its tail has no end.
 */
function whole(data: string, type: string, head: Buffer, size: number): boolean {
  const tail = unpadded(tailBytes(data, 64));
  if (type === "image/png") return tail.includes(IEND) || Buffer.from(data, "base64").includes(IEND);
  if (type === "image/jpeg") return tail.subarray(-2).equals(EOI) || Buffer.from(data, "base64").lastIndexOf(EOI) > 2;
  if (type === "image/gif") return tail.at(-1) === 0x3b;
  return head.length >= 8 && head.readUInt32LE(4) + 8 <= size;
}

/** The width and height a PNG, GIF or WebP header gives, or undefined; JPEG keeps its size in a segment that can sit far into the file. */
function sides(head: Buffer, type: string): [number, number] | undefined {
  if (type === "image/png" && head.length >= 24) return [head.readUInt32BE(16), head.readUInt32BE(20)];
  if (type === "image/gif" && head.length >= 10) return [head.readUInt16LE(6), head.readUInt16LE(8)];
  if (type !== "image/webp" || head.length < 30) return undefined;
  const chunk = head.toString("latin1", 12, 16);
  if (chunk === "VP8 ") return [head.readUInt16LE(26) & 0x3fff, head.readUInt16LE(28) & 0x3fff];
  if (chunk === "VP8L") {
    const bits = head.readUInt32LE(21);
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunk === "VP8X") return [head.readUIntLE(24, 3) + 1, head.readUIntLE(27, 3) + 1];
  return undefined;
}

/** What keeps a model from taking an image whose first bytes show `type`, or undefined when nothing does. */
export function imageProblem(data: string, type: string): string | undefined {
  const size = byteLength(data);
  const name = FORMAT[type] ?? type;
  if (data.length > MAX_IMAGE_BASE64) return `is a ${name} of ${count(size)} bytes, over Anthropic's 5 MB for one image`;
  const head = Buffer.from(data.slice(0, 40), "base64");
  if (!whole(data, type, head, size)) return `is a ${name} cut short (${count(size)} bytes, no end marker)`;
  const [width, height] = sides(head, type) ?? [0, 0];
  if (width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE) {
    return `is a ${name} of ${count(width)}x${count(height)} pixels, over Anthropic's ${count(MAX_IMAGE_SIDE)} a side`;
  }
  return undefined;
}

/** The file a `read` call named, for the result at `index` of `messages`, or undefined for another tool's result or a user message. */
function readPath(messages: readonly Message[], index: number): string | undefined {
  const result = messages[index]!;
  if (result.role !== "toolResult" || result.toolName !== "read") return undefined;
  for (let at = index - 1; at >= 0; at--) {
    const message = messages[at]!;
    if (message.role !== "assistant") continue;
    const call = message.content.find(part => part.type === "toolCall" && part.id === result.toolCallId);
    if (!call) continue;
    const path = (call as { arguments?: { path?: unknown } }).arguments?.path;
    return typeof path === "string" ? path : undefined;
  }
  return undefined;
}

/**
 * An image part as a model can take it: the same part when its bytes are a whole image of the type it names within Anthropic's limits, the
 * part relabelled when its bytes are another type Anthropic takes, else a text line that says why, naming the file when a `read` call gave it.
 * On 11-22 the owner's TIFF screenshot in comm thread 5d50e997 made Anthropic answer every turn with 400 "media_type: Input should be
 * 'image/jpeg', 'image/png', 'image/gif' or 'image/webp'". On 12-03 a test agent's work thread 8ea7c77a read a PNG it had decoded from part of a page's base64, cut short at 48,834 bytes,
 * and Anthropic answered every later turn with 400 "Could not process image". The result reads only the stored messages, so each request
 * sends the same bytes for it and the cache prefix holds.
 */
function viewable<P extends { type: string }>(part: P, path: () => string | undefined): P | ImagePart | { type: "text"; text: string } {
  if (part.type !== "image") return part;
  const image = part as unknown as ImagePart;
  const seen = typeof image.data === "string" ? sniffImage(image.data) : undefined;
  if (!seen) return { type: "text", text: `[an image of type ${image.mimeType || "unknown"}, not shown]` };
  const problem = imageProblem(image.data, seen);
  if (problem) {
    const file = path();
    return { type: "text", text: `[${file ? basename(file) : "an image that"} ${problem}, not shown]` };
  }
  return seen === image.mimeType ? part : { ...image, mimeType: seen };
}

/** The transcript with each image part `viewable`; the same array, and the same messages, when every image already is. */
export function viewableImages(messages: readonly Message[]): readonly Message[] {
  let changed = false;
  const out = messages.map((message, index): Message => {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
    const content = (message.content as { type: string }[]).map(part => viewable(part, () => readPath(messages, index)));
    if (content.every((part, at) => part === (message.content as unknown[])[at])) return message;
    changed = true;
    return { ...message, content } as Message;
  });
  return changed ? out : messages;
}

/** A request this long after the one before finds the 1 h cache gone: an hour plus five minutes, as a request's timestamp is its start. */
export const COLD_MS = 65 * 60_000;

/**
 * Whether a request at `now` finds the cache gone: it comes COLD_MS or more after the newest assistant message. A transcript with no
 * assistant message is not cold. Such a request writes its whole prefix again, so the fold below and the move of a context to the
 * current layout (`prime-prompt.ts` moves) both happen there.
 */
export function coldAt(messages: readonly Message[], now: number): boolean {
  const last = messages.findLast(message => message.role === "assistant");
  return last !== undefined && now - last.timestamp >= COLD_MS;
}

/**
 * The index before which system messages fold: the newest assistant message that followed the one before it by COLD_MS or more, or the
 * end of the transcript when this request is cold (`coldAt`); 0 when there is none.
 */
export function foldPoint(messages: readonly Message[], now: number): number {
  let point = 0;
  let last: number | undefined;
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    if (last !== undefined && message.timestamp - last >= COLD_MS) point = index;
    last = message.timestamp;
  });
  return coldAt(messages, now) ? messages.length : point;
}

/** The transcript with every system message before `foldPoint` folded into the leading one; the same array when nothing folds. */
export function foldSystem(messages: readonly Message[], now: number): readonly Message[] {
  const head = messages[0];
  if (head?.role !== "system") return messages;
  const point = foldPoint(messages, now);
  const folded = messages.slice(1, point).filter(message => message.role === "system");
  if (folded.length === 0) return messages;
  const lead = getCurrentSystemMessage([head, ...folded]);
  const rest = messages.slice(1).filter((message, index) => index + 1 >= point || message.role !== "system");
  return lead ? [lead, ...rest] : rest;
}

/** Whether pi-ai's Anthropic conversion sends a block for this assistant part: it skips blank text and thinking with no text and no signature. */
const hasBlock = (part: { type: string; text?: string; thinking?: string; thinkingSignature?: string; redacted?: boolean }): boolean =>
  part.type === "toolCall" || (part.type === "text" && !!part.text?.trim())
  || (part.type === "thinking" && (!!part.redacted || !!part.thinking?.trim() || !!part.thinkingSignature?.trim()));

/**
 * The transcript without assistant messages that send no block, the same array when it has none. A turn whose model answers with nothing
 * stores an assistant message with `content: []`. pi-ai's Anthropic conversion holds each system update back until the next assistant message,
 * sends it there and then skips the empty message, so an update written at the start of that turn lands right before the next input, and
 * Anthropic answers 400 "role 'system' must precede an 'assistant' message or end the array". On 11-23 comm thread 64bc3ad1 held a
 * `pi.system` entry (42), an empty reply to a no-reply work notice (43) and an agent message (44), and every later turn failed. Without the
 * empty message the update stays held until the next assistant message or the end of the array, where Anthropic takes it. The fold runs
 * first, since an empty reply's timestamp counts in `foldPoint`.
 */
export function withoutEmptyReplies(messages: readonly Message[]): readonly Message[] {
  const empty = (message: Message): boolean => message.role === "assistant" && !message.content.some(part => hasBlock(part as never));
  return messages.some(empty) ? messages.filter(message => !empty(message)) : messages;
}

/** A tool result's text, or a string argument of a tool call, longer than this is cut in the part of a comm thread's history `leanHistory` trims. */
export const LEAN_CHARS = 1500;

const cut = (value: string): string => value.length > LEAN_CHARS ? `${value.slice(0, LEAN_CHARS)}\n[... ${value.length - LEAN_CHARS} more characters cut from an earlier turn]` : value;
const cutArgs = (value: unknown): unknown =>
  typeof value === "string" ? cut(value)
    : Array.isArray(value) ? value.map(cutArgs)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutArgs(item)])) : value;

/**
 * A comm thread's transcript with its earlier turns trimmed, the turns before the one `foldPoint` falls in: each assistant message loses its
 * thinking, a tool call's long string arguments and a tool result's long texts are cut to LEAN_CHARS, and a tool result's image becomes a
 * line. The trimmed part sits before the point where the cache lapsed, so the request that trims it writes its prefix anyway, and later
 * requests trim the same part the same way and read the cache. A comm thread answers in its room and hands work to its work thread, so an
 * old search result or hand-over script does nothing for its next post: on 11-22 its earlier turns' thinking, tool results and tool calls
 * were 1.08M, 0.93M and 0.48M of the 3.0M characters of real comm threads' histories, and cold comm turns cost $1.16 on average.
 * The turn the point falls in stays whole, since Anthropic needs a running tool loop's thinking. The earlier turns lose their digest updates,
 * and their full digests when that turn's input brought a new one, and of them only the newest that fit KEEP_CHARS stay (`keepRecent`).
 */
export function leanHistory(messages: readonly Message[], now: number): readonly Message[] {
  const point = foldPoint(messages, now);
  let start = -1;
  for (let index = Math.min(point, messages.length) - 1; index >= 0; index--) {
    if (messages[index]!.role === "user") { start = index; break; }
  }
  if (start <= 0) return messages;
  let changed = false;
  const mapped = messages.map((message, index): Message => {
    if (index >= start) return message;
    if (message.role === "assistant") {
      const content: typeof message.content = message.content.flatMap((part): typeof message.content =>
        part.type === "thinking" ? [] : part.type === "toolCall" ? [{ ...part, arguments: cutArgs(part.arguments) as typeof part.arguments }] : [part]);
      if (content.length === 0) return message;
      if (JSON.stringify(content) === JSON.stringify(message.content)) return message;
      changed = true;
      return { ...message, content };
    }
    if (message.role === "toolResult") {
      const content: typeof message.content = message.content.map(part =>
        part.type === "text" ? (part.text.length > LEAN_CHARS ? { ...part, text: cut(part.text) } : part) : { type: "text" as const, text: "[an image from an earlier turn]" });
      if (content.every((part, at) => part === message.content[at])) return message;
      changed = true;
      return { ...message, content };
    }
    return message;
  });
  // A digest update ranked memory for an input the thread already answered, and the full digest it updates is often gone (`keepRecent`).
  const opens = (message: Message, head: string): boolean => {
    if (message.role !== "user") return false;
    const first = typeof message.content === "string" ? message.content : message.content[0];
    return typeof first === "string" ? first.startsWith(head) : first?.type === "text" && first.text.startsWith(head);
  };
  const isUpdate = (message: Message): boolean => opens(message, DIGEST_UPDATE_HEAD);
  const isDigest = (message: Message): boolean => opens(message, DIGEST_HEAD);
  // The digest or update that rides on the input at `start` goes with that turn. When it is a full digest, the cold request that brought
  // it ranked the store again (`prime-harness.ts` nextDelivery), so the full digests of earlier turns go too.
  let own = start;
  while (own > 1 && (isUpdate(mapped[own - 1]!) || isDigest(mapped[own - 1]!))) own--;
  const renewed = mapped.slice(own, start).some(isDigest);
  const stale = (message: Message, index: number): boolean => index < own && (isUpdate(message) || (renewed && isDigest(message)));
  const dropped = mapped.filter(stale).length;
  if (!changed && !dropped) return keepRecent(messages, start, own);
  return keepRecent(dropped ? mapped.filter((message, index) => !stale(message, index)) : mapped, start - dropped, own - dropped);
}

/**
 * The first line of a digest update (`prime-harness.ts`). In comm thread 5d50e997 on 12-02, three of 11-23 to 11-25 sat in the earlier turns
 * of each cold request, 12,626 of the 60,000 characters `keepRecent` keeps, each saying it changed a digest the request no longer held (d10, 12-03).
 */
const DIGEST_UPDATE_HEAD = "[harness-digest update]";
/** The first line of a full digest (`prime-harness.ts` digestPrefix). An update's first line does not start with it. */
const DIGEST_HEAD = "[harness-digest]\n";

/**
 * About how much of a comm thread's earlier turns a cold request keeps, in characters of their messages after the trim, about 17k tokens.
 * On 11-22 cold comm turns that kept every earlier turn wrote 51k to 239k tokens at $8/M and cost $1.52 on average over 6 turns, almost all
 * of it that one cache write, and the biggest threads keep growing until they compact at 483,616 tokens.
 */
export const KEEP_CHARS = 60_000;
export const LEFT_OUT_NOTE = "[Earlier turns of this thread are left out of this request. Read them with search_history, the room's posts, " +
  "or agent_observe on your work thread when you need one.]";

const sizeOf = (message: Message): number => message.role === "system" ? 0 : JSON.stringify(message.content).length;

/**
 * `messages` without the earlier turns before `start` that do not fit KEEP_CHARS, newest kept first and cut only where a turn starts, so a tool
 * call keeps its result. System messages stay in place, since the fold reads them. The first kept turn's input opens with LEFT_OUT_NOTE.
 * The digest messages from `own` to `start` ride on the current input and do not count: a full digest there is about 32,000 characters,
 * and counting it would keep half as many earlier turns.
 */
function keepRecent(messages: readonly Message[], start: number, own = start): readonly Message[] {
  let size = 0;
  let from = start;
  for (let index = own - 1; index >= 1; index--) {
    size += sizeOf(messages[index]!);
    if (size > KEEP_CHARS) break;
    if (messages[index]!.role === "user") from = index;
  }
  const dropped = messages.slice(1, Math.min(from, own)).some(message => message.role !== "system");
  if (!dropped) return messages;
  return messages.flatMap((message, index): Message[] => {
    if (index === 0 || message.role === "system" || index > from || (index >= own && index < start)) return [message];
    if (index < from) return [];
    const user = message as Extract<Message, { role: "user" }>;
    const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
    return [{ ...user, content: [{ type: "text" as const, text: LEFT_OUT_NOTE }, ...content] }];
  });
}

type Block = { type?: string; cache_control?: unknown };
type WireMessage = { role?: string; content?: unknown };
const TOOL_CHANGES = new Set(["tool_addition", "tool_removal"]);
const CACHED = new Set(["text", "image", "document", "tool_result", "tool_use"]);

/**
 * Moves each cache breakpoint that sits on a tool change block of an Anthropic request to the nearest block before it that Anthropic
 * caches, in the same message or an earlier one. Returns the payload, changed in place, or undefined when it has no such breakpoint.
 */
export function cacheableBreakpoints(payload: unknown): unknown {
  const messages = (payload as { messages?: unknown } | undefined)?.messages;
  if (!Array.isArray(messages)) return undefined;
  const blocks: Block[] = (messages as WireMessage[]).flatMap(message => Array.isArray(message?.content) ? message.content as Block[] : []);
  let moved = false;
  blocks.forEach((block, index) => {
    if (!block?.cache_control || !TOOL_CHANGES.has(block.type ?? "")) return;
    const control = block.cache_control;
    delete block.cache_control;
    moved = true;
    for (let at = index - 1; at >= 0; at--) {
      const before = blocks[at]!;
      if (!CACHED.has(before.type ?? "")) continue;
      before.cache_control ??= control;
      return;
    }
  });
  return moved ? payload : undefined;
}

const isPlainObject = (value: object): value is Record<string, unknown> => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * `value` with every frozen array in it copied, sharing every other node, or `value` itself when it holds none. The copy is an unfrozen array
 * with the same items, and each plain object on the way to one is a spread with the same keys in the same order, so JSON.stringify writes the same
 * bytes. V8's JSON.stringify leaves its fast path at a frozen array, and the later in the body it meets one, the more it pays: on a copy rig on 11-23,
 * the Anthropic SDK's encode of an 8.8 MB request took 113 to 148 ms with the frozen `required` arrays of pi-durable's frozen tool schemas in
 * `tools`, which follow the messages, and 26 to 36 ms with those arrays copied (~/work/pi-host-stalls/m-request-cpu/report.md).
 */
export function thawArrays<T>(value: T): T {
  if (Array.isArray(value)) {
    let out: unknown[] = Object.isFrozen(value) ? value.slice() : value;
    value.forEach((item: unknown, index: number) => {
      const next = thawArrays(item);
      if (next === item) return;
      if (out === value) out = value.slice();
      out[index] = next;
    });
    return out as T;
  }
  if (value === null || typeof value !== "object" || !isPlainObject(value)) return value;
  let out: Record<string, unknown> = value;
  for (const key of Object.keys(value)) {
    const item = value[key];
    const next = thawArrays(item);
    if (next === item) continue;
    if (out === value) out = { ...value };
    out[key] = next;
  }
  return out as T;
}

/**
 * The sections of a leading system message that differ between two conversations of one agent started minutes apart: `guidance` names the
 * conversation's own scratch folder, `harness` is the digest ranked for its first input, and `working` is the agent's working memory, which
 * its work thread rewrites after each turn. In 40 job starts of thread 72ba1ed2 on 11-23, every other section hashed the same, and these three
 * sat at the 4th, 7th and 10th of 10 places, so each start wrote about 98k of its 111k characters to the cache again, and starts read only the
 * tools from the cache: 770 starts in 24 h wrote $283.6 of cache (~/work/tokens-slow-parallel/job-prefix.md).
 */
export const PER_CONVERSATION_SECTIONS: ReadonlySet<string> = new Set(["guidance", "harness", "working"]);

/**
 * The section with the lines of Prime's base prompt that name the thread and its home: the working directory, the thread's file after
 * "Conversation log:", and for a job the name of the thread that started it. `prime-prompt.ts` cuts them out of `preamble` for a new
 * context and renders them here, and a leading system message that holds this key is laid out shared sections first (`sharedFirst`).
 * A context from before keeps the lines in `preamble` and has no such key, so its requests keep the order and the bytes the cache holds
 * for it.
 *
 * The lines sat at about character 2,300 of the system prompt, so no two threads shared a cached prompt past the tools: of 832 duty and
 * check-in jobs in the 14 days to 11-29, each its own thread file, 0 read more than the tools block at their first request, and two runs
 * of API portal's d4 started 49 s apart with every section equal but that line each wrote 60.3k tokens
 * (~/work/p467-prompt-slop/duty-job/NOTES.md).
 */
export const THREAD_SECTION = "thread";
/** The section with the agent's `brief.md`, which `prime-prompt.ts` cuts off the end of `context` for the same contexts. */
export const BRIEF_SECTION = "agent-brief";

/**
 * The sections that read the same in every thread of one kind on the box, whatever its home or agent, and change only with a release or
 * an edit of the unslop skill: Prime's text without the thread's lines, the chat brief of a root and the writing standard. They go
 * first, and their breakpoint replaces the one on the tools: two requests with the same tools send the same text here, so the block is
 * read wherever the tools were, and the tools are 9.3k tokens of it. In the 14 days to 11-30, 4,174 of 9,266 context starts read the
 * tools from the cache and nothing after them, and for 3,633 of those another context with the same tools and this text had run on the
 * same account within the hour (~/work/p467-thread-line/REPORT.md).
 */
export const BOX_SECTIONS: readonly string[] = ["preamble", "delegation", "mcp", "guidance", "writing"];
/**
 * The sections that read the same in every thread at one home, whichever agent the thread belongs to, and follow files that change
 * during a day: the AGENTS.md and CLAUDE.md files, the skills lists, the repo's rules and the owner's corrections. A section neither
 * list names goes after their breakpoint, so a new section is taken as a thread's own until it is added to one.
 */
export const HOME_SECTIONS: readonly string[] = ["context", "skills", "repo-skills", "rules", "corrections"];
/**
 * The section with the corrections lines a job's task picked, which `prime-prompt.ts` cuts off the end of a job's corrections block for
 * the same contexts, empty when the task picked none. Only a conversation that reads a job's block holds the key.
 */
export const TASK_CORRECTIONS_SECTION = "corrections-task";
/**
 * The box section that follows the task in a job's conversation: its brief lines name its own scratch folder. A job's conversation is
 * one that holds TASK_CORRECTIONS_SECTION or its digest as the `harness` section; a chat's root has neither.
 */
const JOB_OWN: ReadonlySet<string> = new Set(["guidance"]);
/** The order of the sections after the shared ones: the agent's, then the thread's, then every other in the order the context holds it. */
const OWN_FIRST: readonly string[] = [BRIEF_SECTION, "instructions", "working", THREAD_SECTION];

type Section = [key: string, text: string | null];
type SystemMessage = Extract<Message, { role: "system" }>;
const textOf = (head: SystemMessage, sections: Section[]): string => getSystemMessageText({ ...head, sections: Object.fromEntries(sections) } as SystemMessage);

/** The sections of a context that holds THREAD_SECTION in the order they go out: the box's, the home's, the agent's, the thread's, the rest. */
function sharedFirst(entries: Section[]): { box: Section[]; home: Section[]; own: Section[] } {
  const job = entries.some(([key, text]) => (key === "harness" || key === TASK_CORRECTIONS_SECTION) && text !== null);
  const pick = (keys: readonly string[]): Section[] => keys.flatMap(key => entries.filter(entry => entry[0] === key && !(job && JOB_OWN.has(key))));
  const [box, home] = [pick(BOX_SECTIONS), pick(HOME_SECTIONS)];
  const rest = entries.filter(entry => !box.includes(entry) && !home.includes(entry));
  return { box, home, own: [...pick(OWN_FIRST), ...rest.filter(([key]) => !OWN_FIRST.includes(key))] };
}

/**
 * `messages` with the leading system message's own sections moved after its shared ones, each text unchanged, and `stable`, the prompt text
 * of the shared ones; the same array and no `stable` when the message has no own section or nothing before them. In a context from before
 * THREAD_SECTION the shared ones are every section but PER_CONVERSATION_SECTIONS, in the order the context holds them. In a context that
 * holds it they are BOX_SECTIONS, then HOME_SECTIONS, and `box` is the prompt text of the first, which `stable` starts with.
 */
export function stableFirst(messages: readonly Message[]): { messages: readonly Message[]; stable?: string; box?: string } {
  const head = messages[0];
  if (head?.role !== "system" || !head.sections) return { messages };
  const entries: Section[] = Object.entries(head.sections);
  const laidOut = THREAD_SECTION in head.sections ? sharedFirst(entries) : undefined;
  const shared = laidOut ? [...laidOut.box, ...laidOut.home] : entries.filter(([key]) => !PER_CONVERSATION_SECTIONS.has(key));
  const own = laidOut ? laidOut.own : entries.filter(([key]) => PER_CONVERSATION_SECTIONS.has(key));
  const stable = textOf(head, shared);
  if (!own.some(([, text]) => text !== null) || stable.length === 0) return { messages };
  const lead = { ...head, sections: Object.fromEntries([...shared, ...own]) } as SystemMessage;
  const box = laidOut && textOf(head, laidOut.box);
  return { messages: [lead, ...messages.slice(1)], stable, ...(box && stable.startsWith(`${box}\n\n`) ? { box } : {}) };
}

type TextBlock = { type?: string; text?: unknown; cache_control?: unknown };

/**
 * Splits an Anthropic request's system prompt block, the last `system` block, into `stable` and the rest, and puts a copy of its breakpoint on
 * `stable`. The breakpoint on pi-ai's OAuth identity line goes, since the one on `stable` caches the same prefix and more, so the request keeps
 * Anthropic's limit of 4 breakpoints: tools, `stable`, the rest and the last message. With `box`, which `stable` starts with, `stable` goes out
 * as two blocks, `box` and what follows it, each with the breakpoint, and the breakpoint on the tools goes, since the one on `box` caches the
 * tools and more: `box`, `stable`, the rest and the last message. Returns the payload, changed in place, or undefined when the block does not
 * start with `stable` or has no breakpoint.
 */
export function splitSystem(payload: unknown, stable: string, box?: string): unknown {
  const system = (payload as { system?: unknown } | undefined)?.system;
  if (!Array.isArray(system) || system.length === 0) return undefined;
  const last = system.at(-1) as TextBlock;
  if (last?.type !== "text" || !last.cache_control || typeof last.text !== "string" || !last.text.startsWith(`${stable}\n\n`)) return undefined;
  for (const block of system.slice(0, -1) as TextBlock[]) delete block.cache_control;
  const mark = (text: string): TextBlock => ({ type: "text", text, cache_control: { ...(last.cache_control as object) } });
  const tools = (payload as { tools?: unknown }).tools;
  const split = box !== undefined && stable.startsWith(`${box}\n\n`);
  if (split && Array.isArray(tools)) for (const tool of tools as { cache_control?: unknown }[]) delete tool.cache_control;
  system.splice(-1, 1, ...(split ? [mark(box), mark(stable.slice(box.length + 2))] : [mark(stable)]), { ...last, text: last.text.slice(stable.length + 2) });
  return payload;
}

type StreamOptions = { onPayload?: (payload: unknown, model: never) => unknown } | undefined;

/**
 * `inner` with each request's images viewable, its transcript folded, its stable system sections first and its breakpoints on cacheable blocks;
 * `now` is the clock the fold reads.
 */
export function withCacheShape(inner: Provider, now: () => number = Date.now): Provider {
  const shape = <O extends StreamOptions>(context: { messages: Message[] }, options: O): [{ messages: Message[] }, O] => {
    const { messages, stable, box } = stableFirst(foldSystem(viewableImages(context.messages), now()));
    const own = options?.onPayload;
    const onPayload = async (payload: unknown, model: never): Promise<unknown> => {
      const next = (await own?.(payload, model)) ?? undefined;
      const base = next ?? payload;
      const moved = cacheableBreakpoints(base);
      const split = stable === undefined ? undefined : splitSystem(base, stable, box);
      const shaped = moved ?? split ?? next;
      const sent = shaped ?? payload;
      const thawed = thawArrays(sent);
      return thawed === sent ? shaped : thawed;
    };
    const kept = withoutEmptyReplies(messages);
    return [kept === context.messages ? context : { ...context, messages: [...kept] }, { ...options, onPayload } as O];
  };
  return {
    ...inner,
    stream: (model, context, options) => {
      const [shaped, opts] = shape(context, options as StreamOptions);
      return inner.stream(model, shaped as typeof context, opts as typeof options);
    },
    streamSimple: (model, context, options) => {
      const [shaped, opts] = shape(context, options as StreamOptions);
      return inner.streamSimple(model, shaped as typeof context, opts as typeof options);
    },
  };
}
