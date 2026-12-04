#!/usr/bin/env node
// pre-push: refuses a push whose tip fails apps/chat's server typecheck, `tsc --noEmit -p server/tsconfig.json`.
// Hard limit, shared state: a main that fails it stops every apps/chat release for every job.
// On 12-02 bde91af78 (fence.ts TS1470), d9615daf3 (request-log.ts TS2345) and 69a46f0f3 (reload.ts TS2488) each did, and main could not release for over an hour.
// It checks the pushed commit and copies no repo (c193): every file of the program that the commit tracks reads as the commit holds it, and a file it lacks does not exist.
// On 12-02 23:12 KST an earlier version read files the commit shared with the tree from disk, and another job's save during the check failed a clean push.
// It runs only when the pushed commits change a file of that program, a TypeScript file they delete, or the tsconfig.
// When they change a file of the program or a module of scripts/, such as release-apps-chat.mjs, it also refuses a tip whose program holds a repo file that the
// commit's own archivePaths leaves out of the release copy (release-archive.mjs), as 8dd388bc4 did with unit-bind.ts on 12-04.
// When they change a file the http1 fetch entries check reads, it runs that check on the tip too (http1-entries.mjs), as 899792eb0 failed it on 12-04.
// Each run stores every path the compiler asked about and the result, keyed by a hash of those paths at the commit. A push whose
// commit hashes the same reuses the result in seconds: on 12-03 four pushes of one job lost the race to main while the check ran,
// and the job then pushed with --no-verify.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pushedCommits } from "./mass-delete.mjs";
import { entriesCheck } from "./http1-entries.mjs";
import { gapRefusal, RELEASE_SCRIPT, releaseGaps } from "./release-archive.mjs";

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
  const entries = (dir) => {
    const own = children.get(dir);
    const files = new Set(own?.files);
    const directories = new Set(own?.directories);
    let found = [];
    try { found = readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of found) {
      const full = path.join(dir, entry.name);
      if (!fromDisk(full)) continue;
      let stat = entry;
      if (entry.isSymbolicLink()) try { stat = statSync(full); } catch { continue; }
      if (stat.isDirectory()) directories.add(entry.name);
      else if (stat.isFile()) files.add(entry.name);
    }
    return { files: [...files], directories: [...directories] };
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
  return { blobs, children, fromDisk, entries, read };
}

/**
 * A compiler host and config host that read the commit through `view`.
 * Each path it is asked about goes into `probes` as its kind and the path: f for a file, d for a directory, l for a listing.
 */
