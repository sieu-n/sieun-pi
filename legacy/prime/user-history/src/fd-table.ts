import { closeSync, openSync, readFileSync } from "node:fs";

/**
 * The fd table slots the chat service holds from its start. Linux grows a process's fd table when an fd past its end is taken, to the next power
 * of two, and while other threads share the table it waits for an RCU grace period first (fs/file.c `expand_fdtable`, `synchronize_rcu`). That
 * wait sits on whichever call took the fd. At 02:38Z on 12-03 on us-metal02 the chat's main thread sat blocked 10.6 s and then 2.0 s inside
 * two TCP connects of relay reads to the Mac, just back online, with 0.1 s on a CPU and no memory or IO stall in its cgroup; its table was
 * 512 slots after it, for 57 fds open. A multithreaded probe on the box the same hour (~/work/d7-reload-lock-1202/fdtable-rcu.py) took the fd
 * at each doubling, 64 to 1024, in 0.03 to 1.7 s against a median of 7 microseconds. 4096 slots is 8 times that table, about 33 KB, and a
 * table past it still grows as before.
 */
export const FD_TABLE_SLOTS = 4096;

/** This process's fd table size from /proc/self/status `FDSize`; null where there is no /proc, as on macOS. */
export function fdTableSize(): number | null {
  try {
    const found = /^FDSize:\s+(\d+)$/m.exec(readFileSync("/proc/self/status", "utf8"));
    return found ? Number(found[1]) : null;
  } catch { return null; }
}

/**
 * Grows the fd table to `slots` once, before the service serves, by taking fds up to the last slot and closing them, so no later socket or
 * file open pays a grace period. Returns the size before and after, or null with no /proc. An open the fd limit refuses ends the growth there.
 */
export function growFdTable(slots = FD_TABLE_SLOTS): { from: number; to: number } | null {
  const from = fdTableSize();
  if (from === null) return null;
  if (from >= slots) return { from, to: from };
  const opened: number[] = [];
  try {
    for (;;) {
      const fd = openSync("/dev/null", "r");
      opened.push(fd);
      if (fd >= slots - 1) break;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error;
  } finally {
    for (const fd of opened) closeSync(fd);
  }
  return { from, to: fdTableSize() ?? from };
}
