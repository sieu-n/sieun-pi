/**
 * A test agent's fence binds each sieun-rules src folder of a release once, as a copy that holds only the entries its kernel loads
 * (fence.ts `keptBinds`), where it bound each entry on its own before. bwrap 0.11.1 reads /proc/self/mountinfo again at each bind, and on
 * 12-05 a fence of about 285 binds, 128 of them three rules folders' files, took 3.6 s to start with 8 at once on us-metal02 and a fenced
 * relay listened up to 226 s after its scope (~/work/e54e7d8b-kernel-slow/notes.md).
 * The home is a temporary folder with one runtime release whose skill link the fence follows to the rules folder (fence.ts `RELEASE_READS`).
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/fence-rules-fold.test.ts
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fenceArgv, fenceCommand, fenceOf } from "../../src/durable/test-fence.ts";
import { inside, secretsReady } from "../../src/durable/fence.ts";

const BINDS = ["--bind", "--ro-bind", "--ro-bind-try", "--bind-try", "--dev-bind"];

test("a fence binds a release's rules folder once and shows in it only the files its kernel loads", { skip: process.platform !== "linux" }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-host-rules-fold-")));
  let copy: string | undefined;
  try {
    const release = join(home, ".local", "share", "sieun-pi-runtime", "releases", "r1");
    const src = join(release, "packages", "sieun-rules", "src");
    mkdirSync(join(src, "python-child"), { recursive: true });
    mkdirSync(join(release, "skills", "board"), { recursive: true });
    writeFileSync(join(release, "install-manifest.json"), "{}\n");
    writeFileSync(join(release, "skills", "board", "SKILL.md"), "# board\n");
    const kept = ["send-check.ts", "walk.ts", "send-targets.json", "heavy.sh", "python-child/sitecustomize.py", ...Array.from({ length: 40 }, (_, n) => `guard-${n}.py`)];
    for (const name of kept) writeFileSync(join(src, name), `${name}\n`);
    writeFileSync(join(src, "send-check.ts"), 'import { walk } from "./walk.ts";\n');
    writeFileSync(join(src, "index.ts"), "export {};\n");
    writeFileSync(join(src, "kernel-guard.ts"), "export {};\n");
    const skills = join(home, ".prime", "agent", "skills");
    mkdirSync(skills, { recursive: true });
    symlinkSync(join(release, "skills", "board"), join(skills, "board"));
    const cwd = join(home, "scratch", "plain");
    mkdirSync(cwd, { recursive: true });
    await secretsReady(home);
    const fence = fenceOf({ agent: "ag_rules-fold", dir: join(home, ".pi", "agent", "agents", "rules-fold") }, { cwd }, home, "linux", [], []);
    const argv = fenceArgv(fence, "linux");
    const binds = argv.flatMap((word, at) => BINDS.includes(word) ? [[argv[at + 1]!, argv[at + 2]!] as const] : []);
    const into = binds.filter(([, to]) => inside(to, src));
    // 45 binds before, one per kept entry: 44 files and the python-child folder.
    assert.deepEqual(into.map(([, to]) => to), [src], `binds into the rules folder: ${into.length}`);
    copy = into[0]![0];
    const list = spawnSync(fenceCommand(fence)[0]!, [...fenceCommand(fence).slice(1), "/bin/sh", "-c", `cd ${src} && find . -mindepth 1 | LC_ALL=C sort && cat send-check.ts guard-7.py`],
      { cwd, encoding: "utf8", timeout: 60_000 });
    const shown = [...kept, "python-child"].map(name => `./${name}`).sort();
    assert.equal(list.stdout, `${shown.join("\n")}\nimport { walk } from "./walk.ts";\nguard-7.py\n`, `${list.stdout}${list.stderr}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
    if (copy) rmSync(copy, { recursive: true, force: true });
  }
});
