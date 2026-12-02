import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { serverProgram } from "../scripts/git-hooks/server-typecheck.mjs";
import { archivePaths } from "../scripts/release-apps-chat.mjs";

// On 11-30 6efef875a made a chat script import two legacy files the release copy left out, and every release failed its server
// typecheck with TS2307 until da3108c78, while tsc in the checkout passed. The release copies only the paths archivePaths lists.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the release copy holds every repo file of apps/chat's server typecheck program at HEAD", () => {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  const paths = archivePaths(repo, head);
  const covered = (file) => paths.some((p) => file === p || file.startsWith(`${p}/`));
  const missing = [...serverProgram(repo, head).files]
    .map((file) => path.relative(repo, file))
    .filter((file) => !file.startsWith("..") && !file.split(path.sep).includes("node_modules") && !covered(file));
  assert.deepEqual(missing, [], `add each file to archivePaths in scripts/release-apps-chat.mjs, or the release's server typecheck fails with TS2307:\n${missing.join("\n")}`);
});
