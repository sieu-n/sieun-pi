#!/usr/bin/env node
// pre-push: refuses a push whose tip fails apps/chat's server typecheck, `tsc --noEmit -p server/tsconfig.json`.
// Hard limit, shared state: a main that fails it stops every apps/chat release for every job.
// On 12-02 bde91af78 (fence.ts TS1470), d9615daf3 (request-log.ts TS2345) and 69a46f0f3 (reload.ts TS2488) each did, and main could not release for over an hour.
// It checks the pushed commit and copies no repo (c193): every file of the program that the commit tracks reads as the commit holds it, and a file it lacks does not exist.
// On 12-02 23:12 KST an earlier version read files the commit shared with the tree from disk, and another job's save during the check failed a clean push.
// It runs only when the pushed commits change a file of that program, a TypeScript file they delete, or the tsconfig.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pushedCommits } from "./mass-delete.mjs";

export const TSCONFIG = "apps/chat/server/tsconfig.json";
const hooks = path.dirname(fileURLToPath(import.meta.url));
let ts;

/** TypeScript from apps/chat's node_modules, loaded only for a push that changes a TypeScript or JSON file. */
function loadTs() {
  try {
    ts ??= createRequire(path.join(hooks, "../../apps/chat/package.json"))("typescript");
  } catch {
    throw new Error("apps/chat/node_modules holds no typescript; run npm ci in apps/chat, then push again");
  }
}
const TS_FILE = /\.(?:[cm]?ts|tsx)$/;
const MAYBE_TS = /\.(?:[cm]?[tj]s|tsx|json)$/;

