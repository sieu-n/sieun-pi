/**
 * Lands one path's change on a shared checkout's branch through a private index, the way sieun-pi AGENTS.md says to commit there: fetch,
 * pin the remote tip T once, build the change on T in a temp index, `commit-tree -p T`, check that the diff of T against the commit lists
 * only that path, push the sha, then `git reset -q -- <path>` on the shared index. The change comes from git objects only, never from the
 * working tree, so another session's staged file, its live hunk in the same file and its local commit all stay out. The branch ref and the
 * working tree stay where they are, and prime-sync moves a sieun-pi checkout to the new tip.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A path's change: `remove` drops every file under it, `from` sets it to the path's state in that commit, such as the parent of a removal. */
export type LandChange = { path: string; remove: true } | { path: string; from: string };

export class LandFailed extends Error {}

/** The p512 brief: a refused push starts again on the new tip at most this often, then the land fails with the reason. */
const TRIES = 3;

async function git(repo: string, args: string[], env?: NodeJS.ProcessEnv, input?: string): Promise<string> {
  if (input === undefined) {
    const { stdout } = await run("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024, env: env ?? process.env });
    return stdout.trim();
  }
  return new Promise((done, fail) => {
    const child = execFile("git", ["-C", repo, ...args], { maxBuffer: 64 * 1024 * 1024, env: env ?? process.env }, (error, stdout, stderr) =>
      error ? fail(Object.assign(error, { stderr })) : done(stdout.trim()),
    );
    child.stdin!.end(input);
  });
}

const reason = (error: unknown): string => {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr.trim() : error instanceof Error ? error.message : String(error);
  return text.split("\n").slice(-3).join(" ");
};

/** NUL-ended records as `--stdin -z` and `--index-info -z` read them, from `-z` output whose last NUL may be cut. */
const records = (text: string): string => text.replace(/\0+$/, "") + "\0";

const inside = (name: string, path: string): boolean => name === path || name.startsWith(`${path}/`);

/** The checkout's branch and the remote tip it was fetched to, pinned once per try. */
async function tip(repo: string, branch: string): Promise<string> {
  await git(repo, ["fetch", "-q", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  return git(repo, ["rev-parse", `refs/remotes/origin/${branch}^{commit}`]);
}

/** Builds the change on `base` in a private index and returns the commit, or null when `base` already holds it. */
async function build(repo: string, base: string, change: LandChange, message: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "git-land-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    await git(repo, ["read-tree", base], env);
    const old = await git(repo, ["ls-files", "-z", "--", change.path], env);
    if (old) await git(repo, ["update-index", "--force-remove", "-z", "--stdin"], env, records(old));
    if ("from" in change) {
      const entries = await git(repo, ["ls-tree", "-r", "-z", "--full-tree", change.from, "--", change.path]);
      if (!entries) throw new LandFailed(`${change.path} is not in ${change.from}, so nothing can be restored from it.`);
      await git(repo, ["update-index", "-z", "--index-info"], env, records(entries));
    }
    const tree = await git(repo, ["write-tree"], env);
    if (tree === (await git(repo, ["rev-parse", `${base}^{tree}`]))) return null;
    const commit = await git(repo, ["commit-tree", tree, "-p", base, "-F", "-"], env, message.endsWith("\n") ? message : message + "\n");
    const names = (await git(repo, ["diff", "--name-only", "-z", base, commit])).split("\0").filter(Boolean);
    const stray = names.filter(name => !inside(name, change.path));
    if (stray.length) throw new LandFailed(`The commit built for ${change.path} also changes ${stray.join(", ")}, so it was not pushed.`);
    return commit;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Lands `change` on origin's copy of the checked-out branch and returns the pushed sha, or null when origin's tip already holds it. */
export async function land(repo: string, change: LandChange, message: string): Promise<string | null> {
  const branch = await git(repo, ["symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "");
  if (!branch) throw new LandFailed(`${repo} has no branch checked out, so there is no branch to push ${change.path} to.`);
  let last = "";
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const base = await tip(repo, branch);
    const commit = await build(repo, base, change, message);
    if (!commit) return null;
    try {
      await git(repo, ["push", "-q", "origin", `${commit}:refs/heads/${branch}`]);
    } catch (error) {
      last = reason(error);
      if ((await tip(repo, branch)) === base) throw new LandFailed(`Push of ${commit.slice(0, 8)} to origin ${branch} was refused: ${last}`);
      continue;
    }
    await git(repo, ["reset", "-q", "--", change.path]).catch(() => undefined);
    return commit;
  }
  throw new LandFailed(`origin ${branch} moved under each of ${TRIES} pushes of ${change.path}; the last refusal: ${last}`);
}

/** Writes each file of `path` in `treeish` that is missing on disk, so the working tree has a restored path before prime-sync moves the checkout. */
export async function writeMissing(repo: string, treeish: string, path: string): Promise<void> {
  const entries = (await git(repo, ["ls-tree", "-r", "-z", "--full-tree", treeish, "--", path])).split("\0").filter(Boolean);
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const name = entry.slice(tab + 1);
    const [mode, type, sha] = entry.slice(0, tab).split(" ") as [string, string, string];
    const file = join(repo, name);
    if (type !== "blob" || (await lstat(file).then(() => true, () => false))) continue;
    const { stdout } = await run("git", ["-C", repo, "cat-file", "blob", sha], { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 });
    await mkdir(dirname(file), { recursive: true });
    if (mode === "120000") await symlink(stdout.toString(), file);
    else await writeFile(file, stdout, { mode: mode === "100755" ? 0o755 : 0o644 });
  }
}
