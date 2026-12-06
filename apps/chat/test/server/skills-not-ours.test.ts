import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SkillsDb } from "../../server/skills-db.ts";
import { listedTogether, listings, swListKind } from "../../server/skills-model.ts";
import { COMM_LISTED, listedSkills, WORK_UNLISTED } from "../../../../packages/pi-host/src/durable/skill-lists.ts";
import type { SkillScan } from "../../web/src/lib/api/shared/skills.ts";

/**
 * The rules that keep the Skills page from calling a problem what nobody of us can fix (p475, 11-30): a vendor's folder at another version,
 * a tracked copy on another branch, a vendor's dead path, and two skills of one name that no thread lists together.
 */
const BOX = "us-metal02";
const HOME = "/home/x";
const IDLE: SkillScan = { running: false, startedAt: null, endedAt: null, error: null };
const now = new Date().toISOString();
const body = (topic: string) => Array.from({ length: 30 }, (_, i) => `${i + 1}. ${topic} step ${i + 1} of ${topic}.`).join("\n");

function open(t: { after: (fn: () => void) => void }): SkillsDb {
  const dir = mkdtempSync(join(tmpdir(), "skills-not-ours-"));
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: HOME, piHostPrompt: null }, { run: async () => [], undo: async () => [] });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

const copy = (box: string, path: string, name: string, text: string, extra: Record<string, unknown> = {}) => ({
  box, path, realPath: path, linkTarget: null, exists: true, name, source: "user-dir", root: dirname(path), runtimes: [],
  hash: `h-${text.length}-${text.slice(0, 16)}-${text.slice(-16)}`, text, mtime: now, ...extra,
});
const checkout = (root: string, branch: string, behind = 0) => ({
  root, remote: "git@github.com:o/app.git", branch, tracked: true, dirty: 0, unpushed: 0, headAt: now, upstreamAt: now, fetchedAt: now, behind,
});
const rulesOf = (db: SkillsDb, id: string) => db.view(IDLE).skills.find(s => s.id === id)!.verdicts.map(v => `${v.rule}:${v.copyId ?? ""}`);

test("a package's folder at another version on another box is not outdated, and its dead path is no broken note", t => {
  const db = open(t);
  const metal = `${HOME}/.codex/skills/.system/imagegen`;
  const mac = "/Users/y/.codex/skills/.system/imagegen";
  db.ingest({
    generatedAt: now, finished: true, usageCounted: false, usage: {},
    boxes: [{ box: BOX, scannedAt: now, ok: true }, { box: "mac", scannedAt: now, ok: true }],
    copies: [
      copy(BOX, metal, "imagegen", body("imagegen 2"), { source: "codex", runtimes: ["codex"], deadRefs: ["references/api_docs.md"] }),
      copy("mac", mac, "imagegen", body("imagegen 1"), { source: "codex", runtimes: ["codex"] }),
    ],
  });
  const view = db.view(IDLE);
  const skill = view.skills.find(s => s.id === "upstream:codex-system/imagegen")!;
  assert.equal(skill.copies.length, 2);
  assert.ok((skill.copies.find(c => c.box === "mac")!.changedLines ?? 0) > 0, "the two versions do differ");
  assert.deepEqual(skill.verdicts.filter(v => v.rule === "outdated" || v.rule === "broken"), []);
  assert.equal(view.counts.outdated, 0);
});

test("a tracked copy on another branch is not outdated, also when its checkout is behind the default branch, and a runtime release's copy is", t => {
  const db = open(t);
  // A sieun-pi skill's new row belongs to the agent that holds the platform role (skills-model.ts `seedOwner`).
  db.platform = () => "ag_platform";
  const pi = (root: string, branch: string, behind = 0) => ({ ...checkout(root, branch, behind), remote: "git@github.com:o/sieun-pi.git" });
  const tracked = (box: string, root: string, branch: string, text: string, behind = 0) =>
    copy(box, `${root}/skills/board`, "board", text, { source: "repo:sieun-pi", root: `${root}/skills`, checkout: pi(root, branch, behind) });
  const runtime = "/Users/y/.local/share/sieun-pi-runtime/releases/abc123/skills/board";
  db.ingest({
    generatedAt: now, finished: true, usageCounted: false, usage: {},
    boxes: [{ box: BOX, scannedAt: now, ok: true }, { box: "mac", scannedAt: now, ok: true }],
    copies: [
      tracked(BOX, `${HOME}/src/sieun-pi`, "main", body("board")),
      tracked("mac", "/Users/y/src/sieun-pi", "ui/side", body("board on a side branch"), 2080),
      copy("mac", runtime, "board", body("board as the last runtime install had it"), { source: "sieun-pi-runtime", root: dirname(runtime) }),
    ],
  });
  assert.deepEqual(rulesOf(db, "git:sieun-pi/skills/board").filter(r => r.startsWith("outdated")), [`outdated:mac:${runtime}`]);
});

