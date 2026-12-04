import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { log } from "./log.ts";

/*
 * The record of commands that ran with no auto-sns-agent repo rule judging them, because the repo guard did not load. The guard fails open
 * (c108), so a guard that throws must still show: each such command is one JSON line in unjudgedLogPath() on its box, the session sees
 * unjudgedWarning(), and the first event after a clean hour sends one notice to the work thread of the agent that holds the platform role.
 * Agent factory's Area review counts the lines of the last 24 h (apps/chat scripts/duties/unjudged-commands.ts). From 16:59Z on 12-04,
 * auto-sns-agent 021ce73e0b made the guard import a file outside guards/, the copy sieun-rules loads could not find it, and every kernel
 * git command ran unjudged with only a stderr line to show it.
 */

export type UnjudgedEvent = { layer: "kernel" | "tool_call"; session: string | null; cwd: string; command: string; error: string };

const HOUR_MS = 3_600_000;
const KEEP_MS = 7 * 24 * HOUR_MS;
/** Past this size the next write keeps only the last 7 days, and at most KEEP_LINES of them. */
const TRIM_BYTES = 1_000_000;
const KEEP_LINES = 1_000;
/** Who the notice says it comes from. */
const NOTICE_FROM = { id: "repo-guard", name: "repo guard" };

/** The plain-words warning a session sees: no auto-sns-agent repo rule judged this command, why, and what to do. */
export function unjudgedWarning(error: string): string {
	return `No auto-sns-agent repo rule judged this command, because the repo guard did not load: ${error}. ` +
		"The command still ran, so check it yourself against .agents/skills/repo/git-workflow in that repo before any push. Agent factory has been told.";
}

/**
 * GLOBAL_RULES_UNJUDGED_LOG, else next to GLOBAL_RULES_LOG, as send-log.ts does, so every guard test that moves the guard log also moves this
 * one, else ~/.prime/agent/logs/repo-guard-unjudged.jsonl.
 */
export function unjudgedLogPath(): string {
	if (process.env.GLOBAL_RULES_UNJUDGED_LOG) return process.env.GLOBAL_RULES_UNJUDGED_LOG;
	if (process.env.GLOBAL_RULES_LOG) return join(dirname(process.env.GLOBAL_RULES_LOG), "repo-guard-unjudged.jsonl");
	return join(homedir(), ".prime", "agent", "logs", "repo-guard-unjudged.jsonl");
}

/**
 * Appends one JSON line {ts, box, layer, session, cwd, command (first 300 chars), error} to unjudgedLogPath(); never throws and never blocks
 * the tool call; when no line in the file is newer than 60 min before this one, it also sends one notice (fire and forget) to the platform
 * agent's work thread. GLOBAL_RULES_UNJUDGED_NOTICE=<executable> runs that file with the notice text as its one argument instead, and "off"
 * sends none. A log moved by either variable with no GLOBAL_RULES_UNJUDGED_NOTICE sends none either, so a test never tells the live agent.
 */
export function recordUnjudged(event: UnjudgedEvent): void {
	try {
		const path = unjudgedLogPath();
		const now = Date.now();
		const last = lastTime(path);
		mkdirSync(dirname(path), { recursive: true });
		trim(path, now);
		const box = hostname().split(".")[0] ?? hostname();
		const line = { ts: new Date(now).toISOString(), box, layer: event.layer, session: event.session, cwd: event.cwd, command: event.command.slice(0, 300), error: event.error.slice(0, 500) };
		appendFileSync(path, `${JSON.stringify(line)}\n`);
		if (!(last > now - HOUR_MS)) notify(noticeText(line, path));
	} catch {
		// The callers sit on the tool path, and a record that cannot be written must not stop a command.
	}
}

function noticeText(line: { box: string; layer: string; session: string | null; cwd: string; command: string; error: string }, path: string): string {
	return `The auto-sns-agent repo guard did not load on ${line.box}, so commands there run with no repo rule judging them. ` +
		`Error: ${line.error}. First command (${line.layer} layer, session ${line.session ?? "unknown"}, in ${line.cwd}): ${line.command.slice(0, 200)}. ` +
		`Each such command is a line of ${path} on ${line.box}, and no other notice comes until an hour passes with none.`;
}

/** The time of the file's newest line, or NaN when the file is missing, empty or ends in a line that does not parse. */
function lastTime(path: string): number {
	let fd: number;
	try {
		fd = openSync(path, "r");
	} catch {
		return NaN;
	}
	try {
		const size = statSync(path).size;
		const buffer = Buffer.alloc(Math.min(size, 8192));
		readSync(fd, buffer, 0, buffer.length, size - buffer.length);
		const lines = buffer.toString("utf8").split("\n").filter((one) => one.trim());
		const ts = (JSON.parse(lines.at(-1) ?? "{}") as { ts?: unknown }).ts;
		return typeof ts === "string" ? Date.parse(ts) : NaN;
	} catch {
		return NaN;
	} finally {
		closeSync(fd);
	}
}

