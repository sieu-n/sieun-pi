/**
 * A test agent's units on Linux. Its fence (`test-fence.ts`) covers the user bus and systemd's private socket, so no fenced command can
 * reach the user manager, and binds `fence-bin/unit-client` over /usr/bin/systemd-run and /usr/bin/systemctl. The client sends its
 * arguments, environment and cwd to this broker over the agent's socket, `$XDG_RUNTIME_DIR/svc/units/<agent key>.sock`, and the broker:
 * 1. starts a service with the real systemd-run, its command under the fence of the caller's thread and conversation, marked with
 *    SVC_OWNER=<agent key> and described by its own command; a property that runs a command outside ExecStart (ExecStartPre and the like), another host or machine, and
 *    path and socket units are refused;
 * 2. answers a --scope, --pty or --pipe run, which systemd would run outside the caller's namespace or wire to its terminal, with the
 *    command alone, which the client then runs itself inside the fence (so `heavy` runs its command with no memory box);
 * 3. runs systemctl's stop, kill, restart and start only on units marked with the agent, and its reads (status, is-active, show, cat) on any.
 * On 12-02 a test agent started `release-apps-chat.mjs` in a unit, which systemd ran outside the fence; only a missing commit stopped it.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { agentKey, fenceCommand, fenceDir, type Fence, type FenceScope } from "./fence.ts";
import { boundOptions } from "./unit-bind.ts";

const SYSTEMD_RUN = "/usr/bin/systemd-run";
const SYSTEMCTL = "/usr/bin/systemctl";
/** The variable each unit of a test agent carries, by which systemctl knows the agent's own units. */
/** The variable that marks a unit as an agent's, by its key (`agentKey`): `systemctl cat` and `show` print it, so it names no fence or agent. */
export const AGENT_ENV = "SVC_OWNER";

/** systemd-run's options that take a value as the next word (systemd 259). */
const RUN_VALUE = new Set(["-H", "--host", "-M", "--machine", "-u", "--unit", "-p", "--property", "--description", "--slice", "--expand-environment",
  "--service-type", "--uid", "--gid", "--nice", "--working-directory", "--root-directory", "-E", "--setenv", "--json", "--job-mode", "--background",
  "--path-property", "--socket-property", "--on-active", "--on-boot", "--on-startup", "--on-unit-active", "--on-unit-inactive", "--on-calendar",
  "--timer-property"]);
const RUN_SHORT_VALUE = new Set(["H", "M", "u", "p", "E"]);
/** Options that leave the user manager or the fence: another host or machine, the system manager, another user. */
const RUN_REFUSED = new Set(["-H", "--host", "-M", "--machine", "--system", "--uid", "--gid", "--path-property", "--socket-property", "-S", "--shell"]);
/** Options that make systemd run the command outside the caller's namespace or wire it to the caller's terminal. */
const RUN_LOCAL = new Set(["--scope", "-t", "--pty", "-T", "--pty-late", "-P", "--pipe"]);

/** systemctl's options that take a value as the next word. */
const CTL_VALUE = new Set(["-p", "--property", "-n", "--lines", "-s", "--signal", "-o", "--output", "-t", "--type", "--state", "--kill-whom", "--what"]);
const CTL_REFUSED = new Set(["-H", "--host", "-M", "--machine", "--system", "--global", "--root", "--image"]);
const CTL_CHANGE = new Set(["stop", "kill", "restart", "start", "try-restart", "reload-or-restart", "reset-failed"]);
const CTL_READ = new Set(["status", "is-active", "is-failed", "show", "cat"]);

export interface Request { args: string[]; env: Record<string, string>; cwd: string }
export type Answer = { code: number; stdout: string; stderr: string } | { local: string[]; cwd: string };

/** One option word with its value: `--unit=x`, `--unit x`, `-u x`, `-ux`. */
interface Word { flag: string; value?: string; words: string[] }