test("two skills of one name clash only where one thread can list both", t => {
  const db = open(t);
  db.ingest({
    generatedAt: now, finished: true, usageCounted: false, usage: {},
    boxes: [{ box: BOX, scannedAt: now, ok: true }],
    copies: [
      copy(BOX, `${HOME}/.claude/skills/synced/a_b/pdf`, "pdf", body("claude pdf"), { source: "claude-user", root: `${HOME}/.claude/skills`, runtimes: ["claude"] }),
      copy(BOX, `${HOME}/.codex/skills/.system/pdf`, "pdf", body("codex pdf"), { source: "codex", root: `${HOME}/.codex/skills`, runtimes: ["codex"] }),
      copy(BOX, `${HOME}/.codex/skills/notes`, "notes", body("codex notes"), { source: "codex", root: `${HOME}/.codex/skills`, runtimes: ["codex"] }),
      copy(BOX, `${HOME}/.agents/skills/notes`, "notes", body("shared notes"), { source: "user-dir", root: `${HOME}/.agents/skills`, runtimes: ["codex", "prime"] }),
    ],
  });
  const view = db.view(IDLE);
  const clash = (path: string) => view.skills.find(s => s.copies.some(c => c.path === path))!.verdicts.filter(v => v.rule === "name-clash").length;
  assert.equal(clash(`${HOME}/.claude/skills/synced/a_b/pdf`), 0, "Claude Code lists one pdf and Codex the other");
  assert.equal(clash(`${HOME}/.codex/skills/.system/pdf`), 0);
  assert.equal(clash(`${HOME}/.codex/skills/notes`), 1, "Codex lists both notes");
  assert.equal(clash(`${HOME}/.agents/skills/notes`), 1);
});

test("listings: a hidden row lists nowhere, a cwd row only in its repo, and a home listing meets every repo of its kind", () => {
  const home = listings([{ kind: "codex", how: "listed", copyId: "a" }, { kind: "claude", how: "hidden", why: "off" }]);
  const inApp = listings([{ kind: "codex", how: "cwd", repo: "app", copyId: "b" }]);
  const inOther = listings([{ kind: "codex", how: "cwd", repo: "other", copyId: "c" }]);
  assert.deepEqual(home, [{ kind: "codex", repo: null }]);
  assert.equal(listedTogether(home, inApp), true);
  assert.equal(listedTogether(inApp, inOther), false);
  assert.equal(listedTogether(inApp, []), false);
  assert.equal(listedTogether(listings([{ kind: "claude", how: "listed", copyId: "d" }]), home), false);
});

test("after a scan the server removes a folder in a clean old clone that no skill row covers", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-orphans-"));
  const steps: { kind: string; box: string; path: string }[] = [];
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: HOME, piHostPrompt: null }, {
    run: async (_item, list) => list.map(step => (steps.push(step), { box: step.box, path: step.path, state: "applied" as const, note: null })),
    undo: async () => [],
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const old = (root: string, dirty: number) => ({ root, remote: "git@github.com:o/app.git", branch: "fix/x", tracked: true, dirty, unpushed: 0, headAt: "2026-09-01T00:00:00Z", upstreamAt: null, fetchedAt: null, behind: 0 });
  const live = copy(BOX, `${HOME}/src/app/skills/keep`, "keep", body("keep"), { source: "repo:app", checkout: checkout(`${HOME}/src/app`, "main") });
  const scan = (at: string, copies: unknown[]) => db.ingest({ generatedAt: at, finished: true, usageCounted: false, usage: {}, boxes: [{ box: BOX, scannedAt: at, ok: true }], copies });
  scan("2026-11-29T00:00:00Z", [live]);
  await db.autoAct();
  const clean = copy(BOX, `${HOME}/src/wt-old/skills/dropped`, "dropped", body("dropped"), { source: "repo:app", checkout: old(`${HOME}/src/wt-old`, 0) });
  const dirty = copy(BOX, `${HOME}/src/wt-wip/skills/dropped`, "dropped", body("dropped"), { source: "repo:app", checkout: old(`${HOME}/src/wt-wip`, 2) });
  scan("2026-11-30T00:00:00Z", [live, clean, dirty]);
  assert.deepEqual(db.view(IDLE).unowned.map(c => c.path).sort(), [clean.path, dirty.path], "a folder first seen after the seed has no row");
  const change = await db.autoAct();
  assert.ok(change);
  assert.deepEqual(steps.map(s => [s.kind, s.path]), [["delete", clean.path]], "the clone with uncommitted work keeps its folder");
  assert.deepEqual(db.view(IDLE).unowned.map(c => c.path), [dirty.path]);
});

