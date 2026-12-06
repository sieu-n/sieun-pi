import assert from "node:assert/strict";
import { test } from "node:test";
import { THREAD_KINDS, usefulOf, type SkillCopy, type SkillEntry, type SkillThresholds, type SkillVerdictRow } from "../../../../lib/api/shared/skills.ts";
import { count, drift, headline, healthy, kindsText, oldClones, openedByPath, problemGroups, problemsOf, sight, sizeText, splitPath, weakDescription } from "./model.ts";

const limits: SkillThresholds = { medianBytes: 4000, medianLines: 75, bloatBytes: 12000, nearDuplicate: 0.8, staleCheckoutDays: 30, source: "test" };

const copy = (over: Partial<SkillCopy>): SkillCopy => ({
  id: "m:/a/SKILL.md", box: "m", path: "/a/SKILL.md", realPath: "/a/SKILL.md", role: "source", installId: null, link: null, exists: true, hash: "h", lines: 10,
  bytes: 400, folderBytes: 400, files: 1, mtime: null, loadedBy: ["prime"], changedLines: 0, checkout: null, ...over,
});

const verdict = (over: Partial<SkillVerdictRow>): SkillVerdictRow => ({ rule: "duplicate", action: "remove", detail: "", copyId: null, other: null, ...over });

const skill = (name: string, over: Partial<SkillEntry> = {}): SkillEntry => withUseful({
  id: `git:sieun-pi/skills/${name}`, name, description: `${name} skill`, owner: { kind: "owner" }, source: { kind: "git", repo: "sieun-pi", path: `skills/${name}` },
  rules: [], installs: [], copies: [copy({ id: `m:/${name}`, path: `/${name}` })], size: { lines: 10, bytes: 400, ratio: 0.1 }, verdicts: [],
  use: { uses: 0, sessions: 0, lastUse: null, nameUses: 0, byKind: {} }, preimported: false, sees: [], extraCopies: [], ...over,
});

function withUseful(e: Omit<SkillEntry, "useful"> & Partial<Pick<SkillEntry, "useful">>): SkillEntry {
  return { ...e, useful: usefulOf(e) };
}

test("a skill with two problems sits in both groups, each worst first", () => {
  const twoCopies = skill("two", {
    copies: [copy({ id: "m:/two" }), copy({ id: "m:/x", role: "checkout" }), copy({ id: "m:/y", role: "checkout" })],
    verdicts: [verdict({ copyId: "m:/x", other: "m:/two" }), verdict({ copyId: "m:/y", other: "m:/two" })],
    extraCopies: [{ copyId: "m:/x", keptId: "m:/home/sieun/a/b/two", why: "same-text" }, { copyId: "m:/y", keptId: "m:/home/sieun/a/b/two", why: "same-text" }],
  });
  const oneCopy = skill("one", { verdicts: [verdict({ copyId: "m:/one", other: "git:sieun-pi/skills/two", action: "merge" }), verdict({ rule: "bloated", action: "note" })], size: { lines: 900, bytes: 90000, ratio: 22.5 } });
  const bigger = skill("bigger", { verdicts: [verdict({ rule: "bloated", action: "note" })], size: { lines: 2000, bytes: 120000, ratio: 30 } });
  const groups = problemGroups([oneCopy, twoCopies, bigger], null, "");
  assert.deepEqual(groups.map(g => [g.kind, g.skills.map(s => s.name)]), [["duplicated", ["two", "one"]], ["bloated", ["bigger", "one"]]]);
  assert.deepEqual(problemsOf(oneCopy), ["duplicated", "bloated"]);
  const nameOf = (id: string) => (id === "git:sieun-pi/skills/two" ? "two" : id);
  assert.equal(headline(twoCopies, "duplicated", limits, nameOf), "2 extra copies of m:…/a/b/two");
  assert.equal(headline(oneCopy, "duplicated", limits, nameOf), "same text as two");
  assert.deepEqual(problemGroups([oneCopy, twoCopies, bigger], "bloated", "big").map(g => g.skills.map(s => s.name)), [["bigger"]]);
});

test("outdated skills order by the changed lines of their outdated copies", () => {
  const small = skill("small", { copies: [copy({ id: "a", changedLines: 3, role: "checkout" })], verdicts: [verdict({ rule: "outdated", action: "note", copyId: "a" })] });
  const large = skill("large", { copies: [copy({ id: "b", changedLines: 300, role: "checkout" })], verdicts: [verdict({ rule: "outdated", action: "note", copyId: "b" })] });
  assert.deepEqual(problemGroups([small, large], "outdated", "")[0]?.skills.map(s => s.name), ["large", "small"]);
});

