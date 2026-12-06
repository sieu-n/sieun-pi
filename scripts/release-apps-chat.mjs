#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prune } from "./release-prune.mjs";
import { owesRestart } from "./release-unit-start.mjs";
import { baseOf, changedTests, check, checkTests, http1FetchCheck, liveLine, namedTestRun, parsers, rangeOf, recordTestReds } from "./release-checks.mjs";

const USAGE = `usage: node scripts/release-apps-chat.mjs <commit|release-id> [--now] [--rollback] [--no-restart] [--repo <dir>]
       node scripts/release-apps-chat.mjs <commit> --checks-only
       node scripts/release-apps-chat.mjs --tests <repo path>,... --before <release folder or id>

Builds ~/.local/share/sieun-pi-apps-chat/release-<sha7> from the commit, points current at it and reloads the systemd user unit
sieun-pi-apps-chat.service (apps/chat on 127.0.0.1:5184), whose server hands the port held by sieun-pi-apps-chat.socket to a successor on the new
release (apps/chat/server/handoff.ts). It never touches sieun-pi-chat.service (:5182), sieun-pi-chat-pi.service (:5183) or the Prime daemon.
The rules follow scripts/release-chat.mjs.
1. One release runs at a time through <home>/release.lock; a lock whose pid is gone is taken over, and a waiting release's
   release.lock.<pid> draft whose pid is gone is removed.
2. The commit must be on origin's main, fetched at the start: push it first.
3. A commit that does not descend from the live release's commit is refused, so a late release never rolls back a newer one; --rollback allows it,
   and --rollback onto a release folder already built skips the origin check.
4. A commit the live release holds already ends as done once the unit's main process runs from the live release, and the lock's holder releases
   the newest commit a waiting release asked for when that one holds its own, so releases queued behind one lock start the unit once. When the
   main process runs from another release, as after a --no-restart release that took a waiting release's commit, the run starts the live one.
   It also restarts the unit when systemd started it before its installed unit file was written, as after a --no-restart release that
   installed a changed unit (scripts/release-unit-start.mjs).
APPS_CHAT_RELEASE_HOME, APPS_CHAT_RELEASE_UNIT and APPS_CHAT_RELEASE_PORT point it at another release folder, unit and port, as the hand-over
rig's release race does (apps/chat/scripts/handoff-rig/release-race.mjs); the defaults are the live ones.
The build copies the commit with git archive, runs npm ci in apps/chat and apps/chat/web, the gates and npm run build in apps/chat/web.
The gates run in that copy, which holds only the commit, and a failed one ends the command with exit 1 before anything goes live: the
test that each service imports utils/http1-fetch/http1-fetch.mjs first, the server typecheck, test/server/fixture.test.ts and the page type
check (npm run check in apps/chat/web). Their last lines name each failing
file with the commit of the released range that last changed it (scripts/release-checks.mjs).
The tests stop no release. Once the release serves, the command lets go of the lock and runs, in the release folder, the
apps/chat/test/**/*.test.ts files that changed since the release before or that import or name a file that did. Its last lines list each
test file the range broke, with its failing test and the commit that last changed it, each file that was red on the release before too,
each file that flaked and each that passed when run alone; then "live, with N red test file(s) and M that flaked: <file> red from this range, <file> red before this range" and exit 0. The same list is in
<release folder>/test-reds.json ("done": false while the tests run) and as one line per release in ~/work/apps-chat-release-tests/last.jsonl.
--tests runs the named test files on the live release instead of a range, with --before, the release before it, as the baseline, takes no lock
and changes no release. It writes <release folder>/test-reds-named.json and a journal line whose "files" clears each named file that passes
from the daily review's red light, for a file no release ran since it failed (scripts/release-checks.mjs namedTestRun).
--checks-only runs the gates and those tests in a copy of any commit of this checkout, pushed or not, takes no lock, builds, flips and
starts nothing, and exits 1 on a failed gate or a test file the commit broke, so a job can run them before its push. When the release's deploy/linux service or socket unit differs from ~/.config/systemd/user, it
installs it, runs daemon-reload and restarts the unit instead of a reload, and it removes the socket unit when the release has none. Then it checks
that a new main process runs from the release, answers GET http://127.0.0.1:5184/api/ready and stays up for 8 s; when it does not, current goes
back to the release before and the command exits 5.
A release asked for within 30 min (JOIN_MS) of the unit's last start by a release joins one release instead of starting the unit
itself. It checks only rules 2 and 3 on its commit and runs no gate or test, adds the commit to <home>/due.json and ends with exit 0
and a line naming the due time, the unit <unit>-due-<HHMM>z and its log <home>/due-<HHMM>z.log, which ends with an exit=<code> line. The
first one to join starts that unit, which at the due time runs this script with --due: it releases origin main's tip with every gate and
test above, unless the release the unit's main process runs holds every joined commit by then (current when none runs). A commit on main that fails a gate stops that whole release, and
the due log names it. To have your own commit checked before it joins, run --checks-only <sha> first.
--now starts the unit at once and names its caller in the log, for a broken live app or a fix the owner waits on. --rollback never
joins. A --no-restart release that points current at a commit whose server files differ from the release the unit runs joins the
release due then, else starts one due 30 min after its own run, so current names what the server runs again by then.
Prints the live release id on the last line, and nothing on stdout when it joined. Exit 1 on a failed build step, 2 on bad usage, 3 on a refused rollback, 4 on a commit not on origin main,
5 on a start that did not stay up.`;