test("after a scan the server drops the row of a skill its repo's main dropped once only an old clone holds it, and leaves the clone's folder", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skills-gone-"));
  const steps: { path: string }[] = [];
  const db = new SkillsDb({ file: join(dir, "chat.sqlite"), box: BOX, home: HOME, piHostPrompt: null }, {
    run: async (_item, list) => list.map(step => (steps.push(step), { box: step.box, path: step.path, state: "applied" as const, note: null })),
    undo: async () => [],
  });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const main = (name: string) => copy(BOX, `${HOME}/src/app/skills/${name}`, name, body(name), { source: "repo:app", checkout: checkout(`${HOME}/src/app`, "main") });
  const wip = { root: `${HOME}/code/app-wip`, remote: "git@github.com:o/app.git", branch: "fix/x", tracked: true, dirty: 3, unpushed: 0, headAt: "2026-09-01T00:00:00Z", upstreamAt: null, fetchedAt: null, behind: 0 };
  const inClone = copy(BOX, `${wip.root}/skills/dropped`, "dropped", body("dropped"), { source: "repo:app", checkout: wip });
  const scan = (at: string, copies: unknown[]) => db.ingest({ generatedAt: at, finished: true, usageCounted: false, usage: {}, boxes: [{ box: BOX, scannedAt: at, ok: true }], copies });
  scan("2026-11-29T00:00:00Z", [main("keep"), main("dropped"), inClone]);
  await db.autoAct();
  const id = "git:app/skills/dropped";
  assert.ok(db.view(IDLE).skills.some(s => s.id === id));
  scan("2026-11-30T00:00:00Z", [main("keep"), inClone]);
  assert.deepEqual(db.check().items.map(i => i.kind), ["gone"]);
  const change = await db.autoAct();
  assert.match(change!.move.summary, /1 gone/);
  assert.deepEqual(steps, [], "the clone with uncommitted work keeps its folder");
  assert.equal(db.view(IDLE).skills.some(s => s.id === id), false);
  assert.deepEqual(db.check().items, []);
});

