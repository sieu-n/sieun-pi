import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CUSTOM_TYPE, globRegex, register, SessionRules } from "../src/core/rules.ts";
import { kernelCwd, sessionCwd } from "../src/pi/index.ts";
import { cellStart, cellSteps } from "../../sieun-rules/src/kernel-cwd.ts";

// A Prime session in a repo with .claude/rules gets the unscoped rules first in every model call, and a scoped rule once,
// appended to the result of the first tool call that reads or edits a file its paths match.
const repo = mkdtempSync(join(tmpdir(), "claude-rules-"));
test.after(() => rmSync(repo, { recursive: true, force: true }));
mkdirSync(join(repo, ".claude", "rules", "apps"), { recursive: true });
for (const dir of ["src", "tests", "apps/web/src", "x/tests"]) mkdirSync(join(repo, dir), { recursive: true });
for (const file of ["src/main.ts", "src/a.test.ts", "tests/b.py", "apps/web/src/page.svelte", "x/tests/c.py"]) writeFileSync(join(repo, file), "");
writeFileSync(join(repo, ".claude", "rules", "always.md"), "# Always\n\nALWAYS-RULE-BODY\n");
writeFileSync(join(repo, ".claude", "rules", "testing.md"), "---\npaths:\n  - '**/tests/**'\n  - '**/*.test.*'\n---\n\n# Testing\n\nTESTING-RULE-BODY\n");
writeFileSync(join(repo, ".claude", "rules", "apps", "web.md"), "---\npaths: 'apps/web/**/*.{ts,svelte}'\n---\nWEB-RULE-BODY\n");
// A home folder with no .claude/rules, so the user rules of the box that runs the tests stay out of them.
const nohome = join(repo, "nohome");
mkdirSync(nohome);

