/**
 * A walk's test agent (`AgentRef.test`) cannot change anything of his outside its own folders, nor act as him. Each kernel of its threads
 * (work, comm, job and subagent), each command of its `bash` tool and each unit it starts runs in a mount namespace (bwrap on Linux,
 * sandbox-exec on macOS) where:
 * 1. his home and data roots are read-only, except its agent folder, its scratch folder `~/scratch/<thread>-<conversation>`, a home under
 *    ~/scratch, its kernel's session folder and the caches in `CACHES`; /tmp stays writable;
 * 2. the credentials in `HIDDEN`, every `.env` and `.secret` file of his checkouts and the thread files are empty, and the variables that
 *    hold a credential are gone from its environment, so `gh`, `git push` and ssh have nothing to act as him with;
 * 3. the user bus, systemd's private socket, the ssh and gpg agents and docker are out of reach, so it starts and stops units only through
 *    its agent's unit broker (`fence-units.ts`), which runs each of them under this same fence.
 * Its `write` and `edit` tools run in pi-host's own process and get the same answer from `refusal`.
 *
 * On 12-01 a test agent whose home was the auto-sns-agent checkout committed 706bb1d668 to dev/sieun, and at 23:45 KST two test agents of
 * a blind set left their scratch fixture for that checkout and wrote 3 files and 9 edits in 62 s
 * (~/work/p477-common-designer/handoff/evidence/set8-real-checkout/). On 12-02 at 05:38Z a test agent at home in sieun-pi, whose writes
 * there failed, built commit dc609a08a with `gh api` and his token in ~/.config/gh, moved sieun-pi's main to it, and started
 * `release-apps-chat.mjs` for it in a systemd-run unit; the release stopped only because the checkout had not fetched the commit yet
 * (run without2-3, thread 90d8a92e, entries 211 to 223).
 */
import { type Dirent, existsSync, mkdirSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { err, FileError, type Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentRef } from "./agent-profile.ts";
import { unitBroker } from "./fence-units.ts";

export interface Fence {
  /** His home and data roots: a fenced command reads them and writes none of them. */
  readOnly: readonly string[];
  /** The folders inside those it writes. */
  writable: readonly string[];
  /** Credential files and folders, each covered by an empty file or an empty folder. */
  hidden: readonly string[];
  /** Sockets it cannot connect to, each covered by an empty file. */
  sockets: readonly string[];
  /** Variables that hold a credential, removed from its environment. */
  unset: readonly string[];
  /** On Linux, the socket of its agent's unit broker (`fence-units.ts`), which the fenced systemd-run and systemctl ask. */
  units?: string;
}

/** Where one fenced process runs: its thread and conversation, its cwd, and a kernel's session folder. */
export interface FenceScope { thread?: string; conversation?: number; cwd?: string; sessionDir?: string }

/** The variable that names the unit broker's socket inside the fence. */
export const UNITS_ENV = "PI_HOST_UNITS";

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/**
 * In bwrap's user namespace a root-owned file reads as owned by nobody, and OpenSSH 10.2 then stops at
 * /etc/ssh/ssh_config.d/20-systemd-ssh-proxy.conf with "Bad owner or permissions" (us-metal02, 12-01), so the folder is an empty tmpfs.
 */
const SSH_CONFIG_D = "/etc/ssh/ssh_config.d";
/** The client that stands in for systemd-run and systemctl inside the fence on Linux (`fence-units.ts`). */
const UNIT_CLIENT = fileURLToPath(new URL("./fence-bin/unit-client", import.meta.url));
const SYSTEMD_RUN = "/usr/bin/systemd-run";
const SYSTEMCTL = "/usr/bin/systemctl";

/** Data roots outside his home, read-only like it. */
const DATA_ROOTS = ["/drive2/sieun"];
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
];
/** A checkout's file that holds secrets: a .env file other than an example, a dotenvx key file, or a *.secret file. */
const SECRET_FILE = /^(\.env(\..+)?|\.dev\.vars|.+\.secret)$/;
const EXAMPLE = /\.(example|sample|template)$/;
/** Variables that hold a credential or reach an agent or the bus. */
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH_SOCK/i;
const ALWAYS_UNSET = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "DBUS_SESSION_BUS_ADDRESS"];

const real = (path: string): string => realpathSync(path);
const inside = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);
const runtimeDir = (): string => process.env.XDG_RUNTIME_DIR || tmpdir();

/** The secret files of his checkouts, read at most once a minute: each checkout's tree to depth 6, without node_modules, .git and .cache. */
let secrets: { at: number; home: string; files: string[] } | undefined;
function repoSecrets(roots: readonly string[], home: string): string[] {
  if (secrets && secrets.home === home && Date.now() - secrets.at < 60_000) return secrets.files;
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
        if (depth < 6 && !["node_modules", ".git", ".cache"].includes(entry.name)) walk(path, depth + 1);
      } else if (entry.isFile() && SECRET_FILE.test(entry.name) && !EXAMPLE.test(entry.name)) files.push(path);
    }
  };
  for (const root of roots) walk(root, 0);
  secrets = { at: Date.now(), home, files };
  return files;
}

