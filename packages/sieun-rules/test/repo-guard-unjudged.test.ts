import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/*
 * A repo guard that cannot load fails open (c108) and says so where someone sees it (c261): the kernel prints the warning, each
 * unjudged command is one line in the unjudged log, and the first line in an hour also tells the platform agent. From 12-04 16:59Z
 * auto-sns-agent's guard could not load, and the only trace was a stderr line in each kernel.
 */
const root = mkdtempSync(join(tmpdir(), "repo-guard-unjudged-"));
const checkout = join(root, "auto-sns-agent");
const log = join(root, "unjudged.jsonl");
const notices = join(root, "notices");
const session = "01a10000-0000-7000-8000-0000000000aa";
const saved = { ...process.env };
Object.assign(process.env, {
	GLOBAL_RULES_AUTO_SNS_AGENT: checkout,
	GLOBAL_RULES_LOG: join(root, "global-rules.log"),
	GLOBAL_RULES_SEND_LOG: join(root, "sends.jsonl"),
	GLOBAL_RULES_UNJUDGED_LOG: log,
	GLOBAL_RULES_UNJUDGED_NOTICE: join(root, "notice.sh"),
	RLM_SESSION_DIR: join(root, "session-artifacts", session),
});
writeFileSync(join(root, "notice.sh"), `#!/bin/sh\nprintf '%s\\n' "$1" >> ${notices}\n`, { mode: 0o755 });
after(() => {
	process.env = saved;
	rmSync(root, { recursive: true, force: true });
});

mkdirSync(join(checkout, "scripts/repo/agent/guards"), { recursive: true });
writeFileSync(join(checkout, "scripts/repo/agent/guards/prime.mjs"), "throw new Error('fixture: prime.mjs is broken');\n");
const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { stdio: ["ignore", "pipe", "pipe"] });
git("init", "-q");
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "a broken guard");

const { judgeKernelCheck } = await import("../src/send-check.ts");
const { unjudgedWarning, unjudgedLogPath } = await import("../src/unjudged.ts");

const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const noticeCount = () => (existsSync(notices) ? readFileSync(notices, "utf8").trim().split("\n").filter(Boolean).length : 0);
/** The notice runs detached, so wait for it to write, or for `ms` to pass when none should come. */
async function noticesAfter(ms: number, want: number): Promise<number> {
	const end = Date.now() + ms;
	while (Date.now() < end && noticeCount() < want) await new Promise((done) => setTimeout(done, 50));
	return noticeCount();
}

test("unjudgedLogPath follows GLOBAL_RULES_UNJUDGED_LOG, else sits beside GLOBAL_RULES_LOG", () => {
	assert.equal(unjudgedLogPath(), log);
	delete process.env.GLOBAL_RULES_UNJUDGED_LOG;
	try {
		assert.equal(unjudgedLogPath(), join(root, "repo-guard-unjudged.jsonl"));
	} finally {
		process.env.GLOBAL_RULES_UNJUDGED_LOG = log;
	}
});

test("a git write the kernel starts while the guard cannot load runs, warns in plain words, logs one line and sends one notice", async () => {
	const text = "git commit -m 'fixture'";
	const verdict = await judgeKernelCheck({ kind: "shell", text, cwd: checkout, repo: true });
	const [line, ...rest] = lines();
	assert.equal(rest.length, 0);
	assert.ok(line, "one line in the unjudged log");
	assert.deepEqual([line.layer, line.session, line.cwd, line.command], ["kernel", session, checkout, text]);
	assert.match(line.error, /fixture: prime\.mjs is broken/);
	assert.equal(typeof line.ts, "string");
	assert.equal(typeof line.box, "string");
	assert.deepEqual(verdict, { block: false, warning: unjudgedWarning(line.error) });
	assert.match(unjudgedWarning(line.error), /fixture: prime\.mjs is broken/);
	assert.equal(await noticesAfter(5000, 1), 1);
});

test("a second unjudged command within the hour adds a line and sends no second notice", async () => {
	const long = `git commit -m '${"x".repeat(400)}'`;
	assert.equal((await judgeKernelCheck({ kind: "shell", text: long, cwd: checkout, repo: true })).block, false);
	const all = lines();
	assert.equal(all.length, 2);
	assert.equal(all[1].command, long.slice(0, 300));
	assert.equal(await noticesAfter(1500, 2), 1);
});

test("the first unjudged command after an hour with none sends a notice again", async () => {
	writeFileSync(log, `${JSON.stringify({ ts: new Date(Date.now() - 61 * 60_000).toISOString(), box: "b", layer: "kernel", session: null, cwd: checkout, command: "old", error: "old" })}\n`);
	await judgeKernelCheck({ kind: "shell", text: "git push origin HEAD:dev/x", cwd: checkout, repo: true });
	assert.equal(lines().length, 2);
	assert.equal(await noticesAfter(5000, 2), 2);
});

test("a command the guard does not need, with repo false, is not logged", async () => {
	const before = lines().length;
	assert.deepEqual(await judgeKernelCheck({ kind: "shell", text: "ls", cwd: checkout, repo: false }), { block: false });
	assert.equal(lines().length, before);
});
