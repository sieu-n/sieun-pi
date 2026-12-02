import { execFile } from "node:child_process";

/**
 * The EEVDF slice the chat's main thread asks Linux for, in ns, against the kernel's 2.8 ms default (se.slice in /proc/<pid>/sched on
 * us-metal02). A shorter slice gives the thread an earlier deadline, so it runs soon after it wakes instead of after the running task's slice;
 * its CPU share stays the one its cgroup weight gives. From 04:50 to 05:30Z on 12-02 the live chat
 * switched between 0.5 ms and the default every 2 min: it waited for a CPU 0.054 s per second it ran against 0.133 s at loads 151 and 171,
 * and its worst quarter-second wait at p99 fell from a median of 46 ms to 21 ms (~/work/d7-chat-stall-1202/ab.py).
 */
export const MAIN_SLICE_NS = 500_000;

/**
 * Asks for MAIN_SLICE_NS on this process's main thread alone with util-linux chrt, which sets a SCHED_OTHER runtime with no privilege since
 * 2.41. Off Linux, as on the Mac, it does nothing; a box with no chrt logs the error and keeps the default.
 */
export function shortenMainSlice(log: (line: string) => void): Promise<void> {
  if (process.platform !== "linux") return Promise.resolve();
  return new Promise(resolve => {
    execFile("chrt", ["--other", "--sched-runtime", String(MAIN_SLICE_NS), "-p", "0", String(process.pid)], error => {
      log(error ? `main slice: ${error.message}` : `main slice: ${MAIN_SLICE_NS / 1e6} ms`);
      resolve();
    });
  });
}
