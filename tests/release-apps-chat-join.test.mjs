// p550 (12-03): a release asked for within 30 min of the unit's last start joins one release at the end of that window instead of
// reloading the owner's page itself. In the 24 h to 03:00 KST 12-03 the chat app's server handed over 68 times, 5 of them in 67 min from 5 jobs.
// Runs scripts/release-apps-chat.mjs on a temp repo with a bare origin and a temp release home, with systemd-run and systemctl replaced by
// fakes on PATH that record their calls, so no unit starts. A run that does not join goes on to its build, which fails on the temp repo
// (exit 1), so the tests read only what happened before it.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { joinsAt } from "../scripts/release-apps-chat.mjs";

const script = resolve(import.meta.dirname, "../scripts/release-apps-chat.mjs");
const root = mkdtempSync(join(tmpdir(), "release-join-"));
after(() => rmSync(root, { recursive: true, force: true }));

const bin = join(root, "bin");
const calls = join(root, "calls");
mkdirSync(bin);
writeFileSync(join(bin, "systemd-run"), `#!/bin/sh
n=$(ls "${calls}" | wc -l)
{ printf 'LC_PRIME_JOB=%s\\n' "\${LC_PRIME_JOB-unset}"; printf 'UNIT_OUTLIVES_JOB=%s\\n' "\${UNIT_OUTLIVES_JOB-unset}"; printf '%s\\n' "$@"; } > "${calls}/systemd-run.$n"
for arg in "$@"; do case $arg in --unit=*) touch "${calls}/../active-\${arg#--unit=}.service" ;; esac; done
`, { mode: 0o755 });
writeFileSync(join(bin, "systemctl"), `#!/bin/sh
for arg in "$@"; do last=$arg; done
case " $* " in *" is-active "*) [ -e "${root}/active-$last" ] || [ -e "${root}/active-$last.service" ]; exit $? ;; *" show "*) echo "\${FAKE_MAINPID:-0}" ;;
  # A start is recorded and fails, so a run that starts the unit ends there instead of waiting 60 s for a new main process.
  *" restart "*|*" reload "*) printf '%s\\n' "$*" >> "${root}/starts"; exit 9 ;; esac
exit 0
`, { mode: 0o755 });
mkdirSync(calls);

const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
const origin = join(root, "origin.git");
const repo = join(root, "repo");
git("init", "-q", "--bare", "-b", "main", origin);
git("init", "-q", "-b", "main", repo);
git("-C", repo, "remote", "add", "origin", origin);
const commit = name => { writeFileSync(join(repo, `${name}.txt`), `${name}\n`); git("-C", repo, "add", "."); git("-C", repo, "commit", "-qm", name); return git("-C", repo, "rev-parse", "HEAD"); };
const [a, b, c] = ["a", "b", "c"].map(commit);
git("-C", repo, "push", "-q", "origin", "main");
const unpushed = commit("d");

const home = join(root, "rel");
const liveOn = sha => {
  mkdirSync(join(home, `release-${sha.slice(0, 7)}`), { recursive: true });
  writeFileSync(join(home, `release-${sha.slice(0, 7)}`, "release.json"), `${JSON.stringify({ sha })}\n`);
  rmSync(join(home, "current"), { force: true });
  symlinkSync(`release-${sha.slice(0, 7)}`, join(home, "current"));
};
liveOn(a);
const lastAt = Date.now() - 12 * 60_000;
const startedAgo = ms => writeFileSync(join(home, "last-start.json"), `${JSON.stringify({ at: new Date(ms).toISOString() })}\n`);
const due = () => (existsSync(join(home, "due.json")) ? JSON.parse(readFileSync(join(home, "due.json"), "utf8")) : null);
const runCalls = () => readdirSync(calls).sort().map(file => readFileSync(join(calls, file), "utf8").split("\n"));

function release(...args) {
  const extra = typeof args.at(-1) === "object" ? args.pop() : {};
  const env = { ...extra, ...process.env, PATH: `${bin}:${process.env.PATH}`, APPS_CHAT_RELEASE_HOME: home, APPS_CHAT_RELEASE_UNIT: "test-copy.service", APPS_CHAT_RELEASE_PORT: "1", LC_PRIME_JOB: "t1:40/7" };
  delete env.LC_PRIME_SESSION;
  const result = spawnSync(process.execPath, [script, ...args, "--repo", repo], { encoding: "utf8", env, timeout: 60_000 });
  return { ...result, last: result.stderr.trim().split("\n").at(-1) };
}

