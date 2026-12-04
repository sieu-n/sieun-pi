#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCKFILES = ["package-lock.json", "bun.lock"];

/**
 * Every folder of the release whose package.json names dependencies, within the paths install-manifest.json counts (each entry's source,
 * its `carries` and the root package.json). Until 12-01 only the root and legacy/prime/user-history got node_modules, so from 11-30 15:27Z
 * each us-metal02 release lacked skills/aside-browser/box/node_modules and every box Chrome start failed on import('playwright-core').
 */
export function dependencyDirs(root) {
  const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf8"));
  const found = new Set();
  const visit = rel => {
    let stat;
    try { stat = lstatSync(join(root, rel)); } catch { return; }
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, rel))) if (name !== "node_modules") visit(join(rel, name));
    } else if (stat.isFile() && basename(rel) === "package.json"
      && Object.keys(JSON.parse(readFileSync(join(root, rel), "utf8")).dependencies ?? {}).length) found.add(dirname(rel));
  };
  for (const path of new Set(["package.json", ...(manifest.carries ?? []), ...manifest.entries.flatMap(entry => entry.source ? [entry.source] : [])])) visit(path);
  return [...found].sort();
}
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "NODE_PATH"].includes(key)));

export function run(command, args, cwd, capture = false) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : process.stderr, process.stderr] });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed (${result.signal ?? result.status})`);
  return result.stdout?.trim() ?? "";
}

function inside(root, path) {
  const name = relative(root, path);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith("../"));
}

function physicalDirectory(path) {
  if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) throw new Error(`Runtime directory must not pass through a symlink: ${path}`);
}

function validateLinks(root, directory = root) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      // Data integrity: a release must remain self-contained when moved out of the staging directory.
      if (isAbsolute(readlinkSync(path)) || !inside(root, realpathSync(path))) throw new Error(`Runtime symlink escapes its release or is not relocatable: ${path}`);
    } else if (entry.isDirectory()) validateLinks(root, path);
  }
}

function validate(root, execute) {
  physicalDirectory(root);
  for (const name of ["scripts/manage.py", "install-manifest.json", "packages/sieun-rules/src/index.ts", "legacy/prime/user-history/extension/index.ts"]) {
    if (!lstatSync(join(root, name)).isFile()) throw new Error(`Missing runtime file: ${name}`);
  }
  const manifest = JSON.parse(readFileSync(join(root, "install-manifest.json"), "utf8"));
  for (const entry of manifest.entries) {
    if (entry.source && (!inside(root, resolve(root, entry.source)) || !existsSync(join(root, entry.source)))) throw new Error(`Missing or unsafe manifest source: ${entry.source}`);
  }
  validateLinks(root);
  for (const directory of dependencyDirs(root)) {
    const cwd = join(root, directory);
    // Data integrity: a release whose folder lacks the node_modules its package.json names fails here and never becomes current.
    if (!existsSync(join(cwd, "node_modules"))) throw new Error(`Missing node_modules in ${directory}, whose package.json names dependencies`);
    physicalDirectory(join(cwd, "node_modules"));
    execute(process.execPath, ["--input-type=module", "--eval", `
      import { existsSync, readFileSync, realpathSync } from 'node:fs';
      import { fileURLToPath } from 'node:url';
      import { isAbsolute, relative } from 'node:path';
      const root = process.argv[1];
      for (const name of Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).dependencies ?? {})) {
        const path = fileURLToPath(import.meta.resolve(name));
        if (!existsSync(path)) throw new Error('Missing dependency: ' + name);
        const location = relative(root, realpathSync(path));
        if (isAbsolute(location) || location === '..' || location.startsWith('../')) throw new Error('Dependency outside runtime: ' + name);
      }
      if (existsSync('node_modules/@silvia-odwyer/photon-node')) await import('@silvia-odwyer/photon-node');
    `, root], cwd);
  }
}

/** package.json without its "pi" key, which releases before the bundle entry (extension/entry.ts) rewrote. */
const dependencyFields = path => { const { pi: _pi, ...rest } = JSON.parse(readFileSync(path, "utf8")); return JSON.stringify(rest); };

function sameDependencies(installed, staged) {
  try {
    physicalDirectory(join(realpathSync(installed), "node_modules"));
    const lock = (dir, name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name)) : Buffer.alloc(0);
    return LOCKFILES.every(name => lock(installed, name).equals(lock(staged, name)))
      && dependencyFields(join(installed, "package.json")) === dependencyFields(join(staged, "package.json"));
  } catch {
    return false;
  }
}

/**
 * Builds the user-history extension bundle in `dir` with the release's own esbuild (src/build-extension-bundle.ts). Prime's loader runs every
 * extension module through jiti, and on the Mac on 10-20 the 47 source files took 400 to 610 ms of each worker start against 22 to 174 ms for
 * one bundle, while a new thread's first turn waits for that start. extension/entry.ts loads the bundle while it matches the source. A folder
 * with no esbuild keeps loading the source.
 */
export function bundleExtension(dir, execute = run) {
  if (!existsSync(join(dir, "node_modules/esbuild/package.json"))) return false;
  execute(process.execPath, ["src/build-extension-bundle.ts"], dir);
  return true;
}

/**
 * Gives `target` the files of `source`: an APFS clone on the Mac, hard links elsewhere. On us-metal02's ext4 `cp --reflink=auto` fell back to a
 * full copy, so each release carried its own 1.15 GB of node_modules and took 20 s to build (11-30).
 */
function cloneTree(source, target, execute) {
  const args = process.platform === "darwin" ? ["-c", "-R", realpathSync(source), target] : ["-a", "-l", realpathSync(source), target];
  execute("cp", args, dirname(target));
}

/**
 * Swaps each regular file in `staging` for a hard link to the file at the same path in `previous` when both hold the same bytes and owner execute bit, so
 * a release stores only the files its commit changed. Both trees stay read-only after their install, and a file that differs keeps its own
 * copy. Returns how many files it linked and the bytes that saved.
 */
export function linkUnchanged(previous, staging) {
  let files = 0, bytes = 0;
  const visit = rel => {
    for (const entry of readdirSync(join(staging, rel), { withFileTypes: true })) {
      const name = join(rel, entry.name);
      if (entry.isDirectory()) { visit(name); continue; }
      if (!entry.isFile()) continue;
      const fresh = join(staging, name), old = join(previous, name);
      let before;
      try { before = lstatSync(old); } catch { continue; }
      const after = lstatSync(fresh);
      if (!before.isFile() || before.size !== after.size || (before.mode & 0o100) !== (after.mode & 0o100)) continue;
      if (!readFileSync(old).equals(readFileSync(fresh))) continue;
      const temporary = `${fresh}.link-${process.pid}`;
      try { linkSync(old, temporary); } catch { continue; }
      renameSync(temporary, fresh);
      files += 1;
      bytes += after.size;
    }
  };
  visit("");
  return { files, bytes };
}

function exportCommit(repo, sha, directory, execute) {
  const archive = join(dirname(directory), "source.tar");
  execute("git", ["archive", "--format=tar", "--output", archive, sha], repo);
  execute("tar", ["-xf", archive, "-C", directory], repo);
  rmSync(archive);
}

/**
 * Points each editable skill install in the Prime kernel venv that names an older runtime release at the same folder in `release`.
 * The venv's _editable_impl_<name>.pth files hold the release path that was current when Prime installed the skill, and nothing
 * rewrote them, so on 10-29 the Mac kernels still imported aside_browser, board and websearch from bf27d527 under release 3c9c8021.
 * The pin the Skills and tools duty writes (legacy/prime/user-history/scripts/kernel-skill-paths.ts PIN_FILE) holds the real paths of the
 * release that was current then and sorts first, so after 412fafc2 was installed at 20:05Z on 10-29 the Mac kernels still imported
 * aside_browser from 89fbb34b through it; it gets the same rewrite. A file whose folder is gone from the new release keeps its old path.
 * Returns the rewritten files.
 */
const KERNEL_PIN = "00_sieun_pi_skills.pth";

export function refreshKernelPaths(home, release) {
  const releases = join(home, ".local/share/sieun-pi-runtime/releases") + "/";
  const lib = join(home, ".prime/agent/kernel-venv/lib");
  const rewritten = [];
  for (const python of existsSync(lib) ? readdirSync(lib) : []) {
    const site = join(lib, python, "site-packages");
    for (const name of existsSync(site) ? readdirSync(site) : []) {
      if (!(name.startsWith("_editable_impl_") || name === KERNEL_PIN) || !name.endsWith(".pth")) continue;
      const path = join(site, name);
      const text = readFileSync(path, "utf8");
      const lines = text.split("\n").map(line => {
        if (!line.startsWith(releases)) return line;
        const inner = line.slice(releases.length).split("/").slice(1).join("/");
        const target = join(release, inner);
        return inner && existsSync(target) ? target : line;
      });
      const next = lines.join("\n");
      if (next === text) continue;
      writeFileSync(`${path}.tmp`, next);
      renameSync(`${path}.tmp`, path);
      rewritten.push(path);
    }
  }
  return rewritten;
}

/** When a live pid started, in ms to the second, or undefined once it is gone. */
function processStart(pid) {
  try { process.kill(pid, 0); } catch (error) { if (error.code !== "EPERM") return undefined; }
  const out = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout ?? "";
  const at = Date.parse(out.trim().split(/\s+/).join(" "));
  return Number.isNaN(at) ? undefined : at;
}

/**
 * Removes the install lock at `lock` when its owner is gone and returns true, or returns false while the owner runs. The owner is gone when
 * the lock predates this boot, its pid is dead, or the pid now names a process that started after the lock was written. On 11-17 install pid
 * 95074 held the Mac's lock from 19:52Z through a 20:35Z reboot, and prime-sync skipped every install and link until a hand removal.
 * components/prime-sync/sync.py held_lock judges a lock the same way.
 */
export function clearStaleLock(lock) {
  let owner = {};
  try { owner = JSON.parse(readFileSync(join(lock, "owner.json"), "utf8")); } catch {}
  let since = Date.parse(owner.startedAt ?? "");
  try { if (Number.isNaN(since)) since = statSync(lock).mtimeMs; } catch { return true; }
  const start = Number.isInteger(owner.pid) && owner.pid > 0 ? processStart(owner.pid) : 0;
  if (since >= Date.now() - uptime() * 1000 && start !== undefined && start <= since) return false;
  const aside = `${lock}.stale-${process.pid}`;
  try { renameSync(lock, aside); } catch (error) { if (error.code === "ENOENT") return true; throw error; }
  rmSync(aside, { recursive: true, force: true });
  return true;
}

export function installRuntime({ repo = checkout, home = homedir(), ref = "HEAD", prepareOnly = false } = {}, { execute = run, archive = exportCommit } = {}) {
  repo = realpathSync(repo);
  home = realpathSync(home);
  const sha = execute("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo, true);
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error(`Not a committed Git ref: ${ref}`);
  const root = join(home, ".local/share/sieun-pi-runtime");
  const releases = join(root, "releases");
  mkdirSync(releases, { recursive: true });
  physicalDirectory(releases);
  const lock = join(root, ".installing");
  try { mkdirSync(lock); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (!clearStaleLock(lock)) throw new Error(`Runtime install is locked at ${lock} by a running install; see its owner.json.`);
    mkdirSync(lock);
  }
  let scratch;
  try {
    writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, sha, startedAt: new Date().toISOString() }) + "\n");
    // One install runs at a time, so it stages in one fixed folder and first wipes what a killed install left there. The folder sits
    // inside the runtime folder, which Spotlight skips. On 12-04 at 15:02Z, as the Mac woke, an install staged in ~/scratch; a prime-sync
    // reinstall killed it, and Spotlight indexed its 12,111 files, 1,498 of the 2,145 files it took in during the first 15 min after the wake.
    scratch = join(root, ".staging");
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch);
    const release = join(releases, sha);
    if (!existsSync(release)) {
      const staging = join(scratch, "release");
      mkdirSync(staging);
      archive(repo, sha, staging, execute);
      const previous = join(root, "current");
      if (existsSync(previous)) linkUnchanged(realpathSync(previous), staging);
      for (const directory of dependencyDirs(staging)) {
        const installed = join(root, "current", directory);
        const cwd = join(staging, directory);
        if (sameDependencies(installed, cwd)) cloneTree(join(installed, "node_modules"), join(cwd, "node_modules"), execute);
        else if (existsSync(join(cwd, "package-lock.json"))) execute("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--cache", join(scratch, "npm-cache")], cwd);
        else execute("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", "--cache", join(scratch, "npm-cache")], cwd);
      }
      bundleExtension(join(staging, "legacy/prime/user-history"), execute);
      // Installed watchdog copies and chat duties name <runtime>/components/user-history until the switch to Pi.
      if (!existsSync(join(staging, "components/user-history"))) {
        mkdirSync(join(staging, "components"), { recursive: true });
        symlinkSync("../legacy/prime/user-history", join(staging, "components/user-history"));
      }
      validate(staging, execute);
      writeFileSync(join(staging, "release.json"), JSON.stringify({ sha, source: repo, builtAt: new Date().toISOString() }, null, 2) + "\n");
      renameSync(staging, release);
    }
    const metadata = JSON.parse(readFileSync(join(release, "release.json"), "utf8"));
    if (metadata.sha !== sha || metadata.source !== repo || typeof metadata.builtAt !== "string") throw new Error(`Release provenance does not match: ${release}`);
    validate(release, execute);
    if (prepareOnly) return { sha, release, prepared: true };

    const current = join(root, "current");
    if (existsSync(current) && !lstatSync(current).isSymbolicLink()) throw new Error(`Refusing to replace a non-symlink: ${current}`);
    const plan = join(scratch, "plan.json");
    const manage = (...args) => execute("python3", ["-B", join(release, "scripts/manage.py"), ...args], release, true);
    manage("plan", "--home", home, "--out", plan);
    const { id } = JSON.parse(readFileSync(plan, "utf8"));
    const receipt = join(home, ".local/state/sieun-pi/receipts", id, "receipt.json");
    const next = join(root, ".current-next");
    try {
      manage("apply", "--plan", plan);
      manage("verify", "--home", home);
      symlinkSync(join("releases", sha), next);
      renameSync(next, current);
      appendFileSync(join(root, "history.jsonl"), JSON.stringify({ sha, at: new Date().toISOString() }) + "\n");
    } catch (error) {
      rmSync(next, { force: true });
      if (existsSync(receipt)) {
        try { manage("rollback", "--receipt", receipt); } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `Runtime activation failed; recover using receipt ${receipt}`);
        }
      }
      throw error;
    }
    const kernelPaths = refreshKernelPaths(home, release);
    return { sha, release, current, receipt, kernelPaths };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { ref: { type: "string", default: "HEAD" }, repo: { type: "string", default: checkout }, home: { type: "string", default: homedir() }, "prepare-only": { type: "boolean", default: false }, help: { type: "boolean" } } });
    if (values.help) console.log("usage: node scripts/install-runtime.mjs [--ref <commit>] [--repo <checkout>] [--home <profile>] [--prepare-only]\nBuilds a self-contained committed runtime; activates manifest links unless --prepare-only. Use an older explicit --ref to roll back. Never restarts Prime.");
    else console.log(JSON.stringify(installRuntime({ ref: values.ref, repo: values.repo, home: values.home, prepareOnly: values["prepare-only"] }), null, 2));
  } catch (error) {
    console.error(`install-runtime: ${error.message}`);
    process.exitCode = 1;
  }
}
