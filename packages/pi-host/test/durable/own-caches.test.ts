/**
 * A test agent writes its own caches, never his (`fence.ts` `OwnCache`, p551). Before, the fence bound his ~/.cache, ~/.npm and
 * ~/Library/Caches writable. uv's cache there holds hard links into pi-host's kernel venv, so a fenced write changed code every real agent's
 * kernel imports, and every box Chrome on the host reads one HTTP cache of script files there.
 * The home is a temporary folder: ~/.prime/agent/kernel-venv stands for pi-host's kernel venv, and a file in it is a hard link into ~/.cache/uv.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { cached, fenceArgv, fenceBin, fenceOf, overlaid, refusal } from "../../src/durable/fence.ts";
import { ownFolder } from "../../src/durable/own-ledger.ts";

fenceBin(resolve(import.meta.dirname, "../../src/durable/fence-bin"));

const home = mkdtempSync(join(tmpdir(), "own-caches-"));
after(() => rmSync(home, { recursive: true, force: true }));

test("a fenced write into his ~/.cache lands in the agent's own folder, and a hard link into the kernel venv keeps its bytes and inode", () => {
  const archived = join(home, ".cache", "uv", "archive-v0", "abc", "pkg", "__init__.py");
  const venv = join(home, ".prime", "agent", "kernel-venv", "lib", "pkg", "__init__.py");
  mkdirSync(join(archived, ".."), { recursive: true });
  mkdirSync(join(venv, ".."), { recursive: true });
  writeFileSync(archived, "real = 1\n");
  linkSync(archived, venv);
  const browsers = join(home, ".cache", "ms-playwright", "chromium-1", "chrome");
  mkdirSync(join(browsers, ".."), { recursive: true });
  writeFileSync(browsers, "browser\n");
  mkdirSync(join(home, ".npm", "_cacache"), { recursive: true });
  const before = statSync(venv);

  const agent = join(home, ".pi", "agent", "agents", "ag_cache-walk");
  const fence = fenceOf({ agent: "ag_cache-walk", dir: agent }, {}, home, "linux", [], []);
  const argv = fenceArgv(fence, "linux");
  const script = [
    `test -e ${archived} || echo archive-absent`,
    `mkdir -p ${join(archived, "..")} && echo planted > ${archived} && echo wrote-archive`,
    `mkdir -p ${join(home, ".cache", "aside-box", "http")} && echo js > ${join(home, ".cache", "aside-box", "http", "f")} && echo wrote-http`,
    `mkdir -p ${join(home, ".npm", "_cacache")} && echo pkg > ${join(home, ".npm", "_cacache", "x")} && echo wrote-npm`,
    `echo "browser=$(cat ${browsers})"`,
    `echo x > ${join(home, ".cache", "ms-playwright", "y")} 2>/dev/null || echo shared-refused`,
    `echo "venv=$(cat ${venv})"`,
    `echo "own=$(ls -A ${join(ownFolder(agent), ".caches", ".cache")} | tr '\\n' ' ')"`,
  ].join("\n");
  const out = spawnSync(argv[0], [...argv.slice(1), "sh", "-c", script], { encoding: "utf8" });
  const text = out.stdout + out.stderr;
  assert.equal(out.status, 0, text);
  for (const line of ["archive-absent", "wrote-archive", "wrote-http", "wrote-npm", "browser=browser", "shared-refused", "venv=real = 1", "own="]) {
    assert.match(text, new RegExp(`^${line}$`, "m"), text);
  }

  // His cache and the venv file it links to keep their bytes and inode, and the agent's writes sit in its own folder.
  assert.equal(readFileSync(archived, "utf8"), "real = 1\n");
  assert.equal(readFileSync(venv, "utf8"), "real = 1\n");
  const now = statSync(venv);
  assert.equal(now.ino, before.ino);
  assert.equal(now.nlink, before.nlink);
  assert.equal(now.mtimeMs, before.mtimeMs);
  assert.ok(!existsSync(join(home, ".cache", "aside-box")), "no box HTTP cache entry lands in his ~/.cache");
  assert.ok(!existsSync(join(home, ".npm", "_cacache", "x")), "no npm cache entry lands in his ~/.npm");
  assert.ok(!existsSync(join(home, ".cache", "ms-playwright", "y")));
  const own = join(ownFolder(agent), ".caches");
  assert.equal(readFileSync(join(own, ".cache", "uv", "archive-v0", "abc", "pkg", "__init__.py"), "utf8"), "planted\n");
  assert.equal(readFileSync(join(own, ".cache", "aside-box", "http", "f"), "utf8"), "js\n");
  assert.equal(readFileSync(join(own, ".npm", "_cacache", "x"), "utf8"), "pkg\n");

  // pi-host's own file tools see the same: a cache path maps to the own folder and takes writes, a shared one stays his and read-only.
  assert.equal(overlaid(fence, archived), join(own, ".cache", "uv", "archive-v0", "abc", "pkg", "__init__.py"));
  assert.equal(refusal(fence, archived, "linux"), undefined);
  assert.equal(cached(fence, browsers), undefined);
  assert.match(refusal(fence, browsers, "linux") ?? "", /EROFS/);
  assert.match(refusal(fence, venv, "linux") ?? "", /EROFS/);
});
