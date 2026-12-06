import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SkillsBusy, SkillsDb, SkillsRefused, SkillsStepFailed, type DiskResult, type DiskStep } from "../../server/skills-db.ts";
import { fixtureScanner, writeSkillsDbFixture, type SkillsDbFixture } from "../../server/skills-db-fixture.ts";
import { changedLines, similarity, staleCheckouts, type FactCopy } from "../../server/skills-model.ts";
import { SkillsReview } from "../../server/skills-review.ts";
import { Skills } from "../../server/skills.ts";
import { USEFUL_DEFINITION, fromWire, toWire, type SkillScan } from "../../web/src/lib/api/shared/skills.ts";

const REPO = resolve(import.meta.dirname, "../../../..");
const BOX = "us-metal02";
const IDLE: SkillScan = { running: false, startedAt: null, endedAt: null, error: null };

type Rig = { fixture: SkillsDbFixture; db: SkillsDb; review: SkillsReview; scan: () => void; present: (path: string) => boolean };

const macCopy = (path: string) => ({ box: "mac", path, realPath: path, linkTarget: null, exists: true, name: "deploy-notes", source: "user-dir", root: "/Users/o/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" });
const macScan = (at: string, copies: unknown[], ok = true) => ({ generatedAt: at, finished: true, boxes: [{ box: "mac", scannedAt: at, ok, ...(ok ? {} : { error: "ssh exit 255" }) }], copies, usage: {} });

/** A skills DB over a fake disk, for steps a test box cannot take, such as the Mac's. */
function fakeDisk(t: { after: (fn: () => void) => void }, answer: { run: (steps: DiskStep[]) => DiskResult[]; undo: () => DiskResult[] }) {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-fake-"));
  const calls: { run: DiskStep[][]; undo: number } = { run: [], undo: 0 };
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, {
    run: async (_item, steps) => (calls.run.push(steps), answer.run(steps)),
    undo: async () => (calls.undo++, answer.undo()),
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.ingest(macScan("2026-11-22T00:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes")]));
  return { db, calls };
}

function rig(t: { after: (fn: () => void) => void }): Rig {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-"));
  const reviewDir = join(dir, "review");
  const fixture = writeSkillsDbFixture(join(dir, "tree"), { reviewDir, box: BOX });
  const review = new SkillsReview({ dir: reviewDir, fixture: false, macHost: null }, new Skills({ inventory: join(dir, "none.json"), scanner: null }, BOX), BOX, {
    log: () => {}, broadcast: () => {}, fold: async () => {},
  });
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: fixture.home, piHostPrompt: null }, review.diskSteps(fixture.setName));
  // Under spec-clean the release folder holds the scanner of the release's commit; the checkout's is the one this run tests.
  const scanner = fixtureScanner(fixture, process.env.SPEC_CLEAN_REPO ?? REPO);
  const scan = () => {
    const paths = join(dir, "install-paths.json");
    writeFileSync(paths, JSON.stringify(db.installPaths()));
    execFileSync(scanner.command, [...scanner.args, "--install-paths", paths], { cwd: scanner.cwd, env: { ...process.env, ...scanner.env }, stdio: "ignore" });
    assert.ok(db.ingest(JSON.parse(readFileSync(fixture.inventory, "utf8"))));
  };
  const present = (path: string) => {
    try {
      lstatSync(path);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => {
    review.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { fixture, db, review, scan, present };
}

test("the first scan seeds the DB from the disk, so check finds no drift and apply changes nothing, twice", async t => {
  const { db, scan } = rig(t);
  scan();
  const view = db.view(IDLE);
  assert.ok(view.seededAt);
  assert.equal(view.counts.drift, 0, JSON.stringify(db.check().items));
  assert.equal(view.unowned.length, 0);
  const first = await db.apply();
  assert.equal(first.changes, 0);
  const second = await db.apply();
  assert.equal(second.changes, 0);
  scan();
  assert.equal((await db.apply()).changes, 0, "a rescan of an unchanged disk changes nothing either");
  const deploy = view.skills.find(s => s.id === "git:tools/.agents/skills/deploy-notes");
  assert.ok(deploy, view.skills.map(s => s.id).join(", "));
  assert.equal(deploy.installs.length, 1);
  assert.equal(deploy.installs[0]!.mode, "link");
  assert.deepEqual(deploy.copies.map(c => c.role).sort(), ["checkout", "install", "source"]);
});

test("rules: an old clone is stale, a same-text copy under another source merges, a near copy merges, a long skill is bloated, a dead link is broken", async t => {
  const { db, scan } = rig(t);
  scan();
  const view = db.view(IDLE);
  const rules = (id: string) => view.skills.find(s => s.id === id)?.verdicts.map(v => `${v.rule}:${v.action}`) ?? [];
  assert.ok(rules("git:tools/.agents/skills/deploy-notes").includes("stale-clone:note"));
  const copy = view.skills.find(s => s.source.kind === "local" && s.name === "deploy-notes")!;
  assert.ok(rules(copy.id).includes("duplicate:remove"), rules(copy.id).join(", "));
  assert.ok(!copy.verdicts.find(v => v.rule === "duplicate")!.auto, "Claude Code reads the copy and no kept folder, so the server leaves it");
  const near = view.skills.find(s => s.name === "notes-helper")!;
  assert.ok(rules(near.id).includes("near-duplicate:merge"), rules(near.id).join(", "));
  assert.match(near.verdicts.find(v => v.rule === "near-duplicate")!.detail, /Pick: keep git:tools\/\.agents\/skills\/deploy-notes and fold in the 1 line only this one has/);
  const old = view.skills.find(s => s.id === "git:tools/.agents/skills/deploy-notes")!.verdicts.find(v => v.rule === "stale-clone")!;
  assert.match(old.detail, /It stays, because it holds 1 unpushed commits/);
  assert.ok(rules("git:tools/.agents/skills/big-guide").includes("bloated:note"));
  const gone = view.skills.find(s => s.verdicts.some(v => v.rule === "broken"))!;
  assert.equal(gone.verdicts.find(v => v.rule === "broken")!.action, "remove");
  assert.ok(!rules("upstream:claude-plugin:chart-kit@fixture-market/bar-chart").some(r => r.endsWith(":remove")), "a plugin skill is never proposed for removal");
  assert.equal(view.counts.bloated, 1);
  assert.ok(view.counts.duplicated >= 2);
  assert.equal(view.boxes[0]!.state, "ok");
  assert.ok(view.boxes[0]!.tree.length > 0);
  assert.ok(view.thresholds.medianBytes > 0);
});

test("the rule files a SKILL.md names reach its skill row, and a copy that names none gives an empty list", t => {
  const { db } = fakeDisk(t, { run: () => [], undo: () => [] });
  const row = () => db.view(IDLE).skills.find(s => s.name === "deploy-notes");
  assert.deepEqual(row()?.rules, []);
  db.ingest(macScan("2026-11-22T01:00:00Z", [{ ...macCopy("/Users/o/.claude/skills/deploy-notes"), rules: [".claude/rules/app-deploy.md"] }]));
  assert.deepEqual(row()?.rules, [".claude/rules/app-deploy.md"]);
});

test("install places a link once, a second apply and a rescan change nothing, and undo takes it away again", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const at = join(fixture.home, ".codex/skills/deploy-notes");
  const change = await db.install({ name: "deploy-notes", box: BOX, runtime: "codex" });
  assert.equal(change.apply?.changes, 1);
  assert.equal(readlinkSync(at), join(fixture.home, "src/tools/.agents/skills/deploy-notes"));
  assert.equal((await db.apply()).changes, 0);
  scan();
  assert.equal(db.check().items.length, 0, JSON.stringify(db.check().items));
  assert.equal((await db.apply()).changes, 0);
  const again = await db.install({ name: "deploy-notes", box: BOX, runtime: "codex" });
  assert.equal(again.apply?.changes, 0, "installing what is there changes nothing");
  await db.undo({ moveId: change.move.id });
  assert.equal(present(at), false);
  scan();
  assert.equal(db.check().items.length, 0);
  assert.equal(db.view(IDLE).skills.find(s => s.id === "git:tools/.agents/skills/deploy-notes")!.installs.length, 1);
});

test("move reports its place step as create and its delete step as delete, as sw skills move prints them", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const from = join(fixture.home, ".codex/skills/deploy-notes");
  const to = join(fixture.home, ".codex/skills/deploy-notes-moved");
  const installed = await db.install({ name: "deploy-notes", box: BOX, runtime: "codex" });
  const moved = await db.move({ installId: installed.apply!.steps[0]!.installId, path: to });
  assert.deepEqual(moved.apply?.steps.map(s => [s.step, s.path, s.result]), [["create", to, "done"], ["delete", from, "done"]]);
  assert.ok(present(to) && !present(from));
});