test("joinsAt joins a release asked for within 30 min of the last start, at the end of the 30 min", () => {
  assert.equal(joinsAt(0, 1_000), null);
  assert.equal(joinsAt(1_000, 1_000 + 29 * 60_000), 1_000 + 30 * 60_000);
  assert.equal(joinsAt(1_000, 1_000 + 30 * 60_000), null);
});

test("a release 12 min after the last start joins: it starts one due unit with no job tag, and a second one joins the same unit", () => {
  startedAgo(lastAt);
  const first = release(b);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, "");
  const dueAt = new Date(lastAt + 30 * 60_000).toISOString().slice(11, 16);
  const stamp = `${dueAt.replace(":", "")}z`;
  const log = join(home, `due-${stamp}.log`);
  assert.equal(first.last, `release-apps-chat: joined the release of main's tip due at ${dueAt}Z (the last hand-over was 12 min ago) in unit test-copy-due-${stamp}; wake on grep -q '^exit=' ${log}. Run with --now for a broken live app or a fix the owner waits on`);
  assert.deepEqual(due().wanted.map(each => [each.sha, each.by]), [[b, "t1:40/7"]]);
  assert.doesNotMatch(readFileSync(log, "utf8"), /^exit=/m);
  const [call, ...more] = runCalls();
  assert.equal(more.length, 0);
  assert.equal(call[0], "LC_PRIME_JOB=unset");
  assert.match(call[1], /^UNIT_OUTLIVES_JOB=\S/);
  assert.ok(call.includes(`--unit=test-copy-due-${stamp}`), call.join(" "));
  const command = call.at(-2);
  const sleep = Number(/^sleep (\d+);/.exec(command)?.[1]);
  assert.ok(sleep > 17 * 60 && sleep <= 18 * 60, command);
  assert.match(command, / --due --repo /);
  assert.ok(command.endsWith(`echo exit=$? >> '${log}'`), command);

  const second = release(c);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.last, new RegExp(`joined the release of main's tip due at ${dueAt}Z .* in unit test-copy-due-${stamp};`));
  assert.equal(runCalls().length, 1, "the second release joins the unit the first one started");
  assert.deepEqual(due().wanted.map(each => each.sha), [b, c]);
});

test("a joined commit must be on origin's main as a release's must", () => {
  const result = release(unpushed);
  assert.equal(result.status, 4, result.stderr);
  assert.deepEqual(due().wanted.map(each => each.sha), [b, c]);
});

test("--now and a release 40 min after the last start go on to the build instead of joining, and --now names its caller", () => {
  const now = release(c, "--now");
  assert.match(now.stderr, /--now by t1:40\/7: starting this release at once instead of joining the one due at \d\d:\d\dZ/);
  assert.doesNotMatch(now.stderr, /joined/);
  assert.match(now.stderr, /git archive/);
  startedAgo(Date.now() - 40 * 60_000);
  const late = release(c);
  assert.doesNotMatch(late.stderr, /joined|--now by/);
  assert.match(late.stderr, /git archive/);
  assert.deepEqual(due().wanted.map(each => each.sha), [b, c]);
});

test("--due starts nothing when the live release holds every joined commit, and releases main's tip when it lacks one", () => {
  const saved = due();
  liveOn(c);
  const held = release("--due");
  assert.equal(held.status, 0, held.stderr);
  assert.equal(held.stdout.trim(), `release-${c.slice(0, 7)}`);
  assert.match(held.last, /holds every commit joined to this release .*so it starts nothing/);
  assert.equal(due(), null);

  liveOn(a);
  writeFileSync(join(home, "due.json"), `${JSON.stringify(saved)}\n`);
  const tip = release("--due");
  assert.match(tip.stderr, new RegExp(`releasing main's tip ${c.slice(0, 7)} for ${b.slice(0, 7)} \\(t1:40/7\\), ${c.slice(0, 7)} \\(t1:40/7\\)\nrelease-apps-chat: release-${c.slice(0, 7)} is built already`));
  assert.equal(due(), null);
});

