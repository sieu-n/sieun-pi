#!/usr/bin/env node
/**
 * Installs one commit of pi-host on this box, on Linux as the systemd user unit pi-host.service and on macOS as the launchd job com.sieun.pi-host.
 *
 *   node scripts/install-pi-host-box.mjs [--ref origin/main] [--chat-url <url>] [--prepare-only] [--no-restart]
 *   node scripts/install-pi-host-box.mjs --ref <commit> --checks-only
 *
 * 1. It exports the commit to ~/.local/share/pi-host/release-<sha7>, with its own node_modules in the root, packages,
 *    legacy/prime/user-history, utils/http1-fetch and, on Linux, apps/chat, and runs utils/http1-fetch/entries.test.mjs on it. apps/chat's are for
 *    the test files that start the chat app, such as reach-refusal.test.ts, which failed on release-c069088 with no sharp to import.
 *    A folder whose dependencies and package-lock.json match the current release, the sieun-pi runtime or the live apps/chat release
 *    reuses that node_modules as hard links (Linux) or clones (APFS); any other folder gets `npm ci --ignore-scripts`.
 * 2. It boots the release on a temp socket with temp session, data and durable dirs, and asks `durable_threads` there. When the box runs
 *    pi-host-relay, it also starts the release's relay with the node of the relay's unit or plist, on 127.0.0.1 scratch ports in front of that
 *    temp socket, and asks `/v1/health`. It then has the release build a prompt for each thread kind (`promptBootCheck`). Any of the three
 *    failing leaves `current` and both services as they were. The first two wait while the staged process moves (`waitWhileMoving`), so a
 *    loaded box waits longer and a stuck or exited one fails early.
 * 3. It writes the unit or plist, points `current` at the release and restarts the service a few seconds later from a detached process, so
 *    a pi-host thread that runs this command can still answer before its host restarts. Durable threads resume after the restart.
 * 4. On Linux it starts the release's tests in a unit of their own, pi-host-tests-<sha7>-<time>: the pi-host test files that reach a file
 *    changed since the release before (scripts/pi-host-release-tests.mjs). They stop no install. Their log is <release>/test-reds.log and
 *    their reds are in <release>/test-reds.json, and the command's answer names the unit and both files under `tests`.
 *
 * --checks-only exports the commit, runs those tests there and removes the export. It takes any commit of this checkout, pushed or not,
 * changes nothing that is live, and exits 1 when the commit broke a test file, with the file and the commit that last changed it.
 *
 * When `current` already points at the commit's release, the unit or plist it would write is the one on disk and the live socket answers
 * `durable_threads`, the install changes nothing and restarts nothing. On macOS, where no apps/chat runs, PI_HOST_CHAT_URL defaults to the
 * agent relay's chat proxy on 127.0.0.1 (`chatProxyPort` in ~/.config/pi-host-relay/relay.json, 7792 when unset).
 *
 * The service runs `node --import tsx pi-host/src/main.ts` from current/packages with Prime's agent dir ~/.prime/agent, the sessions in
 * ~/.prime/agent/pi-sessions and the durable threads in ~/.prime/agent/pi-host/durable, as pi-host.service on us-metal02 does. Rollback is
 * the same command with an older --ref, or pointing `current` back at the last release and restarting the service.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createConnection, createServer } from "node:net";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { changedTestsCheck, startTestsAfter } from "./pi-host-release-tests.mjs";
import { http1FetchCheck } from "./release-checks.mjs";
import { newest, prune } from "./release-prune.mjs";

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** utils/http1-fetch holds the undici that each service imports first (utils/http1-fetch/http1-fetch.mjs); a commit before it has none. */
// apps/chat only on Linux: its node_modules serve the release's test stage, and macOS runs no tests.
const DEP_DIRS = [".", "packages", "legacy/prime/user-history", "utils/http1-fetch", ...(process.platform === "linux" ? ["apps/chat"] : [])];
const LABEL = "com.sieun.pi-host";
const UNIT = "pi-host.service";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "NODE_PATH"].includes(key)));

/** The role in apps/chat's agents store (`roles` on each GET /api/agents row) whose one holder's work thread installs pi-host. */
const INSTALLER_ROLE = "platform";
const NOT_INSTALLER = "install-pi-host-box: only agent factory's work thread installs pi-host. Push your commit and send its sha to your parent.";

/**
 * The work thread of the one agent whose row in GET <chatUrl>/api/agents holds the platform role. On Linux the chat is apps/chat on :5184,
 * and on macOS a thread's PI_HOST_CHAT_URL is the agent relay's chat proxy, which forwards to us-metal02's apps/chat. Throws with the
 * reason when the chat does not answer or when no agent or more than one holds the role.
 */
