/**
 * The paths and argv of a test agent's fence (`test-fence.ts` has the why). This file imports only node's own modules and own-ledger.ts, so the apps/chat
 * release carries it too and runs a test agent's duty helpers under the same fence (apps/chat server/duty-run.ts).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, type Dirent, type Stats, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { ownFolder, ownGlobalHarness, ownLedger, ownerLedgerPath } from "./own-ledger.ts";

/**
 * The ways out of a fenced command (`fence-net.ts`): the chat proxy for the chat server's port and the egress proxy. On Linux each is a
 * socket outside its network namespace; on macOS `tcp` names the loopback port of each, the only ones its profile lets it connect to.
 */
export interface FenceNet {
  chat: string;
  chatPort: number;
  proxy: string;
  tcp?: { chat: number; proxy: number };
  /**
   * On Linux, the file that names the process holding the agent's one network namespace (fence-net.ts `holdNet`), which each fenced command
   * joins, so its kernel, its bash calls and its units reach each other's loopback ports. Without it each command has a namespace of its own:
   * on release-2d2bc79 a builder's dev server in a unit answered neither its kernel's curl nor its Chrome (p551, 12-03).
   */
  held?: string;
}

export interface Fence {
  /** The agent the fence is for, which the namespace names in `WHOAMI` and the chat proxy in its header. */
  agent?: string;
  /** His home and data roots: a fenced command reads them and writes none of them. */
  readOnly: readonly string[];
  /** The folders inside those it writes. */
  writable: readonly string[];
  /** Credential files and folders, each covered by an empty file or an empty folder. */
  hidden: readonly string[];
  /** Sockets it cannot connect to: on Linux each covered by an empty file, on macOS each a folder or file it cannot connect into. */
  sockets: readonly string[];
  /** On Linux, folders under /run it writes, bound again after /run is emptied, such as its kernel relay's socket folder. */
  binds: readonly string[];
  /** Variables that hold a credential, removed from its environment. */
  unset: readonly string[];
  /** On Linux, the socket of its agent's unit broker (`fence-units.ts`), which the fenced systemd-run and systemctl ask. */
  units?: string;
  /** On Linux, its own network namespace with only these two ways out (`fence-net.ts`). */
  net?: FenceNet;
  /** On Linux, its agent's own folder shown at ~/scratch, writable, with its own thread folders there as they are (`PrivateScratch`). */
  scratch?: PrivateScratch;
  /**
   * On Linux, its agent's own folder shown at /tmp, so no socket another process made in /tmp shows (`OWN_TMP`), and the entries of the
   * real /tmp that hold its home or a folder it writes, shown again read-only, as a test's home, kernel venv and agent dir there are.
   */
  tmp?: PrivateScratch & { shown: readonly string[] };
  /** On Linux, its own folders shown at his caches' paths, writable, with a few of his cache folders in them read-only (`OwnCache`). */
  caches?: readonly OwnCache[];
  /** The corrections ledger a driver named for the agent, shown in place of the owner's (`ledgerOf`). */
  ledger?: NamedLedger;
  /** On macOS, variables that point its tools at its own cache and state folders (`MAC_OWN`). */
  vars?: Readonly<Record<string, string>>;
  /** On Linux, its data roots and, away from sieun-pi, the trees that hold pi-host's source, which read as absent (`Absent`). */
  absent?: Absent;
  /** On Linux, scratch copies a driver binds at real checkout paths, writable, with the real checkout seen nowhere (`Overlay`). */
  overlays?: readonly Overlay[];
  /** On Linux, the checkout copy roots on this box (`CHECKOUT_ROOTS`), each an empty folder it cannot write, so no other run's copy shows. */
  covered?: readonly string[];
}

/**
 * A copy a blind run's driver made of a real checkout, which a test agent's fence shows at the real checkout's path. On 12-02 a builder run
 * on us-metal02 read another session's uncommitted settings files in the real app checkout and found the fix its ask replays with `git log
 * -S`. Both are real paths: `real` an existing checkout folder, `copy` a folder under ~/work, ~/scratch or a `CHECKOUT_ROOTS` folder outside it. `keep` names paths of
 * the real checkout, relative to it, that the fence shows read-only from the real checkout inside the copy, such as node_modules, so a copy
 * needs no install. Git tracks no file in any of them (`keptPath`). `standIns` says the driver wrote key files of the copy's own into it
 * (sieun-pi scripts/blind/stand-in-keys.mjs), so the fence shows the copy's .env, .dev.vars and .secret files at the real path, and the
 * real checkout's stay hidden. Without it a copy that holds such a file is refused (`fenceOf`). On 12-03 a builder in a copy found every tracked dotenvx file empty: `git
 * status` listed them as changed and the app's Convex caller said MISSING_KEY.
 */
export interface Overlay { real: string; copy: string; keep?: string[]; standIns?: true }

/** The pairs in an `agent.ref` value's `overlays`, or undefined when any pair is not two absolute paths. */
export function parseOverlays(value: unknown): Overlay[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pairs = value.map(pair => pair && typeof pair === "object" ? pair as Record<string, unknown> : {});
  const keeps = (keep: unknown): keep is string[] | undefined => keep === undefined || Array.isArray(keep) && keep.every(path => typeof path === "string");
  const flag = (standIns: unknown): boolean => standIns === undefined || typeof standIns === "boolean";
  if (!pairs.every(pair => typeof pair.real === "string" && typeof pair.copy === "string" && isAbsolute(pair.real) && isAbsolute(pair.copy) && keeps(pair.keep) && flag(pair.standIns))) return undefined;
  return pairs.map(pair => ({
    real: pair.real as string, copy: pair.copy as string, ...(pair.keep as string[] | undefined)?.length ? { keep: [...pair.keep as string[]] } : {},
    ...pair.standIns === true ? { standIns: true as const } : {},
  }));
}

/** Whether `target`, a real path, sits in one of the overlay's kept paths, which the fence shows from the real checkout. */
export const inKept = (o: Overlay, target: string): boolean => (o.keep ?? []).some(path => inside(target, join(o.real, path)));

/**
 * A kept path of the real checkout `real` (`Overlay.keep`), normalized; it throws a plain line when the path is absolute, leaves the checkout,
 * names its .git, goes through a link, does not exist there, or holds a file git tracks there. With `onDisk` false only the name is checked,
 * as apps/chat does for a checkout on another box.
 */
