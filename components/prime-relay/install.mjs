#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `usage: node components/prime-relay/install.mjs --ref <commit> [--listen <tailnet ip>] [--port 7790] [--daemon-socket <path>]

Copies relay.mjs, host-stats.ts, rig-cpu.ts, cpu-groups.ts, kernel-read.ts, metrics-push.ts, slim-snapshot.mjs, line-delta.ts, deflate.ts, first-chars.ts, owner-turn.mjs, first-prompt.mjs and sieun-pi's worker-footprint.py from <commit> to ~/.local/share/prime-relay/components/prime-relay and utils/http1-fetch beside it with npm ci, writes ~/.config/prime-relay/relay.json and a token file when they are missing, adds the default read roots (sessions, session-artifacts, logs, browser-chat/prompts, update-restarts) to it,
and (re)starts the service: prime-relay.service (systemd --user) on Linux, com.sieun.prime-relay (launchd) on macOS.
Flags given on the command line overwrite the matching relay.json keys. Prints the health of the running relay.`;

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const home = homedir();
const share = join(home, ".local/share/prime-relay");
const configDir = join(home, ".config/prime-relay");
const configFile = join(configDir, "relay.json");
const tokenFile = join(configDir, "token");
/**
 * The folders another box may read, GET only. The daemon logs let the chat host's resume pass (resume_paused.py) see this box's daemon restarts
 * and worker stops, which archive and abort turns no one asked to stop. The prompt captures let the chat host's Prompt view show the payload a
 * session on this box last sent (legacy/prime/user-history/src/prompt-capture.ts). The update records let the chat host's d7 run read this
 * box's Prime update restarts as planned maintenance (src/prime-update.ts `hostUpdateSpans`). A root a relay.json already lists stays.
 */
const ROOTS = ["~/.prime/agent/sessions", "~/.prime/agent/session-artifacts", "~/.prime/agent/logs", "~/.prime/agent/browser-chat/prompts", "~/.prime/agent/update-restarts"];
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function args(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === "-h" || flag === "--help") { console.log(USAGE); process.exit(0); }
    const value = argv[++index];
    if (!value) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag === "--ref") options.ref = value;
    else if (flag === "--listen") options.listen = value;
    else if (flag === "--port") options.port = Number(value);
    else if (flag === "--daemon-socket") options.daemonSocket = value;
    else throw new Error(`unknown flag ${flag}\n${USAGE}`);
  }
  if (!options.ref) throw new Error(`name the commit with --ref\n${USAGE}`);
  return options;
}

function writeAtomic(file, body, mode) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, body, { mode });
  renameSync(`${file}.tmp`, file);
  chmodSync(file, mode);
}

const tailscaleIp = () => {
  for (const bin of ["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    const result = spawnSync(bin, ["ip", "-4"], { encoding: "utf8" });
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim().split("\n")[0];
  }
  throw new Error("no tailscale ip -4; pass --listen");
};

/** The socket Prime's defaultDaemonSocketPath picks: <tmpdir>/prime-agent-<uid>/daemon.sock, with /tmp on Linux. */
const defaultSocket = () => join(platform() === "linux" ? "/tmp" : tmpdir(), `prime-agent-${userInfo().uid}`, "daemon.sock");

function systemdUnit(node, script) {
  return `[Unit]
Description=prime-relay: the Prime daemon socket and session reads over the tailnet, token checked
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${node} ${script} ${configFile}
Restart=always
RestartSec=5
UMask=0077
StandardOutput=append:${join(share, "relay.log")}
StandardError=append:${join(share, "relay.log")}

[Install]
WantedBy=default.target
`;
}

/**
 * The launchd job runs as Interactive: with no ProcessType, launchd clamps a job's CPU, and on 10-18 at load 440 the relay ran at priority 20
 * against 31 for an ssh shell. The footprint helper it starts then took 22.8 s and 39.5 s under `taskpolicy -c utility` against 2.9 s and 14.6 s
 * unclamped, past the relay's 30 s kill in each of 4 watch reads from 11:14Z.
 */
function launchdPlist(node, script) {
  const log = join(share, "relay.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.sieun.prime-relay</string>
  <key>ProgramArguments</key><array><string>${node}</string><string>${script}</string><string>${configFile}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
</dict>
</plist>
`;
}

