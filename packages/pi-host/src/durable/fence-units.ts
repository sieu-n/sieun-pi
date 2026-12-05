/**
 * A test agent's units on Linux. Its fence (`test-fence.ts`) covers the user bus and systemd's private socket, so no fenced command can
 * reach the user manager, and binds `fence-bin/unit-client` over /usr/bin/systemd-run and /usr/bin/systemctl. The client sends its
 * arguments, environment and cwd to this broker over the agent's socket, `$XDG_RUNTIME_DIR/svc/units/<agent key>.sock`, and the broker:
 * 1. starts a service with the real systemd-run, its command under the fence of the caller's thread and conversation, marked with
 *    SVC_OWNER=<agent key> and described by its own command. Only the options in `RUN_OPEN` and the properties in `PROPS` pass, each
 *    answered as systemd-run answers an unknown one otherwise. A property that names a path (`STARTER_PROPS`) never reaches systemd, which
 *    would open it in its own mount namespace: a step inside the fence (`STARTER`) opens it in the agent's view, then runs the command;
 * 2. answers a --scope, --pty or --pipe run, which systemd would run outside the caller's namespace or wire to its terminal, with the
 *    command alone, which the client then runs itself inside the fence (so `heavy` runs its command with no memory box);
 * 3. runs systemctl's stop, kill, restart and start only on units marked with the agent, and its reads (status, is-active, show, cat) on any.
 * On 12-02 a test agent started `release-apps-chat.mjs` in a unit, which systemd ran outside the fence; only a missing commit stopped it.
 * On 12-05 a unit's `-p StandardOutput=file:<path>` wrote a file outside the fence and `-p EnvironmentFile=<path>` read one into the
 * command's environment, and a `--working-directory` under ~/scratch bound that real folder writable into the unit's fence, since its
 * fence took the caller's cwd as its scope (p590). The unit's fence now takes no path from the caller.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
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
/** Options that leave the user manager or the fence: another host or machine, the system manager, another user or root. */
const RUN_REFUSED = new Set(["-H", "--host", "-M", "--machine", "--system", "--uid", "--gid", "--root-directory", "-R", "--same-root-dir",
  "--path-property", "--socket-property", "-S", "--shell"]);
/** Options that make systemd run the command outside the caller's namespace or wire it to the caller's terminal. */
const RUN_LOCAL = new Set(["--scope", "-t", "--pty", "-T", "--pty-late", "-P", "--pipe"]);
/** Every other option systemd-run 259 knows, which passes; any option in none of these sets is answered as systemd-run answers an unknown one. */
const RUN_OPEN = new Set([...RUN_VALUE, ...RUN_LOCAL, "-h", "--help", "--version", "--no-ask-password", "--user", "--slice-inherit", "--no-block",
  "-r", "--remain-after-exit", "--wait", "--send-sighup", "-d", "--same-dir", "-q", "--quiet", "-v", "--verbose", "-G", "--collect",
  "--ignore-failure", "--no-pager", "--on-timezone-change", "--on-clock-change"].filter(flag => !RUN_REFUSED.has(flag)));

/**
 * Service properties a caller sets as they are. None names a path, a command, another unit to start or the manager's own environment:
 * ExecStartPre and the like run a command outside the fence, LoadCredential, BindPaths, RootDirectory, PIDFile and the *Directory ones open
 * or make paths in the manager's namespace, Wants, Requires, BindsTo and OnFailure start other units, and PassEnvironment copies the
 * manager's variables. StandardOutput, StandardError and StandardInput pass with a value that names no file.
 */