function trim(path: string, now: number): void {
	if (!existsSync(path) || statSync(path).size <= TRIM_BYTES) return;
	const kept = readFileSync(path, "utf8").split("\n").filter((line) => {
		try {
			return Date.parse((JSON.parse(line) as { ts: string }).ts) >= now - KEEP_MS;
		} catch {
			return false;
		}
	}).slice(-KEEP_LINES);
	const temp = `${path}.${process.pid}.tmp`;
	writeFileSync(temp, kept.map((line) => `${line}\n`).join(""));
	renameSync(temp, path);
}

function notify(text: string): void {
	const command = process.env.GLOBAL_RULES_UNJUDGED_NOTICE;
	if (command === "off" || (!command && (process.env.GLOBAL_RULES_UNJUDGED_LOG || process.env.GLOBAL_RULES_LOG))) return;
	const [file, args] = command ? [command, [text]] : [process.execPath, [fileURLToPath(import.meta.url), "--notice", text]];
	const child = spawn(file, args, { detached: true, stdio: "ignore" });
	child.on("error", () => {});
	child.unref();
}

/** The chat as this box reaches it, as pi-thread-message.ts chatUrl reads it: PI_HOST_CHAT_URL, else the agent relay's chat proxy. */
function chatUrl(): string {
	if (process.env.PI_HOST_CHAT_URL) return process.env.PI_HOST_CHAT_URL.replace(/\/$/, "");
	try {
		const port = (JSON.parse(readFileSync(join(homedir(), ".config/pi-host-relay/relay.json"), "utf8")) as { chatProxyPort?: unknown }).chatProxyPort;
		return `http://127.0.0.1:${typeof port === "number" ? port : 7792}`;
	} catch {
		return "http://127.0.0.1:7792";
	}
}

/** The work thread of the live agent whose record holds the platform role, from the chat's GET /api/agents. */
export async function platformThread(chat = chatUrl()): Promise<string> {
	const response = await fetch(`${chat}/api/agents`, { headers: { "accept-encoding": "identity" }, signal: AbortSignal.timeout(20_000) });
	if (!response.ok) throw new Error(`GET ${chat}/api/agents answered ${response.status}`);
	const agents = (await response.json()) as { roles?: unknown; thread?: unknown; archived?: unknown }[];
	const holder = agents.find((agent) => Array.isArray(agent.roles) && agent.roles.includes("platform") && !agent.archived && typeof agent.thread === "string");
	if (!holder) throw new Error(`no live agent at ${chat} holds the platform role`);
	return holder.thread as string;
}

/** prime-sync's notice command (components/prime-sync/sync.py `pi_notice`): pi-thread-message.ts in this checkout or an installed copy, with its tsx. */
function noticeTool(): string | null {
	const here = dirname(fileURLToPath(import.meta.url));
	const roots = [resolve(here, "../../.."), join(homedir(), ".local/share/sieun-pi-runtime/current"), join(homedir(), ".local/share/sieun-pi-chat/current")];
	return roots.map((root) => join(root, "legacy/prime/user-history")).find((folder) => existsSync(join(folder, "src/pi-thread-message.ts")) && existsSync(join(folder, "node_modules/tsx"))) ?? null;
}

/**
 * `node unjudged.ts --notice <text>`, the detached child recordUnjudged starts: one `notice` to the platform agent's work thread. The notice
 * reaches only a thread that a pi-host route of this box lists, so on the Mac, whose routes list no us-metal02 thread, it is not delivered,
 * and the Area review reads the Mac's log over ssh instead.
 */
async function sendNotice(text: string): Promise<void> {
	const folder = noticeTool();
	if (!folder) throw new Error("no pi-thread-message.ts with its tsx in this checkout or an installed copy");
	const to = await platformThread();
	const run = spawnSync(process.execPath, ["--import", "tsx", join(folder, "src/pi-thread-message.ts"), "notice"],
		{ cwd: folder, input: JSON.stringify({ to, message: text, from: NOTICE_FROM }), encoding: "utf8", timeout: 120_000 });
	const answer = (run.stdout ?? "").trim().split("\n").at(-1) ?? "";
	if (!answer.includes('"delivered":true')) throw new Error(`the notice to ${to} was not delivered: ${answer || run.error?.message || run.stderr?.slice(0, 300)}`);
}

if (process.argv[1] && process.argv[2] === "--notice" && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	await sendNotice(process.argv[3] ?? "").catch((error: unknown) => log("unjudged", `no notice sent: ${error instanceof Error ? error.message : String(error)}`));
}