export async function installerThread(chatUrl, get = fetch) {
  const url = new URL("/api/agents", chatUrl);
  let rows;
  try {
    const response = await get(url);
    if (!response.ok) throw new Error(`status ${response.status}`);
    rows = await response.json();
  } catch (error) {
    throw new Error(`GET ${url} failed: ${error.cause?.message ?? error.message}`);
  }
  if (!Array.isArray(rows)) throw new Error(`GET ${url} answered no list of agents`);
  const holders = rows.filter(row => Array.isArray(row?.roles) && row.roles.includes(INSTALLER_ROLE));
  if (holders.length === 0) throw new Error(`no agent holds the ${INSTALLER_ROLE} role in GET ${url}`);
  if (holders.length > 1) throw new Error(`${holders.length} agents hold the ${INSTALLER_ROLE} role in GET ${url}: ${holders.map(row => row.id).join(", ")}`);
  const [holder] = holders;
  if (typeof holder.thread !== "string" || !holder.thread) throw new Error(`${holder.id} holds the ${INSTALLER_ROLE} role but its row in GET ${url} names no work thread`);
  return holder.thread;
}

/**
 * Why `vars` may not install, or undefined when they may. pi-host tags each thread's kernels and `bash` calls with
 * LC_PRIME_SESSION=<thread>@<host> and PI_HOST_THREAD, and a job's also with LC_PRIME_JOB and its own PI_HOST_CONVERSATION
 * (packages/pi-host/src/durable/owner-tag.ts, rlm.ts). A Prime chat's kernel carries its own LC_PRIME_SESSION. A job refuses at once. A
 * tagged thread installs only when it is the work thread `lookup` returns, and refuses with the reason when the lookup throws. A check wake
 * of the work thread, which apps/chat runs, carries the thread tag alone, and the owner's terminal carries none, so it installs with no lookup.
 */
export async function installRefusal(vars, lookup) {
  if (vars.LC_PRIME_JOB || (vars.PI_HOST_CONVERSATION ?? "1") !== "1") return NOT_INSTALLER;
  const threads = [vars.LC_PRIME_SESSION?.split("@")[0], vars.PI_HOST_THREAD].filter(Boolean);
  if (!threads.length) return undefined;
  let installer;
  try {
    installer = await lookup();
  } catch (error) {
    return `${NOT_INSTALLER} The installer lookup failed: ${error.message}`;
  }
  return threads.every(thread => thread === installer) ? undefined : NOT_INSTALLER;
}

function run(command, args, cwd, capture = false) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : process.stderr, process.stderr] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal ?? result.status})`);
  return result.stdout?.trim() ?? "";
}

/** Where the service runs from, its socket and its log on this box. */
export function layout(home = homedir(), platform = process.platform) {
  const root = join(home, ".local/share/pi-host");
  const socket = platform === "darwin" ? join(home, ".local/state/pi-host/host.sock") : `/run/user/${userInfo().uid}/pi-host/host.sock`;
  return {
    root,
    current: join(root, "current"),
    socket,
    agentDir: join(home, ".prime/agent"),
    sessionDir: join(home, ".prime/agent/pi-sessions"),
    log: join(home, ".prime/agent/pi-host/host.log"),
    envFile: join(home, ".config/sieun-pi/agent.env"),
    unitFile: platform === "darwin" ? join(home, "Library/LaunchAgents", `${LABEL}.plist`) : join(home, ".config/systemd/user", UNIT),
  };
}

/** The environment pi-host.service on us-metal02 sets, plus the chat URL a box reaches apps/chat through. */
export function serviceEnv(home, node, chatUrl) {
  return {
    PATH: [dirname(node), join(home, ".local/bin"), "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    PI_SKIP_VERSION_CHECK: "1",
    SIEUN_CHAT_BACKEND: "pi-host",
    AGENT_CHAT_DATA_DIR: join(home, ".prime/agent/browser-chat-pi"),
    AGENT_CHAT_SHARED_DIR: join(home, ".prime/agent/browser-chat"),
    PI_AGENT_BUS_BOXES: join(home, ".config/pi-host-relay/boxes.json"),
    ...(chatUrl ? { PI_HOST_CHAT_URL: chatUrl } : {}),
  };
}

/** The chat URL a box's threads use: on macOS the agent relay's chat proxy, elsewhere none, so pi-host keeps its :5184 default. */
export function chatUrlFor(home, platform = process.platform) {
  if (platform !== "darwin") return undefined;
  let port = 7792;
  try { port = JSON.parse(readFileSync(join(home, ".config/pi-host-relay/relay.json"), "utf8")).chatProxyPort ?? port; } catch { /* no relay.json: the relay's default */ }
  return `http://127.0.0.1:${port}`;
}