const UNIT = process.env.APPS_CHAT_RELEASE_UNIT ?? "sieun-pi-apps-chat.service";
/** The port's socket unit, which keeps 127.0.0.1:5184 open across restarts and hand-overs (deploy/linux/sieun-pi-apps-chat.socket). */
const SOCKET = UNIT.replace(/\.service$/, ".socket");
const PORT = Number(process.env.APPS_CHAT_RELEASE_PORT ?? 5184);
const RELEASE_NAME = /^release-([0-9a-f]{7,40})$/;
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"].includes(key)));
const log = message => process.stderr.write(`release-apps-chat: ${message}\n`);
/**
 * A release asked for this soon after the unit's last start joins one release at the end of the window (p550). Each start reloads the
 * owner's open page, about 2 s and a whole hello: 237 starts in the 7 days to 12-03, which this window would have made 134 at a mean wait of 13 min.
 */
const JOIN_MS = 30 * 60_000;
/** Who asked for the release: the pi-host job or session tag of the caller's environment (owner-tag.ts), else the user. */
const caller = () => process.env.LC_PRIME_JOB ?? process.env.LC_PRIME_SESSION ?? process.env.USER ?? "unknown";

class Refused extends Error {}
class Unpublished extends Error {}
class UsageError extends Error {}
class NotUp extends Error {}

function parseArgs(argv) {
  const options = { target: null, rollback: false, restart: true, repo: resolve(dirname(fileURLToPath(import.meta.url)), "..") };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--rollback") options.rollback = true;
    else if (arg === "--no-restart") options.restart = false;
    else if (arg === "--checks-only") options.checksOnly = true;
    else if (arg === "--now") options.now = true;
    else if (arg === "--due") options.due = true;
    else if (arg === "--repo") options.repo = resolve(argv[++i] ?? "");
    else if (arg === "--tests") options.tests = (argv[++i] ?? "").split(",").filter(Boolean);
    else if (arg === "--before") options.before = argv[++i];
    else if (arg === "-h" || arg === "--help") { console.log(USAGE); process.exit(0); }
    else if (arg.startsWith("-") || options.target) throw new UsageError(`unexpected argument ${arg}`);
    else options.target = arg;
  }
  if (options.tests) {
    if (options.target || !options.before) throw new UsageError("--tests takes no commit and needs --before <release folder or id>");
    return options;
  }
  if (options.due) {
    if (options.target) throw new UsageError("--due takes no commit: it releases origin main's tip");
    return options;
  }
  if (!options.target) throw new UsageError("name the commit to release");
  return options;
}

const git = (repo, args) => {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv });
  return result.status === 0 ? result.stdout.trim() : null;
};
const contains = (repo, outer, inner) => spawnSync("git", ["-C", repo, "merge-base", "--is-ancestor", inner, outer], { env: gitEnv }).status === 0;

function run(command, args, cwd, env = gitEnv) {
  log(`${command} ${args.join(" ")} (in ${cwd})`);
  const result = spawnSync(command, args, { cwd, stdio: ["ignore", process.stderr, process.stderr], env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal ?? result.status})`);
}

const liveRelease = home => { try { return readlinkSync(join(home, "current")); } catch { return null; } };
function releaseCommit(repo, dir) {
  try { return git(repo, ["rev-parse", "--verify", "--quiet", `${JSON.parse(readFileSync(join(dir, "release.json"), "utf8")).sha}^{commit}`]); } catch {}
  const match = RELEASE_NAME.exec(basename(dir));
  return match ? git(repo, ["rev-parse", "--verify", "--quiet", `${match[1]}^{commit}`]) : null;
}

/**
 * Refused unless `sha` holds the live release's commit, or --rollback. Returns the live release when it holds `sha` already, such as one a
 * release queued behind the same lock made, else null.
 */
function checkNewer(repo, home, sha, rollback) {
  const live = liveRelease(home);
  if (!live || rollback) return null;
  const liveSha = releaseCommit(repo, resolve(home, live));
  if (!liveSha) throw new Refused(`current points at ${live}, whose commit is not in ${repo}; pass --rollback to replace it anyway`);
  if (contains(repo, liveSha, sha)) return live;
  if (!contains(repo, sha, liveSha)) throw new Refused(`${sha.slice(0, 7)} does not descend from the live ${live} (${liveSha.slice(0, 7)}); pass --rollback to go back on purpose`);
  return null;
}

/** The commit of origin's main as fetched now, into a ref of this process's own. */
function originMain(repo) {
  const ref = `refs/release-apps-chat/origin-main-${process.pid}`;
  const fetched = spawnSync("git", ["-C", repo, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/heads/main:${ref}`], { encoding: "utf8", env: gitEnv });
  try {
    if (fetched.status !== 0) throw new Unpublished(`could not fetch origin main (${fetched.stderr.trim().split("\n").pop()}); retry when origin answers`);
    return git(repo, ["rev-parse", ref]);
  } finally {
    spawnSync("git", ["-C", repo, "update-ref", "-d", ref], { env: gitEnv });
  }
}

/** Unpublished unless `sha` is on origin's main as fetched now. */
function checkPublished(repo, sha) {
  if (!contains(repo, originMain(repo), sha)) throw new Unpublished(`${sha.slice(0, 7)} is not on origin/main; push it to main first, then release it`);
}

