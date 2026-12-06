import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

/** How often a folder whose watch failed is read for changes, and its watch tried again. */
export const POLL_MS = 5_000;

export interface FolderWatch {
  /** Gets a line when the watch fails and when it opens again. */
  log: (line: string) => void;
  pollMs?: number;
  /** Lets the process exit while only this watch is left, as `FSWatcher.unref` does. */
  unref?: boolean;
  /** node:fs `watch`, swapped in tests. */
  open?: typeof watch;
}

/**
 * Calls `changed` with the name of each entry of `dir` that changes, and is the one way the chat watches a folder. node:fs `watch` throws
 * on its call when the user has no inotify instance left: at 06:34:00Z on 12-03 the successor of release-ab0772c threw EMFILE from its
 * boards watch, exited 1 before it took the port, and the chat it replaced stopped too (src/chat-handoff.ts). Here a throw, or an `error`
 * event later, logs one line and reads the folder every `pollMs` instead, comparing each entry's mtime, and tries the watch again on each
 * read until it opens. Returns the stop function.
 */
export function watchFolder(dir: string, changed: (name: string) => void, options: FolderWatch): () => void {
  const { log, pollMs = POLL_MS, unref = false, open = watch } = options;
  let watcher: FSWatcher | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let seen: Map<string, number> | null = null;
  let stopped = false;
  let reading: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  const read = async (): Promise<void> => {
    const now = new Map<string, number>();
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names.map(async name => { try { now.set(name, (await stat(join(dir, name))).mtimeMs); } catch { /* gone since the read */ } }));
    if (stopped) return;
    const before = seen;
    seen = now;
    if (!before) return;
    for (const [name, at] of now) if (before.get(name) !== at) changed(name);
    for (const name of before.keys()) if (!now.has(name)) changed(name);
  };
  // One read at a time, so a slow read never lands after a newer one and hides a change from it. Calls during a read share one read after it.
  const scan = (): Promise<void> => {
    if (!reading) return reading = read().finally(() => { reading = null; });
    return queued ??= reading.then(() => { queued = null; return scan(); });
  };
  const tryOpen = (): unknown => {
    try {
      const next = open(dir, (_event, name) => { if (name) changed(name.toString()); });
      next.on("error", error => { if (watcher === next) failed(error); });
      if (unref) next.unref();
      watcher = next;
      return null;
    } catch (error) { return error ?? new Error("the watch failed"); }
  };
  const tick = () => {
    if (stopped) return;
    const reopened = tryOpen() === null;
    if (reopened) {
      clearInterval(timer!);
      timer = null;
      log(`watch: ${dir}: watching again`);
    }
    void scan().then(() => { if (reopened) seen = null; });
  };
  const failed = (error: unknown) => {
    watcher?.close();
    watcher = null;
    if (stopped || timer) return;
    log(`watch: ${dir}: ${message(error)}; this process reads the folder every ${pollMs / 1000} s instead and tries the watch again each time`);
    void scan();
    timer = setInterval(tick, pollMs);
    if (unref) timer.unref();
  };
  const error = tryOpen();
  if (error !== null) failed(error);
  return () => {
    stopped = true;
    watcher?.close();
    watcher = null;
    if (timer) clearInterval(timer);
    timer = null;
  };
}
