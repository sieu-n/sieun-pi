/**
 * A macOS test kernel reads its skills after prime-sync swaps the runtime (fence.ts `Absent.releases`, p592). Its sandbox profile is fixed
 * at the kernel's start, while prime-sync points ~/.prime/agent/skills at a new release several times an hour, so before, a skill read after
 * a swap got EPERM. The profile now lets the agent read the kept paths of the release it started with in every release beside it, and
 * stat the folders above them, and nothing else of the runtime.
 * The profile is read here on any box (`sbpl.ts`). mac-swap-check.md in the p590 job's folder holds the live check for the Mac.
 */
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fenceOf, sandboxProfile } from "../../src/durable/fence.ts";
import { allows } from "./sbpl.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-mac-swap-"));
const home = join(dir, "home");
process.env.XDG_RUNTIME_DIR = dir;
const file = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};

const releases = join(home, ".local", "share", "sieun-pi-runtime", "releases");
const inRelease = (release: string, path: string) => join(releases, release, path);
for (const release of ["r1", "r2"]) {
  file(inRelease(release, "install-manifest.json"), "{}");
  for (const path of ["skills/board/SKILL.md", "skills/board/references/ops.md", "skills/sw-factory/SKILL.md", "apps/chat/notes.md", "scripts/blind/rerun.py"]) {
    file(inRelease(release, path));
  }
}
const skills = join(home, ".prime", "agent", "skills");
mkdirSync(skills, { recursive: true });
for (const skill of ["board", "sw-factory"]) symlinkSync(inRelease("r1", join("skills", skill)), join(skills, skill));
const app = join(home, "Documents", "Github", "app");
const checkout = join(home, "src", "sieun-pi");
for (const path of [app, checkout]) mkdirSync(path, { recursive: true });

after(() => rmSync(dir, { recursive: true, force: true }));

/** The profile of a kernel started while r1 was current, at home in `cwd`. */
const profileAt = (agent: string, cwd: string) => sandboxProfile(fenceOf({ agent: `ag_${agent}`, dir: join(home, ".pi", "agent", "agents", agent) }, { cwd }, home, "darwin", [], []));

test("a macOS kernel started under one release reads its skills in the release prime-sync makes current later, and nothing else of the runtime", () => {
  const profile = profileAt("mac-swap", app);
  const reads = (path: string) => allows(profile, "file-read-data", path);
  const stats = (path: string) => allows(profile, "file-read-metadata", path);
  for (const release of ["r1", "r2", "r3"]) {
    assert.ok(reads(inRelease(release, "skills/board/SKILL.md")), `${release}'s board skill reads under ${profile}`);
    assert.ok(reads(inRelease(release, "skills/board/references/ops.md")), `${release}'s board reference reads`);
    for (const folder of [join(releases, release), inRelease(release, "skills")]) assert.ok(stats(folder), `${folder} gives its metadata`);
    for (const path of ["apps/chat/notes.md", "scripts/blind/rerun.py", "install-manifest.json"]) assert.ok(!reads(inRelease(release, path)), `${release}/${path} reads`);
    // Away from sieun-pi the fence keeps no sw-factory, in no release.
    assert.ok(!reads(inRelease(release, "skills/sw-factory/SKILL.md")), `${release}'s sw-factory reads away from sieun-pi`);
  }
  assert.ok(!reads(releases), "the releases folder lists its entries");
  assert.ok(!reads(join(releases, "r2")), "a release folder lists its entries");
  assert.ok(!reads(join(home, ".local", "share", "sieun-pi-runtimes", "r2", "skills", "board", "SKILL.md")), "a folder beside the releases folder reads");
});

test("a macOS kernel at home in sieun-pi reads sw-factory in a later release too", () => {
  const profile = profileAt("mac-swap-home", checkout);
  assert.ok(allows(profile, "file-read-data", inRelease("r2", "skills/sw-factory/SKILL.md")), profile);
  assert.ok(!allows(profile, "file-read-data", inRelease("r2", "apps/chat/notes.md")));
});
