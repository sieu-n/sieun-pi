import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { log } from "./log.ts";

/*
 * Journals each write and edit tool call into a shared checkout, as kernel-journal.py journals a kernel's writes, in the same record:
 * {"session_id", "path", "tool": "write" | "edit", "ts", "blob", "tool_use_id"} in <checkout>/.cache/agent-writes/<UTC day>/<session>.jsonl,
 * or under $AGENT_WRITES_ROOT. Before 12-06 only a kernel's writes and Claude Code's Write and Edit hook reached the journal, so a Prime
 * or pi-host write tool call left none: on 12-05 job 1aa680c1 wrote apps/api-portal outreach.ts with the write tool at 09:48:54Z, and
 * auto-sns-agent's whose.mjs and commit.mjs showed the file as unowned (board step p604).
 *
 * A checkout is the nearest folder D above the file's real folder whose .git/agent-shared-checkout or .git/agent-write-journal names D on
 * its first line, as in kernel-journal.py. The session is the conversation's kernel session, which pi-host passes as `ctx[JOURNAL_SESSION]`
 * (`harnessSessionOf`, its kernel's PI_HOST_SESSION_ID), else the Prime session's id, whose kernel journals under the same id. `blob` is
 * `git hash-object` of the file after the call, so a .gitattributes filter counts as commit.mjs counts it. A failure is logged and the
 * result goes out unchanged.
 */

/** The ctx key pi-host's rules.ts sets to the session id the conversation's kernel journals under. */
export const JOURNAL_SESSION = "writeJournalSession";

const TOOLS = new Set(["write", "edit"]);
const SKIPPED = new Set([".git", ".cache", "node_modules", "__pycache__"]);
const MARKERS = [join(".git", "agent-shared-checkout"), join(".git", "agent-write-journal")];
const roots = new Map<string, string | null>();

/** The shared checkout that holds a real folder, or null. Each folder on the walk is cached, since a write tool call runs this. */
export function checkoutOf(folder: string): string | null {
	const walked: string[] = [];
	let current = folder;
	let found: string | null | undefined;
	while ((found = roots.get(current)) === undefined) {
		walked.push(current);
		const named = MARKERS.map(marker => {
			try {
				return readFileSync(join(current, marker), "utf8").split("\n")[0]!.trim();
			} catch {
				return "";
			}
		}).find(Boolean);
		if (named === current && statSync(join(current, ".git"), { throwIfNoEntry: false })?.isDirectory()) {
			found = current;
			break;
		}
		const parent = dirname(current);
		if (parent === current) {
			found = null;
			break;
		}
		current = parent;
	}
	for (const folder of walked) roots.set(folder, found);
	return found;
}

type Event = { toolName?: unknown; toolCallId?: unknown; input?: Record<string, unknown>; isError?: unknown };
type Ctx = { cwd?: string; sessionManager?: { getSessionId(): string | null | undefined } } & Record<string, unknown>;

const sessionOf = (ctx: Ctx | undefined): string | null => {
	const named = ctx?.[JOURNAL_SESSION];
	if (typeof named === "string" && named) return named;
	try {
		return ctx?.sessionManager?.getSessionId() || null;
	} catch {
		return null;
	}
};

const blobOf = (root: string, path: string): Promise<string | null> =>
	new Promise(done => execFile("git", ["-C", root, "hash-object", "--", path], (error, stdout) => done(error ? null : stdout.trim() || null)));

/** Appends the record of a write or edit tool call that wrote a file in a shared checkout; anything else does nothing. */
export async function onToolResult(event: Event, ctx: Ctx | undefined): Promise<void> {
	try {
		if (typeof event.toolName !== "string" || !TOOLS.has(event.toolName) || event.isError === true) return;
		const named = event.input?.path ?? event.input?.file_path;
		const session = sessionOf(ctx);
		if (typeof named !== "string" || !named || !session) return;
		const path = resolve(typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd(), named.replace(/^@/, ""));
		const folder = realpathSync(dirname(path));
		const root = checkoutOf(folder);
		if (!root) return;
		const real = join(folder, basename(path));
		const parts = relative(root, real).split(sep);
		if (parts.some(part => SKIPPED.has(part) || part === "..")) return;
		const writes = process.env.AGENT_WRITES_ROOT;
		if (writes && `${real}${sep}`.startsWith(`${realpathSync(writes)}${sep}`)) return;
		const rel = parts.join("/");
		const blob = await blobOf(root, rel);
		const now = Date.now();
		const day = join(writes || join(root, ".cache", "agent-writes"), new Date(now).toISOString().slice(0, 10));
		mkdirSync(day, { recursive: true });
		const record = { session_id: session, path: rel, tool: event.toolName, ts: now, blob, tool_use_id: typeof event.toolCallId === "string" ? event.toolCallId : null };
		appendFileSync(join(day, `${session}.jsonl`), `${JSON.stringify(record)}\n`);
	} catch (error) {
		log("tool-journal", `could not journal a ${String(event.toolName)} call: ${error instanceof Error ? error.message : String(error)}`);
	}
}