test("a link deleted by hand shows as missing, apply puts it back, and the next apply does nothing", async t => {
  const { fixture, db, scan } = rig(t);
  scan();
  const link = join(fixture.home, ".prime/agent/skills/board-rules");
  rmSync(link);
  scan();
  assert.deepEqual(db.check().items.map(i => i.kind), ["missing"]);
  assert.equal((await db.apply({ dryRun: true })).changes, 1);
  assert.equal((await db.apply()).changes, 1);
  assert.equal(readlinkSync(link), join(fixture.home, "src/tools/.agents/skills/board-rules"));
  assert.equal((await db.apply()).changes, 0);
  scan();
  assert.equal(db.check().items.length, 0);
});

test("remove moves a copy into the review's trash with a moves.jsonl line, and undo puts it back", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const dir = join(fixture.home, ".claude/skills/deploy-notes-copy");
  const change = await db.remove({ target: `${BOX}:${dir}` });
  assert.equal(present(dir), false);
  assert.match(readFileSync(join(fixture.root, "review-state/moves.jsonl"), "utf8"), /deploy-notes-copy/);
  scan();
  assert.equal(db.check().items.length, 0);
  await db.undo({ moveId: change.move.id });
  assert.ok(existsSync(join(dir, "SKILL.md")));
  scan();
  assert.equal(db.check().items.length, 0);
  assert.ok(db.moves().some(m => m.id === change.move.id && m.undoneAt));
});

