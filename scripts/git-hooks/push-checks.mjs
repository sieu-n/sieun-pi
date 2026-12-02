#!/usr/bin/env node
// pre-push: runs the checks of pre-commit and commit-msg on every commit the push sends.
// A commit built with commit-tree runs no commit hook, so no-headless.mjs and escaped-newline.mjs never saw it.
// On 12-02 a private-index commit test pushed skills/x/SKILL.md with --headless and a literal \n subject (~/work/prime-sync-commit-check/answer-to-agent-factory.md).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { escapedNewline } from "./escaped-newline.mjs";
import { checkCommit, pushedCommits } from "./mass-delete.mjs";
import { headlessLaunches, inScope } from "./no-headless.mjs";
import { checkPrivate, poolEmails, skipNote, storeDir } from "./private-data.mjs";

function git(args, cwd) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

const lines = (text) => text.split("\0").filter(Boolean);

/** Paths the commit adds or changes against every parent, so a merge counts only what it brings in itself. */
function changedPaths(cwd, commit) {
  const [, ...parents] = git(["rev-list", "--parents", "-n", "1", commit], cwd).trim().split(" ");
  if (parents.length === 0) return lines(git(["ls-tree", "-r", "-z", "--name-only", commit], cwd));
  const sets = parents.map((parent) => new Set(lines(git(["diff-tree", "-r", "-z", "--no-renames", "--diff-filter=ACMR", "--name-only", parent, commit], cwd))));
  return [...sets[0]].filter((path) => sets.every((set) => set.has(path)));
}

export function checkMessage(cwd, commit) {
  const near = escapedNewline(git(["log", "-1", "--format=%B", commit], cwd));
  if (near === null) return null;
  return [
    `pre-push: refused commit ${commit.slice(0, 9)}, because its message holds a literal \\n (backslash, n) in place of a line break, near ${JSON.stringify(near)}.`,
    "Rebuild the commit with real newlines: write the message to a file and pass -F <file> to git commit-tree.",
    "",
  ].join("\n");
}

export function checkHeadless(cwd, commit) {
  const found = changedPaths(cwd, commit).filter(inScope).flatMap((path) => headlessLaunches(path, git(["show", `${commit}:${path}`], cwd)));
  if (found.length === 0) return null;
  return [
    `pre-push: refused commit ${commit.slice(0, 9)}, because agents browse only through Aside (owner c177) and it adds a headless browser:`,
    ...found.map((line) => `  ${line}`),
    "",
  ].join("\n");
}

/** Every refusal for the commits the push sends that the remote lacks. `emails` is the pool store's set, or null to skip that part. */
export function checkPush(cwd, remote, input, emails = null) {
  return pushedCommits(cwd, remote, input).flatMap((commit) => [
    checkCommit(cwd, commit),
    checkMessage(cwd, commit),
    checkHeadless(cwd, commit),
    checkPrivate(cwd, commit, changedPaths(cwd, commit), emails),
  ].filter(Boolean));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const emails = poolEmails();
    if (emails === null) process.stderr.write(skipNote(storeDir()));
    const problems = checkPush(process.cwd(), process.argv[2], readFileSync(0, "utf8"), emails);
    if (problems.length > 0) {
      process.stderr.write(problems.join("\n"));
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`pre-push check failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
