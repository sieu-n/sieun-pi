/**
 * The chat's `private-tool-threads.json` on every other box. pi-history reads `~/.pi/agent/chat/private-tool-threads.json` on its own box
 * (packages/pi-history scope.ts `privateToolThreads`) to keep the tool rows of each agent with `privateTools` out of search. Only the
 * chat's box has a chat server that writes it, so on 12-03 the Mac's pi-history put "is missing, so the tool rows of private agents may
 * show" in every answer. This writes the chat's own text there when the chat writes its copy (`AgentStore.savePrivateToolThreads`) and
 * when a box's link comes up, so a box that was away gets the list it missed.
 *
 * The relay's `file_put` writes only under the box's agents dir (prime-relay ops.ts `underAgents`), and the file lives beside it in
 * `~/.pi/agent/chat`. So the write goes through the relay's `check` op, a shell from the box's home: it writes a temp file beside the
 * target and renames it over, so pi-history reads the old list or the new one, never half of one.
 */
import { isSealed } from "./disk.ts";
import type { RelayHost } from "./host/relay-host.ts";

export const PRIVATE_TOOLS_FILE = "private-tool-threads.json";
/** The relay's `check` op needs a positive limit; it is the same op a wake's check runs through. */
const WRITE_MS = 60_000;

/** The shell that writes `text` to `~/.pi/agent/chat/private-tool-threads.json` on the box through a temp file and a rename. */
export function writeCommand(text: string): string {
  const quoted = `'${text.replaceAll("'", `'\\''`)}'`;
  return `f="$HOME/.pi/agent/chat/${PRIVATE_TOOLS_FILE}" && mkdir -p "\${f%/*}" && printf '%s' ${quoted} > "$f.$$.tmp" && mv "$f.$$.tmp" "$f"`;
}

export interface BoxPrivateToolsDeps {
  /** Every box but the chat's own. */
  boxes(): string[];
  relay(box: string): RelayHost | undefined;
  up(box: string): boolean;
  /** The text of the chat's own copy (`AgentStore.privateToolThreadsText`). */
  text(): string;
  log(line: string): void;
}

export class BoxPrivateTools {
  /** One write at a time per box, each with the text of its own moment, so an older list never lands after a newer one. */
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: BoxPrivateToolsDeps) {}

  /** The chat wrote a new copy of its own: every box that is up gets it now, and a box that is away gets it when its link comes up. */
  changed(): void {
    for (const box of this.deps.boxes()) if (this.deps.up(box)) void this.send(box);
  }

  send(box: string): Promise<void> {
    const next = (this.queues.get(box) ?? Promise.resolve()).then(() => this.write(box));
    this.queues.set(box, next);
    return next;
  }

  private async write(box: string): Promise<void> {
    // A server that handed over to the next one leaves the boxes to it, as it leaves its own disk.
    if (isSealed()) return;
    const relay = this.deps.relay(box);
    if (!relay) {
      this.deps.log(`private tools: ${box} has no relay, so its ~/.pi/agent/chat/${PRIVATE_TOOLS_FILE} stays as it is`);
      return;
    }
    try {
      const answer = await relay.check(writeCommand(this.deps.text()), WRITE_MS);
      if (!answer.ok) this.deps.log(`private tools: writing ${PRIVATE_TOOLS_FILE} on ${box} failed with exit ${answer.code}: ${answer.output.trim()}`);
    } catch (error) {
      this.deps.log(`private tools: writing ${PRIVATE_TOOLS_FILE} on ${box} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
