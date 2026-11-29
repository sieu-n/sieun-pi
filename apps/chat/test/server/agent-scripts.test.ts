import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { agentScripts, helperScripts } from "../../server/agent-scripts.ts";
import type { Duty } from "../../web/src/lib/api/shared/duty.ts";

const root = mkdtempSync(join(tmpdir(), "agent-scripts-"));
after(() => rmSync(root, { recursive: true, force: true }));

const file = (path: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "// a script\n");
  return path;
};
const duty = (id: string, helper?: string): Duty => ({ id, name: `duty ${id}`, text: "Keep it.", schedule: { kind: "daily", at: "06:30" }, ...(helper ? { helper } : {}), status: "active", createdAt: 1, updatedAt: 1, runCount: 0 });

test("lists the folder's scripts, the brief's and the ones the duties' helpers run, once each and only when the file exists", () => {
  const home = join(root, "home");
  const folder = join(home, "agents", "vent");
  const cwd = join(home, "repo");
  file(join(folder, "brief.md"));
  const scan = file(join(folder, "scan.py"));
  const tool = file(join(folder, "tools", "check.mjs"));
  file(join(folder, "harness", "kept.py"));
  file(join(folder, "jobs", "2026", "run.py"));
  const capture = file(join(home, "work", "asks", "capture.py"));
  const release = file(join(cwd, "scripts", "release.mjs"));
  const helper = file(join(cwd, "scripts", "duties", "gateway.ts"));
  symlinkSync(release, join(cwd, "release-link.mjs"));

  const brief = [
    "Measure with `~/work/asks/capture.py` and scripts/release.mjs <sha>.",
    "Also release-link.mjs, which is the same file, and scripts/missing.mjs, which is not there.",
    "Its folder holds scan.py, named again here: " + scan,
  ].join("\n");
  const duties = [duty("d1", "node --import tsx scripts/duties/gateway.ts"), duty("d2", "node -e 'require(\"fs\")'"), duty("d3")];

  const scripts = agentScripts({ folderDir: folder, brief, cwd, home, duties });
  assert.deepEqual(scripts.map(s => [s.path, s.from]), [
    [scan, { kind: "folder" }],
    [tool, { kind: "folder" }],
    [capture, { kind: "brief" }],
    [release, { kind: "brief" }],
    [helper, { kind: "duty", duty: "d1", name: "duty d1" }],
  ]);
  assert.ok(scripts.every(s => (s.modifiedAt ?? 0) > 0));
});

test("a script in a release folder has no change time, since its file time is the release's build", () => {
  const releases = join(root, "releases");
  const script = file(join(releases, "release-abc1234", "scripts", "duties", "check.ts"));
  symlinkSync("release-abc1234", join(releases, "current"));
  const [found] = agentScripts({ folderDir: null, brief: "", cwd: root, home: root, duties: [duty("d1", `cd ${join(releases, "current")} && node scripts/duties/check.ts`)] });
  assert.equal(found?.path, join(releases, "current", "scripts", "duties", "check.ts"));
  assert.equal(found?.modifiedAt, null);
  assert.ok(script);
});

test("an agent with no folder, brief or duties has no scripts", () => {
  assert.deepEqual(agentScripts({ folderDir: join(root, "none"), brief: "", cwd: root, home: root, duties: [] }), []);
});

test("a helper's scripts are the words of its line that name a script file, each from the folder the line is in by then", () => {
  assert.deepEqual(helperScripts("node --import tsx scripts/duties/a.ts --agent ag_x", "/srv"), ["/srv/scripts/duties/a.ts"]);
  assert.deepEqual(helperScripts("cd /repo && node /app/scripts/duties/lights.mjs 'up>=99' -- node scripts/duties/search/prod-mcp.mjs", "/srv"), ["/app/scripts/duties/lights.mjs", "/repo/scripts/duties/search/prod-mcp.mjs"]);
  assert.deepEqual(helperScripts("true", "/tmp"), []);
});
