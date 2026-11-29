// scripts/release-checks.mjs on a temp git repo: a failed check names each failing file and the commit of the range that last changed it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { baseOf, changedTests, check, CheckFailed, parsers, rangeOf } from "../scripts/release-checks.mjs";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

/** A repo with app/src/a.ts and app/test/a.test.ts, then a second commit that changes a.ts; returns both commits. */
function repoWithTwoCommits() {
  const repo = mkdtempSync(join(tmpdir(), "release-checks-"));
  dirs.push(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(join(repo, "app/src"), { recursive: true });
  mkdirSync(join(repo, "app/test/deep"), { recursive: true });
  writeFileSync(join(repo, "app/src/a.ts"), "export const a: number = 1;\n");
  writeFileSync(join(repo, "app/src/b.ts"), "export const b = 2;\n");
  writeFileSync(join(repo, "app/test/a.test.ts"), 'import { a } from "../src/a.ts";\n');
  writeFileSync(join(repo, "app/test/deep/b.test.ts"), 'import { b } from "../../src/b.ts";\n');
  git("add", ".");
  git("commit", "-qm", "first");
  const first = git("rev-parse", "HEAD");
  writeFileSync(join(repo, "app/src/a.ts"), 'export const a: number = "one";\n');
  git("commit", "-qam", "a becomes a string");
  return { repo, first, second: git("rev-parse", "HEAD") };
}

test("each parser reads the failing file, and the line where the tool gives one", () => {
  assert.deepEqual(parsers.tsc("server/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n"),
    [{ file: "server/app.ts", line: 12, what: "TS2322: Type 'string' is not assignable to type 'number'." }]);
  assert.deepEqual(parsers.svelteCheck("/r/web/\u001b[32msrc/App.svelte\u001b[39m:3:9\n\u001b[31mError\u001b[39m: Type 'string' is not assignable to type 'number'. (ts)\n"),
    [{ file: "/r/web/src/App.svelte", line: 3, what: "Type 'string' is not assignable to type 'number'. (ts)" }]);
  assert.deepEqual(parsers.nodeTest("✖ early (1ms)\n✖ failing tests:\n\ntest at test/server/x.test.ts:1:552\n✖ a name (3.5ms)\n  Error: no\n"),
    [{ file: "test/server/x.test.ts", what: "a name" }]);
});

test("a failed check names the file, its line and the commit of the range that last changed it", async () => {
  const { repo, first, second } = repoWithTwoCommits();
  const failing = { name: "typecheck", command: "sh", args: ["-c", "echo \"src/a.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.\"; exit 2"],
    cwd: join(repo, "app"), env: process.env, parse: parsers.tsc, tree: repo, repo, range: rangeOf(first, second), scope: ["app"] };
  await assert.rejects(check(failing), error => {
    assert.ok(error instanceof CheckFailed);
    assert.deepEqual(error.failing, ["src/a.ts"]);
    assert.match(error.message, /^typecheck failed \(exit 2\) for [0-9a-f]{7}\.\.[0-9a-f]{7}, in 1 file\(s\):\n {2}app\/src\/a\.ts:1 TS2322: /);
    assert.match(error.message, new RegExp(`last changed by ${second.slice(0, 7)}\\S* a becomes a string$`));
    return true;
  });
  await assert.rejects(check({ ...failing, args: ["-c", "echo \"src/b.ts(1,1): error TS1: no\"; exit 1"] }), error => {
    assert.match(error.message, /app\/src\/b\.ts:1 TS1: no\n {4}not changed in [0-9a-f.]+, so a file it reads changed\nCommits of [0-9a-f.]+ under app:\n {2}[0-9a-f]+ a becomes a string$/);
    return true;
  });
  await check({ ...failing, args: ["-c", "exit 0"] });
});

test("the changed tests are the ones that reach a file changed in the range, in any folder under test", () => {
  const { repo, first, second } = repoWithTwoCommits();
  assert.deepEqual(changedTests(repo, repo, "app", first, second, ["src", "test"]), ["test/a.test.ts"]);
  assert.deepEqual(changedTests(repo, repo, "app", null, second, ["src", "test"]), []);
  assert.equal(baseOf(repo, first, second), first);
  assert.equal(baseOf(repo, second, first), null);
  assert.equal(baseOf(repo, undefined, second), null);
});
