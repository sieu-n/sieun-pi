import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { chatOf, readSettings, type Registry, RegistryReader, registrySource, type Settings, type ToolExclusion } from "./scope.ts";

export const TOOL_KINDS = ["tool_call", "tool_result"] as const;

/**
 * settings.json `excludeToolOutput`, the owner's list since board todo t113 (10-28), or an error with its one line. Vent's tool output
 * carries secrets, and a missing list would let them into the index.
 */
export function toolExclusion(settings: Settings = readSettings()): ToolExclusion {
  const value = settings.excludeToolOutput;
  if ("error" in value) throw new Error(value.error);
  return value;
}

/** The private agents' threads, or the one line that says the list is unread and their tool rows may show. */
export type PrivateThreads = { threads: string[] } | { warning: string };

let privateCache: { key: string; read: PrivateThreads } | null = null;

/**
 * Every thread of the agents the chat flags `privateTools`, from its private-tool-threads.json (`Settings.privateToolThreads`), read again
 * when the file changes. pi-host's index keeps a tool call's arguments inside its assistant entry (pi-host durable/threads.ts
 * `describeEntry`), so a search leaves both the tool-result and the assistant entries of these threads out. A missing or torn file still
 * lets the search run, and its warning goes into every answer.
 */
export function privateThreads(settings: Settings = readSettings()): PrivateThreads {
  const path = settings.privateToolThreads;
  let key = "missing";
  try { const stat = statSync(path); key = `${path}:${stat.mtimeMs}:${stat.size}`; } catch {}
  if (privateCache?.key === key) return privateCache.read;
  const unread = (why: string): PrivateThreads => ({ warning: `pi-history: ${path} ${why}, so the tool rows of private agents may show` });
  let read: PrivateThreads;
  if (key === "missing") read = unread("is missing");
  else {
    try {
      const agents = (JSON.parse(readFileSync(path, "utf8")) as { agents?: unknown }).agents;
      const lists = agents && typeof agents === "object" ? Object.values(agents) : null;
      read = lists && lists.every(list => Array.isArray(list) && list.every(thread => typeof thread === "string"))
        ? { threads: [...new Set((lists as string[][]).flat())] } : unread("has no agents map of thread lists");
    } catch (error) {
      read = unread(`is unreadable (${(error as Error).message})`);
    }
  }
  privateCache = { key, read };
  return read;
}

const NAME_LINE = /"type":"session_info"[^\n]*?"name":"((?:[^"\\]|\\.)*)"/;

/**
 * Decides which roots lose their tool docs: a root whose chat, resolved by scope.ts `chatOf` through chat-jobs.json, is in
 * `excludeToolOutput.chats`. A subagent counts through its root, so a whole job tree goes with its chat.
 */
export class ToolOutputPolicy {
  private registry: Registry = { jobs: {} };
  private chats = new Set<string>();
  /** The registry and chat list the cached verdicts were made from. */
  private basis = "";
  private readonly names = new Map<string, string | null>();
  private readonly verdicts = new Map<string, boolean>();
  private readonly reader: RegistryReader;
  private readonly db: DatabaseSync;
  private readonly sessionsDir: string;
  /** When the last registry read started, so a file born after it waits for a newer read. */
  refreshedAt = 0;

  constructor(db: DatabaseSync, sessionsDir: string, reader?: RegistryReader) {
    this.db = db;
    this.sessionsDir = sessionsDir;
    this.reader = reader ?? new RegistryReader(() => registrySource(readSettings()));
  }

  async refresh(): Promise<void> {
    const started = Date.now();
    const registry = await this.reader.read();
    const chats = new Set(toolExclusion().chats);
    const basis = JSON.stringify([[...chats], registry.jobs]);
    if (basis !== this.basis) {
      this.basis = basis;
      this.registry = registry;
      this.chats = chats;
      this.verdicts.clear();
      this.names.clear();
    }
    this.refreshedAt = started;
  }

  excludes(root: string): boolean {
    let verdict = this.verdicts.get(root);
    if (verdict === undefined) {
      verdict = this.chats.has(chatOf(root, this.registry, (r) => this.nameOf(r)));
      this.verdicts.set(root, verdict);
    }
    return verdict;
  }

  /** Drops what is cached for a root, for when its transcript names it. */
  forget(root: string): void {
    this.verdicts.delete(root);
    this.names.delete(root);
  }

  /** Every root in the index that loses its tool docs. */
  excludedRoots(): string[] {
    const roots = this.db.prepare("SELECT DISTINCT root FROM files").all() as { root: string }[];
    return roots.map((r) => String(r.root)).filter((root) => this.excludes(root));
  }

  /** A root's name from the index, else from the session_info line near the top of its transcript, which may not be indexed yet. */
  private nameOf(root: string): string | null {
    const known = this.names.get(root);
    if (known !== undefined) return known;
    const row = this.db.prepare("SELECT name FROM files WHERE session = ? AND depth = 0 AND name IS NOT NULL LIMIT 1").get(root) as { name: string } | undefined;
    const name = row?.name ?? this.peekName(root);
    this.names.set(root, name);
    return name;
  }

  private peekName(root: string): string | null {
    let fd: number;
    try {
      fd = openSync(join(this.sessionsDir, `${root}.jsonl`), "r");
    } catch {
      return null;
    }
    try {
      const buf = Buffer.alloc(64 << 10);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const m = NAME_LINE.exec(buf.toString("utf8", 0, n));
      return m ? (JSON.parse(`"${m[1]}"`) as string) : null;
    } finally {
      closeSync(fd);
    }
  }
}
