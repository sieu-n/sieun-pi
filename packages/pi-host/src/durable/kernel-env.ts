/**
 * The variables of a kernel's env that differ by kind of agent. Every kernel of a box gets the same names, real or test, so no name in `env`
 * tells a test agent it runs apart (p551). A real kernel gets each at the value its readers take when it is unset, and a test kernel's fence
 * then points the same names at its own folders (fence.ts `fenceVars`).
 * - On Linux it sets none. The fence binds a test agent's copy of the global harness store at the store's default path, where pi-rlm's
 *   harness.py reads it with RLM_GLOBAL_HARNESS_STATE_DIR unset, and its ledger at the owner's paths, where the board skill reads it.
 * - On macOS no mount shows a file at another path, so every kernel names the global store, the corrections ledger, TMPDIR and the cache
 *   and state folders (`MAC_OWN`). A real kernel's CORRECTIONS_LEDGER is empty, which the board skill reads as unset, so it still asks the
 *   chat host.
 * Before, a Linux test kernel alone had RLM_GLOBAL_HARNESS_STATE_DIR (5d7231967), CORRECTIONS_LEDGER and SVC_UNITS.
 */
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentRef, testGlobalHarnessDir } from "./agent-profile.ts";
import { LEDGER_ENV, MAC_OWN } from "./fence.ts";
import { getGlobalHarnessStateDir } from "./vendor/prime-harness.ts";

/** The variable pi-rlm's harness.py reads the global store's folder from, else `<PRIME_AGENT_CODING_AGENT_DIR>/harness`. */
export const GLOBAL_HARNESS_ENV = "RLM_GLOBAL_HARNESS_STATE_DIR";

/** The kernel variables of `agent` in pi-host's `agentDir`; for a test agent it makes its copy of the global store again first. */
export function kernelEnvOf(agent: AgentRef | undefined, agentDir: string, home = homedir(), platform: NodeJS.Platform = process.platform): Record<string, string> {
  const globalDir = getGlobalHarnessStateDir(agentDir);
  const own = agent?.test ? testGlobalHarnessDir(agent, globalDir) : undefined;
  if (platform !== "darwin") return {};
  return {
    ...Object.fromEntries(Object.entries(MAC_OWN).map(([name, path]) => [name, join(home, path)])),
    TMPDIR: process.env.TMPDIR || tmpdir(),
    [LEDGER_ENV]: "",
    [GLOBAL_HARNESS_ENV]: own ?? globalDir,
  };
}
