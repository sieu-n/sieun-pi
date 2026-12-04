// The chat app release copies only the paths archivePaths in scripts/release-apps-chat.mjs lists, and runs the server typecheck there.
// A file of that program outside the list exists in the checkout and is missing in the release, so tsc passes here and the release fails with TS2307.
// On 11-30 (6efef875a) and 12-04 (8dd388bc4 added unit-bind.ts, which fence-net.ts imports) every release failed that way for hours.
// pre-push (server-typecheck.mjs) and tests/release-archive-covers-server.test.mjs both judge a commit with releaseGaps.
import { spawnSync } from "node:child_process";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const RELEASE_SCRIPT = "scripts/release-apps-chat.mjs";
/** Where a module read from a commit seems to sit; nothing reads this folder from disk. */
const VIEW_ROOT = "/sieun-pi-commit-view";

function blob(cwd, sha, file) {
  const result = spawnSync("git", ["cat-file", "blob", `${sha}:${file}`], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  return result.status === 0 ? result.stdout : null;
}

/** Each commit view's URL prefix and the commit it reads. */
let views = null;

function registerViews() {
  if (views) return views;
  views = new Map();
  const viewOf = (url) => [...views.keys()].find((prefix) => url.startsWith(prefix));
  module.registerHooks({
    resolve(specifier, context, next) {
      if (viewOf(specifier)) return { url: specifier, format: "module", shortCircuit: true };
      if (context.parentURL && viewOf(context.parentURL) && /^\.\.?\//.test(specifier)) return { url: new URL(specifier, context.parentURL).href, format: "module", shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      const prefix = viewOf(url);
      if (!prefix) return next(url, context);
      const { cwd, sha } = views.get(prefix);
      const file = decodeURIComponent(url.slice(prefix.length));
      const source = blob(cwd, sha, file);
      if (source === null) throw new Error(`${sha.slice(0, 9)} holds no ${file}`);
      return { format: "module", source, shortCircuit: true };
    },
  });
  return views;
}

/** The repo module `file` as commit `sha` holds it, with each module it imports by a relative path read from the same commit. */
export function importAt(cwd, sha, file) {
  const prefix = pathToFileURL(path.join(VIEW_ROOT, sha)).href + "/";
  registerViews().set(prefix, { cwd, sha });
  return import(prefix + file);
}

/** The paths the release of `sha` copies, by that commit's own archivePaths, or null when the commit has none to call. */
export async function archivePathsAt(cwd, sha) {
  if (typeof module.registerHooks !== "function") return null;
  if (spawnSync("git", ["cat-file", "-e", `${sha}:${RELEASE_SCRIPT}`], { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }).status !== 0) return null;
  const { archivePaths } = await importAt(cwd, sha, RELEASE_SCRIPT);
  return typeof archivePaths === "function" ? archivePaths(cwd, sha) : null;
}

/** Each repo file of `files` (repo-relative paths) that no path of `paths` covers; node_modules and files outside the repo are not copied by git. */
export function uncovered(files, paths) {
  const covered = (file) => paths.some((p) => file === p || file.startsWith(`${p}/`));
  return files.filter((file) => !file.startsWith("..") && !file.split("/").includes("node_modules") && !covered(file)).sort();
}

/** The program files of commit `sha` that its release would leave out, or null when the commit has no archivePaths. */
export async function releaseGaps(cwd, sha, files) {
  const paths = await archivePathsAt(cwd, sha);
  return paths === null ? null : uncovered(files, paths);
}

export const gapRefusal = (tip, missing) => [
  `pre-push: refused ${tip.slice(0, 9)}, because apps/chat's server typecheck compiles ${missing.length} file${missing.length === 1 ? "" : "s"} that the chat app release does not copy, so every release would fail its type check with TS2307:`,
  ...missing.map((file) => `  ${file}`),
  `Add each file to archivePaths in ${RELEASE_SCRIPT}, in the same commit.`,
  "",
].join("\n");
