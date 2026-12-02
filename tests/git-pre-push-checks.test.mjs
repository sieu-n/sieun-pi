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
  const pool = path.join(dir, "pi-pool");
  mkdirSync(path.join(pool, "accounts"), { recursive: true });
  writeFileSync(path.join(pool, "accounts", "anthropic.json"), JSON.stringify({ version: 1, accounts: [{ id: "a1", email: "Pool-Login@Example.org" }] }));
  const push = (sha, env = { PI_POOL_DIR: pool }) => run(["push", "-q", "origin", `${sha}:refs/heads/main`], env);
  return { git, run, write, remoteHead, privateCommit, push, dir };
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

// On 12-02 the public tip held pool login emails in 44 files, the owner's card digits and one of his Gmail thread URLs.
// The card and Gmail strings are split here so this file does not hold the shapes it tests.
const CARD = "Please pay the bill. The Mastercard ending " + "48" + "21 was declined.";
const THREAD = "https://mail.google.com/mail/u/0/#inbox/" + "FMfcgzQhWnwcNVGhDhWXfbKkcGbTxJfj";

test("pre-push refuses a commit that adds a pool email from the account store, a card's last four or a Gmail thread URL, naming each line", (t) => {
  const r = repo(t);
  const before = r.remoteHead();
  const sha = r.privateCommit("legacy/x/test/a.test.ts", `const a = "pool-login@example.org";\n// ${CARD}\nconst u = "${THREAD}";\n`, "test(x): a fixture");
  const result = r.push(sha);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`pre-push: refused commit ${sha.slice(0, 9)}, because the repo is public and it adds private data`));
  assert.match(result.stderr, /legacy\/x\/test\/a\.test\.ts:1: the pool account email poo\.\.\.@example\.org/);
  assert.match(result.stderr, /a\.test\.ts:2: a card's last four digits/);
  assert.match(result.stderr, /a\.test\.ts:3: a Gmail thread URL/);
  assert.doesNotMatch(result.stderr, /pool-login@/i, "the refusal never prints the real email");
  assert.equal(r.remoteHead(), before);
});

test("pre-push lets made-up values land: 0000 card digits, a thread id with Example, and emails not in the store", (t) => {
  const r = repo(t);
  const text = `const a = "pool01@example.com";\n// ${CARD.replace("48" + "21", "0000")}\nconst u = "https://mail.google.com/mail/u/0/#inbox/FMfcgzExampleThread0000000000000";\n`;
  const sha = r.privateCommit("legacy/x/test/a.test.ts", text, "test(x): a fixture");
  const result = r.push(sha);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(r.remoteHead(), sha);
});

test("pre-push skips the email part with a note when the box has no account store, and still refuses a card", (t) => {
  const r = repo(t);
  const missing = path.join(r.dir, "no-pool");
  const email = r.privateCommit("legacy/x/test/a.test.ts", `const a = "pool-login@example.org";\n`, "test(x): a fixture");
  const lands = r.push(email, { PI_POOL_DIR: missing });
  assert.equal(lands.status, 0, lands.stderr);
  assert.match(lands.stderr, /no pi-pool account store at .*no-pool\/accounts, so the pool email check skipped/);
  const card = r.privateCommit("legacy/x/test/b.test.ts", `// ${CARD}\n`, "test(x): b fixture");
  const refused = r.push(card, { PI_POOL_DIR: missing });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /b\.test\.ts:1: a card's last four digits/);
});