function main() {
  const options = args(process.argv.slice(2));
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "--verify", `${options.ref}^{commit}`], { encoding: "utf8", env: gitEnv }).trim();
  const show = path => execFileSync("git", ["-C", repo, "show", `${sha}:${path}`], { encoding: "utf8", env: gitEnv, maxBuffer: 16 * 1024 * 1024 });
  // The files keep the repo's layout under share, because relay.mjs imports ../../utils/http1-fetch/http1-fetch.mjs first.
  const dir = join(share, "components/prime-relay");
  const script = join(dir, "relay.mjs");
  for (const file of ["host-stats.ts", "rig-cpu.ts", "cpu-groups.ts", "kernel-read.ts", "metrics-push.ts", "slim-snapshot.mjs", "line-delta.ts", "deflate.ts", "first-chars.ts", "owner-turn.mjs", "first-prompt.mjs"])
    writeAtomic(join(dir, file), show(`components/prime-relay/${file}`), 0o644);
  // POST /v1/watch runs sieun-pi's worker footprint helper on this box for the chat service on another box.
  writeAtomic(join(dir, "worker-footprint.py"), show("legacy/prime/user-history/src/worker-footprint.py"), 0o644);
  // http1-fetch.mjs reads undici from its folder's own node_modules.
  const http1Fetch = join(share, "utils/http1-fetch");
  for (const file of ["http1-fetch.mjs", "package.json", "package-lock.json"]) writeAtomic(join(http1Fetch, file), show(`utils/http1-fetch/${file}`), 0o644);
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: http1Fetch, env: gitEnv, stdio: ["ignore", "inherit", "inherit"] });
  writeAtomic(script, show("components/prime-relay/relay.mjs"), 0o644);
  writeAtomic(join(share, "release.json"), `${JSON.stringify({ sha, installedAt: new Date().toISOString() })}\n`, 0o644);
  if (!existsSync(tokenFile)) writeAtomic(tokenFile, `${randomBytes(32).toString("hex")}\n`, 0o600);
  const current = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
  const config = {
    listen: options.listen ?? current.listen ?? tailscaleIp(), port: options.port ?? current.port ?? 7790,
    daemonSocket: options.daemonSocket ?? current.daemonSocket ?? defaultSocket(),
    roots: [...new Set([...(current.roots ?? []), ...ROOTS])], tokenFile: current.tokenFile ?? tokenFile,
  };
  writeAtomic(configFile, `${JSON.stringify(config, null, 2)}\n`, 0o600);
  const node = process.execPath;
  if (platform() === "linux") {
    writeAtomic(join(home, ".config/systemd/user/prime-relay.service"), systemdUnit(node, script), 0o644);
    execFileSync("systemctl", ["--user", "daemon-reload"]);
    execFileSync("systemctl", ["--user", "enable", "prime-relay.service"]);
    execFileSync("systemctl", ["--user", "restart", "prime-relay.service"]);
  } else {
    const plist = join(home, "Library/LaunchAgents/com.sieun.prime-relay.plist");
    writeAtomic(plist, launchdPlist(node, script), 0o644);
    const domain = `gui/${userInfo().uid}`;
    if (spawnSync("launchctl", ["print", `${domain}/com.sieun.prime-relay`]).status === 0) spawnSync("launchctl", ["bootout", `${domain}/com.sieun.prime-relay`]);
    for (let attempt = 1; ; attempt++) {
      const result = spawnSync("launchctl", ["bootstrap", domain, plist], { encoding: "utf8" });
      if (result.status === 0) break;
      // A bootout finishes asynchronously, so the bootstrap right after it can fail with an I/O error until the old job is gone.
      if (attempt === 20) throw new Error(`launchctl bootstrap failed: ${result.stderr.trim()}`);
      spawnSync("sleep", ["0.5"]);
    }
  }
  console.log(`prime-relay ${sha.slice(0, 7)} installed: ${config.listen}:${config.port} -> ${config.daemonSocket}, token in ${config.tokenFile}`);
}

try { main(); } catch (error) { process.stderr.write(`prime-relay install: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
