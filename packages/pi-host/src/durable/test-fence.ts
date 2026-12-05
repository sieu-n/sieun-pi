/**
 * A walk's test agent (`AgentRef.test`) cannot change anything of his outside its own folders, nor act as him. Each kernel of its threads
 * (work, comm, job and subagent), each command of its `bash` tool and each unit it starts runs in a mount namespace (bwrap on Linux,
 * sandbox-exec on macOS) where:
 * 1. his home and data roots are read-only, except its agent folder, its scratch folder `~/scratch/<thread>-<conversation>`, a home under
 *    ~/scratch, its kernel's session folder and the caches in `CACHES`; /tmp stays writable; on Linux ~/scratch is its own (`PrivateScratch`);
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
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { err, FileError, ok, type Result } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { AgentRef } from "./agent-profile.ts";
import { CHAT_URL_ENV, DEFAULT_CHAT_URL } from "./chat-app.ts";
import { type Fence, fenceBin, fenceCommand, type FenceScope, inside, ledgerShown, overlaid, realOf, refusal, secretsReady, setupFence } from "./fence.ts";
import { fenceNet } from "./fence-net.ts";
import { absentAt, fenceKeep } from "./fence.ts";
import { UNIT_TAG_DIR } from "./owner-tag.ts";
import { RUNTIME_DIR } from "../../../pi-rlm/src/core/python.ts";
import { brokerSocket, unitBroker } from "./fence-units.ts";

export { type Fence, fenceArgv, fenceCommand, fenceOf, type FenceScope, refusal } from "./fence.ts";

fenceBin(resolve(import.meta.dirname, "fence-bin"));
// The code a fenced kernel runs from this release, which stays readable where the release folder reads as absent (fence.ts `Absent`):
// pi-rlm's Python package, its relay and its skills, sieun-rules' kernel guard and shims, the prime-shutdown.py check they run, and the
// PATH shims of owner-tag.ts.
fenceKeep([...["python/src", "relay", "skills"].map(path => join(dirname(RUNTIME_DIR), path)), resolve(import.meta.dirname, "../../../sieun-rules/src"),
  resolve(import.meta.dirname, "../../../../legacy/prime/rules"), UNIT_TAG_DIR]);

/**
 * The fence of a test agent's threads for one scope, with its unit broker and its own network on Linux; undefined for any other thread.
 * `chatUrl` is the chat server the scope's kernel or command calls, whose port the fence forwards to the chat proxy.
 */
export async function testFence(agent: Pick<AgentRef, "agent" | "dir" | "test" | "overlays" | "corrections" | "refuseHosts" | "harnessGlobal"> | undefined, scope: FenceScope & { chatUrl?: string } = {}, home = homedir(), platform = process.platform): Promise<Fence | undefined> {
  if (!agent?.test) return undefined;
  await secretsReady(home);
  const fence = setupFence(agent, scope, home, platform);
  const chat = new URL(scope.chatUrl ?? (process.env[CHAT_URL_ENV] || DEFAULT_CHAT_URL));
  // One network namespace for the agent's kernels, bash calls and units on Linux, which lives as long as its folder.
  const net = await fenceNet(agent.agent, Number(chat.port || 80), "pi-host", platform, agent.refuseHosts, agent.dir);
  if (platform !== "linux") return { ...fence, net };
  // A unit the agent starts runs under the same fence, its broker and network included. Its scope's cwd is the thread's home, never a
  // path the caller names: fenceOf binds a cwd under ~/scratch writable, and a unit's --working-directory there wrote into another job's
  // folder (p590). The unit's starter changes to the caller's folder inside the fence (fence-units.ts `STARTER`).
  const at = scope.home ?? scope.cwd;
  const units = await unitBroker(agent.agent, unitScope => ({ ...setupFence(agent, { ...unitScope, ...at ? { home: at, cwd: at } : {} }, home, platform), units: brokerSocket(agent.agent), net }));
  return { ...fence, units, net };
}

/**
 * A test agent's tool environment: each command runs under the fence, a file change inside it fails, and a hidden file reads as refused.
 * The file tools run in pi-host's own process, outside the fence, so each path inside an overlaid checkout goes to its copy (`overlaid`).
 */
export class FencedEnv extends NodeExecutionEnv {
  private readonly fence: Fence;

  constructor(options: ConstructorParameters<typeof NodeExecutionEnv>[0], fence: Fence) {
    super(options);
    this.fence = fence;
  }

