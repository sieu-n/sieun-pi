import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir, uptime } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bundleExtension, installRuntime, linkUnchanged, run } from "../scripts/install-runtime.mjs";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const first = "a".repeat(40);
const second = "b".repeat(40);

function fixture(t) {
  const scratch = join(homedir(), "scratch");
  mkdirSync(scratch, { recursive: true });
  const base = realpathSync(mkdtempSync(join(scratch, "sieun-pi-runtime-test-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "Documents/repo");
  const home = join(base, "home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(home);
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  for (const directory of [repo, join(repo, "legacy/prime/user-history")]) {
    write(join(directory, "package.json"), JSON.stringify({ name: "fixture", type: "module", dependencies: { "runtime-fixture": "1.0.0" } }));
    write(join(directory, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
  }
  write(join(repo, "scripts/manage.py"), readFileSync(join(source, "scripts/manage.py")));
  write(join(repo, "packages/sieun-rules/src/index.ts"), "// fixture\n");
  write(join(repo, "legacy/prime/user-history/extension/index.ts"), "// fixture\n");
  write(join(repo, "config/settings.example.json"), "{}\n");
  write(join(repo, "install-manifest.json"), JSON.stringify({ version: 1, entries: [
    { id: "global-rules", kind: "link", scope: "home", source: "packages/sieun-rules/src/index.ts", target: ".prime/agent/extensions/global-rules.ts" },
    { id: "user-history", kind: "link", scope: "home", source: "legacy/prime/user-history", target: ".prime/agent/extensions/user-history" },
    { id: "settings", kind: "generated-json", scope: "home", source: "config/settings.example.json", target: ".prime/agent/settings.json", seed_only: true },
  ] }));
  const calls = [];
  const execute = (command, args, cwd, capture) => {
    calls.push({ command, args, cwd });
    if (command === "git") return args.at(-1).startsWith(second) ? second : first;
    if (command === "npm") {
      assert.deepEqual(args.slice(0, 5), ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]);
      assert(existsSync(join(cwd, "package-lock.json")));
      write(join(cwd, "node_modules/runtime-fixture/package.json"), JSON.stringify({ name: "runtime-fixture", type: "module", main: "index.js" }));
      write(join(cwd, "node_modules/runtime-fixture/index.js"), "export const loaded = true;\n");
      mkdirSync(join(cwd, "node_modules/.bin"));
      symlinkSync("../runtime-fixture/index.js", join(cwd, "node_modules/.bin/fixture"));
      return "";
    }
    return run(command, args, cwd, capture);
  };
  const archive = (repo, sha, directory) => {
    calls.push({ command: "archive", sha });
    cpSync(repo, directory, { recursive: true });
  };
  const options = { repo, home };
  const hooks = { execute, archive };
  return { base, repo, home, calls, write, options, hooks, root: join(home, ".local/share/sieun-pi-runtime") };
}

test("prepare exports a committed ref with physical dependencies and does not activate; completed releases are reused", t => {
  const f = fixture(t);
  const prepared = installRuntime({ ...f.options, prepareOnly: true }, f.hooks);
  assert.equal(prepared.sha, first);
  assert.equal(prepared.prepared, true);
  assert.equal(existsSync(join(f.root, "current")), false);
  assert.equal(existsSync(join(f.home, ".prime")), false);
  assert.equal(existsSync(join(f.root, ".installing")), false);
  for (const directory of [".", "legacy/prime/user-history"]) {
    assert(realpathSync(join(prepared.release, directory, "node_modules")).startsWith(prepared.release));
    assert.equal(readlinkSync(join(prepared.release, directory, "node_modules/.bin/fixture")), "../runtime-fixture/index.js");
  }
  const metadata = readFileSync(join(prepared.release, "release.json"), "utf8");
  assert.equal(JSON.parse(metadata).source, f.repo);
  assert.equal(f.calls.filter(call => call.command === "npm").length, 2);
  installRuntime({ ...f.options, prepareOnly: true }, f.hooks);
  assert.equal(f.calls.filter(call => call.command === "archive").length, 1);
  assert.equal(f.calls.filter(call => call.command === "npm").length, 2);
  assert.equal(readFileSync(join(prepared.release, "release.json"), "utf8"), metadata);
});

test("activation applies the completed release, preserves settings and credentials, and supports an explicit older ref", t => {
  const f = fixture(t);
  f.write(join(f.home, ".prime/agent/settings.json"), '{"custom":"preserved"}\n');
  f.write(join(f.home, ".prime/agent/auth.json"), "untouched credential fixture\n");
  f.write(join(f.home, ".prime/agent/sessions/fixture.jsonl"), "untouched history fixture\n");
  const initial = installRuntime(f.options, f.hooks);
  assert.equal(readlinkSync(initial.current), `releases/${first}`);
  assert.equal(realpathSync(join(f.home, ".prime/agent/extensions/user-history")), join(initial.release, "legacy/prime/user-history"));
  assert.equal(readlinkSync(join(initial.release, "components/user-history")), "../legacy/prime/user-history");
  const apply = f.calls.findIndex(call => call.command === "python3" && call.args.includes("apply"));
  assert(f.calls.slice(0, apply).filter(call => call.command === "npm").length === 2);
  assert.equal(JSON.parse(readFileSync(initial.receipt)).state, "applied");
  installRuntime({ ...f.options, ref: second }, f.hooks);
  assert.equal(readlinkSync(initial.current), `releases/${second}`);
  installRuntime({ ...f.options, ref: first }, f.hooks);
  assert.equal(readlinkSync(initial.current), `releases/${first}`);
  assert.equal(readFileSync(join(f.home, ".prime/agent/settings.json"), "utf8"), '{"custom":"preserved"}\n');
  assert.equal(readFileSync(join(f.home, ".prime/agent/auth.json"), "utf8"), "untouched credential fixture\n");
  assert.equal(readFileSync(join(f.home, ".prime/agent/sessions/fixture.jsonl"), "utf8"), "untouched history fixture\n");
});

test("activation points the kernel venv's editable skill installs at the new release and leaves other paths alone", t => {
  const f = fixture(t);
  f.write(join(f.repo, "skills/aside-browser/src/aside_browser/__init__.py"), "");
  const initial = installRuntime(f.options, f.hooks);
  const site = join(f.home, ".prime/agent/kernel-venv/lib/python3.11/site-packages");
  const prime = join(f.home, ".local/share/prime-agent/releases/x/skills/edit/src");
  f.write(join(site, "_editable_impl_aside_browser.pth"), join(initial.release, "skills/aside-browser/src") + "\n");
  f.write(join(site, "_editable_impl_gone.pth"), join(initial.release, "skills/gone/src") + "\n");
  f.write(join(site, "_editable_impl_edit.pth"), prime + "\n");
  f.write(join(site, "00_sieun_pi_skills.pth"), join(initial.release, "skills/aside-browser/src") + "\nimport sieun_pi_agent_env\n");
  const next = installRuntime({ ...f.options, ref: second }, f.hooks);
  assert.equal(readFileSync(join(site, "00_sieun_pi_skills.pth"), "utf8"), join(next.release, "skills/aside-browser/src") + "\nimport sieun_pi_agent_env\n");
  assert.equal(readFileSync(join(site, "_editable_impl_aside_browser.pth"), "utf8"), join(next.release, "skills/aside-browser/src") + "\n");
  assert.equal(readFileSync(join(site, "_editable_impl_gone.pth"), "utf8"), join(initial.release, "skills/gone/src") + "\n");
  assert.equal(readFileSync(join(site, "_editable_impl_edit.pth"), "utf8"), prime + "\n");
  assert.deepEqual(next.kernelPaths.sort(), [join(site, "00_sieun_pi_skills.pth"), join(site, "_editable_impl_aside_browser.pth")]);
});

test("a release whose lockfiles match the active one clones its dependencies, and each activation is logged", t => {
  const f = fixture(t);
  const initial = installRuntime(f.options, f.hooks);
  f.write(join(f.repo, "legacy/prime/user-history/package-lock.json"), JSON.stringify({ lockfileVersion: 3, changed: true }));
  const next = installRuntime({ ...f.options, ref: second }, f.hooks);
  assert.deepEqual(f.calls.filter(call => call.command === "npm").map(call => call.cwd.endsWith("legacy/prime/user-history")), [false, true, true]);
  assert.equal(f.calls.filter(call => call.command === "cp").length, 1);
  assert.equal(readFileSync(join(next.release, "node_modules/runtime-fixture/index.js"), "utf8"), "export const loaded = true;\n");
  assert(realpathSync(join(next.release, "node_modules")).startsWith(next.release));
  const history = readFileSync(join(f.root, "history.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(history.map(row => row.sha), [first, second]);
  assert.equal(readlinkSync(initial.current), `releases/${second}`);
});

test("a failed dependency build leaves the existing runtime and manifest links active", t => {
  const f = fixture(t);
  const initial = installRuntime(f.options, f.hooks);
  f.write(join(f.repo, "legacy/prime/user-history/package-lock.json"), JSON.stringify({ lockfileVersion: 3, changed: true }));
  const execute = (command, ...args) => {
    if (command === "npm") throw new Error("dependency install failed");
    return f.hooks.execute(command, ...args);
  };
  assert.throws(() => installRuntime({ ...f.options, ref: second }, { ...f.hooks, execute }), /dependency install failed/);
  assert.equal(readlinkSync(initial.current), `releases/${first}`);
  assert.equal(realpathSync(join(f.home, ".prime/agent/extensions/user-history")), join(initial.release, "legacy/prime/user-history"));
  assert.equal(existsSync(join(f.root, "releases", second)), false);
  assert.equal(existsSync(join(f.root, ".installing")), false);
});

test("dependency links back into the source checkout are rejected before activation", t => {
  const f = fixture(t);
  const execute = (command, args, cwd, capture) => {
    const result = f.hooks.execute(command, args, cwd, capture);
    if (command === "npm" && cwd.endsWith("legacy/prime/user-history")) symlinkSync(f.repo, join(cwd, "node_modules/source-leak"));
    return result;
  };
  assert.throws(() => installRuntime(f.options, { ...f.hooks, execute }), /symlink escapes its release/);
  assert.equal(existsSync(join(f.root, "current")), false);
  assert.equal(existsSync(join(f.home, ".prime")), false);
  assert.equal(existsSync(join(f.root, "releases", first)), false);
});

test("failed activation restores managed links through the existing installer receipt", t => {
  const f = fixture(t);
  const initial = installRuntime(f.options, f.hooks);
  const execute = (command, args, cwd, capture) => {
    if (command === "python3" && args.includes("verify")) throw new Error("injected verification failure");
    return f.hooks.execute(command, args, cwd, capture);
  };
  assert.throws(() => installRuntime({ ...f.options, ref: second }, { ...f.hooks, execute }), /injected verification failure/);
  assert.equal(readlinkSync(initial.current), `releases/${first}`);
  assert.equal(realpathSync(join(f.home, ".prime/agent/extensions/user-history")), join(initial.release, "legacy/prime/user-history"));
  assert(f.calls.some(call => call.command === "python3" && call.args.includes("rollback")));
});

// 12-04: as the Mac woke at 15:01Z, an install staged 12,111 files in ~/scratch, which Spotlight indexes, and a killed install left them there.
test("an install stages under the runtime folder, out of ~/scratch, and clears what a killed install left", t => {
  const f = fixture(t);
  f.write(join(f.root, ".staging/release/left-by-a-killed-install"), "x");
  const staged = [];
  const archive = (repo, sha, directory, execute) => { staged.push(directory); f.hooks.archive(repo, sha, directory, execute); };
  installRuntime({ ...f.options, prepareOnly: true }, { ...f.hooks, archive });
  assert.deepEqual(staged, [join(f.root, ".staging/release")]);
  assert.equal(existsSync(join(f.home, "scratch")), false);
  assert.equal(existsSync(join(f.root, ".staging")), false);
  assert.equal(existsSync(join(f.root, "releases", first, "left-by-a-killed-install")), false);
});

test("concurrent installation refuses the existing lock without removing it", t => {
  const f = fixture(t);
  mkdirSync(join(f.root, ".installing"), { recursive: true });
  f.write(join(f.root, ".installing/owner.json"), JSON.stringify({ pid: process.pid }));
  assert.throws(() => installRuntime(f.options, f.hooks), /Runtime install is locked/);
  assert.equal(existsSync(join(f.root, ".installing/owner.json")), true);
  assert.equal(f.calls.some(call => call.command === "npm"), false);
});

// 11-17: install pid 95074 held the Mac's lock from 19:52Z through a 20:35Z reboot, and prime-sync skipped every install for hours.
test("an install takes over a lock whose owner is dead, predates this boot or lost its pid to a newer process", t => {
  const dead = spawnSync("true").pid;
  const reused = spawn("sleep", ["60"]);
  t.after(() => reused.kill());
  const at = ms => new Date(ms).toISOString();
  for (const owner of [{ pid: dead, startedAt: at(Date.now()) }, { pid: process.pid, startedAt: at(Date.now() - (uptime() + 3600) * 1000) },
    { pid: reused.pid, startedAt: at(Date.now() - 60_000) }]) {
    const f = fixture(t);
    f.write(join(f.root, ".installing/owner.json"), JSON.stringify(owner));
    assert.equal(installRuntime({ ...f.options, prepareOnly: true }, f.hooks).prepared, true, JSON.stringify(owner));
    assert.equal(existsSync(join(f.root, ".installing")), false);
  }
  const f = fixture(t);
  f.write(join(f.root, ".installing/owner.json"), JSON.stringify({ pid: process.pid, startedAt: at(Date.now()) }));
  assert.throws(() => installRuntime(f.options, f.hooks), /Runtime install is locked/);
});

test("a release builds the user-history bundle with its own esbuild and node and leaves package.json's entry alone", t => {
  const f = fixture(t);
  const dir = join(f.repo, "legacy/prime/user-history");
  f.write(join(dir, "node_modules/esbuild/package.json"), "{}");
  const before = readFileSync(join(dir, "package.json"), "utf8");
  const calls = [];
  assert.equal(bundleExtension(dir, (command, args, cwd) => calls.push({ command, args, cwd })), true);
  assert.deepEqual(calls, [{ command: process.execPath, args: ["src/build-extension-bundle.ts"], cwd: dir }]);
  assert.equal(readFileSync(join(dir, "package.json"), "utf8"), before);
});

test("a folder with no esbuild keeps its source entry", t => {
  const f = fixture(t);
  const dir = join(f.repo, "legacy/prime/user-history");
  assert.equal(bundleExtension(dir, () => { throw new Error("no build without esbuild"); }), false);
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).pi, undefined);
});

test("a release whose package.json differs only in the bundle's pi entry still clones its dependencies", t => {
  const f = fixture(t);
  const initial = installRuntime(f.options, f.hooks);
  const installed = join(initial.release, "legacy/prime/user-history/package.json");
  writeFileSync(installed, JSON.stringify({ ...JSON.parse(readFileSync(installed, "utf8")), pi: { extensions: ["./src/extension.bundle.mjs"] } }));
  installRuntime({ ...f.options, ref: second }, f.hooks);
  assert.equal(f.calls.filter(call => call.command === "npm").length, 2);
  assert.equal(f.calls.filter(call => call.command === "cp").length, 2);
});

// 11-30: on us-metal02's ext4 each release copied 1.2 GB, node_modules included, because cp --reflink=auto fell back to a full copy.
test("a release hard-links the files and dependencies the active release already holds and stores only what changed", { skip: process.platform === "darwin" && "the Mac clones node_modules on APFS" }, t => {
  const f = fixture(t);
  f.write(join(f.repo, "skills/unslop/SKILL.md"), "same\n");
  const initial = installRuntime(f.options, f.hooks);
  f.write(join(f.repo, "packages/sieun-rules/src/index.ts"), "// changed\n");
  const next = installRuntime({ ...f.options, ref: second }, f.hooks);
  const inode = (release, name) => statSync(join(release, name)).ino;
  for (const name of ["skills/unslop/SKILL.md", "install-manifest.json", "node_modules/runtime-fixture/index.js", "legacy/prime/user-history/node_modules/runtime-fixture/index.js"]) {
    assert.equal(inode(next.release, name), inode(initial.release, name), name);
  }
  assert.notEqual(inode(next.release, "packages/sieun-rules/src/index.ts"), inode(initial.release, "packages/sieun-rules/src/index.ts"));
  assert.equal(readFileSync(join(next.release, "packages/sieun-rules/src/index.ts"), "utf8"), "// changed\n");
  assert.equal(readFileSync(join(initial.release, "packages/sieun-rules/src/index.ts"), "utf8"), "// fixture\n");
  assert.notEqual(inode(next.release, "release.json"), inode(initial.release, "release.json"));
});

test("linkUnchanged keeps its own copy of a file whose bytes or owner execute bit differ", t => {
  const f = fixture(t);
  const [old, fresh] = [join(f.base, "old"), join(f.base, "fresh")];
  for (const [name, a, b] of [["same.txt", "x", "x"], ["bytes.txt", "x", "y"], ["mode.sh", "x", "x"]]) {
    f.write(join(old, "d", name), a);
    f.write(join(fresh, "d", name), b);
  }
  chmodSync(join(fresh, "d/mode.sh"), 0o755);
  assert.deepEqual(linkUnchanged(old, fresh), { files: 1, bytes: 1 });
  assert.equal(statSync(join(fresh, "d/same.txt")).ino, statSync(join(old, "d/same.txt")).ino);
  assert.notEqual(statSync(join(fresh, "d/bytes.txt")).ino, statSync(join(old, "d/bytes.txt")).ino);
  assert.notEqual(statSync(join(fresh, "d/mode.sh")).ino, statSync(join(old, "d/mode.sh")).ino);
});

// 11-30: from 15:27Z every us-metal02 release lacked skills/aside-browser/box/node_modules, and each box Chrome start failed on import('playwright-core').
test("every counted folder whose package.json names dependencies gets them, and a release that lacks them never becomes current", t => {
  const f = fixture(t);
  const box = join(f.repo, "skills/aside-browser/box");
  f.write(join(box, "package.json"), JSON.stringify({ name: "box", type: "module", dependencies: { "runtime-fixture": "1.0.0" } }));
  f.write(join(box, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }));
  f.write(join(f.repo, "skills/unused/package.json"), JSON.stringify({ name: "unused", devDependencies: { "runtime-fixture": "1.0.0" } }));
  f.write(join(f.repo, "apps/elsewhere/package.json"), JSON.stringify({ name: "elsewhere", dependencies: { "runtime-fixture": "1.0.0" } }));
  const manifest = JSON.parse(readFileSync(join(f.repo, "install-manifest.json"), "utf8"));
  writeFileSync(join(f.repo, "install-manifest.json"), JSON.stringify({ ...manifest, carries: ["skills"] }));
  const initial = installRuntime(f.options, f.hooks);
  assert.deepEqual(f.calls.filter(call => call.command === "npm").map(call => call.cwd.slice(call.cwd.indexOf("/release") + 8)), ["", "/legacy/prime/user-history", "/skills/aside-browser/box"]);
  assert.equal(readFileSync(join(initial.release, "skills/aside-browser/box/node_modules/runtime-fixture/index.js"), "utf8"), "export const loaded = true;\n");
  f.write(join(box, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, changed: true }));
  const execute = (command, args, cwd, capture) => command === "npm" && cwd.endsWith("skills/aside-browser/box") ? "" : f.hooks.execute(command, args, cwd, capture);
  assert.throws(() => installRuntime({ ...f.options, ref: second }, { ...f.hooks, execute }), /Missing node_modules in skills\/aside-browser\/box/);
  assert.equal(readlinkSync(initial.current), `releases/${first}`);
  assert.equal(existsSync(join(f.root, "releases", second)), false);
});
