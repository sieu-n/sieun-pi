/**
 * The late rule gap of p548 (12-05): pi-host shows a `.claude/rules` file on the first call that writes a matching file in the repo, so a
 * job that writes swap-in copies under ~/scratch gets svelte.md only on the `swap-in.mjs apply` result, as job 311527 did at entry 312504.
 * ask-reads.ts counts a write to a swap-in copy as a write to its repo file and reports such a rule as late.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { lateRules, ThreadFile } from "../../scripts/duties/ask-reads.ts";

const REPO = "/home/someone/Documents/Github/auto-sns-agent";
const SWAP = "/home/someone/scratch/t-7/swap";
const rule = (file: string, globs: string): string =>
  `\n\n<harness>\n[info] Contents of ${REPO}/.claude/rules/${file} (rule from .claude/rules, loaded because this session touched a file matching ${globs}). Follow it:\n\n# Rules\n</harness>`;

test("a rule file shown after a write to a swap-in copy of a file it matches is late, and one shown on the write's own result is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-reads-late-rule-"));
  try {
    const db = new DatabaseSync(join(dir, "t.sqlite"));
    db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)");
    const add = db.prepare("INSERT INTO entries (id, conversation_id, record) VALUES (?, 7, ?)");
    const turn = (entry: number, name: string, args: Record<string, unknown>, result: string): void => {
      add.run(entry, JSON.stringify({ model: [{ role: "assistant", timestamp: entry, content: [{ type: "toolCall", id: `c${entry}`, name, arguments: args }] }] }));
      add.run(entry + 1, JSON.stringify({ model: [{ role: "toolResult", toolCallId: `c${entry}`, timestamp: entry + 1, content: [{ type: "text", text: result }] }] }));
    };
    turn(10, "ipython", { code: `bash("node scripts/repo/agent/swap-in.mjs start ${SWAP} apps/api-portal/src/lib/A.svelte")` },
      `apps/api-portal/src/lib/A.svelte new -> ${SWAP}/apps/api-portal/src/lib/A.svelte\n`);
    turn(12, "write", { path: `${SWAP}/apps/api-portal/src/lib/A.svelte`, content: "<p>x</p>" }, "Successfully wrote");
    turn(14, "ipython", { code: `bash("node scripts/repo/agent/swap-in.mjs apply ${SWAP}")` }, `moved 1 file(s) in${rule("svelte.md", "**/*.svelte, **/*.svelte.ts")}`);
    turn(16, "write", { path: `${REPO}/convex/x.ts`, content: "export {}" }, `Successfully wrote${rule("convex.md", "convex/**/*.ts")}`);
    db.close();
    const calls = ThreadFile.at(dir, "t")!.calls(7).map(call => ({ call, kind: "job" as const, who: "t:7" }));
    assert.deepEqual(lateRules(calls), [
      { who: "t:7", kind: "job", rule: `${REPO}/.claude/rules/svelte.md`, shownAt: 14, write: { entry: 12, path: "apps/api-portal/src/lib/A.svelte" } },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
