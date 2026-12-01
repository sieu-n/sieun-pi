import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// On 12-02 a commit built with read-tree, commit-tree and push sha:main put skills/x/SKILL.md with --headless and a literal \n subject on a fixture main.
// commit-tree runs no pre-commit or commit-msg hook, so only pre-push can refuse them.
const hooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/git-hooks");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const SUBJECT = "fix(skills): x opens the page in Chrome\\n\\nThe body landed in the subject";

function repo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "sieun-pi-pre-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  const origin = path.join(dir, "origin.git");
  const run = (args, env = {}) => spawnSync("git", args, { cwd: work, encoding: "utf8", env: { ...cleanEnv, ...env } });
  const git = (args, env) => {
    const result = run(args, env);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), text);
  };
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: cleanEnv });
  mkdirSync(work);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "core.hooksPath", hooks]);
  git(["remote", "add", "origin", origin]);
  write("skills/x/SKILL.md", "# x\n\nOpen the page in Aside.\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);
  git(["push", "-q", "origin", "main"]);
  const remoteHead = () => spawnSync("git", ["rev-parse", "main"], { cwd: origin, encoding: "utf8", env: cleanEnv }).stdout.trim();
  /** The private-index flow: read-tree the tip, stage one file, commit-tree, push sha:main. */
  const privateCommit = (file, text, message) => {
    const env = { GIT_INDEX_FILE: path.join(dir, "index-private") };
    const tip = git(["rev-parse", "origin/main"]);
    git(["read-tree", tip], env);
    write(file, text);
    git(["add", "--", file], env);
    const tree = git(["write-tree"], env);
    return git(["commit-tree", tree, "-p", tip, "-m", message]);
  };
  const push = (sha) => run(["push", "-q", "origin", `${sha}:refs/heads/main`]);
  return { git, run, write, remoteHead, privateCommit, push };
}

test("pre-push refuses a commit-tree commit that adds --headless to a SKILL.md, naming the commit and the line", (t) => {
  const r = repo(t);
  const before = r.remoteHead();
  const sha = r.privateCommit("skills/x/SKILL.md", "# x\n\nRun chrome --headless to read the page.\n", "fix(skills): x reads the page");
  const result = r.push(sha);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`pre-push: refused commit ${sha.slice(0, 9)}, because agents browse only through Aside`));
  assert.match(result.stderr, /skills\/x\/SKILL\.md:3: a --headless flag/);
  assert.equal(r.remoteHead(), before);
});

test("pre-push refuses a commit-tree commit whose subject holds a literal \\n, naming the commit", (t) => {
  const r = repo(t);
  const before = r.remoteHead();
  const sha = r.privateCommit("skills/x/notes.md", "notes\n", SUBJECT);
  const result = r.push(sha);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`pre-push: refused commit ${sha.slice(0, 9)}, because its message holds a literal \\\\n`));
  assert.match(result.stderr, /-F <file>/);
  assert.equal(r.remoteHead(), before);
});

test("pre-push checks every pushed commit, not only the tip", (t) => {
  const r = repo(t);
  const bad = r.privateCommit("skills/x/SKILL.md", "# x\n\nRun chrome --headless.\n", SUBJECT);
  const tree = r.git(["rev-parse", `${bad}^{tree}`]);
  const tip = r.git(["commit-tree", tree, "-p", bad, "-m", "docs(skills): a clean commit on top"]);
  const result = r.push(tip);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`refused commit ${bad.slice(0, 9)}, because its message`));
  assert.match(result.stderr, new RegExp(`refused commit ${bad.slice(0, 9)}, because agents browse`));
  assert.doesNotMatch(result.stderr, new RegExp(`refused commit ${tip.slice(0, 9)}`));
});

test("pre-push lets a clean commit-tree commit land, and test code may name --headless", (t) => {
  const r = repo(t);
  const sha = r.privateCommit("skills/x/test/run.mjs", "spawn('chrome', ['--headless']);\n", "test(skills): x drives a headless client");
  assert.equal(r.push(sha).status, 0, "test code is out of scope, as in pre-commit");
  const next = r.privateCommit("skills/x/SKILL.md", "# x\n\nOpen the page in Aside, then read it.\n", "docs(skills): x reads the page\n\nA real body.");
  const result = r.push(next);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(r.remoteHead(), next);
});
