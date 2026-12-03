/**
 * The kernel variables that differ by kind of agent (p551).
 * - On Linux a test kernel gets none that a real kernel lacks. Its fence binds the agent's copy of the global harness store at the store's
 *   default path, where pi-rlm's harness.py reads it with RLM_GLOBAL_HARNESS_STATE_DIR unset, and its ledger at the owner's paths, where
 *   the board skill reads it. Before, a Linux test kernel alone had RLM_GLOBAL_HARNESS_STATE_DIR (5d7231967).
 * - On macOS the sandbox has no bind mounts, so a test kernel names its copy of the global store here, and its fence names its own cache,
 *   state and temp folders and its ledger (fence.ts `fenceVars`). A real Mac kernel keeps the env it had.
 */
import { type AgentRef, testGlobalHarnessDir } from "./agent-profile.ts";
import { getGlobalHarnessStateDir } from "./vendor/prime-harness.ts";

/** The variable pi-rlm's harness.py reads the global store's folder from, else `<PRIME_AGENT_CODING_AGENT_DIR>/harness`. */
export const GLOBAL_HARNESS_ENV = "RLM_GLOBAL_HARNESS_STATE_DIR";

/** The kernel variables of `agent` in pi-host's `agentDir`; for a test agent it makes its copy of the global store again first. */
export function kernelEnvOf(agent: AgentRef | undefined, agentDir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  if (!agent?.test) return {};
  const own = testGlobalHarnessDir(agent, getGlobalHarnessStateDir(agentDir));
  return platform === "darwin" ? { [GLOBAL_HARNESS_ENV]: own } : {};
}