/**
 * The newest commit a release waiting for the lock asked for, when it holds `sha` and every other waiting one. On 11-22 the unit started 70
 * times, nearly all from 65 releases that separate jobs ran one after another through the lock, each of a newer main that held the one
 * before; the holder now releases the newest once and the waiting ones end as done (`checkNewer`).
 */
function newestWaiting(repo, home, sha) {
  const waiting = readdirSync(home).filter(entry => entry.startsWith("release.lock.")).flatMap(entry => {
    try {
      const request = JSON.parse(readFileSync(join(home, entry), "utf8"));
      return request.pid !== process.pid && !request.rollback && typeof request.sha === "string" && alive(request.pid) ? [request.sha] : [];
    } catch { return []; }
  });
  const later = [...new Set(waiting)].filter(other => other !== sha && contains(repo, other, sha));
  return later.find(other => later.every(each => contains(repo, other, each))) ?? null;
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; } };

/** Takes <home>/release.lock, waiting while a live process holds it. */
async function takeLock(home, request) {
  const lock = join(home, "release.lock");
  const draft = `${lock}.${process.pid}`;
  const body = `${JSON.stringify(request)}\n`;
  writeFileSync(draft, body);
  // A release killed while it waited skips the finally below and leaves its draft, as two from 11-21 did; drop each draft whose pid is gone.
  for (const entry of readdirSync(home)) {
    const pid = Number(/^release\.lock\.(\d+)$/.exec(entry)?.[1]);
    if (pid && !alive(pid)) rmSync(join(home, entry), { force: true });
  }
  let told = false;
  try {
    for (;;) {
      try { linkSync(draft, lock); break; } catch (error) { if (error.code !== "EEXIST") throw error; }
      let held = "";
      try { held = readFileSync(lock, "utf8"); } catch { continue; }
      let holder = null;
      try { holder = JSON.parse(held); } catch {}
      if (!holder || !alive(holder.pid)) {
        try { if (readFileSync(lock, "utf8") === held) unlinkSync(lock); } catch {}
        log(`took over a stale lock (${held.trim() || "empty"})`);
        continue;
      }
      if (!told) { log(`waiting for the release of ${String(holder.sha).slice(0, 7)} by pid ${holder.pid}`); told = true; }
      await new Promise(done => setTimeout(done, 500));
    }
  } finally { rmSync(draft, { force: true }); }
  const release = () => { try { if (readFileSync(lock, "utf8") === body) unlinkSync(lock); } catch {} };
  process.on("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { release(); process.exit(1); });
  return release;
}

/**
 * Each package.json above an archived path, so the release reads a file as the same kind of module, ES or CommonJS, as the checkout does.
 * Without packages/pi-host/package.json the server typecheck built fence.ts as CommonJS and failed bde91af78 with TS1470, which the checkout's tsc passed.
 */
function packageFiles(repo, sha, paths) {
  const listed = spawnSync("git", ["-C", repo, "ls-tree", "-r", "-z", "--name-only", sha], { env: gitEnv, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const tracked = new Set(listed.stdout.split("\0").filter(file => file.endsWith("package.json")));
  const found = new Set();
  for (const file of paths) {
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const pkg = dir === "." ? "package.json" : `${dir}/package.json`;
      if (tracked.has(pkg)) found.add(pkg);
      if (dir === ".") break;
    }
  }
  return [...found];
}

/** The repo paths a release copies from `sha`: the server's files outside apps/chat, its service units, and each package.json above them. */
export function archivePaths(repo, sha) {
  // A commit from before the hand-over holds no socket unit, and git archive fails on a path the commit lacks.
  const socket = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:deploy/linux/${SOCKET}`], { env: gitEnv }).status === 0 ? [`deploy/linux/${SOCKET}`] : [];
  // server/skills-model.ts reads which skills each sw factory thread kind lists from pi-host's own two lists (skill-lists.ts), so the
  // Skills page's "seen by" rows have one source; a commit from before the lists holds no such file.
  const lists = "packages/pi-host/src/durable/skill-lists.ts";
  const skillLists = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${lists}`], { env: gitEnv }).status === 0 ? [lists] : [];
  const http1Fetch = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:utils/http1-fetch`], { env: gitEnv }).status === 0 ? ["utils/http1-fetch"] : [];
  // test/server/thread-so-far-held.test.ts reads COLD_MS from cache-shape.ts; without it the test failed in every release since 1b4887d (p517).
  const shape = "packages/pi-host/src/durable/cache-shape.ts";
  const cacheShape = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${shape}`], { env: gitEnv }).status === 0 ? [shape] : [];
  const fence = ["packages/pi-host/src/durable/fence.ts", "packages/pi-host/src/durable/fence-net.ts", "packages/pi-host/src/durable/fence-bin/net-init"];
  const fenceFiles = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${fence[0]}`], { env: gitEnv }).status === 0 ? fence : [];
  // fence.ts makes a test agent's own corrections copy with own-ledger.ts; a commit from before it holds no such file.
  const ownLedger = "packages/pi-host/src/durable/own-ledger.ts";
  const ownLedgerFiles = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${ownLedger}`], { env: gitEnv }).status === 0 ? [ownLedger] : [];
  // fence-net.ts writes a test agent's egress log by fence-log.ts's path, and server/agents.ts and the relay's op remove it there.
  const egressLog = "packages/pi-host/src/durable/fence-log.ts";
  const egressFiles = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${egressLog}`], { env: gitEnv }).status === 0 ? [egressLog] : [];
  // fence-net.ts takes its unit options from unit-bind.ts since 8dd388bc4; without it every release failed its type check on 12-04.
  const unitBind = "packages/pi-host/src/durable/unit-bind.ts";
  const unitBindFiles = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${unitBind}`], { env: gitEnv }).status === 0 ? [unitBind] : [];
  const definitions = ["apps/wiki/src/lib/definitions.mjs", "apps/wiki/src/lib/code-text.mjs"];
  const wikiDefinitions = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${definitions[0]}`], { env: gitEnv }).status === 0 ? definitions : [];
  // scripts/duties/wiki-leftovers.ts and core-wiki.ts map a wiki path to disk with the engine's own mountRootOf (12-06, agent factory's c283 tidy job).
  const mountRoot = "apps/wiki/src/lib/server/mount-root.ts";
  const wikiMountRoot = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${mountRoot}`], { env: gitEnv }).status === 0 ? [mountRoot] : [];
  // server/app.ts stamps a script's agent message with the header pi-host's sends carry (pi-rlm header.ts, p617); pi-rlm's package.json
  // makes it an ES module.
  const busHeader = ["packages/pi-rlm/src/core/bus/header.ts", "packages/pi-rlm/package.json"];
  const busHeaderFiles = spawnSync("git", ["-C", repo, "cat-file", "-e", `${sha}:${busHeader[0]}`], { env: gitEnv }).status === 0 ? busHeader : [];
  const paths = ["apps/chat", "config/allowed-models.ts", "packages/pi-host/src/durable/index-db.ts", "deploy/linux/sieun-pi-apps-chat.service", ...socket, ...skillLists, ...cacheShape,
    // scripts/duties/relay-posts.ts counts room posts with pi-host's relay words, the ones its comm guard refuses.
    "packages/pi-host/src/durable/relay-line.ts",
    // It reads an owner post as asking the way the comm guard does (comm-guard.ts asks), so a progress post that answers him is no relay.
    "packages/pi-host/src/durable/comm-guard.ts",
    // server/agent-folder.ts lists a folder's instruction files with the function pi-host's prompt loads them by.
    "packages/pi-host/src/durable/context-files.ts",
    // server/fence-guard.ts names a test agent's calls by pi-host's header, and server/boards.ts runs its duty helpers under pi-host's fence.
    ...fenceFiles, ...egressFiles, ...ownLedgerFiles, ...unitBindFiles,
    // server/app.ts holds an agent's long or table edit with the room's word cap and note that tell_owner uses (long-edit.ts).
    "packages/pi-host/src/durable/long-edit.ts",
    ...busHeaderFiles,
    // server/http.ts and server/request-log.ts name the code that held a stalled loop with pi-host's stall profiler.
    "packages/pi-host/src/stall-profile.ts",
    // server/skills-review.ts deletes and restores harness notes through pi-harness's store, under the lock every harness writer takes.
    "packages/pi-harness/src/core/store.ts", "packages/pi-harness/src/core/lock.ts",
    // The agent memory store (memory.sqlite), which store.ts, the Memory tab's routes and duties d3 and area-review read.
    "packages/pi-harness/src/core/memory-store.ts",
    // The fixture server's skills DB scans its throwaway tree with the real scanner (server/skills-db-fixture.ts).
    "scripts/skills-inventory.py", "scripts/skills_usage.py",
    // server/host/relay-host.ts speaks the agent relay's frames as agents/protocol.ts defines them, and the legacy shared types the step rules
    // import (server/step-owners.ts) name host-stats.ts's machine view.
    "components/prime-relay",
    // server/wakes.ts imports today's chat's wake ticker, server/accounts.ts its pool code and server/step-owners.ts d9's step rules
    // (src/apps-step-owners.ts) as they are, so the release takes all of src; its package.json makes those files ES modules.
    "legacy/prime/user-history/package.json", "legacy/prime/user-history/src",
    // scripts/duties/app-looks.ts names the types of the box browser and of API portal's sloppy UI read, which the server typecheck resolves.
    "legacy/prime/user-history/scripts/duties/box-browser.ts", "legacy/prime/user-history/scripts/duties/portal-sloppy-ui.ts",
    // server/main.ts imports utils/http1-fetch/http1-fetch.mjs first, and the gates run its entries test on the commit.
    ...http1Fetch,
    // scripts/duties/docs-current.ts (d6) reads a page's `path::name` source refs with the wiki's own definitionCode.
    ...wikiDefinitions, ...wikiMountRoot];
  return [...paths, ...packageFiles(repo, sha, paths)];
}

