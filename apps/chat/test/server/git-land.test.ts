import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { land, LandFailed, writeMissing } from "../../server/git-land.ts";

const SKILL = "skills/old-helper/SKILL.md";
const HUNK = "\nanother session's live hunk\n";

type Rig = { origin: string; repo: string; other: string; base: string; git: (cwd: string, ...args: string[]) => string; tip: () => string };

/** A bare origin and two clones under a temp dir: `repo` is the shared checkout, `other` is a second session that pushes. */
function rig(t: { after: (fn: () => void) => void }): Rig {
  const base = mkdtempSync(join(tmpdir(), "git-land-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  const origin = join(base, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const seed = join(base, "seed");
  mkdirSync(join(seed, "skills/old-helper"), { recursive: true });
  writeFileSync(join(seed, "README.md"), "The fixture repo.\n");
  writeFileSync(join(seed, SKILL), "# old-helper\n\nRun the old build helper.\n");
  writeFileSync(join(seed, "skills/old-helper/run.sh"), "#!/bin/sh\necho old\n");
  chmodSync(join(seed, "skills/old-helper/run.sh"), 0o755);
  git(seed, "init", "-q", "-b", "main");
  for (const [key, value] of [["user.name", "git land test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"]]) git(seed, "config", key!, value!);
  git(seed, "add", "-A");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", origin, "main");
  const clone = (name: string) => {
    const dir = join(base, name);
    execFileSync("git", ["clone", "-q", origin, dir], { stdio: ["ignore", "pipe", "pipe"] });
    for (const [key, value] of [["user.name", name], ["user.email", `${name}@example.invalid`], ["commit.gpgsign", "false"]]) git(dir, "config", key!, value!);
    return dir;
  };
  const repo = clone("repo");
  const other = clone("other");
  return { origin, repo, other, base, git, tip: () => git(origin, "rev-parse", "main") };
}

/** Another session's work in the shared checkout: a staged file, a local commit and a live hunk in the skill's own file. */
function othersWork(r: Rig): { local: string; staged: string } {
  writeFileSync(join(r.repo, "NOTES.md"), "another session's local commit\n");
  r.git(r.repo, "add", "NOTES.md");
  r.git(r.repo, "commit", "-q", "-m", "another session's local commit");
  writeFileSync(join(r.repo, "README.md"), "another session's staged edit\n");
  r.git(r.repo, "add", "README.md");
  writeFileSync(join(r.repo, SKILL), readFileSync(join(r.repo, SKILL), "utf8") + HUNK);
  return { local: r.git(r.repo, "rev-parse", "HEAD"), staged: r.git(r.repo, "diff", "--cached", "--name-only") };
}

/** A pre-push hook in the shared checkout that pushes a commit from `other` first, on every push or only the first. */
function racingHook(r: Rig, every: boolean): void {
  const hooks = join(r.base, "hooks");
  mkdirSync(hooks, { recursive: true });
  const flag = join(r.base, "raced");
  const hook = join(hooks, "pre-push");
  writeFileSync(hook, [
    "#!/bin/sh",
    ...(every ? [] : [`[ -e '${flag}' ] && exit 0`, `touch '${flag}'`]),
    "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX",
    `cd '${r.other}' && git pull -q --ff-only origin main && date +%s%N >> race.txt && git add race.txt && git commit -q -m race && git push -q origin HEAD:main`,
    "",
  ].join("\n"));
  chmodSync(hook, 0o755);
  r.git(r.repo, "config", "core.hooksPath", hooks);
}

test("a removal lands on origin's tip as a commit of only its path; another session's staged file, live hunk and local commit stay out", async t => {
  const r = rig(t);
  const before = r.tip();
  const { local, staged } = othersWork(r);
  const sha = await land(r.repo, { path: "skills/old-helper", remove: true }, "chore(skills): remove skills/old-helper");
  assert.equal(r.tip(), sha);
  assert.equal(r.git(r.repo, "rev-parse", `${sha}^`), before, "the commit sits on origin's tip, not on the local commit");
  assert.equal(r.git(r.repo, "diff", "--name-status", before, sha!), `D\t${SKILL}\nD\tskills/old-helper/run.sh`);
  assert.equal(r.git(r.repo, "rev-parse", "HEAD"), local, "the branch ref stays put");
  assert.equal(r.git(r.repo, "diff", "--cached", "--name-only"), staged, "the staged file stays staged");
  assert.match(readFileSync(join(r.repo, SKILL), "utf8"), /live hunk/, "the working file keeps its hunk");
  assert.throws(() => r.git(r.origin, "cat-file", "-e", local), "the local commit never reached origin");
});

test("a restore lands the committed blobs, never the working file with another session's hunk, and writeMissing fills only absent files", async t => {
  const r = rig(t);
  const kept = r.tip();
  const removed = await land(r.repo, { path: "skills/old-helper", remove: true }, "remove");
  const { local, staged } = othersWork(r);
  const sha = await land(r.repo, { path: "skills/old-helper", from: `${removed}^` }, "restore");
  assert.equal(r.git(r.repo, "rev-parse", `${sha}^`), removed);
  assert.equal(r.git(r.repo, "rev-parse", `${sha}^{tree}`), r.git(r.repo, "rev-parse", `${kept}^{tree}`), "origin is back to the tree before the removal");
  assert.equal(r.git(r.repo, "rev-parse", "HEAD"), local);
  assert.equal(r.git(r.repo, "diff", "--cached", "--name-only"), staged);
  rmSync(join(r.repo, "skills/old-helper/run.sh"));
  await writeMissing(r.repo, sha!, "skills/old-helper");
  assert.match(readFileSync(join(r.repo, SKILL), "utf8"), /live hunk/, "an existing file keeps its hunk");
  assert.equal(readFileSync(join(r.repo, "skills/old-helper/run.sh"), "utf8"), "#!/bin/sh\necho old\n");
  assert.equal(await land(r.repo, { path: "skills/old-helper", from: `${removed}^` }, "restore"), null, "a second restore lands nothing");
});

test("a push refused because origin moved starts again on the new tip", async t => {
  const r = rig(t);
  racingHook(r, false);
  const sha = await land(r.repo, { path: "skills/old-helper", remove: true }, "remove");
  assert.equal(r.tip(), sha);
  assert.equal(r.git(r.repo, "log", "-1", "--format=%s", `${sha}^`), "race", "the second try built on the racing commit");
  assert.equal(r.git(r.repo, "diff", "--name-only", `${sha}^`, sha!), `${SKILL}\nskills/old-helper/run.sh`);
});

test("origin moving under every push fails after 3 tries, and a refusal with no move fails at once, each with the reason", async t => {
  const r = rig(t);
  racingHook(r, true);
  await assert.rejects(land(r.repo, { path: "skills/old-helper", remove: true }, "remove"), (error: Error) => error instanceof LandFailed && /moved under each of 3 pushes/.test(error.message));
  assert.equal(r.git(r.other, "rev-list", "--count", "HEAD"), "4", "the hook raced three times");
  writeFileSync(join(r.base, "hooks/pre-push"), "#!/bin/sh\necho 'pre-push says no' >&2\nexit 1\n");
  await assert.rejects(land(r.repo, { path: "skills/old-helper", remove: true }, "remove"), (error: Error) => error instanceof LandFailed && /was refused: .*pre-push says no/.test(error.message));
});
