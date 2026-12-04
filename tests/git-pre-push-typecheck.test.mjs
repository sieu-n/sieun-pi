import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// On 12-02 bde91af78, d9615daf3 and 69a46f0f3 each reached main with an error in apps/chat's server typecheck, and no chat app release could go out.
// pre-push now typechecks the pushed commit, read from the commit even where the working tree differs.
const hooks = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/git-hooks");
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const TSCONFIG = JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: [] }, include: ["./**/*.ts"] });
const GOOD = "export const port: number = 5184;\n";
const BAD = 'export const port: number = "5184";\n';

function repo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "sieun-pi-pre-push-tsc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work");
  const origin = path.join(dir, "origin.git");
  const env = { ...cleanEnv, PI_POOL_DIR: path.join(dir, "no-pool"), XDG_CACHE_HOME: path.join(dir, "cache") };
  const run = (args, extra = {}) => spawnSync("git", args, { cwd: work, encoding: "utf8", env: { ...env, ...extra } });
  const git = (args, extra) => {
    const result = run(args, extra);
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    writeFileSync(path.join(work, file), text);
  };
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", origin], { env: cleanEnv });
  mkdirSync(work);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  git(["config", "core.hooksPath", hooks]);
  git(["remote", "add", "origin", origin]);
  write("apps/chat/server/tsconfig.json", TSCONFIG);
  write("apps/chat/server/port.ts", GOOD);
  write("README.md", "# fixture\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);
  git(["push", "-q", "origin", "main"]);
  const remoteHead = () => spawnSync("git", ["rev-parse", "main"], { cwd: origin, encoding: "utf8", env: cleanEnv }).stdout.trim();
  /** The private-index flow with no write to the working tree: stage blobs on the tip, commit-tree, so the commit differs from the files on disk. */
  const privateCommit = (files, message) => {
    const index = { GIT_INDEX_FILE: path.join(dir, "index-private") };
    const tip = git(["rev-parse", "origin/main"]);
    git(["read-tree", tip], index);
    for (const [file, text] of Object.entries(files)) {
      const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: work, input: text, encoding: "utf8", env }).stdout.trim();
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], index);
    }
    const tree = git(["write-tree"], index);
    return git(["commit-tree", tree, "-p", tip, "-m", message]);
  };
  const push = (sha, flags = []) => run(["push", "-q", ...flags, "origin", `${sha}:refs/heads/main`]);
  /**
   * A push whose hook sees `files` saved to the working tree right after its first `git ls-files --others`, as another job's save can land while the check runs.
   * Git puts its exec path first on a hook's PATH, so the hook's node loads a module that wraps spawnSync instead of a git on PATH.
   */
  const pushWhileSaving = (sha, files) => {
    const preload = path.join(dir, "save-while-checking.mjs");
    writeFileSync(preload, [
      'import childProcess from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      "const spawnSync = childProcess.spawnSync;",
      `const files = ${JSON.stringify(Object.entries(files).map(([file, text]) => [path.join(work, file), text]))};`,
      "let saved = false;",
      "childProcess.spawnSync = (command, args, options) => {",
      "  const result = spawnSync(command, args, options);",
      '  if (!saved && command === "git" && args?.includes("--others")) {',
      "    saved = true;",
      "    for (const [file, text] of files) writeFileSync(file, text);",
      "  }",
      "  return result;",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"));
    return run(["push", "-q", "origin", `${sha}:refs/heads/main`], { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
  };
  return { git, run, write, remoteHead, privateCommit, push, pushWhileSaving };
}

test("pre-push refuses a commit with a type error in apps/chat/server, naming the file and line", (t) => {
  const r = repo(t);
  const before = r.remoteHead();
  const sha = r.privateCommit({ "apps/chat/server/port.ts": BAD }, "fix(apps/chat): port is text");
  const result = r.push(sha);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, new RegExp(`pre-push: refused ${sha.slice(0, 9)}, because apps/chat's server typecheck`));
  assert.match(result.stderr, /apps\/chat\/server\/port\.ts\(1,14\): error TS2322/);
  assert.equal(r.remoteHead(), before);
});

test("pre-push lets a clean server change and a docs-only change through", (t) => {
  const r = repo(t);
  const clean = r.privateCommit({ "apps/chat/server/port.ts": "export const port: number = 5185;\n" }, "fix(apps/chat): port 5185");
  assert.equal(r.push(clean).status, 0);
  assert.equal(r.remoteHead(), clean);
  const docs = r.privateCommit({ "README.md": "# fixture\n\nMore words.\n" }, "docs: more words");
  assert.equal(r.push(docs).status, 0);
  assert.equal(r.remoteHead(), docs);
});

test("pre-push skips the typecheck for a docs-only push, even on a main that already fails it", (t) => {
  const r = repo(t);
  const bad = r.privateCommit({ "apps/chat/server/port.ts": BAD }, "fix(apps/chat): port is text");
  assert.equal(r.push(bad, ["--no-verify"]).status, 0);
  const docs = r.privateCommit({ "README.md": "# fixture\n\nMore words.\n" }, "docs: more words");
  const result = r.push(docs);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /server typecheck/);
});

test("pre-push judges the commit, not the working tree", async (t) => {
  await t.test("a clean commit passes while the working tree holds a type error", (t) => {
    const r = repo(t);
    r.write("apps/chat/server/port.ts", BAD);
    r.write("apps/chat/server/scratch.ts", "export const x: string = 1;\n");
    const sha = r.privateCommit({ "apps/chat/server/port.ts": "export const port: number = 5185;\n" }, "fix(apps/chat): port 5185");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a commit with a type error is refused while the working tree is clean", (t) => {
    const r = repo(t);
    const sha = r.privateCommit({ "apps/chat/server/added.ts": "import { port } from './port.ts';\nexport const name: string = port;\n" }, "feat(apps/chat): name");
    const result = r.push(sha);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /apps\/chat\/server\/added\.ts\(2,14\): error TS2322/);
  });
});