async function archive(repo, sha, into) {
  const tar = spawn("tar", ["-x", "-C", into], { stdio: ["pipe", "inherit", "inherit"] });
  const source = spawn("git", ["-C", repo, "archive", "--format=tar", sha, ...archivePaths(repo, sha)], { stdio: ["ignore", "pipe", "inherit"], env: gitEnv });
  source.stdout.pipe(tar.stdin);
  const codes = await Promise.all([source, tar].map(child => new Promise(done => child.on("close", done))));
  if (codes.some(code => code !== 0)) throw new Error(`git archive ${sha} | tar -x failed (${codes.join(", ")})`);
}

/**
 * PATH and the locale from this shell, and a HOME and TMPDIR of their own, so the checks see no agent socket, token or session dir. The
 * folders are /tmp/x<pid>/h, t, c, k and r, which spell no word: on 11-29 the "rel" of /tmp/apps-chat-release-<pid>/tmp gave
 * search-same-results.test.ts a 30th hit for q=rel, since its threads' folders lay under TMPDIR.
 */
const checkRoot = () => join("/tmp", `x${process.pid}`);
function checkEnv(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|LANG|LANGUAGE|LC_[A-Z]+|TZ|TERM|USER|LOGNAME|SHELL)$/.test(key)));
  for (const [key, dir] of Object.entries({ HOME: "h", TMPDIR: "t", XDG_CONFIG_HOME: "c", XDG_CACHE_HOME: "k", XDG_RUNTIME_DIR: "r" })) {
    env[key] = join(root, dir);
    mkdirSync(env[key], { recursive: true, mode: 0o700 });
  }
  env.npm_config_cache = join(homedir(), ".npm");
  return env;
}