function commitHost(options, view, probes) {
  const host = ts.createIncrementalCompilerHost(options);
  const note = (kind, file) => {
    if (probes && file !== options.tsBuildInfoFile) probes.add(kind + file);
  };
  const fileExists = (file) => {
    note("f", file);
    return view.blobs.has(file) || (view.fromDisk(file) && ts.sys.fileExists(file));
  };
  const readFile = (file) => {
    note("f", file);
    return view.read(file);
  };
  const directoryExists = (dir) => {
    note("d", dir);
    return view.children.has(dir) || (view.fromDisk(dir) && ts.sys.directoryExists(dir));
  };
  const entries = (dir) => {
    note("l", dir);
    return view.entries(dir);
  };
  const readDirectory = (root, extensions, excludes, includes, depth) =>
    ts.matchFiles(root, extensions, excludes, includes, ts.sys.useCaseSensitiveFileNames, ts.sys.getCurrentDirectory(), depth, entries, (p) => p);
  Object.assign(host, {
    fileExists,
    readFile,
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

/** The commit's server program: its file names and its diagnostics on demand. Each path the compiler asks about goes into `probes`. */
export function serverProgram(cwd, commit, view = commitView(cwd, commit), probes = undefined) {
  loadTs();
  const configPath = path.join(cwd, TSCONFIG);
  const configHost = commitHost({}, view, probes);
  const configText = configHost.readFile(configPath);
  if (configText === undefined) return null;
  const json = ts.parseConfigFileTextToJson(configPath, configText);
  const config = ts.parseJsonConfigFileContent(json.config ?? {}, { ...configHost, useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames, onUnRecoverableConfigFileDiagnostic: () => {} }, path.dirname(configPath), undefined, configPath);
  const options = { ...config.options, incremental: true, tsBuildInfoFile: buildInfo(configPath) };
  const host = commitHost(options, view, probes);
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

/**
 * Past checks, newest first: the paths each one's compiler asked about, a hash of what they held, its program files and its result.
 * A commit whose same paths hash the same compiles the same program from the same bytes, so it gets the same result.
 * The hash also covers this hook's own source, and the size and mtime of each file read from outside git, such as node_modules.
 */
const inputsFile = (configPath) => buildInfo(configPath).replace(/\.tsbuildinfo$/, ".inputs.json");
const KEEP = 8;
const hookSource = readFileSync(fileURLToPath(import.meta.url));

function probeValue(view, probe) {
  const kind = probe[0];
  const file = probe.slice(1);
  if (kind === "l") {
    const { files, directories } = view.entries(file);
    return `${files.sort().join("/")}|${directories.sort().join("/")}`;
  }
  if (!view.fromDisk(file)) return kind === "f" ? (view.blobs.get(file) ?? "-") : view.children.has(file) ? "d" : "-";
  try {
    const stat = statSync(file);
    if (kind === "d") return stat.isDirectory() ? "d" : "-";
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : "-";
  } catch {
    return "-";
  }
}

export function inputsDigest(view, probes) {
  const hash = createHash("sha1").update(hookSource);
  for (const probe of probes) hash.update(`\0${probe}\0${probeValue(view, probe)}`);
  return hash.digest("hex");
}

function readRecords(file) {
  try {
    const records = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

function saveRecord(file, record) {
  const records = [record, ...readRecords(file).filter((r) => r.digest !== record.digest)].slice(0, KEEP);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, JSON.stringify(records));
  renameSync(temp, file);
}

const compiles = (count) => `${count} file${count === 1 ? "" : "s"} ${TSCONFIG} compiles`;

const refusal = (tip, result) => [
  `pre-push: refused ${tip.slice(0, 9)}, because apps/chat's server typecheck (tsc --noEmit -p ${TSCONFIG}) fails on it with ${result.count} error${result.count === 1 ? "" : "s"}, and a main that fails it stops every chat app release:`,
  ...result.text.trimEnd().split("\n").map((line) => `  ${line}`),
  "",
].join("\n");

/**
 * The type check's verdict for one pushed tip: a refusal, or null when it passes or the push touches no file of the program, a one-line note,
 * and the program's repo files when the push changes a TypeScript or JSON file.
 * A past check whose paths hash the same at `tip` answers in seconds; otherwise the program is built from the commit as before.
 */
function typeCheckTip(cwd, tip, changed) {
  const relevant = changed.filter((file) => MAYBE_TS.test(file));
  if (relevant.length === 0) return { refusal: null, note: "pre-push: no type check, because the push changes no TypeScript or JSON file" };
  const view = commitView(cwd, tip);
  const configPath = path.join(cwd, TSCONFIG);
  const store = inputsFile(configPath);
  const past = readRecords(store).find((record) => record.digest === inputsDigest(view, record.probes));
  if (past) {
    const read = new Set(past.probes.filter((probe) => probe[0] === "f" && probe.startsWith(`f${cwd}${path.sep}`)).map((probe) => path.relative(cwd, probe.slice(1))));
    if (!relevant.some((file) => file === TSCONFIG || read.has(file))) return { refusal: null, note: `pre-push: no type check, because the push changes none of the ${compiles(past.files.length)}`, files: past.files };
    if (past.result) {
      const same = `the ${compiles(past.files.length)} hold the same bytes as at ${past.commit.slice(0, 9)}, checked before`;
      return past.result.count === 0
        ? { refusal: null, note: `pre-push: type check passed from cache, because ${same}`, files: past.files }
        : { refusal: refusal(tip, past.result), note: `pre-push: type check failed from cache, because ${same}`, files: past.files };
    }
  }
  const probes = new Set();
  const program = serverProgram(cwd, tip, view, probes);
  if (program === null) return { refusal: null, note: null };
  const files = [...program.files].filter((file) => file.startsWith(cwd + path.sep) && !view.fromDisk(file)).map((file) => path.relative(cwd, file));
  const deletedTs = (file) => TS_FILE.test(file) && git(["ls-tree", "--full-tree", "--name-only", tip, "--", file], cwd).trim() === "";
  let result = null;
  if (relevant.some((file) => file === TSCONFIG || program.files.has(path.join(cwd, file)) || deletedTs(file))) {
    const errors = program.diagnostics().filter((d) => d.category === ts.DiagnosticCategory.Error);
    result = { count: errors.length, text: errors.length === 0 ? "" : ts.formatDiagnostics(errors, { getCanonicalFileName: (f) => f, getCurrentDirectory: () => cwd, getNewLine: () => "\n" }) };
  }
  const sorted = [...probes].sort();
  saveRecord(store, { digest: inputsDigest(view, sorted), commit: tip, probes: sorted, files, result });
  if (result === null) return { refusal: null, note: `pre-push: no type check, because the push changes none of the ${compiles(files.length)}`, files };
  return { refusal: result.count === 0 ? null : refusal(tip, result), note: null, files };
}

/**
 * The verdict for one pushed tip: the type check's, then, when the push changes a file of the program or a module of scripts/, whether the
 * chat app release copies every repo file of the program (release-archive.mjs), then the http1 fetch entries check. Each refusal is its own entry.
 */
export async function checkTip(cwd, tip, changed) {
  const typed = typeCheckTip(cwd, tip, changed);
  const refusals = typed.refusal ? [typed.refusal] : [];
  const notes = typed.note ? [typed.note] : [];
  if (typed.files) {
    const program = new Set(typed.files);
    // The list is code in scripts/release-apps-chat.mjs, which may read it from a module beside it.
    if (changed.some((file) => program.has(file) || /^scripts\/[^/]+\.mjs$/.test(file))) {
      const missing = await releaseGaps(cwd, tip, typed.files);
      if (missing === null) notes.push(`pre-push: no release copy check, because ${tip.slice(0, 9)} has no archivePaths in ${RELEASE_SCRIPT}`);
      else if (missing.length > 0) refusals.push(gapRefusal(tip, missing));
      else notes.push(`pre-push: the chat app release copies all ${compiles(typed.files.length)}`);
    }
  }
  const entries = await entriesCheck(cwd, tip, changed);
  if (entries.refusal) refusals.push(entries.refusal);
  if (entries.note) notes.push(entries.note);
  return { refusals, notes };
}

/** Every refusal for the push: one typecheck and one release copy check of each pushed tip. */
export async function checkPush(cwd, input) {
  const problems = [];
  for (const line of input.split("\n").filter(Boolean)) {
    const tip = line.split(" ")[1];
    if (!tip || /^0+$/.test(tip)) continue;
    const changed = rangePaths(cwd, pushedCommits(cwd, line));
    const { refusals, notes } = await checkTip(cwd, tip, changed);
    for (const note of notes) process.stderr.write(`${note}\n`);
    problems.push(...refusals);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const cwd = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
    const problems = await checkPush(cwd, readFileSync(0, "utf8"));
    if (problems.length > 0) {
      process.stderr.write(problems.join("\n"));
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`pre-push server typecheck failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