// On 12-02 23:12 KST the hook refused a clean heap-report.ts fix with input-delay.test.ts(113,57) TS2353: another job's uncommitted
// TextKind field sat in request-log.ts and its test, and the hook read one of the two from the commit and the other from the working tree.
const KIND = "export type Kind = { a: number };\n";
const KIND_B = "export type Kind = { a: number; b?: number };\n";
const USE = 'import type { Kind } from "./kind.ts";\nexport const k: Kind = { a: 1 };\n';
const USE_B = 'import type { Kind } from "./kind.ts";\nexport const k: Kind = { a: 1, b: 2 };\n';

test("pre-push reads every file of the program from the pushed commit, whatever the working tree holds", async (t) => {
  const base = (t) => {
    const r = repo(t);
    const sha = r.privateCommit({ "apps/chat/server/kind.ts": KIND, "apps/chat/server/use.ts": USE }, "feat(apps/chat): kind");
    assert.equal(r.push(sha).status, 0);
    r.git(["fetch", "-q", "origin"]);
    r.git(["reset", "-q", "--hard", "origin/main"]);
    return r;
  };
  await t.test("a clean commit passes while the tree holds another job's edit of a type and of its user, uncommitted", (t) => {
    const r = base(t);
    r.write("apps/chat/server/kind.ts", KIND_B);
    r.write("apps/chat/server/use.ts", USE_B);
    const sha = r.privateCommit({ "apps/chat/server/port.ts": "export const port: number = 5185;\n" }, "fix(apps/chat): port 5185");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a clean commit passes when another job saves the type's user while the check runs", (t) => {
    const r = base(t);
    r.write("apps/chat/server/kind.ts", KIND_B);
    const sha = r.privateCommit({ "apps/chat/server/port.ts": "export const port: number = 5185;\n" }, "fix(apps/chat): port 5185");
    const result = r.pushWhileSaving(sha, { "apps/chat/server/use.ts": USE_B });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a clean commit passes while the tree holds an untracked new file that fails types", (t) => {
    const r = base(t);
    r.write("apps/chat/server/new.test.ts", 'import type { Kind } from "./kind.ts";\nexport const k: Kind = { a: "1" };\n');
    const sha = r.privateCommit({ "apps/chat/server/port.ts": "export const port: number = 5185;\n" }, "fix(apps/chat): port 5185");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
  });
  await t.test("a commit that breaks types is refused with file and line while the tree is clean of the change", (t) => {
    const r = base(t);
    const sha = r.privateCommit({ "apps/chat/server/use.ts": USE_B }, "feat(apps/chat): k sets b");
    const result = r.push(sha);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /apps\/chat\/server\/use\.ts\(2,32\): error TS2353/);
  });
});

