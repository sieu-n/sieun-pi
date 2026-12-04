import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, SHARE_ENV, threadId, Worker, workerData } from "node:worker_threads";
import type { ExtensionAPI, ToolCallEvent } from "prime-agent";
import { cellStart, cellSteps, type CellStep } from "./kernel-cwd.ts";
import { log } from "./log.ts";
import { recordUnjudged, unjudgedWarning } from "./unjudged.ts";

/*
 * auto-sns-agent's repo guard for every Prime session, whatever its cwd. The rules live in that repo's
 * scripts/repo/agent/guards/ and judge each command by where it runs (cd, git -C, the push remote's URL), so a session
 * started in /Users/sieunpark that touches the checkout gets the rules a session started there gets.
 * On 2026-10-14 at 14:40Z a job started in /Users/sieunpark pushed sieun/dev from that checkout, and no guard loaded for it.
 * GLOBAL_RULES_AUTO_SNS_AGENT moves the checkout, so a test can point it at a fixture.
 */
export const CHECKOUT = process.env.GLOBAL_RULES_AUTO_SNS_AGENT || join(homedir(), "Documents/Github/auto-sns-agent");

type Verdict = { block: true; reason: string } | undefined;
type Ctx = { cwd?: string; sessionManager?: { getSessionId(): string | null | undefined } };
interface Adapter {
	registerRepoGuard(pi: { on(name: string, handler: (event: unknown, ctx: unknown) => unknown): void }): void;
	onToolCall(event: Pick<ToolCallEvent, "toolName" | "input">, ctx: Ctx): Verdict;
}

/*
 * A worker process keeps every imported .mjs for its life, so a guard imported once stayed stale: c84c6c646e reached
 * us-metal02 at 08:46:35Z on 10-18, and sessions in the 26 workers started before it were refused named-file checks it
 * allows until about 11:00Z. Each call reads HEAD's commit id from .git (two small reads), and a new commit that changes a
 * file the guard reaches imports a copy of those blobs at <checkout>/.cache/repo-guard/<key>/, a new URL, so prime.mjs and
 * every module it imports load fresh. Only landed guard code is live: on 10-18 at 11:48Z a session's unsaved edit to the
 * shared tree's guards/git.mjs dropped the hooks-off push check for every session. guards/ sits four levels below the
 * checkout in the copy like the original, so the guards' REPO_ROOT still names the checkout.
 */
const GUARDS_PATH = "scripts/repo/agent/guards";
const AGENT_PATH = "scripts/repo/agent/";
/*
 * git runs through spawn and execFile, never execFileSync: on 11-03 at 00:10:36Z a worker creating a session sat 7.8 s in this
 * file's sync git calls, and every session on that worker waited.
 */
const git = (...args: string[]): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		execFile("/usr/bin/git", ["-C", CHECKOUT, ...args], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
			error ? reject(error) : resolve(stdout),
		);
	});

type GitObject = { name: string; id: string; type: string; body: Buffer | null } | { name: string; id: null };

/** `git cat-file --batch` or `--batch-check` for every name in one call, in order; a name git cannot find has id null. */
function catFile(mode: "--batch" | "--batch-check", names: string[]): Promise<GitObject[]> {
	return new Promise((resolve, reject) => {
		const child = spawn("/usr/bin/git", ["-C", CHECKOUT, "cat-file", mode], { stdio: ["pipe", "pipe", "pipe"] });
		const chunks: Buffer[] = [];
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
		child.on("error", reject);
		child.on("close", code => {
			if (code !== 0) return reject(new Error(`git cat-file ${mode} exited ${code}: ${stderr.trim()}`));
			const out = Buffer.concat(chunks);
			const objects: GitObject[] = [];
			let at = 0;
			for (const name of names) {
				const end = out.indexOf(10, at);
				if (end < 0) return reject(new Error(`git cat-file ${mode} stopped before ${name}`));
				const header = out.subarray(at, end).toString();
				at = end + 1;
				const [id, type, size] = header.split(" ");
				if (!/^[0-9a-f]{40,64}$/.test(id ?? "") || !type || size === undefined) {
					objects.push({ name, id: null });
					continue;
				}
				const body = mode === "--batch" ? out.subarray(at, at + Number(size)) : null;
				if (body) at += body.length + 1;
				objects.push({ name, id: id!, type, body });
			}
			resolve(objects);
		});
		child.stdin.on("error", () => undefined);
		child.stdin.end(names.map(name => `${name}\n`).join(""));
	});
}