/** The options before the command and the command, or a reason the line is refused. */
function parseRun(args: readonly string[]): { options: Word[]; command: string[]; local: boolean; workdir?: string; sameDir: boolean } | string {
  const options: Word[] = [];
  let i = 0;
  let local = false;
  let workdir: string | undefined;
  let sameDir = false;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    let word: Word;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq < 0 ? arg : arg.slice(0, eq);
      if (eq < 0 && RUN_VALUE.has(flag)) {
        word = { flag, value: args[i + 1], words: [arg, args[i + 1] ?? ""] };
        i++;
      } else word = { flag, ...eq < 0 ? {} : { value: arg.slice(eq + 1) }, words: [arg] };
      options.push(word);
    } else {
      // A cluster of short options such as -dqG, where a value letter takes the rest of the word or the next word.
      for (let k = 1; k < arg.length; k++) {
        const letter = arg[k]!;
        if (RUN_SHORT_VALUE.has(letter)) {
          const rest = arg.slice(k + 1);
          const value = rest || args[++i];
          word = { flag: `-${letter}`, value, words: [`-${letter}`, value ?? ""] };
          options.push(word);
          break;
        }
        options.push({ flag: `-${letter}`, words: [`-${letter}`] });
      }
    }
  }
  const command = args.slice(i);
  for (const option of options) {
    if (RUN_REFUSED.has(option.flag)) return `${option.flag} is not open to this agent`;
    if (RUN_LOCAL.has(option.flag)) local = true;
    if ((option.flag === "-p" || option.flag === "--property") && /^\s*Exec/i.test(option.value ?? "")) return `the property ${option.value} runs a command outside this agent's sandbox`;
    if (option.flag === "--working-directory") workdir = option.value;
    if (option.flag === "-d" || option.flag === "--same-dir") sameDir = true;
  }
  if (!command.length) return "systemd-run needs a command";
  return { options, command, local, ...workdir ? { workdir } : {}, sameDir };
}

/** The thread and conversation a fenced caller runs in, from its owner tags (`owner-tag.ts`). */
function scopeOf(env: Record<string, string>, cwd: string): FenceScope {
  const thread = /^([0-9a-f-]{36})@/.exec(env.LC_PRIME_SESSION ?? "")?.[1];
  const job = /:(?:\d+\/)*(\d+)$/.exec(env.LC_PRIME_JOB ?? "")?.[1];
  return { ...thread ? { thread } : {}, ...job ? { conversation: Number(job) } : {}, cwd };
}

const unitName = (name: string): string => (/\.(service|scope|timer|socket|path|target|slice|mount)$/.test(name) ? name : `${name}.service`);

/** Whether `unit` is a transient unit the agent started through this broker. */
function ownUnit(unit: string, agent: string): boolean {
  const file = join(process.env.XDG_RUNTIME_DIR ?? "", "systemd", "transient", unitName(unit));
  try {
    return readFileSync(file, "utf8").split("\n").some(line => line.startsWith("Environment=") && line.includes(`${AGENT_ENV}=${agentKey(agent)}`));
  } catch {
    return false;
  }
}

/** The environment systemd-run and systemctl run with: the caller's, less the fence's unset names, with the bus of pi-host's manager. */
function managerEnv(env: Record<string, string>, fence: Fence): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!fence.unset.includes(name) && typeof value === "string") out[name] = value;
  for (const name of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[name]) out[name] = process.env[name];
  return out;
}

