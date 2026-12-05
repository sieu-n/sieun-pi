import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/*
 * open(f, 'w') truncates f before a read of f in the same statement runs. The 10-10 line emptied auto-sns-agent's package.json, and the
 * 12-05 03:55Z line emptied the shared checkout's package.json and turbo.json. The guard refuses both before the cell runs.
 */
const root = mkdtempSync(join(tmpdir(), "open-truncate-"));
const saved = { ...process.env };
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
process.env.GLOBAL_RULES_SEND_LOG = join(root, "sends.jsonl");
after(() => {
	process.env = saved;
	rmSync(root, { recursive: true, force: true });
});

const { judgeOpenTruncate } = await import("../src/open-truncate.ts");
const guard = await import("../src/guard.ts");

const refused: Record<string, string> = {
	"12-05 package.json and turbo.json": [
		"import json",
		"for f in ['package.json', 'turbo.json']:",
		"    open(f, 'w').write(json.dumps(edit_tasks(json.loads(open(f).read())), indent=2) + '\\n')",
	].join("\n"),
	"10-10 package.json": "open(f,'w').write(open(f).read().replace(a,b))",
	"mode keyword and an explicit read mode": "open(p, mode='w').write(open(p, 'r').read().upper())",
	"with header truncates before the body reads": "with open(f, 'w') as out:\n    out.write(open(f).read())",
	"read and write opens in one with header": "with open(f) as src, open(f, 'w') as out:\n    out.write(src.read())",
	"Path.open write and read_text": "p.open('w').write(p.read_text())",
	"cell with top-level await and a shell escape": "r = await bash('ls')\n!ls\nopen(f,'wb').write(open(f,'rb').read()[:10])",
};

const passed: Record<string, string> = {
	"read into a variable first": "text = open(f).read()\nopen(f, 'w').write(text.replace(a, b))",
	"two statements on one line": "text = open(f).read(); open(f, 'w').write(text)",
	"Path.write_text of read_text": "p.write_text(p.read_text().replace(a, b))",
	"different files": "open(out, 'w').write(open(src).read())",
	"with body that reads before it writes": "with open(f) as fh:\n    data = fh.read()\nopen(f, 'w').write(data)",
	"append mode": "open(f, 'a').write(open(f).read())",
	"loop that reads first": "for f in files:\n    s = open(f).read()\n    open(f, 'w').write(s)",
	"cell that does not parse": "open(f,'w').write(open(f).read(",
};

for (const [name, code] of Object.entries(refused)) {
	test(`refuses: ${name}`, async () => {
		const reason = await judgeOpenTruncate(code);
		assert.ok(reason, code);
		assert.match(reason, /truncates X before the read/);
		assert.match(reason, /Read into a variable first/);
		assert.match(reason, /edit skill/);
	});
}

for (const [name, code] of Object.entries(passed)) {
	test(`passes: ${name}`, async () => assert.equal(await judgeOpenTruncate(code), undefined, code));
}

test("the ipython tool_call guard blocks the 12-05 cell before it runs", async () => {
	const event = { type: "tool_call", toolName: "ipython", toolCallId: "t1", input: { code: refused["12-05 package.json and turbo.json"] } };
	const result = await guard.onToolCall(event as never, { cwd: root });
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /line 3 opens a file for write and reads the same file/);
});

test("the ipython tool_call guard lets the two-statement form run", async () => {
	const event = { type: "tool_call", toolName: "ipython", toolCallId: "t2", input: { code: passed["read into a variable first"] } };
	assert.equal(await guard.onToolCall(event as never, { cwd: root }), undefined);
});
