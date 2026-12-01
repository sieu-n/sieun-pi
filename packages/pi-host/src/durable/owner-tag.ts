/**
 * The owner tag every process of a durable thread carries, so the d2 orphan reaper (sieun-pi `legacy/prime/user-history/src/orphan-reaper.ts`)
 * can name the thread that started it.
 */
import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { stablePath } from "./release-path.ts";

/** The folder of the tag-only systemd-run shim (`unit-tag/systemd-run`), first on the PATH of each kernel and each `bash` tool call. */
export const UNIT_TAG_DIR = fileURLToPath(new URL("./unit-tag", import.meta.url));

/**
 * The owner tag of a thread's processes, its kernels' and its `bash` tool calls': LC_PRIME_SESSION=<thread id>@<host>, as sieun-rules
 * kernel-own.py sets for a Prime kernel, and PATH with the shim that passes it to a systemd-run unit. ssh sends LC_* variables, so a command the thread runs on another box carries it too. The d2
 * orphan reaper stops a process once its thread is archived; on 10-31 the units vent-lat-cold and dmext-slow-b of pi threads named no owner.
 *
 * A job's processes also carry the job tag LC_PRIME_JOB=<thread id>:<job>/<job>/<own conversation>, `jobs` from the job under the root down
 * to the conversation itself (`children.ts` `jobChain`), which both systemd-run shims pass to a unit. A thread lives for weeks, so the thread
 * tag alone never stopped a job's unit: on 11-30 the fixture server p466dd-fix0.service of a job of thread 72ba1ed2 had run 15 h on
 * 127.0.0.1:5741 with no connection, long after the job. `thread-units.ts` stops a unit by this tag when its job finishes or is removed. The
 * root conversation has no job tag.
 */
export function ownerTag(threadId: string, path: string, sep: string, host = hostname(), jobs: readonly number[] = []): { LC_PRIME_SESSION: string; PATH: string; LC_PRIME_JOB?: string } {
  return {
    LC_PRIME_SESSION: `${threadId}@${host.split(".")[0]}`, PATH: [stablePath(UNIT_TAG_DIR), path].filter(Boolean).join(sep),
    ...(jobs.length ? { LC_PRIME_JOB: `${threadId}:${jobs.join("/")}` } : {}),
  };
}

