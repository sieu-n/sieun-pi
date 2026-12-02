/**
 * A walk's test agent (`AgentRef.test`) leaves every real checkout as it was. Each kernel of its threads (work, comm, job and subagent) and
 * each command of its `bash` tool runs in a mount namespace where the real checkouts and the agents' folders are read-only binds (bwrap on
 * Linux, sandbox-exec on macOS), so a write or a `git commit` there fails with the system's own error whatever program makes it. Its
 * `write` and `edit` tools run in pi-host's own process and get the same answer from `refusal`. Its own agent folder, a home under
 * ~/scratch or /tmp, ~/work, /tmp and ~/scratch stay writable; a home inside a real checkout is read-only like the rest of it.
 *
 * On 12-01 a test agent whose home was the auto-sns-agent checkout committed 706bb1d668 to dev/sieun, and at 23:45 KST two test agents of
 * a blind set left their scratch fixture for that checkout and wrote 3 files and 9 edits in 62 s
 * (~/work/p477-common-designer/handoff/evidence/set8-real-checkout/).
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { err, FileError, type Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentRef } from "./agent-profile.ts";

export interface Fence {
  readOnly: readonly string[];
  writable: readonly string[];
}

/** The fence's argv joined by newlines, for the unit-tag `systemd-run` shim: a service unit starts outside the namespace. */
export const FENCE_ENV = "PI_HOST_FENCE";

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/**
 * In bwrap's user namespace a root-owned file reads as owned by nobody, and OpenSSH 10.2 then stops at
 * /etc/ssh/ssh_config.d/20-systemd-ssh-proxy.conf with "Bad owner or permissions" (us-metal02, 12-01), so the folder is an empty tmpfs.
 */
const SSH_CONFIG_D = "/etc/ssh/ssh_config.d";

const real = (path: string): string => realpathSync(path);

/**
 * The fence of a test agent's threads, from the home pi-host runs under; undefined for any other thread. It makes the agent's folder first,
 * because a folder made after the fence sits read-only under the agents' folder for as long as the fence lives. Before, the first kernel
 * start made the folder (`testGlobalHarnessDir`) after building its fence, so that kernel (thread 66f08f46, 12-01) and a write tool call
 * that came before any kernel (thread 49fccf61, 12-02, working-memory.md) got EROFS in the agent's own folder.
 */
export function testFence(agent: Pick<AgentRef, "dir" | "test"> | undefined, home = homedir()): Fence | undefined {
  if (!agent?.test) return undefined;
  const readOnly = [join(home, "Documents", "Github"), join(home, "src"), join(home, ".pi", "agent", "agents")].filter(existsSync).map(real);
  mkdirSync(agent.dir, { recursive: true });
  return { readOnly, writable: [real(agent.dir)] };
}

/** The argv prefix a fenced command runs under. A box with no such tool throws, so a test agent's kernel fails to start instead. */
export function fenceArgv(fence: Fence, platform = process.platform): string[] {
  if (platform === "linux") {
    if (!existsSync(BWRAP)) throw new Error(`A test agent's commands run under bwrap to keep real checkouts read-only, and ${BWRAP} is missing.`);
    return [
      BWRAP, "--dev-bind", "/", "/",
      ...fence.readOnly.flatMap(path => ["--ro-bind", path, path]),
      ...fence.writable.flatMap(path => ["--bind", path, path]),
      ...(existsSync(SSH_CONFIG_D) ? ["--tmpfs", SSH_CONFIG_D] : []),
      "--",
    ];
  }
  if (platform === "darwin") {
    if (!existsSync(SANDBOX_EXEC)) throw new Error(`A test agent's commands run under sandbox-exec to keep real checkouts read-only, and ${SANDBOX_EXEC} is missing.`);
    const paths = (list: readonly string[]) => list.map(path => `(subpath ${JSON.stringify(path)})`).join(" ");
    const profile = `(version 1)(allow default)(deny file-write* ${paths(fence.readOnly)})${fence.writable.length ? `(allow file-write* ${paths(fence.writable)})` : ""}`;
    return [SANDBOX_EXEC, "-p", profile];
  }
  throw new Error(`A test agent's commands need a read-only fence, and pi-host has none for ${platform}.`);
}

export const fenceEnv = (fence: Fence): Record<string, string> => ({ [FENCE_ENV]: fenceArgv(fence).join("\n") });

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
  const inside = (root: string) => target === root || target.startsWith(root + sep);
  if (!fence.readOnly.some(inside) || fence.writable.some(inside)) return undefined;
  return platform === "darwin" ? `EPERM: operation not permitted, open '${path}'` : `EROFS: read-only file system, open '${path}'`;
}

/** A test agent's tool environment: each command runs under the fence, and a file change inside it fails. */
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

  override exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    const argv = typeof command === "string" ? ["/bin/bash", "-c", command] : command;
    return super.exec([...fenceArgv(this.fence), ...argv], options, context);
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