/** HEAD's commit id, from .git/HEAD and its loose ref, else from git. */
async function headId(): Promise<string> {
	try {
		const head = readFileSync(join(CHECKOUT, ".git/HEAD"), "utf8").trim();
		return head.startsWith("ref: ") ? readFileSync(join(CHECKOUT, ".git", head.slice(5)), "utf8").trim() : head;
	} catch {
		return (await git("rev-parse", "--verify", "-q", "HEAD")).toString().trim();
	}
}

/*
 * A comment, dropped, or a string literal, kept, so an import in a comment is no import; the same reader as auto-sns-agent's
 * scripts/ci/import-specs.mjs, which blanks each comment to spaces so every offset still points into the source.
 */
const COMMENT = /('(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\/\*[\s\S]*?\*\/|(?<![:\w\\])\/\/[^\n]*/g;
const CLAUSE = String.raw`[\w$]+(?:\s*,\s*(?:\{[^{}]*\}|\*\s*as\s+[\w$]+))?|\{[^{}]*\}|\*(?:\s*as\s+[\w$]+)?`;
const IMPORT = new RegExp(
	String.raw`\b(?:import|export)\b(?:\s+type\b)?\s*(?:(?:${CLAUSE})\s*\bfrom\s*)?(['"])([^'"\n]+)\1|\bimport\s*\(\s*(['"])([^'"\n]+)\3`,
	"g",
);

/** Each relative specifier a module loads (import or export from, a bare import, an import() of a literal) with its offset in source. */
export function relativeImports(source: string): { spec: string; at: number }[] {
	const text = source.replace(COMMENT, (match, literal: string | undefined) => literal ?? match.replace(/[^\n]/g, " "));
	const out: { spec: string; at: number }[] = [];
	for (const m of text.matchAll(IMPORT)) {
		const spec = (m[2] ?? m[4])!;
		if (spec.startsWith("./") || spec.startsWith("../")) out.push({ spec, at: m.index! + m[0].length - 1 - spec.length });
	}
	return out;
}

/** The repo path a relative specifier of `from` names, its query cut, or null when it leaves the repo. */
function targetOf(from: string, spec: string): string | null {
	const path = posix.normalize(posix.join(posix.dirname(from), spec.split("?")[0]!));
	return path.startsWith("../") || path === ".." ? null : path;
}

/** Where a repo file sits in the copy: under scripts/repo/agent/ at the same depth as there, any other file under _root/. */
export function placeOf(path: string): string {
	return path.startsWith(AGENT_PATH) ? path.slice(AGENT_PATH.length) : `_root/${path}`;
}

const LOADS = /\.(?:mjs|js)$/;

/*
 * The guard files HEAD holds and every repo file they reach by a relative import, as { repo path: blob id }, plus the paths a
 * specifier named that HEAD does not hold. Until 12-04 the copy held guards/*.mjs alone, so from 16:59Z that day auto-sns-agent's
 * 021ce73e0b, whose commands.mjs imported ../../../ci/import-specs.mjs, could not load from it, and kernel git commands ran
 * unjudged. Each level of the walk is one git call.
 */
type Closure = { tree: string; files: Map<string, { id: string; body: Buffer }>; missing: Set<string> };

async function closureAt(head: string, tree: string): Promise<Closure> {
	const roots = (await git("ls-tree", "-z", tree))
		.toString()
		.split("\0")
		.map(entry => entry.split("\t"))
		.filter(([meta, name]) => meta?.split(" ")[1] === "blob" && name?.endsWith(".mjs") && !name.endsWith(".test.mjs"))
		.map(([, name]) => `${GUARDS_PATH}/${name}`);
	const files = new Map<string, { id: string; body: Buffer }>();
	const missing = new Set<string>();
	const seen = new Set(roots);
	for (let level = roots; level.length; ) {
		const next: string[] = [];
		for (const [i, object] of (await catFile("--batch", level.map(path => `${head}:${path}`))).entries()) {
			const path = level[i]!;
			if (object.id === null || object.type !== "blob" || !object.body) {
				missing.add(path);
				continue;
			}
			files.set(path, { id: object.id, body: object.body });
			if (!LOADS.test(path)) continue;
			for (const { spec } of relativeImports(object.body.toString("utf8"))) {
				const target = targetOf(path, spec);
				if (target && !seen.has(target)) {
					seen.add(target);
					next.push(target);
				}
			}
		}
		level = next;
	}
	return { tree, files, missing };
}

/** A file's bytes as HEAD holds them, with each relative specifier whose target sits elsewhere in the copy pointed at its new place. */
function placedBody(path: string, body: Buffer, files: Map<string, unknown>): Buffer {
	if (!LOADS.test(path)) return body;
	const source = body.toString("utf8");
	const place = posix.dirname(placeOf(path));
	let out = source;
	for (const { spec, at } of relativeImports(source).reverse()) {
		const target = targetOf(path, spec);
		if (!target || !files.has(target)) continue;
		const [bare, ...query] = spec.split("?");
		if (posix.normalize(posix.join(place, bare!)) === placeOf(target)) continue;
		const moved = posix.relative(place, placeOf(target));
		const respec = (moved.startsWith("../") ? moved : `./${moved}`) + (query.length ? `?${query.join("?")}` : "");
		out = out.slice(0, at) + respec + out.slice(at + spec.length);
	}
	return out === source ? body : Buffer.from(out, "utf8");
}

/** The copy's name: 16 hex of a hash of every reached path and its blob id, so a change in any reached file makes a new copy. */
function keyOf(files: Map<string, { id: string }>): string {
	const lines = [...files].map(([path, { id }]) => `${path} ${id}\n`).sort();
	return createHash("sha256").update(lines.join("")).digest("hex").slice(0, 16);
}

let snapshotting: { head: string; prime: Promise<string> } | null = null;

/** One snapshot per HEAD at a time, so concurrent events on a new commit share its git calls. */
function snapshotOnce(head: string): Promise<string> {
	if (snapshotting?.head === head) return snapshotting.prime;
	const prime = snapshot(head);
	snapshotting = { head, prime };
	prime.catch(() => {
		if (snapshotting?.prime === prime) snapshotting = null;
	});
	return prime;
}

let copies = 0;
/** The last walk: its guard tree id, every reached path's blob id, the paths it found missing and its copy's key. */
let walked: { tree: string; ids: Map<string, string>; missing: string[]; key: string } | null = null;
const primeOf = (key: string) => join(CHECKOUT, ".cache/repo-guard", key, "guards/prime.mjs");

/*
 * The copy of HEAD's guard closure at <checkout>/.cache/repo-guard/<key>/; returns its guards/prime.mjs. When HEAD moves, one
 * batch-check of the guard tree and the last walk's paths shows whether anything the guard reaches changed; only then it walks.
 */
async function snapshot(head: string): Promise<string> {
	const last = walked;
	const paths = last ? [...last.ids.keys(), ...last.missing] : [];
	const ids = await catFile("--batch-check", [`${head}:${GUARDS_PATH}`, ...paths.map(path => `${head}:${path}`)]);
	const tree = ids[0]!.id;
	if (!tree) throw new Error(`HEAD ${head.slice(0, 12)} holds no ${GUARDS_PATH}`);
	const same =
		last &&
		last.tree === tree &&
		paths.every((path, i) => (last.ids.has(path) ? ids[i + 1]!.id === last.ids.get(path) : ids[i + 1]!.id === null));
	if (same && existsSync(primeOf(last.key))) return primeOf(last.key);
	const closure = await closureAt(head, tree);
	const key = keyOf(closure.files);
	const dir = join(CHECKOUT, ".cache/repo-guard", key);
	if (!existsSync(primeOf(key))) {
		const tmp = `${dir}.${process.pid}.${threadId}.${++copies}`;
		for (const [path, { body }] of closure.files) {
			const file = join(tmp, placeOf(path));
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, placedBody(path, body, closure.files));
		}
		try {
			renameSync(tmp, dir);
		} catch {
			rmSync(tmp, { recursive: true, force: true });
		}
	}
	walked = { tree, ids: new Map([...closure.files].map(([path, { id }]) => [path, id])), missing: [...closure.missing], key };
	return primeOf(key);
}