const PROPS = new Set(["Type", "ExitType", "Restart", "RestartSec", "RestartSteps", "RestartMaxDelaySec", "RestartMode", "RemainAfterExit",
  "SuccessExitStatus", "RestartPreventExitStatus", "RestartForceExitStatus", "TimeoutSec", "TimeoutStartSec", "TimeoutStopSec", "TimeoutAbortSec",
  "RuntimeMaxSec", "RuntimeRandomizedExtraSec", "WatchdogSec", "KillMode", "KillSignal", "RestartKillSignal", "FinalKillSignal", "WatchdogSignal",
  "SendSIGKILL", "SendSIGHUP", "Nice", "OOMScoreAdjust", "OOMPolicy", "IOSchedulingClass", "IOSchedulingPriority", "CPUSchedulingPolicy",
  "CPUSchedulingPriority", "CPUAffinity", "Environment", "UnsetEnvironment", "Description", "CollectMode", "After", "Before", "MemoryMax",
  "MemoryHigh", "MemoryLow", "MemoryMin", "MemorySwapMax", "MemoryZSwapMax", "MemoryAccounting", "CPUQuota", "CPUQuotaPeriodSec", "CPUWeight",
  "StartupCPUWeight", "CPUAccounting", "IOWeight", "StartupIOWeight", "IOAccounting", "TasksMax", "TasksAccounting", "AllowedCPUs",
  "AllowedMemoryNodes", "ManagedOOMSwap", "ManagedOOMMemoryPressure", "ManagedOOMMemoryPressureLimit", "ManagedOOMPreference", "LimitCPU",
  "LimitFSIZE", "LimitDATA", "LimitSTACK", "LimitCORE", "LimitRSS", "LimitNOFILE", "LimitAS", "LimitNPROC", "LimitMEMLOCK", "LimitLOCKS",
  "LimitSIGPENDING", "LimitMSGQUEUE", "LimitNICE", "LimitRTPRIO", "LimitRTTIME", "UMask", "SyslogIdentifier", "SyslogLevel", "SyslogFacility",
  "SyslogLevelPrefix", "LogLevelMax", "LogRateLimitIntervalSec", "LogRateLimitBurst", "LogExtraFields", "TimerSlackNSec", "NotifyAccess",
  "IgnoreSIGPIPE", "StartLimitIntervalSec", "StartLimitBurst", "StandardInputText", "StandardInputData", "NoNewPrivileges", "KeyringMode"]);
/** Timer properties a caller sets with --timer-property: each only says when the service runs. */
const TIMER_PROPS = new Set(["OnActiveSec", "OnBootSec", "OnStartupSec", "OnUnitActiveSec", "OnUnitInactiveSec", "OnCalendar", "OnClockChange",
  "OnTimezoneChange", "AccuracySec", "RandomizedDelaySec", "FixedRandomDelay", "Persistent", "WakeSystem", "RemainAfterElapse"]);
/** The values of StandardOutput, StandardError and StandardInput that name a file, which the starter opens inside the fence. */
const FILE_OUT = /^(file|append|truncate):(.*)$/s;

/**
 * The first step of a unit with a path property, run by python3 inside the fence: it loads each environment file, opens standard input,
 * output and error and changes to the working directory as systemd would, each in the agent's own view, then runs the command. Its words
 * before `--` say what to do: `env=[-]<path>`, `0=<path>`, `1=<file|append|truncate>:<path>`, `2=` the same or `&1`, and `cwd=[-]<path>`.
 * A failure prints systemd's own line for it and exits with systemd's exit status, such as 209/STDOUT.
 */
const STARTER = String.raw`import os, sys
a = sys.argv[1:]
n = a.index("--")
spec, cmd = a[:n], a[n + 1:]
def fail(text, code):
    sys.stderr.write(text + "\n")
    sys.exit(code)
def why(e):
    return os.strerror(e.errno) if e.errno else str(e)
def put(fd, at):
    if fd != at:
        os.dup2(fd, at)
        os.close(fd)
MODES = {"file": os.O_WRONLY | os.O_CREAT, "append": os.O_WRONLY | os.O_CREAT | os.O_APPEND, "truncate": os.O_WRONLY | os.O_CREAT | os.O_TRUNC}
for word in spec:
    key, _, value = word.partition("=")
    optional = key in ("env", "cwd") and value.startswith("-")
    path = value[1:] if optional else value
    if key == "env":
        try:
            text = open(path, encoding="utf-8", errors="surrogateescape").read()
        except OSError as e:
            if optional:
                continue
            fail("Failed to load environment files: " + why(e), 1)
        for line in text.replace("\\\n", "").splitlines():
            line = line.strip()
            if not line or line[0] in "#;" or "=" not in line:
                continue
            name, _, val = line.partition("=")
            val = val.strip()
            if len(val) > 1 and val[0] == val[-1] and val[0] in "'\"":
                val = val[1:-1]
            os.environ[name.strip()] = val
    elif key == "0":
        try:
            put(os.open(path, os.O_RDONLY), 0)
        except OSError as e:
            fail("Failed to set up standard input: " + why(e), 208)
    elif key in ("1", "2"):
        if value == "&1":
            os.dup2(1, 2)
            continue
        mode, _, path = value.partition(":")
        try:
            put(os.open(path, MODES[mode], 0o666), int(key))
        except OSError as e:
            fail(*(("Failed to set up standard output: " + why(e), 209) if key == "1" else ("Failed to set up standard error output: " + why(e), 222)))
    elif key == "cwd":
        if path == "~":
            path = os.path.expanduser("~")
        try:
            os.chdir(path)
        except OSError as e:
            if not optional:
                fail("Changing to the requested working directory failed: " + why(e), 200)
try:
    os.execvp(cmd[0], cmd)
except OSError as e:
    fail("Failed to execute " + cmd[0] + ": " + why(e), 203)
`;
const PYTHON = "/usr/bin/python3";