function session(branch = [], home = nohome) {
	const handlers = new Map();
	const entries = [...branch];
	const pi = {
		on: (name, handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
	};
	register(pi, { cellStart, cellSteps }, home);
	const ctx = { cwd: repo, sessionManager: { getBranch: () => entries, getSessionFile: () => null } };
	const emit = async (name, event) => {
		let result;
		for (const handler of handlers.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
		return result;
	};
	const context = async (messages) => (await emit("context", { type: "context", messages }))?.messages ?? messages;
	const cell = async (code) => {
		const content = [{ type: "text", text: "cell output" }];
		const result = await emit("tool_result", { type: "tool_result", toolName: "ipython", toolCallId: "t", input: { code }, content, isError: false });
		return (result?.content ?? content).map((part) => part.text).join("\n");
	};
	return { context, cell, emit, entries };
}

const user = { role: "user", content: [{ type: "text", text: "add a test" }], timestamp: 1 };
const textOf = (messages) => JSON.stringify(messages);

test("an unscoped rule is first in the context from the first call, and a scoped one is not", async () => {
	const s = session();
	const messages = await s.context([user]);
	assert.equal(messages[0].customType, CUSTOM_TYPE);
	assert.match(messages[0].content, /ALWAYS-RULE-BODY/);
	assert.doesNotMatch(textOf(messages), /TESTING-RULE-BODY|WEB-RULE-BODY/);
	assert.deepEqual(messages.slice(1), [user]);
});

test("a word in code that names no file in the repo loads nothing", async () => {
	const s = session();
	assert.doesNotMatch(await s.cell("bash('cd ~/elsewhere && cat tests/other.test.mjs')"), /TESTING-RULE-BODY/);
});

test("the start-up message is the same text on every call, so the cached prefix holds", async () => {
	const s = session();
	const first = await s.context([user]);
	await s.cell("open('src/a.test.ts').read()");
	const later = await s.context([user, { role: "assistant", content: [], timestamp: 2 }]);
	assert.deepEqual(later[0], first[0]);
});

test("a scoped rule loads on the first matching read, once, and never on a second match", async () => {
	const s = session();
	assert.doesNotMatch(await s.cell("print(open('src/main.ts').read())"), /TESTING-RULE-BODY/);
	const first = await s.cell("print(open('src/a.test.ts').read())");
	assert.match(first, /^cell output\n/);
	assert.match(first, /TESTING-RULE-BODY/);
	assert.doesNotMatch(first, /ALWAYS-RULE-BODY/, "an unscoped rule already in the start-up message is not appended again");
	assert.doesNotMatch(await s.cell("await edit(path='tests/b.py', old_str='a', new_str='b')"), /TESTING-RULE-BODY/);
	assert.equal(s.entries.filter((e) => e.customType === CUSTOM_TYPE).length, 1);
});

test("a cell's os.chdir and absolute paths count, and brace globs match", async () => {
	const s = session();
	const out = await s.cell(`import os\nos.chdir(${JSON.stringify(join(repo, "apps"))})\nopen('web/src/page.svelte').read()`);
	assert.match(out, /WEB-RULE-BODY/);
	assert.match(await s.cell(`open(${JSON.stringify(join(repo, "x", "tests", "c.py"))})`), /TESTING-RULE-BODY/);
	assert.ok(globRegex("apps/web/**/*.{ts,svelte}").test("apps/web/page.ts"));
	assert.ok(!globRegex("apps/web/**/*.{ts,svelte}").test("apps/web/page.js"));
	assert.ok(globRegex("**/*.test.*").test("a.test.ts"));
});

test("a user rule in ~/.claude/rules loads in any repo, with its globs read against that repo, and its unscoped rule starts every session", async () => {
	const home = join(repo, "home");
	mkdirSync(join(home, ".claude", "rules"), { recursive: true });
	writeFileSync(join(home, ".claude", "rules", "ts.md"), "---\npaths:\n  - '**/*.{ts,tsx}'\n---\nUSER-TS-RULE-BODY\n");
	writeFileSync(join(home, ".claude", "rules", "all.md"), "USER-ALWAYS-RULE-BODY\n");
	const s = session([], home);
	const messages = await s.context([user]);
	assert.match(messages[0].content, /ALWAYS-RULE-BODY[\s\S]*USER-ALWAYS-RULE-BODY/);
	assert.doesNotMatch(await s.cell("open('tests/b.py').read()"), /USER-TS-RULE-BODY/);
	const first = await s.cell("open('src/main.ts').read()");
	assert.match(first, /USER-TS-RULE-BODY/);
	assert.doesNotMatch(first, /USER-ALWAYS-RULE-BODY/);
	assert.doesNotMatch(await s.cell("open('apps/web/src/page.svelte').read()"), /USER-TS-RULE-BODY/);
	assert.ok(globRegex("**/*.{ts,tsx}").test("src/main.ts"));
});

test("a resumed session keeps a rule it already loaded, and a compaction lets it load again", async () => {
	const s = session([{ type: "custom", customType: CUSTOM_TYPE, data: { files: [join(repo, ".claude", "rules", "testing.md")] } }]);
	assert.doesNotMatch(await s.cell("open('src/a.test.ts')"), /TESTING-RULE-BODY/);
	await s.emit("session_compact", { type: "session_compact" });
	assert.match(await s.cell("open('src/a.test.ts')"), /TESTING-RULE-BODY/);
	const fresh = session([...s.entries, { type: "compaction" }]);
	assert.match(await fresh.cell("open('src/a.test.ts')"), /TESTING-RULE-BODY/);
});

test("a session started outside the repo gets the repo's unscoped rules with its first touch there", async () => {
	const handlers = new Map();
	const pi = { on: (name, handler) => handlers.set(name, handler), appendEntry: () => {} };
	register(pi, { cellStart, cellSteps }, nohome);
	const ctx = { cwd: tmpdir(), sessionManager: { getBranch: () => [] } };
	assert.equal(handlers.get("context")({ type: "context", messages: [user] }, ctx), undefined);
	const result = handlers.get("tool_result")({ toolName: "ipython", input: { code: `open(${JSON.stringify(join(repo, "src", "a.test.ts"))})` }, content: [] }, ctx);
	const text = result.content.map((p) => p.text).join("\n");
	assert.match(text, /ALWAYS-RULE-BODY/);
	assert.match(text, /TESTING-RULE-BODY/);
});

test("a session whose cwd reaches the repo through a link gets no unscoped rule twice", async () => {
	const link = `${repo}-link`;
	symlinkSync(repo, link);
	const handlers = new Map();
	register({ on: (name, handler) => handlers.set(name, handler), appendEntry: () => {} }, { cellStart, cellSteps }, nohome);
	const ctx = { cwd: link, sessionManager: { getBranch: () => [] } };
	assert.match(handlers.get("context")({ type: "context", messages: [user] }, ctx).messages[0].content, /ALWAYS-RULE-BODY/);
	const result = handlers.get("tool_result")({ toolName: "ipython", input: { code: `open(${JSON.stringify(join(repo, "src", "a.test.ts"))})` }, content: [] }, ctx);
	const text = result.content.map((part) => part.text).join("\n");
	assert.match(text, /TESTING-RULE-BODY/);
	assert.doesNotMatch(text, /ALWAYS-RULE-BODY/);
	rmSync(link);
});

test("next to sieun-rules the entry follows a cell's os.chdir with sieun-rules' kernel-cwd, and alone it reads a cell in the session cwd", async () => {
	const here = join(import.meta.dirname, "..", "src", "pi");
	const found = await kernelCwd(here);
	assert.equal(found.cellSteps, cellSteps, "the package in this repo uses sieun-rules' kernel-cwd.ts");
	const alone = mkdtempSync(join(tmpdir(), "claude-rules-alone-"));
	try {
		assert.equal(await kernelCwd(join(alone, "src", "pi")), sessionCwd);
	} finally {
		rmSync(alone, { recursive: true, force: true });
	}
	assert.deepEqual(sessionCwd.cellSteps("os.chdir('apps')\nopen('x')", "/repo"), [{ code: "os.chdir('apps')\nopen('x')", cwd: "/repo" }]);
	assert.equal(sessionCwd.cellStart({ cwd: "/repo" }), "/repo");
});

test("one instance serves many contexts when each call passes the files its own context holds", () => {
	const rules = new SessionRules({ cellStart, cellSteps }, nohome);
	const ctx = { cwd: repo };
	const read = (held) => rules.newRules("read", { path: "src/a.test.ts" }, ctx, held).map((rule) => rule.file);
	const one = new Set();
	assert.deepEqual(read(one), [join(repo, ".claude", "rules", "testing.md")]);
	assert.deepEqual(read(one), [], "the call added the file to the set it was given");
	assert.deepEqual(read(new Set()), [join(repo, ".claude", "rules", "testing.md")], "another context's set is its own");
	const picked = rules.rulesFor([join(repo, "apps/web/src/page.svelte")], ctx, new Set()).map((rule) => rule.body);
	assert.deepEqual(picked, ["WEB-RULE-BODY"], "rulesFor matches the paths the caller picked, such as only the files a call wrote");
	assert.deepEqual(rules.touched("bash", { command: "cat src/main.ts tests/nope.py" }, ctx), [join(repo, "src/main.ts")]);
});

test("with follow an edited, added or removed rule file is read again, and without it the session keeps the text it first read", () => {
	const root = mkdtempSync(join(tmpdir(), "claude-rules-follow-"));
	test.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".claude", "rules"), { recursive: true });
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "a.ts"), "");
	writeFileSync(join(root, ".claude", "rules", "always.md"), "FIRST-BODY\n");
	const once = new SessionRules({ cellStart, cellSteps }, nohome);
	const following = new SessionRules({ cellStart, cellSteps }, nohome, { follow: true });
	const first = following.startup(root);
	assert.match(once.startup(root).text, /FIRST-BODY/);
	assert.equal(following.startup(root), first, "unchanged files give the same start-up object");

	writeFileSync(join(root, ".claude", "rules", "always.md"), "SECOND-BODY, which is longer\n");
	writeFileSync(join(root, ".claude", "rules", "src.md"), "---\npaths: src/**\n---\nSRC-BODY\n");
	assert.match(once.startup(root).text, /FIRST-BODY/);
	assert.deepEqual(once.newRules("read", { path: "src/a.ts" }, { cwd: root }, new Set()), []);
	assert.match(following.startup(root).text, /SECOND-BODY/);
	assert.doesNotMatch(following.startup(root).text, /FIRST-BODY/);
	assert.deepEqual(following.newRules("read", { path: "src/a.ts" }, { cwd: root }, new Set()).map((rule) => rule.body), ["SRC-BODY"]);

	rmSync(join(root, ".claude", "rules", "always.md"));
	assert.equal(following.startup(root).text, null);
});

