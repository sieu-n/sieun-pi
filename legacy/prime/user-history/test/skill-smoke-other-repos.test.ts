// On 11-03 the wiki skill moved from auto-sns-agent to sieun-pi (fd771acb) and kept naming auto-sns-agent scripts, such as
// auto-sns-agent's `scripts/repo/release.mjs`, so the d5 smoke check counted prime:wiki as a skill to fix. A path on a line that names
// another checkout by its folder name now also resolves in that checkout.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { missingPaths } from "../scripts/duties/skill-smoke.ts";

test("a path on a line that names another checkout resolves there, a path it lacks stays missing, and no checkout leaves it out", async t => {
  const root = mkdtempSync(join(tmpdir(), "skill-smoke-repos-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const other = join(root, "auto-sns-agent");
  mkdirSync(join(other, "scripts"), { recursive: true });
  writeFileSync(join(other, "scripts/release.mjs"), "");
  writeFileSync(join(other, "scripts/deploy.mjs"), "");
  const skill = join(root, "pi/skills/demo");
  mkdirSync(join(root, "pi/.git"), { recursive: true });
  mkdirSync(join(root, "pi/scripts"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), [
    "1. Run auto-sns-agent's `scripts/release.mjs` to release.",
    "2. Run `scripts/deploy.mjs` here.",
    "3. Run auto-sns-agent's `scripts/gone.mjs` too.",
  ].join("\n"));
  assert.deepEqual(await missingPaths(skill, [other]), ["SKILL.md names scripts/deploy.mjs", "SKILL.md names scripts/gone.mjs"]);
  rmSync(other, { recursive: true });
  assert.deepEqual(await missingPaths(skill, [other]), ["SKILL.md names scripts/deploy.mjs"]);
});

// On 11-22 the d5 run counted prime:wiki again, because wiki-dream.md names the removed definition
// `scripts/dev/release-runner-toggle.mjs::STANDING` on a line that names auto-sns-agent, and the check looked for a file with `::STANDING` in its name.
test("a path::name definition ref resolves by its file", async t => {
  const root = mkdtempSync(join(tmpdir(), "skill-smoke-defs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const other = join(root, "auto-sns-agent");
  mkdirSync(join(other, "scripts/dev"), { recursive: true });
  writeFileSync(join(other, "scripts/dev/toggle.mjs"), "");
  const skill = join(root, "pi/skills/demo");
  mkdirSync(join(root, "pi/.git"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), [
    "1. auto-sns-agent removed `scripts/dev/toggle.mjs::STANDING` on 11-18.",
    "2. auto-sns-agent's `scripts/dev/gone.mjs::OTHER` names a file that never existed.",
  ].join("\n"));
  assert.deepEqual(await missingPaths(skill, [other]), ["SKILL.md names scripts/dev/gone.mjs"]);
});

// From 11-30 prime-sync links each skill into a sieun-pi runtime release with no `.git`, so on 12-01 the d5 run counted board, sw-factory
// and wiki as broken for naming repo paths such as `scripts/release-chat-scope.mjs`. The release root holds install-manifest.json.
test("a repo path resolves against a runtime release root that has install-manifest.json and no .git", async t => {
  const root = mkdtempSync(join(tmpdir(), "skill-smoke-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "releases/abc");
  const skill = join(release, "skills/demo");
  mkdirSync(join(release, "scripts"), { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(release, "install-manifest.json"), "{}");
  writeFileSync(join(release, "scripts/release-chat-scope.mjs"), "");
  writeFileSync(join(skill, "SKILL.md"), "Run `scripts/release-chat-scope.mjs`, then `scripts/gone.mjs`.\n");
  assert.deepEqual(await missingPaths(skill), ["SKILL.md names scripts/gone.mjs"]);
});