function hostArgs(paths) {
  return ["--import", "tsx", "pi-host/src/main.ts", "--socket", paths.socket, "--agent-dir", paths.agentDir, "--session-dir", paths.sessionDir];
}

const xml = text => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const shellQuote = text => `'${text.replace(/'/g, `'\\''`)}'`;

export function plist(paths, node, vars) {
  // launchd has no EnvironmentFile, so a shell reads agent.env (KEY=value lines) before it execs node, as systemd's EnvironmentFile=- does.
  const command = `[ -f ${shellQuote(paths.envFile)} ] && set -a && . ${shellQuote(paths.envFile)} && set +a; mkdir -p ${shellQuote(dirname(paths.socket))}; exec ${[node, ...hostArgs(paths)].map(shellQuote).join(" ")}`;
  const entries = Object.entries(vars).map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${xml(command)}</string></array>
  <key>WorkingDirectory</key><string>${xml(join(paths.current, "packages"))}</string>
  <key>EnvironmentVariables</key>
  <dict>
${entries}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(paths.log)}</string>
  <key>StandardErrorPath</key><string>${xml(paths.log)}</string>
</dict>
</plist>
`;
}

export function systemdUnit(paths, node, vars) {
  const lines = Object.entries(vars).map(([key, value]) => `Environment=${key}=${value}`).join("\n");
  return `# pi-host, written by scripts/install-pi-host-box.mjs. It runs ~/.local/share/pi-host/current with Prime's agent dir for harness, skills and auth,
# its sessions in ~/.prime/agent/pi-sessions and its durable threads in ~/.prime/agent/pi-host/durable.
[Unit]
Description=pi-host, the Pi session host for sieun-pi (beside Prime, own session dir)

[Service]
Type=simple
WorkingDirectory=${join(paths.current, "packages")}
${lines}
EnvironmentFile=-${paths.envFile}
ExecStart=${[node, ...hostArgs({ ...paths, socket: "%t/pi-host/host.sock" })].join(" ")}
RuntimeDirectory=pi-host
RuntimeDirectoryPreserve=restart
KillSignal=SIGTERM
TimeoutStopSec=60
Restart=always
RestartSec=2
UMask=0077
StandardOutput=append:${paths.log}
StandardError=append:${paths.log}

[Install]
WantedBy=default.target
`;
}

const same = (a, b, name) => { try { return readFileSync(join(a, name)).equals(readFileSync(join(b, name))); } catch { return false; } };
/** package.json without its "pi" key, which install-runtime.mjs rewrites in a sieun-pi runtime release. */
const deps = dir => { try { const { pi: _pi, ...rest } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); return JSON.stringify(rest); } catch { return undefined; } };

/** A node_modules folder whose package.json and package-lock.json match `dir`'s, from the current release, the sieun-pi runtime or the live apps/chat release. */
function donorModules(home, current, dir, staged) {
  for (const base of [current, join(home, ".local/share/sieun-pi-runtime/current"), join(home, ".local/share/sieun-pi-apps-chat/current")]) {
    const from = join(base, dir);
    if (!existsSync(join(from, "node_modules")) || deps(from) === undefined || deps(from) !== deps(staged) || !same(from, staged, "package-lock.json")) continue;
    return realpathSync(join(from, "node_modules"));
  }
  return undefined;
}

function copyModules(from, to) {
  if (process.platform === "darwin") return run("cp", ["-c", "-R", from, to], dirname(to));
  // Hard links cost no space, and no release writes into its node_modules after it is built.
  try { run("cp", ["-al", from, to], dirname(to)); } catch { rmSync(to, { recursive: true, force: true }); run("cp", ["-a", from, to], dirname(to)); }
}