/**
 * The test files a release's copy cannot run, each for the repo file it needs and `archive` leaves out. They run in the checkout only, and a
 * release that changes one says so. On 11-29 these three failed alone in release-ae53182 with ERR_MODULE_NOT_FOUND
 * (~/work/p457-loud-checks/a/apps-chat-alone.tsv).
 */
const NEEDS_CHECKOUT = new Map([
  ["test/server/docs-current.test.ts", "it runs packages/pi-host code with pi-host's own node_modules"],
  ["test/server/models-run.test.ts", "it imports packages/pi-host/src/durable/models.ts, which needs pi-host's pi-ai"],
  ["test/server/owner-style.test.ts", "it reads packages/pi-host/src/durable/agent-profile.ts"],
]);

/** The folder, commit and range a release of `sha` is compared with: the live release, or nothing when none is live. */
function comparedWith(repo, home, live, sha) {
  const liveSha = live && releaseCommit(repo, resolve(home, live));
  const from = baseOf(repo, liveSha, sha);
  return { from, range: rangeOf(from, sha), baseline: liveSha ? { tree: resolve(home, live), cwd: resolve(home, live, "apps/chat"), sha: liveSha } : undefined };
}

/**
 * The gates of the commit `sha` in its copy `tree`, each of which ends the command on a failure (scripts/release-checks.mjs): the http1
 * fetch entries test, the server typecheck, the fixture test and the page type check.
 */
async function gates(repo, home, tree, env, sha) {
  const app = join(tree, "apps/chat");
  const web = join(app, "web");
  const common = { tree, repo, range: comparedWith(repo, home, liveRelease(home), sha).range, scope: ["apps/chat"] };
  await http1FetchCheck({ repo, sha, tree, env });
  await check({ ...common, name: "server typecheck", command: "npm", args: ["run", "--silent", "typecheck"], cwd: app, env, parse: parsers.tsc });
  await checkTests({ ...common, name: "fixture test", tests: ["test/server/fixture.test.ts"], cwd: app, env });
  if (existsSync(join(web, "package.json")))
    await check({ ...common, name: "page type check", command: "npm", args: ["run", "--silent", "check"], cwd: web, env, parse: parsers.svelteCheck });
}

/**
 * What a run of the tests that reach a file changed between the release `before` and `sha` takes, in the folder `tree` that holds `sha`
 * (`testReds` in scripts/release-checks.mjs). The tests run with the real HOME, where the search tests find Meilisearch and the prompt
 * tests pi-host's release: on 11-29 19 test files failed with a private HOME and passed with the real one.
 */
function changedTestRun(repo, home, tree, env, before, sha, named) {
  const { from, range, baseline } = comparedWith(repo, home, before, sha);
  const common = { cwd: join(tree, "apps/chat"), env: { ...env, HOME: homedir() }, tree, repo, scope: ["apps/chat"], baseline, base: baseline?.sha ?? null };
  const run = named ? namedTestRun(common, named, "apps/chat", /^apps\/chat\/test\/.+\.test\.ts$/, sha)
    : { ...common, name: `tests of the files changed in ${range}`, range,
      tests: changedTests(repo, tree, "apps/chat", from, sha, ["server", "scripts", "test", "web/src"]).filter(test => test !== "test/server/fixture.test.ts") };
  for (const test of run.tests.filter(test => NEEDS_CHECKOUT.has(test))) log(`${test} changed or reads a changed file and does not run in a release, because ${NEEDS_CHECKOUT.get(test)}; run it in the checkout`);
  return { ...run, tests: run.tests.filter(test => !NEEDS_CHECKOUT.has(test)) };
}

/**
 * Runs the changed files' tests of the release `name`, which serves already, and records their reds in its test-reds.json and in
 * last.jsonl (`recordTestReds`). It fails no release: the last line says how many test files are red.
 */
async function testsAfter(repo, home, name, before, sha, named) {
  const tree = join(home, name);
  try {
    const { base, redsFile = "test-reds.json", ...tests } = changedTestRun(repo, home, tree, checkEnv(checkRoot()), before, sha, named);
    const journal = join(process.env.APPS_CHAT_RELEASE_HOME ? home : join(homedir(), "work/apps-chat-release-tests"), "last.jsonl");
    const reds = await recordTestReds({ ...tests, file: join(tree, redsFile), journal, sha, base });
    log(liveLine(name, reds));
  } catch (error) {
    log(`${name} is live, and its tests did not run: ${error.message}`);
  } finally {
    rmSync(checkRoot(), { recursive: true, force: true });
  }
}

