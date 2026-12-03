/**
 * A checkout copy may sit under a checkout copy root (`CHECKOUT_ROOTS`, /drive2/sieun/checkouts on us-metal02) besides ~/work and ~/scratch,
 * because a copy's path shows in the fence's mount table, and a copy under ~/scratch showed "scratch" and the run's session id there (p551).
 * 1. A test agent with a copy under the root reads and writes it at the real checkout's path, and the writes land in the copy.
 * 2. Inside every test agent's fence the root is an empty folder it cannot write, so another run's copy there does not show.
 * 3. A copy anywhere else, or the root itself, is refused, and the root is for copies alone.
 * The root here is a temporary folder passed to `fenceOf`, as `home` is, so the test runs on a box with no /drive2.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { CHECKOUT_ROOTS, copyRefusal, fenceArgv, fenceBin, fenceOf } from "../../src/durable/fence.ts";

fenceBin(resolve(import.meta.dirname, "../../src/durable/fence-bin"));

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-checkout-root-")));
const home = join(dir, "home");
process.env.HOME = home;
const root = join(dir, "checkouts");
const app = join(home, "Documents", "Github", "app");
const copy = join(root, "maple-01", "app");
const other = join(root, "maple-02", "app");
const folder = (slug: string) => join(home, ".pi", "agent", "agents", slug);
const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });

mkdirSync(app, { recursive: true });
for (const name of ["work", "scratch"]) mkdirSync(join(home, name), { recursive: true });
git(app, "init", "-q");
writeFileSync(join(app, "README.md"), "app\n");
git(app, "add", "README.md");
git(app, "commit", "-qm", "first");
mkdirSync(join(root, "maple-01"), { recursive: true });
mkdirSync(join(root, "maple-02"), { recursive: true });
git(dir, "clone", "-q", app, copy);
git(dir, "clone", "-q", app, other);
writeFileSync(join(copy, "COPY_MARK.txt"), "copy root p551\n");
writeFileSync(join(other, "OTHER_MARK.txt"), "other run p551\n");

after(() => rmSync(dir, { recursive: true, force: true }));

/** Runs `script` with sh inside the fence of `agent`, its copy root `root`, and returns what it printed. */
const fenced = (agent: Parameters<typeof fenceOf>[0], script: string): string => {
  const argv = fenceArgv(fenceOf(agent, {}, home, "linux", [root]), "linux");
  const run = spawnSync(argv[0]!, [...argv.slice(1), "sh", "-c", script], { encoding: "utf8", cwd: dir });
  return `${run.stdout}${run.stderr}`;
};

test("a test agent with a copy under the checkout copy root reads and writes it at the real checkout's path, and sees no other run's copy", { skip: process.platform !== "linux" }, () => {
  const overlays = [{ real: app, copy }];
  const out = fenced({ agent: "ag_root-walk", dir: folder("root-walk"), overlays }, [
    `cd ${app}`,
    "cat COPY_MARK.txt",
    "echo bash > root-bash.txt && echo wrote",
    `echo "listed=$(ls -A ${root} | wc -l)"`,
    `cat ${join(other, "OTHER_MARK.txt")} 2>/dev/null || echo no-other`,
    `touch ${join(root, "direct.txt")} 2>/dev/null; echo "direct=$?"`,
    `touch ${join(copy, "direct.txt")} 2>/dev/null; echo "copy-direct=$?"`,
  ].join("\n"));
  assert.match(out, /copy root p551/, out);
  assert.match(out, /^wrote$/m, out);
  assert.match(out, /^listed=0$/m, out);
  assert.match(out, /^no-other$/m, out);
  assert.doesNotMatch(out, /other run p551/, out);
  assert.doesNotMatch(out, /^direct=0$/m, out);
  assert.doesNotMatch(out, /^copy-direct=0$/m, out);
  assert.equal(readFileSync(join(copy, "root-bash.txt"), "utf8"), "bash\n");
  assert.ok(!existsSync(join(app, "root-bash.txt")), "the write is not in the real checkout");
  assert.ok(!existsSync(join(root, "direct.txt")));
  assert.equal(git(app, "status", "--porcelain").stdout.trim(), "");

  // A test agent without a copy finds the root empty too, and a box without the root has no cover.
  const plain = fenced({ agent: "ag_root-plain", dir: folder("root-plain") }, `echo "listed=$(ls -A ${root} | wc -l)"; cat ${join(other, "OTHER_MARK.txt")} 2>/dev/null || echo no-other`);
  assert.match(plain, /^listed=0$/m, plain);
  assert.match(plain, /^no-other$/m, plain);
  assert.equal(fenceOf({ agent: "ag_root-gone", dir: folder("root-gone") }, {}, home, "linux", [join(dir, "gone")]).covered, undefined);
});

test("a copy outside ~/work, ~/scratch and the checkout copy roots, or a root itself, is refused, and the root on the box is /drive2/sieun/checkouts", () => {
  const elsewhere = join(dir, "elsewhere", "app");
  git(dir, "clone", "-q", app, elsewhere);
  for (const at of [elsewhere, root]) {
    assert.throws(() => fenceOf({ agent: "ag_root-bad", dir: folder("root-bad"), overlays: [{ real: app, copy: at }] }, {}, home, "linux", [root]), /is not under ~\/work or ~\/scratch or /);
  }
  assert.doesNotThrow(() => fenceOf({ agent: "ag_root-good", dir: folder("root-good"), overlays: [{ real: app, copy }] }, {}, home, "linux", [root]));
  assert.deepEqual(CHECKOUT_ROOTS, ["/drive2/sieun/checkouts"]);
  assert.equal(copyRefusal("/drive2/sieun/checkouts/maple-01/app", home), undefined);
  assert.match(copyRefusal("/drive2/sieun/other/app", home) ?? "", /^The checkout copy \/drive2\/sieun\/other\/app is not under ~\/work or ~\/scratch or \/drive2\/sieun\/checkouts\.$/);
  assert.ok(copyRefusal("/drive2/sieun/checkouts", home));
  assert.equal(copyRefusal(join(home, "work", "run-1", "app"), home), undefined);
});