async function buildRelease(repo, sha, release, current, home, npmCache, checksOnly = false) {
  const staging = `${release}.staging-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const archive = `${staging}.tar`;
  run("git", ["archive", "--format=tar", "--output", archive, sha], repo);
  run("tar", ["-xf", archive, "-C", staging], repo);
  rmSync(archive);
  for (const dir of DEP_DIRS.filter(dir => existsSync(join(staging, dir, "package.json")))) {
    const target = join(staging, dir);
    const donor = donorModules(home, current, dir, target);
    if (donor) { process.stderr.write(`node_modules in ${dir}: reused from ${donor}\n`); copyModules(donor, join(target, "node_modules")); }
    else { process.stderr.write(`node_modules in ${dir}: npm ci\n`); run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", npmCache], target); }
  }
  await http1FetchCheck({ repo, sha, tree: staging, env });
  if (checksOnly) {
    try { await changedTestsCheck(repo, sha, staging, present(current) ? realpathSync(current) : undefined); } finally { rmSync(staging, { recursive: true, force: true }); }
    return;
  }
  writeFileSync(join(staging, "release.json"), JSON.stringify({ sha, source: repo, builtAt: new Date().toISOString() }, null, 2) + "\n");
  renameSync(staging, release);
}

function request(socket, command, timeoutMs) {
  return new Promise((resolvePromise, reject) => {
    const conn = createConnection(socket);
    let buffer = "";
    let hello = false;
    const timer = setTimeout(() => { conn.destroy(); reject(new Error(`${command.type} on ${socket} timed out`)); }, timeoutMs);
    conn.setEncoding("utf8");
    conn.on("error", error => { clearTimeout(timer); reject(error); });
    conn.on("data", chunk => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (line.type === "daemon_hello" && !hello) { hello = true; conn.write(`${JSON.stringify({ ...command, id: "boot" })}\n`); }
        else if (line.type === "response" && line.id === "boot") { clearTimeout(timer); conn.end(); resolvePromise({ hello, response: line }); }
      }
    });
  });
}

/** The CPU seconds of `ps -o cputime=`, such as `0:01.50` or `1:02:03.25` on macOS. */
export const psCpuSeconds = text => text.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0);

/**
 * The CPU seconds `pid` has used over all its threads, or undefined once it is gone. Linux reads utime and stime from /proc in USER_HZ, which
 * is 100 on every Linux ABI; macOS has no /proc and asks ps.
 */
export function cpuSeconds(pid, platform = process.platform) {
  if (platform === "linux") {
    const stat = readText(`/proc/${pid}/stat`);
    if (stat === undefined) return undefined;
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  }
  const out = spawnSync("ps", ["-o", "cputime=", "-p", String(pid)], { encoding: "utf8" }).stdout?.trim();
  return out ? psCpuSeconds(out) : undefined;
}

const sizeOf = path => { try { return statSync(path).size; } catch { return 0; } };
const tailOf = path => (readText(path) ?? "").slice(-3000);

/** No CPU time and no log line for this long means stuck: the boot that failed at load 430 on 12-05 logged loop stalls every few seconds. */
export const STALL_MS = 60_000;
/** Outer bound for a child that keeps moving, sized for load 500: at load 430 on 12-05 a 3 s test of the release took 243 s, and a boot takes 2 to 15 s at rest. */
export const OUTER_MS = 20 * 60_000;

/**
 * Calls `probe` every 250 ms until it returns, while `child` runs and moves, so a slow box waits and a stuck child fails. A probe that throws
 * means not yet, and its message is the last state the failure names. Throws when the child exits, when its CPU time and its log stop growing
 * for `stallMs`, or after `outerMs`, naming the wall and CPU seconds waited and the log's tail.
 */
export async function waitWhileMoving({ child, log, name, where, probe, stallMs = STALL_MS, outerMs = OUTER_MS, platform = process.platform }) {
  const started = Date.now();
  const cpuAtStart = cpuSeconds(child.pid, platform) ?? 0;
  let cpu = cpuAtStart;
  let size = sizeOf(log);
  let movedAt = started;
  let last = "no answer";
  const exited = new Promise(done => { if (child.exitCode !== null || child.signalCode !== null) done(); else child.once("exit", done); });
  const spent = () => `waited ${((Date.now() - started) / 1000).toFixed(1)} s wall, ${(cpu - cpuAtStart).toFixed(2)} s of its CPU`;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${name} exited ${child.exitCode ?? child.signalCode} during the boot check: ${last}; ${spent()}\n${tailOf(log)}`);
    let answer;
    try { answer = await Promise.race([probe(), exited.then(() => undefined)]); } catch (error) { last = error.message; }
    if (answer !== undefined) return answer;
    const nowCpu = cpuSeconds(child.pid, platform);
    const nowSize = sizeOf(log);
    if ((nowCpu !== undefined && nowCpu > cpu) || nowSize > size) movedAt = Date.now();
    cpu = nowCpu ?? cpu;
    size = nowSize;
    if (child.exitCode !== null || child.signalCode !== null) continue;
    if (Date.now() - movedAt > stallMs) throw new Error(`${name} did not answer ${where}: it used no CPU and wrote no log for ${stallMs / 1000} s; last: ${last}; ${spent()}\n${tailOf(log)}`);
    if (Date.now() - started > outerMs) throw new Error(`${name} did not answer ${where} within the ${outerMs / 1000} s bound: ${last}; ${spent()}\n${tailOf(log)}`);
    await Promise.race([new Promise(done => setTimeout(done, 250)), exited]);
  }
}