/** Builds release-<sha7> from the commit and returns its name; with `checksOnly` it runs the checks in a copy it removes and returns null. */
async function build(repo, home, sha, checksOnly = false) {
  const name = `release-${sha.slice(0, 7)}`;
  const dir = join(home, name);
  if (!checksOnly && existsSync(join(dir, "release.json"))) { log(`${name} is built already`); return name; }
  const work = `${dir}.building-${process.pid}`;
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  try {
    await archive(repo, sha, work);
    const app = join(work, "apps/chat");
    const env = checkEnv(checkRoot());
    run("npm", ["ci", "--no-audit", "--no-fund"], app, { ...env, HOME: homedir() });
    if (existsSync(join(work, "utils/http1-fetch/package.json"))) run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], join(work, "utils/http1-fetch"), { ...env, HOME: homedir() });
    const web = join(app, "web");
    const hasWeb = existsSync(join(web, "package.json"));
    if (hasWeb) run("npm", [existsSync(join(web, "package-lock.json")) ? "ci" : "install", "--no-audit", "--no-fund"], web, { ...env, HOME: homedir() });
    await gates(repo, home, work, env, sha);
    if (checksOnly) {
      const { base: _base, ...tests } = changedTestRun(repo, home, work, env, liveRelease(home), sha);
      await checkTests(tests);
      rmSync(work, { recursive: true, force: true });
      return null;
    }
    if (hasWeb) run("npm", ["run", "--silent", "build"], web, env);
    writeFileSync(join(work, "release.json"), `${JSON.stringify({ sha, builtAt: new Date().toISOString() })}\n`);
    rmSync(dir, { recursive: true, force: true });
    renameSync(work, dir);
    return name;
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(checkRoot(), { recursive: true, force: true });
  }
}

function flip(home, name) {
  const next = join(home, `current.${process.pid}`);
  rmSync(next, { force: true });
  symlinkSync(name, next);
  renameSync(next, join(home, "current"));
}

/**
 * Installs the release's service and socket units into ~/.config/systemd/user when they differ, and removes the socket unit when the
 * release has none (a --rollback to a commit from before the hand-over). Returns whether any unit changed, which the running server
 * cannot take over by a reload.
 */
