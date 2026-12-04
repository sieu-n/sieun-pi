import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

/*
 * auto-sns-agent's 021ce73e0b (12-04 16:59Z) made guards/commands.mjs import '../../../ci/import-specs.mjs'. The extension copied only
 * guards/*.mjs into .cache/repo-guard/<key>/guards/, so the import named .cache/ci/import-specs.mjs, the guard never loaded, and every
 * command ran unjudged. Each case imports its own copy of auto-sns-agent.ts, which reads GLOBAL_RULES_AUTO_SNS_AGENT once at import.
 */
const root = mkdtempSync(join(tmpdir(), "repo-guard-copy-"));
const saved = { ...process.env };
Object.assign(process.env, {
	GLOBAL_RULES_LOG: join(root, "global-rules.log"),
	GLOBAL_RULES_UNJUDGED_LOG: join(root, "unjudged.jsonl"),
	GLOBAL_RULES_UNJUDGED_NOTICE: join(root, "notice.sh"),
});
writeFileSync(join(root, "notice.sh"), `#!/bin/sh\necho notice >> ${join(root, "notices")}\n`, { mode: 0o755 });
after(() => {
	process.env = saved;
	rmSync(root, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;
const GUARDS = "scripts/repo/agent/guards";

function checkout(name: string): { dir: string; commit(files: Record<string, string | null>): void } {
	const dir = join(root, name, "auto-sns-agent");
	mkdirSync(dir, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "pipe"] });
	git("init", "-q");
	return {
		dir,
		commit(files) {
			for (const [path, text] of Object.entries(files)) {
				if (text === null) rmSync(join(dir, path), { force: true });
				else {
					mkdirSync(resolve(dir, path, ".."), { recursive: true });
					writeFileSync(join(dir, path), text);
				}
			}
			git("add", "-A");
			git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "c");
		},
	};
}

/** A guard whose commands.mjs takes its refusal text from scripts/ci/reason.mjs, outside guards/, like commands.mjs at 021ce73e0b. */
const reaching = (reason: string): Record<string, string> => ({
	[`${GUARDS}/prime.mjs`]: `import { verdict } from './commands.mjs';
export function onToolCall(event) { return verdict(event); }
export function registerRepoGuard(pi) { pi.on('tool_call', (event) => verdict(event)); }
`,
	[`${GUARDS}/commands.mjs`]: `import { REASON } from '../../../ci/reason.mjs';
export function verdict(event) { return String(event.input.command ?? event.input.code).includes('refuse me') ? { block: true, reason: REASON } : undefined; }
`,
	"scripts/ci/reason.mjs": `export const REASON = ${JSON.stringify(reason)};\n`,
});

async function load(dir: string, tag: string) {
	process.env.GLOBAL_RULES_AUTO_SNS_AGENT = dir;
	const rules = (await import(`../src/auto-sns-agent.ts?${tag}`)) as typeof import("../src/auto-sns-agent.ts");
	const handlers = new Map<string, Handler>();
	await rules.register({ on: (name: string, handler: Handler) => handlers.set(name, handler) } as never);
	const ctx = { cwd: dir, sessionManager: { getSessionId: () => "s-1", getSessionFile: () => null } };
	const call = (command: string, toolCallId = "t1") => handlers.get("tool_call")?.({ type: "tool_call", toolCallId, toolName: "bash", input: { command } }, ctx);
	return { rules, handlers, ctx, call };
}

const copies = (dir: string) => (existsSync(join(dir, ".cache/repo-guard")) ? readdirSync(join(dir, ".cache/repo-guard")).filter((n) => !n.includes(".")) : []);

test("a guard that imports a module outside guards/ by a relative path loads from the copy and refuses", async () => {
	const repo = checkout("reach");
	repo.commit(reaching("refused through ci/reason.mjs"));
	const { call, rules } = await load(repo.dir, "reach");
	assert.deepEqual(await call("refuse me"), { block: true, reason: "refused through ci/reason.mjs" });
	assert.equal(await call("ls"), undefined);
	assert.deepEqual(await rules.judgeKernelShell("refuse me", repo.dir, undefined), { block: true, reason: "refused through ci/reason.mjs" });
	assert.equal(copies(repo.dir).length, 1);
	assert.equal(existsSync(join(repo.dir, ".cache/ci")), false, "nothing lands next to .cache/repo-guard");
});

test("a new commit that changes only the reached file gets a fresh copy folder and the new rule", async () => {
	const repo = checkout("rekey");
	repo.commit(reaching("v1"));
	const { call } = await load(repo.dir, "rekey");
	assert.deepEqual(await call("refuse me"), { block: true, reason: "v1" });
	const first = copies(repo.dir);
	repo.commit({ "scripts/ci/reason.mjs": "export const REASON = 'v2';\n" });
	assert.deepEqual(await call("refuse me"), { block: true, reason: "v2" });
	const second = copies(repo.dir);
	assert.equal(second.length, 2, `copies: ${second.join(", ")}`);
	assert.ok(first.every((key) => second.includes(key)));
	repo.commit({ "README.md": "a commit that touches no guard file\n" });
	assert.deepEqual(await call("refuse me"), { block: true, reason: "v2" });
	assert.equal(copies(repo.dir).length, 2, "a commit that changes no reached file makes no copy");
});

test("a process whose first load failed registers anyway, warns, and picks up the guard after a fixing commit", async () => {
	const repo = checkout("lazy");
	repo.commit({ ...reaching("fixed"), "scripts/ci/reason.mjs": "throw new Error('fixture: reason.mjs is broken');\nexport const REASON = 'never';\n" });
	const { call, handlers, ctx } = await load(repo.dir, "lazy");
	assert.ok(handlers.has("tool_call") && handlers.has("tool_result"), `handlers: ${[...handlers.keys()].join(", ")}`);
	assert.equal(await call("refuse me", "t-broken"), undefined, "a guard that cannot load never blocks");
	const result = (await handlers.get("tool_result")!(
		{ type: "tool_result", toolCallId: "t-broken", toolName: "bash", input: { command: "refuse me" }, content: [{ type: "text", text: "out" }], isError: false },
		ctx,
	)) as { content: { type: string; text: string }[] } | undefined;
	const { unjudgedWarning } = await import("../src/unjudged.ts");
	const lines = readFileSync(process.env.GLOBAL_RULES_UNJUDGED_LOG!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const line = lines.find((l) => l.cwd === repo.dir);
	assert.ok(line, "the unjudged call is logged");
	assert.deepEqual([line.layer, line.session, line.command], ["tool_call", "s-1", "refuse me"]);
	assert.match(line.error, /reason\.mjs is broken/);
	assert.deepEqual(result?.content, [{ type: "text", text: "out" }, { type: "text", text: unjudgedWarning(line.error) }]);
	const elsewhere = { ...ctx, cwd: root };
	assert.equal(await handlers.get("tool_call")!({ type: "tool_call", toolCallId: "t-away", toolName: "bash", input: { command: "ls" } }, elsewhere), undefined);
	const away = await handlers.get("tool_result")!({ type: "tool_result", toolCallId: "t-away", toolName: "bash", input: { command: "ls" }, content: [], isError: false }, elsewhere);
	assert.equal(away, undefined, "a call away from the checkout gets no warning");
	assert.equal(readFileSync(process.env.GLOBAL_RULES_UNJUDGED_LOG!, "utf8").trim().split("\n").length, lines.length, "and no line");

	repo.commit({ "scripts/ci/reason.mjs": "export const REASON = 'fixed';\n" });
	assert.deepEqual(await call("refuse me"), { block: true, reason: "fixed" });
});