function git(args, cwd, input, encoding = "utf8") {
  const result = spawnSync("git", args, { cwd, input, encoding, maxBuffer: 1024 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${String(result.stderr).trim()}`);
  return result.stdout;
}

const zlist = (text) => text.split("\0").filter(Boolean);

/** Each path the commits add, change or delete. */
export function rangePaths(cwd, commits) {
  const paths = new Set();
  for (const commit of commits) for (const file of zlist(git(["diff-tree", "--no-commit-id", "-r", "-z", "-m", "--root", "--no-renames", "--name-only", commit], cwd))) paths.add(file);
  return [...paths];
}

const blobSha = (bytes) => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/**
 * The pushed commit's files, so the program never reads a file another job saved in the shared checkout, before or during the check.
 * Each file the commit tracks reads from disk only when its bytes hash to the commit's blob, and from git otherwise.
 * A file outside the checkout, an ignored one such as node_modules, or one under a tracked symlink reads from disk; any other file the commit lacks does not exist.
 */
export function commitView(cwd, commit) {
  const blobs = new Map();
  const links = new Set();
  const children = new Map();
  const node = (dir) => children.get(dir) ?? children.set(dir, { files: new Set(), directories: new Set() }).get(dir);
  node(cwd);
  for (const entry of zlist(git(["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--full-tree", commit], cwd))) {
    const tab = entry.indexOf("\t");
    const [mode, type, sha] = entry.slice(0, tab).split(" ");
    if (type !== "blob") continue;
    const file = path.join(cwd, entry.slice(tab + 1));
    if (mode === "120000") links.add(file);
    else {
      blobs.set(file, sha);
      node(path.dirname(file)).files.add(path.basename(file));
    }
    for (let dir = path.dirname(file); dir !== cwd && !node(path.dirname(dir)).directories.has(path.basename(dir)); dir = path.dirname(dir)) {
      node(path.dirname(dir)).directories.add(path.basename(dir));
      node(dir);
    }
  }
  const ignored = new Set(zlist(git(["-c", "core.quotePath=false", "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], cwd)).map((file) => path.join(cwd, file).replace(/\/$/, "")));
  const onDisk = new Map();
  const fromDisk = (file) => {
    let found = onDisk.get(file);
    if (found !== undefined) return found;
    found = file === cwd ? false : !file.startsWith(cwd + path.sep) || ignored.has(file) || links.has(file) || fromDisk(path.dirname(file));
    onDisk.set(file, found);
    return found;
  };
  const texts = new Map();
  const read = (file) => {
    const sha = blobs.get(file);
    if (sha === undefined) return fromDisk(file) ? ts.sys.readFile(file) : undefined;
    let text = texts.get(file);
    if (text !== undefined) return text;
    let bytes = null;
    try { bytes = readFileSync(file); } catch {}
    if (bytes === null || blobSha(bytes) !== sha) bytes = Buffer.from(git(["cat-file", "blob", sha], cwd, undefined, "buffer"));
    text = bytes.toString("utf8");
    texts.set(file, text);
    return text;
  };
  return { blobs, children, fromDisk, read };
}

/** A compiler host and config host that read the commit through `view`. */
function commitHost(options, view) {
  const host = ts.createIncrementalCompilerHost(options);
  const fileExists = (file) => view.blobs.has(file) || (view.fromDisk(file) && ts.sys.fileExists(file));
  const directoryExists = (dir) => view.children.has(dir) || (view.fromDisk(dir) && ts.sys.directoryExists(dir));
  const entries = (dir) => {
    const own = view.children.get(dir);
    const files = new Set(own?.files);
    const directories = new Set(own?.directories);
    let found = [];
    try { found = readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of found) {
      const full = path.join(dir, entry.name);
      if (!view.fromDisk(full)) continue;
      let stat = entry;
      if (entry.isSymbolicLink()) try { stat = statSync(full); } catch { continue; }
      if (stat.isDirectory()) directories.add(entry.name);
      else if (stat.isFile()) files.add(entry.name);
    }
    return { files: [...files], directories: [...directories] };
  };
  const readDirectory = (root, extensions, excludes, includes, depth) =>
    ts.matchFiles(root, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, ts.sys.getCurrentDirectory(), depth, entries, (p) => p);
  Object.assign(host, {
    fileExists,
    readFile: view.read,
    directoryExists,
    readDirectory,
    getDirectories: (dir) => entries(dir).directories,
    realpath: (file) => (view.fromDisk(file) && ts.sys.realpath ? ts.sys.realpath(file) : file),
  });
  return host;
}

/**
 * The tsbuildinfo that keeps each file's last check, one per checkout, so a push rechecks only the files its change can reach.
 * A full check measured 111 to 180 s at box load 240 to 430 on us-metal02 (12-02), close to the 3 minutes a push may take.
 */
const buildInfo = (configPath) => path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "sieun-pi-push", `server-${createHash("sha1").update(configPath).digest("hex").slice(0, 12)}.tsbuildinfo`);

/** The commit's server program: its file names and its diagnostics on demand. */
export function serverProgram(cwd, commit) {
  loadTs();
  const view = commitView(cwd, commit);
  const configPath = path.join(cwd, TSCONFIG);
  const configHost = commitHost({}, view);
  const configText = configHost.readFile(configPath);
  if (configText === undefined) return null;
  const json = ts.parseConfigFileTextToJson(configPath, configText);
  const config = ts.parseJsonConfigFileContent(json.config ?? {}, { ...configHost, useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, onUnRecoverableConfigFileDiagnostic: () => {} }, path.dirname(configPath), undefined, configPath);
  const options = { ...config.options, incremental: true, tsBuildInfoFile: buildInfo(configPath) };
  const host = commitHost(options, view);
  host.writeFile = (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}`;
    writeFileSync(temp, text);
    renameSync(temp, file);
  };
  const builder = ts.createIncrementalProgram({ rootNames: config.fileNames, options, host, configFileParsingDiagnostics: [...(json.error ? [json.error] : []), ...config.errors] });
  return {
    files: new Set(builder.getSourceFiles().map((file) => path.resolve(file.fileName))),
    diagnostics: () => {
      const found = [...builder.getConfigFileParsingDiagnostics(), ...builder.getOptionsDiagnostics(), ...builder.getGlobalDiagnostics(), ...builder.getSyntacticDiagnostics(), ...builder.getSemanticDiagnostics()];
      builder.emit();
      return found;
    },
  };
}

/** The refusal for one pushed tip, or null when it passes or the push touches no file of the program. */
export function checkTip(cwd, tip, changed) {
  const relevant = changed.filter((file) => MAYBE_TS.test(file));
  if (relevant.length === 0) return null;
  const program = serverProgram(cwd, tip);
  if (program === null) return null;
  const deletedTs = (file) => TS_FILE.test(file) && git(["ls-tree", "--full-tree", "--name-only", tip, "--", file], cwd).trim() === "";
  if (!relevant.some((file) => file === TSCONFIG || program.files.has(path.join(cwd, file)) || deletedTs(file))) return null;
  const errors = program.diagnostics().filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length === 0) return null;
  const text = ts.formatDiagnostics(errors, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => cwd, getNewLine: () => "\n" });
  return [
    `pre-push: refused ${tip.slice(0, 9)}, because apps/chat's server typecheck (tsc --noEmit -p ${TSCONFIG}) fails on it with ${errors.length} error${errors.length === 1 ? "" : "s"}, and a main that fails it stops every chat app release:`,
    ...text.trimEnd().split("\n").map((line) => `  ${line}`),
    "",
  ].join("\n");
}

/** Every refusal for the push: one typecheck of each pushed tip. */
export function checkPush(cwd, remote, input) {
  const problems = [];
  for (const line of input.split("\n").filter(Boolean)) {
    const tip = line.split(" ")[1];
    if (!tip || /^0+$/.test(tip)) continue;
    const changed = rangePaths(cwd, pushedCommits(cwd, remote, line));
    const problem = checkTip(cwd, tip, changed);
    if (problem) problems.push(problem);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const cwd = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
    const problems = checkPush(cwd, process.argv[2], readFileSync(0, "utf8"));
    if (problems.length > 0) {
      process.stderr.write(problems.join("\n"));
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`pre-push server typecheck failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
