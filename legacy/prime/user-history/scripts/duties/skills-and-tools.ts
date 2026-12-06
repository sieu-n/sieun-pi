import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { appendFile, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { peerReach, seenAgo } from "../../src/host-reach.ts";
import { hostTools, loadHosts, selfHost, type HostTool } from "../../src/hosts.ts";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { PIN_FILE, type PinResult, pinSkillPaths } from "../kernel-skill-paths.ts";
import { parsePrompts, promptFor, promptsText, promptWords, type SignInPrompt, signInPromptsFile } from "../../src/sign-in-prompts.ts";
import { CLI_KEY, NO_SEAT, parseRenewal, renewalGap, renewalStateFile } from "../../src/claude-grant-renewal.ts";
import { BLOAT_BYTES } from "../../../../../apps/chat/server/skill-bloat.ts";
import { BoardStore } from "../../src/chat-board-store.ts";
import { OPEN, walk } from "../../src/checkin-steps.ts";
import { fixLiveReader, type FixLiveness } from "../../src/shared/duty-fixes.ts";
import type { ChatBoard, PlanItem } from "../../src/shared/types.ts";
import { pendingWakes } from "../../src/wakes.ts";
import { daemonSessions as daemonList, sessionRows } from "./duty-fleet.ts";
import { HELD_ANSWER } from "./portal-parity.ts";

/**
 * The Skills and tools duty's precheck (`node --import tsx scripts/duties/skills-and-tools.ts [--only id,id]`): whether every skill and tool agents
 * use on this box is installed, signed in and answers a real call. Each check runs a CLI with argv (no shell) or speaks raw MCP over stdio, all in
 * parallel with their own timeouts. No model call, nothing sent outside; the one paid call is a single Virev web search ($0.003 at most).
 * It fixes two things itself, because agents did both by hand on every run that hit them: it installs a newer stable cua-driver (cua_version) and
 * starts a stopped CuaDriver daemon (cua_permissions, cua_version).
 * The research behind each pass rule is in the auto-sns-agent session folder sessions/2026/10/10/1617-skills-and-tools-duty.
 * A `--only` run is the duty job's re-check after a fix; it is also appended to RECHECKS_FILE (RECHECKS_FILE env overrides the path).
 * A run without `--only` leaves out the checks for tools this box is not meant to have (`tools` in hosts.json, hostChecks).
 * `--results` prints each check's result as JSON and records nothing: Settings > Tools and skills runs it over ssh on every other box.
 */

export type Group = "computer use" | "web search" | "browser" | "prime skills" | "accounts" | "peers" | "service clis" | "repo skills";
/** Who fixes a failure: the duty job itself, or the owner (a sign-in only he can do, a password, a key, a macOS grant, a paid install). */
export type Fixer = "agent" | "owner";
/** pass; fail with who fixes it; off = installed but not reachable on purpose (the Mac asleep), never a failure. */
export type Outcome = { status: "pass"; detail: string } | { status: "fail"; fixer: Fixer; detail: string; fix: string } | { status: "off"; detail: string };
/** `first` checks run before the rest, because they change what the others read (cua_version installs a new cua-driver and restarts its daemon). */
export interface Check { id: string; group: Group; tool: string; first?: true;
  /** The hosts.json tool the check belongs to; a run on a box that is not meant to have that tool leaves the check out. */
  hostTool?: HostTool;
  run: (deps: Deps) => Promise<Outcome> }

export interface ExecResult { code: number; stdout: string; stderr: string; ms: number }
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs: number; input?: string }
export interface McpCall { name: string; arguments: Record<string, unknown> }
export interface McpResult { serverName?: string; tools: string[]; result?: unknown; error?: string }
export type Entry = { name: string; kind: "dir" | "file" | "missing" };
export type SkillResolver = (repo: string, id: string) => Promise<unknown>;
export interface Deps {
  /** Runs a program with argv and no shell. Never throws: ENOENT is code 127 with the message in stderr, a timeout is code 124. */
  exec: (file: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>;
  mcp: (command: string, args: readonly string[], call: McpCall | undefined, timeoutMs: number) => Promise<McpResult>;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, text: string | Uint8Array) => Promise<void>;
  rm: (path: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  realpath: (path: string) => Promise<string>;
  /** A folder's entries, symlinks followed; a dangling link is "missing". */
  list: (path: string) => Promise<Entry[]>;
  loadResolver: (repo: string) => Promise<SkillResolver>;
  home: string;
  repo: string;
  scratchDir: string;
  now: () => number;
  /** Waits between polls; tests pass one that returns at once. */
  sleep?: (ms: number) => Promise<void>;
  /** "linux" on a headless box such as us-metal02, whose `aside` reaches a Mac over ssh; absent means macOS. */
  platform?: NodeJS.Platform;
  /** Writes the kernel venv's 00_sieun_pi_skills.pth (scripts/kernel-skill-paths.ts); absent in tests that do not cover it. */
  pinSkillPaths?: () => Promise<PinResult[]>;
  /** Absent means process.env. */
  env?: NodeJS.ProcessEnv;
  /** A page's body, or "" when it does not load; absent in tests that do not cover it. */
  fetchText?: (url: string) => Promise<string>;
  /** The live fix step that holds a slow or down Google search (`searchFixStep`); absent or undefined means none. */
  searchFix?: () => Promise<SearchFix | undefined>;
}

/** The route `await websearch(...)` calls on the Virev API. */
export const SEARCH_ROUTE = "/v1/search/google";
/** A held search whose code says the key's workspace pays for no crawl, as the portal's 503 crawl_paused and 409 crawl_unpaid_paused do. */
const WORKSPACE_HELD = /\b(crawl_paused|vent_crawl_paused|crawl_unpaid_paused)\b/;
/**
 * The search's own timeout, the skill's default: the crawler ends a Google search at 60 s (crawler-v3 SEARCH_DEADLINE_SECONDS), and on 11-07
 * after 18:30Z a prod search that earned a cookie jar answered in up to 57 s, which the old 40 s timeout read as a ReadTimeout.
 */
export const SEARCH_TIMEOUT_S = 75;
export interface SearchFix { chat: string; step: string; job: string }
/**
 * The first open step, on any chat's board, whose text names SEARCH_ROUTE and whose job `live` reads at work (`fixLiveReader`). Such a step
 * owns Google on the Virev API, as the api portal chat's p164 did on 11-07.
 */
export async function searchFixStep(boards: Iterable<readonly [string, ChatBoard | null]>,
  live: (chat: string, item: PlanItem) => Promise<FixLiveness>): Promise<SearchFix | undefined> {
  for (const [chat, board] of boards) {
    const steps: PlanItem[] = [];
    walk(board?.plan ?? [], item => { if (OPEN.has(item.status) && (item.job || item.sessionId) && item.text.includes(SEARCH_ROUTE)) steps.push(item); });
    for (const item of steps) if (await live(chat, item) === true) return { chat, step: item.id, job: item.job ?? item.sessionId! };
  }
  return undefined;
}

/** The bare-metal box the repo skills reach as root: an ssh config alias (us-metal01 by default) or METAL_SSH_HOST, so no address lives in this repo. */
const METAL_HOST = process.env.METAL_SSH_HOST || "us-metal01";
export const CHECK_TIMEOUT_MS = 90_000;
/**
 * How long one CLI or MCP call may take before its check fails. The slowest call that finished on us-metal02 took 26.4 s (`prime-agent --offline
 * model list` with extensions, 10-19 at 20:59Z, load 420 on 80 cores, CPU pressure some=73%), and at 20:06Z that evening a model list and
 * sync-claude-skills.sh ran past the 20 s limit this replaced. Each call waited in the CPU run queue 2 to 4 times as long as it ran
 * (/home/sieun/work/box-parity-flakes/findings.md). 60 s gives that worst case more than twice its time, and a call that hangs still fails.
 */
export const CALL_TIMEOUT_MS = 60_000;
/**
 * prime-sync runs each minute on every box (sieun-pi components/prime-sync), so a run older than this means its runner stopped, and a
 * rules or skills commit older than this that the runtime lacks means its install step did not fire. On 11-30 a job read the retired
 * systemd timer's journal on us-metal02 and reported prime-sync dead while the Komodo job ran each minute; the p1729 brief set 10 min.
 */
export const PRIME_SYNC_STALE_MS = 10 * 60_000;
/**
 * The paths whose change makes prime-sync install main as the runtime, read from main's install-manifest.json the way runtime_paths in
 * components/prime-sync/sync.py reads them: the manifest itself, each entry's source and `carries`.
 */
export function runtimePaths(manifest: string): string[] {
  const parsed = JSON.parse(manifest) as { carries?: string[]; entries: { source?: string }[] };
  return [...new Set(["install-manifest.json", ...(parsed.carries ?? []), ...parsed.entries.flatMap(entry => entry.source ? [entry.source] : [])])].sort();
}
/** A fixed 4x4 red PNG for the attach-image check. */
const PNG_4X4 = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR42mP4z8AARwzEcQCukw/xOF6MEQAAAABJRU5ErkJggg==";
const PASS = (detail: string): Outcome => ({ status: "pass", detail });
const FAIL = (fixer: Fixer, detail: string, fix: string): Outcome => ({ status: "fail", fixer, detail, fix });

const paths = (deps: Deps) => ({
  cua: join(deps.home, ".local/bin/cua-driver"),
  prime: join(deps.home, ".local/share/prime-agent/bin/prime-agent"),
  kernelPython: join(deps.home, ".prime/agent/kernel-venv/bin/python"),
  kernelEdit: join(deps.home, ".prime/agent/kernel-venv/bin/edit"),
  settings: join(deps.home, ".prime/agent/settings.json"),
  userSkills: join(deps.home, ".prime/agent/skills"),
  websearch: join(deps.home, ".prime/agent/skills/websearch"),
  pstack: join(deps.home, ".prime/agent/pstack-models.json"),
});
const brief = (text: string, max = 300) => text.replace(/\s+/g, " ").trim().slice(0, max);
const both = (result: ExecResult) => `${result.stdout}\n${result.stderr}`;
const failText = (result: ExecResult) => result.code === 124 ? `timed out after ${result.ms} ms` : `exit ${result.code}: ${brief(result.stderr || result.stdout, 200)}`;
const parseJson = (text: string): unknown => JSON.parse(text.slice(Math.min(...["{", "["].map(c => text.indexOf(c)).filter(i => i >= 0))));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

interface McpServer { command: string; args: string[]; disabledTools?: string[] }
async function mcpServer(deps: Deps, name: string): Promise<McpServer | string> {
  const settings = JSON.parse(await deps.readFile(paths(deps).settings)) as { mcpServers?: Record<string, McpServer> };
  const server = settings.mcpServers?.[name];
  return server?.command ? server : `${paths(deps).settings} has no mcpServers["${name}"] entry with a command`;
}
/**
 * Starts the CuaDriver daemon when it is down, the way `cua-driver permissions status` says to (`open -n -g -a CuaDriver --args serve`), and waits up
 * to 15 s for `cua-driver status` to say it runs. Measured 10-15 08:52Z: `cua-driver update --apply` leaves no daemon, so every computer use call
 * fails until something starts it again.
 */
async function ensureCuaDaemon(deps: Deps): Promise<boolean> {
  const running = async () => /daemon is running/.test((await deps.exec(paths(deps).cua, ["status"], { timeoutMs: CALL_TIMEOUT_MS })).stdout);
  if (await running()) return true;
  await deps.exec("open", ["-n", "-g", "-a", "CuaDriver", "--args", "serve"], { timeoutMs: CALL_TIMEOUT_MS });
  for (let tries = 0; tries < 15; tries++) {
    if (await running()) return true;
    await (deps.sleep ?? (ms => new Promise<void>(done => setTimeout(done, ms))))(1000);
  }
  return false;
}

/** Whether host `mac` is up, for the checks that reach the Mac's Aside over ssh from the linux box. */
export type MacReach = { online: true } | { online: false; detail: string };
const macReaches = new WeakMap<Deps, Promise<MacReach>>();
/**
 * On linux, `aside` (~/.local/bin/aside-mac) runs over `ssh mac`, so a closed MacBook Pro failed aside_tabs and aside_account
 * at once on 10-18 13:24Z and told the owner to sign in to Aside. Tailscale's peer entry says whether the Mac is up without a network
 * wait; it runs once per run (one promise per Deps), and anything it cannot read counts as online so the checks run as before.
 */
function macReach(deps: Deps): Promise<MacReach> {
  if (deps.platform !== "linux") return Promise.resolve({ online: true });
  let reach = macReaches.get(deps);
  if (!reach) { reach = probeMac(deps); macReaches.set(deps, reach); }
  return reach;
}
const macHost = async (deps: Deps) => /^hostname (\S+)$/m.exec((await deps.exec("ssh", ["-G", "mac"], { timeoutMs: CALL_TIMEOUT_MS })).stdout)?.[1];
async function probeMac(deps: Deps): Promise<MacReach> {
  // Both read local state (the ssh config, the tailscaled socket) and took 0.09 s and 0.03 s on us-metal02 on 10-18.
  const host = await macHost(deps);
  if (!host) return { online: true };
  const reach = peerReach((await deps.exec("tailscale", ["status", "--json"], { timeoutMs: CALL_TIMEOUT_MS })).stdout, host);
  if (reach.online) return reach;
  return { online: false, detail: `the owner's MacBook Pro is offline (Tailscale last seen ${seenAgo(deps.now(), reach.lastSeen)}); Aside answers again when it wakes` };
}
/**
 * Tailscale lists a peer online for minutes after it leaves: the MacBook Pro left at 13:50:00Z on 10-26, the 13:52Z run still read it online,
 * and both aside checks failed on `ssh: connect to host 100.66.173.18 port 22: Connection timed out`. So a failed aside call on linux asks the
 * Mac itself with one Tailscale ping, and no reply turns the fail off. That ping got no reply in 5.03 s at 14:23Z, while 15 pings from us-metal02
 * to the three online Macs on the owner's network answered in 0.23 to 0.26 s at 14:25Z, so 5 s gives a live Mac about 20 times its time.
 */
async function offIfMacGone(deps: Deps, failed: Outcome): Promise<Outcome> {
  if (deps.platform !== "linux") return failed;
  const host = await macHost(deps);
  if (!host) return failed;
  const ping = await deps.exec("tailscale", ["ping", "-c", "1", "--timeout", "5s", host], { timeoutMs: CALL_TIMEOUT_MS });
  if (ping.code === 0 || !/no reply/.test(both(ping))) return failed;
  return { status: "off", detail: `the owner's MacBook Pro is offline (no reply to a Tailscale ping, though Tailscale still lists it online); Aside answers again when it wakes` };
}
/**
 * Aside's reply when the owner closed his last Aside window: on 10-22 at 01:08Z the Mac's log shows his close click and the extension bridge
 * going down, and the 11:56 KST box parity run then failed aside_tabs on the box alone. His window is his to open (c103), so it is off.
 */
const NO_ASIDE_WINDOW = /is not connected to the daemon/;
const MAC_REACH_FIX = "the box's `aside` runs a Mac's Aside CLI over ssh (~/.local/bin/aside, deploy/linux/aside-remote, its target in ~/.config/aside-remote/host), so check ssh to that Mac, start Aside there hidden with `aside --start-hidden` (sieun-pi deploy/mac/aside-start-hidden), and re-check";
/** `open -a Aside` brings Aside to the front of the owner's screen (c103); the hidden start leaves his frontmost app as it is. */
const MAC_START_FIX = "start Aside hidden with `/bin/sh ~/.local/bin/aside-start-hidden` (sieun-pi deploy/mac/aside-start-hidden) and re-check";
const ASIDE_SIGN_IN_FIX = "sign it in again yourself: in `aside repl` open chrome-extension://fjdhphbdlfjogobdofoaagnlnkoibdge/main.html, enter the account email, Continue, read the 6-digit code from no-reply@asidehq.com with the `gmail` global (uid 0), type it and Verify, all in one repl call because the tab closes when the call ends; ask the owner only if Gmail shows no code";

const missingServer = (name: string, why: string) => FAIL("agent", why, `re-add the ${name} server with \`prime-agent mcp add\` and the command from its vendor docs`);

/** The version in a release folder name such as 0.9.8-daemon-fix.1-darwin-arm64-<sha>.VQKrC7, pre-release tag kept. */
export function releaseVersion(folder: string): string {
  return /^(.+?)-(?:darwin|linux|win32)-[^-]+-[0-9a-f]+(?:\.[A-Za-z0-9]+)?$/.exec(folder)?.[1] ?? folder.split("-")[0] ?? folder;
}

/** First `---` block of a SKILL.md: top-level `key: value` pairs, with quoted, folded (`>`/`|`) and indented continuation values joined. */
export function frontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const fields: Record<string, string> = {};
  if (!match) return fields;
  let key = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (top) { key = top[1]!; fields[key] = /^[>|][-+]?$/.test(top[2]!) ? "" : top[2]!.replace(/^(["'])([\s\S]*)\1$/, "$2"); }
    else if (key && /^\s+\S/.test(line)) fields[key] = `${fields[key]} ${line.trim()}`.trim();
  }
  return fields;
}

const SKILL_MAP = ".agents/skills/repo/skill-creation/references/skill-map.md";
const mapIds = (map: string): string[] => [...map.matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map(match => match[1]!);
async function skillMapIds(deps: Deps): Promise<string[]> {
  return mapIds(await deps.readFile(join(deps.repo, SKILL_MAP)));
}
/**
 * Every repo skill id in `git ls-tree -r --name-only HEAD` output: `.agents/skills/<a>/<b>[/...]` with a SKILL.md (depth 2 or more, the
 * outermost one only), plus flat `.claude/skills-native/<name>`. skill_map and skill_paths judge HEAD, because the shared checkout holds other
 * jobs' uncommitted skill edits for hours: on 10-18 the vent job's new apps/vent-mock folder and a stale api-portal SKILL.md failed both
 * checks on the box alone.
 */
export function headSkillIds(lsTree: string): string[] {
  const skills = lsTree.split("\n").flatMap(line => /^\.agents\/skills\/(.+)\/SKILL\.md$/.exec(line)?.slice(1, 2) ?? [])
    .filter(rel => rel.split("/").length >= 2 && !rel.split("/").some(part => part.startsWith(".")));
  const outer = skills.filter(rel => !skills.some(other => rel.startsWith(`${other}/`)));
  const native = lsTree.split("\n").flatMap(line => /^\.claude\/skills-native\/([^/]+)\/SKILL\.md$/.exec(line)?.slice(1, 2) ?? []);
  return [...outer, ...native].sort();
}
/** check-skill-paths.mjs run over HEAD's skill roots: `git archive` copies them to scratch, and GIT_DIR keeps the script's HEAD file list and ignore rules on the repo. */
const SKILL_PATHS_SCRIPT = "scripts/ci/check-skill-paths.mjs";
/** The archive takes only the roots HEAD holds, because `git archive` exits 128 on a pathspec that matches nothing, as `.claude/skills-native` did once auto-sns-agent 7e1345d14 emptied it on 10-24. */
const SKILL_ROOTS = [".agents/skills", ".claude/skills-native", ".claude/rules"];

/** The script and every module it imports by a relative path at HEAD, so the archive runs it with its own imports (gh-annotate.mjs since 10-17). */
async function scriptWithImports(deps: Deps, entry: string): Promise<string[]> {
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.shift(); file; file = queue.shift()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const shown = await deps.exec("git", ["show", `HEAD:${file}`], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    if (shown.code !== 0) continue;
    for (const [, spec] of shown.stdout.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) queue.push(posix.join(posix.dirname(file), spec!));
  }
  return [...seen];
}

async function skillPathsAtHead(deps: Deps): Promise<ExecResult> {
  const dir = join(deps.scratchDir, `skill-paths-head-${process.pid}`);
  const tar = `${dir}.tar`;
  const gitDir = await deps.exec("git", ["rev-parse", "--absolute-git-dir"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
  if (gitDir.code !== 0) return gitDir;
  const scripts = await scriptWithImports(deps, SKILL_PATHS_SCRIPT);
  const roots = await deps.exec("git", ["ls-tree", "--name-only", "HEAD", "--", ...SKILL_ROOTS], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
  if (roots.code !== 0) return roots;
  const present = roots.stdout.split("\n").filter(root => SKILL_ROOTS.includes(root));
  try {
    for (const [file, args] of [["rm", ["-rf", dir, tar]], ["mkdir", ["-p", dir]],
      ["git", ["archive", "--format=tar", "-o", tar, "HEAD", "--", ...present, ...scripts, ":(glob)**/.gitignore"]],
      ["tar", ["-x", "-f", tar, "-C", dir]]] as const) {
      const step = await deps.exec(file, args, { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
      if (step.code !== 0) return step;
    }
    return await deps.exec("node", [SKILL_PATHS_SCRIPT, "--json"], { cwd: dir, env: { GIT_DIR: gitDir.stdout.trim(), GIT_WORK_TREE: dir }, timeoutMs: CALL_TIMEOUT_MS });
  } finally {
    await deps.exec("rm", ["-rf", dir, tar], { timeoutMs: CALL_TIMEOUT_MS });
  }
}
const setDiff = (a: Iterable<string>, b: Iterable<string>) => { const other = new Set(b); return [...new Set(a)].filter(item => !other.has(item)).sort(); };

/** A Sign in with Apple login: ChatGPT sends it to appleid.apple.com, which wants the Apple ID password and a 2FA code on the owner's devices (10-23, fhnyq29tw5). */
const APPLE_RELAY = "@privaterelay.appleid.com";

/**
 * How far ahead pool_claude flags a Claude refresh grant that is about to reach its fixed end. sieunpark77's grant ended at 05:13Z on 10-24 with
 * nothing flagged before it, and the owner's Mac, whose Aside runs the sign-in, sat offline 7 h that day; 48 h leaves a job room for both.
 */
export const GRANT_WARN_MS = 48 * 3_600_000;

/**
 * When each Claude account's refresh grant ends (claudeAiOauth.refreshTokenExpiresAt), read from the credential files pi-pool keeps where no
 * Keychain is; a Mac reads none. Until 11-05 this read the field at the file's top level, found none, and pool05@example.com's grant ended at
 * 02:58Z on 11-04 with nothing flagged.
 */
async function grantEnds(deps: Deps, ids: readonly string[]): Promise<Map<string, number>> {
  const secrets = join((deps.env ?? process.env).PI_POOL_DIR || join(deps.home, ".config/pi-pool"), "accounts/secrets");
  const ends = new Map<string, number>();
  await Promise.all(ids.map(async id => {
    try {
      const at = (JSON.parse(await deps.readFile(join(secrets, `pi-pool.anthropic.${id}`))) as { claudeAiOauth?: { refreshTokenExpiresAt?: unknown } }).claudeAiOauth?.refreshTokenExpiresAt;
      if (typeof at === "number") ends.set(id, at);
    } catch { /* no credential file here */ }
  }));
  return ends;
}

/** Each Claude account's organization uuid, read from pi-pool's account index, which `pi-pool ls` leaves out. */
async function accountOrgs(deps: Deps): Promise<Map<string, string>> {
  const index = join((deps.env ?? process.env).PI_POOL_DIR || join(deps.home, ".config/pi-pool"), "accounts/anthropic.json");
  const orgs = new Map<string, string>();
  try {
    const accounts = (JSON.parse(await deps.readFile(index)) as { accounts?: { id?: unknown; oauthAccount?: { organizationUuid?: unknown } }[] }).accounts ?? [];
    for (const account of accounts) {
      const org = account.oauthAccount?.organizationUuid;
      if (typeof account.id === "string" && typeof org === "string") orgs.set(account.id, org);
    }
  } catch { /* no index here */ }
  return orgs;
}

const utcMinute = (ms: number) => `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")}Z`;

/**
 * The sign-in prompts (src/sign-in-prompts.ts) that still hold: the file loses each of the provider's prompts whose account pi-pool lists and
 * no longer needs a sign-in (`needing`, lowercased emails), so a prompt reached before an account's last sign-in never makes a later one the
 * owner's.
 */
async function currentPrompts(deps: Deps, provider: string, rows: readonly { email?: string }[], needing: ReadonlySet<string>, found: readonly SignInPrompt[] = []): Promise<SignInPrompt[]> {
  const file = signInPromptsFile(deps.home);
  const prompts = parsePrompts(await deps.readFile(file).catch(() => undefined));
  const listed = new Set(rows.flatMap(row => row.email ? [row.email.toLowerCase()] : []));
  const kept = prompts.filter(row => row.provider !== provider || !listed.has(row.account.toLowerCase()) || needing.has(row.account.toLowerCase()));
  const added = found.filter(row => !promptFor(kept, row.provider, row.account));
  if (kept.length < prompts.length || added.length) await deps.writeFile(file, promptsText([...kept, ...added])).catch(() => undefined);
  return [...kept, ...added];
}

async function pool(deps: Deps, provider: "anthropic" | "openai-codex"): Promise<Outcome> {
  const result = await deps.exec("pi-pool", ["ls", "--json", ...(provider === "anthropic" ? [] : ["--provider", provider])], { timeoutMs: CALL_TIMEOUT_MS });
  if (result.code !== 0) return FAIL("agent", `pi-pool ls ${failText(result)}`, "reinstall pi-pool with packages/pi-pool/install.py in sieun-pi");
  type Row = { id?: string; email?: string; label?: string; tier?: string; usable?: boolean; reason?: string | null; cooldown_reason?: string | null; disabled?: boolean; limited_until?: number | null; cooldown_until?: number | null; windows?: { pct?: number | null; resets_at?: number | null }[] };
  const rows = (parseJson(result.stdout) as { rows?: Row[] }).rows ?? [];
  const live = rows.filter(row => row.disabled !== true);
  // A team org that already refuses a member for having no seat has more members than seats, so signing in a revoked member gives it no
  // seat either. On 10-29 the Virev admin moved seats from virev1 to virev10 to virev12 to virev20: three kept their login with no seat,
  // and six had their tokens revoked, which pool_claude read as six sign-ins to chase while only the owner's seat choice gives them room.
  const orgs = provider === "anthropic" ? await accountOrgs(deps) : new Map<string, string>();
  const orgOf = (row: Row) => row.id === undefined ? undefined : orgs.get(row.id);
  const seatless = new Set(live.filter(row => row.tier?.startsWith("team") && row.cooldown_reason === NO_SEAT).flatMap(row => orgOf(row) ?? []));
  const noSeat = live.filter(row => row.reason === "needs-reauth" && row.tier?.startsWith("team") && seatless.has(orgOf(row) ?? ""));
  const ends = provider === "anthropic" ? await grantEnds(deps, live.flatMap(row => row.reason !== "needs-reauth" && row.id ? [row.id] : [])) : new Map<string, number>();
  // A new sign-in gives an account whose organization refuses OAuth nothing to serve with, since only a seat or a paid plan lifts the refusal: on
  // 11-07 both owner-c@example.org logins sat in that cooldown, the personal Max plan unpaid by the owner's choice (t127) and the team one seatless
  // (t125), and their grant ends held skills_or_tools_to_fix at 1 for a sign-in no agent could make count.
  // The grant renewal (src/claude-grant-renewal.ts) signs each account in again before its end, so a grant end is a d5 fix only once the
  // renewal failed at it or cannot run: before it, from 11-13 to 11-16, a new account entered the 48 h window every day or two and one hand
  // sign-in per run never held skills_or_tools_to_fix at 0.
  const renewal = provider === "anthropic" ? parseRenewal(await deps.readFile(renewalStateFile(deps.home)).catch(() => undefined)) : undefined;
  const grantRows = live.flatMap(row => {
    const at = row.id === undefined ? undefined : ends.get(row.id);
    if (at === undefined) return [];
    const gap = row.cooldown_reason === NO_SEAT ? (at - deps.now() <= GRANT_WARN_MS ? "" : undefined) : renewalGap(renewal, row.email ?? "?", at, deps.now(), GRANT_WARN_MS);
    return gap === undefined ? [] : [{ row, gap, email: row.email ?? "?", text: `${row.email ?? "?"} (grant ends ${utcMinute(at)})`, label: `${row.label ?? row.email ?? "?"} (grant ends ${utcMinute(at)})` }];
  });
  const ending = grantRows.filter(entry => entry.row.cooldown_reason !== NO_SEAT).map(({ email, text }) => ({ email, text }));
  const gaps = [...new Set(grantRows.filter(entry => entry.row.cooldown_reason !== NO_SEAT).map(entry => `${entry.email}: ${entry.gap}`))];
  const renewalWords = gaps.length ? `; ${gaps.join("; ")}` : "";
  const refusedEnding = grantRows.filter(entry => entry.row.cooldown_reason === NO_SEAT).map(entry => entry.label);
  const needing = [...live.filter(row => row.reason === "needs-reauth" && !noSeat.includes(row)).map(row => ({ email: row.email ?? "?", text: row.email ?? "?" })), ...ending];
  // An account that needs a sign-in while its organization refuses OAuth has an unpaid plan, which a new sign-in only takes to claude.ai's
  // "Your subscription is paused" page, so the refusal is recorded as its payment prompt and outlives pi-pool's 24 h cooldown: on 11-13
  // pool08@example.com's grant ended at 10:09Z while its Max renewal sat declined on the owner's card (t78), and d5 read it as an agent's sign-in.
  const refusedAt = new Date(deps.now()).toISOString();
  const paused = live.filter(row => row.reason === "needs-reauth" && row.cooldown_reason === NO_SEAT && row.email && !noSeat.includes(row))
    .map((row): SignInPrompt => ({ provider, account: row.email!, prompt: "payment", at: refusedAt,
      where: `pi-pool's "${NO_SEAT}" refusal of ${row.email}'s ${row.tier ?? "plan"} login, which claude.ai gives a paused or unpaid plan`,
      evidence: `pi-pool ls --json cooldown_reason at ${utcMinute(deps.now())}` }));
  const prompts = await currentPrompts(deps, provider, rows, new Set(needing.map(entry => entry.email.toLowerCase())), paused);
  // An account whose sign-in reached claude.ai's "Your subscription is paused. Pay your invoice" page is off by the owner's standing choice,
  // since he answered each unpaid plan on For you with "Leave it unpaid for now" (t87), "Wait it out" (t92) and "Leave it as is" (t123):
  // from 11-03 pool04@example.com's payment prompt held owner_fixes at 1, which only his payment could move. It counts again once it no
  // longer needs a sign-in, because its record then drops.
  const unpaidPrompt = (email: string) => { const row = promptFor(prompts, provider, email); return row?.prompt === "payment" ? row : undefined; };
  const unpaid = needing.flatMap(entry => { const row = unpaidPrompt(entry.email); return row ? [`${entry.text} (subscription paused at ${utcMinute(Date.parse(row.at))})`] : []; });
  const reauth = needing.filter(entry => !unpaidPrompt(entry.email));
  const serving = live.filter(row => !unpaidPrompt(row.email ?? ""));
  const usable = live.filter(row => row.usable).length;
  const nowSec = deps.now() / 1000;
  const soon = live.some(row => [row.limited_until, row.cooldown_until, ...(row.windows ?? []).map(window => window.resets_at)]
    .some(at => typeof at === "number" && at > nowSec && at - nowSec <= 86_400));
  const unpaidWords = `${unpaid.join(", ")} off for an unpaid plan, which the owner chose to leave as it is (t87, t92, t123)`;
  const others = `${usable} of ${live.length} usable, ${rows.length - live.length} off${noSeat.length ? `, ${noSeat.length} revoked in a team with no free seat (${noSeat.map(row => row.email ?? "?").join(", ")}), which gain room only when the owner gives them a seat` : ""}${refusedEnding.length ? `, ${refusedEnding.join(", ")} refused by an organization that does not allow OAuth, which a new sign-in cannot fix until the owner gives it a seat or pays its plan (t125, t127)` : ""}`;
  const counts = unpaid.length ? `${others}, ${unpaidWords}` : others;
  if (reauth.length && reauth.every(entry => entry.text.endsWith(APPLE_RELAY))) return FAIL("owner", `${reauth.map(entry => entry.text).join(", ")} need a new sign-in (${counts})`,
    `the owner clicks Sign in again on the account in Settings, Accounts and signs in with Apple; Apple asks for his Apple ID password and a 2FA code on his devices, which no agent holds`);
  // An account whose sign-in by an agent reached a password, 2FA or passkey prompt (src/sign-in-prompts.ts) waits on the owner, and every
  // other one stays an agent fix: from 10-30 pool04@example.com's magic link sat in the owner's Gmail behind his passkey, and 6 runs in a
  // row started a job on it that could not act.
  const gated = reauth.flatMap(entry => { const row = promptFor(prompts, provider, entry.email); return row ? [`${entry.text}, whose sign-in reached ${promptWords(row)}`] : []; });
  const open = reauth.filter(entry => !promptFor(prompts, provider, entry.email)).map(entry => entry.text);
  if (reauth.length && !open.length) return FAIL("owner", `${gated.join("; ")}: waits on the owner (${counts})${renewalWords}`,
    `only the owner can pass that prompt, so it waits on him with no For you todo (c178); once he has, an agent finishes with \`pi-pool login <email> --provider ${provider}\`, and the prompt record drops itself when the account no longer needs a sign-in`);
  if (open.length) {
    // The fix never offers `pi-pool off`: jobs that followed it turned off krenerd77 (10-23 13:43Z) and sieunpark77 (10-25 19:49Z) after the
    // owner had turned them on in Settings, and he turned both on again at 12:12Z on 10-26.
    // Only a password, 2FA, key or macOS grant is the owner's fix, and a sign-in counts as one only once an agent's attempt reached its prompt
    // (c129): it runs in his Aside, which holds his Google login, since claude.ai showed the box Chrome an hCaptcha on its email link (us-metal02,
    // 10-24 12:36Z). With his Mac offline it stays an agent fix with the Mac's state in the detail, because 28 runs from 10-24 counted
    // sieunpark77's sign-in in owner_fixes, where no todo could hold it and the dead account fell out of skills_or_tools_to_fix.
    const mac = await macReach(deps);
    return FAIL("agent", `${open.join(", ")} need a new sign-in (${counts})${gated.length ? `; ${gated.join("; ")}: waits on the owner` : ""}${renewalWords}${mac.online ? "" : `; ${mac.detail}`}`,
      `rerun the grant renewal with \`docker compose -p box-sieun-pi -f ~/Documents/Github/auto-sns-agent/apps/infra/box/compose.sieun-pi.yml run --rm claude-grant-renew\` on us-metal02 (the job of the Komodo Procedure m02-claude-grant-renew) and read its output when the detail names a renewal gap; else copy a live login of the account if a box has one, else run \`pi-pool login <email> --provider ${provider}\` in the owner's Aside once his Mac is online; never \`pi-pool off\` the account, since he turns accounts on and off in Settings, Accounts and his last choice stands; when the attempt reaches a password, 2FA or passkey prompt, record it with \`node --import tsx scripts/sign-in-prompt.ts <email> --provider ${provider} --prompt <password|2fa|passkey> --where <page> --evidence <screenshot>\` in sieun-pi's user-history, which makes it the owner's item`);
  }
  // Every account used up its own window by real work and serves again at a known time, so nothing waits on a fix: on 11-01 sieunpark77's
  // Codex week, spent from 10-28 06:38Z to 10-31 00Z by two Prime chats and Vent's CLIProxy traffic, reset on 11-04, and the check called it
  // an agent fix for 4 runs.
  const spentUntil = (row: Row) => {
    const ends = [row.limited_until, ...(row.windows ?? []).filter(window => (window.pct ?? 0) >= 100).map(window => window.resets_at)]
      .filter((at): at is number => typeof at === "number" && at > nowSec);
    return ends.length ? Math.max(...ends) : undefined;
  };
  const spent = serving.map(row => ({ row, until: spentUntil(row) }));
  if (!usable && serving.length && spent.every(({ row, until }) => row.reason === "depleted" && until !== undefined)) {
    const first = Math.min(...spent.map(({ until }) => until!));
    return { status: "off", detail: `every live ${provider} account has used up its window (${spent.map(({ row, until }) => `${row.email ?? "?"} until ${utcMinute(until! * 1000)}`).join(", ")}; ${counts}), so the pool serves again at ${utcMinute(first * 1000)}` };
  }
  if (!usable && !soon) return FAIL("agent", `no ${provider} account is usable and none resets within 24 h (${counts})`, "read `pi-pool ls --json` and find why every account is stuck");
  if (unpaid.length) return { status: "off", detail: `${unpaidWords}; each counts again once it no longer needs a sign-in, as after he pays and it signs in again (${others})` };
  return PASS(counts);
}

/** The daemon's own session list, or why `prime-agent list --json` gave none. Only a running daemon answers it, idle sessions included. */
async function daemonSessions(deps: Deps): Promise<{ live: number; working: number } | string> {
  const result = await deps.exec(paths(deps).prime, ["list", "--json"], { timeoutMs: CALL_TIMEOUT_MS });
  if (result.code !== 0) return failText(result);
  let sessions: unknown;
  try { sessions = (parseJson(result.stdout) as { sessions?: unknown }).sessions; } catch { /* reported below */ }
  if (!Array.isArray(sessions)) return `no sessions list in ${brief(result.stdout, 120)}`;
  const rows = sessions as { lifecycle?: string; isSessionActive?: boolean }[];
  return { live: rows.filter(row => row.lifecycle === "live").length, working: rows.filter(row => row.isSessionActive).length };
}

async function cliLogin(deps: Deps, file: string, args: string[], ok: (result: ExecResult) => boolean, fix: string, cwd?: string): Promise<Outcome> {
  const result = await deps.exec(file, args, { ...(cwd ? { cwd } : {}), timeoutMs: CALL_TIMEOUT_MS });
  return result.code === 0 && ok(result) ? PASS(brief(both(result), 120)) : FAIL("agent", `${file} ${args.join(" ")}: ${failText(result)}`, fix);
}

/** railway prefers RAILWAY_API_TOKEN to the OAuth login in ~/.railway/config.json and passes on the login for an hour after each refresh, so a broken env token hid there on 10-18. With the token set, whoami runs under an empty HOME, so only the token can pass. */
/**
 * A key from the env, else from ~/.config/sieun-pi/agent.env (or SIEUN_PI_AGENT_ENV), parsed like systemd's EnvironmentFile as
 * skills/board/src/sieun_pi_agent_env.py does. On 11-03 the pi-host canary chat (sieun-pi-chat-pi.service), whose unit loads no
 * EnvironmentFile, ran railway_auth with no RAILWAY_API_TOKEN and failed on the empty OAuth login while the token in agent.env worked.
 */
async function agentEnvValue(deps: Deps, key: string): Promise<string | undefined> {
  const env = deps.env ?? process.env;
  if (env[key]) return env[key];
  const text = await deps.readFile(env.SIEUN_PI_AGENT_ENV || join(deps.home, ".config/sieun-pi/agent.env")).catch(() => "");
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const at = line.indexOf("=");
    if (at < 0 || line.startsWith("#") || line.startsWith(";") || line.slice(0, at).trim() !== key) continue;
    const value = line.slice(at + 1).trim();
    return value.length >= 2 && value[0] === value.at(-1) && (value[0] === '"' || value[0] === "'") ? value.slice(1, -1) : value;
  }
  return undefined;
}

async function railwayAuth(deps: Deps): Promise<Outcome> {
  const loggedIn = (result: ExecResult) => both(result).includes("Logged in as");
  const token = await agentEnvValue(deps, "RAILWAY_API_TOKEN");
  if (!token) return cliLogin(deps, "railway", ["whoami"], loggedIn, "run `railway login --browserless` in the owner's Aside browser");
  const env = { RAILWAY_API_TOKEN: token, RAILWAY_NO_AUTO_UPDATE: "1", HOME: join(deps.scratchDir, `railway-token-home-${process.pid}`) };
  const whoami = () => deps.exec("railway", ["whoami"], { env, timeoutMs: CALL_TIMEOUT_MS });
  const unreached = (result: ExecResult) => both(result).includes("error sending request");
  let result = await whoami();
  // On 10-26 at 13:52Z one run read "error sending request ... client error (Connect)" and told the job to mint a token; a re-run 9 min later passed.
  if (unreached(result)) result = await whoami();
  if (result.code === 0 && loggedIn(result)) return PASS(`RAILWAY_API_TOKEN: ${brief(both(result), 120)}`);
  if (unreached(result)) return FAIL("agent", `railway whoami with RAILWAY_API_TOKEN only: ${failText(result)}`, "the box did not reach backboard.railway.com twice, so the token was never read; check this box's network and DNS to backboard.railway.com and re-check");
  if (/[\s#"']/.test(token)) {
    return FAIL("agent", `railway whoami with RAILWAY_API_TOKEN only: ${failText(result)}`, `RAILWAY_API_TOKEN holds ${token.length} chars with a space, # or quote; move the inline comment in ~/.config/sieun-pi/agent.env and ~/.zshenv to its own line, since systemd EnvironmentFile keeps it in the value`);
  }
  const outage = railwayActiveIncidents(await (deps.fetchText?.(RAILWAY_STATUS) ?? Promise.resolve(""))).find(incident => /\bAPI\b/.test([incident.title, ...incident.components].join("\n")));
  if (outage) return { status: "off", detail: `Railway refuses RAILWAY_API_TOKEN during its open incident "${outage.title}" (since ${outage.createdAt.slice(0, 16).replace("T", " ")}Z, ${RAILWAY_STATUS}/incident/${outage.slug}); the token is read again once Railway resolves it` };
  return FAIL("agent", `railway whoami with RAILWAY_API_TOKEN only: ${failText(result)}`, "Railway refuses RAILWAY_API_TOKEN; mint an account token at https://railway.com/account/tokens and put it in ~/.config/sieun-pi/agent.env and ~/.zshenv");
}

const RAILWAY_STATUS = "https://status.railway.com";
export interface RailwayIncident { slug: string; title: string; createdAt: string; components: string[] }
/**
 * The unresolved incidents on status.railway.com, read from its server-rendered page. The site has no JSON or RSS feed (/api/v2/*.json and
 * feed.rss return the HTML app), and its loader data carries `activeIncidents:[{slug,title,createdAt,resolvedAt,components:[{name}],updates}]`.
 * A page it cannot read gives no incident, so railway_auth fails as before. On 10-21 a token that passed at 01:22Z read "Unauthorized" from 10:32Z
 * during "Dashboard and API unavailable, builds paused" (07:24Z), while railway.com/account/tokens still listed it.
 */
export function railwayActiveIncidents(html: string): RailwayIncident[] {
  const block = /activeIncidents:([\s\S]*?),recentIncidents:/.exec(html)?.[1] ?? "";
  const text = (raw: string) => { try { return JSON.parse(`"${raw}"`) as string; } catch { return raw; } };
  const field = (chunk: string, key: string) => text(new RegExp(`\\b${key}:"((?:[^"\\\\]|\\\\.)*)"`).exec(chunk)?.[1] ?? "");
  return block.split(/\bslug:"/).slice(1).flatMap(chunk => {
    if (!/\bresolvedAt:null\b/.test(chunk)) return [];
    const components = (/\bcomponents:([\s\S]*?)\bupdates:/.exec(chunk)?.[1] ?? "").matchAll(/\bname:"((?:[^"\\]|\\.)*)"/g);
    return [{ slug: chunk.slice(0, chunk.indexOf('"')), title: field(chunk, "title"), createdAt: field(chunk, "createdAt"), components: [...components].map(match => text(match[1]!)) }];
  });
}

async function dotenvFiles(deps: Deps): Promise<string[]> {
  const pick = (entries: Entry[]) => entries.filter(entry => entry.kind === "file" && entry.name.startsWith(".env") && entry.name !== ".env.keys" && !entry.name.endsWith(".example")).map(entry => entry.name);
  const files = pick(await deps.list(deps.repo));
  for (const app of (await deps.list(join(deps.repo, "apps"))).filter(entry => entry.kind === "dir"))
    files.push(...pick(await deps.list(join(deps.repo, "apps", app.name))).map(name => `apps/${app.name}/${name}`));
  return files.sort();
}
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const index = next++; out[index] = await fn(items[index]!); } }));
  return out;
}

/**
 * Whether the platform-hosts.json the c230 guards on this box read (the kernel DNS guard, the shell fetcher guard and the box Chrome, all from
 * the sieun-pi runtime, else the prime-sync checkout) equals auto-sns-agent's sirocco hosts.json at origin/staging. The guards read a copy, so
 * a hosts.json change on staging reached no guard until someone ran the sync by hand (Crawler guy, 12-01, rule 11). The fetch moves only the
 * origin/staging ref, never the auto-sns-agent working tree.
 */
export async function platformHosts(deps: Deps): Promise<Outcome> {
  const runtime = join(deps.home, ".local/share/sieun-pi-runtime/current");
  const root = await deps.exists(runtime) ? runtime : (JSON.parse(await deps.readFile(join(deps.home, ".config/prime-sync/sync.json"))) as { checkout: string }).checkout;
  const copy = join(root, "packages/sieun-rules/src/platform-hosts.json");
  let fix = "run `python3 packages/sieun-rules/scripts/sync-platform-hosts.py --ref origin/staging` in the sieun-pi checkout after `git fetch origin staging` in "
    + `${deps.repo}, commit packages/sieun-rules/src/platform-hosts.json and push main, which prime-sync installs; when the script names a match the guards cannot apply, teach the four readers in packages/sieun-rules/README.md first`;
  const fetched = await deps.exec("git", ["-C", deps.repo, "fetch", "--quiet", "origin", "staging"], { timeoutMs: CALL_TIMEOUT_MS });
  if (fetched.code !== 0) return FAIL("agent", `git fetch origin staging in ${deps.repo}: ${failText(fetched)}`, "read the git error in auto-sns-agent and fix the remote or the credentials");
  const check = (ref: string) => deps.exec("python3", ["-B", join(root, "packages/sieun-rules/scripts/sync-platform-hosts.py"), "--check", "--repo", deps.repo, "--ref", ref], { timeoutMs: CALL_TIMEOUT_MS });
  const result = await check("origin/staging");
  if (result.code === 0) return PASS(`${copy} equals sirocco hosts.json at origin/staging`);
  // 12-01: the copy took Crawler guy's Google pattern from dev/sieun 7fa0ab6d6 before its land, and a re-sync from staging would have dropped it.
  // A copy synced from a commit whose parent's hosts.json is staging's passes while it equals that commit: it is only ahead of staging. Lands
  // rewrite dev/sieun commits, so ancestry says nothing here.
  const from = /^auto-sns-agent \S+ at \S+ ([0-9a-f]{7,40})$/.exec((JSON.parse(await deps.readFile(copy).catch(() => "{}")) as { copied_from?: string }).copied_from ?? "")?.[1];
  if (from) {
    const same = await deps.exec("git", ["-C", deps.repo, "diff", "--quiet", `${from}^`, "origin/staging", "--", "packages/sirocco/src/sirocco/hosts.json"], { timeoutMs: CALL_TIMEOUT_MS });
    if (same.code === 0 && (await check(from)).code === 0)
      return PASS(`${copy} is ahead of origin/staging: it equals sirocco hosts.json at ${from}, whose parent's hosts.json is staging's`);
    fix = `sync from a ref that holds both ${from}'s and origin/staging's hosts.json changes, else ${fix}`;
  }
  return FAIL("agent", `${copy} differs from auto-sns-agent packages/sirocco/src/sirocco/hosts.json at origin/staging: ${brief(both(result).trim(), 400)}`, fix);
}

export const CHECKS: readonly Check[] = [
  { id: "cua_permissions", group: "computer use", tool: "cua-driver", hostTool: "cua-driver", run: async deps => {
    const ask = async () => {
      const result = await deps.exec(paths(deps).cua, ["permissions", "status", "--json"], { timeoutMs: CALL_TIMEOUT_MS });
      let status: { accessibility?: unknown; screen_recording?: unknown; daemon_running?: unknown; x11?: unknown; wayland?: unknown; atspi?: unknown } = {};
      try { status = parseJson(result.stdout) as typeof status; } catch { /* reported below */ }
      return { result, status };
    };
    let { result, status } = await ask();
    if (result.code === 127) return FAIL("agent", "cua-driver is not installed", "install it with `curl -fsSL https://cua.ai/driver/install.sh | bash`, then run `cua-driver permissions grant`");
    const started = status.daemon_running === false && await ensureCuaDaemon(deps);
    if (started) ({ result, status } = await ask());
    if (status.accessibility === true && status.screen_recording === true) return PASS(`accessibility and screen recording granted${started ? " (started the stopped daemon)" : ""}`);
    if (status.accessibility === false || status.screen_recording === false)
      return FAIL("owner", `accessibility ${status.accessibility}, screen recording ${status.screen_recording}`, "run `cua-driver permissions grant` and click the macOS dialogs");
    return FAIL("agent", `grant status unknown (${status.daemon_running === false ? "the daemon did not start within 15 s" : failText(result)})`,
      "start the daemon with `open -n -g -a CuaDriver --args serve`, read `cua-driver doctor`, and re-check");
  } },
  { id: "cua_mcp", group: "computer use", tool: "cua-driver MCP", hostTool: "cua-driver", run: async deps => {
    const server = await mcpServer(deps, "cua-driver");
    if (typeof server === "string") return missingServer("cua-driver", server);
    const answer = await deps.mcp(server.command, server.args ?? [], { name: "health_report", arguments: {} }, CALL_TIMEOUT_MS);
    if (answer.error) return FAIL("agent", `MCP ${answer.error}`, "start the daemon with `open -a CuaDriver` and re-check");
    const report = (answer.result as { structuredContent?: { overall?: string; checks?: { name?: string; status?: string; message?: string }[] } })?.structuredContent;
    const failing = (report?.checks ?? []).filter(check => check.status !== "pass" && check.status !== "skip");
    const stale = (server.disabledTools ?? []).filter(name => !answer.tools.includes(name));
    if (report?.overall !== "ok" || failing.length) {
      const tcc = failing.some(check => check.name?.startsWith("tcc_"));
      return FAIL(tcc ? "owner" : "agent", `health_report overall ${report?.overall ?? "missing"}: ${failing.map(check => `${check.name} ${check.status} (${brief(check.message ?? "", 80)})`).join("; ")}`,
        tcc ? "run `cua-driver permissions grant` and click the macOS dialogs" : "restart the daemon (`open -a CuaDriver`) and re-check");
    }
    if (stale.length) return FAIL("agent", `settings.json disabledTools names tools cua-driver no longer has: ${stale.join(", ")}`, "remove the stale names from mcpServers[\"cua-driver\"].disabledTools in ~/.prime/agent/settings.json");
    return PASS(`health ok, ${answer.tools.length} tools`);
  } },
  /**
   * A newer stable cua-driver is installed here, then the daemon restarts. Agents did this by hand on 10-14 (0.34.1 to 0.35.2) and 10-15 (0.35.2 to
   * 0.35.4, 8 s): the macOS grants stayed, and the only break was the daemon left stopped. Releases came every 1 to 2 days (0.31.0 on 10-10, 0.35.4 on 10-15).
   */
  { id: "cua_version", group: "computer use", tool: "cua-driver", hostTool: "cua-driver", first: true, run: async deps => {
    const result = await deps.exec(paths(deps).cua, ["check-update", "--json"], { timeoutMs: CALL_TIMEOUT_MS });
    let info: { update_available?: boolean; error?: unknown; current_version?: string; latest_version?: string } = {};
    try { info = parseJson(result.stdout) as typeof info; } catch { return FAIL("agent", `check-update gave no JSON (${failText(result)})`, "run `cua-driver check-update --json` and read the error"); }
    if (info.error) return FAIL("agent", `check-update error: ${brief(String(info.error), 200)}`, "run `cua-driver check-update --json` and read the error");
    if (info.update_available === false) return PASS(`latest ${info.current_version}`);
    const from = `${info.current_version} to ${info.latest_version}`;
    const apply = await deps.exec(paths(deps).cua, ["update", "--apply"], { timeoutMs: 60_000 });
    if (apply.code !== 0) return FAIL("agent", `cua-driver update --apply from ${from}: ${failText(apply)}`, "run `cua-driver update --apply` and read the installer error");
    await deps.exec(paths(deps).cua, ["stop"], { timeoutMs: CALL_TIMEOUT_MS });
    const version = (await deps.exec(paths(deps).cua, ["--version"], { timeoutMs: CALL_TIMEOUT_MS })).stdout.trim();
    if (!await ensureCuaDaemon(deps)) return FAIL("agent", `updated ${from} but the daemon did not start within 15 s`, "run `open -n -g -a CuaDriver --args serve` and read `cua-driver doctor`");
    if (info.latest_version && !version.includes(info.latest_version)) return FAIL("agent", `update --apply exited 0 but the binary says "${brief(version, 60)}", not ${info.latest_version}`,
      "run `cua-driver update --apply` and read the installer output");
    return PASS(`updated ${from} and restarted the daemon`);
  } },
  /**
   * Before the import, the check writes kernel-venv/.../00_sieun_pi_skills.pth (scripts/kernel-skill-paths.ts), which keeps every Python skill in
   * ~/.prime/agent/skills importable while Prime's kernel setup reinstalls it. On 10-18 websearch, board and aside_browser failed to import
   * from before 04:35 to 04:49 after such a reinstall (p254).
   */
  { id: "websearch_kernel", group: "web search", tool: "websearch skill", hostTool: "websearch", run: async deps => {
    const python = paths(deps).kernelPython;
    const pinned = deps.pinSkillPaths ? await deps.pinSkillPaths().catch((error: unknown) => error instanceof Error ? error : new Error(String(error))) : undefined;
    if (pinned instanceof Error) return FAIL("agent", `could not write ${PIN_FILE}: ${brief(pinned.message, 200)}`,
      "run `node --import tsx scripts/kernel-skill-paths.ts` in sieun-pi/legacy/prime/user-history and read the error");
    const pin = !pinned ? "" : !pinned.length ? `; the kernel venv has no lib/python3.*/site-packages for ${PIN_FILE}`
      : `; ${PIN_FILE} pins ${pinned[0]!.paths.length} skill source folders${pinned.some(result => result.written) ? " (written now)" : ""}`;
    const result = await deps.exec(python, ["-c", "import websearch,os;print(os.path.realpath(websearch.__file__))"], { timeoutMs: CALL_TIMEOUT_MS });
    const own = `${await deps.realpath(paths(deps).websearch)}/`;
    const where = result.stdout.trim();
    if (result.code === 0 && where.startsWith(own)) return PASS(`kernel loads ${where}${pin}`);
    if (/ModuleNotFoundError/.test(result.stderr)) return FAIL("agent", `the kernel has no websearch module${pin}`, `\`uv pip install --python ${python} -e ${paths(deps).websearch}\`, then re-check in a fresh kernel`);
    if (/prime-agent\/releases\//.test(where)) return FAIL("agent", `the kernel loads the bundled Serper copy ${where}, so \`await websearch(...)\` says it is not set up`,
      `\`uv pip uninstall --python ${python} prime-agent-skill-websearch\`, then re-check in a fresh kernel`);
    return FAIL("agent", `the kernel loads ${where || "nothing"} (${failText(result)})`, `make ${own} the only websearch install in the kernel venv`);
  } },
  /**
   * Runs the search in the kernel venv's python on the linked skill's source, which is how `await websearch(...)` runs. A runtime release has no
   * skill .venv, so on 10-27 the Mac's check spawned ~/.prime/agent/skills/websearch/.venv/bin/python and failed with ENOENT (exit 127).
   */
  { id: "websearch_query", group: "web search", tool: "Virev search API", hostTool: "websearch", run: async deps => {
    const skill = await deps.realpath(paths(deps).websearch);
    const code = (seconds: number) => `import asyncio,sys; sys.path.insert(0,${JSON.stringify(join(skill, "src"))}); from websearch import run; print(asyncio.run(run('Prime Intellect', num_results=3, timeout=${seconds})))`;
    const search = (seconds: number) => deps.exec(paths(deps).kernelPython, ["-c", code(seconds)], { timeoutMs: (seconds + 5) * 1000 });
    // Google on the Virev crawler drops for a few minutes at a time: 4 of 9 rechecks in
    // skills-and-tools.rechecks.jsonl (10-17 to 10-18) found it down, and each passed again
    // minutes later. One more query before failing keeps such a drop from flagging the box alone,
    // when the first answer leaves the check enough of its time for it.
    const down = /Google is unavailable on the Virev search backend right now \((HTTP .*?)\)\. No charge was taken/;
    const first = await search(SEARCH_TIMEOUT_S);
    // While the paid proxy is lapsed the crawler holds every search before it leaves (owner rule c230, 11-20), and the portal answers
    // 503 "upstream temporarily unavailable". No agent can fix that hold and a retry cannot pass, so it counts again once a proxy is picked.
    // From 11-23 19:34Z Vent's crawl switch also pauses the live reads of the key's workspace, the virev.ai dogfooding org, because the owner
    // allowed only paid crawl paths (#dev-app-search-prospect p42), and the portal answers 503 crawl_paused.
    const held = down.exec(both(first));
    if (held && WORKSPACE_HELD.test(held[1]!))
      return { status: "off", detail: `Google search is held because Virev pauses live reads of the key's workspace (owner p42, ${brief(held[1]!, 120)}), and it counts again once that pause lifts` };
    if (held && HELD_ANSWER.test(held[1]!))
      return { status: "off", detail: `Google search is held while the paid proxy is lapsed (c230, ${brief(held[1]!, 120)}), and it counts again once the owner picks a proxy` };
    const left = Math.floor((CHECK_TIMEOUT_MS - first.ms) / 1000) - 15;
    const result = down.test(both(first)) && left >= 10 ? await search(Math.min(left, SEARCH_TIMEOUT_S)) : first;
    const text = both(result);
    if (/no Virev API key|rejected the key \((401|403)|balance is empty \(402/.test(text))
      return FAIL("owner", brief(text.split("\n").find(line => /Virev/.test(line)) ?? text, 200), "put a working Virev API key in ~/.prime/agent/auth.json (virev) or top up its balance");
    // The Virev API checks each key in self-hosted convex-prod (https://convex.virev.ai) and answers this 503 when that call throws.
    if (/\(503\): API key checks are temporarily unavailable/.test(text))
      return FAIL("agent", brief(text.split("\n").find(line => /Virev/.test(line)) ?? text, 200),
        "read the api-portal key check error in auto-sns-agent apps/api-portal/src/lib/server/gateway.ts and the convex-prod logs");
    // A search that times out or finds Google down waits on the crawler, so an open step on any chat's board that names the route and has a
    // live job holds it (`searchFixStep`). On 11-07 d5's 18:19Z run failed on a ReadTimeout while the api portal's p164 job worked on prod
    // Google, and from 18:30Z prod searches took 8 to 21 s, and up to 60 s while a crawler process earned its Google cookie jar.
    const outage = down.exec(text);
    const timeout = result.code === 124 ? `timed out after ${result.ms} ms` : /Error searching for .*?: (\w*Timeout\w*)/.exec(text)?.[1];
    if (outage || timeout) {
      const detail = outage ? `Google is down on the Virev search backend (${brief(outage[1]!, 160)})` : `the search gave no answer in ${Math.round(result.ms / 1000)} s (${timeout})`;
      const fix = await (deps.searchFix ?? (async () => undefined))().catch(() => undefined);
      if (fix) return { status: "off", detail: `${detail}; held by ${fix.step} on thread ${fix.chat} (job ${fix.job}), a live fix for ${SEARCH_ROUTE}` };
      return FAIL("agent", detail, outage ? "report it to the crawler side; the key works"
        : `read the crawler-v3 serp lines for ${SEARCH_ROUTE} in otel.otel_logs (auto-sns-agent ops/bin/ch-ro) and send the cause to the Crawler VP; the key works`);
    }
    const results = /^Result \d+: /m.test(result.stdout);
    if (results && result.code === 0) return PASS(brief(result.stdout.split("\n").find(line => line.startsWith("Result 1:")) ?? "", 100));
    return FAIL("agent", `no results: ${failText(result)}`, `check that api.virev.ai answers and ${paths(deps).kernelPython} imports httpx`);
  } },
  { id: "aside_tabs", group: "browser", tool: "Aside browser MCP", hostTool: "aside", run: async deps => {
    const mac = await macReach(deps);
    if (!mac.online) return { status: "off", detail: mac.detail };
    const server = await mcpServer(deps, "aside");
    if (typeof server === "string") return missingServer("aside", server);
    const answer = await deps.mcp(server.command, server.args ?? [], { name: "repl", arguments: { title: "Skills duty probe",
      code: "const sdTabs = await listBrowserTabs(); console.log(JSON.stringify({count: sdTabs.length}))" } }, CALL_TIMEOUT_MS);
    if (answer.error && /ENOENT/.test(answer.error)) return FAIL("owner", `the Aside CLI is missing: ${answer.error}`, "reinstall Aside");
    const result = answer.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
    const text = result?.content?.[0]?.text ?? "";
    const count = Number(/"count"\s*:\s*(\d+)/.exec(text)?.[1] ?? NaN);
    if (!answer.error && result?.isError !== true && count >= 1) return PASS(`${count} tabs`);
    if (NO_ASIDE_WINDOW.test(text)) return { status: "off", detail: `the owner's Aside has no open window, so it answers again when he opens one: ${brief(text, 160)}` };
    return offIfMacGone(deps, FAIL("agent", answer.error ? `MCP ${answer.error}` : `repl gave ${brief(text || "no text", 200)}`, deps.platform === "linux"
      ? MAC_REACH_FIX : MAC_START_FIX));
  } },
  /**
 * A signed-out account is an agent's fix: on 11-10 a job signed u0 in again through the email code, read from his Gmail in Aside. Aside
 * had dropped the session itself on 11-07 06:35Z ("Token refresh rejected; clearing authenticated account state"), and its Google button
 * failed 5 of 5 tries with 409 "attempt expired" on daemon 1.26.1107.24. A timeout, an ssh failure or "Aside isn't running" (10-18 04:31Z
 * and 13:24Z) is a reach problem.
 */
  { id: "aside_account", group: "browser", tool: "Aside account", hostTool: "aside", run: async deps => {
    const mac = await macReach(deps);
    if (!mac.online) return { status: "off", detail: mac.detail };
    const result = await deps.exec("aside", ["account", "status"], { timeoutMs: CALL_TIMEOUT_MS });
    const line = /^\*\s+\S+\s+\S+@\S+\s+signed in.*$/m.exec(result.stdout);
    if (line) return PASS(brief(line[0], 100));
    if (result.code !== 0) return offIfMacGone(deps, FAIL("agent", `aside account status: ${failText(result)}`, deps.platform === "linux" ? MAC_REACH_FIX : MAC_START_FIX));
    return FAIL("agent", `aside account status shows no signed-in account: ${brief(both(result), 200)}`, ASIDE_SIGN_IN_FIX);
  } },
  { id: "prime_daemon", group: "prime skills", tool: "Prime daemon (agent-message, agent-observe, goal, heartbeat, compact, mcp)", run: async deps => {
    const result = await deps.exec(paths(deps).prime, ["status", "--json"], { timeoutMs: CALL_TIMEOUT_MS });
    let daemons: { isDefault?: boolean; status?: string; version?: string; pid?: number }[] = [];
    try { daemons = parseJson(result.stdout) as typeof daemons; } catch { /* reported below */ }
    const daemon = Array.isArray(daemons) ? daemons.find(entry => entry.isDefault) ?? (daemons.length === 1 ? daemons[0] : undefined) : undefined;
    const doctor = "run `prime-agent doctor --json` (read-only) and report; never doctor --fix or shutdown";
    // status reads a daemon stale with no version when its hello misses a 1.5 s wait, which a loaded box causes (prime-agent#1222). On 10-28 at
    // 21:55Z such a daemon answered list while none of its sessions was working, and a check that asked for a working session failed it.
    if (daemon?.status === "stale" && daemon.pid && daemon.version === undefined) {
      const sessions = await daemonSessions(deps);
      if (typeof sessions === "string") return FAIL("agent", `daemon pid ${daemon.pid} missed the status hello and \`prime-agent list --json\` failed: ${sessions}`, doctor);
      return PASS(`daemon pid ${daemon.pid} answers list with ${sessions.live} live sessions, ${sessions.working} working; status read stale because the hello missed its 1.5 s wait (prime-agent#1222)`);
    }
    if (daemon?.status !== "current") return FAIL("agent", `no current default daemon (${daemon ? `status ${daemon.status}${daemon.version ? `, version ${daemon.version}` : ""}` : failText(result)})`, doctor);
    const release = releaseVersion(basename(dirname(await deps.realpath(paths(deps).prime))));
    if (release && daemon.version !== release) return FAIL("owner", `the daemon runs ${daemon.version} and the installed release is ${release}`, "restart Prime Agent when no work is running");
    return PASS(`daemon ${daemon.version} pid ${daemon.pid}`);
  } },
  { id: "prime_sync", group: "prime skills", tool: "prime-sync (skills, rules and the sieun-pi runtime follow main)", run: async deps => {
    const share = join(deps.home, ".local/share/prime-sync");
    const fix = "find the runner (launchd com.sieun.prime-sync on the Mac, the Komodo Procedure m02-prime-sync on us-metal02), read the last lines of "
      + `${share}/sync.log and sync.err, fix the cause in sieun-pi components/prime-sync, then run its install.py --ref <main>`;
    let ranAt = NaN;
    try { ranAt = Date.parse((JSON.parse(await deps.readFile(join(share, "status.json"))) as { at?: string }).at ?? ""); } catch { /* reported below */ }
    if (Number.isNaN(ranAt)) return FAIL("agent", `no readable run time in ${share}/status.json`, fix);
    const ago = Math.round((deps.now() - ranAt) / 60_000);
    if (deps.now() - ranAt > PRIME_SYNC_STALE_MS) return FAIL("agent", `prime-sync last ran ${ago} min ago (${share}/status.json)`, fix);
    const checkout = (JSON.parse(await deps.readFile(join(deps.home, ".config/prime-sync/sync.json"))) as { checkout: string }).checkout;
    const git = (...args: string[]) => deps.exec("git", ["-C", checkout, ...args], { timeoutMs: CALL_TIMEOUT_MS });
    // 11-30: the box ran a sync.py copied at 10:54Z, so the runtime_paths change of 15:49Z did nothing there until a hand install.py at 16:15Z.
    const [ran, main] = await Promise.all([git("hash-object", join(share, "sync.py")), git("rev-parse", "origin/main:components/prime-sync/sync.py")]);
    if (ran.code === 0 && main.code === 0 && ran.stdout.trim() !== main.stdout.trim()) {
      const changed = Number((await git("log", "-1", "--format=%ct", "origin/main", "--", "components/prime-sync/sync.py")).stdout.trim()) * 1000;
      if (deps.now() - changed > PRIME_SYNC_STALE_MS) return FAIL("agent", `${share}/sync.py differs from origin/main's components/prime-sync/sync.py, changed ${Math.round((deps.now() - changed) / 60_000)} min ago`,
        `run \`python3 -B components/prime-sync/install.py --ref origin/main\` in ${checkout}`);
    }
    const runtime = join(deps.home, ".local/share/sieun-pi-runtime/current");
    if (!await deps.exists(runtime)) return PASS(`ran ${ago} min ago; skills link into the checkout`);
    const installed = (JSON.parse(await deps.readFile(join(runtime, "release.json"))) as { sha: string }).sha;
    if ((await git("merge-base", "--is-ancestor", installed, "origin/main")).code !== 0)
      return FAIL("agent", `the runtime is at ${installed.slice(0, 9)}, which origin/main does not hold, so prime-sync leaves it there`, `install main with \`node scripts/install-runtime.mjs --ref origin/main\` in ${checkout}`);
    const manifest = await git("show", "origin/main:install-manifest.json");
    if (manifest.code !== 0) return FAIL("agent", `git show origin/main:install-manifest.json failed in ${checkout}: ${manifest.stderr.trim()}`, fix);
    const paths = runtimePaths(manifest.stdout);
    const missed = (await git("log", "--format=%h %ct", `${installed}..origin/main`, "--", ...paths)).stdout.split("\n").filter(Boolean)
      .map(line => line.split(" ")).filter(([, at]) => deps.now() - Number(at) * 1000 > PRIME_SYNC_STALE_MS);
    if (missed.length) return FAIL("agent", `the runtime at ${installed.slice(0, 9)} lacks ${missed.length} commits of main that change one of the ${paths.length} paths install-manifest.json carries, older than ${PRIME_SYNC_STALE_MS / 60_000} min, oldest ${missed.at(-1)![0]}`, fix);
    return PASS(`ran ${ago} min ago; the runtime at ${installed.slice(0, 9)} has main's ${paths.length} runtime paths`);
  } },
  { id: "platform_hosts", group: "prime skills", tool: "platform-hosts.json, the c230 guards' copy of sirocco hosts.json", run: platformHosts },
  { id: "edit_cli", group: "prime skills", tool: "edit skill", run: async deps => {
    const file = join(deps.scratchDir, `skills-duty-edit-${process.pid}.txt`);
    await deps.writeFile(file, "skills-duty probe ALPHA\n");
    try {
      const result = await deps.exec(paths(deps).kernelEdit, ["--path", file, "--old-str", "ALPHA", "--new-str", "BETA"], { timeoutMs: CALL_TIMEOUT_MS });
      const after = (await deps.readFile(file)).trim();
      return result.code === 0 && after === "skills-duty probe BETA" ? PASS("edited a scratch file")
        : FAIL("agent", `edit ${failText(result)}; the file reads "${brief(after, 60)}"`, "start a fresh Prime session so the runtime reinstalls the kernel skills, then re-check");
    } finally { await deps.rm(file); }
  } },
  { id: "attach_image", group: "prime skills", tool: "attach-image skill", run: async deps => {
    const file = join(deps.scratchDir, `skills-duty-${process.pid}.png`);
    await deps.writeFile(file, Buffer.from(PNG_4X4, "base64"));
    try {
      const result = await deps.exec(paths(deps).kernelPython, ["-c", `from attach_image.attach_image import _validate_image as v; p,m,s,d=v(${JSON.stringify(file)}); print(m,s,d)`], { timeoutMs: CALL_TIMEOUT_MS });
      return /^image\/png \d+ \(4, 4\)/.test(result.stdout) ? PASS(result.stdout.trim())
        : FAIL("agent", `image check: ${failText(result)}`, "start a fresh Prime session so the runtime reinstalls the kernel skills, then re-check");
    } finally { await deps.rm(file); }
  } },
  { id: "skill_files", group: "prime skills", tool: "Prime skill folders", run: async deps => {
    const releaseSkills = join(dirname(await deps.realpath(paths(deps).prime)), "skills");
    const problems: string[] = [];
    for (const root of [paths(deps).userSkills, releaseSkills]) {
      for (const entry of await deps.list(root)) {
        if (entry.name.startsWith(".") || entry.name === "skills" || entry.kind === "file") continue;
        const folder = join(root, entry.name);
        if (entry.kind === "missing") { problems.push(`${folder} is a dangling link`); continue; }
        const text = await deps.readFile(join(folder, "SKILL.md")).catch(() => undefined);
        if (text === undefined) { problems.push(`${folder} has no SKILL.md`); continue; }
        const fields = frontmatter(text);
        if (fields.name !== entry.name) problems.push(`${folder}: frontmatter name "${fields.name ?? ""}" is not the folder name`);
        if (!fields.description?.trim()) problems.push(`${folder}: empty description`);
      }
    }
    // `-path` turns a skill off and `!glob` hides a pattern, so either one naming a folder that is gone changes nothing today and keeps the owner's
    // choice if the folder comes back (10-15: nine `-` entries for poteto skills the pack had removed). Only a `+path` or plain path must exist.
    // Prime resolves a relative plain or `+` entry against ~/.prime/agent (docs/settings.md, Resources), so sieun-pi config/settings.shared.json's
    // `../../Documents/Github/auto-sns-agent/...` entries load on both hosts; read against the release skills folder they failed on 11-29 and 11-30.
    const settings = JSON.parse(await deps.readFile(paths(deps).settings)) as { skills?: string[] };
    const agentDir = dirname(paths(deps).settings);
    const stale: string[] = [];
    let offForGone = 0;
    for (const raw of settings.skills ?? []) {
      if (raw.startsWith("!")) continue;
      const entry = raw.replace(/^[-+]/, "");
      const base = raw.startsWith("-") ? releaseSkills : agentDir;
      const full = entry.startsWith("/") ? entry : entry.startsWith("~/") ? join(deps.home, entry.slice(2)) : join(base, entry);
      if (await deps.exists(full)) continue;
      if (raw.startsWith("-")) offForGone++;
      else stale.push(raw);
    }
    if (stale.length) problems.push(`settings.json skills entries that load nothing: ${stale.join(", ")}`);
    return problems.length ? FAIL("agent", problems.join("; "), "fix the broken SKILL.md (commit in its repo) and delete the stale skills entries from ~/.prime/agent/settings.json")
      : PASS(`every skill folder and settings entry is valid${offForGone ? ` (${offForGone} off-switches name skills that are gone)` : ""}`);
  } },
  { id: "model_policy", group: "prime skills", tool: "pstack model policy", run: async deps => {
    const policy = JSON.parse(await deps.readFile(paths(deps).pstack)) as { roles?: Record<string, unknown>; policy?: { allowed?: string[] } };
    const selectors = new Set<string>();
    const add = (value: unknown): void => {
      if (typeof value === "string") selectors.add(value);
      else if (Array.isArray(value)) value.forEach(add);
      else if (isRecord(value) && typeof value.model === "string") selectors.add(value.model);
    };
    Object.values(policy.roles ?? {}).forEach(add);
    (policy.policy?.allowed ?? []).filter(name => name !== "inherit-parent").forEach(add);
    // No extension registers a provider, so --no-extensions lists the same 33 models; loading them took 2.8 of the call's 4.3 s of CPU on us-metal02 on 10-19.
    const result = await deps.exec(paths(deps).prime, ["--offline", "--no-extensions", "model", "list"], { timeoutMs: CALL_TIMEOUT_MS });
    if (result.code !== 0) return FAIL("agent", `model list ${failText(result)}`, "run `prime-agent --offline model list` and read the error");
    const listed = new Set(result.stdout.split("\n").slice(1).map(line => line.trim().split(/\s+/)).filter(cols => cols.length >= 2).map(([provider, model]) => `${provider}/${model}`));
    const missing = [...selectors].filter(selector => !listed.has(selector));
    return missing.length ? FAIL("agent", `pstack-models.json names models this Mac cannot reach: ${missing.join(", ")}`, "point those roles at a listed allowed model with the setup-pstack skill")
      : PASS(`${selectors.size} models listed`);
  } },
  { id: "pool_claude", group: "accounts", tool: "pi-pool Claude accounts", run: deps => pool(deps, "anthropic") },
  { id: "pool_codex", group: "accounts", tool: "pi-pool Codex accounts", run: deps => pool(deps, "openai-codex") },
  { id: "claude_cli", group: "peers", tool: "claude CLI", run: async deps => {
    const result = await deps.exec("claude", ["auth", "status"], { timeoutMs: CALL_TIMEOUT_MS });
    let status: { loggedIn?: boolean; email?: string; subscriptionType?: string } = {};
    try { status = parseJson(result.stdout) as typeof status; } catch { /* reported below */ }
    const renew = "run `docker compose -p box-sieun-pi -f ~/Documents/Github/auto-sns-agent/apps/infra/box/compose.sieun-pi.yml run --rm claude-grant-renew` on us-metal02 (the job of the Komodo Procedure m02-claude-grant-renew), which signs the CLI in again through the owner's Aside, and read its output; a password prompt makes it an owner item";
    if (status.loggedIn !== true) return FAIL("agent", `claude auth status: ${failText(result)}`, renew);
    // On 11-16 the CLI's grant ended at 03:53Z with nothing flagged and the CLI blanked its tokens at 06:27Z, so its grant end counts like a pool account's.
    let end: unknown;
    try { end = (JSON.parse(await deps.readFile(join(deps.home, ".claude/.credentials.json"))) as { claudeAiOauth?: { refreshTokenExpiresAt?: unknown } }).claudeAiOauth?.refreshTokenExpiresAt; } catch { /* a Mac keeps it in the Keychain */ }
    const gap = typeof end === "number" ? renewalGap(parseRenewal(await deps.readFile(renewalStateFile(deps.home)).catch(() => undefined)), CLI_KEY, end, deps.now(), GRANT_WARN_MS) : undefined;
    return gap === undefined ? PASS(`${status.email} ${status.subscriptionType}`)
      : FAIL("agent", `${status.email}'s CLI grant ends ${utcMinute(end as number)}; ${gap}`, renew);
  } },
  { id: "claude_peer", group: "peers", tool: "claude-sdk-session.py", run: async deps => {
    const result = await deps.exec("uv", ["run", "--script", "scripts/claude-sdk-session.py", "--help"], { cwd: deps.repo, timeoutMs: 60_000 });
    return result.code === 0 && result.stdout.includes("usage: claude-sdk-session.py") ? PASS("--help starts")
      : FAIL("agent", `claude-sdk-session.py --help: ${failText(result)}`, "fix the script's inline dependency or the uv cache");
  } },
  { id: "codex_cli", group: "peers", tool: "codex CLI", run: deps => cliLogin(deps, "codex", ["login", "status"], result => both(result).includes("Logged in"),
    "run `docker compose -p box-sieun-pi -f ~/Documents/Github/auto-sns-agent/apps/infra/box/compose.sieun-pi.yml run --rm codex-pool-auth` on us-metal02 (the job of the Komodo Procedure m02-codex-pool-auth), which writes ~/.codex/auth.json from the pi-pool Codex account it names (deploy/linux/codex-pool-auth), and read its output if pi-pool refuses") },
  { id: "gh_auth", group: "service clis", tool: "gh", run: deps => cliLogin(deps, "gh", ["auth", "status"], result => both(result).includes("Logged in to github.com"), "run `gh auth login --web` in the owner's Aside browser") },
  { id: "vercel_auth", group: "service clis", tool: "vercel", run: deps => cliLogin(deps, "vercel", ["whoami"], () => true, "run `vercel login` in the owner's Aside browser") },
  { id: "railway_auth", group: "service clis", tool: "railway", run: railwayAuth },
  { id: "ssh_metal", group: "service clis", tool: "ssh us-metal01", run: async deps => {
    const result = await deps.exec("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", METAL_HOST, "true"], { timeoutMs: CALL_TIMEOUT_MS });
    if (result.code === 0) return PASS(`${METAL_HOST} answers`);
    if (/Permission denied/.test(result.stderr)) return FAIL("owner", `ssh ${METAL_HOST}: ${brief(result.stderr, 200)}`, "put this Mac's ssh key on us-metal01");
    return FAIL("agent", `ssh ${METAL_HOST}: ${failText(result)}`, "check the network path to us-metal01");
  } },
  { id: "dotenvx_keys", group: "service clis", tool: "dotenvx keys", run: async deps => {
    const files = await dotenvFiles(deps);
    const counts = await mapLimit(files, 6, async file => {
      const result = await deps.exec("dotenvx", ["get", "-f", file], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
      try {
        const values = parseJson(result.stdout);
        if (!isRecord(values)) throw new Error("not an object");
        return { file, encrypted: Object.values(values).filter(value => typeof value === "string" && value.startsWith("encrypted:")).length };
      } catch { return { file, error: result.code === 124 ? "timed out" : `exit ${result.code}, no JSON object` }; }
    });
    const locked = counts.filter(count => count.encrypted);
    const broken = counts.filter(count => count.error);
    if (locked.length) return FAIL("owner", `values still encrypted: ${locked.map(count => `${count.file} (${count.encrypted})`).join(", ")}`, "restore the matching .env.keys file; it is the only copy of the private key");
    if (broken.length) return FAIL("agent", `dotenvx get failed: ${broken.map(count => `${count.file} (${count.error})`).join(", ")}`, "run `dotenvx get -f <file>` in auto-sns-agent and read the error");
    return PASS(`${files.length} files decrypt`);
  } },
  { id: "skill_reader", group: "repo skills", tool: "read-skill.mjs", run: async deps => {
    const result = await deps.exec("node", ["scripts/skills/read-skill.mjs", "apps/llm-wiki"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    // Since auto-sns-agent 5af5a2efa7 (12-06) the reader opens with one "[read-skill] <path>: <size>" line before the file text.
    const read = result.code === 0 && result.stdout.replace(/^\[read-skill\][^\n]*\n/, "").startsWith("---\nname: llm-wiki");
    if (read && !result.stderr.trim()) return PASS("read apps/llm-wiki and recorded the view");
    // The reader keeps the view in wiki.db when the llm-wiki server does not answer, so the skill read works and no view is lost (10-12 and 10-15 runs).
    // The wiki server being down is the Local dev servers duty's miss, not a skill fault.
    if (read && /recorded offline/.test(result.stderr)) return PASS(`read apps/llm-wiki; the view waits in wiki.db (${brief(result.stderr.replace(/^\[read-skill\]\s*/, ""), 120)})`);
    return FAIL("agent", `read-skill.mjs apps/llm-wiki: ${failText(result)}`, "fix the skill reader (a missing import usually needs `pnpm install`)");
  } },
  { id: "skill_ids", group: "repo skills", tool: "skill resolver", run: async deps => {
    const resolve = await deps.loadResolver(deps.repo);
    const links = (await deps.list(join(deps.repo, ".claude/skills"))).map(entry => entry.name).filter(name => name !== "README.md");
    const ids = [...links, ...await skillMapIds(deps)];
    const bad: string[] = [];
    for (const id of ids) await resolve(deps.repo, id).catch((error: unknown) => { bad.push(`${id} (${brief(error instanceof Error ? error.message : String(error), 80)})`); });
    return bad.length ? FAIL("agent", `ids that do not resolve: ${bad.join(", ")}`, "run scripts/skills/sync-claude-skills.sh and node scripts/skills/generate-skill-map.mjs, then commit")
      : PASS(`${ids.length} ids resolve`);
  } },
  { id: "claude_skill_links", group: "repo skills", tool: "sync-claude-skills.sh", run: async deps => {
    const result = await deps.exec("bash", ["scripts/skills/sync-claude-skills.sh", "--check"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    if (result.code === 0) return PASS("links in sync");
    const lines = both(result).split("\n").filter(line => line.startsWith("FAIL"));
    return FAIL("agent", lines.length ? lines.join("; ") : failText(result), "run scripts/skills/sync-claude-skills.sh without --check and commit the links");
  } },
  { id: "claude_links_committed", group: "repo skills", tool: "git HEAD skill links", run: async deps => {
    const skills = await deps.exec("git", ["ls-tree", "-r", "--name-only", "HEAD", "--", ".agents/skills", ".claude/skills-native"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    const links = await deps.exec("git", ["ls-tree", "--name-only", "HEAD", "--", ".claude/skills/"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    if (skills.code !== 0 || links.code !== 0) return FAIL("agent", `git ls-tree: ${failText(skills.code ? skills : links)}`, "run git ls-tree in auto-sns-agent and read the error");
    const expected = skills.stdout.split("\n").flatMap(line => {
      const repoSkill = /^\.agents\/skills\/(.+\/.+)\/SKILL\.md$/.exec(line)?.[1];
      if (repoSkill) return [repoSkill.replaceAll("/", "-")];
      return /^\.claude\/skills-native\/([^/]+)\/SKILL\.md$/.exec(line)?.slice(1, 2) ?? [];
    });
    const actual = links.stdout.split("\n").map(line => line.replace(/^\.claude\/skills\//, "").trim()).filter(name => name && name !== "README.md");
    const missing = setDiff(expected, actual);
    const extra = setDiff(actual, expected);
    return missing.length || extra.length ? FAIL("agent", [missing.length && `links missing from HEAD: ${missing.join(", ")}`, extra.length && `links in HEAD with no skill: ${extra.join(", ")}`].filter(Boolean).join("; "),
      "commit the link changes with `node scripts/repo/agent/commit.mjs` (check `node scripts/repo/agent/whose.mjs` first)") : PASS(`${actual.length} committed links match`);
  } },
  { id: "skill_map", group: "repo skills", tool: "skill-map.md at HEAD", run: async deps => {
    const tree = await deps.exec("git", ["ls-tree", "-r", "--name-only", "HEAD", "--", ".agents/skills", ".claude/skills-native"], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    const shown = await deps.exec("git", ["show", `HEAD:${SKILL_MAP}`], { cwd: deps.repo, timeoutMs: CALL_TIMEOUT_MS });
    if (tree.code !== 0 || shown.code !== 0) return FAIL("agent", `git: ${failText(tree.code ? tree : shown)}`, "run git ls-tree and git show HEAD in auto-sns-agent and read the error");
    const folders = headSkillIds(tree.stdout);
    const map = mapIds(shown.stdout);
    const missing = setDiff(folders, map);
    const extra = setDiff(map, folders);
    return missing.length || extra.length ? FAIL("agent", [missing.length && `map lacks ${missing.join(", ")}`, extra.length && `map lists removed ${extra.join(", ")}`].filter(Boolean).join("; "),
      "run `node scripts/skills/generate-skill-map.mjs` and commit the map") : PASS(`${map.length} skills mapped`);
  } },
  { id: "skill_paths", group: "repo skills", tool: "check-skill-paths.mjs at HEAD", run: async deps => {
    const result = await skillPathsAtHead(deps);
    let dead: unknown;
    try { dead = parseJson(result.stdout); } catch { return FAIL("agent", `check-skill-paths: ${failText(result)}`, "run `node scripts/ci/check-skill-paths.mjs` and read the error"); }
    return Array.isArray(dead) && !dead.length ? PASS("no dead paths")
      : FAIL("agent", `dead paths in skills: ${brief(JSON.stringify(dead), 400)}`, "fix the skill text to name paths that exist");
  } },
];

export interface CheckResult { check: Check; outcome: Outcome; ms: number }

/** Runs the `first` checks in parallel, then the rest in parallel, in CHECKS order; a thrown error or a check past its cap is that check's agent failure, never the run's. */
export async function runChecks(deps: Deps, checks: readonly Check[] = CHECKS): Promise<CheckResult[]> {
  const firsts = await Promise.all(checks.filter(check => check.first).map(check => runOne(deps, check)));
  const rest = await Promise.all(checks.filter(check => !check.first).map(check => runOne(deps, check)));
  return checks.map(check => (check.first ? firsts : rest).find(result => result.check === check)!);
}

async function runOne(deps: Deps, check: Check): Promise<CheckResult> {
  const start = deps.now();
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the check ran past ${CHECK_TIMEOUT_MS} ms`)), CHECK_TIMEOUT_MS); });
  const outcome = await Promise.race([check.run(deps), cap]).catch((error: unknown): Outcome =>
    FAIL("agent", error instanceof Error ? error.message : String(error), "find why the check itself broke")).finally(() => clearTimeout(timer));
  return { check, outcome, ms: deps.now() - start };
}

/** One check's result as `--results` prints it and Settings > Tools and skills shows it. */
export interface CheckReport { id: string; group: Group; tool: string; status: Outcome["status"]; detail: string; fix?: string; ms: number }
export const checkReport = ({ check, outcome, ms }: CheckResult): CheckReport =>
  ({ id: check.id, group: check.group, tool: check.tool, status: outcome.status, detail: outcome.detail, ...(outcome.status === "fail" ? { fix: outcome.fix } : {}), ms });

/** CHECKS without the ones for tools this box is not meant to have (its `tools` in hosts.json); a box missing from hosts.json runs them all. */
export async function hostChecks(load: typeof loadHosts = loadHosts): Promise<Check[]> {
  const registry = await load().catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  const tools = hostTools(registry ? selfHost(registry) : null);
  return CHECKS.filter(check => !check.hostTool || tools.includes(check.hostTool));
}

/** Where a `--only` re-check is recorded, in the chat's duties folder, so Settings can show that a daily run's failures were fixed. */
export const RECHECKS_FILE = "skills-and-tools.rechecks.jsonl";
/** One `--only` re-check: when it ran and each check's outcome. */
export interface Recheck { at: number; results: { id: string; status: Outcome["status"]; detail: string }[] }
export const recheckRecord = (results: readonly CheckResult[], at: number): Recheck =>
  ({ at, results: results.map(({ check, outcome }) => ({ id: check.id, status: outcome.status, detail: outcome.detail })) });

export function toOutput(results: readonly CheckResult[], at: number): PrecheckOutput {
  const failed = results.filter(result => result.outcome.status === "fail");
  const metrics = {
    checks_failed: failed.length,
    owner_fixes: failed.filter(result => result.outcome.status === "fail" && result.outcome.fixer === "owner").length,
    cua_failed: failed.filter(result => result.check.group === "computer use").length,
    websearch_failed: failed.filter(result => result.check.group === "web search").length,
    checks_run: results.length,
  };
  const flagged: FlaggedSlice[] = results.flatMap(({ check, outcome }): FlaggedSlice[] => {
    const name = `${check.id} (${check.tool})`;
    if (outcome.status === "fail") {
      const fix = `. Fix: ${outcome.fix}`.slice(0, 300);
      return [{ at, kind: `fail_${outcome.fixer}`, item: check.id, excerpt: `${`${name}: ${outcome.detail}`.slice(0, 600 - fix.length)}${fix}` }];
    }
    if (outcome.status === "off") return [{ at, kind: "off", item: check.id, excerpt: `${name}: ${outcome.detail}`.slice(0, 600) }];
    return [];
  });
  const passed = results.filter(result => result.outcome.status === "pass").map(result => `${result.check.id} ${result.ms}ms`);
  if (passed.length) flagged.push({ at, kind: "passed", excerpt: passed.join(", ") });
  return { metrics, flagged };
}

/**
 * PATH for every program the checks start: the :5182 server's own PATH is unknown, so it is set here. Kernel CLIs are called by absolute path.
 */
export function searchPath(home: string): string {
  const nvm = join(home, ".nvm/versions/node");
  const nodes = existsSync(nvm) ? readdirSync(nvm).map(version => join(nvm, version, "bin")) : [];
  return [join(home, ".local/bin"), "/opt/homebrew/bin", ...nodes, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
}

/** Kills the program's whole process group, so a wrapper's children die with it. */
const killGroup = (pid: number | undefined) => { try { if (pid) process.kill(-pid, "SIGKILL"); } catch { /* already gone */ } };

export function realExec(path: string): Deps["exec"] {
  return (file, args, options) => new Promise(resolve => {
    const start = Date.now();
    let stdout = "", stderr = "", done = false;
    const finish = (code: number) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, stderr, ms: Date.now() - start }); };
    const child = spawn(file, [...args], { cwd: options.cwd, env: { ...process.env, ...options.env, PATH: path }, detached: true,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const timer = setTimeout(() => { killGroup(child.pid); finish(124); }, options.timeoutMs);
    child.stdout!.on("data", chunk => { stdout += chunk; });
    child.stderr!.on("data", chunk => { stderr += chunk; });
    child.on("error", (error: NodeJS.ErrnoException) => { stderr += error.message; finish(error.code === "ENOENT" ? 127 : 1); });
    child.on("close", code => finish(code ?? 1));
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

/** Raw MCP over stdio: initialize, notifications/initialized, tools/list, then the optional tools/call, then stdin ends. Never throws. */
export function realMcp(path: string): Deps["mcp"] {
  return (command, args, call, timeoutMs) => new Promise(resolve => {
    const out: McpResult = { tools: [] };
    let done = false, buffer = "", nextId = 0;
    const waiting = new Map<number, (message: { result?: Record<string, unknown>; error?: { message?: string } }) => void>();
    const child = spawn(command, [...args], { env: { ...process.env, PATH: path }, detached: true, stdio: ["pipe", "pipe", "ignore"] });
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) out.error = error;
      child.stdin!.end();
      setTimeout(() => killGroup(child.pid), error ? 0 : 500).unref();
      resolve(out);
    };
    const timer = setTimeout(() => finish(`no answer within ${timeoutMs} ms`), timeoutMs);
    const send = (method: string, params: unknown) => new Promise<{ result?: Record<string, unknown>; error?: { message?: string } }>(answer => {
      const id = ++nextId;
      waiting.set(id, answer);
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
    child.stdin!.on("error", () => { /* the server exited; the exit handler reports it */ });
    child.on("error", error => finish(error.message));
    child.on("exit", code => finish(`the server exited with code ${code} before answering`));
    child.stdout!.on("data", chunk => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
        try { message = JSON.parse(line); } catch { continue; }
        if (typeof message.id === "number") { waiting.get(message.id)?.(message); waiting.delete(message.id); }
      }
    });
    void (async () => {
      const init = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "skills-duty", version: "0" } });
      if (init.error) return finish(`initialize: ${init.error.message}`);
      const serverName = (init.result?.serverInfo as { name?: string } | undefined)?.name;
      if (serverName) out.serverName = serverName;
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      const list = await send("tools/list", {});
      if (list.error) return finish(`tools/list: ${list.error.message}`);
      out.tools = ((list.result?.tools ?? []) as { name: string }[]).map(tool => tool.name);
      if (call) {
        const answer = await send("tools/call", call);
        if (answer.error) return finish(`tools/call ${call.name}: ${answer.error.message}`);
        out.result = answer.result;
      }
      finish();
    })();
  });
}

export function realDeps(scratchDir: string): Deps {
  const home = homedir();
  const path = searchPath(home);
  return {
    exec: realExec(path),
    mcp: realMcp(path),
    readFile: file => readFile(file, "utf8"),
    writeFile: (file, text) => writeFile(file, text),
    rm: file => rm(file, { force: true }),
    exists: file => stat(file).then(() => true, () => false),
    realpath: file => realpath(file),
    list: async folder => Promise.all((await readdir(folder).catch(() => [] as string[])).map(async name => {
      const info = await stat(join(folder, name)).catch(() => undefined);
      return { name, kind: !info ? "missing" : info.isDirectory() ? "dir" : "file" } as Entry;
    })),
    loadResolver: async repo => ((await import(pathToFileURL(join(repo, "scripts/skills/skill-observability.mjs")).href)) as { resolveSkill: SkillResolver }).resolveSkill,
    home,
    repo: process.env.HARNESS_REPO || join(home, "Documents/Github/auto-sns-agent"),
    scratchDir,
    now: Date.now,
    platform: process.platform,
    pinSkillPaths: () => pinSkillPaths({ home }),
    fetchText: url => fetch(url, { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) }).then(response => response.ok ? response.text() : "").catch(() => ""),
    searchFix: () => liveSearchFix(join(home, ".prime/agent/browser-chat")),
  };
}

/** Every board in the chat service's data folder, null where one does not read. */
async function readBoards(dataDir: string): Promise<(readonly [string, ChatBoard | null])[]> {
  const store = new BoardStore(dataDir);
  const chats = (await readdir(join(dataDir, "boards")).catch(() => [] as string[])).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5));
  return Promise.all(chats.map(async chat => [chat, await store.read(chat).catch(() => null)] as const));
}

/** `searchFixStep` over every board in the chat service's data folder, with the duty runner's own liveness read. */
async function liveSearchFix(dataDir: string): Promise<SearchFix | undefined> {
  const boards = await readBoards(dataDir);
  let rows: Promise<ReturnType<typeof sessionRows>> | undefined;
  const live = fixLiveReader({ rows: () => rows ??= daemonList().then(sessionRows), asleep: async now => (await pendingWakes(join(dataDir, "wakes"), now)).map(wake => wake.session),
    pool: async () => [], held: () => [] });
  return searchFixStep(boards, live);
}

/**
 * The Skills and tools duty's output with the harness check folded in (`--with-harness`): the owner merged Skills and harness into it on 10-16.
 * `skills_or_tools_to_fix` is the headline, every tool check that fails with a fix an agent can make plus every skill to prune (and, in
 * `main`, every installed SKILL.md over BLOAT_BYTES from `withSkillSizes`); a fail only
 * the owner can fix counts in `owner_fixes` alone, since on 10-24 pool_codex's Apple sign-in held the headline at 1 for 10 runs that no agent
 * could move. Both outputs' other metrics and flagged items stay. A harness check that failed to run is one flagged item and counts as one to
 * fix, so a broken check never reads green.
 */
export function withHarness(tools: PrecheckOutput, harness: PrecheckOutput | Error): PrecheckOutput {
  const agentFixes = (tools.metrics.checks_failed ?? 0) - (tools.metrics.owner_fixes ?? 0);
  if (harness instanceof Error) {
    return { metrics: { ...tools.metrics, skills_or_tools_to_fix: agentFixes + 1 },
      flagged: [...tools.flagged ?? [], { kind: "harness_error", excerpt: `The skills and cache check (harness-health.ts) did not run: ${harness.message}` }] };
  }
  // The harness check's lastEventAt (repeat_corrections_7d, cache_break_share_24h) goes through, or d9 reads those windows as lagging.
  const lastEventAt = { ...harness.lastEventAt, ...tools.lastEventAt };
  return { metrics: { ...harness.metrics, ...tools.metrics, skills_or_tools_to_fix: agentFixes + (harness.metrics.skills_to_prune ?? 0) },
    flagged: [...tools.flagged ?? [], ...harness.flagged ?? []], ...Object.keys(lastEventAt).length ? { lastEventAt } : {} };
}

/** An installed SKILL.md and its bytes. */
export interface SkillSize { file: string; bytes: number }

/**
 * Every installed SKILL.md over BLOAT_BYTES, the line Settings > Skills calls bloated: the folders in ~/.prime/agent/skills and the plain or
 * `+` skill entries of ~/.prime/agent/settings.json, resolved against ~/.prime/agent as Prime does. On 11-30 a fold of four skills took
 * poteto-mode to 12,949 bytes, and only the Skills page showed it until agent factory cut it to 11,182 on 12-01.
 */
export async function oversizeSkills(deps: Deps): Promise<SkillSize[]> {
  const root = paths(deps).userSkills;
  const folders = (await deps.list(root)).filter(entry => entry.kind === "dir" && !entry.name.startsWith(".")).map(entry => join(root, entry.name));
  const settings = JSON.parse(await deps.readFile(paths(deps).settings)) as { skills?: string[] };
  const agentDir = dirname(paths(deps).settings);
  for (const raw of settings.skills ?? []) {
    if (raw.startsWith("!") || raw.startsWith("-")) continue;
    const entry = raw.replace(/^\+/, "");
    folders.push(entry.startsWith("/") ? entry : entry.startsWith("~/") ? join(deps.home, entry.slice(2)) : join(agentDir, entry));
  }
  const sizes = await Promise.all(folders.map(async folder => {
    const file = folder.endsWith(".md") ? folder : join(folder, "SKILL.md");
    const text = await deps.readFile(file).catch(() => undefined);
    return text === undefined ? [] : [{ file, bytes: Buffer.byteLength(text) }];
  }));
  return sizes.flat().filter(size => size.bytes > BLOAT_BYTES);
}

/**
 * The output with each installed SKILL.md over BLOAT_BYTES counted in `skills_or_tools_to_fix` and named in one flagged item; a size scan
 * that failed counts as one to fix, so a broken scan never reads green.
 */
export function withSkillSizes(output: PrecheckOutput, oversize: readonly SkillSize[] | Error): PrecheckOutput {
  const line = BLOAT_BYTES.toLocaleString("en-US");
  const flagged: FlaggedSlice[] = oversize instanceof Error
    ? [{ kind: "skill_size_error", excerpt: `The SKILL.md size scan did not run: ${oversize.message}`.slice(0, 600) }]
    : oversize.map(({ file, bytes }) => ({ kind: "skill_over_size", item: file,
      excerpt: `${file} is ${bytes.toLocaleString("en-US")} bytes, over the ${line} bytes Settings > Skills calls bloated. Fix: move its detail into that skill's references/ folder.` }));
  const toFix = oversize instanceof Error ? 1 : oversize.length;
  return { ...output, metrics: { ...output.metrics, skills_over_size: oversize instanceof Error ? 0 : oversize.length, skills_or_tools_to_fix: (output.metrics.skills_or_tools_to_fix ?? 0) + toFix },
    flagged: [...output.flagged ?? [], ...flagged] };
}

/** Runs harness-health.ts next to the tool checks, with its own output file, and reads what it wrote. */
function runHarness(scratch: string): Promise<PrecheckOutput | Error> {
  const output = join(scratch, `harness-${process.pid}.json`);
  return new Promise(resolve => {
    const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "harness-health.ts")], { env: { ...process.env, OUTPUT_FILE: output }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-500); });
    child.on("error", error => resolve(error));
    child.on("close", code => {
      if (code !== 0) { resolve(new Error(`exit ${code}: ${stderr.trim()}`)); return; }
      readFile(output, "utf8").then(text => { void rm(output, { force: true }); resolve(JSON.parse(text) as PrecheckOutput); }, error => resolve(error as Error));
    });
  });
}

async function main(): Promise<void> {
  const onlyAt = process.argv.indexOf("--only");
  const only = onlyAt >= 0 ? new Set((process.argv[onlyAt + 1] ?? "").split(",").map(id => id.trim()).filter(Boolean)) : undefined;
  const unknown = only ? [...only].filter(id => !CHECKS.some(check => check.id === id)) : [];
  if (unknown.length) { process.stderr.write(`skills-and-tools: unknown check ids ${unknown.join(", ")}; known: ${CHECKS.map(check => check.id).join(", ")}\n`); process.exit(2); }
  const stateFile = process.env.STATE_FILE;
  const deps = realDeps(stateFile ? dirname(stateFile) : tmpdir());
  if (process.argv.includes("--results")) {
    const results = await runChecks(deps, only ? CHECKS.filter(check => only.has(check.id)) : await hostChecks());
    process.stdout.write(JSON.stringify(results.map(checkReport)) + "\n");
    process.exit(0);
  }
  const harness = !only && process.argv.includes("--with-harness") ? runHarness(deps.scratchDir) : null;
  const results = await runChecks(deps, only ? CHECKS.filter(check => only.has(check.id)) : await hostChecks());
  const output = harness ? withSkillSizes(withHarness(toOutput(results, deps.now()), await harness), await oversizeSkills(deps).catch((error: Error) => error))
    : toOutput(results, deps.now());
  if (only) await appendFile(process.env.RECHECKS_FILE || join(deps.home, ".prime/agent/browser-chat/duties", RECHECKS_FILE), JSON.stringify(recheckRecord(results, deps.now())) + "\n", { mode: 0o600 });
  const text = JSON.stringify(output, null, 2) + "\n";
  if (process.env.OUTPUT_FILE) await writeFile(process.env.OUTPUT_FILE, text);
  else process.stdout.write(text);
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