  /** The path the tool reads or writes: the copy's for a path in an overlaid checkout, its own folder's for one in its ~/scratch, else as given. */
  private at(path: string): string {
    const ledger = this.fence.ledger && ledgerShown(this.fence, resolve(this.cwd, path));
    if (ledger) return ledger;
    return this.fence.overlays?.length || this.fence.scratch || this.fence.tmp ? overlaid(this.fence, resolve(this.cwd, path)) : path;
  }

  /** A path in a tree that reads as absent (fence.ts `absentAt`), by the path the agent named, answered as a missing file. */
  private missing(path: string): Result<never, FileError> | undefined {
    if (!absentAt(this.fence, resolve(this.cwd, path))) return undefined;
    return err(new FileError("not_found", `ENOENT: no such file or directory, open '${path}'`, path));
  }

  private refused(...paths: string[]): Result<never, FileError> | undefined {
    for (const path of paths) {
      const gone = this.missing(path);
      if (gone) return gone;
      const message = refusal(this.fence, resolve(this.cwd, this.at(path)));
      if (message) return err(new FileError("permission_denied", message, path));
    }
    return undefined;
  }

  /** A read of a hidden credential or thread file, which the `read` tool makes in pi-host's own process, outside the fence. */
  private hiddenRead(path: string): Result<never, FileError> | undefined {
    const gone = this.missing(path);
    if (gone) return gone;
    const target = realOf(resolve(this.cwd, this.at(path)));
    if (!this.fence.hidden.some(root => inside(target, root))) return undefined;
    return err(new FileError("permission_denied", `EACCES: permission denied, open '${path}'`, path));
  }

  override exec(...[command, options, context]: Parameters<NodeExecutionEnv["exec"]>): ReturnType<NodeExecutionEnv["exec"]> {
    const argv = typeof command === "string" ? ["/bin/bash", "-c", command] : command;
    return super.exec([...fenceCommand(this.fence), ...argv], options, context);
  }

  override async readTextFile(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.readTextFile(this.at(path), context);
  }

  override async readTextLines(...[path, options, context]: Parameters<NodeExecutionEnv["readTextLines"]>) {
    return this.hiddenRead(path) ?? super.readTextLines(this.at(path), options, context);
  }

  override async readBinaryFile(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.readBinaryFile(this.at(path), context);
  }

  override async openTextLineReader(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.openTextLineReader(this.at(path), context);
  }

  override async openBinaryReader(...[path, options, context]: Parameters<NodeExecutionEnv["openBinaryReader"]>) {
    return this.hiddenRead(path) ?? super.openBinaryReader(this.at(path), options, context);
  }

  override async listDir(path: string, context: Context) {
    const hidden = this.hiddenRead(path);
    if (hidden) return hidden;
    const listed = await super.listDir(this.at(path), context);
    return listed.ok ? { ...listed, value: listed.value.filter(info => !absentAt(this.fence, join(resolve(this.cwd, path), info.name))) } : listed;
  }

  override async openDirReader(path: string, context: Context) {
    return this.hiddenRead(path) ?? super.openDirReader(this.at(path), context);
  }

  override async writeFile(path: string, content: string | Uint8Array, context: Context) {
    return this.refused(path) ?? super.writeFile(this.at(path), content, context);
  }

  override async appendFile(path: string, content: string | Uint8Array, context: Context) {
    return this.refused(path) ?? super.appendFile(this.at(path), content, context);
  }

  override async truncateFile(path: string, size: number, context: Context) {
    return this.refused(path) ?? super.truncateFile(this.at(path), size, context);
  }

  override async renameFile(source: string, destination: string, context: Context) {
    return this.refused(source, destination) ?? super.renameFile(this.at(source), this.at(destination), context);
  }

  override async createDir(path: string, options: { recursive?: boolean } | undefined, context: Context) {
    return this.refused(path) ?? super.createDir(this.at(path), options, context);
  }

  override async remove(path: string, options: { recursive?: boolean; force?: boolean } | undefined, context: Context) {
    return this.refused(path) ?? super.remove(this.at(path), options, context);
  }

  override async fileInfo(path: string, context: Context) {
    return this.missing(path) ?? super.fileInfo(this.at(path), context);
  }

  override async exists(path: string, context: Context) {
    return absentAt(this.fence, resolve(this.cwd, path)) ? ok<boolean, FileError>(false) : super.exists(this.at(path), context);
  }

  override async flushFile(path: string, context: Context) {
    return super.flushFile(this.at(path), context);
  }
}