test("after a scan the server removes a dead link and a pushed old clone's copy into the trash, keeps a clone with uncommitted work, and acts once per scan", async t => {
  const { fixture, db, scan, present } = rig(t);
  const old = join(fixture.home, "code/tools-old");
  execFileSync("git", ["-C", old, "update-ref", "refs/remotes/origin/main", "HEAD"]);
  const wip = join(fixture.home, "code/tools-wip");
  execFileSync("git", ["clone", "-q", old, wip]);
  execFileSync("git", ["-C", wip, "remote", "set-url", "origin", "https://example.com/fixture/tools.git"]);
  writeFileSync(join(wip, "notes.txt"), "work in progress\n");
  scan();
  const facts = JSON.parse(readFileSync(fixture.inventory, "utf8")) as { copies: { path: string; checkout?: { dirty: number; unpushed: number } }[] };
  const checkoutAt = (root: string) => facts.copies.find(c => c.path.startsWith(`${root}/`))!.checkout!;
  assert.deepEqual([checkoutAt(old).dirty, checkoutAt(old).unpushed], [0, 0]);
  assert.deepEqual([checkoutAt(wip).dirty, checkoutAt(wip).unpushed], [1, 0]);
  const verdictsAt = (path: string) => db.view(IDLE).skills.flatMap(s => s.verdicts).filter(v => v.copyId === `${BOX}:${path}`);
  const oldCopy = join(old, ".agents/skills/deploy-notes");
  const wipCopy = join(wip, ".agents/skills/deploy-notes");
  const deadLink = join(fixture.home, ".claude/skills/gone");
  assert.deepEqual(verdictsAt(oldCopy).map(v => [v.rule, v.action, v.auto ?? false]), [["stale-clone", "remove", true]]);
  assert.deepEqual(verdictsAt(wipCopy).map(v => [v.rule, v.action, v.auto ?? false]), [["stale-clone", "note", false]]);
  assert.match(verdictsAt(wipCopy)[0]!.detail, /It stays, because it holds 1 uncommitted changes/);
  assert.deepEqual(verdictsAt(deadLink).map(v => [v.rule, v.auto ?? false]), [["broken", true]]);
  const raw = JSON.parse(readFileSync(fixture.inventory, "utf8")) as { skills: Record<string, unknown>[] };
  const asked = db.overlay(raw.skills).filter(row => (row.useful as { action: boolean }).action).map(row => String(row.name));
  assert.ok(!asked.includes("gone") && asked.includes("notes-helper"), `the review asks only what the server leaves: ${asked.join(", ")}`);

  const change = await db.autoAct();
  assert.ok(change, "the scan had auto verdicts");
  assert.match(change.move.summary, /^auto: remove 2 \(.*1 stale-clone.*\)|^auto: remove 2 \(.*1 broken.*\)/);
  assert.equal(present(oldCopy), false);
  assert.equal(present(deadLink), false);
  assert.ok(present(wipCopy), "the clone with uncommitted work keeps its copy");
  assert.equal(execFileSync("git", ["-C", old, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim(), "1", "the old clone gets no commit");
  assert.match(execFileSync("git", ["-C", old, "status", "--porcelain"], { encoding: "utf8" }), /^ D \.agents\/skills\/deploy-notes\/SKILL\.md/);
  assert.equal(await db.autoAct(), null, "a second call for the same scan does nothing");
  scan();
  assert.equal(await db.autoAct(), null, "the next scan finds nothing left to remove");
  await db.undo({ moveId: change.move.id });
  assert.ok(existsSync(join(oldCopy, "SKILL.md")));
  assert.ok(present(deadLink));
});

test("a dead link in an old worktree keeps its install's skill and goes as broken with its row, and a row with nothing left on any box goes too", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-dead-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, {
    run: async (_item, steps) => steps.map(s => ({ box: s.box, path: s.path, state: "applied" as const, note: null })),
    undo: async () => [],
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const checkout = { root: "/Users/o/wt", remote: "git@github.com:o/app.git", branch: "main", headAt: "2026-11-20T00:00:00Z", tracked: true, dirty: 0, unpushed: 0 };
  const folder = (path: string, name: string, more: object = {}) => ({ box: "mac", path, realPath: path, linkTarget: null, exists: true, name, source: "user-dir", root: dirname(path), runtimes: [], hash: `h-${name}`, text: name, ...more });
  const link = (path: string, target: string, realPath: string, name: string, exists = true) =>
    ({ box: "mac", path, realPath, linkTarget: target, exists, name, source: "user-dir", root: dirname(path), runtimes: ["claude"], hash: exists ? `h-${name}` : null, text: null });
  const wtLink = "/Users/o/wt/.claude/skills/notes";
  const toolLink = "/Users/o/.pi/agent/skills/kbo";
  db.ingest(macScan("2026-11-25T10:00:00Z", [
    folder("/Users/o/wt/.agents/skills/notes", "notes", { checkout }),
    link(wtLink, "../../.agents/skills/notes", "/Users/o/wt/.agents/skills/notes", "notes"),
    folder("/Users/o/tools/kbo", "kbo"),
    link(toolLink, "/Users/o/tools/kbo", "/Users/o/tools/kbo", "kbo"),
    folder("/Users/o/tools/orphan", "orphan"),
  ]));
  const ids = () => db.view(IDLE).skills.map(s => s.id).sort();
  assert.deepEqual(ids(), ["git:app/.agents/skills/notes", "local:mac:/Users/o/tools/kbo", "local:mac:/Users/o/tools/orphan"]);

  db.ingest(macScan("2026-11-25T11:00:00Z", [
    link(wtLink, "../../.agents/skills/notes", "/Users/o/wt/.agents/skills/notes", "notes", false),
    link(toolLink, "/Users/o/tools/kbo", "/Users/o/tools/kbo", "kbo", false),
  ]));
  const verdicts = db.view(IDLE).skills.flatMap(s => s.verdicts.map(v => [s.id, v.rule, v.action, v.copyId, v.auto ?? false])).sort();
  assert.deepEqual(verdicts, [
    ["git:app/.agents/skills/notes", "broken", "remove", `mac:${wtLink}`, true],
    ["local:mac:/Users/o/tools/kbo", "broken", "remove", `mac:${toolLink}`, true],
    ["local:mac:/Users/o/tools/orphan", "broken", "remove", null, true],
  ]);
  const change = await db.autoAct();
  assert.match(change!.move.summary, /^auto: remove 3 \(3 broken\)/);
  assert.deepEqual(ids(), []);
  db.ingest(macScan("2026-11-25T12:00:00Z", []));
  assert.equal(await db.autoAct(), null, "the next scan finds nothing left to remove");
});

test("a row seeded as a local folder takes the git key once the scan reads that folder as git, and its install moves with it", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-rekey-"));
  const file = join(dir, "chat.sqlite");
  const db = new SkillsDb({ file, box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const checkout = (root: string) => ({ root, remote: "git@github.com:o/app.git", branch: "main", headAt: "2026-11-24T00:00:00Z", tracked: true, dirty: 0, unpushed: 0 });
  const folder = (path: string, name: string, root: string | null) =>
    ({ box: "mac", path, realPath: path, linkTarget: null, exists: true, name, source: "user-dir", root: dirname(path), runtimes: [], hash: `h-${name}`, text: name, ...(root ? { checkout: checkout(root) } : {}) });
  const link = (path: string, target: string, realPath: string, name: string) =>
    ({ box: "mac", path, realPath, linkTarget: target, exists: true, name, source: "user-dir", root: dirname(path), runtimes: ["claude"], hash: `h-${name}`, text: null });
  const scan = (at: string, git: boolean) => macScan(at, [
    folder("/Users/o/app/.claude/skills-native/cic", "cic", "/Users/o/app"),
    folder("/Users/o/wt/.claude/skills-native/cic", "cic", git ? "/Users/o/wt" : null),
    link("/Users/o/wt/.claude/skills/cic", "../skills-native/cic", "/Users/o/wt/.claude/skills-native/cic", "cic"),
    folder("/Users/o/wt/.claude/skills-native/solo", "solo", git ? "/Users/o/wt" : null),
    link("/Users/o/wt/.claude/skills/solo", "../skills-native/solo", "/Users/o/wt/.claude/skills-native/solo", "solo"),
  ]);
  const rows = () => {
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      return {
        skills: (raw.prepare("SELECT id, json_extract(source, '$.kind') AS kind FROM skills ORDER BY id").all() as { id: string; kind: string }[]).map(r => `${r.id} ${r.kind}`),
        installs: (raw.prepare("SELECT path, skill_id FROM skill_installs ORDER BY path").all() as { path: string; skill_id: string }[]).map(r => `${r.path} ${r.skill_id}`),
      };
    } finally {
      raw.close();
    }
  };
  db.ingest(scan("2026-11-21T00:00:00Z", false));
  assert.deepEqual(rows().skills, [
    "git:app/.claude/skills-native/cic git",
    "local:mac:/Users/o/wt/.claude/skills-native/cic local",
    "local:mac:/Users/o/wt/.claude/skills-native/solo local",
  ]);
  db.ingest(scan("2026-11-25T00:00:00Z", true));
  const after = {
    skills: ["git:app/.claude/skills-native/cic git", "git:app/.claude/skills-native/solo git"],
    installs: ["/Users/o/wt/.claude/skills/cic git:app/.claude/skills-native/cic", "/Users/o/wt/.claude/skills/solo git:app/.claude/skills-native/solo"],
  };
  assert.deepEqual(rows(), after);
  assert.deepEqual(db.check().items, []);
  db.ingest(scan("2026-11-25T01:00:00Z", true));
  assert.deepEqual(rows(), after, "a second scan changes nothing");
});

test("merge of a skill whose every line the target says removes it, and an unclear merge still goes to agent factory", async t => {
  const { fixture, db, scan, present, review } = rig(t);
  scan();
  const view = db.view(IDLE);
  const copy = view.skills.find(s => s.source.kind === "local" && s.name === "deploy-notes")!;
  const change = await db.merge({ skillId: copy.id, into: "git:tools/.agents/skills/deploy-notes" });
  assert.equal(change.move.kind, "remove");
  assert.equal(present(join(fixture.home, ".claude/skills/deploy-notes-copy")), false);
  assert.ok(!db.view(IDLE).skills.some(s => s.id === copy.id), "one skill is left");
  const near = view.skills.find(s => s.name === "notes-helper")!;
  const fold = await db.merge({ skillId: near.id, into: "git:tools/.agents/skills/deploy-notes" });
  assert.equal(fold.move.kind, "merge");
  assert.ok(present(join(fixture.home, ".claude/skills/notes-helper")), "the fold waits for agent factory, so the copy stays until it moves the line");
  void review;
});

test("rules: a clear merge read by the kept skill's runtimes and an unused skill no runtime reads are auto; a read one only asks for a description review", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-auto-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = "2026-11-25T04:00:00Z";
  const body = (topic: string) => Array.from({ length: 30 }, (_, i) => `${i + 1}. ${topic} step ${i + 1} of ${topic}.`).join("\n");
  const copy = (path: string, name: string, text: string, runtimes: string[], extra: Record<string, unknown> = {}) => ({
    box: BOX, path, realPath: path, linkTarget: null, exists: true, name, source: "user-dir", root: dirname(path), runtimes, hash: `h-${name}-${text.length}`, text, mtime: at, ...extra,
  });
  const src = "/home/x/src/kit/.agents/skills/ship";
  const checkout = { root: "/home/x/src/kit", remote: "git@github.com:o/kit.git", branch: "main", headAt: at, upstreamAt: at, behind: 0, fetchedAt: at, tracked: true, dirty: 0, unpushed: 0 };
  db.ingest({
    generatedAt: at, finished: true, usageCounted: true, usage: { ship: { uses30d: 4, sessions30d: 2, lastUse: at, byKind: {} } },
    boxes: [{ box: BOX, scannedAt: at, ok: true }],
    copies: [
      copy(src, "ship", body("ship"), ["claude", "codex"], { source: "repo:kit", checkout }),
      { ...copy("/home/x/.claude/skills/ship", "ship", body("ship"), ["claude"]), realPath: src, linkTarget: src, hash: `h-ship-${body("ship").length}` },
      copy("/home/x/.codex/skills/ship-old", "ship", body("ship"), ["codex"]),
      copy("/home/x/.claude/skills/ship-again", "ship", body("ship"), ["claude"]),
      copy("/home/x/notes/skills/lonely", "lonely", body("lonely"), []),
      copy("/home/x/code/kit-old/notes/stray", "stray", body("stray"), [], {
        checkout: { ...checkout, root: "/home/x/code/kit-old", headAt: "2026-09-01T00:00:00Z", upstreamAt: null, fetchedAt: null, tracked: false, dirty: 1 },
      }),
      copy("/home/x/.claude/skills/weak", "weak", body("weak"), ["claude"]),
    ],
  });
  const view = db.view(IDLE);
  const at_ = (path: string) => view.skills.find(s => s.copies.some(c => c.path === path))!;
  const shown = (path: string, rule: string) => at_(path).verdicts.filter(v => v.rule === rule).map(v => `${v.action}${v.auto ? ":auto" : ""}`);
  assert.ok(shown("/home/x/.claude/skills/ship-again", "duplicate").includes("remove:auto"), "Claude Code reads the kept ship through its link");
  assert.ok(shown("/home/x/.codex/skills/ship-old", "duplicate").every(a => a === "remove"), "no kept folder outside the repo is one Codex reads");
  assert.deepEqual(shown("/home/x/notes/skills/lonely", "unused"), ["remove:auto"]);
  assert.deepEqual(shown("/home/x/code/kit-old/notes/stray", "unused"), ["review-description"], "a skill in a stale clone with work in it is the stale-clone rule's, never a whole-skill removal");
  assert.deepEqual(shown("/home/x/.claude/skills/weak", "unused"), ["review-description"]);
  assert.deepEqual(shown(src, "unused"), [], "a used skill carries no unused verdict");
});

test("a new folder after the seed is unowned until adopted, and adopt changes no file", async t => {
  const { fixture, db, scan } = rig(t);
  scan();
  execFileSync("mkdir", ["-p", join(fixture.home, ".claude/skills/fresh")]);
  execFileSync("sh", ["-c", `printf -- '---\\nname: fresh\\ndescription: New.\\n---\\n' > '${join(fixture.home, ".claude/skills/fresh/SKILL.md")}'`]);
  scan();
  const items = db.check().items;
  assert.deepEqual(items.map(i => i.kind), ["unowned"]);
  const item = items[0]!;
  assert.equal(item.kind, "unowned");
  if (item.kind === "unowned") await db.adopt({ copyId: item.copyId });
  assert.equal(db.check().items.length, 0);
  assert.equal((await db.apply()).changes, 0);
});

test("a skill deleted from its repo's main branch shows as gone while an old clone keeps it, and remove drops the row and leaves the clone", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const source = join(fixture.home, "src/tools");
  const clone = join(fixture.home, "code/tools-old/.agents/skills/deploy-notes");
  execFileSync("git", ["-C", source, "rm", "-r", "-q", ".agents/skills/deploy-notes"]);
  execFileSync("git", ["-C", source, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "drop deploy-notes"]);
  rmSync(join(fixture.home, ".prime/agent/skills/deploy-notes"));
  scan();
  const gone = db.check().items.filter(i => i.kind === "gone");
  assert.deepEqual(gone.map(i => i.kind === "gone" && i.skillId), ["git:tools/.agents/skills/deploy-notes"]);
  assert.deepEqual(db.check().items.filter(i => i.kind === "missing"), [], "the gone skill's unlinked install is part of gone, not missing");
  assert.equal((await db.apply()).changes, 0, "apply never puts back a link of a gone skill");
  assert.equal(present(join(fixture.home, ".prime/agent/skills/deploy-notes")), false);
  await db.remove({ target: "git:tools/.agents/skills/deploy-notes" });
  assert.ok(present(clone), "the old clone keeps its folder");
  scan();
  assert.deepEqual(db.check().items, [], "the old clone's folder, now with no row, is no drift either");
});

