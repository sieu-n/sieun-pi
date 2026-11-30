import assert from "node:assert/strict";
import { test } from "node:test";
import { isBehind, usefulOf, type SkillCopy, type SkillEntry } from "../../../../lib/api/shared/skills.ts";
import { driftText, rowDrift } from "./model.ts";

const copy = (over: Partial<SkillCopy>): SkillCopy => ({
  id: "m:/a", box: "m", path: "/a", realPath: "/a", role: "checkout", installId: null, link: null, exists: true, hash: "h", lines: 10,
  bytes: 400, folderBytes: 400, files: 1, mtime: null, loadedBy: [], changedLines: 0, checkout: null, ...over,
});

function skill(over: Partial<SkillEntry>): SkillEntry {
  const e = {
    id: "git:app/.agents/skills/deploy", name: "deploy", description: "", owner: { kind: "owner" as const }, source: { kind: "git" as const, repo: "app", path: ".agents/skills/deploy" },
    installs: [], copies: [], size: { lines: 10, bytes: 400, ratio: 0.1 }, verdicts: [], use: { uses: 0, sessions: 0, lastUse: null, nameUses: 0, byKind: {} },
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