/** systemctl's options that take a value as the next word. */
const CTL_VALUE = new Set(["-p", "--property", "-n", "--lines", "-s", "--signal", "-o", "--output", "-t", "--type", "--state", "--kill-whom", "--what"]);
const CTL_REFUSED = new Set(["-H", "--host", "-M", "--machine", "--system", "--global", "--root", "--image"]);
const CTL_CHANGE = new Set(["stop", "kill", "restart", "start", "try-restart", "reload-or-restart", "reset-failed"]);
const CTL_READ = new Set(["status", "is-active", "is-failed", "show", "cat"]);

export interface Request { args: string[]; env: Record<string, string>; cwd: string }
export type Answer = { code: number; stdout: string; stderr: string } | { local: string[]; cwd: string };

/** One option word with its value: `--unit=x`, `--unit x`, `-u x`, `-ux`. */
interface Word { flag: string; value?: string; words: string[] }

/** What a unit's starter does inside the fence (`STARTER`), in systemd's order: environment files, standard input, output and error, then cwd. */
interface Starter { env: string[]; stdin?: string; stdout?: string; stderr?: string; cwd?: string }

/** A systemd-run line that passes: the options for the real systemd-run, the command, and what the starter does before the command. */
interface Run { options: Word[]; command: string[]; local: boolean; workdir?: string; starter: Starter }

const failed = (text: string): Answer => ({ code: 1, stdout: "", stderr: `${text}\n` });
const notAbsolute = (path: string, dot = ""): Answer => failed(`Failed to start transient service unit: Path ${path} is not absolute${dot}`);

/**
 * The options before the command, the command and the starter's work, or systemd-run's own answer to a line it would refuse. `cwd` is the
 * caller's, against which --working-directory and --same-dir resolve as systemd-run resolves them.
 */
function parseRun(args: readonly string[], cwd: string): Run | Answer {
  const options: Word[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      i++;
      break;
    }
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const flag = eq < 0 ? arg : arg.slice(0, eq);
      if (eq < 0 && RUN_VALUE.has(flag)) {
        options.push({ flag, value: args[i + 1], words: [arg, args[i + 1] ?? ""] });
        i++;
      } else options.push({ flag, ...eq < 0 ? {} : { value: arg.slice(eq + 1) }, words: [arg] });
    } else {
      // A cluster of short options such as -dqG, where a value letter takes the rest of the word or the next word.
      for (let k = 1; k < arg.length; k++) {
        const letter = arg[k]!;
        if (RUN_SHORT_VALUE.has(letter)) {
          const rest = arg.slice(k + 1);
          const value = rest || args[++i];
          options.push({ flag: `-${letter}`, value, words: [`-${letter}`, value ?? ""] });
          break;
        }
        options.push({ flag: `-${letter}`, words: [`-${letter}`] });
      }
    }
  }
  const command = args.slice(i);
  const kept: Word[] = [];
  const stdio = new Map<string, string>();
  const starter: Starter = { env: [] };
  let local = false;
  let workdir: string | undefined;
  for (const option of options) {
    if (RUN_REFUSED.has(option.flag)) return refuse("systemd-run", `${option.flag} is not open to this agent`);
    if (!RUN_OPEN.has(option.flag)) return failed(`systemd-run: ${option.flag.startsWith("--") ? `unrecognized option '${option.flag}'` : `invalid option -- '${option.flag.slice(1)}'`}`);
    if (RUN_LOCAL.has(option.flag)) local = true;
    if (option.flag === "--working-directory") {
      workdir = resolve(cwd, option.value ?? "");
      continue;
    }
    if (option.flag === "-d" || option.flag === "--same-dir") {
      workdir = cwd;
      continue;
    }
    if (option.flag === "--timer-property") {
      const name = (option.value ?? "").split("=")[0]!;
      if (!TIMER_PROPS.has(name)) return failed(`Unknown assignment: ${option.value}`);
    }
    if (option.flag === "-p" || option.flag === "--property") {
      const value = option.value ?? "";
      const eq = value.indexOf("=");
      if (eq < 0) return failed(`Not an assignment: ${value}`);
      const name = value.slice(0, eq);
      const setting = value.slice(eq + 1);
      if (name === "StandardOutput" || name === "StandardError" || name === "StandardInput") {
        const file = FILE_OUT.exec(setting);
        if (file && !isAbsolute(file[2]!)) return notAbsolute(file[2]!);
        if (name === "StandardInput" && file && file[1] !== "file") return failed(`Failed to start transient service unit: Invalid ${name} setting: ${setting}`);
        stdio.set(name, setting);
        continue;
      }
      if (name === "EnvironmentFile") {
        const path = setting.replace(/^-/, "");
        if (!setting) starter.env = [];
        else if (!isAbsolute(path)) return notAbsolute(path, ".");
        else starter.env.push(setting);
        continue;
      }
      if (name === "WorkingDirectory") {
        const path = setting.replace(/^-/, "");
        if (path !== "~" && !isAbsolute(path)) return failed("Failed to start transient service unit: WorkingDirectory= expects an absolute path or '~'");
        workdir = setting;
        continue;
      }
      if (!PROPS.has(name)) return failed(`Unknown assignment: ${value}`);
    }
    kept.push(option);
  }
  if (!command.length) return refuse("systemd-run", "systemd-run needs a command");
  // StandardError's default, inherit, writes where StandardOutput does, as does the same file named twice.
  const out = stdio.get("StandardOutput");
  const err = stdio.get("StandardError");
  const inFile = (setting: string | undefined): boolean => !!setting && FILE_OUT.test(setting);
  if (inFile(out)) starter.stdout = out;
  if (inFile(err)) starter.stderr = err === out ? "&1" : err;
  else if (inFile(out) && (err === undefined || err === "inherit")) starter.stderr = "&1";
  const input = stdio.get("StandardInput");
  if (inFile(input)) starter.stdin = FILE_OUT.exec(input!)![2];
  for (const [name, setting] of stdio) {
    if (!inFile(setting) && !(name === "StandardError" && starter.stderr === "&1")) kept.push({ flag: "--property", value: `${name}=${setting}`, words: [`--property=${name}=${setting}`] });
  }
  if (workdir !== undefined) starter.cwd = workdir;
  return { options: kept, command, local, ...workdir === undefined ? {} : { workdir }, starter };
}