test("a --no-restart release joins the next release when the unit runs a release that lacks its server files, and only then", async () => {
  rmSync(join(home, "due.json"), { force: true });
  liveOn(c);
  const app = join(home, `release-${c.slice(0, 7)}`, "apps/chat");
  mkdirSync(app, { recursive: true });
  const server = spawn("sleep", ["60"], { cwd: app, stdio: "ignore" });
  try {
    const touch = (name, path) => {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), `${name}\n`);
      git("-C", repo, "add", ".");
      git("-C", repo, "commit", "-qm", name);
      return git("-C", repo, "rev-parse", "HEAD");
    };
    const scriptOnly = touch("f", "apps/chat/scripts/f.ts");
    const serverFile = touch("e", "apps/chat/server/e.ts");
    git("-C", repo, "push", "-q", "origin", "main");
    liveOn(scriptOnly);
    liveOn(c);
    const before = runCalls().length;
    const quiet = release(scriptOnly, "--no-restart", { FAKE_MAINPID: String(server.pid) });
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.doesNotMatch(quiet.stderr, /joined/);
    assert.equal(due(), null);

    // The quiet release pruned every folder no process runs in, so the next one's folder is made after it.
    liveOn(serverFile);
    liveOn(scriptOnly);
    const stale = release(serverFile, "--no-restart", { FAKE_MAINPID: String(server.pid) });
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stderr, new RegExp(`current names release-${serverFile.slice(0, 7)}, but test-copy.service runs release-${c.slice(0, 7)}, which lacks 1 of its server files such as apps/chat/server/e.ts; joined the release due at \\d\\d:\\d\\dZ in unit test-copy-due-\\d{4}z`));
    assert.deepEqual(due().wanted.map(each => each.sha), [serverFile]);
    const calls = runCalls();
    assert.equal(calls.length, before + 1);
    const sleep = Number(/^sleep (\d+);/.exec(calls.at(-1).at(-2))?.[1]);
    assert.ok(sleep > 29 * 60 && sleep <= 30 * 60, String(sleep));
  } finally {
    server.kill();
  }
});


test("a --due run after a --no-restart release starts current when the unit runs an older release, and starts nothing when it runs current", () => {
  rmSync(join(home, "due.json"), { force: true });
  writeFileSync(join(repo, "apps/chat/server/g.ts"), "g\n");
  git("-C", repo, "add", ".");
  git("-C", repo, "commit", "-qm", "g");
  const sha = git("-C", repo, "rev-parse", "HEAD");
  git("-C", repo, "push", "-q", "origin", "main");
  const name = `release-${sha.slice(0, 7)}`;
  liveOn(sha);
  mkdirSync(join(home, name, "apps/chat"), { recursive: true });
  liveOn(c);
  const older = join(home, `release-${c.slice(0, 7)}`, "apps/chat");
  mkdirSync(older, { recursive: true });
  const starts = () => (existsSync(join(root, "starts")) ? readFileSync(join(root, "starts"), "utf8").trim().split("\n") : []);
  const before = starts().length;
  const stale = spawn("sleep", ["60"], { cwd: older, stdio: "ignore" });
  try {
    const quiet = release(sha, "--no-restart", { FAKE_MAINPID: String(stale.pid) });
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.match(quiet.stderr, /joined the release due at/);
    assert.deepEqual(due().wanted.map(each => each.sha), [sha]);
    const run = release("--due", { FAKE_MAINPID: String(stale.pid) });
    assert.doesNotMatch(run.stderr, /starts nothing/);
    assert.match(run.stderr, new RegExp(`${name}, which current names, but test-copy.service's main process runs from ${older}; starting ${name}`));
    assert.equal(starts().length, before + 1, run.stderr);
    assert.equal(due(), null);
  } finally {
    stale.kill();
  }
  const fresh = spawn("sleep", ["60"], { cwd: join(home, name, "apps/chat"), stdio: "ignore" });
  try {
    writeFileSync(join(home, "due.json"), `${JSON.stringify({ wanted: [{ sha, by: "t1:40/7", at: new Date().toISOString() }] })}\n`);
    const run = release("--due", { FAKE_MAINPID: String(fresh.pid) });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.last, new RegExp(`${name} holds every commit joined to this release .*so it starts nothing`));
    assert.equal(starts().length, before + 1);
  } finally {
    fresh.kill();
  }
});