test("pre-push finds an error in a file the push left alone, after a pass filled the check's cache", (t) => {
  const r = repo(t);
  const user = r.privateCommit({ "apps/chat/server/user.ts": "import { port } from './port.ts';\nexport const next: number = port + 1;\n" }, "feat(apps/chat): next port");
  assert.equal(r.push(user).status, 0);
  r.git(["fetch", "-q", "origin"]);
  const sha = r.privateCommit({ "apps/chat/server/port.ts": 'export const port: string = "5184";\n' }, "fix(apps/chat): port is text");
  const result = r.push(sha);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /apps\/chat\/server\/user\.ts\(2,14\): error TS2322/);
});

// On 12-03 four pushes of one job lost the race to main while the check ran, each rebuilt on the new tip waited for it again,
// and the job pushed with --no-verify. The hook now keeps each check's inputs and result, keyed by a hash of those inputs at the commit.
const PORT_B = "export const port: number = 5185;\n";
const side = (r, sha) => r.run(["push", "-q", "origin", `${sha}:refs/heads/side`]);
const docsOnMain = (r, text) => {
  const docs = r.privateCommit({ "README.md": text }, "docs: more words");
  assert.equal(r.push(docs).status, 0);
  r.git(["fetch", "-q", "origin"]);
};

test("pre-push skips the type check for a TypeScript change outside the program, and says so in one line", (t) => {
  const r = repo(t);
  const bad = r.privateCommit({ "apps/chat/server/port.ts": BAD }, "fix(apps/chat): port is text");
  assert.equal(r.push(bad, ["--no-verify"]).status, 0);
  r.git(["fetch", "-q", "origin"]);
  for (const text of ["export const a = 1;\n", "export const a = 2;\n"]) {
    const other = r.privateCommit({ "tools/other.ts": text }, "feat(tools): other");
    const result = r.push(other);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /pre-push: no type check, because the push changes none of the 1 file apps\/chat\/server\/tsconfig\.json compiles/);
    r.git(["fetch", "-q", "origin"]);
  }
});

test("pre-push reuses a pass when the commit is rebuilt on a tip that moved only other files", (t) => {
  const r = repo(t);
  const first = r.privateCommit({ "apps/chat/server/port.ts": PORT_B }, "fix(apps/chat): port 5185");
  const checked = side(r, first);
  assert.equal(checked.status, 0, checked.stderr);
  assert.doesNotMatch(checked.stderr, /from cache/);
  docsOnMain(r, "# fixture\n\nMoved on.\n");
  const rebuilt = r.privateCommit({ "apps/chat/server/port.ts": PORT_B }, "fix(apps/chat): port 5185");
  const result = r.push(rebuilt);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /pre-push: type check passed from cache, because the 1 file apps\/chat\/server\/tsconfig\.json compiles hold the same bytes as at /);
  assert.equal(r.remoteHead(), rebuilt);
});

test("pre-push checks again when a file of the program changed since the cached pass", (t) => {
  const r = repo(t);
  const first = r.privateCommit({ "apps/chat/server/port.ts": PORT_B }, "fix(apps/chat): port 5185");
  assert.equal(r.push(first).status, 0);
  r.git(["fetch", "-q", "origin"]);
  const user = r.privateCommit({ "apps/chat/server/user.ts": 'import { port } from "./port.ts";\nexport const name: string = port;\n' }, "feat(apps/chat): name");
  const result = r.push(user);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /from cache/);
  assert.match(result.stderr, /apps\/chat\/server\/user\.ts\(2,14\): error TS2322/);
});

test("pre-push reuses a failure with its error lines and still refuses the rebuilt commit", (t) => {
  const r = repo(t);
  const first = r.privateCommit({ "apps/chat/server/port.ts": BAD }, "fix(apps/chat): port is text");
  assert.notEqual(side(r, first).status, 0);
  docsOnMain(r, "# fixture\n\nMoved on.\n");
  const before = r.remoteHead();
  const rebuilt = r.privateCommit({ "apps/chat/server/port.ts": BAD }, "fix(apps/chat): port is text");
  const result = r.push(rebuilt);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pre-push: type check failed from cache/);
  assert.match(result.stderr, new RegExp(`pre-push: refused ${rebuilt.slice(0, 9)}, because apps/chat's server typecheck`));
  assert.match(result.stderr, /apps\/chat\/server\/port\.ts\(1,14\): error TS2322/);
  assert.equal(r.remoteHead(), before);
});

