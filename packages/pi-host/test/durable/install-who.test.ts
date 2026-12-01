/**
 * Only agent factory's work thread installs pi-host: scripts/install-pi-host-box.mjs exits 2 before it builds anything when its environment
 * carries a job's tag or another thread's tag (`owner-tag.ts`), and goes on for the work thread, its check wakes and an untagged terminal.
 * Each run here points the script at an empty git repo and a temp home, so a run that passes the check stops at `git rev-parse` with exit 1.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ownerTag } from "../../src/durable/owner-tag.ts";

const SCRIPT = join(import.meta.dirname, "../../../../scripts/install-pi-host-box.mjs");
const WORK_THREAD = "72ba1ed2-e04e-4284-a4da-3547edb6a3d9";
const OTHER_THREAD = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64";
const REFUSAL = "install-pi-host-box: only agent factory's work thread installs pi-host. Push your commit and send its sha to your parent.";

const dir = mkdtempSync(join(tmpdir(), "install-who-"));
const repo = join(dir, "repo");
spawnSync("git", ["init", "-q", repo]);
after(() => rmSync(dir, { recursive: true, force: true }));

/** This process's environment without the tags of the thread or job that runs the test. */
const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(LC_PRIME_|PI_HOST_THREAD$|PI_HOST_CONVERSATION$)/.test(key)));

/** The tags a kernel of `thread` carries, as pi-host's rlm.ts sets them: the conversation is 1 at the root and the job's own below it. */
function kernel(thread: string, jobs: number[] = []): Record<string, string> {
  const { PATH: _path, ...tags } = ownerTag(thread, "", ":", "us-metal02", jobs);
  return { ...tags, PI_HOST_THREAD: thread, PI_HOST_CONVERSATION: String(jobs.at(-1) ?? 1) };
}

const defined = (tags: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(tags).filter((entry): entry is [string, string] => entry[1] !== undefined));

function install(tags: Record<string, string | undefined>, ...args: string[]) {
  const home = mkdtempSync(join(dir, "home-"));
  const result = spawnSync(process.execPath, [SCRIPT, "--repo", repo, "--home", home, "--ref", "HEAD", ...args], { encoding: "utf8", env: { ...clean, ...defined(tags) } });
  return { status: result.status, stderr: result.stderr, built: existsSync(join(home, ".local")) };
}

const refused = (run: ReturnType<typeof install>): void => {
  assert.equal(run.status, 2, run.stderr);
  assert.equal(run.stderr.trim(), REFUSAL);
  assert.equal(run.built, false);
};
const passed = (run: ReturnType<typeof install>): void => {
  assert.equal(run.status, 1, run.stderr);
  assert.ok(!run.stderr.includes(REFUSAL), run.stderr);
  assert.match(run.stderr, /git rev-parse/);
};

test("a job's kernel refuses in every mode that changes the box", () => {
  for (const args of [[], ["--no-restart"], ["--prepare-only"]]) refused(install(kernel(WORK_THREAD, [487746]), ...args));
});

test("a job that dropped its job tag still refuses by its conversation", () => {
  refused(install({ ...kernel(WORK_THREAD, [487746]), LC_PRIME_JOB: undefined }));
});

test("another agent's work thread, and its job, refuse", () => {
  refused(install(kernel(OTHER_THREAD)));
  refused(install(kernel(OTHER_THREAD, [12])));
});

test("a Prime chat's kernel, tagged by sieun-rules kernel-own.py, refuses", () => {
  refused(install({ LC_PRIME_SESSION: "01a2330c-12b2-7751-a68a-216c29024026@us-metal02" }));
});

test("agent factory's work thread passes", () => {
  passed(install(kernel(WORK_THREAD)));
});

test("a check wake a job set, tagged by apps/chat's jobTags, refuses", () => {
  refused(install({ LC_PRIME_SESSION: `${WORK_THREAD}@us-metal02`, LC_PRIME_JOB: `${WORK_THREAD}:487746`, PI_HOST_CONVERSATION: "487746" }));
});

test("a check wake of the work thread, tagged by apps/chat's runCheck, passes", () => {
  passed(install({ LC_PRIME_SESSION: `${WORK_THREAD}@us-metal02` }));
});

test("a terminal with no tag passes", () => {
  passed(install({}));
});

test("--verify-loaded and --checks-only change nothing live and run from a job", () => {
  const job = kernel(WORK_THREAD, [487746]);
  const verify = spawnSync(process.execPath, [SCRIPT, "--verify-loaded", "--home", dir], { encoding: "utf8", env: { ...clean, ...job } });
  assert.ok(!verify.stderr.includes(REFUSAL), verify.stderr);
  assert.match(verify.stdout, /loaded variables/);
  passed(install(job, "--checks-only"));
});