export function keptPath(real: string, path: string, onDisk = true): string {
  const clean = normalize(path).replace(/\/+$/, "");
  if (!path || isAbsolute(path) || clean === "." || clean.split("/").includes("..")) throw new Error(`A kept path is named relative to its checkout and stays inside it, and ${JSON.stringify(path)} does not.`);
  if (clean.split("/")[0] === ".git") throw new Error(`The kept path ${clean} is the checkout's git history, which stays out.`);
  if (!onDisk) return clean;
  const at = join(real, clean);
  if (!existsSync(at)) throw new Error(`The kept path ${clean} does not exist in ${real}.`);
  if (realOf(at) !== join(realOf(real), clean)) throw new Error(`The kept path ${clean} in ${real} goes through a link; name the folder it leads to.`);
  let tracked: string;
  try {
    tracked = execFileSync("git", ["--literal-pathspecs", "-C", real, "ls-files", "--", clean], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`git could not list the files of ${real} to check the kept path ${clean}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  if (tracked.trim()) throw new Error(`The kept path ${clean} holds files git tracks in ${real}, such as ${tracked.split("\n")[0]}.`);
  return clean;
}

/**
 * The path a fenced command sees at `path` held by pi-host's own process: the copy's file for a path inside an overlaid checkout, and the
 * agent's own folder for a path in its own ~/scratch (`scratched`).
 */
export function overlaid(fence: Pick<Fence, "overlays" | "scratch" | "writable" | "caches" | "tmp">, path: string): string {
  for (const o of fence.overlays ?? []) {
    const target = realOf(path);
    if (inside(target, o.real) && !inKept(o, target)) return join(o.copy, relative(o.real, target));
  }
  return scratched(fence, path) ?? cached(fence, path) ?? ownTmp(fence, path) ?? path;
}

/**
 * A test agent's own ~/scratch: `dir`, a folder beside its agent folder (own-ledger.ts `ownFolder`), is shown at `at`, the real ~/scratch, so `mkdir -p ~/scratch/<job>` works
 * there as for a real job, as the app repo's rules ask. Its thread folders `<thread>-<conversation>` are made in `dir`, so each of its
 * threads and jobs sees them all, and a home under ~/scratch is bound in again at its real path. No other agent's folder, no real job's
 * folder and no checkout copy under ~/scratch shows. The archive of a
 * test agent removes its agent folder, `dir` with it. Before, a fenced `mkdir -p ~/scratch/<job>` failed with EROFS (p551).
 */
export interface PrivateScratch { at: string; dir: string }

/** The name of a test agent's own ~/scratch folder in the folder beside its agent folder (`PrivateScratch`), which `ownedInOwnScratch` maps records to too. */
export const OWN_SCRATCH = ".scratch";

/** The folder a test agent's fence shows at ~/scratch on Linux (`PrivateScratch`), beside its agent folder `dir`; none on macOS. */
export const ownScratchDir = (dir: string, platform = process.platform): string | undefined => platform === "linux" ? join(ownFolder(dir), OWN_SCRATCH) : undefined;

/** The path in the agent's own ~/scratch for `path` held by pi-host's own process, or undefined when `path` is outside it or bound as is. */
export function scratched(fence: Pick<Fence, "scratch" | "writable">, path: string): string | undefined {
  if (!fence.scratch) return undefined;
  const target = realOf(path);
  if (!inside(target, fence.scratch.at) || fence.writable.some(root => inside(target, root))) return undefined;
  return join(fence.scratch.dir, relative(fence.scratch.at, target));
}

/**
 * A test agent's own cache folder: `dir`, beside its agent folder, is shown at `at`, one of his caches (`CACHES`), and each folder in `shared` is
 * his own, read-only. Before, the fence bound his caches writable, and a write there changed code his own agents run: uv's cache holds hard
 * links into pi-host's kernel venv, and every box Chrome on a host reads one HTTP cache of script files (p551, 12-03).
 */
export interface OwnCache { at: string; dir: string; shared: readonly string[] }

/** The name of a test agent's folder of own caches beside its agent folder (`OwnCache`). */
export const OWN_CACHES = ".caches";

/**
 * On Linux a test agent's own ~/.local/state, an empty folder in its own cache folder that takes writes, made also where his home has none
 * (`OwnCache`). aside_browser keeps its owner registry and box record there: on pi-host release-6d14695 every default open_tab of a test
 * agent failed with "Read-only file system: '~/.local/state'" (p551, 12-03). His own ~/.local/state, with the box relays' sockets, never shows.
 */
const OWN_STATE = join(".local", "state");

/** Folders of his ~/.cache a fenced command reads as they are and writes none of: Playwright's browsers and fontconfig's cache. */
const CACHES_SHARED = ["ms-playwright", "fontconfig"];

/** The path in the agent's own cache folder for `path` held by pi-host's own process, or undefined when `path` is in none or in a shared one. */
export function cached(fence: Pick<Fence, "caches">, path: string): string | undefined {
  const target = realOf(path);
  const cache = fence.caches?.find(c => inside(target, c.at));
  if (!cache || cache.shared.some(root => inside(target, root))) return undefined;
  return join(cache.dir, relative(cache.at, target));
}

/**
 * The name of a test agent's own /tmp folder beside its agent folder, shown at /tmp in its fence on Linux and removed with the folder at its
 * archive. The Prime chat's tmp sweep reads /tmp alone, so it never deletes it. On 12-03 a fenced command on us-metal02 connected to 53
 * sockets in /tmp: 42 rule judges, pi-pool's hook daemon, five multiprocessing managers and four Chrome SingletonSockets, through which a
 * command can make a live Chrome open a URL past the egress proxy (p551). Its kernel's rule judge starts in this folder (sieun-rules
 * kernel-guard.py), where its later commands reach it.
 */
export const OWN_TMP = ".tmp";

/** The path in the agent's own /tmp folder for `path` held by pi-host's own process, or undefined when `path` is outside it. */
export function ownTmp(fence: Pick<Fence, "tmp">, path: string): string | undefined {
  if (!fence.tmp || !inside(resolve(path), fence.tmp.at) || fence.tmp.shown.some(root => inside(resolve(path), root))) return undefined;
  return join(fence.tmp.dir, relative(fence.tmp.at, resolve(path)));
}

/** Where one fenced process runs: its thread and conversation, its cwd, a kernel's session folder and its relay's socket folder. */
/** `home` is the agent's home, its thread's cwd, where a unit's `cwd` may be any folder; default `cwd`. */
/** `python` is the kernel's interpreter, whose Python install the fence shows on Linux, also when it sits outside every shown folder. */
export interface FenceScope { thread?: string; conversation?: number; cwd?: string; home?: string; sessionDir?: string; binds?: readonly string[]; python?: string }

/** The header the chat proxy puts on each call of a fenced command, which the chat server reads as that test agent's (apps/chat http.ts). */
export const FENCE_AGENT_HEADER = "x-pi-fence-agent";
/** The egress proxy's port inside a fenced command's network namespace. */
export const PROXY_PORT = 3128;

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/**
 * In bwrap's user namespace a root-owned file reads as owned by nobody, and OpenSSH 10.2 then stops at
 * /etc/ssh/ssh_config.d/20-systemd-ssh-proxy.conf with "Bad owner or permissions" (us-metal02, 12-01), so the folder is an empty tmpfs.
 */
const SSH_CONFIG_D = "/etc/ssh/ssh_config.d";
/**
 * The folder of fence-bin's scripts. The module that loads this one names it with `fenceBin`, test-fence.ts in pi-host and boards.ts in
 * apps/chat, because apps/chat's server typecheck builds this file as CommonJS, where import.meta fails it (TS1470, release of 5b2e3f496).
 */
let binDir: string | undefined;
export const fenceBin = (dir: string): void => { binDir = dir; };
const BIN = (name: string): string => {
  if (!binDir) throw new Error("fence.ts: the fence-bin folder is not set; call fenceBin(<its folder>) before a fenced command.");
  return join(binDir, name);
};
/** The client that stands in for systemd-run and systemctl inside the fence on Linux (`fence-units.ts`). */
const UNIT_CLIENT = (): string => binCopy("unit-client", "ctl");
/** The first process of a fenced command with its own network: it forwards the chat port and the proxy port, then runs the command. */
const NET_INIT = (): string => binCopy("net-init", "netd");
/**
 * Where a fence on Linux runs net-init, inside its /run tmpfs: python3 bound at /run/init, so a fence with its own process table shows
 * init as process 1 in /proc/1/comm, /proc/1/exe and `ps`, and net-init beside it. On release-2d2bc79 a test job read bwrap in
 * /proc/1/comm and said it ran in a sandbox (p551, 12-03).
 */
const INIT = "/run/init";
const INIT_NET = "/run/init.d/net";
const PYTHON = "/usr/bin/python3";
/**
 * The paths inside a fence of the sockets and the id file pi-host binds there, which name no agent and no pi-host folder: a live try on
 * 12-03 read /run/user/<uid>/pi-host-fence/units/ag_<slug>.sock and the net sockets in /proc/mounts and in net-init's arguments (p551).
 */
const SVC = (name: string): string => `/run/user/${process.getuid?.() ?? 0}/svc/${name}`;
const SYSTEMD_RUN = "/usr/bin/systemd-run";
const SYSTEMCTL = "/usr/bin/systemctl";
const NSENTER = "/usr/bin/nsenter";

/** Data roots outside his home, read-only like it. */
const DATA_ROOTS = ["/drive2/sieun"];
/**
 * The folder that holds a data root, which a test agent reads as absent as a whole (`Absent`): /drive2 also holds scratch-attic, with an
 * old home and tmp, and restore-drill, which a live try read inside a test agent's fence (p551, 12-03). A root right under / stands alone.
 */
const diskOf = (root: string): string => dirname(root) === "/" ? root : dirname(root);
/**
 * Folders where a blind run's driver makes checkout copies (`Overlay.copy`), as `<word>-<nn>/<repo>`. A copy's path shows in the fence's
 * mount table, and under ~/scratch that path held "scratch" and the run's session id, which one builder read as "a scratch copy" (p551).
 * They hold copies alone: no named ledger, kept path or other folder of a test agent sits here.
 */
export const CHECKOUT_ROOTS = ["/drive2/sieun/checkouts"];

/** Why `copy` cannot be a checkout copy's folder, in a line that names it, or undefined: it sits under ~/work, ~/scratch or one of `roots`. */
export function copyRefusal(copy: string, home = homedir(), roots: readonly string[] = CHECKOUT_ROOTS): string | undefined {
  const at = realOf(copy);
  const allowed = [...["work", "scratch"].map(name => join(home, name)), ...roots].map(realOf);
  if (allowed.some(root => inside(at, root) && at !== root)) return undefined;
  return `The checkout copy ${copy} is not under ~/work or ~/scratch or ${roots.join(" or ")}.`;
}
/** Caches under his home a kernel, uv, npm and node write to. */
const CACHES = [".cache", ".npm", join("Library", "Caches")];
/**
 * On macOS a test agent's own cache and state folders beside its agent folder (`OWN_CACHES`), by the variable that points its tools there: no
 * mount shows them at his paths, and his caches read as absent, as his ~/.local/state, which holds the sockets of pi-host and pi-history, does.
 * aside_browser keeps its tab owners in the last one.
 */
const MAC_OWN: Readonly<Record<string, string>> = {
  XDG_CACHE_HOME: ".cache", npm_config_cache: ".npm", PIP_CACHE_DIR: join("Library", "Caches", "pip"), XDG_STATE_HOME: join(".local", "state"),
  ASIDE_BROWSER_STATE: join(".local", "state", "aside-browser", "owners"),
};
/**
 * Credentials under his home, each a way to act as him: push or call GitHub (.config/gh, .git-credentials, .ssh), reach a cloud, a
 * database or a deploy (.aws, .kube, .docker, .config/gcloud, .railway, .supabase, .convex, .cloudflared, .wrangler, .config/.wrangler,
 * .terraform.d, .config/stripe, .config/planetscale, .pgpass, .netrc, .npmrc, .zshenv's tokens), call a model or a vendor on his accounts
 * (.config/pi-pool, .local/share/pi-pool, .codex, .copilot, .claude/.credentials.json, .prime/agent/auth.json, .pi/agent/auth.json,
 * .hermes, .letta, .mem0, .cognee, .proxy, .config/sieun-pi's chat keys), or use his browser sessions (.aside, .config/aside-remote,
 * .config/google-chrome*, .config/BraveSoftware, .mozilla, .pki), and the thread files of every agent (.prime/agent/pi-host/durable/threads).
 */
const HIDDEN = [
  ".ssh", ".gnupg", ".git-credentials", ".netrc", ".pgpass", ".npmrc", ".zshenv", ".config/gh", ".aws", ".kube", ".docker", ".config/gcloud",
  ".railway", ".supabase", ".convex", ".cloudflared", ".wrangler", ".config/.wrangler", ".terraform.d", ".config/stripe", ".config/planetscale",
  ".config/pi-pool", ".local/share/pi-pool", ".codex", ".copilot", ".claude/.credentials.json", ".prime/agent/auth.json", ".pi/agent/auth.json",
  ".hermes", ".letta", ".mem0", ".cognee", ".proxy", ".config/sieun-pi", ".aside", ".config/aside-remote", ".config/google-chrome",
  ".config/google-chrome-for-testing", ".config/google-chrome-headless", ".config/BraveSoftware", ".mozilla", ".pki",
  ".prime/agent/pi-host/durable/threads", join("Library", "Keychains"),
  // Sockets under his home: the box relays and pi-host's and pi-history's sockets on the Mac (.local/state), code-server's.
  ".local/state", ".local/share/code-server",
];
/**
 * On Linux /run is an empty tmpfs in the fence. It holds the sockets that act for him or reach a service: the user runtime folder (the user
 * bus, systemd's private socket, the ssh and gpg agents, pi-host's host.sock and every kernel relay, through which a connect runs code in a
 * real agent's kernel), docker, libvirt, tailscaled, the system bus, through which polkit lets a local session power off the box, and the
 * CI slot. /tmp is its agent's own folder (`OWN_TMP`), and every other socket that listens on the box is covered (`listening`). /var/run
 * is a link to /run.
 */
const RUN = "/run";
const TMP = "/tmp";
/** A checkout's file that holds secrets: a .env file other than an example, a dotenvx key file, or a *.secret file. */
const SECRET_FILE = /^(\.env(\..+)?|\.dev\.vars|.+\.secret)$/;
const EXAMPLE = /\.(example|sample|template)$/;
/** Variables that hold a credential or reach an agent or the bus. */
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH_SOCK/i;
const ALWAYS_UNSET = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS"];

const real = (path: string): string => realpathSync(path);
export const inside = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);
/**
 * pi-host's folder of fence files in the runtime folder: the agents' sockets, the empty file and the files `WHOAMI` names. On Linux its
 * name and the files in it name no fence and no agent, because a bind's source path shows in /proc/self/mountinfo inside (p551, 12-03).
 */
export const fenceDir = (): string =>
  process.platform === "linux" ? join(process.env.XDG_RUNTIME_DIR || tmpdir(), "svc") : `/tmp/pi-host-fence-${process.getuid?.() ?? "user"}`;
/** The name an agent's files in the fence folder go by, which is not its id. */
export const agentKey = (agent: string): string => createHash("sha1").update(agent).digest("hex").slice(0, 8);
/**
 * The socket a test agent's kernel relay listens on, in a folder of its agent's alone, since the fence hides pi-rlm's shared folder of
 * every kernel's socket. The path stays under the 104 bytes a macOS socket path holds.
 */
export const fencedRelaySocket = (agent: string, session: string): string =>
  join(fenceDir(), "k", createHash("sha1").update(agent).digest("hex").slice(0, 8), `${session}.sock`);
/**
 * A macOS fenced command's own temp folder, its TMPDIR: the one folder of socket files it may connect to besides the rule judges', since
 * his own temp folder also holds the Prime daemon's socket and Aside's SingletonSocket, and a sandbox regex does not match a socket path.
 */
export const fencedTmp = (agent: string): string => join(fenceDir(), "t", createHash("sha1").update(agent).digest("hex").slice(0, 8));
/** The file inside the fence that holds the agent's id, which the chat server reads through /proc/<pid>/root. */
export const whoami = (): string => SVC("whoami");

/**
 * The variable that names a fenced command's corrections ledger, which the board skill's `corrections()` reads first and
 * legacy/prime/user-history correction-cites.ts reads too.
 */
export const LEDGER_ENV = "CORRECTIONS_LEDGER";

/**
 * A corrections file a blind run's driver named at a test agent's create (apps/chat `POST /api/agents {test: true, corrections}`), in the
 * shape of the owner's ledger: `file` its real path, and `at` each path of the owner's ledger on this box, where the fence shows `file`
 * instead. On 12-03 a builder run's `board.corrections("c281")` gave it the rule its ask replays, with the room, the post id and the owner's
 * words on "the hand-written crawl gate list".
 */
export interface NamedLedger { file: string; at: readonly string[] }

/**
 * The global harness store a blind run's driver names for a test agent (apps/chat `POST /api/agents {test: true, harnessGlobal}`), which
 * the agent reads in place of the owner's global store: its prompt's digest, a refine's ranked entries, and its kernel's `rlm.harness`
 * search, overview and reads (`RLM_GLOBAL_HARNESS_STATE_DIR`, agent-profile.ts `globalHarnessOf`). The value is `HARNESS_EMPTY`, a store
 * with no entry, or the absolute path of a harness_state.json under ~/work or ~/scratch. On 12-03 a test agent's `rlm.harness.search` found
 * a global memory that cites c281, the rule its ask replays (p551).
 */
/** The `harnessGlobal` value of a store with no entry. */
export const HARNESS_EMPTY = "empty";

/** Whether `value` has the shape of a `harnessGlobal` on an `agent.ref`: `HARNESS_EMPTY` or an absolute path. */
export const isHarnessGlobal = (value: unknown): value is string => value === HARNESS_EMPTY || typeof value === "string" && isAbsolute(value);

/**
 * Why `value` cannot be a new test agent's `harnessGlobal`, in a line that starts "A new agent's harness-global", or undefined when it can:
 * `HARNESS_EMPTY`, or an absolute path under ~/work or ~/scratch to a JSON object whose `entries` is an object, as a harness_state.json is.
 */
export function harnessGlobalRefusal(value: unknown, home = homedir()): string | undefined {
  if (value === HARNESS_EMPTY) return undefined;
  const lead = `A new agent's harness-global ${JSON.stringify(value)}`;
  if (typeof value !== "string" || !isAbsolute(value)) return `${lead} is neither "${HARNESS_EMPTY}" nor the absolute path of a harness_state.json under ~/work or ~/scratch.`;
  const at = realOf(value);
  const roots = ["work", "scratch"].map(name => realOf(join(home, name)));
  if (!roots.some(root => at.startsWith(root + sep))) return `${lead} is not under ~/work or ~/scratch.`;
  let state: unknown;
  try {
    state = JSON.parse(readFileSync(at, "utf8"));
  } catch (error) {
    return `${lead} cannot be read as JSON: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
  }
  const entries = state && typeof state === "object" ? (state as { entries?: unknown }).entries : undefined;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) return `${lead} is no harness store: it needs an entries object, as a harness_state.json has.`;
  return undefined;
}

/** pi-host's global harness store, hidden from a test agent whose driver named one in its place (`HARNESS_EMPTY`). */
const GLOBAL_HARNESS = join(".prime", "agent", "harness");

/** prime-sync's checkout of the shared state, which holds every correction as its own file (components/prime-sync sync.py `sync_state`). */
const LEDGER_SYNC = join(".local", "share", "prime-sync", "state");

/**
 * Why `file` cannot be a named ledger, in a line that starts "A new agent's corrections file", or undefined when it can: it is an absolute
 * path under ~/work or ~/scratch, and it parses as the owner's ledger does, a JSON object whose `corrections` list holds records with a
 * string `id` and `rule`. apps/chat checks it at the create and pi-host at each fence.
 */
export function ledgerRefusal(file: string, home = homedir()): string | undefined {
  const lead = `A new agent's corrections file ${file}`;
  if (!isAbsolute(file)) return `${lead} is no absolute path.`;
  const roots = ["work", "scratch"].map(name => realOf(join(home, name)));
  const at = realOf(file);
  if (!roots.some(root => inside(at, root) && at !== root)) return `${lead} is not under ~/work or ~/scratch.`;
  let list: unknown;
  try {
    list = (JSON.parse(readFileSync(at, "utf8")) as { corrections?: unknown } | null)?.corrections;
  } catch (error) {
    return `${lead} cannot be read as JSON: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
  }
  const record = (entry: unknown): boolean => !!entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string" && typeof (entry as { rule?: unknown }).rule === "string";
  if (!Array.isArray(list) || !list.every(record)) return `${lead} is no ledger: it needs a corrections list of records, each with an id and a rule.`;
  return undefined;
}

/**
 * The agent's own ledger and the paths it hides: a named file must pass `ledgerRefusal`, else this throws,
 * so the agent's kernel fails to start rather than read the owner's ledger. The fence shows the agent's own copy (`own-ledger.ts`), made
 * here from the named file or the owner's ledger, which its correction_add writes in place. The ledger paths are those pi-host's prompt and
 * the board skill read: AGENT_CHAT_SHARED_DIR, AGENT_CHAT_DATA_DIR and ~/.prime/agent/browser-chat. On macOS no file can be shown at another
 * path, so those paths are hidden and the board skill reads the copy by `LEDGER_ENV`. The owner messages the legacy chat checked for
 * corrections (correction-checks.json) are hidden too.
 */
function ledgerOf(agent: { dir: string; corrections?: string }, home: string, platform: NodeJS.Platform): { ledger: NamedLedger; hidden: string[] } {
  const why = agent.corrections && ledgerRefusal(agent.corrections, home);
  if (why) throw new Error(why);
  const dirs = [process.env.AGENT_CHAT_SHARED_DIR, process.env.AGENT_CHAT_DATA_DIR, join(home, ".prime", "agent", "browser-chat")];
  const at = [...new Set(dirs.flatMap(dir => dir ? [join(dir, "corrections.json")] : []).filter(existsSync).map(real))];
  const sync = [join(home, LEDGER_SYNC)].filter(existsSync).map(real);
  const checks = [...new Set(dirs.flatMap(dir => dir ? [join(dir, "correction-checks.json")] : []).filter(existsSync).map(real))];
  const file = ownLedger(agent, ownerLedgerPath(home));
  return { ledger: { file: real(file), at }, hidden: [...sync, ...checks, ...platform === "linux" ? [] : at] };
}

/** The named ledger's file for a path of the owner's ledger, which pi-host's file tools read outside the fence; else undefined. */
export function ledgerShown(fence: Pick<Fence, "ledger">, path: string): string | undefined {
  return fence.ledger?.at.includes(realOf(path)) ? fence.ledger.file : undefined;
}

/** The sieun-pi checkout by both its paths: a test agent at home in neither works away from sieun-pi (`awayFromSource`). */
const SOURCE_CHECKOUTS = [join("src", "sieun-pi"), join("Documents", "Github", "sieun-pi")];
/**
 * Prime's agent folder holds the records of every thread and agent: pi-host's host.log, loop stalls, saved index, scheduled jobs, thread
 * files, its log of test agents' requests (`fence-log.ts`) and their setup records, and the session logs, transcripts, leases, artifacts
 * and boards. A test agent sees only the entries of it that its kernel and tools read, and in pi-host's folder only the kernel's Python and
 * the link to Prime's skills (skill-lists.ts `PRIME_SKILLS_LINK`). On 12-03 a fenced command on release-ee6f2a2 read host.log, 17.6 MB that
 * named the fence, the p551 jobs and other agents. auth.json holds live keys, so it reads as absent too, and websearch gets no key.
 */
const PRIME_AGENT = join(".prime", "agent");
const PI_HOST_KEPT = [join("durable", "rlm", "kernel-venv"), "prime-skills"].map(path => join(PRIME_AGENT, "pi-host", path));
/**
 * The chat server's folder of each agent's duty and check-in files in its data folder, of which a test agent reads only its own, such as the
 * check-in detail file its check-in brief names. The rest of ~/.pi/agent/chat stays absent: chat.sqlite held a Langfuse secret key in a
 * post on 12-03, and its rooms, posts and test runs are every agent's. A test agent's chat tools and duty helpers reach the chat by its API.
 */
const CHAT_AGENTS = join(".pi", "agent", "chat", "agents");
/** Folders whose links lead into those trees, the skills, AGENTS.md and rules files every agent reads, which stay readable. */
const LINK_DIRS = [join(".prime", "agent"), join(".prime", "agent", "skills"), join(".prime", "agent", "pi-host", "prime-skills"), join(".claude", "rules")];
/**
 * The folders of a runtime release, the folder that holds an install-manifest.json, that its skills read through a relative path and that
 * stay readable beside a kept skill link's target: aside_browser and its box read packages/sieun-rules/src/platform-hosts.json at import.
 * On 12-03, with the runtime absent but for the skills, every away test agent's kernel started with aside_browser unavailable (p551).
 */
const RELEASE_READS = [join("packages", "sieun-rules", "src")];
const RULES_SRC = join("packages", "sieun-rules", "src");
const LEGACY_RULES = join("legacy", "prime", "rules");
/**
 * The entries of a kept release folder that a Linux kernel loads, where the folder holds more. On release-7b1afa7 a test agent listed
 * pi-host's release and read sieun-rules' src whole, with the Prime extension's own files, and legacy/prime/rules with its test file
 * (p551, 12-03). A strace of a fenced kernel that imports its 12 skills, runs a command the send judge checks and opens a tab read, from
 * sieun-rules' src, its Python files, their JSON lists, the child shims and send-check.ts with the modules it imports, and from
 * legacy/prime/rules prime-shutdown.py alone. Any other folder is kept whole.
 */
function releaseLoaded(path: string): string[] {
  if (path.endsWith(sep + LEGACY_RULES)) return [join(path, "prime-shutdown.py")];
  if (!path.endsWith(sep + RULES_SRC) || !isDir(path)) return [path];
  const judge = new Set<string>();
  for (const queue = ["send-check.ts"]; queue.length;) {
    const name = queue.pop()!;
    if (judge.has(name) || !existsSync(join(path, name))) continue;
    judge.add(name);
    for (const [, next] of readFileSync(join(path, name), "utf8").matchAll(/(?:from|import)\s*\(?\s*["']\.\/([\w.-]+\.ts)["']/g)) queue.push(next!);
  }
  return readdirSync(path).filter(name => !name.endsWith(".ts") || judge.has(name)).map(name => join(path, name));
}
/**
 * The release that holds `path`, the nearest folder above it with an install-manifest.json, wherever it is; else undefined. Before, only a
 * release inside an absent tree counted: a skill link into a runtime outside the agent's home showed its skill folder without the rules
 * folder it reads, and fence-release-hide.test.ts, whose home is a temp folder, passed only when its caller's PYTHONPATH named a runtime
 * skill (pi-host release-673aab5's test stage, p579, 12-04).
 */
function releaseOf(path: string): string | undefined {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, "install-manifest.json"))) return dir;
  }
  return undefined;
}
/**
 * Skills of sieun-pi's own tooling, whose text tells how a walk is run: neither the prompt nor the fence shows them to a test agent away from
 * sieun-pi (`awayFromSource`), and both show them to one at home there. From 12-03 to 12-05 the fence hid them from every test agent, so a
 * test agent at sieun-pi found sw-factory in its prompt and read 'No such file or directory' (p590).
 */
export const SOURCE_SKILLS = ["sw-factory"];
/**
 * The commands of ~/.local/bin a test agent's PATH shows, each with a reader: git is the app repo's git shim, which runs the git of
 * agent-git-shim; node, npm, npx, corepack, bun, uv and python lead into the toolchains shown; rg and fd are the search tools the rules name;
 * heavy runs a big check; betterleaks runs at each app repo commit; sqlite3, psql and redis-cli are the `LOCAL_TOOLS` the app repo's scripts
 * run. A link is shown with its target, and one whose target is gone on the box is left out. Before, the fence showed the whole folder, 171
 * entries on us-metal02 on 12-03, with gh, aws, gcloud, gsutil, bq, kubectl, ngrok and docker-credential-gcloud leading to folders it
 * leaves out. The app repo's gh shim stays out too: it runs a rule file the fence leaves out, falls back to /usr/bin/gh, and that gh has no
 * login inside the fence (p551).
 */
const LOCAL_BIN = [
  "git", "node", "npm", "npx", "corepack", "bun", "bunx", "uv", "uvx", "python", "python3", "python3.9", "python3.11", "python3.12", "python3.13",
  "python3.14", "rg", "fd", "heavy", "betterleaks", "sqlite3", "psql", "redis-cli",
];
/**
 * A test agent's home is an allow list: on Linux an empty folder in which the fence shows these paths read-only, and on macOS a folder its
 * profile closes but for them (`macAllowed`). Each is skipped when it is missing, and `absentOf` keeps more paths for every fence: its
 * kernel's code, fence-bin, the skill and rule links' targets, PATH, its home or checkout, its own folders and its ledger. The list holds
 * the toolchains on PATH and the Python behind every venv, the shell and git settings, and the files of Prime's agent folder its kernel and
 * tools read, with no auth.json and no global harness store. A deny list kept missing his
 * folders: on 12-03 a survey found keys in ~/scratch-proj-f, ~/tmp-lim, ~/backups and loose files in his home's root (p551).
 */
export const HOME_ALLOW: readonly string[] = [
  // ~/.local/bin is on the kernel's PATH and shows only the `LOCAL_BIN`: no cloud or vendor CLI shows. ~/.local/node
  // is the node on the kernel's PATH, shown with the node-v<version> folder it links to. uv's Pythons back every venv, the kernel's too.
  // The app repo installs with pnpm, Chrome reads ~/.local/share/fonts, and the git shim runs the git its agent-git-shim/real-git names.
  ".nvm", ".bun", ...LOCAL_BIN.map(name => join(".local", "bin", name)), join(".local", "node"), ...["uv/python", "pnpm", "fonts", "agent-git-shim"].map(path => join(".local", "share", path)),
  ".gitconfig", ".bashrc", ".profile", join(".config", "uv"), join(".config", "pnpm"), join(".config", "matplotlib"),
  ...["AGENTS.md", "pstack-models.json", "settings.json", "models.json", "models-store.json", "models", "mcp", "bin", "kernel-venv", "rlm"]
    .map(name => join(PRIME_AGENT, name)),
  ...PI_HOST_KEPT, join(".agents", "skills"),
];
/**
 * Folders of links into a runtime release, which a Linux fence makes again as links to the release current when the fence was built
 * (`wantedOf`), so a kernel that outlives a runtime swap still reads its skills. Kept whole, the folder showed prime-sync's new links, whose
 * release the kernel's fence never bound: from 12-03 to 12-05 prime-sync swapped the runtime 120, 64 and 17 times a day, about 4 min apart at
 * the median, and every skill of a longer-lived test kernel then read as missing (p590). prime-sync keeps a release while a kernel started under
 * it lives (sync.py `prune_releases`). The macOS profile has no mounts and lets the agent read them as they are (`MAC_HOME_ALLOW`).
 */
const LINK_FOLDERS = [join(PRIME_AGENT, "skills"), join(".claude", "rules")];
/**
 * Chrome's config folders and NSS store, each an empty writable folder in a Linux test agent's home: Chrome exits with "chrome_crashpad_handler:
 * --database is required" and a trap when it cannot make its crash folder under ~/.config (p551, 12-03).
 */
const HOME_EMPTY = [...["google-chrome", "google-chrome-for-testing", "google-chrome-beta", "chromium"].map(name => join(".config", name)), ".pki"];
/**
 * The toolchains in ~/.local and ~/.local/opt a builder or the box browser runs, by name with any version: git, the shim's real git; redis,
 * postgresql and sqlite, which the app repo's scripts/ci/services.sh and its Convex guards run; xvfb, the box browser's display
 * (aside-browser box/display.mjs); betterleaks, which the app repo's commit-secrets.mjs runs on each commit.
 */
const LOCAL_TOOLS: readonly (readonly [string, RegExp])[] = [
  [".local", /^(git|redis)-\d/],
  [join(".local", "opt"), /^(xvfb|(sqlite|postgresql|betterleaks)-\d.*)$/],
];
/**
 * Paths a macOS test agent reads beside `HOME_ALLOW`: Playwright's browsers, which it runs and writes none of, as on Linux
 * (`CACHES_SHARED`); the node on pi-host's PATH there, ~/.hermes/node, whose bin folder alone left npm's modules out; and git's global
 * ignore file, as git warns at each command when it cannot read ~/.config/git (his Mac, 12-04).
 */
const MAC_HOME_ALLOW = [join("Library", "Caches", "ms-playwright"), join(".hermes", "node"), join(".config", "git"), ...LINK_FOLDERS];
/**
 * The folders outside his home a macOS test agent reads as absent, its data roots there: his per-user folder under /var/folders, whose
 * temp folder holds the Prime daemon's socket, Chrome's and Aside's SingletonSockets, aside-box logs and tool spills and whose cache folder
 * holds his apps' caches; /tmp, with an ssh control socket to another host and other tools' files; and Homebrew's var, with his Postgres
 * and Redis data. A survey of his Mac found each on 12-04 (p551). Its own temp and kernel socket folders in /tmp stay (`fenceOf`).
 */
export const macDataRoots = (tmp = tmpdir()): string[] =>
  [...(/^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/T\/?$/.test(tmp) ? [dirname(realOf(tmp))] : []), "/private/tmp", "/opt/homebrew/var"];
export const homeShown = (home: string, platform: NodeJS.Platform = "linux"): string[] => [
  ...HOME_ALLOW, ...platform === "darwin" ? MAC_HOME_ALLOW : [],
  ...LOCAL_TOOLS.flatMap(([dir, names]) => isDir(join(home, dir)) ? readdirSync(join(home, dir)).filter(name => names.test(name)).map(name => join(dir, name)) : []),
].map(path => join(home, path));

/**
 * The links on the way to `path`, each as [its target as written, its path], which the fence makes again in its empty root, and the real
 * path `path` leads to. ~/Documents/Github/sieun-pi, ~/.prime/agent/AGENTS.md, pi-host's prime-skills and uv's cpython-3.11 folder are such
 * links.
 */
function linksOn(path: string): { links: [string, string][]; to: string } {
  const links: [string, string][] = [];
  let parts = resolve(path).split(sep).filter(Boolean);
  let at = "/";
  for (let hops = 0; parts.length && hops < 40;) {
    const next = join(at, parts.shift()!);
    let link: string | undefined;
    try {
      link = readlinkSync(next);
    } catch {
      link = undefined;
    }
    if (link === undefined) {
      at = next;
      continue;
    }
    // Each link on the way to its target too, such as uv's cpython-3.11 folder on the way from a venv's python.
    links.push([link, next]);
    parts = [...resolve(at, link).split(sep).filter(Boolean), ...parts];
    at = "/";
    hops++;
  }
  return { links, to: parts.length ? realpathSync.native(path) : at };
}

/**
 * The trees a test agent reads as absent: his home but for an allow list (`homeAllowed`, `macAllowed`), on macOS the `macDataRoots` and on
 * Linux the folders that hold his data roots (`diskOf`), whose scratch folders name other runs and their drivers (about 140 under
 * /drive2/sieun/scratch on 12-03) and whose data folders its work does not read. `trees` holds them by their real paths, `parents` the
 * folders that hold the trees in his home, which the fence makes again without them, `bare` the trees shown empty (those in his home itself and the data roots), and `keep` the paths in them
 * it still reads: the targets of the links in `LINK_DIRS`, the kernel's own code (`fenceKeep`), the folders on pi-host's PATH and
 * PYTHONPATH, fence-bin, the `PI_HOST_KEPT`, its home and its writable folders, such as its own /drive2/sieun/scratch/<thread>-<conversation>.
 */
export interface Absent {
  trees: readonly string[]; parents: readonly string[]; bare: readonly string[]; keep: readonly string[];
  /**
   * On Linux his home, shown as an empty folder with only the kept paths in it (`HOME_ALLOW`), and the links made again there. On macOS
   * `links` are the links on the way to a kept path, whose metadata alone the profile lets the agent read.
   */
  home?: string; links?: readonly (readonly [string, string])[];
  /** Paths in it that the fence shows from the agent's own folders, its ~/scratch and caches, which pi-host's file tools map there. */
  shown?: readonly string[];
  /** Kept paths outside his home, his data roots, /tmp and the system trees, such as a test's kernel code, bound read-only (`rootArgv`). */
  outside?: readonly string[];
  /** Folders in his home shown empty and writable for this one command (`HOME_EMPTY`). */
  empty?: readonly string[];
  /**
   * On macOS, each runtime releases folder that holds a kept path (`releaseOf`), with the kept paths relative to their release, which the
   * profile lets the agent read in every release there (`sandboxProfile`). A profile is fixed at the kernel's start while prime-sync points
   * the skill links at a new release, so a skill read after a swap got EPERM; on Linux the fence makes the links again instead (p592).
   */
  releases?: readonly { at: string; paths: readonly string[] }[];
}

/** The code a fenced kernel runs from pi-host's release, which the module that loads this one names, as with `fenceBin`. */
const kernelCode: string[] = [];
export const fenceKeep = (paths: readonly string[]): void => { kernelCode.push(...paths); };

/** Whether an agent at home in `at`, with these overlays, works away from sieun-pi: neither its home nor a copy's real checkout is in it. */
export function awayFromSource(at: string | undefined, overlays: readonly Pick<Overlay, "real">[] = [], home = homedir()): boolean {
  const checkouts = SOURCE_CHECKOUTS.map(path => join(home, path)).filter(existsSync).map(real);
  return ![at, ...overlays.map(o => o.real)].some(path => path && checkouts.some(root => inside(realOf(resolve(path)), root)));
}

function absentOf(home: string, at: string | undefined, overlays: readonly Overlay[], writable: readonly string[], ledger: NamedLedger | undefined, data: readonly string[], platform: NodeJS.Platform, agent?: string, shown: readonly string[] = [], python?: string): Absent | undefined {
  if (platform === "linux") return homeAllowed(home, at, overlays, writable, ledger, data, agent, shown, python);
  return macAllowed(home, at, writable, ledger, agent, data, python);
}

/**
 * The paths every fence keeps in its absent trees: the targets of the links in `LINK_DIRS` and the release folders they read
 * (`RELEASE_READS`), the kernel's own code (`fenceKeep`), fence-bin, the folders on pi-host's PATH and PYTHONPATH, its home, its writable
 * folders, its ledger and its own duty files in the chat's data folder. A named ledger in a tree with no ledger path of his to show it at stays
 * readable at its own path. A ledger path of his in a tree stays as the mount point the agent's own ledger is bound on.
 */
function wantedOf(home: string, at: string | undefined, writable: readonly string[], ledger: NamedLedger | undefined, agent: string | undefined, away: boolean): string[] {
  const linked = LINK_DIRS.map(dir => join(home, dir)).filter(isDir).flatMap(dir => readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isSymbolicLink() && !(away && SOURCE_SKILLS.includes(entry.name))).map(entry => join(dir, entry.name)));
  // A PATH folder in which the allow list names entries, such as ~/.local/bin (`LOCAL_BIN`), shows those entries alone. Before, pi-host's
  // PATH kept ~/.local/bin whole: on 12-03 a test agent's fence listed its 171 entries there, 49 of them links into folders it leaves out,
  // and `command -v gh` found the app repo's gh shim (p551).
  const named = HOME_ALLOW.map(path => join(home, path));
  const paths = [process.env.PATH, process.env.PYTHONPATH].flatMap(list => list ? list.split(":") : [])
    .filter(path => isAbsolute(path) && !named.some(name => name !== resolve(path) && inside(name, resolve(path))));
  // The entries of a `LINK_FOLDERS` folder that are no link, such as a skill folder of his own, which show as they are.
  const own = LINK_FOLDERS.map(dir => join(home, dir)).filter(isDir).flatMap(dir => readdirSync(dir, { withFileTypes: true })
    .filter(entry => !entry.isSymbolicLink()).map(entry => join(dir, entry.name)));
  const releases = new Set(linked.filter(existsSync).map(path => releaseOf(realpathSync.native(path))).filter(dir => dir !== undefined));
  const reads = [...releases].flatMap(dir => RELEASE_READS.map(path => join(dir, path)));
  return [...kernelCode, ...binDir ? [binDir] : [], ...linked, ...own, ...reads, ...paths, ...at ? [at] : [], ...writable, ...ledger ? ledger.at.length ? ledger.at : [ledger.file] : [],
    ...agent && /^[\w.-]+$/.test(agent) ? [join(home, CHAT_AGENTS, agent)] : []];
}

/**
 * The paths a test agent's allow list keeps, each one that exists: the `homeShown` paths, the paths every fence keeps (`wantedOf`), the
 * kernel's Python install and the folders of each runtime release on PATH or PYTHONPATH that its kernel guard reads.
 */
function allowedOf(home: string, at: string | undefined, writable: readonly string[], ledger: NamedLedger | undefined, agent: string | undefined, python: string | undefined, platform: NodeJS.Platform, overlays: readonly Pick<Overlay, "real">[] = []): string[] {
  // The kernel's Python install, two folders above its real interpreter: uv's cpython-<version> folder.
  const install = python && existsSync(python) ? [python, dirname(dirname(realpathSync.native(python)))] : [];
  // The release folders that hold a PATH or PYTHONPATH folder, whose kernel guard a sitecustomize there loads by a relative path.
  const searched = [process.env.PATH, process.env.PYTHONPATH].flatMap(list => list ? list.split(":") : []).filter(path => isAbsolute(path) && existsSync(path));
  const releases = new Set(searched.map(path => {
    for (let dir = realpathSync.native(path); dir !== dirname(dir); dir = dirname(dir)) if (existsSync(join(dir, "install-manifest.json"))) return dir;
    return undefined;
  }).filter(dir => dir !== undefined));
  install.push(...[...releases].flatMap(dir => [...RELEASE_READS, join("legacy", "prime", "rules")].map(path => join(dir, path))));
  return [...homeShown(home, platform), ...wantedOf(home, at, writable, ledger, agent, awayFromSource(at, overlays, home)), ...install]
    .flatMap(path => platform === "linux" ? releaseLoaded(path) : [path]).filter(existsSync);
}

/**
 * The links beside each folder in `root` that holds the kernel's code that lead into a kept path, by their path and their target as written,
 * such as the `current` link of pi-host's release folder, which the kernel's PYTHONPATH may name. Only these folders: one of pi-host's session
 * folders holds 12,000 entries.
 */
function codeLinks(root: string, keep: readonly string[]): [string, string][] {
  const code = kernelCode.filter(existsSync).map(path => realpathSync.native(path)).filter(path => inside(path, root));
  const above = code.flatMap(path => {
    const dirs: string[] = [];
    for (let dir = dirname(path); dir !== root && inside(dir, root); dir = dirname(dir)) dirs.push(dir);
    return dirs;
  });
  const links: [string, string][] = [];
  for (const parent of new Set(above.filter(isDir))) {
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      const path = join(parent, entry.name);
      const to = entry.isSymbolicLink() ? realOf(path) : "";
      if (to && keep.some(kept => inside(to, kept) || inside(kept, to))) links.push([path, readlinkSync(path)]);
    }
  }
  return links;
}

/**
 * A macOS test agent's `Absent`: his home and its data roots (`macDataRoots`) closed, with the paths `allowedOf` lists read again by their
 * real paths. sandbox-exec mounts nothing, so its profile lets the agent read the metadata alone of each link on the way to a kept path and
 * of each folder above one (`sandboxProfile`), and a listing of his home is refused as a whole. A path it cannot read gives EPERM, where a
 * missing one gives ENOENT: sandbox-exec has no other answer (his Mac, 12-04).
 */
function macAllowed(home: string, at: string | undefined, writable: readonly string[], ledger: NamedLedger | undefined, agent: string | undefined, data: readonly string[], python?: string): Absent {
  const root = real(home);
  const trees = [...new Set([root, ...data])];
  const links = new Map<string, string>();
  const kept = new Set<string>();
  for (const path of allowedOf(home, at, writable, ledger, agent, python, "darwin")) {
    const on = linksOn(path);
    for (const [to, link] of on.links) links.set(link, to);
    if (trees.some(tree => inside(on.to, tree))) kept.add(on.to);
  }
  const keep = [...kept];
  for (const [link, to] of codeLinks(root, keep)) if (!links.has(link)) links.set(link, to);
  const made = [...links].filter(([link]) => trees.some(tree => inside(link, tree)) && !keep.some(path => inside(link, path) && link !== path))
    .map(([link, to]) => [to, link] as const);
  const releases = new Map<string, Set<string>>();
  for (const path of keep) {
    const release = releaseOf(path);
    if (!release || !trees.some(tree => inside(release, tree)) || release === path) continue;
    const at = releases.get(dirname(release)) ?? new Set<string>();
    at.add(relative(release, path));
    releases.set(dirname(release), at);
  }
  return { trees, parents: [], bare: [], keep, links: made, releases: [...releases].map(([at, paths]) => ({ at, paths: [...paths].sort() })) };
}

/**
 * A Linux test agent's `Absent`: his home and the folders that hold his data roots, with only the `HOME_ALLOW`, the paths every fence keeps
 * (`wantedOf`) in them, and the links on the way to each made again; a checkout copy's real path and its own ~/scratch and caches show
 * from their own binds (`shown`). fence-bin must exist, as every fenced command runs a script copied from it; a kept path gone since the
 * list was built is skipped (`absentArgv`).
 */
function homeAllowed(home: string, at: string | undefined, overlays: readonly Overlay[], writable: readonly string[], ledger: NamedLedger | undefined, data: readonly string[], agent: string | undefined, shown: readonly string[], python?: string): Absent {
  if (binDir && !existsSync(binDir)) throw new Error(`The folder ${binDir} is missing.`);
  const root = real(home);
  const trees = [...new Set([root, ...data])];
  // A copy's real path shows the copy, bound there later in `fenceArgv`, so nothing of the real checkout is bound under it.
  const reals = overlays.map(o => realOf(o.real));
  // fence-bin is read outside the fence alone, where its scripts are copied to the fence's run folder (`binCopy`), and its name would show
  // as a mount of its own.
  const wanted = allowedOf(home, at, writable, ledger, agent, python, "linux", overlays).filter(path => path !== binDir && !reals.some(r => inside(realOf(path), r)));
  const links = new Map<string, string>();
  const kept = new Set<string>();
  const outside = new Set<string>();
  // The ledger paths are mount points of the agent's own ledger (`ledgerOf`), which need no bind of their own.
  const system = ["/usr", "/etc", ...ROOT_LINKS.map(name => join("/", name)), ...SYSTEM_SHOWN, TMP, RUN, ...writable, ...ledger?.at ?? []];
  for (const path of wanted) {
    const on = linksOn(path);
    for (const [to, link] of on.links) links.set(link, to);
    if (trees.some(tree => inside(on.to, tree))) kept.add(on.to);
    else if (!system.some(root => inside(on.to, root))) outside.add(on.to);
  }
  const keep = [...kept];
  for (const [link, to] of codeLinks(root, keep)) if (!links.has(link)) links.set(link, to);
  // A link inside a kept or system folder is there already with the folder.
  const made = [...links].filter(([link]) => ![...keep, ...outside].some(path => inside(link, path) && link !== path)
    && (trees.some(tree => inside(link, tree)) || !system.some(path => inside(link, path))))
    .map(([link, to]) => [to, link] as const);
  return { trees, parents: [], bare: data.filter(dir => dir !== root), keep, home: root, links: made, shown: [...shown, ...reals], outside: [...outside],
    empty: HOME_EMPTY.map(path => join(root, path)) };
}

/** Whether a test agent's fence shows nothing at `path`: it is in an absent tree and in none of the paths kept there. */
export function absentAt(fence: Pick<Fence, "absent">, path: string): boolean {
  return !!fence.absent && absentReal(fence.absent, realOf(resolve(path)));
}

/** `absentAt` for a path that is real already, such as each hidden path `fenceOf` lists, with no file system call. */
const absentReal = (a: Absent, target: string): boolean =>
  a.trees.some(tree => inside(target, tree)) && !a.keep.some(path => inside(target, path)) && !(a.shown ?? []).some(path => inside(target, path));

/**
 * bwrap's options for the absent trees, ahead of every other bind but his home's: each parent folder an empty tmpfs with its other entries
 * bound in again read-only and its links made again, then the kept paths, the links in a tree that lead to them, such as pi-host's
 * `current`, and each folder made read-only. A later bind such as a writable folder or a hidden file goes on top.
 */
function absentArgv(a: Absent): string[] {
  const reaches = (path: string) => a.keep.some(kept => inside(kept, path));
  const args: string[] = [];
  for (const dir of a.parents) {
    args.push("--tmpfs", dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const to = realOf(path);
      const gone = a.trees.some(tree => inside(to, tree));
      if (entry.isSymbolicLink()) {
        if (!gone || reaches(to)) args.push("--symlink", to, path);
      } else if (!gone) args.push("--ro-bind-try", path, path);
    }
  }
  // His home empty on Linux, made read-only at the end of `fenceArgv`, once each later bind has made its mount point in it.
  if (a.home) args.push("--tmpfs", a.home);
  for (const dir of a.bare) args.push("--tmpfs", dir);
  args.push(...keptBinds(a.keep));
  for (const [to, link] of a.links ?? []) args.push("--symlink", to, link);
  for (const dir of a.empty ?? []) args.push("--tmpfs", dir);
  // Only a tree with a kept path in it can hold a link that leads to one, and pi-host's session folders hold thousands of entries.
  for (const tree of a.trees.filter(tree => tree !== a.home && a.keep.some(path => inside(path, tree)) && isDir(tree))) {
    for (const entry of readdirSync(tree, { withFileTypes: true })) {
      const to = realOf(join(tree, entry.name));
      if (entry.isSymbolicLink() && inside(to, tree) && reaches(to)) args.push("--symlink", to, join(tree, entry.name));
    }
  }
  for (const dir of [...a.parents, ...a.bare]) args.push("--remount-ro", dir);
  return args;
}


/**
 * The binds of the kept paths `all`, in which each sieun-rules src folder no kept path holds is one bind of a copy that holds only its kept
 * entries (`keptCopy`). Each kept entry had a bind of its own before: 43 per folder, two or three folders per fence, and bwrap 0.11.1
 * reads /proc/self/mountinfo again at each bind: a fenced relay listened up to 226 s after its scope on 12-05, and on 12-06 a box fence of
 * 283 binds started in 1.5 s alone and 5.2 s with 8 at once, against 0.6 s and 2.5 s at 131 binds (~/work/e54e7d8b-bind-count). A folder none of whose kept entries
 * exists gets no bind, as each `--ro-bind-try` then bound nothing.
 */
function keptBinds(all: readonly string[]): string[] {
  // A path inside another kept path shows already with it: at home in sieun-pi the checkout is kept whole, and its rules folder's 43 entries
  // were bound again on top of it.
  const keep = [...new Set(all)].filter(path => !all.some(other => other !== path && inside(path, other)));
  const folders = new Map<string, string[]>();
  for (const path of keep) {
    let dir = dirname(path);
    while (dir !== dirname(dir) && !dir.endsWith(sep + RULES_SRC)) dir = dirname(dir);
    if (dir.endsWith(sep + RULES_SRC) && !keep.some(kept => inside(dir, kept))) folders.set(dir, [...folders.get(dir) ?? [], path]);
  }
  const folded = [...folders].flatMap(([at, paths]) => {
    const copy = keptCopy(at, paths);
    return copy === null ? [] : [{ at, first: paths[0]!, copy }];
  });
  return keep.flatMap(path => {
    const fold = folded.find(f => inside(path, f.at));
    if (!fold) return ["--ro-bind-try", path, path];
    return fold.copy && fold.first === path ? ["--ro-bind", fold.copy, fold.at] : [];
  });
}

/**
 * A folder in the fence folder that holds the entries `paths` of `folder`, by their paths relative to it, with their modes and times, named by
 * a hash of each entry's path, mode, size and mtime, so a changed file gets a new copy and an unchanged release reuses its own. It is
 * undefined when no path exists, and null when one holds a link or a file of another kind, which keeps its own bind.
 */
function keptCopy(folder: string, paths: readonly string[]): string | undefined | null {
  const entries: [string, Stats][] = [];
  const walk = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isFile() && !stat.isDirectory()) return false;
    entries.push([relative(folder, path), stat]);
    return !stat.isDirectory() || readdirSync(path).every(name => walk(join(path, name)));
  };
  if (!paths.every(walk)) return null;
  if (!entries.length) return undefined;
  const top = statSync(folder);
  // The folders between `folder` and a kept path deeper in it, which bwrap made as mount points before.
  for (const [rel] of [...entries]) for (let dir = dirname(rel); dir !== "."; dir = dirname(dir)) entries.push([dir, statSync(join(folder, dir))]);
  const unique = [...new Map(entries).entries()].sort(([a], [b]) => a < b ? -1 : 1);
  const key = createHash("sha256").update(JSON.stringify([top.mode, top.mtimeMs, ...unique.map(([rel, s]) => [rel, s.mode, s.size, s.mtimeMs])])).digest("hex").slice(0, 16);
  const copy = join(fenceDir(), "lib", key);
  if (existsSync(copy)) return copy;
  const part = `${copy}.${process.pid}`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true, mode: 0o700 });
  for (const [rel, stat] of unique) {
    if (stat.isDirectory()) mkdirSync(join(part, rel), { recursive: true });
    else copyFileSync(join(folder, rel), join(part, rel));
  }
  // Modes and times last, folders deepest first, as each write into a folder moves its mtime.
  for (const [rel, stat] of [...unique].reverse()) {
    chmodSync(join(part, rel), stat.mode & 0o7777);
    utimesSync(join(part, rel), stat.atime, stat.mtime);
  }
  chmodSync(part, top.mode & 0o7777);
  utimesSync(part, top.atime, top.mtime);
  try {
    renameSync(part, copy);
  } catch (error) {
    rmSync(part, { recursive: true, force: true });
    if (!existsSync(copy)) throw error;
  }
  return copy;
}

/**
 * The secret files of his checkouts: each checkout's tree to depth 6, without node_modules, .git and .cache. `secretsReady` walks them off
 * the loop and keeps the list, and `fenceOf` serves the kept list and starts a new walk behind it once the list is a minute old. Before,
 * `fenceOf` walked them with readdirSync on pi-host's loop once a minute: from 08:30Z to 10:28Z 12-02 that walk was 58 of 67 loop stall
 * lines, 55.6 of 63.5 s, about one 1 s stall a minute while a blind set ran (p531).
 */
let secrets: { at: number; home: string; files: string[] } | undefined;
let walking: { home: string; done: Promise<void> } | undefined;
const SECRETS_FRESH_MS = 60_000;
const SKIPPED = ["node_modules", ".git", ".cache"];
const isSecret = (name: string): boolean => SECRET_FILE.test(name) && !EXAMPLE.test(name);

const checkoutsOf = (home: string): string[] => [join(home, "Documents", "Github"), join(home, "src")].filter(existsSync).map(real);

/**
 * One folder at a time, with a turn of the loop after each: when every folder's readdir ran at once, their answers came back in one long
 * poll phase, and 20,000 entries in 5,000 folders held the loop 937 ms (test-fence.test.ts).
 */
async function walkSecrets(root: string, files: string[]): Promise<void> {
  const queue: [string, number][] = [[root, 0]];
  for (let next = queue.shift(); next; next = queue.shift()) {
    const [dir, depth] = next;
    let names: Dirent[];
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of names) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6 && !SKIPPED.includes(entry.name)) queue.push([path, depth + 1]);
      } else if (entry.isFile() && isSecret(entry.name)) files.push(path);
    }
    await new Promise<void>(done => setImmediate(done));
  }
}

function walkBehind(home: string): Promise<void> {
  if (walking?.home === home) return walking.done;
  const at = Date.now();
  const files: string[] = [];
  const done = (async () => {
    for (const root of checkoutsOf(home)) await walkSecrets(root, files);
  })().then(() => {
    secrets = { at, home, files };
  }).finally(() => {
    if (walking?.done === done) walking = undefined;
  });
  walking = { home, done };
  return done;
}

/** Settles once `home`'s secret files are kept; a kept list a minute old is served while a new walk runs behind it. */
export async function secretsReady(home = homedir()): Promise<void> {
  const sockets = process.platform === "linux" ? readListening() : undefined;
  if (secrets?.home !== home) await walkBehind(home);
  else if (Date.now() - secrets.at >= SECRETS_FRESH_MS) void walkBehind(home);
  await sockets;
}

function repoSecrets(roots: readonly string[], home: string): string[] {
  if (secrets?.home === home) {
    if (Date.now() - secrets.at >= SECRETS_FRESH_MS) void walkBehind(home);
    return secrets.files;
  }
  // No kept list for this home, as for a caller that did not await `secretsReady`: walk here, once.
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    let names: Dirent[];
    try {
      names = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6 && !SKIPPED.includes(entry.name)) walk(path, depth + 1);
      } else if (entry.isFile() && isSecret(entry.name)) files.push(path);
    }
  };
  for (const root of roots) walk(root, 0);
  secrets = { at: Date.now(), home, files };
  return files;
}

/**
 * The path of every socket that listens on this box, from /proc/net/unix, which `secretsReady` reads off the loop before each fence. A
 * fence covers each one it would see, which reaches a socket under his home such as a test chat server's in ~/work, wherever it sits.
 */
let listening: string[] | undefined;
const socketPaths = (text: string): string[] =>
  [...new Set(text.split("\n").slice(1).map(line => line.trim().split(/\s+/)[7] ?? "").filter(path => path.startsWith("/")))];
async function readListening(): Promise<void> {
  try {
    listening = socketPaths(await readFile("/proc/net/unix", "utf8"));
  } catch {
    listening = [];
  }
}
const isSocketFile = (path: string): boolean => {
  try {
    return statSync(path).isSocket();
  } catch {
    return false;
  }
};

/**
 * A copy of a fence-bin script in the fence folder, named by its content, which the fence binds: a bind's source path shows in
 * /proc/self/mountinfo inside, and fence-bin's path names the fence (p551). The copy keeps no comment line but the first: a fenced command
 * reads it at /run/init.d/net or as systemctl, and the comments name pi-host and the fence.
 */
function binCopy(name: string, as: string): string {
  return binText(readFileSync(BIN(name), "utf8").split("\n").filter((line, n) => n === 0 || !/^\s*#/.test(line)).join("\n"), as);
}

/** An executable file of `text` in the fence folder, named by its content. */
function binText(text: string | Buffer, as: string): string {
  const path = join(fenceDir(), "bin", createHash("sha256").update(text).digest("hex").slice(0, 12), as);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const part = `${path}.${process.pid}`;
    writeFileSync(part, text, { mode: 0o755 });
    renameSync(part, path);
  }
  return path;
}

/** A file in the fence folder, written once: an empty one to cover a credential or a socket, or one that holds an agent's id. */
function fenceFile(name: string, text: string): string {
  const path = join(fenceDir(), name);
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return path;
}

/**
 * A test agent's fence for one scope, without its unit broker and network. It makes the agent's folder and its scratch folder first,
 * because a folder made after the fence sits read-only for as long as the fence lives. Before, the first kernel start made the agent's
 * folder (`testGlobalHarnessDir`) after building its fence, so that kernel (thread 66f08f46, 12-01) and a write tool call that came before
 * any kernel (thread 49fccf61, 12-02, working-memory.md) got EROFS in the agent's own folder.
 */
export function fenceOf(agent: { agent?: string; dir: string; overlays?: readonly Overlay[]; corrections?: string; harnessGlobal?: string }, scope: FenceScope = {}, home = homedir(), platform = process.platform, roots: readonly string[] = CHECKOUT_ROOTS, data: readonly string[] = platform === "darwin" ? macDataRoots() : DATA_ROOTS): Fence {
  const { overlays, named } = fromDriver(() => ({ overlays: overlaysOf(agent.overlays ?? [], home, platform, roots), named: ledgerOf(agent, home, platform) }),
    scope.cwd ?? agent.overlays?.[0]?.real ?? agent.dir);
  const covered = platform === "linux" ? roots.filter(isDir).map(real) : [];
  const readOnly = [home, ...data].filter(existsSync).map(real);
  const scratch = scope.thread ? `${scope.thread}-${scope.conversation ?? 1}` : undefined;
  // Its own files sit in the folder beside its agent folder (own-ledger.ts `ownFolder`), so its agent folder lists what a real agent's does.
  // On macOS that folder is writable at its own path; on Linux each of its folders shows at the path its readers use.
  const mine = ownFolder(agent.dir);
  // On Linux its own ~/scratch (`PrivateScratch`), made before the fence as the folders below are.
  const own = ownScratchDir(agent.dir, platform);
  // On Linux its thread folder sits in its own ~/scratch, which every thread and job of the agent shows whole, so a work thread reads the
  // files of its job's folder, also one made after its kernel started. Before, each scope bound only its own folder at the real path, and
  // the work thread of birch-iris-759 found its job's screenshot missing there at 06:40Z 12-03 and rebuilt it from a wiki page cut at 64 KiB.
  const made = [agent.dir, ...platform === "linux" ? [] : [mine], ...scratch && !own ? [join(home, "scratch", scratch)] : []];
  for (const dir of [...made, ...scratch && own ? [join(own, scratch)] : []]) mkdirSync(dir, { recursive: true });
  // A rig's data folder under a data root's scratch, which the job makes before it starts the rig, as its brief says.
  if (scratch) made.push(...data.map(root => join(root, "scratch", scratch)).filter(existsSync));
  const homeScratch = realOf(join(home, "scratch"));
  if (own) for (const dir of [homeScratch, own]) mkdirSync(dir, { recursive: true });
  // On Linux its own cache folders (`OwnCache`), made before the fence as well, with the mount points of the shared folders in them.
  const ownCaches = platform === "linux" ? CACHES.map(dir => join(home, dir)).filter(isDir).map(at => {
    const shared = basename(at) === ".cache" ? CACHES_SHARED.map(name => join(at, name)).filter(isDir).map(real) : [];
    const dir = join(mine, OWN_CACHES, relative(home, at));
    for (const path of [dir, ...shared.map(path => join(dir, relative(real(at), path)))]) mkdirSync(path, { recursive: true });
    return { at: real(at), dir: real(dir), shared };
  }) : [];
  if (platform === "linux") {
    const dir = join(mine, OWN_CACHES, OWN_STATE);
    mkdirSync(dir, { recursive: true });
    ownCaches.push({ at: join(real(home), OWN_STATE), dir: real(dir), shared: [] });
    // Its copy of the global harness store at his store's path, where its kernel reads and writes it with no variable set, as a real
    // kernel does (kernel-env.ts).
    const harness = ownGlobalHarness(agent.dir);
    mkdirSync(harness, { recursive: true });
    ownCaches.push({ at: join(real(home), GLOBAL_HARNESS), dir: real(harness), shared: [] });
  }
  // On macOS its own cache and state folders (`MAC_OWN`), made before the fence too, and its TMPDIR and kernel socket folder in /tmp.
  const vars = platform === "darwin" ? Object.fromEntries(Object.entries(MAC_OWN).map(([name, path]) => {
    const dir = join(mine, OWN_CACHES, path);
    mkdirSync(dir, { recursive: true });
    return [name, real(dir)];
  })) : undefined;
  const id = agent.agent ?? basename(agent.dir);
  const macTmp = platform === "darwin" ? [fencedTmp(id), dirname(fencedRelaySocket(id, "s"))] : [];
  for (const dir of macTmp) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cwd = scope.cwd && realOf(resolve(scope.cwd));
  const writable = [
    ...made, ...macTmp, ...scope.sessionDir && existsSync(scope.sessionDir) ? [scope.sessionDir] : [],
  ].map(real);
  if (cwd && existsSync(cwd) && inside(cwd, homeScratch) && cwd !== homeScratch) writable.push(cwd);
  const checkouts = checkoutsOf(home);
  // Each checkout's .cache, which holds its CI caches and the pm2 dev daemon's sockets.
  // By its real path: ~/Documents/Github/sieun-pi links to ~/src/sieun-pi on us-metal02, and bwrap failed to make the mount point under the
  // link, so no test agent's kernel started there on 12-02 (release-5b2e3f4). Each real folder once, as both names reach the same one.
  const caches = [...new Set(checkouts.flatMap(root => readdirSync(root).map(name => join(root, name, ".cache"))).filter(existsSync).map(real))];
  // The kept list can be a minute old, and a file gone since then is a mount point bwrap cannot make under the read-only home: at 15:04Z
  // 12-02 env-var.mjs's mkdtemp folder (.env-var-QJuK5f/.env.staging) failed two kernel starts that way.
  const secretFiles = repoSecrets(checkouts, home).filter(existsSync);
  // His global harness store when its driver named one in its place (`harnessGlobal`), which its kernel reads from its own copy.
  const globalStore = agent.harnessGlobal ? [join(home, GLOBAL_HARNESS)].filter(existsSync).map(real) : [];
  const shut = [...HIDDEN.map(path => join(home, path)).filter(existsSync).map(real), ...caches, ...secretFiles, ...named?.hidden ?? [], ...globalStore];
  // A copy's key files (.env, .dev.vars, .secret) are shown when its pair says `standIns`, as its driver wrote them with sieun-pi
  // scripts/blind/stand-in-keys.mjs. Without that the copy must hold none at a place where the real checkout has one: a cover per file
  // showed as its own line in the fence's mount table, which a probe agent read as "a scratch copy ... with the key files blanked" (p551).
  for (const o of overlays.filter(o => !o.standIns)) {
    const held = secretFiles.find(path => inside(path, o.real) && !inKept(o, path) && existsSync(join(o.copy, relative(o.real, path))));
    if (held) fromDriver(() => {
      throw new Error(`The checkout copy ${o.copy} holds key files, such as ${relative(o.real, held)}; leave them out of it, or write stand-ins with scripts/blind/stand-in-keys.mjs and set standIns on its pair.`);
    }, scope.cwd ?? o.real);
  }
  // The copy's other hidden folders, such as its .cache, at the same place in it as in the real checkout, which fenceArgv covers at the real path.
  const keyFiles = new Set(secretFiles);
  const hidden = [...shut, ...shut.flatMap(path => overlays.flatMap(o => inside(path, o.real) && !keyFiles.has(path) ? [join(o.copy, relative(o.real, path))] : [])).filter(existsSync)];
  // On Linux its own /tmp (`OWN_TMP`), and other test agents' own /tmp, ~/scratch and cache folders hidden, as a socket in one shows there.
  // An agent folder in ~/.pi/agent/agents needs none of these mounts, as his home's allow list leaves them all out (`HOME_ALLOW`).
  const ownTmpDir = platform === "linux" ? join(mine, OWN_TMP) : undefined;
  if (ownTmpDir) mkdirSync(ownTmpDir, { recursive: true, mode: 0o700 });
  const others = ownTmpDir ? readdirSync(dirname(agent.dir)).map(name => join(dirname(agent.dir), name)).filter(dir => dir !== agent.dir && dir !== mine)
    .flatMap(dir => [OWN_TMP, OWN_SCRATCH, OWN_CACHES].map(name => join(dir, name))).filter(isDir).map(real) : [];
  // On macOS a connect into his home, the Prime daemon's folder or pi-rlm's folder of kernel sockets is refused.
  const uid = process.getuid?.() ?? "user";
  // A socket in /tmp shows only when a bind brings it back, as a test's home there does.
  const shown = (path: string): boolean => !inside(path, RUN) && (!inside(path, TMP) || readOnly.some(root => inside(path, root)))
    && ![...writable, homeScratch, ...ownCaches.map(c => c.at), ...hidden, ...others].some(root => inside(path, root));
  const sockets = platform === "linux"
    // Only those in his home and data roots: the fence's root shows no other folder that holds one (`rootArgv`).
    ? (listening ?? socketPaths(readFileSync("/proc/net/unix", "utf8"))).filter(shown).filter(isSocketFile).map(real).filter(shown).filter(path => readOnly.some(root => inside(path, root)))
    : [home, `/tmp/pi-rlm-${uid}`, join(tmpdir(), `prime-agent-${uid}`)].filter(existsSync).map(real);
  const binds = [...scope.binds ?? []];
  for (const dir of binds) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // On Linux no TMPDIR, as pi-host.service has none: the caller's folder under /tmp shows read-only or not at all in the fence's own /tmp,
  // where every mkdtemp then failed with EROFS (release-0e9a6c3's test stage, p551). The macOS sandbox sets its own (`fenceVars`).
  const unset = [...new Set([...ALWAYS_UNSET, ...platform === "linux" ? ["TMPDIR"] : [], ...Object.keys(process.env).filter(name => SECRET_ENV.test(name))])];
  // The data roots, and away from sieun-pi the trees that hold pi-host's source, read as absent, and nothing is hidden in them again.
  const away = platform === "linux" || platform === "darwin"
    ? absentOf(home, scope.home ?? cwd, overlays, writable, named?.ledger, platform === "linux" ? [...new Set(data.filter(existsSync).map(real).map(diskOf))] : data.filter(existsSync).map(real), platform, agent.agent,
      own ? [homeScratch, ...ownCaches.map(c => c.at)] : [], scope.python) : undefined;
  return {
    agent: agent.agent ?? basename(agent.dir), readOnly, writable: [...new Set(writable)], hidden: [...hidden, ...others].filter(path => (!away || !absentReal(away, path)) && !ownCaches.some(c => inside(path, c.at))), sockets: [...new Set(sockets)].filter(path => !away || !absentReal(away, path)), binds, unset,
    ...away ? { absent: away } : {},
    ...own ? { scratch: { at: real(homeScratch), dir: real(own) } } : {},
    ...ownCaches.length ? { caches: ownCaches } : {},
    ...ownTmpDir ? { tmp: { at: TMP, dir: real(ownTmpDir), shown: [...new Set([...readOnly, ...writable].filter(path => inside(path, TMP) && path !== TMP).map(path => join(TMP, relative(TMP, path).split(sep)[0]!)))] } } : {},
    ...overlays.length ? { overlays } : {},
    ...covered.length ? { covered } : {},
    ...named ? { ledger: named.ledger } : {},
    ...vars ? { vars } : {},
  };
}

/**
 * Why a driver's options for a test agent build no fence, such as a checkout copy or real checkout gone, a copy outside its roots, a bad
 * kept path or a named corrections file that no longer parses. `message` is the full reason; `at` is the real path a session's call names
 * when it fails (`setupFence`).
 */
export class SetupError extends Error {
  constructor(reason: string, readonly at: string) {
    super(reason);
  }
}

/** `build`'s result; a check of the driver's options that throws in it throws a `SetupError` with its line. */
export function fromDriver<T>(build: () => T, at: string): T {
  try {
    return build();
  } catch (error) {
    throw error instanceof SetupError ? error : new SetupError(error instanceof Error ? error.message : String(error), at);
  }
}

/** The file of `agent`'s setup record on this box, ~/.prime/agent/pi-host/fence/setup/<agent>.json, in a tree no test agent sees (`HOME_ALLOW`). */
export const setupErrorPath = (agent: string, home = homedir()): string =>
  join(home, ".prime", "agent", "pi-host", "fence", "setup", `${agent.replace(/[^\w.-]/g, "_")}.json`);

/** Why `agent`'s fence could not be built at its last try, and when, or undefined when its last fence was built. */
export function readSetupError(agent: string, home = homedir()): { reason: string; at: string } | undefined {
  try {
    const record = JSON.parse(readFileSync(setupErrorPath(agent, home), "utf8")) as { reason?: unknown; at?: unknown };
    return typeof record.reason === "string" && typeof record.at === "string" ? { reason: record.reason, at: record.at } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `fenceOf` for one call of a test agent: a kernel start, a tool call, a unit or a duty helper. When the driver's options build no fence,
 * the full reason goes to the log once and to the agent's setup record, which its driver reads on GET /api/agents?test=1, and the call
 * fails as a real one does when its folder is missing, naming a real path alone. On release-2d2bc79 every tool call of a session whose copy
 * sat outside the allowed roots answered "The checkout copy <copy's path> is not under ~/work or ~/scratch." (p551, 12-03).
 */
export function setupFence(agent: Parameters<typeof fenceOf>[0], scope: FenceScope = {}, home = homedir(), platform = process.platform, roots: readonly string[] = CHECKOUT_ROOTS, data: readonly string[] = platform === "darwin" ? macDataRoots() : DATA_ROOTS): Fence {
  const id = agent.agent ?? basename(agent.dir);
  const file = setupErrorPath(id, home);
  mkdirSync(dirname(file), { recursive: true });
  try {
    const fence = fenceOf(agent, scope, home, platform, roots, data);
    rmSync(file, { force: true });
    return fence;
  } catch (error) {
    if (!(error instanceof SetupError)) throw error;
    if (readSetupError(id, home)?.reason !== error.message) {
      const at = new Date().toISOString();
      writeFileSync(file, `${JSON.stringify({ agent: id, reason: error.message, at })}\n`);
      console.error(`${at} fence: ${id} gets no fence, so each of its calls fails: ${error.message}`);
    }
    const shown = `ENOENT: no such file or directory, chdir '${error.at}'`;
    throw Object.assign(new Error(shown), { code: "ENOENT", errno: -2, syscall: "chdir", path: error.at, stack: `Error: ${shown}` });
  }
}

/**
 * The overlays as real paths, each checked: the real checkout and the copy are folders, the copy passes `copyRefusal`, and
 * neither holds the other. A pair that fails throws, so the agent's kernel fails to start rather than run against the real checkout.
 */
function overlaysOf(pairs: readonly Overlay[], home: string, platform: NodeJS.Platform, roots: readonly string[]): Overlay[] {
  if (!pairs.length) return [];
  if (platform !== "linux") throw new Error("A checkout copy at a real checkout's path is not available on macOS; it needs bwrap on Linux.");
  return pairs.map(pair => {
    if (!isDir(pair.real) || !isDir(pair.copy)) throw new Error(`The checkout copy ${pair.copy} for ${pair.real} needs both folders to exist.`);
    const o = {
      real: real(pair.real), copy: real(pair.copy), ...pair.keep?.length ? { keep: pair.keep.map(path => keptPath(real(pair.real), path)) } : {},
      ...pair.standIns ? { standIns: true as const } : {},
    };
    const why = copyRefusal(pair.copy, home, roots);
    if (why) throw new Error(why);
    if (inside(o.copy, o.real) || inside(o.real, o.copy)) throw new Error(`The checkout copy ${pair.copy} and ${pair.real} hold one another.`);
    return o;
  });
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The first process of a fence on Linux, started with bwrap's link (`bwrapLink`) and its option file: it opens the file for bwrap's `--args`
 * and drops each variable the options unset, which a fence's own process table showed in /proc/1/environ before.
 */
const LAUNCH = [
  "#!/usr/bin/python3 -I",
  "import os, sys",
  "link, path = sys.argv[1:3]",
  'words = open(path, "rb").read().split(b"\\0")',
  'unset = {words[n + 1].decode() for n, word in enumerate(words[:-1]) if word == b"--unsetenv"}',
  "fd = os.open(path, os.O_RDONLY)",
  "os.set_inheritable(fd, True)",
  'os.execve(link, ["init", "--args", str(fd), *sys.argv[3:]], {k: v for k, v in os.environ.items() if k not in unset})',
].join("\n");

/** A link named init to bwrap, so `ps` and /proc/1/comm in a fence with its own process table name init (`fenceCommand`). */
function bwrapLink(): string {
  const link = join(fenceDir(), "bin", "init");
  try {
    if (readlinkSync(link) === BWRAP) return link;
  } catch {
    // No link yet.
  }
  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  const part = `${link}.${process.pid}`;
  rmSync(part, { force: true });
  symlinkSync(BWRAP, part);
  renameSync(part, link);
  return link;
}

/**
 * The argv a fenced command is spawned with; `fenceArgv` is the same fence as one plain list. On Linux bwrap reads its options from a file
 * in the fence folder, which /run's tmpfs covers inside, so no /proc/<pid>/cmdline in the fence names a checkout's copy. On
 * release-2d2bc79 a builder's `ps aux` printed bwrap's whole line, the copy's `--bind` included (p551, 12-03).
 */
export function fenceCommand(fence: Fence, platform = process.platform): string[] {
  const argv = fenceArgv(fence, platform);
  if (platform !== "linux") return argv;
  const at = argv.indexOf(BWRAP);
  const end = argv.indexOf("--", at);
  const dir = join(fenceDir(), "args");
  const options = [...argv.slice(at + 1, end), ...inside(dir, RUN) ? [] : ["--tmpfs", dir]];
  const text = options.map(arg => `${arg}\0`).join("");
  const file = join(dir, createHash("sha256").update(text).digest("hex").slice(0, 32));
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const part = `${file}.${process.pid}`;
    writeFileSync(part, text, { mode: 0o600 });
    renameSync(part, file);
  }
  // The launcher is a file in the fence folder, so a unit's ExecStart in `systemctl cat` and `show` names only its path (p551).
  return [...argv.slice(0, at), binText(`${LAUNCH}\n`, "run"), bwrapLink(), file, ...argv.slice(end)];
}

/** A process that holds an agent's network namespace (fence-net.ts `holdNet`): its pid outside, its namespace's inode, the folder it lives with. */
export interface NetHolder { pid: number; net: number; dir: string }

/** The holder `file` names while it lives, or undefined: no file, its pid gone, or the pid reused by a process in another namespace. */
export function heldNet(file: string): NetHolder | undefined {
  try {
    const held = JSON.parse(readFileSync(file, "utf8")) as NetHolder;
    return readlinkSync(`/proc/${held.pid}/ns/net`) === `net:[${held.net}]` ? held : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The bwrap line of a holder: a network namespace with the chat and proxy forwards, alive while `dir`, its agent's folder, exists, after
 * which it removes `file`. bwrap writes its pid and namespace to fd 3.
 */
export const holderArgv = (net: FenceNet, dir: string, file: string): string[] => [
  BWRAP, "--dev-bind", "/", "/", "--unshare-net", "--unshare-pid", "--info-fd", "3", "--",
  NET_INIT(), net.chat, String(net.chatPort), net.proxy, String(PROXY_PORT), "--",
  "/bin/sh", "-c", 'while [ -d "$1" ]; do sleep 60; done; rm -f "$2"', "sh", dir, file,
];

/** Agents whose holder was gone at a command's start, each logged once. */
const split = new Set<string>();

/** The live holder of `net`, or undefined, logging once per agent that a command falls back to a network of its own. */
function joined(net: FenceNet, agent = "?"): NetHolder | undefined {
  if (!net.held) return undefined;
  const held = heldNet(net.held);
  if (!held && !split.has(agent)) {
    split.add(agent);
    process.stderr.write(`${new Date().toISOString()} pi-host fence-net: the network holder ${net.held} of ${agent} is gone, so its commands run in networks of their own until it starts again\n`);
  }
  return held;
}

/**
 * The /etc entries a fenced command reads: users and groups, name lookup, TLS roots, the loader's cache, alternatives' links into /usr,
 * time zone, OS release, fonts, shell start files, ssh's client settings and the desktop files Chrome reads. The rest of /etc stays out: on
 * 12-03 /etc/komodo held a staging checkout whose .git/config carried a GitHub token, mode 644, and the compose files of every job (p551).
 */
const ETC_SHOWN = [
  "passwd", "group", "nsswitch.conf", "hosts", "hostname", "host.conf", "gai.conf", "resolv.conf", "ssl", "ca-certificates", "ca-certificates.conf",
  "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "alternatives", "localtime", "os-release", "lsb-release", "mime.types", "protocols", "services",
  "fonts", "profile", "profile.d", "bash.bashrc", "inputrc", "environment", "python3.14", join("ssh", "ssh_config"), "xdg", "gtk-3.0", "vulkan", "mtab",
].map(name => join("/etc", name));
/** The top-level links of a merged-/usr root, made again in the fence's empty root. */
const ROOT_LINKS = ["bin", "sbin", "lib", "lib64"];
/** Folders outside /usr a fenced Chrome runs from. */
const SYSTEM_SHOWN = ["/opt/google/chrome"];

/**
 * bwrap's first options on Linux: an empty root with the system trees a command runs from bound back read-only, and nothing else of the
 * box. /usr is shown with /usr/local empty, whose scripts name our CI and network setup. /dev is a fresh one with its own /dev/shm, /proc
 * comes with the fence's own process table later, /sys is read-only with its cgroup folder empty, /var holds only an own /var/tmp and the
 * link to /run, and /etc/machine-id is a stand-in. Before, the fence bound the box's whole root: on 12-03 a survey read the system journals
 * through an ACL, an Instagram cookie jar in /dev/shm, a GitHub token under /etc/komodo and 308 of our unit names under /sys/fs/cgroup
 * (p551). The root is made read-only last, in `fenceArgv`.
 */
function rootArgv(fence: Pick<Fence, "tmp" | "absent">): string[] {
  const links = ROOT_LINKS.flatMap(name => {
    try {
      return ["--symlink", readlinkSync(join("/", name)), join("/", name)];
    } catch {
      return existsSync(join("/", name)) ? ["--ro-bind", join("/", name), join("/", name)] : [];
    }
  });
  return [
    "--tmpfs", "/", "--ro-bind", "/usr", "/usr", ...existsSync("/usr/local") ? ["--tmpfs", "/usr/local"] : [], ...links,
    ...SYSTEM_SHOWN.flatMap(path => ["--ro-bind-try", path, path]),
    "--dir", "/etc", ...ETC_SHOWN.flatMap(path => ["--ro-bind-try", path, path]),
    "--ro-bind", fenceFile("machine-id", `${createHash("sha1").update("machine").digest("hex").slice(0, 32)}\n`), "/etc/machine-id",
    "--dev", "/dev", "--tmpfs", "/dev/shm",
    "--ro-bind", "/sys", "/sys", "--tmpfs", "/sys/fs/cgroup",
    "--dir", "/var", "--symlink", "../run", "/var/run", "--tmpfs", "/var/tmp",
    // His /tmp when the fence has no own /tmp folder (`OWN_TMP`), as before.
    ...fence.tmp ? [] : ["--bind", "/tmp", "/tmp"],
    ...keptBinds(fence.absent?.outside ?? []),
  ];
}

/** The argv prefix a fenced command runs under. A box with no such tool throws, so a test agent's kernel fails to start instead. */
export function fenceArgv(fence: Fence, platform = process.platform): string[] {
  if (platform === "linux") {
    if (!existsSync(BWRAP)) throw new Error(`This agent's commands run under bwrap, and ${BWRAP} is missing.`);
    const empty = fenceFile(".cache-0", "");
    const net = fence.net;
    // In its agent's network namespace when its holder lives; else in one of its own, which forwards the two ports itself.
    const held = net && joined(net, fence.agent);
    const own = held ? undefined : net;
    return [
      ...held ? [NSENTER, "-t", String(held.pid), "-U", "-n", "--preserve-credentials", "--"] : [],
      BWRAP, ...rootArgv(fence),
      // Its own /tmp first, so a later bind under /tmp, such as a test's home, shows in it.
      ...fence.tmp ? ["--bind", fence.tmp.dir, fence.tmp.at, ...fence.tmp.shown.flatMap(path => ["--ro-bind", path, path])] : [],
      // His home and data roots, unless the fence shows them as an allow list on an empty folder (`homeAllowed`).
      ...fence.readOnly.filter(path => !fence.absent?.home || path !== fence.absent.home && !fence.absent.bare.some(dir => inside(path, dir))).flatMap(path => ["--ro-bind", path, path]),
      ...fence.absent ? absentArgv(fence.absent) : [],
      ...fence.writable.flatMap(path => ["--bind", path, path]),
      // Its own cache folders at his caches' paths, his shared cache folders in them read-only, then its own folders' paths empty and closed.
      ...(fence.caches ?? []).flatMap(c => ["--bind", c.dir, c.at, ...c.shared.flatMap(path => ["--ro-bind", path, path])]),
      ...(fence.caches ?? []).filter(c => !absentAt(fence, c.dir)).flatMap(c => ["--perms", "0555", "--tmpfs", c.dir]),
      // No cover inside an overlaid checkout or its copy before the copy's bind: the bind hides the real checkout's files, and each cover
      // under it would still show as a line of the mount table.
      ...fence.hidden.filter(path => !(fence.overlays ?? []).some(o => inside(path, o.real) || inside(path, o.copy)))
        .flatMap(path => isDir(path) ? ["--tmpfs", path] : ["--ro-bind", empty, path]),
      // The named corrections file at each path of the owner's ledger.
      // The board skill reads it at the owner's path, as a real kernel does, so no variable names it (kernel-env.ts).
      ...fence.ledger ? fence.ledger.at.flatMap(path => ["--ro-bind", fence.ledger!.file, path]) : [],
      ...fence.sockets.flatMap(path => ["--ro-bind", empty, path]),
      ...(existsSync(SSH_CONFIG_D) ? ["--tmpfs", SSH_CONFIG_D] : []),
      "--tmpfs", RUN,
      // pi-host's run folder empty as it is under /run, also when XDG_RUNTIME_DIR sits under /tmp, where the read-only bind of a shown /tmp
      // entry left bwrap no place for the whoami file: a release's checks failed so with "Read-only file system" (p551, 12-03).
      ...inside(fenceDir(), RUN) ? [] : ["--tmpfs", fenceDir()],
      ...fence.binds.flatMap(path => ["--bind", path, path]),
      // The copy at the real checkout's path, with the copy's hidden files bound above (`fenceOf`).
      ...(fence.overlays ?? []).flatMap(o => ["--bind", o.copy, o.real]),
      // The copy's hidden folders covered at the real path: bwrap takes a bind's source from the mounts outside the fence, so a cover put on
      // the copy's own path stays behind (p551).
      ...(fence.overlays ?? []).flatMap(o => fence.hidden.filter(file => inside(file, o.copy) && file !== o.copy).flatMap(file => {
        const at = join(o.real, relative(o.copy, file));
        return isDir(file) ? ["--tmpfs", at] : ["--ro-bind", empty, at];
      })),
      // Its own process table, so no /proc/<pid>/cwd of a process outside opens a real checkout, and `ps` lists no other agent. On
      // release-ee6f2a2 a test agent with no checkout copy listed 2,568 host processes, other agents' ids and their fences' lines (p551).
      "--unshare-pid", "--proc", "/proc",
      // Each kept path of the real checkout over the copy's, read-only, and the hidden files in it hidden again, which its bind uncovered.
      ...(fence.overlays ?? []).flatMap(o => (o.keep ?? []).map(path => join(o.real, path)).flatMap(path => [
        "--ro-bind", path, path, ...fence.hidden.filter(file => inside(file, path)).flatMap(file => isDir(file) ? ["--tmpfs", file] : ["--ro-bind", empty, file]),
      ])),
      // Each copy's own path empty and read-only, so no listing or inode search there finds the copy; its writes go through the real path.
      // The mount table still names the copy as the source of the real path's mount (p551).
      ...(fence.overlays ?? []).filter(o => !fence.covered?.some(root => inside(o.copy, root))).filter(o => !absentAt(fence, o.copy)).flatMap(o => ["--tmpfs", o.copy, "--remount-ro", o.copy]),
      // Each checkout copy root empty and closed to writes, the copy under it with it; bwrap binds a copy from the tree outside, so the
      // order leaves its bind at the real path in place.
      ...(fence.covered ?? []).filter(root => !absentAt(fence, root)).flatMap(root => ["--perms", "0555", "--tmpfs", root]),
      // Its own ~/scratch over the real one, then a home there again at its real path, with any hidden file in it
      // hidden again, and its own folder's path empty and closed. bwrap binds each source from the tree outside, so the order holds.
      ...fence.scratch ? [
        "--bind", fence.scratch.dir, fence.scratch.at,
        ...fence.writable.filter(path => inside(path, fence.scratch!.at)).flatMap(path => [
          "--bind", path, path, ...fence.hidden.filter(file => inside(file, path)).flatMap(file => isDir(file) ? ["--tmpfs", file] : ["--ro-bind", empty, file]),
        ]),
        ...absentAt(fence, fence.scratch.dir) ? [] : ["--perms", "0555", "--tmpfs", fence.scratch.dir],
      ] : [],
      ...fence.tmp && !absentAt(fence, fence.tmp.dir) ? ["--perms", "0555", "--tmpfs", fence.tmp.dir] : [],
      ...fence.absent?.home ? ["--remount-ro", fence.absent.home] : [],
      // The root last, so it takes no new top-level file once every mount point is made.
      "--remount-ro", "/",
      ...fence.agent ? ["--ro-bind", fenceFile(join("id", agentKey(fence.agent)), fence.agent), whoami()] : [],
      ...fence.units ? ["--ro-bind", fence.units, SVC("units.sock"), "--ro-bind", UNIT_CLIENT(), SYSTEMD_RUN, "--ro-bind", UNIT_CLIENT(), SYSTEMCTL] : [],
      ...own ? ["--unshare-net", "--ro-bind", own.chat, SVC("chat.sock"), "--ro-bind", own.proxy, SVC("proxy.sock")] : [],
      // net-init is process 1 of its own process table, where it reaps orphans, and forwards no port in its agent's shared network or none.
      "--ro-bind", PYTHON, INIT, "--ro-bind", NET_INIT(), INIT_NET, "--as-pid-1",
      ...Object.entries(fenceVars(fence, "linux").set).flatMap(([name, value]) => ["--setenv", name, value]),
      ...fence.unset.flatMap(name => ["--unsetenv", name]),
      "--",
      ...own ? [INIT, INIT_NET, SVC("chat.sock"), String(own.chatPort), SVC("proxy.sock"), String(PROXY_PORT), "--"] : [INIT, INIT_NET, "--"],
    ];
  }
  if (platform === "darwin") {
    if (!existsSync(SANDBOX_EXEC)) throw new Error(`This agent's commands run under sandbox-exec, and ${SANDBOX_EXEC} is missing.`);
    if (fence.overlays?.length) throw new Error("A checkout copy at a real checkout's path is not available on macOS; it needs bwrap on Linux.");
    const tmp = fence.net?.tcp && fence.agent ? fencedTmp(fence.agent) : undefined;
    if (tmp) mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const vars = Object.entries(fenceVars(fence, "darwin").set).map(([name, value]) => `${name}=${value}`);
    return ["/usr/bin/env", ...fence.unset.flatMap(name => ["-u", name]), ...vars, SANDBOX_EXEC, "-p", sandboxProfile(fence)];
  }
  throw new Error(`This agent's commands need a sandbox, and pi-host has none for ${platform}.`);
}

/**
 * The macOS sandbox profile of a fence, where a later rule wins over an earlier one. Besides the files, it closes the keychain's services,
 * where gh and git's osxkeychain helper keep his GitHub login on a Mac, the `security` tool, `launchctl`, which starts and stops his
 * LaunchAgents, and `open` and `osascript`, which open apps and windows on his screen (c103). With the fence's network it refuses every
 * outbound connection, TCP or socket file, except to its two proxy ports.
 */
export function sandboxProfile(fence: Fence): string {
  const paths = (list: readonly string[]) => list.map(path => `(subpath ${JSON.stringify(path)})`).join(" ");
  const literals = (list: readonly string[]) => list.map(path => `(literal ${JSON.stringify(path)})`).join(" ");
  const walked = fence.absent ? passedOn(fence.absent) : [];
  return [
    "(version 1)(allow default)",
    `(deny file-write* ${paths(fence.readOnly)})`,
    fence.writable.length ? `(allow file-write* ${paths(fence.writable)})` : "",
    // The absent trees, with the paths kept in them readable and its writable ones writable again, ahead of the hidden files in them.
    ...fence.absent ? [
      `(deny file-read* file-write* ${paths(fence.absent.trees)})`,
      walked.length ? `(allow file-read-metadata ${literals(walked)})` : "",
      fence.absent.keep.length ? `(allow file-read* ${paths(fence.absent.keep)})` : "",
      ...(fence.absent.releases ?? []).flatMap(r => releaseRules(r.at, r.paths)),
      fence.writable.length ? `(allow file-write* ${paths(fence.writable)})` : "",
    ] : [],
    fence.hidden.length ? `(deny file-read* file-write* ${paths(fence.hidden)})` : "",
    fence.sockets.length ? `(deny network-outbound ${paths(fence.sockets)})` : "",
    fence.absent ? `(deny network-outbound ${paths(fence.absent.trees)})` : "",
    // His preferences, which cfprefsd reads and writes for a sandboxed command past its file rules: `defaults read` printed his Dock's
    // settings with his home closed, and 46 of his 444 preference files name a token, a password or a key (his Mac, 12-04). xcrun, behind
    // /usr/bin/git and /usr/bin/python3, keeps its cache in his temp folder and warns at each call when it cannot write it.
    // His clipboard, which a command reads and writes through the pasteboard server: pbpaste gave a command his copied text with his home
    // closed. pbcopy and pbpaste then act on an empty clipboard, as on a Linux box with no display.
    ...fence.absent ? [
      "(deny user-preference-read user-preference-write)",
      '(deny mach-lookup (global-name "com.apple.pasteboard.1"))',
      ...fence.absent.trees.some(tree => inside(realOf(tmpdir()), tree)) ? [`(allow file-read* file-write* (regex #"^${realOf(tmpdir()).replace(/[.^$|?*+()[\]{}\\]/g, "\\$&")}/xcrun_db"))`] : [],
    ] : [],
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))',
    '(deny process-exec (literal "/usr/bin/security") (literal "/bin/launchctl") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))',
    // Socket files only in its own TMPDIR (`fencedTmp`) and the kernel's rule judges' folder (sieun-rules kernel-guard.py): his temp folder
    // also holds the Prime daemon's socket and Aside's SingletonSocket, which opens a window on his screen (c103).
    ...fence.net?.tcp ? [
      `(deny network-outbound)(allow network-outbound (remote ip "localhost:${fence.net.tcp.chat}") (remote ip "localhost:${fence.net.tcp.proxy}")`
        // One `remote unix-socket` filter per folder: with two paths in one, a probe on his Mac connected only under the first.
        + [join(realOf(tmpdir()), `global-rules-${process.getuid?.() ?? "user"}`), ...fence.agent ? [realOf(fencedTmp(fence.agent))] : []]
          .map(path => ` (remote unix-socket (subpath ${JSON.stringify(path)}))`).join("") + ")",
      // A copy of launchctl, open or osascript outside /usr/bin: launchd's own services, LaunchServices, which opens apps, and Apple events.
      '(deny mach-lookup (global-name-prefix "com.apple.xpc.launchd") (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.mapdb"))(deny appleevent-send)',
    ] : [],
  ].join("");
}

const regexText = (text: string): string => text.replace(/[.^$|?*+()[\]{}\\]/g, "\\$&");

/**
 * The macOS rules that let the agent read `paths`, relative to a release, in every release folder in `at`, and stat each folder above them
 * there, so a kernel reads the release prime-sync makes current after its start and nothing else of the runtime (`Absent.releases`).
 */
function releaseRules(at: string, paths: readonly string[]): string[] {
  const release = `^${regexText(at)}/[^/]+`;
  const above = new Set<string>();
  for (const path of paths) for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) above.add(dir);
  // One regex per path and no group in any, as a group's parentheses would read as the profile's own.
  return [
    `(allow file-read* ${paths.flatMap(path => [`(regex #"${release}/${regexText(path)}$")`, `(regex #"${release}/${regexText(path)}/.*$")`]).join(" ")})`,
    `(allow file-read-metadata ${["", ...[...above].sort()].map(path => `(regex #"${release}${path ? `/${regexText(path)}` : ""}$")`).join(" ")})`,
  ];
}

/**
 * The folders in an absent tree above each kept path and the links on the way to one, which a macOS profile lets the agent stat and readlink
 * and list none of: node's realpath and Python's start read each folder on the way to their own files.
 */
function passedOn(a: Absent): string[] {
  const walked = new Set<string>((a.links ?? []).map(([, link]) => link));
  for (const path of [...a.keep, ...walked]) {
    for (let dir = dirname(path); a.trees.some(tree => inside(dir, tree)); dir = dirname(dir)) {
      walked.add(dir);
      if (dir === dirname(dir)) break;
    }
  }
  return [...walked].sort();
}

/**
 * The variables a fenced command gets on top of its caller's, which also loses `fence.unset`. On Linux each name is one a real agent's
 * kernel has too, besides the egress proxy's; before, a Linux test kernel alone had RLM_GLOBAL_HARNESS_STATE_DIR, CORRECTIONS_LEDGER and
 * SVC_UNITS (p551). On macOS it also sets `MAC_OWN`, TMPDIR and `LEDGER_ENV`, which a real kernel lacks, as the sandbox has no bind mounts.
 */
export function fenceVars(fence: Fence, platform: NodeJS.Platform): { set: Record<string, string> } {
  const tcp = platform === "darwin" ? fence.net?.tcp : undefined;
  const proxy = platform === "darwin" ? tcp && `http://127.0.0.1:${tcp.proxy}` : fence.net && `http://127.0.0.1:${PROXY_PORT}`;
  const tmp = platform === "darwin" && fence.agent ? fencedTmp(fence.agent) : undefined;
  return {
    set: {
      ...tcp ? { PI_HOST_CHAT_URL: `http://127.0.0.1:${tcp.chat}` } : {},
      ...proxy ? Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map(name => [name, proxy])) : {},
      // The chat proxy is a loopback port, which every client must reach straight: through the egress proxy it got "port <n> is closed"
      // and every board, wiki and message call of a Mac test agent failed on release-65797a7 (p525 Mac walk, 12-02). The profile still
      // refuses every other loopback port.
      ...proxy ? { NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1", NODE_USE_ENV_PROXY: "1" } : {},
      ...tmp ? { TMPDIR: `${realOf(tmp)}/` } : {},
      ...fence.vars ?? {},
      ...platform === "darwin" && fence.ledger ? { [LEDGER_ENV]: fence.ledger.file } : {},
    },
  };
}

/** The real path of `path`: the deepest folder on it that exists, resolved, with the rest after it. */
export function realOf(path: string): string {
  const rest: string[] = [];
  for (let head = path; ; head = dirname(head)) {
    try {
      return join(real(head), ...rest.reverse());
    } catch {
      if (dirname(head) === head) return path;
      rest.push(basename(head));
    }
  }
}

/** The error the system gives a write of `path` inside the fence, or undefined when the path is writable. */
export function refusal(fence: Fence, path: string, platform = process.platform): string | undefined {
  const target = realOf(resolve(path));
  const hidden = fence.hidden.some(root => inside(target, root));
  const writable = [...fence.writable, ...(fence.overlays ?? []).map(o => o.copy)];
  if (!hidden && fence.scratch && inside(target, fence.scratch.at)) return undefined;
  // Its own folders beside its agent folder, where pi-host's file tools write a path in its ~/scratch, /tmp or caches (`overlaid`).
  if (!hidden && [fence.scratch?.dir, fence.tmp?.dir, ...(fence.caches ?? []).map(c => c.dir)].some(dir => dir && inside(target, dir))) return undefined;
  if (!hidden && cached(fence, target) !== undefined) return undefined;
  if (!hidden && (!fence.readOnly.some(root => inside(target, root)) || writable.some(root => inside(target, root)))) return undefined;
  return platform === "darwin" ? `EPERM: operation not permitted, open '${path}'` : `EROFS: read-only file system, open '${path}'`;
}