// On 12-04 8dd388bc4 added packages/pi-host/src/durable/unit-bind.ts, which fence-net.ts imports, and every chat app release failed its
// type check with TS2307 until 8b621675a added it to archivePaths, because the release copies only the paths that list names.
// The fixture's release script imports its list from a sibling module, as the real one imports its checks, to show both read from the commit.
const RELEASE = 'import { LISTED } from "./release-list.mjs";\nexport const archivePaths = () => ["apps/chat", ...LISTED];\n';
const list = (...paths) => `export const LISTED = ${JSON.stringify(paths)};\n`;
const FENCE_NET = 'import { fence } from "../../../packages/lib/fence.ts";\nexport const net: number = fence;\n';
const BIND = "export const bind: number = 1;\n";
const FENCE_BOUND = 'import { bind } from "./bind.ts";\nexport const fence: number = bind;\n';
const GAP = /pre-push: refused \w+, because apps\/chat's server typecheck compiles 1 file that the chat app release does not copy/;

function released(t) {
  const r = repo(t);
  const sha = r.privateCommit({
    "scripts/release-apps-chat.mjs": RELEASE,
    "scripts/release-list.mjs": list("packages/lib/fence.ts", "packages/shared"),
    "packages/lib/fence.ts": "export const fence: number = 1;\n",
    "apps/chat/server/net.ts": FENCE_NET,
  }, "feat(apps/chat): net reads the fence");
  const result = r.push(sha);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /pre-push: the chat app release copies all 3 files apps\/chat\/server\/tsconfig\.json compiles/);
  r.git(["fetch", "-q", "origin"]);
  r.git(["reset", "-q", "--hard", "origin/main"]);
  return r;
}

test("pre-push refuses a tip whose server program imports a file its own release list leaves out, as 8dd388bc4 did", async (t) => {
  await t.test("a new import outside the list is refused, naming the file and the list, while the working tree's list holds it", (t) => {
    const r = released(t);
    r.write("scripts/release-list.mjs", list("packages/lib/fence.ts", "packages/lib/bind.ts", "packages/shared"));
    const before = r.remoteHead();
    const sha = r.privateCommit({ "packages/lib/bind.ts": BIND, "packages/lib/fence.ts": FENCE_BOUND }, "feat(lib): fence takes bind");
    const result = r.push(sha);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, GAP);
    assert.match(result.stderr, /\n  packages\/lib\/bind\.ts\nAdd each file to archivePaths in scripts\/release-apps-chat\.mjs, in the same commit\./);
    assert.equal(r.remoteHead(), before);
  });
  await t.test("the same change passes when the commit adds the file to its list, as 8b621675a did, while the working tree's list lacks it", (t) => {
    const r = released(t);
    const sha = r.privateCommit({
      "packages/lib/bind.ts": BIND,
      "packages/lib/fence.ts": FENCE_BOUND,
      "scripts/release-list.mjs": list("packages/lib/fence.ts", "packages/lib/bind.ts", "packages/shared"),
    }, "feat(lib): fence takes bind, and the release copies it");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /pre-push: the chat app release copies all 4 files/);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a new import inside a listed folder passes", (t) => {
    const r = released(t);
    const sha = r.privateCommit({
      "packages/shared/name.ts": 'export const name: string = "chat";\n',
      "apps/chat/server/name.ts": 'import { name } from "../../../packages/shared/name.ts";\nexport const title: string = name;\n',
    }, "feat(apps/chat): title");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a push that only drops a needed path from the list is refused, though it changes no file the type check compiles", (t) => {
    const r = released(t);
    const sha = r.privateCommit({ "scripts/release-list.mjs": list("packages/shared") }, "chore(release): shorter list");
    const result = r.push(sha);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, GAP);
    assert.match(result.stderr, /\n  packages\/lib\/fence\.ts\n/);
  });
  await t.test("a push that changes no file of the program and no module of scripts/ runs no release copy check", (t) => {
    const r = released(t);
    for (const files of [{ "README.md": "# fixture\n\nMore words.\n" }, { "tools/other.ts": "export const a = 1;\n" }]) {
      const sha = r.privateCommit(files, "chore: other files");
      const result = r.push(sha);
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /release copies|release copy/);
      r.git(["fetch", "-q", "origin"]);
    }
  });
});

// On 12-04 899792eb0 added apps/chat/scripts/duties/no-maker-spend.ts, whose fetch passes a signal and a body with no http1-fetch import
// first, and every release failed its http1 fetch entries check until 9c8dfe718. The hook now runs that check on each pushed tip.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hasCommit = (sha) => spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root, env: cleanEnv }).status === 0;