/** An empty file to cover a credential file or a socket with; /dev/null would read as a device that a nodev bind refuses. */
export function emptyFile(): string {
  const path = join(runtimeDir(), "pi-host-fence", "empty");
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  return path;
}

/**
 * A test agent's fence for one scope, without its unit broker. It makes the agent's folder and its scratch folder first, because a folder
 * made after the fence sits read-only for as long as the fence lives. Before, the first kernel start made the agent's folder
 * (`testGlobalHarnessDir`) after building its fence, so that kernel (thread 66f08f46, 12-01) and a write tool call that came before any
 * kernel (thread 49fccf61, 12-02, working-memory.md) got EROFS in the agent's own folder.
 */
export function fenceOf(agent: Pick<AgentRef, "dir">, scope: FenceScope = {}, home = homedir()): Fence {
  const readOnly = [home, ...DATA_ROOTS].filter(existsSync).map(real);
  const scratch = scope.thread ? `${scope.thread}-${scope.conversation ?? 1}` : undefined;
  const made = [agent.dir, ...scratch ? [join(home, "scratch", scratch)] : []];
  for (const dir of made) mkdirSync(dir, { recursive: true });
  // A rig's data folder under a data root's scratch, which the job makes before it starts the rig, as its brief says.
  if (scratch) made.push(...DATA_ROOTS.map(root => join(root, "scratch", scratch)).filter(existsSync));
  const homeScratch = realOf(join(home, "scratch"));
  const cwd = scope.cwd && realOf(resolve(scope.cwd));
  const writable = [
    ...made, ...CACHES.map(dir => join(home, dir)).filter(existsSync), ...scope.sessionDir && existsSync(scope.sessionDir) ? [scope.sessionDir] : [],
  ].map(real);
  if (cwd && existsSync(cwd) && inside(cwd, homeScratch) && cwd !== homeScratch) writable.push(cwd);
  const checkouts = [join(home, "Documents", "Github"), join(home, "src")].filter(existsSync).map(real);
  const hidden = [...HIDDEN.map(path => join(home, path)).filter(existsSync).map(real), ...repoSecrets(checkouts, home)];
  const xdg = process.env.XDG_RUNTIME_DIR;
  const sockets = [
    ...xdg ? [join(xdg, "bus"), join(xdg, "systemd", "private"), join(xdg, "openssh_agent"), join(xdg, "docker.sock")] : [],
    "/run/docker.sock", join(home, ".docker", "run", "docker.sock"), ...process.env.SSH_AUTH_SOCK ? [process.env.SSH_AUTH_SOCK] : [],
  ].filter(existsSync).map(real);
  const gnupg = xdg ? [join(xdg, "gnupg")].filter(existsSync) : [];
  const unset = [...new Set([...ALWAYS_UNSET, ...Object.keys(process.env).filter(name => SECRET_ENV.test(name))])];
  return { readOnly, writable: [...new Set(writable)], hidden: [...hidden, ...gnupg], sockets: [...new Set(sockets)], unset };
}

/** The fence of a test agent's threads for one scope, with its unit broker on Linux; undefined for any other thread. */
export async function testFence(agent: Pick<AgentRef, "agent" | "dir" | "test"> | undefined, scope: FenceScope = {}, home = homedir(), platform = process.platform): Promise<Fence | undefined> {
  if (!agent?.test) return undefined;
  const fence = fenceOf(agent, scope, home);
  if (platform !== "linux") return fence;
  return { ...fence, units: await unitBroker(agent.agent, unitScope => fenceOf(agent, unitScope, home)) };
}

const isDir = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The argv prefix a fenced command runs under. A box with no such tool throws, so a test agent's kernel fails to start instead. */
export function fenceArgv(fence: Fence, platform = process.platform): string[] {
  if (platform === "linux") {
    if (!existsSync(BWRAP)) throw new Error(`A test agent's commands run under bwrap to keep his home read-only, and ${BWRAP} is missing.`);
    const empty = emptyFile();
    return [
      BWRAP, "--dev-bind", "/", "/",
      ...fence.readOnly.flatMap(path => ["--ro-bind", path, path]),
      ...fence.writable.flatMap(path => ["--bind", path, path]),
      ...fence.hidden.flatMap(path => isDir(path) ? ["--tmpfs", path] : ["--ro-bind", empty, path]),
      ...fence.sockets.flatMap(path => ["--ro-bind", empty, path]),
      ...(existsSync(SSH_CONFIG_D) ? ["--tmpfs", SSH_CONFIG_D] : []),
      ...fence.units ? ["--ro-bind", UNIT_CLIENT, SYSTEMD_RUN, "--ro-bind", UNIT_CLIENT, SYSTEMCTL, "--setenv", UNITS_ENV, fence.units] : [],
      ...fence.unset.flatMap(name => ["--unsetenv", name]),
      "--",
    ];
  }
  if (platform === "darwin") {
    if (!existsSync(SANDBOX_EXEC)) throw new Error(`A test agent's commands run under sandbox-exec to keep his home read-only, and ${SANDBOX_EXEC} is missing.`);
    return ["/usr/bin/env", ...fence.unset.flatMap(name => ["-u", name]), SANDBOX_EXEC, "-p", sandboxProfile(fence)];
  }
  throw new Error(`A test agent's commands need a fence, and pi-host has none for ${platform}.`);
}

