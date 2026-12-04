import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { releaseGaps } from "../scripts/git-hooks/release-archive.mjs";
import { commitView, serverProgram } from "../scripts/git-hooks/server-typecheck.mjs";

// On 11-30 6efef875a made a chat script import two legacy files the release copy left out, and every release failed its server
// typecheck with TS2307 until da3108c78, while tsc in the checkout passed. The release copies only the paths archivePaths lists.
// On 12-04 8dd388bc4 did the same with unit-bind.ts until 8b621675a. pre-push judges each pushed tip with the same releaseGaps.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });

/** The release gaps of commit `sha`, by its own archivePaths, over the repo files its server program reads, as the hook counts them. */
async function gapsAt(sha) {
  const view = commitView(repo, sha);
  const files = [...serverProgram(repo, sha, view).files].filter((file) => file.startsWith(repo + path.sep) && !view.fromDisk(file)).map((file) => path.relative(repo, file));
  return releaseGaps(repo, sha, files);
}

test("the release copy holds every repo file of apps/chat's server typecheck program at HEAD", async () => {
  const missing = await gapsAt(git(["rev-parse", "HEAD"]).stdout.trim());
  assert.deepEqual(missing, [], `add each file to archivePaths in scripts/release-apps-chat.mjs, or the release's server typecheck fails with TS2307:\n${missing?.join("\n")}`);
});

test("8dd388bc4 leaves unit-bind.ts out of its own release copy, and 8b621675a puts it in", async (t) => {
  if (git(["cat-file", "-e", "8dd388bc4^{commit}"]).status !== 0 || git(["cat-file", "-e", "8b621675a^{commit}"]).status !== 0) return t.skip("this clone lacks the two commits");
  assert.deepEqual(await gapsAt("8dd388bc4"), ["packages/pi-host/src/durable/unit-bind.ts"]);
  assert.deepEqual(await gapsAt("8b621675a"), []);
});
