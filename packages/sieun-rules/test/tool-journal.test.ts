/**
 * A Prime session's write and edit tool calls into a shared checkout reach its write journal (tool-journal.ts, board step p604). Before
 * 12-06 only a kernel's writes did, so a write tool call showed as unowned in auto-sns-agent's whose.mjs and commit.mjs.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { JOURNAL_SESSION, onToolResult } from "../src/tool-journal.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "tool-journal-")));
process.env.GLOBAL_RULES_LOG = join(dir, "global-rules.log");
delete process.env.AGENT_WRITES_ROOT;
after(() => rmSync(dir, { recursive: true, force: true }));

function checkout(name: string, marker = true): string {
	const root = join(dir, name);
	mkdirSync(join(root, "src"), { recursive: true });
	spawnSync("git", ["init", "-q", root]);
	if (marker) writeFileSync(join(root, ".git/agent-shared-checkout"), `${root}\n`);
	return root;
}
const journal = (root: string) => {
	const folder = join(root, ".cache/agent-writes");
	if (!existsSync(folder)) return [];
	return readdirSync(folder).flatMap(day => readdirSync(join(folder, day)).flatMap(name =>
		readFileSync(join(folder, day, name), "utf8").trim().split("\n").filter(Boolean).map(line => ({ file: name, ...JSON.parse(line) }))));
};
const blob = (path: string) => spawnSync("git", ["hash-object", path], { encoding: "utf8" }).stdout.trim();
const primeCtx = (cwd: string, id: string) => ({ cwd, sessionManager: { getSessionId: () => id } });

test("a write and an edit tool call into a shared checkout each append one record with the blob after the call, under the Prime session's id", async () => {
	const root = checkout("prime");
	writeFileSync(join(root, "src/a.ts"), "export const a = 1;\n");
	await onToolResult({ toolName: "write", toolCallId: "call-1", input: { path: "src/a.ts", content: "x" }, isError: false }, primeCtx(root, "01a2-prime"));
	writeFileSync(join(root, "src/b.ts"), "export const b = 2;\n");
	await onToolResult({ toolName: "edit", toolCallId: "call-2", input: { path: join(root, "src/b.ts") }, isError: false }, primeCtx(dir, "01a2-prime"));
	const records = journal(root).map(({ ts, ...rest }) => (assert.equal(typeof ts, "number"), rest));
	assert.deepEqual(records, [
		{ file: "01a2-prime.jsonl", session_id: "01a2-prime", path: "src/a.ts", tool: "write", blob: blob(join(root, "src/a.ts")), tool_use_id: "call-1" },
		{ file: "01a2-prime.jsonl", session_id: "01a2-prime", path: "src/b.ts", tool: "edit", blob: blob(join(root, "src/b.ts")), tool_use_id: "call-2" },
	]);
});

test("pi-host's kernel session in the ctx wins over the pi session id", async () => {
	const root = checkout("pihost");
	writeFileSync(join(root, "src/a.ts"), "1\n");
	await onToolResult({ toolName: "write", toolCallId: "c", input: { file_path: "src/a.ts" } }, { ...primeCtx(root, "thread-0"), [JOURNAL_SESSION]: "thread" });
	assert.deepEqual(journal(root).map(r => [r.file, r.session_id]), [["thread.jsonl", "thread"]]);
});

test("a failed call, a read, a file outside every shared checkout and a file under .git leave no record", async () => {
	const root = checkout("none");
	const plain = checkout("plain", false);
	writeFileSync(join(root, "src/a.ts"), "1\n");
	writeFileSync(join(plain, "src/a.ts"), "1\n");
	await onToolResult({ toolName: "edit", toolCallId: "c1", input: { path: "src/a.ts" }, isError: true }, primeCtx(root, "s"));
	await onToolResult({ toolName: "read", toolCallId: "c2", input: { path: "src/a.ts" } }, primeCtx(root, "s"));
	await onToolResult({ toolName: "write", toolCallId: "c3", input: { path: "src/a.ts" } }, primeCtx(plain, "s"));
	await onToolResult({ toolName: "write", toolCallId: "c4", input: { path: ".git/info/exclude" } }, primeCtx(root, "s"));
	assert.deepEqual(journal(root), []);
	assert.deepEqual(journal(plain), []);
});