type Handler = (event: unknown, ctx: unknown) => unknown;
type Guard = { adapter: Adapter; handlers: Map<string, Handler> };

let loaded: { head: string; prime: string; guard: Promise<Guard> } | null = null;

/** One guard version, imported and registered; a module that half ran throws here, so it never becomes the live guard. */
async function importGuard(prime: string): Promise<Guard> {
	const adapter = (await import(pathToFileURL(prime).href)) as Adapter;
	const handlers = new Map<string, Handler>();
	adapter.registerRepoGuard({ on: (name, handler) => handlers.set(name, handler) });
	return { adapter, handlers };
}

/*
 * The guard as HEAD holds it now. A version that fails to read, import or register keeps the last one that loaded.
 * A guard copy is imported once per session: under Prime's jiti a second import() of a copy whose first import threw
 * returns the half-run prime.mjs, whose imports are undefined. On 10-29 from 17:35Z auto-sns-agent's c8a05742e8 guard
 * could not load from its copy, each later commit re-imported that copy, and every tool call failed with
 * "undefined is not an object (evaluating '_log.LOG_FILE')" on both hosts.
 */
async function loadGuard(): Promise<Guard> {
	try {
		const head = await headId();
		if (loaded?.head === head) return await loaded.guard;
		const prime = await snapshotOnce(head);
		if (loaded?.head === head) return await loaded.guard;
		if (loaded?.prime === prime) {
			loaded = { ...loaded, head };
			return await loaded.guard;
		}
		const fallback = loaded?.guard;
		const guard = importGuard(prime).catch(error => fallback ?? Promise.reject(error));
		loaded = { head, prime, guard };
		return await guard;
	} catch (error) {
		if (!loaded) throw error;
		return await loaded.guard;
	}
}