test("a long skill with a section its first part never names is a deep-section item with its file, heading, offset and commit, until the first part names it", t => {
  const { fixture, db, scan } = rig(t);
  const source = join(fixture.home, "src/tools");
  const file = join(source, ".agents/skills/long-guide/SKILL.md");
  const steps = Array.from({ length: 160 }, (_, i) => `${i + 1}. Check item ${i + 1} of the release list before you go on.`).join("\n");
  const long = (intro: string) => `---\nname: long-guide\ndescription: Use when you test the read length.\n---\n\n# long-guide\n\n${intro}\n\n## Steps\n\n${steps}\n\n## Rollback\n\nNever roll back by hand.\n`;
  const commit = (text: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    execFileSync("git", ["-C", source, "add", "-A"]);
    execFileSync("git", ["-C", source, "-c", "user.name=fixture", "-c", "user.email=fixture@example.com", "commit", "-q", "-m", "long-guide"]);
    return execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  };
  const unnamed = long("Follow the steps.");
  const sha = commit(unnamed);
  scan();
  const items = db.check().items;
  assert.deepEqual(items.map(i => i.kind), ["deep-section"], JSON.stringify(items));
  const item = items[0]!;
  if (item.kind !== "deep-section") return;
  assert.deepEqual(
    { file: item.file, copyId: item.copyId, skillId: item.skillId, owner: item.owner, sections: item.sections, commit: item.commit },
    { file, copyId: `${BOX}:${dirname(file)}`, skillId: "git:tools/.agents/skills/long-guide", owner: { kind: "owner" }, sections: [{ heading: "Rollback", offset: unnamed.indexOf("## Rollback") }], commit: sha },
  );
  assert.ok(item.sections[0]!.offset > item.readChars);
  assert.equal(db.view(IDLE).counts.drift, 1);
  assert.deepEqual(db.check().asShipped, []);
  commit(long("Follow the steps. The Rollback section at the end says how to undo a release."));
  scan();
  assert.deepEqual(db.check().items, []);
});

test("a deep section in a file kept as its upstream ships it is listed apart and is no drift", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-shipped-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = "/Users/o/src/tools/skills/deploy-notes";
  const at = "2026-11-29T00:00:00Z";
  const checkout = { root: "/Users/o/src/tools", remote: "https://example.com/o/tools.git", branch: "main", headAt: at, upstreamAt: at, behind: 0, fetchedAt: at, tracked: true, dirty: 0, unpushed: 0 };
  const deep = { ...macCopy(path), source: "repo", checkout, skillMd: `${path}/SKILL.md`, deepSections: { readChars: 6000, sections: [{ heading: "Rollback", offset: 9000 }] }, lastSha: "abc1234" };
  db.ingest(macScan("2026-11-30T00:00:00Z", [{ ...deep, asShipped: "https://example.com/deploy-notes" }]));
  assert.deepEqual(db.check().items, []);
  assert.deepEqual(db.check().asShipped.map(i => [i.file, i.upstream, i.sections[0]!.heading]), [[`${path}/SKILL.md`, "https://example.com/deploy-notes", "Rollback"]]);
  db.ingest(macScan("2026-11-30T01:00:00Z", [deep]));
  assert.deepEqual(db.check().items.map(i => i.kind === "deep-section" && [i.file, i.commit]), [[`${path}/SKILL.md`, "abc1234"]]);
  assert.deepEqual(db.check().asShipped, []);
});

test("adopting a new skill's source also adopts the links that point at it, so one adopt leaves no drift", async t => {
  const { fixture, db, scan } = rig(t);
  scan();
  const before = db.check().items.length;
  const dir = join(fixture.home, "src/tools/.agents/skills/fresh");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: fresh\ndescription: Use when you test adopt.\n---\n\n# fresh\n");
  symlinkSync(dir, join(fixture.home, ".prime/agent/skills/fresh"));
  scan();
  const unowned = db.check().items.filter(i => i.kind === "unowned");
  assert.equal(unowned.length, 2, JSON.stringify(unowned));
  const change = await db.adopt({ copyId: `${BOX}:${dir}` });
  assert.match(change.move.summary, /with 1 linked installs/);
  assert.equal(db.check().items.length, before);
  scan();
  assert.equal(db.check().items.length, before);
  assert.equal((await db.apply()).changes, 0);
});

test("a box whose scan fails keeps its last good copies and says since when", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-mac-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => db.close());
  const copy = { box: "mac", path: "/Users/o/.claude/skills/a", realPath: "/Users/o/.claude/skills/a", linkTarget: null, exists: true, name: "a", source: "user-dir", root: "/Users/o/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" };
  db.ingest({ generatedAt: "2026-11-21T03:00:00Z", finished: true, boxes: [{ box: "mac", scannedAt: "2026-11-21T03:00:00Z", ok: true }], copies: [copy], usage: {} });
  db.ingest({ generatedAt: "2026-11-21T04:00:00Z", finished: true, boxes: [{ box: "mac", scannedAt: "2026-11-21T04:00:00Z", ok: false, error: "ssh exit 255: timed out" }], copies: [], usage: {} });
  const mac = db.view(IDLE).boxes.find(b => b.box === "mac")!;
  assert.equal(mac.state, "offline");
  assert.equal(mac.since, "2026-11-21T04:00:00Z");
  assert.equal(mac.lastOkAt, "2026-11-21T03:00:00Z");
  assert.equal(mac.error, "ssh exit 255: timed out");
  assert.equal(db.view(IDLE).counts.copies, 1);
});

test("changed lines and similarity count lines added and removed", () => {
  assert.equal(changedLines("a\nb\nc\n", "a\nb\nc\n"), 0);
  assert.equal(changedLines("a\nb\nc", "a\nx\nc"), 2);
  assert.equal(similarity("a\nb\nc\nd", "a\nb\nc\ne"), 0.75);
});

test("install refuses a path outside the box's home, such as a metal path for the Mac", async t => {
  const { db } = fakeDisk(t, { run: () => [], undo: () => [] });
  await assert.rejects(db.install({ name: "deploy-notes", box: "mac", runtime: "claude", path: "/home/sieun/scratch/x/deploy-notes", mode: "copy" }), SkillsRefused);
  await assert.rejects(db.install({ name: "deploy-notes", box: "mac", runtime: "claude", path: "/Users/o/../etc/deploy-notes", mode: "copy" }), SkillsRefused);
  assert.equal(db.view(IDLE).counts.installs, 0);
});

test("an install whose step fails answers an error and keeps no row", async t => {
  const { fixture, db, scan } = rig(t);
  scan();
  writeFileSync(join(fixture.home, "blocker"), "a file where a folder would go\n");
  const installs = db.view(IDLE).counts.installs;
  await assert.rejects(db.install({ name: "deploy-notes", box: BOX, runtime: "codex", path: join(fixture.home, "blocker/deploy-notes") }), SkillsStepFailed);
  assert.equal(db.view(IDLE).counts.installs, installs);
  assert.equal(db.check().items.length, 0);
  assert.equal((await db.apply()).changes, 0);
});

test("undo of an install whose Mac step never took effect drops the row, and a failed undo answers an error", async t => {
  const failing = { value: false };
  const { db } = fakeDisk(t, {
    run: steps => steps.map(step => ({ box: step.box, path: step.path, state: "queued" as const, note: "Waits for the Mac." })),
    undo: () => [{ box: "mac", path: "/Users/o/.codex/skills/deploy-notes", state: failing.value ? "failed" as const : "undone" as const, note: failing.value ? "ssh exit 3" : null }],
  });
  const first = await db.install({ name: "deploy-notes", box: "mac", runtime: "codex", mode: "copy" });
  assert.equal(first.apply?.steps[0]?.result, "queued");
  failing.value = true;
  await assert.rejects(db.undo({ moveId: first.move.id }), SkillsStepFailed);
  assert.equal(db.moves().find(m => m.id === first.move.id)?.undoneAt, null, "a failed undo leaves the move open");
  assert.equal(db.view(IDLE).counts.installs, 1);
  failing.value = false;
  const undone = await db.undo({ moveId: first.move.id });
  assert.ok(undone.move.undoneAt);
  assert.equal(db.view(IDLE).counts.installs, 0);
});

