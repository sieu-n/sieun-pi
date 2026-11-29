// The owner's design rules moved from the frontend-implementation skill into the virev-design skill and its references on 2026-11-30, and the
// Mac's branch takes that later than us-metal02's, so the duty reads whichever of those files a checkout has.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { designSkillFiles } from "../scripts/duties/staging-design-rules.ts";

test("the duty reads the frontend-implementation skill alone before the split, and the virev-design skill with its references after it", async () => {
  const repo = mkdtempSync(join(tmpdir(), "d6-skills-"));
  try {
    const workflows = join(repo, ".agents/skills/workflows");
    const list = async (): Promise<string[]> => (await designSkillFiles(repo)).map(file => relative(workflows, file));
    assert.deepEqual(await list(), ["frontend-implementation/SKILL.md"]);
    mkdirSync(join(workflows, "virev-design/references"), { recursive: true });
    writeFileSync(join(workflows, "virev-design/SKILL.md"), "rules");
    writeFileSync(join(workflows, "virev-design/references/popup-panels.md"), "ALL popup panal component MUST have same width");
    writeFileSync(join(workflows, "virev-design/references/lists.md"), "ALWAYS DO ON SCROLL");
    writeFileSync(join(workflows, "virev-design/references/components.notes.json"), "{}");
    assert.deepEqual(await list(), ["frontend-implementation/SKILL.md", "virev-design/SKILL.md", "virev-design/references/lists.md", "virev-design/references/popup-panels.md"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
