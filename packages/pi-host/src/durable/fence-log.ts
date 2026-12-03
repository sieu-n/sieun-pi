/**
 * The egress log of a test agent: JSON lines for each request its egress proxy (`fence-net.ts`) took, CONNECT or plain http, refused ones
 * included, so a walk's driver reads where the agent's commands went. A request that reaches the far side gets an `open` line then, and
 * every request gets an `end` line once it ends, with the same `id`. A tunnel that a client keeps alive, such as a requests session's,
 * thus shows from its start, while its `end` line waits for its close. pi-host and the chat server's duty helpers each run a proxy for the
 * agent, and both append to the one file. The agent finds neither the file nor its folder, which its fence shows as absent (`fence.ts` `FENCE_TREES`).
 * An archive of the agent removes it (apps/chat agents.ts `dropTestFolder`, prime-relay `folder_remove {egress}`).
 */
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * One line of a request of the agent's egress proxy. `bytesIn` came from the far side to the agent, `bytesOut` went from the agent out.
 * An `open` line has the status the far side gave (200 for a tunnel that connected) and no bytes yet; the `end` line has the totals.
 */
export interface EgressLine {
  agent: string;
  /** The request's own key, which its `open` and `end` lines share. */
  id: string;
  /** `open` when the far side connected or answered, `end` when the request ended or was refused. */
  phase: "open" | "end";
  kind: "connect" | "http";
  /** The http method, CONNECT for a tunnel. */
  method?: string;
  host: string;
  port: number;
  status: number;
  bytesIn: number;
  bytesOut: number;
  /** When the request came in, as an ISO time. */
  start: string;
  /** Time from `start` to this line. */
  ms: number;
  /** Why the proxy refused the request or why it failed. */
  reason?: string;
}

/** A new request key: 12 hex characters, unique enough across the two processes that append to one agent's log. */
export const egressId = (): string => randomBytes(6).toString("hex");

/** The file of `agent`'s egress log on this box: ~/.prime/agent/pi-host/fence/<agent>.jsonl. */
export const egressLogPath = (agent: string, home = homedir()): string =>
  join(home, ".prime", "agent", "pi-host", "fence", `${agent.replace(/[^\w.-]/g, "_")}.jsonl`);

/**
 * Removes the egress log of the archived test agent `agent`, an `ag_<slug>` id, and answers whether it was there. Destructive on shared
 * state: one file at the exact path `egressLogPath` names, never a pattern or a folder.
 */
export function removeEgressLog(agent: string, home = homedir()): boolean {
  if (!/^ag_[\w.-]+$/.test(agent)) throw new Error(`an egress log belongs to one agent id ag_<slug>, not ${JSON.stringify(agent)}`);
  const path = egressLogPath(agent, home);
  const there = existsSync(path);
  rmSync(path, { force: true });
  return there;
}

interface Queue {
  lines: string[];
  writing?: Promise<void>;
}

/** The lines each file still waits to get, by path; a file leaves the map once its queue is written. */
const queues = new Map<string, Queue>();
const failed = new Set<string>();

/**
 * Queues one line for the agent's egress log. The proxy's loop never waits on the disk: each file's lines go out in order, one append
 * at a time, and the lines that came in meanwhile go in the next one.
 */
export function logEgress(line: EgressLine, home = homedir()): void {
  const path = egressLogPath(line.agent, home);
  let queue = queues.get(path);
  if (!queue) queues.set(path, queue = { lines: [] });
  queue.lines.push(`${JSON.stringify(line)}\n`);
  queue.writing ??= drain(path, queue);
}

async function drain(path: string, queue: Queue): Promise<void> {
  try {
    while (queue.lines.length) {
      const text = queue.lines.join("");
      queue.lines = [];
      try {
        await mkdir(dirname(path), { recursive: true });
        await appendFile(path, text);
        failed.delete(path);
      } catch (error) {
        if (!failed.has(path)) console.error(`egress log ${path}: a write failed, and its lines are lost: ${error instanceof Error ? error.message : String(error)}`);
        failed.add(path);
      }
    }
  } finally {
    queue.writing = undefined;
    queues.delete(path);
  }
}

/** Resolves once every line queued so far is in its file; a process's stop awaits it before it exits. */
export async function egressLogsFlushed(): Promise<void> {
  while (queues.size) await Promise.all([...queues.values()].map(queue => queue.writing));
}
