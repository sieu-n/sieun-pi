import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** The prime-agent package folder, whose `skills` is the bundled set when no installed release is found. */
export function primePackageDir(): string {
  return dirname(dirname(new URL(import.meta.resolve("prime-agent")).pathname));
}

/**
 * The skills folder of the Prime release the daemon runs, so a skill's `<location>` is the path a Prime chat sees: the release
 * `~/.local/share/prime-agent/bin/prime-agent` points to, then the prime-agent package's own. It is the one source of Prime's bundled
 * skills (`goal`, `compact`, `edit`, `agent-observe`, `refine`, `rlm-heartbeat`) for every sieun-pi package. Read it at each use, because
 * a Prime update moves the bundled skills to a new release folder and deletes the old one.
 */
export function bundledSkillsDir(home = homedir()): string {
  try {
    const dir = join(dirname(realpathSync(join(home, ".local/share/prime-agent/bin/prime-agent"))), "skills");
    if (existsSync(dir)) return dir;
  } catch {
    // No installed release: the package's copy.
  }
  return join(primePackageDir(), "skills");
}

/**
 * The artifact dir of one session, which holds its kernel snapshot, harness store and children, in Prime's layout.
 *
 * A child's session file lives in its own `sub-xxxxxxxx` dir under the parent's artifact dir, so that dir is the child's artifact dir.
 * A root's artifact dir is `<agent dir>/session-artifacts/<session id>`, which is where Prime keeps it for `<agent dir>/sessions/<id>.jsonl`.
 * A session with no file has none, and the caller picks a temporary dir.
 */
export function sessionArtifactDir(sessionId: string, sessionFile: string | undefined, agentDir: string = getAgentDir()): string | undefined {
  if (!sessionFile) return undefined;
  const dir = dirname(sessionFile);
  if (/^sub-[0-9a-f]{8}$/.test(basename(dir))) return dir;
  return join(agentDir, "session-artifacts", sessionId);
}