/** The handlers the guard registers now, by event name. */
async function handlers(): Promise<Map<string, Handler>> {
	return (await loadGuard()).handlers;
}

const EVENTS = ["session_start", "tool_call", "tool_result"];

/*
 * Registers the repo guard's events whether or not its first load works, and each event loads HEAD's guard when it comes, so a process that started while
 * the guard could not load judges with it from the first call after a commit that loads. Until 12-04 register() asked a loaded
 * guard for its event names first, so a load error left the whole process with no handler for its life, and index.ts only logged it.
 */
export async function register(pi: Pick<ExtensionAPI, "on">): Promise<void> {
	if (!existsSync(CHECKOUT)) return;
	const target = pi as unknown as { on(name: string, handler: Handler): void };
	for (const name of EVENTS) target.on(name, (event, ctx) => judgeEvent(name, event, ctx));
	// The first load is awaited, as it was before 12-04: a test whose session_start raced a load still in flight was left with a
	// pending promise and an empty event loop once in 8 runs under node's module hooks.
	await loadGuard().catch(error => log("load", `auto-sns-agent.ts failed: ${firstLine(error)}`));
}

async function judgeEvent(name: string, event: unknown, ctx: unknown): Promise<unknown> {
	if (name === "tool_result") {
		const warned = unjudgedResult(event);
		if (warned) return warned;
	}
	const ask = offLoopAsk(name, event, ctx);
	if (ask) {
		const answer = await askWorker(ask);
		if (answer.ok) return answer.verdict;
	}
	let guard: Map<string, Handler>;
	try {
		guard = await handlers();
	} catch (error) {
		noteUnjudged(name, event, ctx, firstLine(error));
		return undefined;
	}
	const handler = guard.get(name);
	return name === "tool_call" ? judgeWhereItRuns(handler, event, ctx) : handler?.(event, ctx);
}