function installUnits(home) {
  const dir = join(homedir(), ".config/systemd/user");
  let changed = false;
  for (const name of [UNIT, SOCKET]) {
    const source = join(home, "current/deploy/linux", name);
    const target = join(dir, name);
    let want = null, have = null;
    try { want = readFileSync(source, "utf8"); } catch {}
    try { have = readFileSync(target, "utf8"); } catch {}
    if (have === want) continue;
    changed = true;
    if (want === null) {
      run("systemctl", ["--user", "disable", "--now", name], home);
      rmSync(target, { force: true });
      log(`removed ${target}`);
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(target, want);
    log(`installed ${target}`);
  }
  if (!changed) return false;
  run("systemctl", ["--user", "daemon-reload"], home);
  run("systemctl", ["--user", "enable", ...[UNIT, SOCKET].filter(name => existsSync(join(dir, name)))], home);
  return true;
}

const mainPid = () => Number(spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", UNIT], { encoding: "utf8" }).stdout.trim()) || 0;
const isActive = () => spawnSync("systemctl", ["--user", "is-active", "--quiet", UNIT]).status === 0;
const cwdOf = pid => { try { return realpathSync(`/proc/${pid}/cwd`); } catch { return null; } };

/**
 * Where the unit's main process runs from, and whether that is the release current names. On 11-23 at 22:43Z a --no-restart release of 01910ba
 * took f006ef8 from a waiting release, built it and pointed current at it with no reload; the waiting releases of f006ef8 and 76a2860 then
 * found current holding their commits and ended as live, while the server still ran from release-f6b2825.
 */
function serving(home) {
  const cwd = cwdOf(mainPid());
  let want = null;
  try { want = realpathSync(join(home, "current/apps/chat")); } catch {}
  return { cwd, current: cwd !== null && cwd === want };
}

/** Whether systemd started the unit before its installed unit file was written, so the unit runs on settings the file no longer has. */
const unitOwesRestart = () => owesRestart(UNIT, join(homedir(), ".config/systemd/user", UNIT));

/**
 * Starts the release: a reload when the unit runs and its units did not change, so the running server hands the port to a successor and the
 * port never closes (apps/chat/server/handoff.ts), else a restart, during which calls wait in the socket's queue.
 */
function startRelease(home, unitsChanged) {
  const handsOver = existsSync(join(homedir(), ".config/systemd/user", SOCKET));
  const owed = !unitsChanged && unitOwesRestart();
  if (owed) log(`${UNIT} was started before its installed unit file was written, so this release restarts it`);
  const how = handsOver && !unitsChanged && !owed && isActive() ? "reload" : "restart";
  run("systemctl", ["--user", how, UNIT], home);
  return how;
}

/**
 * Waits until a process other than `before` is the unit's main one, runs from the release `dir`, answers GET /api/ready as itself, and
 * stays the main one for 8 s.
 */
async function upCheck(before, dir) {
  const app = realpathSync(join(dir, "apps/chat"));
  const end = Date.now() + 60_000;
  let pid = 0;
  for (;;) {
    pid = mainPid();
    let answered = 0;
    if (pid && pid !== before && cwdOf(pid) === app) {
      try {
        const res = await fetch(`http://127.0.0.1:${PORT}/api/ready`, { signal: AbortSignal.timeout(3000) });
        if (res.ok) answered = (await res.json()).pid ?? pid;
      } catch {}
    }
    if (answered === pid && pid) break;
    if (Date.now() > end) throw new NotUp(`${UNIT} did not answer /api/ready from ${basename(dir)} on :${PORT} in 60 s`);
    await new Promise(done => setTimeout(done, 250));
  }
  await new Promise(done => setTimeout(done, 8000));
  if (mainPid() !== pid || !isActive()) throw new NotUp(`${UNIT} did not stay up for 8 s after its start`);
}

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
/** The time (ms) a release last started the unit, from <home>/last-start.json, which each start that stayed up writes; 0 when none did. */
const lastStart = home => Date.parse(readJson(join(home, "last-start.json"))?.at ?? "") || 0;
/** When a release asked for at `now` joins the next one: the end of the window after the last start, else null, when it starts the unit itself. */
export const joinsAt = (last, now) => (last && now - last < JOIN_MS ? last + JOIN_MS : null);
const unitActive = unit => spawnSync("systemctl", ["--user", "is-active", "--quiet", unit]).status === 0;
const quote = text => `'${String(text).replaceAll("'", "'\\''")}'`;
const hhmm = ms => new Date(ms).toISOString().slice(11, 16);

/**
 * Adds `sha` to the release in <home>/due.json, and starts the unit that runs it when none runs. The unit carries no job or session tag,
 * so neither the end of the job that started it nor its thread's archive stops it before it ran (packages/pi-host thread-units.ts).
 */
function joinRelease(repo, home, sha, last, now) {
  const file = join(home, "due.json");
  let due = readJson(file);
  if (!due || !unitActive(due.unit)) {
    const at = last + JOIN_MS;
    const stamp = `${hhmm(at).replace(":", "")}z`;
    due = { at: new Date(at).toISOString(), unit: `${UNIT.replace(/\.service$/, "")}-due-${stamp}`, log: join(home, `due-${stamp}.log`), wanted: due?.wanted ?? [] };
    writeFileSync(due.log, `release-apps-chat: the release of main's tip due at ${hhmm(at)}Z logs here\n`);
    const env = { ...gitEnv, UNIT_OUTLIVES_JOB: "the release that joined jobs wait on; it ends once it ran" };
    delete env.LC_PRIME_JOB;
    delete env.LC_PRIME_SESSION;
    const pass = ["PATH", "HOME", "UNIT_OUTLIVES_JOB", "APPS_CHAT_RELEASE_HOME", "APPS_CHAT_RELEASE_UNIT", "APPS_CHAT_RELEASE_PORT"].filter(key => env[key] !== undefined);
    const command = `sleep ${Math.max(0, Math.ceil((at - now) / 1000))}; ${quote(process.execPath)} ${quote(fileURLToPath(import.meta.url))} --due --repo ${quote(repo)} >> ${quote(due.log)} 2>&1; echo exit=$? >> ${quote(due.log)}`;
    const started = spawnSync("systemd-run", ["--user", `--unit=${due.unit}`, "--collect", "--quiet", `--working-directory=${repo}`, ...pass.flatMap(key => ["-E", key]), "sh", "-c", command], { encoding: "utf8", env });
    if (started.status !== 0) throw new Error(`systemd-run --unit=${due.unit} failed (${started.status}): ${String(started.stderr).trim()}`);
  }
  if (!due.wanted.some(each => each.sha === sha)) due.wanted.push({ sha, by: caller(), at: new Date(now).toISOString() });
  writeFileSync(file, `${JSON.stringify(due)}\n`);
  return due;
}

/**
 * The commit a --due run releases: origin main's tip, or null when the release the unit's main process runs holds every joined commit by
 * now, as after a --now release. The release current names counts only when that process runs it or none runs: a --no-restart release
 * points current at its commit and joins this run so the server moves onto it (`staleServer`). It takes <home>/due.json first, so a
 * release asked for after this one joins the next window.
 */
function dueTarget(repo, home) {
  const file = join(home, "due.json");
  const wanted = readJson(file)?.wanted ?? [];
  rmSync(file, { force: true });
  const server = serving(home);
  const runs = server.cwd && !server.current ? dirname(dirname(server.cwd)) : null;
  const live = runs ? basename(runs) : liveRelease(home);
  const liveSha = live && releaseCommit(repo, runs ?? resolve(home, live));
  const missing = wanted.filter(each => !liveSha || !contains(repo, liveSha, each.sha));
  if (!missing.length) {
    log(`${live ?? "no release"} holds every commit joined to this release (${wanted.map(each => each.sha.slice(0, 7)).join(", ") || "none"}), so it starts nothing`);
    if (live) console.log(live);
    return null;
  }
  const tip = originMain(repo);
  log(`releasing main's tip ${tip.slice(0, 7)} for ${missing.map(each => `${each.sha.slice(0, 7)} (${each.by})`).join(", ")}`);
  return tip;
}

/**
 * After a --no-restart release: when the unit runs a release whose server files differ from `sha`'s, joins the release due, else starts
 * one due a whole window after now. On 11-30 current named release-3a8860a for 3 h 49 min while the unit ran
 * release-0499823, which lacked 23781a46c, and a job that read current took its server fix for live (~/work/p466-mac-memory).
 */
function staleServer(repo, home, name, sha) {
  const server = serving(home);
  const running = server.cwd && !server.current ? releaseCommit(repo, dirname(dirname(server.cwd))) : null;
  if (!running || running === sha) return;
  const served = [...archivePaths(repo, sha), ...["apps/chat/scripts", "apps/chat/test", "apps/chat/docs"].map(path => `:(exclude)${path}`)];
  const changed = (git(repo, ["diff", "--name-only", running, sha, "--", ...served]) ?? "").split("\n").filter(Boolean);
  if (!changed.length) return;
  const now = Date.now();
  const due = joinRelease(repo, home, sha, now, now);
  log(`current names ${name}, but ${UNIT} runs ${basename(dirname(dirname(server.cwd)))}, which lacks ${changed.length} of its server files such as ${changed[0]}; joined the release due at ${hhmm(Date.parse(due.at))}Z in unit ${due.unit}`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const home = process.env.APPS_CHAT_RELEASE_HOME ?? join(homedir(), ".local/share/sieun-pi-apps-chat");
  mkdirSync(home, { recursive: true });
  if (options.tests) {
    const live = liveRelease(home);
    if (!live) throw new UsageError(`no release is live in ${home}`);
    await testsAfter(options.repo, home, live, options.before, releaseCommit(options.repo, join(home, live)), options.tests);
    return;
  }
  const prebuilt = options.rollback && RELEASE_NAME.test(options.target) && existsSync(join(home, options.target, "release.json"));
  let sha = options.due ? null : prebuilt ? releaseCommit(options.repo, join(home, options.target)) ?? options.target : git(options.repo, ["rev-parse", "--verify", "--quiet", `${options.target}^{commit}`]);
  if (!sha && !options.due) throw new UsageError(`${options.target} is not a commit in ${options.repo}`);
  if (options.checksOnly) {
    await build(options.repo, home, sha, true);
    log(`${sha.slice(0, 7)} passes the gates and the tests of a release`);
    return;
  }
  const releaseLock = await takeLock(home, { pid: process.pid, sha, startedAt: new Date().toISOString(), rollback: options.rollback });
  let released = null;
  try {
    if (options.due && !(sha = dueTarget(options.repo, home))) return;
    const live = checkNewer(options.repo, home, sha, options.rollback);
    if (!live && options.restart && !options.rollback && !options.due) {
      const now = Date.now();
      const last = lastStart(home);
      const at = joinsAt(last, now);
      const ago = `the last hand-over was ${Math.round((now - last) / 60_000)} min ago`;
      if (at && !options.now) {
        checkPublished(options.repo, sha);
        const due = joinRelease(options.repo, home, sha, last, now);
        log(`joined the release of main's tip due at ${hhmm(Date.parse(due.at))}Z (${ago}) in unit ${due.unit}; wake on grep -q '^exit=' ${due.log}. Run with --now for a broken live app or a fix the owner waits on`);
        return;
      }
      if (at) log(`--now by ${caller()}: starting this release at once instead of joining the one due at ${hhmm(at)}Z (${ago})`);
    }
    if (live) {
      const server = serving(home);
      if (!options.restart || (server.current && !unitOwesRestart())) {
        log(`${sha.slice(0, 7)} is live already in ${live}`);
        console.log(live);
        return;
      }
      log(server.current
        ? `${sha.slice(0, 7)} is in ${live}, which ${UNIT}'s main process runs from; starting ${live} again`
        : `${sha.slice(0, 7)} is in ${live}, which current names, but ${UNIT}'s main process runs from ${server.cwd ?? "nothing"}; starting ${live}`);
    }
    const own = live ? releaseCommit(options.repo, resolve(home, live)) : sha;
    let target = own;
    const newest = options.rollback ? null : newestWaiting(options.repo, home, own);
    if (newest) {
      try {
        checkPublished(options.repo, newest);
        target = newest;
        log(`releasing ${newest.slice(0, 7)}, which a waiting release asked for and which holds ${own.slice(0, 7)}`);
      } catch (error) {
        log(`${error.message}; releasing ${own.slice(0, 7)} itself`);
      }
    }
    if (!prebuilt && !live && target === sha) checkPublished(options.repo, sha);
    const before = liveRelease(home);
    const name = prebuilt ? options.target : live && target === own ? live : await build(options.repo, home, target);
    flip(home, name);
    const unitsChanged = installUnits(home);
    if (options.restart) {
      const pid = mainPid();
      const startedAt = Date.now();
      const how = startRelease(home, unitsChanged);
      try {
        await upCheck(pid, join(home, name));
      } catch (error) {
        if (before && before !== name) {
          log(`${error.message}; going back to ${before}`);
          flip(home, before);
          installUnits(home);
          // After a failed hand-over the server before still serves; only a new main process that failed needs a restart.
          if (how === "restart" || mainPid() !== pid) run("systemctl", ["--user", "restart", UNIT], home);
        }
        throw error;
      }
      log(`${name} serves after a ${how}`);
      writeFileSync(join(home, "last-start.json"), `${JSON.stringify({ at: new Date(startedAt).toISOString(), release: name, how, by: options.due ? "the due release" : caller() })}\n`);
    }
    if (!options.restart && !options.rollback) staleServer(options.repo, home, name, target);
    const held = prune(home, RELEASE_NAME, [name, before].filter(Boolean));
    if (held.length) log(`kept ${held.join(", ")}, since a live process still runs in it; a later release removes it`);
    released = before !== name && !prebuilt ? { name, before, sha: target } : null;
    console.log(name);
  } finally {
    releaseLock();
  }
  if (released) await testsAfter(options.repo, home, released.name, released.before, released.sha);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  log(error.message);
  process.exit(error instanceof UsageError ? 2 : error instanceof Refused ? 3 : error instanceof Unpublished ? 4 : error instanceof NotUp ? 5 : 1);
});