test("a session reloaded after a rule edit sends the start-up text its context began with, gets the edited rule once on its next touch, and a compaction starts from the files", async () => {
	const root = mkdtempSync(join(tmpdir(), "claude-rules-pin-"));
	test.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, ".claude", "rules"), { recursive: true });
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "a.ts"), "");
	writeFileSync(join(root, ".claude", "rules", "always.md"), "FIRST-BODY\n");
	writeFileSync(join(root, ".claude", "rules", "other.md"), "OTHER-BODY\n");
	const start = (branch) => {
		const handlers = new Map();
		const entries = branch;
		register({ on: (name, handler) => handlers.set(name, handler), appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) }, { cellStart, cellSteps }, nohome);
		const ctx = { cwd: root, sessionManager: { getBranch: () => entries } };
		const context = () => handlers.get("context")({ type: "context", messages: [user] }, ctx).messages;
		const read = () => (handlers.get("tool_result")({ toolName: "read", input: { path: "src/a.ts" }, content: [] }, ctx)?.content ?? []).map((part) => part.text).join("\n");
		return { context, read, compact: () => handlers.get("session_compact")({ type: "session_compact" }, ctx) };
	};
	const entries = [];
	const first = start(entries).context()[0];
	assert.match(first.content, /FIRST-BODY/);
	assert.doesNotMatch(first.content, /replaces/);

	writeFileSync(join(root, ".claude", "rules", "always.md"), "SECOND-BODY, which is longer\n");
	writeFileSync(join(root, ".claude", "rules", "added.md"), "ADDED-BODY\n");
	const reloaded = start(entries);
	assert.deepEqual(reloaded.context()[0], first, "a worker start after the edit sends message 0 as the context began, so the cached prefix holds");
	const update = reloaded.read();
	assert.match(update, /SECOND-BODY/);
	assert.match(update, /ADDED-BODY/);
	assert.match(update, /replaces/, "the edited rule says it replaces the copy at the start");
	assert.doesNotMatch(update, /OTHER-BODY/, "an unchanged rule in message 0 is not sent again");
	assert.equal(reloaded.read(), "", "the edited rule arrives once");
	assert.deepEqual(start(entries).context()[0], first, "a second reload still sends the stored text");

	reloaded.compact();
	entries.push({ type: "compaction" });
	const after = reloaded.context()[0];
	assert.match(after.content, /SECOND-BODY[\s\S]*ADDED-BODY|ADDED-BODY[\s\S]*SECOND-BODY/);
	assert.doesNotMatch(after.content, /FIRST-BODY/);
	assert.deepEqual(start(entries).context()[0], after, "the new context's text is stored as well");
});