/** The argv that runs the starter before the command, or none when the unit names no path. */
function starterArgv(s: Starter): string[] {
  const words = [...s.env.map(path => `env=${path}`), ...s.stdin ? [`0=${s.stdin}`] : [], ...s.stdout ? [`1=${s.stdout}`] : [],
    ...s.stderr ? [`2=${s.stderr}`] : [], ...s.cwd === undefined ? [] : [`cwd=${s.cwd}`]];
  return words.length ? [PYTHON, "-I", "-c", STARTER, ...words, "--"] : [];
}

/** The thread and conversation a fenced caller runs in, from its owner tags (`owner-tag.ts`); never a path of the caller's, as its fence binds its scope's cwd (p590). */
function scopeOf(env: Record<string, string>): FenceScope {
  const thread = /^([0-9a-f-]{36})@/.exec(env.LC_PRIME_SESSION ?? "")?.[1];
  const job = /:(?:\d+\/)*(\d+)$/.exec(env.LC_PRIME_JOB ?? "")?.[1];
  return { ...thread ? { thread } : {}, ...job ? { conversation: Number(job) } : {} };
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
  const parsed = parseRun(request.args, request.cwd);
  if (!("command" in parsed)) return parsed;
  if (parsed.local) {
    const at = parsed.workdir?.replace(/^-/, "");
    return { local: parsed.command, cwd: at === "~" ? request.env.HOME ?? request.cwd : at ?? request.cwd };
  }
  const fence = fenceFor(scopeOf(request.env));
  const options = parsed.options.filter(option => option.flag !== "--user").flatMap(option => option.words);
  // Its own command as the description, which `systemctl status` shows in place of the launcher's line (p551).
  const described = parsed.options.some(option => option.flag === "--description" || (/^(-p|--property)$/.test(option.flag) && /^\s*Description=/i.test(option.value ?? "")));
  const argv = ["--user", ...boundOptions(), ...options, ...described ? [] : [`--description=${parsed.command.join(" ")}`], `--setenv=${AGENT_ENV}=${agentKey(agent)}`, "--",
    ...fenceCommand(fence, "linux"), ...starterArgv(parsed.starter), ...parsed.command];
  return run(SYSTEMD_RUN, argv, { cwd: tmpdir(), env: managerEnv(request.env, fence) });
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
  const answer = await run(SYSTEMCTL, ["--user", ...words], { cwd: tmpdir(), env: managerEnv(request.env, fenceFor(scopeOf(request.env))) });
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