test("an install outside every scanned root stays found after a rescan, and remove deletes its link", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const path = join(fixture.home, "elsewhere/deploy-notes");
  const installed = await db.install({ name: "deploy-notes", box: BOX, runtime: "codex", path });
  const id = installed.apply!.steps[0]!.installId;
  assert.ok(present(path));
  const row = () => db.view(IDLE).skills.flatMap(k => k.copies).find(c => c.path === path);
  assert.deepEqual(row()?.loadedBy, [], "no runtime reads a folder outside its own skill folders");
  assert.deepEqual(db.view(IDLE).skills.flatMap(k => k.installs).find(i => i.id === id)?.runtimes, []);
  scan();
  assert.deepEqual(row()?.loadedBy, [], "the scan agrees after a rescan");
  assert.equal(db.check().items.length, 0, JSON.stringify(db.check().items));
  assert.equal((await db.apply()).changes, 0);
  await db.remove({ target: id });
  assert.ok(!present(path), "remove deleted the link on disk");
  scan();
  assert.equal(db.check().items.length, 0);
});

test("remove of an install whose path is gone runs a delete that ends as done, and drops the row", async t => {
  const { fixture, db, scan, present } = rig(t);
  scan();
  const path = join(fixture.home, "elsewhere/deploy-notes");
  const installed = await db.install({ name: "deploy-notes", box: BOX, runtime: "codex", path });
  const id = installed.apply!.steps[0]!.installId;
  rmSync(path);
  scan();
  assert.deepEqual(db.check().items.map(i => i.kind), ["missing"]);
  const removed = await db.remove({ target: id });
  assert.equal(removed.apply?.steps[0]?.result, "done");
  assert.ok(!present(path));
  assert.equal(db.check().items.length, 0);
});

test("a link that prime-sync moved to a newer runtime release reads ok, and a later apply links to the newer release", async t => {
  const release = (sha: string) => `/Users/o/.local/share/sieun-pi-runtime/releases/${sha}/skills/wiki`;
  const link = { ...macCopy("/Users/o/.prime/agent/skills/wiki"), name: "wiki", root: "/Users/o/.prime/agent/skills", source: "prime-links", runtimes: ["prime"] };
  const disk = (sha: string, linked = true) => [
    macCopy("/Users/o/.claude/skills/deploy-notes"),
    { ...macCopy(release(sha)), name: "wiki", root: dirname(release(sha)), source: "sieun-pi-runtime", runtimes: [] },
    ...(linked ? [{ ...link, realPath: release(sha), linkTarget: release(sha) }] : []),
  ];
  const placed: DiskStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), "skills-db-link-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, {
    run: async (_item, steps) => (placed.push(...steps), steps.map(step => ({ box: step.box, path: step.path, state: "applied" as const, note: null }))),
    undo: async () => [],
  });
  // Its wiki skill comes from sieun-pi, whose new row belongs to the agent that holds the platform role (skills-model.ts `seedOwner`).
  db.platform = () => "ag_platform";
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.ingest(macScan("2026-11-22T00:00:00Z", disk("aaa")));
  db.ingest(macScan("2026-11-22T01:00:00Z", disk("bbb")));
  assert.equal(db.check().items.length, 0, JSON.stringify(db.check().items));
  db.ingest(macScan("2026-11-22T02:00:00Z", disk("bbb", false)));
  assert.deepEqual(db.check().items.map(i => i.kind), ["missing"]);
  await db.apply();
  assert.deepEqual(placed.map(step => step.kind === "place" ? step.from : null), [release("bbb")]);
});

test("a scan that walks more folders owns the copies it newly finds, and a later new folder is unowned again", async t => {
  const { db } = fakeDisk(t, { run: () => [], undo: () => [] });
  const clone = { ...macCopy("/Users/o/code/ws/VIR-1/.agents/skills/old-skill"), name: "old-skill", root: "/Users/o/code/ws/VIR-1/.agents/skills", source: "repo:ws/VIR-1" };
  db.ingest({ ...macScan("2026-11-22T01:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes"), clone]), coverage: 2 });
  assert.equal(db.check().items.length, 0, JSON.stringify(db.check().items));
  const later = { ...clone, path: "/Users/o/code/ws/VIR-1/.agents/skills/new-skill", realPath: "/Users/o/code/ws/VIR-1/.agents/skills/new-skill", name: "new-skill" };
  db.ingest({ ...macScan("2026-11-22T02:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes"), clone, later]), coverage: 2 });
  assert.deepEqual(db.check().items.map(i => i.kind), ["unowned"]);
});

test("a Python skill reads imported, the WRITING_SKILL reads inlined in sw threads, and a Prime duty sees what a Prime chat sees", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-sees-"));
  const fixture = writeSkillsDbFixture(join(dir, "tree"), { reviewDir: join(dir, "review"), box: BOX });
  const tool = join(fixture.home, "src/tools/.agents/skills/py-tool");
  mkdirSync(join(tool, "src/py_tool"), { recursive: true });
  writeFileSync(join(tool, "SKILL.md"), "---\nname: py-tool\ndescription: Use when a test needs a Python skill.\n---\n\n# Py tool\n");
  writeFileSync(join(tool, "pyproject.toml"), "[project]\nname = \"py-tool\"\n");
  writeFileSync(join(tool, "src/py_tool/__init__.py"), "");
  symlinkSync(tool, join(fixture.home, ".prime/agent/skills/py-tool"));
  const brief = join(dir, "chat-brief.ts");
  writeFileSync(brief, 'export const WRITING_SKILL = "board-rules";\n');
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: fixture.home, piHostPrompt: brief }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scanner = fixtureScanner(fixture, REPO);
  execFileSync(scanner.command, scanner.args, { cwd: scanner.cwd, env: { ...process.env, ...scanner.env }, stdio: "ignore" });
  db.ingest(JSON.parse(readFileSync(fixture.inventory, "utf8")));
  const sight = (name: string) => Object.fromEntries(db.view(IDLE).skills.find(k => k.name === name)!.sees.map(x => [x.kind, x.how]));
  assert.equal(sight("py-tool")["prime-chat"], "imported");
  assert.equal(sight("py-tool")["prime-duty"], "imported");
  assert.equal(sight("py-tool")["sw-work"], "imported");
  assert.equal(sight("board-rules")["sw-comm"], "inlined");
  assert.equal(sight("board-rules")["prime-chat"], "listed");
  assert.equal(sight("deploy-notes")["prime-duty"], sight("deploy-notes")["prime-chat"]);
});

test("a checkout that fetched this week is judged by its own origin, and one with no fresh origin by the newest clone of its repo", () => {
  const now = Date.parse("2026-11-22T04:00:00Z");
  const clone = (box: string, headAt: string, upstream: { at: string; behind: number; fetchedAt: string } | null) => ({
    box, path: `/${box}/slack-green/.agents/skills/x`,
    checkout: { root: `/${box}/slack-green`, remote: "git@github.com:o/slack-green.git", branch: "main", headAt, upstreamAt: upstream?.at ?? null, behind: upstream?.behind ?? 0, fetchedAt: upstream?.fetchedAt ?? null, tracked: true },
  }) as unknown as FactCopy;
  const current = clone("metal", "2026-11-10T00:00:00Z", { at: "2026-11-10T00:00:00Z", behind: 0, fetchedAt: "2026-11-22T03:00:00Z" });
  const behind = clone("metal2", "2026-11-12T00:00:00Z", { at: "2026-11-21T00:00:00Z", behind: 120, fetchedAt: "2026-11-21T23:00:00Z" });
  const newer = clone("mac", "2026-11-21T00:00:00Z", { at: "2026-11-21T00:00:00Z", behind: 0, fetchedAt: "2026-11-21T00:00:00Z" });
  const unfetched = clone("mac2", "2026-06-01T00:00:00Z", { at: "2026-06-01T00:00:00Z", behind: 0, fetchedAt: "2026-06-01T00:00:00Z" });
  const detached = clone("mac3", "2026-09-02T00:00:00Z", null);
  const stale = staleCheckouts([current, behind, newer, unfetched, detached], now);
  assert.equal(stale.has(current), false, "current with its own fresh origin, though another box's clone is 11 days newer");
  assert.equal(stale.has(behind), true, "9 days behind its own origin head");
  assert.equal(stale.has(newer), false);
  assert.equal(stale.has(unfetched), true, "last fetched in June, so judged by the newest clone");
  assert.equal(stale.has(detached), true, "no upstream, so judged by the newest clone");
});

