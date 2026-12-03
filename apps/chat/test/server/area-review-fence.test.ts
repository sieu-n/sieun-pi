/**
 * A test agent away from sieun-pi finds the chat app's release folders absent in its fence (pi-host fence.ts `Absent`, d60c6f1e1). Its Area
 * review helper runs in that fence (boards.ts `helperFence`) and loads scripts/duties/area-review.ts from the chat app folder, so until
 * 12-03 it failed with "Cannot find module". boards.ts keeps the helper's own files (`AREA_REVIEW_FILES`), and only those, read-only there.
 * Here the helper's module loads inside the fence of a test agent at home in a folder outside sieun-pi, and its import list matches the
 * helper's real imports, so a new import fails here until it is listed.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { AREA_REVIEW_FILES } from "../../server/boards.ts";
import { areaReviewDuty } from "../../server/common-duties.ts";
import { absentAt, fenceCommand, fenceKeep, fenceOf, secretsReady } from "../../../../packages/pi-host/src/durable/fence.ts";

const linux = process.platform === "linux" && existsSync("/usr/bin/bwrap");
const dir = mkdtempSync(join(tmpdir(), "area-review-fence-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** The files a module loads by relative path, its `import type` lines left out as node's type stripping leaves them out. */
function imports(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const match of readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.[^"]+)"/gms)) imports(resolve(dirname(file), match[1]!), seen);
  return seen;
}

// The app folder this test sits in, so a release's checks read the helper and the list of the code they test; the live release folder lacks a
// module the release adds (3713d1e0d's checks failed on pool-429s.ts).
const app = resolve(import.meta.dirname, "../..");

test("the kept list holds every module the Area review helper loads", () => {
  const kept = new Set(AREA_REVIEW_FILES.map(file => realpathSync(join(app, file))));
  for (const file of imports(realpathSync(join(app, "scripts/duties/area-review.ts")))) assert.ok(kept.has(file), `${file} is missing from AREA_REVIEW_FILES`);
});

test("a test agent away from sieun-pi loads its Area review helper in its fence", { skip: !linux && "bwrap runs on Linux only" }, async () => {
  await secretsReady();
  const home = mkdtempSync(join(dir, "home-"));
  // boards.ts keeps these files under the live release folder; the helper here runs from this app folder, so its files are kept here too,
  // before the fence reads the kept list.
  fenceKeep(AREA_REVIEW_FILES.map(file => join(app, file)));
  const fence = fenceOf({ agent: "ag_away", dir: mkdtempSync(join(dir, "agent-")) }, { cwd: home, sessionDir: mkdtempSync(join(dir, "duties-")) });
  // The fence is the away one: the checkout and the chat app's release folders read as absent.
  for (const path of [join(homedir(), "src", "sieun-pi"), join(homedir(), ".local", "share", "sieun-pi-apps-chat")].filter(existsSync)) assert.ok(absentAt(fence, path), path);
  const helper = areaReviewDuty("ag_x", app).helper.split(" ")[1]!;
  assert.equal(absentAt(fence, helper), false);
  const argv = fenceCommand(fence);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const run = spawnSync(argv[0]!, [...argv.slice(1), process.execPath, "--input-type=module", "-e", `await import(${JSON.stringify(helper)}); console.log("loaded")`], { cwd: home, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "loaded");
});