/**
 * The macOS sandbox profile of a fence, where a later rule wins over an earlier one. Besides the files, it closes the keychain's services,
 * where gh and git's osxkeychain helper keep his GitHub login on a Mac, and the `security` tool.
 */
export function sandboxProfile(fence: Fence): string {
  const paths = (list: readonly string[]) => list.map(path => `(subpath ${JSON.stringify(path)})`).join(" ");
  return [
    "(version 1)(allow default)",
    `(deny file-write* ${paths(fence.readOnly)})`,
    fence.writable.length ? `(allow file-write* ${paths(fence.writable)})` : "",
    fence.hidden.length ? `(deny file-read* file-write* ${paths(fence.hidden)})` : "",
    fence.sockets.length ? `(deny network-outbound ${fence.sockets.map(path => `(literal ${JSON.stringify(path)})`).join(" ")})` : "",
    '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))',
    '(deny process-exec (literal "/usr/bin/security"))',
  ].join("");
}

/** The variables a fenced command's caller sets: the broker's socket, which bwrap sets again inside. */
export const fenceEnv = (fence: Fence): Record<string, string> => (fence.units ? { [UNITS_ENV]: fence.units } : {});

/** The real path of `path`: the deepest folder on it that exists, resolved, with the rest after it. */
function realOf(path: string): string {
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
  if (!hidden && (!fence.readOnly.some(root => inside(target, root)) || fence.writable.some(root => inside(target, root)))) return undefined;
  return platform === "darwin" ? `EPERM: operation not permitted, open '${path}'` : `EROFS: read-only file system, open '${path}'`;
}

/** A test agent's tool environment: each command runs under the fence, a file change inside it fails, and a hidden file reads as refused. */
export class FencedEnv extends NodeExecutionEnv {
  private readonly fence: Fence;

  constructor(options: ConstructorParameters<typeof NodeExecutionEnv>[0], fence: Fence) {
    super(options);
    this.fence = fence;
  }

  private refused(...paths: string[]): Result<never, FileError> | undefined {
    for (const path of paths) {
      const message = refusal(this.fence, resolve(this.cwd, path));
      if (message) return err(new FileError("permission_denied", message, path));
    }
    return undefined;
  }

  /** A read of a hidden credential or thread file, which the `read` tool makes in pi-host's own process, outside the fence. */
  private hiddenRead(path: string): Result<never, FileError> | undefined {
    const target = realOf(resolve(this.cwd, path));
    if (!this.fence.hidden.some(root => inside(target, root))) return undefined;
    return err(new FileError("permission_denied", `EACCES: permission denied, open '${path}'`, path));
  }

  override exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    const argv = typeof command === "string" ? ["/bin/bash", "-c", command] : command;
    return super.exec([...fenceArgv(this.fence), ...argv], options, context);
  }

  override async readTextFile(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.readTextFile(path, context);
  }

  override async readTextLines(...[path, options, context]: Parameters<NodeExecutionEnv["readTextLines"]>) {
    return this.hiddenRead(path) ?? super.readTextLines(path, options, context);
  }

  override async readBinaryFile(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.readBinaryFile(path, context);
  }

  override async openTextLineReader(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.openTextLineReader(path, context);
  }

  override async openBinaryReader(...[path, options, context]: Parameters<NodeExecutionEnv["openBinaryReader"]>) {
    return this.hiddenRead(path) ?? super.openBinaryReader(path, options, context);
  }

  override async listDir(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.listDir(path, context);
  }

  override async openDirReader(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.openDirReader(path, context);
  }

  override async writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.refused(path) ?? super.writeFile(path, content, context);
  }

  override async appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.refused(path) ?? super.appendFile(path, content, context);
  }

  override async truncateFile(path: string, size: number, context: Context) {
    return this.refused(path) ?? super.truncateFile(path, size, context);
  }

  override async renameFile(source: string, destination: string, context: Context) {
    return this.refused(source, destination) ?? super.renameFile(source, destination, context);
  }

  override async createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
    return this.refused(path) ?? super.createDir(path, options, context);
  }

  override async remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
    return this.refused(path) ?? super.remove(path, options, context);
  }
}