test("a name two skills share credits each thread kind's use to the copy that kind loads, so no use counts twice", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-credit-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = "2026-11-22T04:00:00Z";
  const bundled = "/home/x/.local/share/prime-agent/releases/0.9.8/skills/agent-message";
  const forked = "/home/x/src/sieun-pi/packages/pi-rlm/skills/agent-message";
  const copy = (path: string, source: string, hash: string) => ({ box: BOX, path, realPath: path, linkTarget: null, exists: true, name: "agent-message", source, root: dirname(path), runtimes: [], hash, text: "x" });
  db.ingest({
    generatedAt: at, finished: true, boxes: [{ box: BOX, scannedAt: at, ok: true }], usageCounted: true,
    copies: [copy(bundled, "prime-release", "h1"), copy(forked, "sieun-pi-package", "h2")],
    usage: { "agent-message": { uses30d: 45, sessions30d: 30, lastUse: at, byKind: { "prime-chat": { uses: 20, sessions: 10 }, "sw-work": { uses: 15, sessions: 12 }, claude: { uses: 10, sessions: 8 } } } },
  });
  const rows = db.view(IDLE).skills.filter(k => k.name === "agent-message");
  assert.equal(rows.length, 2);
  const of = (path: string) => rows.find(k => k.copies.some(c => c.path === path))!.use;
  assert.equal(of(bundled).uses, 45, "every kind loads the bundled copy, and claude, which loads neither, goes to it too");
  assert.equal(of(forked).uses, 0);
  assert.equal(rows.reduce((n, k) => n + k.use.uses, 0), 45);
});

test("a SKILL.md read that names a path credits the copy at that path, and only the rest goes by sight", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-path-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = "2026-11-22T04:00:00Z";
  const repo = (name: string) => `/home/x/src/${name}`;
  const skill = (name: string) => `${repo(name)}/.agents/skills/workflows/frontend-implementation`;
  const copy = (name: string, text: string) => ({
    box: BOX, path: skill(name), realPath: skill(name), linkTarget: null, exists: true, name: "frontend-implementation", source: `repo:${name}`, root: dirname(skill(name)),
    runtimes: ["claude", "codex"], hash: `h-${name}`, text,
    checkout: { root: repo(name), remote: `git@github.com:o/${name}.git`, branch: "main", headAt: at, upstreamAt: at, behind: 0, fetchedAt: at, tracked: true },
  });
  db.ingest({
    generatedAt: at, finished: true, usageCounted: true, boxes: [{ box: BOX, scannedAt: at, ok: true, settings: { repos: { [repo("auto-sns-agent")]: ["!../../.agents/skills/**"] } } }],
    copies: [copy("auto-sns-agent", "one guide"), copy("slack-green", "another guide")],
    usage: {
      "frontend-implementation": {
        uses30d: 12, sessions30d: 9, lastUse: at,
        byKind: { "prime-chat": { uses: 10, sessions: 7 }, "prime-job": { uses: 2, sessions: 2 } },
        byPath: [
          { box: BOX, path: `${skill("auto-sns-agent")}/SKILL.md`, kind: "prime-chat", uses: 6, sessions: 4 },
          { box: BOX, path: "~/src/auto-sns-agent/.agents/skills/workflows/frontend-implementation/SKILL.md", kind: "prime-chat", uses: 1, sessions: 1 },
          { box: BOX, path: ".agents/skills/nowhere/frontend-implementation/SKILL.md", kind: "prime-job", uses: 1, sessions: 1 },
          { box: BOX, path: `${repo("auto-sns-agent")}/.agents/skills/frontend-implementation/SKILL.md`, kind: "prime-chat", uses: 2, sessions: 1 },
        ],
      },
    },
  });
  const rows = db.view(IDLE).skills.filter(k => k.name === "frontend-implementation");
  const of = (name: string) => rows.find(k => k.id.startsWith(`git:${name}/`))!.use.uses;
  assert.equal(of("auto-sns-agent"), 9, "6 absolute and 1 ~/ reads of its path and 2 read-skill.mjs reads under its checkout, though its settings hide it");
  assert.equal(of("slack-green"), 3, "the 1 prime-chat read with no path and the 2 prime-job uses go by sight");
  assert.equal(rows.reduce((n, k) => n + k.use.uses, 0), 12);
});

test("a box whose scan fails keeps its last use counts in the totals, and its next good scan replaces them", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-usebox-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const copy = { box: BOX, path: "/home/x/.claude/skills/notes", realPath: "/home/x/.claude/skills/notes", linkTarget: null, exists: true, name: "notes", source: "user-dir", root: "/home/x/.claude/skills", runtimes: ["claude"], hash: "h1", text: "x" };
  const use = (uses: number, at: string) => ({ notes: { uses30d: uses, sessions30d: uses, lastUse: at, byKind: { claude: { uses, sessions: uses } }, byPath: [] } });
  const scan = (at: string, mac: boolean, metalUses: number, macUses: number) => db.ingest({
    generatedAt: at, finished: true, usageCounted: true, copies: [copy],
    boxes: [{ box: BOX, scannedAt: at, ok: true }, { box: "mac", scannedAt: at, ok: mac, ...(mac ? {} : { error: "ssh exit 255" }) }],
    usage: {}, usageByBox: { [BOX]: use(metalUses, at), ...(mac ? { mac: use(macUses, at) } : {}) },
  });
  const uses = () => db.view(IDLE).skills.find(k => k.name === "notes")!.use;
  scan("2026-11-22T05:00:00Z", true, 5, 3);
  assert.equal(uses().uses, 8);
  scan("2026-11-22T06:00:00Z", false, 6, 0);
  assert.equal(uses().uses, 9, "metal's new 6 plus the Mac's last 3");
  assert.equal(uses().byKind.claude?.uses, 9);
  scan("2026-11-22T07:00:00Z", true, 6, 1);
  assert.equal(uses().uses, 7);
});

test("duplicates: a pair is flagged once on the copy that is not canonical, two upstreams only get a note, and one folder per box is never extra", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-dup-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = "2026-11-22T04:00:00Z";
  const body = (topic: string, n = -1) => Array.from({ length: 40 }, (_, i) => `${i + 1}. ${topic} step ${i + 1} of ${topic}${i === n ? " changed" : ""}.`).join("\n");
  const hash = (text: string) => `h${[...text].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7)}`;
  const copy = (box: string, path: string, name: string, source: string, text: string, root?: string) => ({
    box, path, realPath: path, linkTarget: null, exists: true, name, source, root: dirname(path), runtimes: [], hash: hash(text), text, mtime: at,
    ...(root ? { checkout: { root, remote: "git@github.com:o/notes-repo.git", branch: "main", headAt: at, upstreamAt: at, behind: 0, fetchedAt: at, tracked: true } } : {}),
  });
  const bundle = "/home/x/.local/share/prime-agent/releases/0.9.8/skills/edit";
  const vendored = "/home/x/src/sieun-pi/packages/pi-rlm/skills/edit";
  const control = (name: string) => `/home/x/.codex/plugins/cache/openai/${name}/1.0/skills/${name}`;
  db.ingest({
    generatedAt: at, finished: true, usageCounted: false, usage: {},
    boxes: [{ box: BOX, scannedAt: at, ok: true }, { box: "mac", scannedAt: at, ok: true }],
    copies: [
      copy(BOX, bundle, "edit", "prime-release", body("edit")),
      copy("mac", "/Users/o/.local/share/prime-agent/releases/0.9.8/skills/edit", "edit", "prime-release", body("edit")),
      copy(BOX, vendored, "edit", "sieun-pi-package", body("edit")),
      copy(BOX, control("control-chrome"), "control-chrome", "codex-plugin", body("chrome")),
      copy(BOX, control("control-in-app-browser"), "control-in-app-browser", "codex-plugin", body("chrome", 3)),
      copy(BOX, control("control-chrome").replace("/1.0/", "/latest/"), "control-chrome", "codex-plugin", body("chrome")),
      copy("mac", "/Users/o/src/notes-repo/.agents/skills/notes", "notes", "repo:notes-repo", body("notes"), "/Users/o/src/notes-repo"),
      copy("mac", "/Users/o/code/notes-repo/.agents/skills/notes", "notes", "repo:notes-repo", body("notes"), "/Users/o/code/notes-repo"),
    ],
  });
  const view = db.view(IDLE);
  const row = (pred: (path: string) => boolean) => view.skills.find(k => k.copies.some(c => pred(c.path)))!;
  const rules = (pred: (path: string) => boolean) => row(pred).verdicts.map(v => v.rule).filter(rule => rule !== "bloated");
  assert.deepEqual(rules(p => p === bundle), [], "the upstream bundle is canonical and carries nothing");
  assert.equal(row(p => p === bundle).extraCopies.length, 0, "one Prime release folder per box is not extra");
  assert.deepEqual(rules(p => p === vendored), ["duplicate"]);
  assert.match(row(p => p === vendored).verdicts.find(v => v.rule === "duplicate")!.detail, /same text as upstream:prime-agent\/edit/);
  const browser = [...rules(p => p === control("control-chrome")), ...rules(p => p === control("control-in-app-browser"))];
  assert.deepEqual(browser, ["upstream-match", "upstream-match"], "the plugin cache's latest folder and the second plugin are notes");
  const notes = row(p => p.endsWith("/notes"));
  assert.deepEqual(notes.extraCopies.map(x => x.why), ["same-text"]);
  assert.ok(notes.verdicts.some(v => v.rule === "duplicate" && v.copyId === notes.extraCopies[0]!.copyId));
  assert.equal(view.counts.duplicated, 2, "the vendored edit and the second notes folder, not the bundle or the two plugins");
});