const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!;

/*
 * A bash or ipython call that may touch the checkout while no guard version has loaded runs, since a broken check must not make
 * agents wait (c108), but loudly: recordUnjudged logs it and tells the platform agent, and the call's result carries the warning.
 * From 16:59Z on 12-04 auto-sns-agent's 021ce73e0b guard could not load from its copy, and the only trace was a line in global-rules.log.
 */
const unjudgedCalls = new Map<string, string>();
const UNJUDGED_KEEP = 64;

function noteUnjudged(name: string, event: unknown, ctx: unknown, error: string): void {
	try {
		const call = event as { toolName?: unknown; toolCallId?: unknown; input?: { command?: unknown; code?: unknown } } | null | undefined;
		if (name !== "tool_call" || (call?.toolName !== "bash" && call?.toolName !== "ipython")) return;
		const text = call.toolName === "bash" ? call.input?.command : call.input?.code;
		if (typeof text !== "string") return;
		const c = ctx as { cwd?: string; sessionManager?: { getSessionId(): string | null } } | null | undefined;
		const read = <T>(get: () => T | undefined): T | null => {
			try {
				return get() ?? null;
			} catch {
				return null;
			}
		};
		const cwd = read(() => c!.cwd) ?? process.cwd();
		const cwds = [cwd, ...(call.toolName === "ipython" ? (read(() => cellSteps(text, cellStart(ctx))) ?? []).map(step => step.cwd) : [])];
		const inside = (path: string) => path === CHECKOUT || path.startsWith(`${CHECKOUT}/`);
		if (!cwds.some(inside) && !text.includes(CHECKOUT) && !text.includes("auto-sns-agent")) return;
		recordUnjudged({ layer: "tool_call", session: read(() => c!.sessionManager!.getSessionId()), cwd, command: text, error });
		if (typeof call.toolCallId !== "string") return;
		unjudgedCalls.set(call.toolCallId, error);
		while (unjudgedCalls.size > UNJUDGED_KEEP) unjudgedCalls.delete(unjudgedCalls.keys().next().value!);
	} catch (problem) {
		log("auto-sns-agent", `could not note an unjudged call: ${firstLine(problem)}`);
	}
}

/** The result of a call that ran unjudged, with the warning after its output, or undefined for any other call. */
function unjudgedResult(event: unknown): { content: unknown[] } | undefined {
	const result = event as { toolCallId?: unknown; content?: unknown } | null | undefined;
	const error = typeof result?.toolCallId === "string" ? unjudgedCalls.get(result.toolCallId) : undefined;
	if (error === undefined) return undefined;
	unjudgedCalls.delete(result!.toolCallId as string);
	return { content: [...(Array.isArray(result!.content) ? result!.content : []), { type: "text", text: unjudgedWarning(error) }] };
}