test("pre-push runs the http1 fetch entries check on the real trees of 899792eb0 and 9c8dfe718", { skip: !hasCommit("899792eb0") && "this clone lacks 899792eb0" }, async () => {
  const { entriesCheck } = await import(pathToFileURL(path.join(hooks, "http1-entries.mjs")).href);
  const { rangePaths } = await import(pathToFileURL(path.join(hooks, "server-typecheck.mjs")).href);
  const bad = await entriesCheck(root, "899792eb0", rangePaths(root, ["899792eb0"]));
  assert.match(bad.refusal, /pre-push: refused 899792eb0, because the http1 fetch entries check/);
  assert.match(bad.refusal, /\n  apps\/chat\/scripts\/duties\/no-maker-spend\.ts:76 aborts a fetch with a body, and no service imports it; import "\.\.\/\.\.\/\.\.\/\.\.\/utils\/http1-fetch\/http1-fetch\.mjs" first in it\n/);
  const fixed = await entriesCheck(root, "9c8dfe718", rangePaths(root, ["9c8dfe718"]));
  assert.equal(fixed.refusal, null);
  assert.match(fixed.note, /pre-push: http1 fetch entries check passed on \d+ files in [\d.]+ s/);
});

/** The fixture's check module: the real one with no services, because the fixture repo holds none of them. */
const fixtureCheck = () => [
  `import { entryProblems as withServices, filesAt, reads } from ${JSON.stringify(pathToFileURL(path.join(root, "utils/http1-fetch/entries.mjs")).href)};`,
  "export { filesAt, reads };",
  "export const entryProblems = (files) => withServices(files, []);",
  "",
].join("\n");
const UPLOAD = 'export const send = (body, signal) => fetch("http://127.0.0.1:1/", { method: "POST", body, signal });\n';
const IMPORT = 'import "../../utils/http1-fetch/http1-fetch.mjs";\n';

function entriesRepo(t) {
  const r = repo(t);
  const sha = r.privateCommit({
    "utils/http1-fetch/entries.mjs": fixtureCheck(),
    "utils/http1-fetch/entries.test.mjs": "// the release runs entryProblems from ./entries.mjs\n",
    "utils/http1-fetch/http1-fetch.mjs": "export {};\n",
  }, "feat(utils): http1 fetch entries check");
  const result = r.push(sha);
  assert.equal(result.status, 0, result.stderr);
  r.git(["fetch", "-q", "origin"]);
  return r;
}

test("pre-push refuses a tip with a fetch that passes a signal and a body and no http1-fetch import first", async (t) => {
  await t.test("the file and line are named, with the import to add, and main stays where it was", (t) => {
    const r = entriesRepo(t);
    const before = r.remoteHead();
    const sha = r.privateCommit({ "scripts/duties/send.mjs": UPLOAD }, "feat(duties): send");
    const result = r.push(sha);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`pre-push: refused ${sha.slice(0, 9)}, because the http1 fetch entries check`));
    assert.match(result.stderr, /\n  scripts\/duties\/send\.mjs:1 aborts a fetch with a body, and no service imports it; import "\.\.\/\.\.\/utils\/http1-fetch\/http1-fetch\.mjs" first in it\n/);
    assert.equal(r.remoteHead(), before);
  });
  await t.test("the same file passes with the import first, while the working tree holds the file without it", (t) => {
    const r = entriesRepo(t);
    r.write("scripts/duties/send.mjs", UPLOAD);
    const sha = r.privateCommit({ "scripts/duties/send.mjs": IMPORT + UPLOAD }, "feat(duties): send over HTTP/1.1");
    const result = r.push(sha);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /pre-push: http1 fetch entries check passed on 5 files/);
    assert.equal(r.remoteHead(), sha);
  });
  await t.test("a docs-only push runs no entries check, even on a main that already fails it", (t) => {
    const r = entriesRepo(t);
    const bad = r.privateCommit({ "scripts/duties/send.mjs": UPLOAD }, "feat(duties): send");
    assert.equal(r.push(bad, ["--no-verify"]).status, 0);
    r.git(["fetch", "-q", "origin"]);
    const docs = r.privateCommit({ "README.md": "# fixture\n\nMore words.\n" }, "docs: more words");
    const result = r.push(docs);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /http1 fetch entries/);
  });
});