test("headline counts leave skills only old clones hold out and count them apart, count never used by name, and mark a skill useful when loaded, used and single", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-counts-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const at = new Date().toISOString();
  const body = (topic: string) => Array.from({ length: 20 }, (_, i) => `${i + 1}. ${topic} step ${i + 1}.`).join("\n");
  const copy = (box: string, path: string, name: string, source: string, text: string, runtimes: string[], checkout?: Record<string, unknown>) => ({
    box, path, realPath: path, linkTarget: null, exists: true, name, source, root: dirname(path), runtimes, hash: `h-${text.length}-${text.slice(0, 12)}-${name}`, text, mtime: at,
    ...(checkout ? { checkout: { remote: "git@github.com:o/tools.git", branch: "main", behind: 0, tracked: true, ...checkout } } : {}),
  });
  const fresh = { root: "/home/x/src/tools", headAt: at, upstreamAt: at, fetchedAt: at };
  const old = { root: "/Users/o/code/tools", headAt: "2026-09-01T00:00:00Z", upstreamAt: null, fetchedAt: null };
  const bundle = "/home/x/.local/share/prime-agent/releases/0.9.8/skills/edit";
  const vendored = "/home/x/src/sieun-pi/packages/pi-rlm/skills/edit";
  const use = (uses: number, kind: string) => ({ uses30d: uses, sessions30d: uses, lastUse: at, byKind: { [kind]: { uses, sessions: uses } }, byPath: [] });
  db.ingest({
    generatedAt: at, finished: true, usageCounted: true,
    boxes: [{ box: BOX, scannedAt: at, ok: true }, { box: "mac", scannedAt: at, ok: true }],
    copies: [
      copy(BOX, bundle, "edit", "prime-release", body("edit"), ["prime", "pi-host"]),
      copy(BOX, vendored, "edit", "sieun-pi-package", body("edit"), ["pi"]),
      copy(BOX, "/home/x/src/tools/.agents/skills/live-skill", "live-skill", "repo:tools", body("live"), ["claude", "codex"], fresh),
      copy("mac", "/Users/o/code/tools/.agents/skills/live-skill", "live-skill", "repo:tools", body("live, older"), ["claude", "codex"], old),
      copy("mac", "/Users/o/code/tools/.agents/skills/old-only", "old-only", "repo:tools", body("old"), ["claude", "codex"], old),
      copy(BOX, "/home/x/.claude/skills/lonely", "lonely", "user-dir", body("lonely"), ["claude"]),
      copy(BOX, "/home/x/notes/unloaded", "unloaded", "user-dir", body("unloaded"), []),
    ],
    usage: { edit: use(100, "prime-job"), "live-skill": use(5, "claude"), unloaded: use(3, "claude") },
  });
  const view = db.view(IDLE);
  const by = (pred: (path: string) => boolean) => view.skills.find(k => k.copies.some(c => pred(c.path)))!;
  const oldOnly = by(p => p.endsWith("/old-only"));
  const live = by(p => p === "/home/x/src/tools/.agents/skills/live-skill");
  assert.ok(oldOnly.verdicts.some(v => v.rule === "stale-clone") && oldOnly.verdicts.some(v => v.rule === "unused"), oldOnly.verdicts.map(v => v.rule).join(", "));
  assert.ok(live.verdicts.some(v => v.rule === "stale-clone"), "the live skill's Mac copy sits in the old clone");
  assert.equal(view.counts.oldClones, 1, "old-only has every folder in the stale checkout");
  assert.equal(view.counts.skills, 5, "edit twice, live-skill, lonely and unloaded");
  assert.equal(view.counts.outdated, 0, "a copy in an old clone is not outdated");
  assert.equal(view.counts.duplicated, 1, "the vendored edit");
  const vendoredRow = by(p => p === vendored);
  assert.equal(vendoredRow.use.uses, 0, "the bundled edit gets the use");
  assert.equal(vendoredRow.use.nameUses, 100);
  assert.ok(!vendoredRow.verdicts.some(v => v.rule === "unused"));
  assert.equal(view.counts.neverUsed, 1, "only lonely: the vendored edit's name was used, and old-only is an old clone");
  const useful = (pred: (path: string) => boolean) => by(pred).useful;
  assert.deepEqual(useful(p => p === bundle), { yes: true, why: "Loaded, used in 30 days, no second copy." });
  assert.equal(useful(p => p === "/home/x/src/tools/.agents/skills/live-skill").yes, true);
  assert.deepEqual(useful(p => p === vendored), { yes: false, why: "It has a second copy." });
  assert.deepEqual(useful(p => p.endsWith("/lonely")), { yes: false, why: "No session used its name in 30 days." });
  assert.deepEqual(useful(p => p.endsWith("/unloaded")), { yes: false, why: "No runtime reads a folder that holds it." });
  assert.deepEqual(oldOnly.useful, { yes: false, why: "Only old clones hold it." });
  assert.equal(view.counts.useful, 2);
  assert.equal(view.usefulDefinition, USEFUL_DEFINITION);
  const round = fromWire({ ...toWire(view), scan: IDLE });
  assert.deepEqual(round.skills.map(k => k.useful), view.skills.map(k => k.useful), "the wire leaves useful out and the page computes the same");
  assert.ok(!JSON.stringify(toWire(view).skills).includes('"useful"'));
});

test("the review runs a skills DB delete of a path that is gone as a no-op, and undoes a step that failed as nothing to put back", async t => {
  const { fixture, review } = rig(t);
  const steps = review.diskSteps(fixture.setName);
  const gone = await steps.run("sw:mv_gone", [{ kind: "delete", box: BOX, path: join(fixture.home, ".claude/skills/never-there"), name: "never-there" }]);
  assert.equal(gone[0]!.state, "applied");
  assert.equal((await steps.undo("sw:mv_gone"))[0]!.state, "undone");
  writeFileSync(join(fixture.home, "blocker"), "x\n");
  const failed = await steps.run("sw:mv_fail", [{ kind: "place", box: BOX, path: join(fixture.home, "blocker/x"), name: "x", mode: "link", from: "/nowhere" }]);
  assert.equal(failed[0]!.state, "failed");
  assert.equal((await steps.undo("sw:mv_fail"))[0]!.state, "undone");
  assert.equal((await review.report(fixture.setName)).items.filter(item => item.id.startsWith("sw:")).length, 0, "the review list hides skills DB items");
});

test("an inventory the DB took already writes nothing, and a write that finds chat.sqlite locked answers busy at once", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-busy-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  const other = new DatabaseSync(join(dir, "chat.sqlite"));
  t.after(() => {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scan = macScan("2026-11-22T00:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes")]);
  assert.ok(db.ingest(scan));
  other.exec("BEGIN IMMEDIATE");
  const began = performance.now();
  assert.ok(db.ingest(scan), "the same inventory again needs no write lock");
  assert.throws(() => db.ingest(macScan("2026-11-22T01:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes")])), SkillsRefused);
  assert.ok(performance.now() - began < 1000, "the serving connection does not wait for the lock");
  other.exec("ROLLBACK");
  assert.ok(db.ingest(macScan("2026-11-22T01:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes")])));
});