/*
 * The guard's bash and ipython judging runs on a worker thread. In pi-host one process hosts every session, and the guard's sync work
 * held its loop for all of them: on 11-24 at 12:41:17Z a judge held it 1313 ms, in a spawn of git log per path (403 ms), a read of the
 * never-pruned 138 MB write journal (396 ms) and a regex over it (work/pi-host-stalls/u-repo-guard/report.md). The worker loads the same
 * HEAD guard copy with this file's loadGuard and gets a plain copy of the event, the cwd of each cell part and the session's id and file,
 * which is all the guard's callerOf reads from ctx. tool_result goes there too, since the guard keeps a call's warn note in its own module
 * until that call's result. Other tools and events stay on the loop, where the guard answers them at once.
 */
type Caller = { cwd: string | null; sessionId: string | null; sessionFile: string | null };
type Ask = { name: string; event: unknown; caller: Caller; steps: CellStep[] | null };
type Answer = { ok: true; verdict: unknown } | { ok: false };
type Reply = { id: number; verdict: unknown } | { id: number; error: string };

const OFF_LOOP_EVENTS = new Set(["tool_call", "tool_result"]);
const OFF_LOOP_TOOLS = new Set(["bash", "ipython"]);
const WORKER_MARK = "sieun-rules auto-sns-agent repo guard";

/** The question for the worker, or null for an event the loop judges. A stale ctx throws on every read, as the guard's own read() expects. */
function offLoopAsk(name: string, event: unknown, ctx: unknown): Ask | null {
	const call = event as { toolName?: unknown; input?: { code?: unknown } } | null | undefined;
	if (!OFF_LOOP_EVENTS.has(name) || typeof call?.toolName !== "string" || !OFF_LOOP_TOOLS.has(call.toolName)) return null;
	const c = ctx as { cwd?: string; sessionManager?: { getSessionId(): string | null; getSessionFile(): string | null } };
	const read = <T>(get: () => T | undefined): T | null => {
		try {
			return get() ?? null;
		} catch {
			return null;
		}
	};
	const caller = { cwd: read(() => c.cwd), sessionId: read(() => c.sessionManager!.getSessionId()), sessionFile: read(() => c.sessionManager!.getSessionFile()) };
	const split = name === "tool_call" && call.toolName === "ipython" && typeof call.input?.code === "string" && !!ctx && typeof ctx === "object";
	return { name, event, caller, steps: split ? cellSteps(call.input!.code as string, cellStart(ctx)) : null };
}

/** The worker's half: the same judging as judgeWhereItRuns, with ctx rebuilt from the caller. */
async function judgeAsk({ name, event, caller, steps }: Ask): Promise<unknown> {
	const handler = (await handlers()).get(name);
	if (!handler) return undefined;
	const ctxAt = (cwd: string | null) => ({ cwd: cwd ?? undefined, sessionManager: { getSessionId: () => caller.sessionId, getSessionFile: () => caller.sessionFile } });
	if (!steps) return handler(event, ctxAt(caller.cwd));
	const call = event as { input: Record<string, unknown> };
	for (const step of steps) {
		const verdict = (await handler({ ...call, input: { ...call.input, code: step.code } }, ctxAt(step.cwd))) as { block?: boolean } | undefined;
		if (verdict?.block) return verdict;
	}
	return undefined;
}

if (!isMainThread && workerData === WORKER_MARK && parentPort) {
	const port = parentPort;
	port.on("message", async ({ id, ask }: { id: number; ask: Ask }) => {
		let reply: Reply;
		try {
			reply = { id, verdict: await judgeAsk(ask) };
		} catch (error) {
			reply = { id, error: error instanceof Error ? error.message : String(error) };
		}
		port.postMessage(reply);
	});
}

type Waiter = (reply: Reply | { error: string }) => void;
let worker: Worker | undefined;
/** Set when the worker failed before its first answer, so this runtime cannot run it and every call stays on the loop. */
let noWorker = false;
let answered = false;
let nextId = 0;
const waiting = new Map<number, Waiter>();