test("a box's working copies are no old clones while level with their own branch, and a second clone, a far worktree and an unfetched clone still are", t => {
  const db = open(t);
  const old = "2026-09-01T00:00:00Z";
  const k = (root: string, over: Record<string, unknown>) => ({
    root, remote: "https://github.com/o/app", branch: "feature/x", tracked: true, dirty: 0, unpushed: 0, headAt: old, upstreamAt: now, fetchedAt: now, behind: 579,
    linked: false, ownBehind: 0, ownUpstreamAt: old, ...over,
  });
  const at = (box: string, root: string, name: string, over: Record<string, unknown> = {}) =>
    copy(box, `${root}/skills/${name}`, name, body(`${name} at ${root}`), { source: "repo:app", root: `${root}/skills`, checkout: k(root, over) });
  const copies = [
    at(BOX, `${HOME}/src/app`, "keep", { branch: "main", headAt: now, behind: 0, ownUpstreamAt: now }),
    at("mac", "/Users/y/src/app", "keep"),
    at("mac", "/Users/y/code/app-second", "keep", { fetchedAt: "2026-06-01T00:00:00Z" }),
    at("mac", "/Users/y/wt/app-linked", "keep", { linked: true, mainRoot: "/Users/y/src/app" }),
    at("mac", "/Users/y/src/app-demo", "keep", { linked: true, mainRoot: "/Users/y/src/app", branch: "demo", ownBehind: null, ownUpstreamAt: null, dirty: 3, unpushed: 1 }),
    at("mac", "/Users/y/old/lone", "keep", { remote: "https://github.com/o/lone", fetchedAt: "2026-06-01T00:00:00Z" }),
    at(BOX, `${HOME}/src/lone`, "keep", { remote: "https://github.com/o/lone", branch: "main", headAt: now, behind: 0, ownUpstreamAt: now }),
    at("mac", "/Users/y/src/other", "pull-me", { remote: "https://github.com/o/other", branch: "main", ownBehind: 40, ownUpstreamAt: now }),
  ];
  const boxes = [{ box: BOX, scannedAt: now, ok: true }, { box: "mac", scannedAt: now, ok: true }];
  db.ingest({ generatedAt: now, finished: true, usageCounted: false, usage: {}, boxes, copies });
  // The branch gains a folder main never had, or still holds one main dropped: no row covers it.
  db.ingest({ generatedAt: now, finished: true, usageCounted: false, usage: {}, boxes, copies: [...copies, at("mac", "/Users/y/src/app", "dropped-on-main")] });
  const view = db.view(IDLE);
  const staleAt = (path: string) => [...view.skills.flatMap(s => s.copies), ...view.unowned].find(c => c.path === path)!.checkout!.stale;
  assert.equal(staleAt("/Users/y/src/app/skills/keep"), false, "level with its own branch, however far main moved on");
  assert.equal(staleAt("/Users/y/code/app-second/skills/keep"), true, "a second clone of the repo on the box");
  assert.equal(staleAt("/Users/y/wt/app-linked/skills/keep"), true, "a linked worktree in a folder of its own");
  assert.equal(staleAt("/Users/y/src/app-demo/skills/keep"), false, "a linked worktree beside its clone, on a branch nobody pushed");
  assert.equal(staleAt("/Users/y/old/lone/skills/keep"), true, "the box's one clone of a repo, last fetched in June");
  assert.equal(staleAt("/Users/y/src/other/skills/pull-me"), true, "the box's own clone, 40 commits behind its own upstream for over a week");
  assert.deepEqual(rulesOf(db, "git:app/skills/keep").filter(r => r.startsWith("outdated")), []);
  assert.deepEqual(db.check().items, [], "a tracked folder on another box's branch is no drift");
  assert.deepEqual(db.view(IDLE).unowned.map(c => c.path), [], "and the page's list of folders to adopt or remove leaves it out");
});

test("a package's new folder gets its row at the scan that first sees it, and a new folder of ours waits for an adopt", t => {
  const db = open(t);
  const plugin = (version: string, name: string) => {
    const path = `/Users/y/.claude/plugins/cache/official/vercel/${version}/skills/${name}`;
    return copy("mac", path, name, body(`${name} ${version}`), { source: "claude-plugin", root: dirname(path), runtimes: ["claude"] });
  };
  const scan = (at: string, copies: unknown[]) => db.ingest({ generatedAt: at, finished: true, usageCounted: false, usage: {}, boxes: [{ box: BOX, scannedAt: at, ok: true }, { box: "mac", scannedAt: at, ok: true }], copies });
  scan("2026-11-29T00:00:00Z", [plugin("0.50.0", "deploy")]);
  const mine = copy(BOX, `${HOME}/.claude/skills/notes`, "notes", body("notes"), { runtimes: ["claude"] });
  scan("2026-11-30T00:00:00Z", [plugin("0.50.0", "deploy"), plugin("0.56.0", "deploy"), plugin("0.56.0", "botid"), mine]);
  assert.ok(db.view(IDLE).skills.some(s => s.id === "upstream:claude-plugin:vercel@official/botid"));
  assert.deepEqual(db.check().items.map(i => [i.kind, i.kind === "unowned" && i.path]), [["unowned", mine.path]]);
});