const run = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Answer> =>
  new Promise(done => {
    execFile(file, args, { ...options, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1) : 0;
      done({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

const refuse = (command: string, why: string): Answer => ({ code: 1, stdout: "", stderr: `${command}: refused: ${why}.\n` });

/** Answers one systemd-run line of a fenced caller of `agent`. */
export async function brokerRun(request: Request, agent: string, fenceFor: (scope: FenceScope) => Fence): Promise<Answer> {
  const parsed = parseRun(request.args);
  if (typeof parsed === "string") return refuse("systemd-run", parsed);
  const cwd = parsed.workdir ? resolve(request.cwd, parsed.workdir) : request.cwd;
  if (parsed.local) return { local: parsed.command, cwd };
  const fence = fenceFor(scopeOf(request.env, cwd));
  const options = parsed.options.filter(option => option.flag !== "--user").flatMap(option => option.words);
  // Its own command as the description, which `systemctl status` shows in place of the launcher's line (p551).
  const described = parsed.options.some(option => option.flag === "--description" || (/^(-p|--property)$/.test(option.flag) && /^\s*Description=/i.test(option.value ?? "")));
  const argv = ["--user", ...boundOptions(), ...options, ...described ? [] : [`--description=${parsed.command.join(" ")}`], `--setenv=${AGENT_ENV}=${agentKey(agent)}`, "--", ...fenceCommand(fence, "linux"), ...parsed.command];
  return run(SYSTEMD_RUN, argv, { cwd: existsSync(request.cwd) ? request.cwd : tmpdir(), env: managerEnv(request.env, fence) });
}

/** Answers one systemctl line of a fenced caller of `agent`. */
export async function brokerCtl(request: Request, agent: string, fenceFor: (scope: FenceScope) => Fence): Promise<Answer> {
  const args = request.args;
  const words: string[] = [];
  let verb: string | undefined;
  const units: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const flag = arg.startsWith("--") ? arg.split("=")[0]! : arg;
    if (CTL_REFUSED.has(flag)) return refuse("systemctl", `${flag} is not open to this agent`);
    if (arg === "--user") continue;
    words.push(arg);
    if (arg.startsWith("-")) {
      if (CTL_VALUE.has(arg) && i + 1 < args.length) words.push(args[++i]!);
      continue;
    }
    if (verb === undefined) verb = arg;
    else units.push(arg);
  }
  if (!verb) return refuse("systemctl", "name a verb and the units");
  if (CTL_CHANGE.has(verb)) {
    const other = units.find(unit => !ownUnit(unit, agent));
    if (!units.length || other) return refuse("systemctl", `${other ?? "a unit"} is not a unit this agent started`);
  } else if (!CTL_READ.has(verb)) return refuse("systemctl", `${verb} is open only as ${[...CTL_CHANGE, ...CTL_READ].join(", ")}`);
  const answer = await run(SYSTEMCTL, ["--user", ...words], { cwd: tmpdir(), env: managerEnv(request.env, fenceFor(scopeOf(request.env, request.cwd))) });
  return "stdout" in answer && (verb === "status" || verb === "show") ? { ...answer, stdout: withoutHostPids(answer.stdout) } : answer;
}

/**
 * `systemctl status` or `show` text without the host's pids of a unit, which has a process table of its own, so no pid of them is in the
 * agent's /proc: the Main PID line and the CGroup tree of status, and show's pid properties (p551).
 */
export function withoutHostPids(text: string): string {
  const out: string[] = [];
  let tree = false;
  for (const line of text.split("\n")) {
    if (/^\s*Main PID:/.test(line) || /^(MainPID|ExecMainPID|ControlPID)=/.test(line)) continue;
    if (/^\s*CGroup:/.test(line)) {
      tree = true;
      continue;
    }
    if (tree && /^\s+[│├└]/.test(line)) continue;
    tree = false;
    out.push(line);
  }
  return out.join("\n");
}

const read = (request: IncomingMessage): Promise<string> =>
  new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
    request.on("error", fail);
  });

function parseRequest(text: string): Request {
  const value = JSON.parse(text) as Partial<Request>;
  if (!Array.isArray(value.args) || !value.args.every(arg => typeof arg === "string")) throw new Error("args must be a list of strings");
  if (typeof value.cwd !== "string") throw new Error("cwd must be a path");
  const env = value.env && typeof value.env === "object" ? Object.fromEntries(Object.entries(value.env).filter(([, v]) => typeof v === "string")) as Record<string, string> : {};
  return { args: value.args, env, cwd: value.cwd };
}

const brokers = new Map<string, Promise<string>>();

/** Where `agent`'s unit broker listens. */
export const brokerSocket = (agent: string): string => join(fenceDir(), "units", `${agentKey(agent)}.sock`);

/** The socket of `agent`'s unit broker, started on first use in this pi-host process. */
export function unitBroker(agent: string, fenceFor: (scope: FenceScope) => Fence): Promise<string> {
  const known = brokers.get(agent);
  if (known) return known;
  const path = brokerSocket(agent);
  const started = new Promise<string>((done, fail) => {
    mkdirSync(join(path, ".."), { recursive: true });
    if (existsSync(path)) unlinkSync(path);
    const server = createServer(async (request, response) => {
      try {
        const body = parseRequest(await read(request));
        const answer = request.url === "/run" ? await brokerRun(body, agent, fenceFor)
          : request.url === "/ctl" ? await brokerCtl(body, agent, fenceFor)
          : refuse("systemd", `no route ${request.url}`);
        response.end(JSON.stringify(answer));
      } catch (error) {
        response.end(JSON.stringify(refuse("systemd", error instanceof Error ? error.message : String(error))));
      }
    });
    // A `systemd-run --wait` holds its request for as long as its unit runs.
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.timeout = 0;
    server.unref();
    server.once("error", fail);
    server.listen(path, () => done(path));
  });
  brokers.set(agent, started);
  started.catch(() => brokers.delete(agent));
  return started;
}
