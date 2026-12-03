/**
 * A test agent's own corrections ledger: `corrections.json` in the folder beside its folder (`ownFolder`). Its correction_add writes there (prime-chat.ts `ownCorrection`),
 * never to the owner's ledger and never to the file a driver named (`AgentRef.corrections`), which serves many runs. The copy starts as the
 * named file, else the owner's ledger, at the first fence or the first write, whichever comes first. From then on every read by the agent
 * sees it: its prompt (prime-prompt.ts), its fence's bind over the owner's ledger paths and CORRECTIONS_LEDGER (fence.ts `ledgerOf`),
 * pi-host's read tool (test-fence.ts) and apps/chat GET /api/corrections.
 *
 * A write replaces the text in place, so the file keeps its inode and a running fence's bind of it shows the new text.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export const OWN_LEDGER = "corrections.json";

/**
 * The folder beside a test agent's folder, `.<slug>` in the same agents folder, that holds the files pi-host keeps for it: its ledger copy,
 * its global harness copy, and on Linux the folders its fence shows at /tmp, ~/scratch and his caches' paths (fence.ts). Its own folder then
 * lists what a real agent's lists: on 12-03 a builder's own folder listed .tmp, corrections.json, .caches, .scratch and harness-global
 * beside no brief.md, and its first write to .scratch failed with EACCES (p551). An archive removes it with the agent's folder.
 */
export const ownFolder = (dir: string): string => join(dirname(dir), `.${basename(dir)}`);

/** The ledger copy's path for an agent's folder. */
export const ownLedgerPath = (dir: string): string => join(ownFolder(dir), OWN_LEDGER);

/** A test agent's copy of the global harness store (agent-profile.ts `testGlobalHarnessDir`), which its fence on Linux shows at his store's path. */
export const ownGlobalHarness = (dir: string): string => join(ownFolder(dir), "harness-global");

/** The owner's ledger as pi-host's prompt reads it (prime-prompt.ts `chatDataDir`). */
export const ownerLedgerPath = (home = homedir(), env: NodeJS.ProcessEnv = process.env): string =>
  join(env.AGENT_CHAT_SHARED_DIR || env.AGENT_CHAT_DATA_DIR || join(home, ".prime", "agent", "browser-chat"), "corrections.json");

/** The ledger a test agent reads: its copy once made, else the file its driver named; undefined for a real agent or a test agent with neither. */
export function ledgerRead(agent: { test?: boolean; dir: string; corrections?: string | undefined }): string | undefined {
  if (!agent.test) return undefined;
  const own = ownLedgerPath(agent.dir);
  return existsSync(own) ? own : agent.corrections;
}

/** The agent's copy, made now from the named file, else from `owner`, else as an empty ledger when neither exists. */
export function ownLedger(agent: { dir: string; corrections?: string | undefined }, owner = ownerLedgerPath()): string {
  const own = ownLedgerPath(agent.dir);
  if (existsSync(own)) return own;
  const from = agent.corrections ?? owner;
  const text = existsSync(from) ? readFileSync(from, "utf8") : JSON.stringify({ corrections: [] });
  mkdirSync(dirname(own), { recursive: true });
  try {
    writeFileSync(own, text, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return own;
}