test("a skill only a linked worktree beside the clone keeps gets no bloated, missing-path or deep-section finding, and the clone's own skill does", t => {
  const db = open(t);
  const k = (root: string, over: Record<string, unknown> = {}) => ({
    root, remote: "https://github.com/o/app", branch: "dev", tracked: true, dirty: 0, unpushed: 0, headAt: now, upstreamAt: now, fetchedAt: now, behind: 0,
    linked: false, ownBehind: 0, ownUpstreamAt: now, ...over,
  });
  const long = (box: string, root: string, name: string, over: Record<string, unknown> = {}) => {
    const path = `${root}/.claude/skills/${name}`;
    return copy(box, path, name, body(`${name} at ${root}`), {
      source: "repo:app", root: `${root}/.claude/skills`, checkout: k(root, over), skillMdBytes: 30_000, deadRefs: ["scripts/doctor.py"],
      skillMd: `${path}/SKILL.md`, deepSections: { readChars: 6000, sections: [{ heading: "Rollback", offset: 9000 }] }, lastSha: "abc1234",
    });
  };
  db.ingest({
    generatedAt: now, finished: true, usageCounted: false, usage: {},
    boxes: [{ box: BOX, scannedAt: now, ok: true }, { box: "mac", scannedAt: now, ok: true }],
    copies: [
      long(BOX, `${HOME}/src/app`, "ours-today"),
      long("mac", "/Users/y/src/app", "ours-today"),
      long("mac", "/Users/y/src/app-demo", "april-only", { linked: true, mainRoot: "/Users/y/src/app", branch: "demo", headAt: "2026-04-21T00:00:00Z", ownBehind: null, ownUpstreamAt: null }),
    ],
  });
  const view = db.view(IDLE);
  const april = view.skills.find(s => s.id === "git:app/.claude/skills/april-only")!;
  assert.equal(april.copies[0]!.checkout!.stale, false, "the worktree is a working copy, so the old-clone rule does not hide it");
  assert.deepEqual(april.verdicts.map(v => v.rule).filter(rule => rule === "bloated" || rule === "broken"), []);
  assert.deepEqual(rulesOf(db, "git:app/.claude/skills/ours-today").filter(r => /^(bloated|broken)/.test(r)).sort(), [
    `bloated:${BOX}:${HOME}/src/app/.claude/skills/ours-today`, `broken:${BOX}:${HOME}/src/app/.claude/skills/ours-today`,
  ]);
  assert.deepEqual(db.check().items.map(i => [i.kind, i.kind === "deep-section" && i.name]), [["deep-section", "ours-today"]]);
  assert.equal(view.counts.bloated, 1);
});

test("the seen-by rows of sw factory threads follow pi-host's two skill lists", t => {
  const db = open(t);
  const names = [...new Set([...COMM_LISTED, ...WORK_UNLISTED, "why", "edit"])];
  const imports = new Set(["edit", "goal", "agent-message"]);
  db.ingest({
    generatedAt: now, finished: true, usageCounted: false, usage: {}, boxes: [{ box: BOX, scannedAt: now, ok: true }],
    copies: names.map(name => {
      const path = `${HOME}/.local/share/prime-agent/releases/1.0/skills/${name}`;
      return copy(BOX, path, name, body(name), { source: "prime-release", root: dirname(path), runtimes: ["prime", "pi-host"], pythonImport: imports.has(name) ? name.replace("-", "_") : null });
    }),
  });
  const view = db.view(IDLE);
  for (const name of names) {
    const sights = view.skills.find(s => s.name === name)!.sees;
    for (const kind of ["sw-comm", "sw-work", "sw-job", "sw-subagent", "sw-duty"] as const) {
      const sight = sights.find(s => s.kind === kind)!;
      const listed = listedSkills([{ name }], swListKind(kind)).length === 1;
      assert.equal(sight.how !== "hidden", listed, `${name} in ${kind}: the page says ${sight.how}, and pi-host ${listed ? "lists" : "does not list"} it`);
    }
    assert.notEqual(sights.find(s => s.kind === "prime-chat")!.how, "hidden", `${name}: a Prime chat lists every loaded skill`);
  }
  const why = (name: string, kind: string) => { const s = view.skills.find(x => x.name === name)!.sees.find(x => x.kind === kind)!; return s.how === "hidden" ? s.why : s.how; };
  assert.match(why("skill-creator", "sw-job"), /WORK_UNLISTED/);
  assert.match(why("goal", "sw-work"), /still pre-imported/);
  assert.match(why("why", "sw-comm"), /COMM_LISTED/);
  assert.equal(why("agent-message", "sw-comm"), "imported");
});