function failAll(error: string): void {
	worker = undefined;
	if (!answered) noWorker = true;
	log("auto-sns-agent", `the repo guard's worker failed (${error}), so ${noWorker ? "every call in this process" : "its waiting calls"} will be judged on the loop`);
	for (const waiter of waiting.values()) waiter({ error });
	waiting.clear();
}

function started(): Worker {
	if (worker) return worker;
	const fresh = new Worker(new URL(import.meta.url), { workerData: WORKER_MARK, env: SHARE_ENV });
	fresh.unref();
	fresh.on("message", (reply: Reply) => {
		answered = true;
		const waiter = waiting.get(reply.id);
		waiting.delete(reply.id);
		if (!waiting.size) fresh.unref();
		waiter?.(reply);
	});
	fresh.on("error", error => worker === fresh && failAll(error.message));
	fresh.on("exit", code => worker === fresh && failAll(`exited with code ${code}`));
	worker = fresh;
	return fresh;
}

/** The worker's verdict, or ok: false when the loop must judge: no worker here, the worker failed, or the guard threw there. */
async function askWorker(ask: Ask): Promise<Answer> {
	if (noWorker) return { ok: false };
	const id = nextId++;
	let target: Worker;
	try {
		target = started();
	} catch (error) {
		failAll(error instanceof Error ? error.message : String(error));
		return { ok: false };
	}
	const reply = await new Promise<Reply | { error: string }>(resolve => {
		waiting.set(id, resolve);
		try {
			target.ref();
			target.postMessage({ id, ask });
		} catch (error) {
			waiting.delete(id);
			resolve({ id, error: error instanceof Error ? error.message : String(error) });
		}
	});
	if (!("error" in reply)) return { ok: true, verdict: reply.verdict };
	if ("id" in reply) log("auto-sns-agent", `the repo guard's worker did not judge a ${ask.name} (${reply.error}), so the loop judges it`);
	return { ok: false };
}

/**
 * The guard reads ctx.cwd, which Prime sets to the cwd the session started in. An ipython cell runs from the kernel's cwd and moves
 * with each os.chdir in it, so each part of the cell goes to the guard with the cwd it runs in (kernel-cwd.ts). A bash call follows
 * its own cd and git -C in the guard's shell walk.
 */
async function judgeWhereItRuns(handler: Handler | undefined, event: unknown, ctx: unknown): Promise<unknown> {
	const call = event as { toolName?: string; input?: { code?: unknown } };
	if (!handler || call?.toolName !== "ipython" || typeof call.input?.code !== "string" || !ctx || typeof ctx !== "object") return handler?.(event, ctx);
	for (const step of cellSteps(call.input.code, cellStart(ctx))) {
		const at = new Proxy(ctx, { get: (target, key) => (key === "cwd" ? step.cwd : Reflect.get(target, key)) });
		const verdict = (await handler({ ...call, input: { ...call.input, code: step.code } }, at)) as { block?: boolean } | undefined;
		if (verdict?.block) return verdict;
	}
	return undefined;
}

/** A root session's kernel has RLM_SESSION_DIR=<artifacts>/<session id>; a subagent's ends in sub-<n> and is never the release owner. */
export function sessionIdOf(sessionDir: string | undefined): string | null {
	const name = sessionDir ? basename(sessionDir) : "";
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name) ? name : null;
}

/**
 * The kernel half: send-check.ts runs this for a git write or a local check a Python kernel starts, with the kernel's
 * real cwd and the command's expanded text, which the tool_call text cannot show after an os.chdir or an f-string.
 */
export async function judgeKernelShell(text: string, cwd: string, sessionDir: string | undefined): Promise<Verdict> {
	if (!existsSync(CHECKOUT)) return undefined;
	const { adapter } = await loadGuard();
	const id = sessionIdOf(sessionDir);
	return adapter.onToolCall({ toolName: "bash", input: { command: text } }, { cwd, sessionManager: { getSessionId: () => id } });
}