/** The node binary pi-host-relay runs with on this box, read from its unit or plist; undefined when the box runs no relay. */
export function relayNode(home = homedir(), platform = process.platform) {
  const file = platform === "darwin" ? join(home, "Library/LaunchAgents/com.sieun.pi-host-relay.plist") : join(home, ".config/systemd/user/pi-host-relay.service");
  const text = readText(file);
  if (text === undefined) return undefined;
  const match = platform === "darwin" ? /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]+)<\/string>/.exec(text) : /^ExecStart=(\S+)/m.exec(text);
  return match?.[1];
}

const freePort = () => new Promise((resolvePort, reject) => {
  const server = createServer().once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolvePort(port)); });
});

/**
 * Starts the release's agent relay as pi-host-relay.service does, plain node on components/prime-relay/agents/main.ts, with a scratch config
 * in `dir`: 127.0.0.1, free ports, a fresh token and `piHostSocket` as its pi-host. It passes when `/v1/health` reads that pi-host as answering
 * and the chat proxy answers. On 11-23 release-08178e5's relay exited on every start with ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX while pi-host's own
 * boot check passed, so us-metal02 read away for 12 min.
 */
export async function relayBootCheck(release, node, piHostSocket, dir) {
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(dir, "relay.token");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const port = await freePort();
  const chatProxyPort = await freePort();
  const config = join(dir, "relay.json");
  writeFileSync(config, JSON.stringify({ listen: "127.0.0.1", port, chatProxyPort, daemonSocket: piHostSocket, piHostSocket, roots: [dir], tokenFile,
    historySocket: join(dir, "history.sock"), box: "boot-check", agentsDir: join(dir, "agents") }));
  const log = join(dir, "relay.log");
  const fd = openSync(log, "a");
  const child = spawn(node, [join(release, "components/prime-relay/agents/main.ts"), config], { cwd: release, env, stdio: ["ignore", fd, fd] });
  const started = Date.now();
  try {
    return await waitWhileMoving({ child, log, name: "pi-host-relay", where: `/v1/health on 127.0.0.1:${port}`, probe: async () => {
      const health = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
      const body = await health.json();
      if (!health.ok || body.daemon !== "answering") throw new Error(`/v1/health answered ${health.status} ${JSON.stringify(body)}`);
      await fetch(`http://127.0.0.1:${chatProxyPort}/`, { signal: AbortSignal.timeout(5_000) });
      return { ms: Date.now() - started };
    } });
  } finally {
    child.kill("SIGTERM");
    await new Promise(done => { if (child.exitCode !== null || child.signalCode !== null) done(); else { child.once("exit", done); setTimeout(() => { child.kill("SIGKILL"); done(); }, 15_000); } });
    closeSync(fd);
  }
}

/**
 * Starts the release on a temp socket with its own session, data and durable dirs, so it touches no thread, schedule or kernel of the live host,
 * and, given the relay's node, the release's relay in front of it.
 */
