/**
 * A test agent's kernel has the variable names a real agent's kernel has (kernel-env.ts, fence.ts `fenceVars`, p551), besides the known
 * differences: the egress proxy's names, which a test kernel gets, the credentials its fence unsets, and on macOS its own-folder names.
 * Before, a Linux test kernel alone had RLM_GLOBAL_HARNESS_STATE_DIR (5d7231967), CORRECTIONS_LEDGER and SVC_UNITS, so `env` told a
 * builder which kind of agent it was.
 * Each env is built as pi-host builds it: the host's env, the names rlm.ts sets for every kernel, `kernelEnvOf`, then the fence's sets and
 * unsets, read from bwrap's argv on Linux and from `fenceVars` on macOS, where sandbox-exec is missing on this box.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/kernel-env-names.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentRef } from "../../src/durable/agent-profile.ts";
import { fenceVars, type Fence } from "../../src/durable/fence.ts";
import { kernelEnvOf } from "../../src/durable/kernel-env.ts";
import { fenceArgv, fenceOf } from "../../src/durable/test-fence.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-env-names-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const home = join(dir, "home");
const agentDir = join(home, ".prime", "agent");
for (const [path, text] of [[join(agentDir, "harness", "harness_state.json"), '{"entries": {}}'], [join(agentDir, "browser-chat", "corrections.json"), '{"corrections": []}']]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}
// The fence folder and the owner's ledger folders of this box stay out of the run.
process.env.XDG_RUNTIME_DIR = join(dir, "run");
mkdirSync(process.env.XDG_RUNTIME_DIR, { recursive: true });
for (const name of ["AGENT_CHAT_SHARED_DIR", "AGENT_CHAT_DATA_DIR", "RLM_GLOBAL_HARNESS_STATE_DIR", "CORRECTIONS_LEDGER", "SVC_UNITS"]) delete process.env[name];
// A credential in the host's env, which a test kernel's fence unsets.
process.env.LINEAR_API_KEY = "lin_fake_p551";

/** The names the egress proxy needs, which a real kernel never has. */
const PROXY = ["HTTP_PROXY", "HTTPS_PROXY", "NODE_USE_ENV_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"].sort();
/** The Mac sandbox has no bind mounts, so a Mac test kernel names its own folders and its ledger, and a real Mac kernel keeps the env it had. */
const MAC_OWN = ["ASIDE_BROWSER_STATE", "CORRECTIONS_LEDGER", "PIP_CACHE_DIR", "RLM_GLOBAL_HARNESS_STATE_DIR", "XDG_CACHE_HOME", "XDG_STATE_HOME", "npm_config_cache"];
/** Names every kernel has: those rlm.ts sets, of which the fence sets one again on macOS, and TMPDIR, which launchd gives pi-host there. */
const EVERY_KERNEL = { PI_HOST_CHAT_URL: "http://127.0.0.1:5184", RLM_SESSION_DIR: join(dir, "session"), PRIME_AGENT_CODING_AGENT_DIR: agentDir, TMPDIR: tmpdir() };

const ref = (name: string, test: boolean): AgentRef => ({ agent: `ag_${name}`, dir: join(home, ".pi", "agent", "agents", name), role: "work", ...test ? { test: true as const } : {} });

/** A kernel's env names as pi-host builds them on `platform`, with the fence of a test agent. */
function names(agent: AgentRef, platform: NodeJS.Platform, fence?: Fence): Set<string> {
  const env: Record<string, string | undefined> = { ...process.env, ...EVERY_KERNEL, ...kernelEnvOf(agent, agentDir, platform) };
  if (fence && platform === "linux") {
    const argv = fenceArgv(fence, "linux");
    for (let i = 0; i < argv.indexOf("--"); i++) {
      if (argv[i] === "--setenv") env[argv[i + 1]!] = argv[i + 2];
      if (argv[i] === "--unsetenv") delete env[argv[i + 1]!];
    }
  }
  if (fence && platform === "darwin") {
    for (const name of fence.unset) delete env[name];
    Object.assign(env, fenceVars(fence, "darwin").set);
  }
  return new Set(Object.keys(env).filter(name => env[name] !== undefined));
}

function compare(platform: NodeJS.Platform, fence: Fence, agent: AgentRef, known: readonly string[]): void {
  const real = names(ref("real", false), platform);
  const fenced = names(agent, platform, fence);
  const onlyTest = [...fenced].filter(name => !real.has(name)).sort();
  const onlyReal = [...real].filter(name => !fenced.has(name)).sort();
  assert.deepEqual(onlyTest, [...known].sort(), `names only a test kernel has on ${platform}: ${onlyTest.join(" ")}`);
  assert.ok(onlyReal.includes("LINEAR_API_KEY"), onlyReal.join(" "));
  assert.deepEqual(onlyReal, onlyReal.filter(name => fence.unset.includes(name)), `names only a real kernel has on ${platform} besides the credentials its fence unsets: ${onlyReal.filter(name => !fence.unset.includes(name)).join(" ")}`);
}

test("on Linux a test kernel's variable names are a real kernel's, besides the proxy's and the unset credentials", { skip: process.platform !== "linux" }, () => {
  const agent = ref("names-linux", true);
  const fence: Fence = {
    ...fenceOf(agent, { thread: "t-names", sessionDir: EVERY_KERNEL.RLM_SESSION_DIR }, home, "linux", [], []),
    units: join(dir, "units.sock"),
    net: { chat: join(dir, "chat.sock"), chatPort: 5184, proxy: join(dir, "proxy.sock") },
  };
  compare("linux", fence, agent, PROXY);
});

test("on macOS a test kernel's variable names are a real kernel's, besides the proxy's, its own folders' and the unset credentials", () => {
  const agent = ref("names-mac", true);
  const fence: Fence = {
    ...fenceOf(agent, { thread: "t-names", sessionDir: EVERY_KERNEL.RLM_SESSION_DIR }, home, "darwin", [], []),
    net: { chat: "", chatPort: 5184, proxy: "", tcp: { chat: 41001, proxy: 41002 } },
  };
  compare("darwin", fence, agent, [...PROXY, ...MAC_OWN]);
});
