/**
 * The paths and argv of a test agent's fence (`test-fence.ts` has the why). This file imports only node's own modules and own-ledger.ts, so the apps/chat
 * release carries it too and runs a test agent's duty helpers under the same fence (apps/chat server/duty-run.ts).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { ownLedger, ownerLedgerPath } from "./own-ledger.ts";

/**
 * The ways out of a fenced command (`fence-net.ts`): the chat proxy for the chat server's port and the egress proxy. On Linux each is a
 * socket outside its network namespace; on macOS `tcp` names the loopback port of each, the only ones its profile lets it connect to.
 */
export interface FenceNet { chat: string; chatPort: number; proxy: string; tcp?: { chat: number; proxy: number } }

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
  /** The corrections ledger a driver named for the agent, shown in place of the owner's (`ledgerOf`). */
  ledger?: NamedLedger;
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
 * needs no install. Git tracks no file in any of them (`keptPath`).
 */
export interface Overlay { real: string; copy: string; keep?: string[] }

/** The pairs in an `agent.ref` value's `overlays`, or undefined when any pair is not two absolute paths. */
export function parseOverlays(value: unknown): Overlay[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pairs = value.map(pair => pair && typeof pair === "object" ? pair as Record<string, unknown> : {});
  const keeps = (keep: unknown): keep is string[] | undefined => keep === undefined || Array.isArray(keep) && keep.every(path => typeof path === "string");
  if (!pairs.every(pair => typeof pair.real === "string" && typeof pair.copy === "string" && isAbsolute(pair.real) && isAbsolute(pair.copy) && keeps(pair.keep))) return undefined;
  return pairs.map(pair => ({ real: pair.real as string, copy: pair.copy as string, ...(pair.keep as string[] | undefined)?.length ? { keep: [...pair.keep as string[]] } : {} }));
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
export function overlaid(fence: Pick<Fence, "overlays" | "scratch" | "writable">, path: string): string {
  for (const o of fence.overlays ?? []) {
    const target = realOf(path);
    if (inside(target, o.real) && !inKept(o, target)) return join(o.copy, relative(o.real, target));
  }
  return scratched(fence, path) ?? path;
}

/**
 * A test agent's own ~/scratch: `dir`, a folder in its agent folder, is shown at `at`, the real ~/scratch, so `mkdir -p ~/scratch/<job>` works
 * there as for a real job, as the app repo's rules ask. Its own thread folders and a home under ~/scratch are bound in again at their real
 * paths, so a job's end still deletes them, and no other agent's or job's folder and no checkout copy under ~/scratch shows. The archive of a
 * test agent removes its agent folder, `dir` with it. Before, a fenced `mkdir -p ~/scratch/<job>` failed with EROFS (p551).
 */
export interface PrivateScratch { at: string; dir: string }

/** The name of a test agent's own ~/scratch folder in its agent folder (`PrivateScratch`), which `ownedInOwnScratch` maps records to too. */
export const OWN_SCRATCH = ".scratch";

/** The path in the agent's own ~/scratch for `path` held by pi-host's own process, or undefined when `path` is outside it or bound as is. */
export function scratched(fence: Pick<Fence, "scratch" | "writable">, path: string): string | undefined {
  if (!fence.scratch) return undefined;
  const target = realOf(path);
  if (!inside(target, fence.scratch.at) || fence.writable.some(root => inside(target, root))) return undefined;
  return join(fence.scratch.dir, relative(fence.scratch.at, target));
}

/** Where one fenced process runs: its thread and conversation, its cwd, a kernel's session folder and its relay's socket folder. */
export interface FenceScope { thread?: string; conversation?: number; cwd?: string; sessionDir?: string; binds?: readonly string[] }

/** The variable that names the unit broker's socket inside the fence. */
export const UNITS_ENV = "PI_HOST_UNITS";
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
const UNIT_CLIENT = (): string => BIN("unit-client");
/** The first process of a fenced command with its own network: it forwards the chat port and the proxy port, then runs the command. */
const NET_INIT = (): string => BIN("net-init");
const SYSTEMD_RUN = "/usr/bin/systemd-run";
const SYSTEMCTL = "/usr/bin/systemctl";

/** Data roots outside his home, read-only like it. */
const DATA_ROOTS = ["/drive2/sieun"];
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
 * CI slot. The socket folders of /tmp are covered too (`TMP_SOCKET_DIRS`). /var/run is a link to /run.
 */
const RUN = "/run";
/**
 * Folders in /tmp whose sockets act for him or reach other agents: the Prime daemon's and its workers' (prime-agent-<uid>), tmux's, an ssh
 * agent's and the X and ICE servers'. A socket file in /tmp itself is covered too (`tmpSockets`).
 */
const TMP_SOCKET_DIRS = /^(prime-agent-|tmux-|ssh-|\.X11-unix$|\.ICE-unix$)/;
/** A checkout's file that holds secrets: a .env file other than an example, a dotenvx key file, or a *.secret file. */
const SECRET_FILE = /^(\.env(\..+)?|\.dev\.vars|.+\.secret)$/;
const EXAMPLE = /\.(example|sample|template)$/;
/** Variables that hold a credential or reach an agent or the bus. */
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH_SOCK/i;
const ALWAYS_UNSET = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS"];

const real = (path: string): string => realpathSync(path);
export const inside = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);
/** pi-host's folder of fence files in the runtime folder: the agents' sockets, the empty file and the files `WHOAMI` names. */
export const fenceDir = (): string =>
  process.platform === "linux" ? join(process.env.XDG_RUNTIME_DIR || tmpdir(), "pi-host-fence") : `/tmp/pi-host-fence-${process.getuid?.() ?? "user"}`;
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
export const whoami = (): string => join(fenceDir(), "whoami");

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
  if (secrets?.home !== home) return walkBehind(home);
  if (Date.now() - secrets.at >= SECRETS_FRESH_MS) void walkBehind(home);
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