async function bootCheck(release, node, home, chatUrl, relay) {
  const dir = mkdtempSync(join(tmpdir(), "pi-host-boot-"));
  const socket = join(dir, "s.sock");
  const log = join(dir, "boot.log");
  const args = ["--import", "tsx", "pi-host/src/main.ts", "--socket", socket, "--agent-dir", join(home, ".prime/agent"), "--session-dir", join(dir, "sessions"),
    "--data-dir", join(dir, "data"), "--durable-dir", join(dir, "durable")];
  const fd = openSync(log, "a");
  const child = spawn(node, args, { cwd: join(release, "packages"), env: { ...env, ...serviceEnv(home, node, chatUrl), PI_HOST_RLM: "0" }, stdio: ["ignore", fd, fd] });
  const started = Date.now();
  try {
    const answered = await waitWhileMoving({ child, log, name: "pi-host", where: `on ${socket}`, probe: async () => {
      if (!existsSync(socket)) throw new Error("no socket");
      const { response } = await request(socket, { type: "durable_threads" }, 30_000);
      if (!response.success) throw new Error(`durable_threads failed: ${response.error}`);
      return { ms: Date.now() - started, threads: response.data.threads.length };
    } });
    return relay ? { ...answered, relay: await relayBootCheck(release, relay, socket, dir) } : answered;
  } finally {
    child.kill("SIGTERM");
    await new Promise(done => { if (child.exitCode !== null || child.signalCode !== null) done(); else { child.once("exit", done); setTimeout(() => { child.kill("SIGKILL"); done(); }, 15_000); } });
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs the release's own prompt check (packages/pi-host/src/durable/prompt-boot-check.ts): two requests on a scratch thread of each kind,
 * with a model that answers "ok", against this box's agent dir. A release that throws while it builds a prompt, or sends a request with
 * no system prompt, fails here and the install switches nothing: `durable_threads` builds no prompt, and on 12-01 origin/main threw a
 * ReferenceError in primePrompt for 100 s that the boot check would have passed. Null for a release from before the check.
 */
function promptBootCheck(release, node, home) {
  const script = "pi-host/src/durable/prompt-boot-check.ts";
  if (!existsSync(join(release, "packages", script))) return null;
  const started = Date.now();
  const result = spawnSync(node, ["--import", "tsx", script, "--agent-dir", join(home, ".prime/agent")], { cwd: join(release, "packages"), env, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`the release builds no prompt (exit ${result.signal ?? result.status}):\n${`${result.stdout}${result.stderr}`.slice(-3000)}`);
  return { ms: Date.now() - started, kinds: Object.keys(JSON.parse(result.stdout.trim().split("\n").at(-1))).join(", ") };
}

const present = path => { try { lstatSync(path); return true; } catch { return false; } };

function flip(paths, release) {
  if (present(paths.current) && !lstatSync(paths.current).isSymbolicLink()) throw new Error(`Refusing to replace a non-symlink: ${paths.current}`);
  const next = `${paths.current}.next`;
  rmSync(next, { force: true });
  symlinkSync(release.split("/").pop(), next);
  renameSync(next, paths.current);
}

/**
 * The macOS restart: bootout, then bootstrap from the plist on disk. `launchctl kickstart -k` restarts the definition launchd loaded at the
 * last bootstrap, so a plist change never reached the process: the plist has set PI_HOST_CHAT_URL since 11-23 (0a4d489ff), the Mac's pi-host ran
 * without it until 12-01 12:09Z, and 50 room tool calls of Mac threads from 11-25 answered "fetch failed" (set_emoji 13, tell_owner 11,
 * edit_message 9, mark_message 5, search_messages 4, list_for_me_messages 4, chat_board 2, read_post 2).
 */
export function darwinRestart(domain, unitFile, delaySec) {
  return `sleep ${delaySec}; launchctl bootout ${domain}/${LABEL} 2>/dev/null; ` +
    `n=0; while launchctl print ${domain}/${LABEL} >/dev/null 2>&1 && [ $n -lt 60 ]; do sleep 0.5; n=$((n+1)); done; ` +
    `launchctl bootstrap ${domain} ${shellQuote(unitFile)}`;
}

/** The restart, then `--verify-loaded`, whose line goes to `log`: the job that installs reads it, and the next install refuses to skip. */
const darwinRestartChecked = (domain, unitFile, delaySec, log) =>
  `${darwinRestart(domain, unitFile, delaySec)}; sleep 2; ${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))} --verify-loaded >> ${shellQuote(log)} 2>&1`;

/** The EnvironmentVariables of a launchd plist, as `plist` writes them. */
export function plistEnv(text) {
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? "";
  return Object.fromEntries([...block.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)].map(m => [m[1], m[2].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&")]));
}

/** The launchd jobs whose loaded variables must match their plist: pi-host and the agent relay beside it. */
const LOADED_JOBS = [LABEL, "com.sieun.pi-host-relay"];

/**
 * Each of `LOADED_JOBS` whose loaded variables differ from its plist on disk, as `<label>: <names>`; empty when all match. A job with no
 * plist is skipped.
 */
export function staleJobs(home, uid = userInfo().uid) {
  return LOADED_JOBS.flatMap(label => {
    const text = readText(join(home, `Library/LaunchAgents/${label}.plist`));
    if (text === undefined) return [];
    const diff = loadedEnvDiff(spawnSync("launchctl", ["print", `gui/${uid}/${label}`], { encoding: "utf8" }).stdout ?? "", plistEnv(text));
    return diff.length ? [`${label}: ${diff.join(", ")}`] : [];
  });
}

/**
 * One real call through the chat address the service will use, `GET /api/me`, so an install whose PI_HOST_CHAT_URL reaches no chat server
 * fails before it switches: the Mac's pi-host ran on an address that answered nothing until 12-01 (`darwinRestart`).
 */
export async function chatCheck(chatUrl) {
  const started = Date.now();
  let response;
  try {
    response = await fetch(new URL("/api/me", chatUrl), { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(`the chat address ${chatUrl} did not answer GET /api/me: ${error.cause?.message ?? error.message}`);
  }
  if (!response.ok) throw new Error(`the chat address ${chatUrl} answered GET /api/me with ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return { ms: Date.now() - started };
}

/**
 * The service variables launchd's loaded definition lacks or holds with another value, from `launchctl print`; empty when they match or
 * when the job is not loaded, which the bootstrap then loads from the plist.
 */
export function loadedEnvDiff(printed, vars) {
  const block = /\n\tenvironment = \{\n([\s\S]*?)\n\t\}/.exec(printed)?.[1];
  if (block === undefined) return [];
  const loaded = new Map([...block.matchAll(/^\t\t(\S+) => (.*)$/gm)].map(m => [m[1], m[2]]));
  return Object.entries(vars).filter(([name, value]) => loaded.get(name) !== value).map(([name]) => name);
}

/** Restarts the service a few seconds after this process ends, from a process in its own session, so a caller inside pi-host still answers. */
function delayedRestart(platform, sha7, unitFile, restartLog, delaySec = 5) {
  if (platform === "darwin") {
    spawn("/bin/sh", ["-c", darwinRestartChecked(`gui/${userInfo().uid}`, unitFile, delaySec, restartLog)], { detached: true, stdio: "ignore" }).unref();
    return `launchctl bootout and bootstrap of ${LABEL} in ${delaySec} s; --verify-loaded writes to ${restartLog}`;
  }
  run("systemctl", ["--user", "daemon-reload"], "/");
  run("systemctl", ["--user", "enable", UNIT], "/");
  // Without the tag of the job that runs the install (pi-host owner-tag.ts LC_PRIME_JOB): the restart must happen also when that job ends first.
  run("env", ["-u", "LC_PRIME_JOB", "systemd-run", "--user", `--unit=pi-host-restart-${sha7}-${Date.now()}`, "--collect", `--on-active=${delaySec}`, "systemctl", "--user", "restart", UNIT], "/");
  return `systemctl --user restart ${UNIT} in ${delaySec} s`;
}

const RELEASE_NAME = /^release-[0-9a-f]{7,40}$/;

/**
 * Removes each release folder of `root` except `keep`, the 6 newest and any a live process uses (`releasesInUse`). On us-metal02 on 12-01
 * ~/.local/share/pi-host held 181 old releases (20 GB), because no install removed one.
 */
export function pruneReleases(root, keep) {
  return prune(root, RELEASE_NAME, [...keep, ...newest(root, RELEASE_NAME, 6)]);
}

const readText = path => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };
const linkOf = path => { try { return readlinkSync(path); } catch { return undefined; } };

export async function installPiHost({ repo = checkout, ref = "origin/main", home = homedir(), node = process.execPath, chatUrl = chatUrlFor(home), prepareOnly = false, checksOnly = false, restart = true, socket } = {}) {
  const platform = process.platform;
  if (platform !== "darwin" && platform !== "linux") throw new Error(`pi-host installs on Linux and macOS, not ${platform}`);
  // prime-sync fetches every box's checkout each minute, so a failed fetch (the Mac reached no github.com on 10-30) builds the last fetched ref.
  if (ref.startsWith("origin/")) { try { run("git", ["fetch", "--quiet", "origin"], repo); } catch (error) { process.stderr.write(`git fetch failed, using the last fetched ${ref}: ${error.message}\n`); } }
  const sha = run("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo, true);
  const sha7 = sha.slice(0, 7);
  const paths = { ...layout(home, platform), ...(socket ? { socket } : {}) };
  mkdirSync(paths.root, { recursive: true });
  const release = join(paths.root, `release-${sha7}`);
  if (checksOnly) {
    await buildRelease(repo, sha, `${release}.checks`, paths.current, home, join(home, ".npm"), true);
    return { sha, checked: true };
  }
  const lock = join(paths.root, ".installing");
  try { mkdirSync(lock); } catch (error) {
    if (error.code === "EEXIST") throw new Error(`pi-host install is locked at ${lock}; remove it only after the process in ${join(lock, "owner.json")} has exited.`);
    throw error;
  }
  try {
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, sha, startedAt: new Date().toISOString() }) + "\n");
    const vars = serviceEnv(home, node, chatUrl);
    const unit = platform === "darwin" ? plist(paths, node, vars) : systemdUnit(paths, node, vars);
    // On macOS the running service may still have an older plist's variables (`darwinRestart`), which only a bootstrap loads.
    const stale = platform === "darwin" && !socket ? loadedEnvDiff(spawnSync("launchctl", ["print", `gui/${userInfo().uid}/${LABEL}`], { encoding: "utf8" }).stdout ?? "", vars) : [];
    if (stale.length) process.stderr.write(`launchd's loaded ${LABEL} lacks or differs in ${stale.join(", ")}; installing again to load the plist\n`);
    if (!prepareOnly && !stale.length && existsSync(release) && linkOf(paths.current) === `release-${sha7}` && readText(paths.unitFile) === unit) {
      try {
        const started = Date.now();
        const { response } = await request(paths.socket, { type: "durable_threads" }, 30_000);
        if (!response.success) throw new Error(`durable_threads failed: ${response.error}`);
        const answered = { ms: Date.now() - started, threads: response.data.threads.length };
        process.stderr.write(`release-${sha7} is live already and answered durable_threads in ${answered.ms} ms; nothing to install or restart\n`);
        return { sha, release, live: true, unitFile: paths.unitFile, socket: paths.socket, answered };
      } catch (error) {
        process.stderr.write(`release-${sha7} is live already, but ${paths.socket} did not answer (${error.message}); installing it again\n`);
      }
    }
    const npmCache = join(home, ".npm");
    if (!existsSync(release)) await buildRelease(repo, sha, release, paths.current, home, npmCache);
    const relay = relayNode(home, platform);
    const boot = await bootCheck(release, node, home, chatUrl, relay);
    process.stderr.write(`boot check: answered durable_threads in ${boot.ms} ms; ${boot.relay ? `pi-host-relay answered /v1/health in ${boot.relay.ms} ms` : "no pi-host-relay on this box"}\n`);
    if (chatUrl) {
      const chat = await chatCheck(chatUrl);
      process.stderr.write(`boot check: ${chatUrl} answered GET /api/me in ${chat.ms} ms\n`);
    }
    const prompts = promptBootCheck(release, node, home);
    process.stderr.write(prompts ? `boot check: built a prompt for each thread kind in ${prompts.ms} ms (${prompts.kinds})\n` : "boot check: this release has no prompt check\n");
    if (prepareOnly) return { sha, release, boot, prepared: true };
    mkdirSync(dirname(paths.unitFile), { recursive: true });
    mkdirSync(dirname(paths.log), { recursive: true });
    mkdirSync(dirname(paths.socket), { recursive: true });
    const previous = present(paths.current) ? readlinkSync(paths.current) : undefined;
    writeFileSync(paths.unitFile, unit);
    flip(paths, release);
    const held = pruneReleases(paths.root, [`release-${sha7}`, previous].filter(Boolean));
    if (held.length) process.stderr.write(`kept ${held.join(", ")}, since a live process still uses it; a later install removes it\n`);
    const restarted = restart ? delayedRestart(platform, sha7, paths.unitFile, join(paths.root, "restart.log")) : "not restarted (--no-restart)";
    const tests = startTestsAfter(repo, release, previous && join(paths.root, previous));
    return { sha, release, previous, unitFile: paths.unitFile, socket: paths.socket, boot, restarted, tests };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: {
    ref: { type: "string", default: "origin/main" }, repo: { type: "string", default: checkout }, home: { type: "string", default: homedir() }, node: { type: "string", default: process.execPath },
    "chat-url": { type: "string" }, "prepare-only": { type: "boolean", default: false }, "checks-only": { type: "boolean", default: false }, "no-restart": { type: "boolean", default: false }, "verify-loaded": { type: "boolean", default: false }, help: { type: "boolean" },
  } });
  let refusal;
  if (values["verify-loaded"]) {
    // Each launchd job's loaded variables against its plist; exit 1 names the jobs and variables a bootout and bootstrap would load.
    const stale = process.platform === "darwin" ? staleJobs(values.home) : [];
    console.log(`${new Date().toISOString()} ${stale.length ? `loaded variables differ from the plist: ${stale.join("; ")}` : "loaded variables match the plists"}`);
    process.exitCode = stale.length ? 1 : 0;
  } else if (values.help) {
    console.log("usage: node scripts/install-pi-host-box.mjs [--ref origin/main] [--repo <checkout>] [--home <dir>] [--node <node>] [--chat-url <url>] [--prepare-only] [--checks-only] [--no-restart] | --verify-loaded");
  } else if (!values["checks-only"] && (refusal = await installRefusal(process.env, () => installerThread(values["chat-url"] ?? process.env.PI_HOST_CHAT_URL ?? chatUrlFor(values.home) ?? "http://127.0.0.1:5184")))) {
    // Hard limit, a destructive action on shared state (AGENTS.md c98): a restart cuts every agent's running turn on the box, and on 11-30 a devops guy job's --no-restart installs left `current` naming a release nothing ran for 5 h.
    console.error(refusal);
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await installPiHost({ ref: values.ref, repo: values.repo, home: values.home, node: values.node, chatUrl: values["chat-url"], prepareOnly: values["prepare-only"], checksOnly: values["checks-only"], restart: !values["no-restart"] }), null, 2));
    } catch (error) {
      console.error(`install-pi-host-box: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
