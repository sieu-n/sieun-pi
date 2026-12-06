import assert from "node:assert/strict";
import { test } from "node:test";
import { isBehind, usefulOf, type SkillBoxState, type SkillCopy, type SkillEntry, type SkillTreeNode } from "../../../../lib/api/shared/skills.ts";
import { driftText, folders, isBloated, rowDrift } from "./model.ts";

const copy = (over: Partial<SkillCopy>): SkillCopy => ({
  id: "m:/a", box: "m", path: "/a", realPath: "/a", role: "checkout", installId: null, link: null, exists: true, hash: "h", lines: 10,
  bytes: 400, folderBytes: 400, files: 1, mtime: null, loadedBy: [], changedLines: 0, checkout: null, ...over,
});

function skill(over: Partial<SkillEntry>): SkillEntry {
  const e = {
    id: "git:app/.agents/skills/deploy", name: "deploy", description: "", owner: { kind: "owner" as const }, source: { kind: "git" as const, repo: "app", path: ".agents/skills/deploy" },
    rules: [], installs: [], copies: [], size: { lines: 10, bytes: 400, ratio: 0.1 }, verdicts: [], use: { uses: 0, sessions: 0, lastUse: null, nameUses: 0, byKind: {} },
    preimported: false, sees: [], extraCopies: [], ...over,
  };
  return { ...e, useful: usefulOf(e) };
}

test("a folder row shows drift only for a copy the rules call behind: an outdated verdict or an old clone", () => {
  const onBranch = copy({ id: "mac:/app/deploy", changedLines: 23, checkout: { root: "/app", branch: "dev/mac", headAt: null, stale: false } });
  const otherVersion = copy({ id: "mac:/codex/deploy", changedLines: 67 });
  const handCopy = copy({ id: "m:/claude/deploy", changedLines: 5 });
  const oldClone = copy({ id: "mac:/old/deploy", changedLines: 194, checkout: { root: "/old", branch: "ui/x", headAt: null, stale: true } });
  const plain = skill({ copies: [onBranch, otherVersion] });
  assert.equal(isBehind(plain, onBranch), false);
  assert.equal(rowDrift(plain, plain.copies), null, "a branch difference and a package's other version are no drift");
  assert.equal(driftText(onBranch, false), "branch dev/mac, 23 lines apart from source");
  assert.equal(driftText(otherVersion, false), "another version, 67 lines apart from source");
  const outdated = skill({ copies: [onBranch, handCopy], verdicts: [{ rule: "outdated", action: "note", detail: "", copyId: handCopy.id, other: null }] });
  assert.equal(rowDrift(outdated, outdated.copies), "5 lines differ");
  assert.equal(driftText(handCopy, isBehind(outdated, handCopy)), "5 lines differ from source");
  const withClone = skill({ copies: [onBranch, oldClone] });
  assert.equal(rowDrift(withClone, withClone.copies), "194 lines differ");
  assert.equal(rowDrift(withClone, [copy({ id: "mac:/old/same", checkout: oldClone.checkout })]), "in an old clone");
});

test("a folder's problem line leaves out a copy in an old clone, as the headline counts do", () => {
  const stale = { root: "/h/old", branch: "x", headAt: null, stale: true };
  const liveCopy = copy({ id: "m:/h/src/app/skills/big", path: "/h/src/app/skills/big", role: "source" });
  const oldCopy = copy({ id: "m:/h/old/skills/huge", path: "/h/old/skills/huge", role: "source", checkout: stale });
  const big = skill({ id: "git:app/skills/big", copies: [liveCopy], verdicts: [{ rule: "bloated", action: "note", detail: "", copyId: liveCopy.id, other: null }] });
  const huge = skill({ id: "git:app/skills/huge", copies: [oldCopy], verdicts: [{ rule: "bloated", action: "note", detail: "", copyId: oldCopy.id, other: null }] });
  const node = (path: string, children: SkillTreeNode[] = []): SkillTreeNode => ({ name: path.split("/").at(-1)!, path, copies: 1, links: 0, loadedBy: [], children });
  const box: SkillBoxState = { box: "m", state: "ok", scannedAt: null, lastOkAt: null, since: null, seconds: null, error: null, tree: [{ ...node("/h", [node("/h/src"), node("/h/old")]), copies: 2 }] };
  const [home] = folders(box, [{ skill: big, copy: liveCopy }, { skill: huge, copy: oldCopy }]);
  assert.equal(home!.problems.bloated, 1);
  assert.deepEqual(home!.clutter.map(f => [f.node.path, f.problems.bloated]), [["/h/old", 0]]);
});

test("a size reads as a warning only for a skill the bloated rule flags", () => {
  const t = { bloatBytes: 12_000, medianLines: 80, medianBytes: 7_000, nearDuplicate: 0.8, staleCheckoutDays: 7, source: "" };
  const ours = skill({ size: { lines: 300, bytes: 13_000, ratio: 1.9 }, verdicts: [{ rule: "bloated", action: "note", detail: "", copyId: "m:/a", other: null }] });
  const vendor = skill({ id: "upstream:claude-plugin:posthog@official/debugging-experiments", source: { kind: "upstream", package: "claude-plugin:posthog@official", url: null }, size: { lines: 400, bytes: 22_000, ratio: 3.1 } });
  assert.equal(isBloated(ours, 13_000, t), true);
  assert.equal(isBloated(ours, 9_000, t), false, "a short copy of a bloated skill");
  assert.equal(isBloated(vendor, 22_000, t), false, "a package's long SKILL.md is the vendor's text");
});
