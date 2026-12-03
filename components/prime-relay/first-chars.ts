import { Transform } from "node:stream";

/**
 * The upgrade header a client sets on `GET /v1/daemon`, with a character count, to get every `list` answer with each row's `firstMessage` cut to
 * that many characters (`cutFirstMessages`). The chat service keeps 2,000 of them (FIRST_TASK_CHARS in legacy/prime/user-history/src/first-task.ts)
 * and drops the rest when the answer arrives. On 12-03 firstMessage was 107.0 of the 117.0 MB in us-metal02's full list of 13,082 rows, and
 * 22.3 MB cut to 2,000 characters. A first message that opens with `<skill` goes whole, because the client reads its user message from the
 * end of the skill block before it cuts. This file imports nothing outside Node, because the relay is installed alone.
 */
export const FIRST_CHARS_HEADER = "x-prime-first-chars";
const NEWLINE = 10;
/** Long enough to hold `{"id":"daemon_123456","type":"response","command":"list"`. */
const HEAD_BYTES = 256;
const LIST_ANSWER = (head: string): boolean => head.startsWith("{") && head.includes('"type":"response"') && head.includes('"command":"list"');

/** A `list` answer line with each row's firstMessage cut to `limit` characters. A line that does not parse goes as it came. */
export function cutLine(line: Buffer, limit: number): Buffer {
  let answer: { data?: { sessions?: unknown } };
  try { answer = JSON.parse(line.toString("utf8")) as typeof answer; } catch { return line; }
  const sessions = answer.data?.sessions;
  if (!Array.isArray(sessions)) return line;
  let cut = false;
  for (const row of sessions as { firstMessage?: unknown }[]) {
    const first = row?.firstMessage;
    if (typeof first !== "string" || first.length <= limit || first.trimStart().startsWith("<skill")) continue;
    row.firstMessage = first.slice(0, limit);
    cut = true;
  }
  return cut ? Buffer.from(JSON.stringify(answer) + "\n") : line;
}

/** The daemon-to-client byte stream with every `list` answer cut by `cutLine`; each other line passes as its bytes arrive. */
export function cutFirstMessages(limit: number): Transform {
  let mode: "start" | "pass" | "list" = "start";
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const take = (): Buffer => { const all = Buffer.concat(pending, pendingBytes); pending = []; pendingBytes = 0; return all; };
  return new Transform({
    transform(data: Buffer, _encoding, done) {
      let at = 0;
      while (at < data.length) {
        const end = data.indexOf(NEWLINE, at);
        const piece = data.subarray(at, end < 0 ? data.length : end + 1);
        at += piece.length;
        if (mode === "pass") {
          this.push(piece);
          if (end >= 0) mode = "start";
          continue;
        }
        pending.push(piece);
        pendingBytes += piece.length;
        if (end >= 0) {
          const line = take();
          this.push(mode === "list" || LIST_ANSWER(line.subarray(0, HEAD_BYTES).toString("utf8")) ? cutLine(line, limit) : line);
          mode = "start";
        } else if (mode === "start" && pendingBytes >= HEAD_BYTES) {
          const start = take();
          if (LIST_ANSWER(start.subarray(0, HEAD_BYTES).toString("utf8"))) { pending = [start]; pendingBytes = start.length; mode = "list"; }
          else { this.push(start); mode = "pass"; }
        }
      }
      done();
    },
    flush(done) {
      if (pendingBytes) this.push(take());
      done();
    },
  });
}