test("a skill only old clones hold sits in no group and lists apart, and a verdict on an old-clone copy of a live skill counts in no group", () => {
  const stale = { root: "/Users/o/code/old", branch: "main", headAt: "2026-09-01T00:00:00Z", stale: true };
  const old = skill("old", { copies: [copy({ id: "mac:/old", path: "/old", checkout: stale })], verdicts: [verdict({ rule: "stale-clone", action: "note", copyId: "mac:/old" }), verdict({ rule: "bloated", action: "note" })] });
  const live = skill("live", {
    copies: [copy({ id: "m:/live" }), copy({ id: "mac:/old/live", role: "checkout", checkout: stale })],
    verdicts: [verdict({ rule: "stale-clone", action: "note", copyId: "mac:/old/live" }), verdict({ rule: "duplicate", copyId: "mac:/old/live", other: "m:/live" })],
  });
  assert.deepEqual(problemGroups([old, live], null, ""), []);
  assert.deepEqual(healthy([old, live], "").map(s => s.name), ["live"]);
  assert.deepEqual(oldClones([old, live], "").map(s => s.name), ["old"]);
  assert.deepEqual(old.useful, { yes: false, why: "Only old clones hold it." });
});

test("healthy skills list most used first and never used last, and only our unused ones ask for a description review", () => {
  const busy = skill("busy", { use: { uses: 900, sessions: 40, lastUse: null, nameUses: 900, byKind: {} } });
  const quiet = skill("quiet", { use: { uses: 3, sessions: 1, lastUse: null, nameUses: 3, byKind: {} } });
  const never = skill("never", { verdicts: [verdict({ rule: "unused", action: "review-description" })] });
  const plugin = skill("plugin", { verdicts: [verdict({ rule: "unused", action: "note" })] });
  assert.deepEqual(healthy([never, quiet, busy, plugin], "").map(s => s.name), ["busy", "quiet", "never", "plugin"]);
  assert.equal(weakDescription(never), true);
  assert.equal(weakDescription(plugin), false);
});

test("a copy row says its drift, its size against the median and keeps the folder name when the path is cut", () => {
  assert.deepEqual(drift(copy({ role: "checkout", changedLines: 74 })), { text: "74 lines changed", changed: true });
  assert.deepEqual(drift(copy({ role: "install", changedLines: 0 })), { text: "same as source", changed: false });
  const onBranch = copy({ role: "checkout", changedLines: 23, checkout: { root: "/r", branch: "dev/mac", headAt: null, stale: false } });
  assert.deepEqual(drift(onBranch, false), { text: "23 lines apart on dev/mac", changed: false }, "a copy on another branch is no change to bring over");
  assert.deepEqual(drift(copy({ role: "checkout", changedLines: 67 }), false), { text: "67 lines apart, another version", changed: false });
  assert.equal(drift(copy({ role: "source" })).text, "source");
  assert.deepEqual(sizeText(94583, limits), { text: "95 KB, 23.6x median", ratio: 94583 / 4000, bloated: true });
  assert.deepEqual(splitPath("/home/sieun/src/sieun-pi/skills/board"), { head: "/home/sieun/src/sieun-pi/skills/", tail: "board" });
  assert.deepEqual(sight([{ kind: "sw-comm", how: "listed", copyId: "x" }, { kind: "sw-work", how: "inlined", copyId: "x" }, { kind: "prime-job", how: "hidden", why: "settings hide it" }]), [
    "Listed for sw factory comm.",
    "Full text in the prompt of sw factory work.",
    "Hidden from Prime job, because settings hide it.",
  ]);
  const every = THREAD_KINDS.filter(k => k.startsWith("sw-") || k.startsWith("prime-"));
  assert.equal(kindsText([...every, "codex"]), "every sw factory thread, every Prime thread and Codex");
});

test("thread kinds that used a skill their prompt does not list read as opened by path", () => {
  const s = skill("gw", {
    sees: [{ kind: "claude", how: "listed", copyId: "x" }, { kind: "prime-subagent", how: "hidden", why: "settings hide it" }],
    use: { uses: 10, sessions: 5, lastUse: null, nameUses: 10, byKind: { "prime-subagent": { uses: 8, sessions: 4 }, claude: { uses: 2, sessions: 1 } } },
  });
  assert.deepEqual(openedByPath(s), ["prime-subagent"]);
});

test("counts take the singular for one", () => {
  assert.equal(count(1, "use"), "1 use");
  assert.equal(count(3825, "use"), "3,825 uses");
  assert.equal(count(1, "copy", "copies"), "1 copy");
  assert.deepEqual(drift(copy({ role: "checkout", changedLines: 1 })), { text: "1 line changed", changed: true });
});