/** The socket folders and sockets in /tmp, read at most once a minute. */
let tmpRead: { at: number; dirs: string[]; sockets: string[] } | undefined;
function tmpSockets(): { dirs: string[]; sockets: string[] } {
  if (tmpRead && Date.now() - tmpRead.at < 60_000) return tmpRead;
  const dirs: string[] = [];
  const sockets: string[] = [];
  let names: Dirent[] = [];
  try {
    names = readdirSync("/tmp", { withFileTypes: true });
  } catch {
    // No /tmp to read leaves nothing to cover.
  }
  for (const entry of names) {
    if (entry.isDirectory() && TMP_SOCKET_DIRS.test(entry.name)) dirs.push(join("/tmp", entry.name));
    else if (entry.isSocket()) sockets.push(join("/tmp", entry.name));
  }
  tmpRead = { at: Date.now(), dirs, sockets };
  return tmpRead;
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
export function fenceOf(agent: { agent?: string; dir: string; overlays?: readonly Overlay[]; corrections?: string }, scope: FenceScope = {}, home = homedir(), platform = process.platform, roots: readonly string[] = CHECKOUT_ROOTS): Fence {
  const overlays = overlaysOf(agent.overlays ?? [], home, platform, roots);
  const covered = platform === "linux" ? roots.filter(isDir).map(real) : [];
  const named = ledgerOf(agent, home, platform);
  const readOnly = [home, ...DATA_ROOTS].filter(existsSync).map(real);
  const scratch = scope.thread ? `${scope.thread}-${scope.conversation ?? 1}` : undefined;
  const made = [agent.dir, ...scratch ? [join(home, "scratch", scratch)] : []];
  for (const dir of made) mkdirSync(dir, { recursive: true });
  // A rig's data folder under a data root's scratch, which the job makes before it starts the rig, as its brief says.
  if (scratch) made.push(...DATA_ROOTS.map(root => join(root, "scratch", scratch)).filter(existsSync));
  const homeScratch = realOf(join(home, "scratch"));
  // On Linux its own ~/scratch (`PrivateScratch`), made before the fence as the folders above are.
  const own = platform === "linux" ? join(agent.dir, OWN_SCRATCH) : undefined;
  if (own) for (const dir of [homeScratch, own]) mkdirSync(dir, { recursive: true });
  const cwd = scope.cwd && realOf(resolve(scope.cwd));
  const writable = [
    ...made, ...CACHES.map(dir => join(home, dir)).filter(existsSync), ...scope.sessionDir && existsSync(scope.sessionDir) ? [scope.sessionDir] : [],
  ].map(real);
  if (cwd && existsSync(cwd) && inside(cwd, homeScratch) && cwd !== homeScratch) writable.push(cwd);
  const checkouts = checkoutsOf(home);
  // Each checkout's .cache, which holds its CI caches and the pm2 dev daemon's sockets.
  // By its real path: ~/Documents/Github/sieun-pi links to ~/src/sieun-pi on us-metal02, and bwrap failed to make the mount point under the
  // link, so no test agent's kernel started there on 12-02 (release-5b2e3f4). Each real folder once, as both names reach the same one.
  const caches = [...new Set(checkouts.flatMap(root => readdirSync(root).map(name => join(root, name, ".cache"))).filter(existsSync).map(real))];
  // The kept list can be a minute old, and a file gone since then is a mount point bwrap cannot make under the read-only home: at 15:04Z
  // 12-02 env-var.mjs's mkdtemp folder (.env-var-QJuK5f/.env.staging) failed two kernel starts that way.
  const shut = [...HIDDEN.map(path => join(home, path)).filter(existsSync).map(real), ...caches, ...repoSecrets(checkouts, home).filter(existsSync), ...named?.hidden ?? []];
  // A copy's own credential files, at the same place in it as in the real checkout, which its bind then carries to the real path.
  const hidden = [...shut, ...shut.flatMap(path => overlays.flatMap(o => inside(path, o.real) ? [join(o.copy, relative(o.real, path))] : [])).filter(existsSync)];
  const inTmp = platform === "linux" ? tmpSockets() : { dirs: [], sockets: [] };
  // On macOS a connect into his home, the Prime daemon's folder or pi-rlm's folder of kernel sockets is refused.
  const uid = process.getuid?.() ?? "user";
  const sockets = platform === "linux"
    ? [...inTmp.sockets, ...process.env.SSH_AUTH_SOCK ? [process.env.SSH_AUTH_SOCK] : []].filter(path => existsSync(path) && !inside(path, RUN)).map(real)
    : [home, `/tmp/pi-rlm-${uid}`, join(tmpdir(), `prime-agent-${uid}`)].filter(existsSync).map(real);
  const binds = [...scope.binds ?? []];
  for (const dir of binds) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const unset = [...new Set([...ALWAYS_UNSET, ...Object.keys(process.env).filter(name => SECRET_ENV.test(name))])];
  return {
    agent: agent.agent ?? basename(agent.dir), readOnly, writable: [...new Set(writable)], hidden: [...hidden, ...inTmp.dirs], sockets: [...new Set(sockets)], binds, unset,
    ...own ? { scratch: { at: real(homeScratch), dir: real(own) } } : {},
    ...overlays.length ? { overlays } : {},
    ...covered.length ? { covered } : {},
    ...named ? { ledger: named.ledger } : {},
  };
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
    const o = { real: real(pair.real), copy: real(pair.copy), ...pair.keep?.length ? { keep: pair.keep.map(path => keptPath(real(pair.real), path)) } : {} };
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
  const end = argv.indexOf("--");
  const dir = join(fenceDir(), "args");
  const options = [...argv.slice(1, end), ...inside(dir, RUN) ? [] : ["--tmpfs", dir]];
  const text = options.map(arg => `${arg}\0`).join("");
  const file = join(dir, createHash("sha256").update(text).digest("hex").slice(0, 32));
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const part = `${file}.${process.pid}`;
    writeFileSync(part, text, { mode: 0o600 });
    renameSync(part, file);
  }
  return ["/usr/bin/python3", "-I", "-c", LAUNCH, bwrapLink(), file, ...argv.slice(end)];
}