test("an ingest whose rows a route changed while it planned plans again, so the route's change stays and the scan still lands", t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-replan-"));
  const file = join(dir, "chat.sqlite");
  const db = new SkillsDb({ file, box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  const other = new DatabaseSync(file);
  t.after(() => {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const copy = macCopy("/Users/o/.claude/skills/deploy-notes");
  db.ingest(macScan("2026-11-22T00:00:00Z", [copy]));
  const skill = db.view(IDLE).skills[0]!;
  other.prepare(
    "INSERT INTO skill_installs (id, skill_id, box, path, mode, target, runtimes, agent, applied_hash, source_hash, pending) VALUES ('inst_q', ?, 'mac', '/Users/o/.codex/skills/deploy-notes', 'copy', ?, '[\"codex\"]', NULL, NULL, NULL, 'mv_q')",
  ).run(skill.id, copy.path);
  const ingest = db as unknown as { planIngest: (facts: unknown) => unknown };
  const planIngest = ingest.planIngest.bind(db);
  let plans = 0;
  ingest.planIngest = facts => {
    const plan = planIngest(facts);
    // A route's change after the plan read the rows, as a change made while the worker plans: the queued install gets an agent.
    if (++plans === 1) other.prepare("UPDATE skill_installs SET agent = 'ag_agent-factory' WHERE id = 'inst_q'").run();
    return plan;
  };
  assert.ok(db.ingest(macScan("2026-11-22T01:00:00Z", [copy])));
  assert.equal(plans, 2, "the plan made before the change was made again");
  const row = other.prepare("SELECT agent, pending FROM skill_installs WHERE id = 'inst_q'").get();
  assert.deepEqual({ ...row }, { agent: "ag_agent-factory", pending: null }, "the route's agent stays, and the Mac's good scan cleared pending");
});

test("an ingest landed one row per transaction leaves a view that builds after each, and ends where an ingest in one transaction ends", t => {
  const { fixture, db, scan } = rig(t);
  scan();
  const raw = JSON.parse(readFileSync(fixture.inventory, "utf8"));
  const config = { file: join(dirname(fixture.root), "step.sqlite"), box: BOX, home: fixture.home, piHostPrompt: null };
  const step = new SkillsDb(config, { run: async () => [], undo: async () => [] });
  const reader = new SkillsDb(config, { run: async () => [], undo: async () => [] });
  t.after(() => {
    reader.close();
    step.close();
  });
  step.landMs = 0;
  const hooks = step as unknown as { bump: () => void };
  const bump = hooks.bump.bind(step);
  const counts: number[] = [];
  hooks.bump = () => {
    bump();
    (reader as unknown as { version: number }).version++;
    const view = reader.view(IDLE);
    assert.ok(JSON.stringify(view));
    counts.push(view.counts.copies);
  };
  assert.ok(step.ingest(raw));
  assert.ok(counts.length > 10, `the ingest landed in ${counts.length} transactions`);
  assert.ok(counts.some(n => n > 0 && n < counts.at(-1)!), "a reader saw the ingest part way");
  const kept = (view: ReturnType<SkillsDb["view"]>) => ({ ...view, seededAt: null });
  assert.deepEqual(kept(step.view(IDLE)), kept(db.view(IDLE)));
});

test("each skills change made while another connection holds chat.sqlite's write lock waits it out off the event loop and succeeds", async t => {
  const { fixture, db, scan } = rig(t);
  scan();
  const file = join(dirname(fixture.root), "chat.sqlite");
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  // Each try that finds the lock held, with the timer tick count at that moment. The lock goes free on that event, never on a wall clock.
  const tries: number[] = [];
  let ticks = 0;
  const tx = db["tx"].bind(db);
  db["tx"] = ((fn: () => unknown, name?: string) => {
    try {
      return tx(fn, name);
    } catch (error) {
      if (error instanceof SkillsBusy && other.isTransaction) tries.push(ticks);
      throw error;
    }
  }) as typeof tx;
  /**
   * Runs one change while `other` holds the lock, as an ingest in the worker does. The lock goes free at a timer tick once the change has
   * found it held twice, so the change waited for the lock, and a tick between its tries shows the event loop stayed free while it waited.
   * Counting ticks over a fixed 300 ms hold failed at box load 400 on 12-05 ("install left the event loop free while it waited (4 ticks)").
   */
  const whileLocked = async <T>(name: string, change: () => Promise<T>): Promise<T> => {
    other.exec("BEGIN IMMEDIATE");
    tries.length = 0;
    ticks = 0;
    const tick = setInterval(() => {
      ticks++;
      if (other.isTransaction && tries.length >= 2 && ticks > tries[0]!) other.exec("ROLLBACK");
    }, 20);
    try {
      const out = await change();
      assert.ok(tries.length >= 2, `${name} found the lock held and tried again (${tries.length} tries)`);
      assert.ok(tries.every((at, i) => i === 0 || at > tries[i - 1]!), `${name} left the event loop free between its tries (ticks ${tries.join(", ")})`);
      return out;
    } finally {
      clearInterval(tick);
      if (other.isTransaction) other.exec("ROLLBACK");
    }
  };
  const view = db.view(IDLE);
  const installed = await whileLocked("install", () => db.install({ name: "deploy-notes", box: BOX, runtime: "codex" }));
  assert.equal(installed.apply?.changes, 1);
  const codex = db.view(IDLE).skills.find(s => s.id === "git:tools/.agents/skills/deploy-notes")!.installs.find(i => i.path.includes(".codex"))!;
  await whileLocked("move", () => db.move({ installId: codex.id, path: join(fixture.home, ".codex/skills/deploy-notes-moved") }));
  await whileLocked("undo", () => db.undo({ moveId: installed.move.id }));
  await whileLocked("remove", () => db.remove({ target: `${BOX}:${join(fixture.home, ".claude/skills/deploy-notes-copy")}` }));
  rmSync(join(fixture.home, ".prime/agent/skills/board-rules"));
  scan();
  assert.equal((await whileLocked("apply", () => db.apply())).changes, 1);
  await whileLocked("own", () => db.own({ skillId: "git:tools/.agents/skills/big-guide", owner: "ag_agent-factory" }));
  const near = view.skills.find(s => s.name === "notes-helper")!;
  await whileLocked("merge", () => db.merge({ skillId: near.id, into: "git:tools/.agents/skills/deploy-notes" }));
  execFileSync("mkdir", ["-p", join(fixture.home, ".claude/skills/fresh")]);
  writeFileSync(join(fixture.home, ".claude/skills/fresh/SKILL.md"), "---\nname: fresh\ndescription: New.\n---\n");
  scan();
  const unowned = db.check().items.find(i => i.kind === "unowned");
  assert.ok(unowned && unowned.kind === "unowned");
  await whileLocked("adopt", () => db.adopt({ copyId: unowned.copyId }));
});

test("a skills change answers busy only once the lock stayed held for its whole wait", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-db-held-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: "/home/x", piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  db.ingest(macScan("2026-11-22T00:00:00Z", [macCopy("/Users/o/.claude/skills/deploy-notes")]));
  const other = new DatabaseSync(join(dir, "chat.sqlite"));
  t.after(() => {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const skill = db.view(IDLE).skills[0]!;
  other.exec("BEGIN IMMEDIATE");
  const began = performance.now();
  await assert.rejects(db.own({ skillId: skill.id, owner: "ag_agent-factory" }), SkillsBusy);
  assert.ok(performance.now() - began >= 4500, "it waited about 5 s first");
  other.exec("ROLLBACK");
});

test("an agent's own harness skills and subagents are skills of their own, owned by that agent, beside a global entry of the same id", async t => {
  const { db } = fakeDisk(t, { run: () => [], undo: () => [] });
  const entry = (kind: string, at: string, name: string) => ({
    box: BOX, path: `harness:${kind}:${at}`, realPath: `harness:${kind}:${at}`, linkTarget: null, exists: true, name, source: `harness-${kind}`,
    root: "/home/x/.pi/agent/agents/tester/harness/harness_state.json", runtimes: ["pi-host"], hash: `h-${at}`, text: null, skillMd: `harness:${kind}:${at}`, harnessKind: kind,
  });
  const scan = (at: string, copies: unknown[]) => ({ generatedAt: at, finished: true, coverage: 2, boxes: [{ box: BOX, scannedAt: at, ok: true }], copies, usage: {} });
  const first = [entry("skill", "release_notes", "release_notes"), entry("skill", "tester/release_notes", "release_notes"), entry("subagent", "tester/pr_reviewer", "pr_reviewer")];
  db.ingest(scan("2026-11-25T01:00:00Z", first));
  const harness = db.view(IDLE).skills.filter(s => s.source.kind === "harness").map(s => [s.id, s.owner.kind === "agent" ? s.owner.id : "owner"]).sort();
  assert.deepEqual(harness, [
    ["harness:skill/release_notes", "owner"],
    ["harness:skill/tester/release_notes", "ag_tester"],
    ["harness:subagent/tester/pr_reviewer", "ag_tester"],
  ]);
  assert.equal(db.check().items.length, 0, JSON.stringify(db.check().items));
  db.ingest(scan("2026-11-25T02:00:00Z", [...first, entry("skill", "tester/triage", "triage")]));
  const items = db.check().items;
  assert.deepEqual(items.map(i => i.kind), ["unowned"]);
  const item = items[0]!;
  if (item.kind === "unowned") await db.adopt({ copyId: item.copyId });
  const triage = db.view(IDLE).skills.find(s => s.id === "harness:skill/tester/triage");
  assert.deepEqual(triage?.owner, { kind: "agent", id: "ag_tester" });
  assert.equal(db.check().items.length, 0);
});
