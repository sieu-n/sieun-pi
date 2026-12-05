import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

/*
 * The tool_call guards judge a cell or a call without a sync child on the worker's event loop. At 12-05 23:18:22Z worker cc9a5674f830 on
 * us-metal02 stalled 6.1 s, 35% of it in open-truncate's spawnSync of python3 under guard.ts onToolCall, while CI held 43.6 of 80 cores.
 * The sync child_process calls are wrapped before the guards load, and syncBuiltinESMExports carries the wrap into their named imports.
 */
const root = mkdtempSync(join(tmpdir(), "guard-event-loop-"));
const saved = { ...process.env };
process.env.GLOBAL_RULES_LOG = join(root, "global-rules.log");
process.env.GLOBAL_RULES_SEND_LOG = join(root, "sends.jsonl");
after(() => {
	process.env = saved;
	rmSync(root, { recursive: true, force: true });
});

const syncChildren: string[] = [];
const cp = childProcess as unknown as Record<string, (...args: unknown[]) => unknown>;
for (const name of ["spawnSync", "execFileSync", "execSync"]) {
	const real = cp[name];
	cp[name] = (...args: unknown[]) => {
		syncChildren.push(`${name} ${String(args[0])} ${Array.isArray(args[1]) ? args[1].join(" ") : ""}`);
		return real(...args);
	};
}
syncBuiltinESMExports();

const guard = await import("../src/guard.ts");
const transcriptGuard = await import("../src/transcript-guard.ts");

const PY_LOOP = ["while", "True:", "pass"].join(" ");
const SHELL_LOOP = ["while :;", "do :;", "done"].join(" ");
const cell = (code: string) => ({ type: "tool_call", toolName: "ipython", toolCallId: "t", input: { code } }) as never;

/** The result of `run`, and whether a timer queued before it fired before the result came back. */
async function judged<T>(run: () => Promise<T> | T): Promise<{ result: T; timerRan: boolean }> {
	syncChildren.length = 0;
	let timerRan = false;
	setTimeout(() => (timerRan = true), 0);
	const result = await run();
	return { result, timerRan };
}

test("an open-truncate cell is refused by an async judge, with no sync child on the event loop", async () => {
	const { result, timerRan } = await judged(() => guard.onToolCall(cell("open(f,'w').write(open(f).read().replace(a,b))"), { cwd: root }));
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /opens a file for write and reads the same file/);
	assert.deepEqual(syncChildren, []);
	assert.equal(timerRan, true, "the event loop ran a timer while the judge ran");
});

test("a cell that runs a busy loop is refused and one that only quotes it passes, with no sync child on the event loop", async () => {
	const refused = await judged(() => guard.onToolCall(cell(`r = await bash("sh -c '${SHELL_LOOP}'")`), { cwd: root }));
	assert.match(refused.result?.reason ?? "", /global-rules cpu-burner refused/);
	assert.equal(refused.timerRan, true);
	assert.deepEqual(syncChildren, []);
	const quoted = await judged(() => guard.onToolCall(cell(`print(${JSON.stringify(PY_LOOP)})`), { cwd: root }));
	assert.equal(quoted.result, undefined);
	assert.deepEqual(syncChildren, []);
});

/** The commands `cp.spawn` started while `run` ran. */
async function spawnedBy(run: () => Promise<unknown>): Promise<string[]> {
	const spawned: string[] = [];
	const realSpawn = cp.spawn;
	cp.spawn = (...args: unknown[]) => {
		spawned.push(String(args[0]));
		return realSpawn(...args);
	};
	syncBuiltinESMExports();
	try {
		await run();
	} finally {
		cp.spawn = realSpawn;
		syncBuiltinESMExports();
	}
	return spawned;
}

test("one cell that both checks read starts one judge child, and the guard still refuses it", async () => {
	let block: boolean | undefined;
	const spawned = await spawnedBy(async () => {
		block = (await guard.onToolCall(cell(`open(f,'w').write(open(f).read())\n${PY_LOOP}`), { cwd: root }))?.block;
	});
	assert.equal(block, true);
	assert.deepEqual(spawned, ["python3"]);
});

test("the transcript guard judges a bash call that names a session folder in an async child", async () => {
	const session = join(root, ".prime", "agent", "session-artifacts", "s1");
	mkdirSync(session, { recursive: true });
	let outcome: { result: unknown; timerRan: boolean } | undefined;
	const spawned = await spawnedBy(async () => {
		outcome = await judged(() =>
			transcriptGuard.onToolCall({ type: "tool_call", toolName: "bash", toolCallId: "t", input: { command: `ls ${session}` } } as never, { cwd: root, rlmSessionDir: session } as never),
		);
	});
	assert.equal(outcome?.result, undefined);
	assert.deepEqual(spawned, ["python3"]);
	assert.deepEqual(syncChildren, []);
	assert.equal(outcome?.timerRan, true);
});