/** The argv prefix a fenced command runs under. A box with no such tool throws, so a test agent's kernel fails to start instead. */
export function fenceArgv(fence: Fence, platform = process.platform): string[] {
  if (platform === "linux") {
    if (!existsSync(BWRAP)) throw new Error(`This agent's commands run under bwrap, and ${BWRAP} is missing.`);
    const empty = fenceFile("empty", "");
    const net = fence.net;
    const proxy = `http://127.0.0.1:${PROXY_PORT}`;
    return [
      BWRAP, "--dev-bind", "/", "/",
      ...fence.readOnly.flatMap(path => ["--ro-bind", path, path]),
      ...fence.writable.flatMap(path => ["--bind", path, path]),
      ...fence.hidden.flatMap(path => isDir(path) ? ["--tmpfs", path] : ["--ro-bind", empty, path]),
      // The named corrections file at each path of the owner's ledger.
      ...fence.ledger ? [...fence.ledger.at.flatMap(path => ["--ro-bind", fence.ledger!.file, path]), "--setenv", LEDGER_ENV, fence.ledger.file] : [],
      ...fence.sockets.flatMap(path => ["--ro-bind", empty, path]),
      ...(existsSync(SSH_CONFIG_D) ? ["--tmpfs", SSH_CONFIG_D] : []),
      "--tmpfs", RUN,
      ...fence.binds.flatMap(path => ["--bind", path, path]),
      // The copy at the real checkout's path, with the copy's hidden files bound above (`fenceOf`). Its own process table, so no
      // /proc/<pid>/cwd of a process outside opens the real checkout.
      ...(fence.overlays ?? []).flatMap(o => ["--bind", o.copy, o.real]),
      ...fence.overlays?.length ? ["--unshare-pid", "--proc", "/proc"] : [],
      // Each kept path of the real checkout over the copy's, read-only, and the hidden files in it hidden again, which its bind uncovered.
      ...(fence.overlays ?? []).flatMap(o => (o.keep ?? []).map(path => join(o.real, path)).flatMap(path => [
        "--ro-bind", path, path, ...fence.hidden.filter(file => inside(file, path)).flatMap(file => isDir(file) ? ["--tmpfs", file] : ["--ro-bind", empty, file]),
      ])),
      // Each copy's own path empty and read-only, so no listing or inode search there finds the copy; its writes go through the real path.
      // The mount table still names the copy as the source of the real path's mount (p551).
      ...(fence.overlays ?? []).filter(o => !fence.covered?.some(root => inside(o.copy, root))).flatMap(o => ["--tmpfs", o.copy, "--remount-ro", o.copy]),
      // Each checkout copy root empty and closed to writes, the copy under it with it; bwrap binds a copy from the tree outside, so the
      // order leaves its bind at the real path in place.
      ...(fence.covered ?? []).flatMap(root => ["--perms", "0555", "--tmpfs", root]),
      // Its own ~/scratch over the real one, then its thread folders and home there again at their real paths, with any hidden file in them
      // hidden again, and its own folder's path empty and closed. bwrap binds each source from the tree outside, so the order holds.
      ...fence.scratch ? [
        "--bind", fence.scratch.dir, fence.scratch.at,
        ...fence.writable.filter(path => inside(path, fence.scratch!.at)).flatMap(path => [
          "--bind", path, path, ...fence.hidden.filter(file => inside(file, path)).flatMap(file => isDir(file) ? ["--tmpfs", file] : ["--ro-bind", empty, file]),
        ]),
        "--perms", "0555", "--tmpfs", fence.scratch.dir,
      ] : [],
      ...fence.agent ? ["--ro-bind", fenceFile(join("id", fence.agent.replace(/[^\w.-]/g, "_")), fence.agent), whoami()] : [],
      ...fence.units ? ["--ro-bind", fence.units, fence.units, "--ro-bind", UNIT_CLIENT(), SYSTEMD_RUN, "--ro-bind", UNIT_CLIENT(), SYSTEMCTL, "--setenv", UNITS_ENV, fence.units] : [],
      ...net ? ["--unshare-net", "--ro-bind", net.chat, net.chat, "--ro-bind", net.proxy, net.proxy] : [],
      ...net ? ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].flatMap(name => ["--setenv", name, proxy]) : [],
      ...net ? ["--setenv", "NO_PROXY", "127.0.0.1,localhost,::1", "--setenv", "no_proxy", "127.0.0.1,localhost,::1", "--setenv", "NODE_USE_ENV_PROXY", "1"] : [],
      ...fence.unset.flatMap(name => ["--unsetenv", name]),
      "--",
      ...net ? [NET_INIT(), net.chat, String(net.chatPort), net.proxy, String(PROXY_PORT), "--"] : [],
    ];
  }
  if (platform === "darwin") {
    if (!existsSync(SANDBOX_EXEC)) throw new Error(`This agent's commands run under sandbox-exec, and ${SANDBOX_EXEC} is missing.`);
    if (fence.overlays?.length) throw new Error("A checkout copy at a real checkout's path is not available on macOS; it needs bwrap on Linux.");
    const tcp = fence.net?.tcp;
    const proxy = tcp && `http://127.0.0.1:${tcp.proxy}`;
    const tmp = tcp && fence.agent ? fencedTmp(fence.agent) : undefined;
    if (tmp) mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const vars = tcp ? [`PI_HOST_CHAT_URL=http://127.0.0.1:${tcp.chat}`, ...["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map(name => `${name}=${proxy}`),
      // The chat proxy is a loopback port, which every client must reach straight: through the egress proxy it got "port <n> is closed"
      // and every board, wiki and message call of a Mac test agent failed on release-65797a7 (p525 Mac walk, 12-02). The profile still
      // refuses every other loopback port.
      "NO_PROXY=127.0.0.1,localhost,::1", "no_proxy=127.0.0.1,localhost,::1", "NODE_USE_ENV_PROXY=1", ...tmp ? [`TMPDIR=${realOf(tmp)}/`] : []] : [];
    return ["/usr/bin/env", ...fence.unset.flatMap(name => ["-u", name]), ...vars, ...fence.ledger ? [`${LEDGER_ENV}=${fence.ledger.file}`] : [], SANDBOX_EXEC, "-p", sandboxProfile(fence)];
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
  return [
    "(version 1)(allow default)",
    `(deny file-write* ${paths(fence.readOnly)})`,
    fence.writable.length ? `(allow file-write* ${paths(fence.writable)})` : "",
    fence.hidden.length ? `(deny file-read* file-write* ${paths(fence.hidden)})` : "",
    fence.sockets.length ? `(deny network-outbound ${paths(fence.sockets)})` : "",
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

/** The variables a fenced command's caller sets: the broker's socket, which bwrap sets again inside. */
export const fenceEnv = (fence: Fence): Record<string, string> => (fence.units ? { [UNITS_ENV]: fence.units } : {});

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
  if (!hidden && (!fence.readOnly.some(root => inside(target, root)) || writable.some(root => inside(target, root)))) return undefined;
  return platform === "darwin" ? `EPERM: operation not permitted, open '${path}'` : `EROFS: read-only file system, open '${path}'`;
}
