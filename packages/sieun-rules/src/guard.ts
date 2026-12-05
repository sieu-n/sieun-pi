import type { ExtensionContext, ToolCallEvent, ToolCallEventResult, ToolResultEvent } from "prime-agent";
import { enabled, log } from "./log.ts";
import { judgeCuaShell } from "./cua-guard.ts";
import { applyOwnerOk, judgeSendPython, judgeSendShell, ownerOkToken } from "./send-guard.ts";
import { recordSend, sendReason, sessionOf } from "./send-log.ts";
import { PY_STRING, balancedSlice } from "./shell.ts";
import { judgeSieunPi } from "./sieun-pi.ts";
import { judgeCaps } from "./caps.ts";
import { judgePm2 } from "./pm2.ts";
import { judgeBrowser } from "./browser.ts";
import { judgeHeavyCheck } from "./heavy-check.ts";
import { judgeKill } from "./kill.ts";
import { judgeRepoCopy } from "./repo-copy.ts";
import { judgeWalk } from "./walk.ts";
import { judgePlatform } from "./platform.ts";
import { cellStart, cellSteps } from "./kernel-cwd.ts";
import { mayTruncate } from "./open-truncate.ts";
import { cellLoop, judgeCpuBurner, judgeCpuBurnerCell } from "./cpu-burner.ts";
import { readCell } from "./cell-judge.ts";

export interface Verdict {
	rule: "sieun-pi" | "send" | "cap" | "pm2" | "browser" | "kill" | "repo-copy" | "walk" | "platform" | "open-truncate" | "cpu-burner";
	command: string;
	reason: string;
}

export interface Candidate {
	source: string;
	text: string;
}

const MAX_CODE_BYTES = 200000;

const EXEC_CALL =
	/(?:^|[^\w.])(?:\w+\s*\.\s*)?(?:bash|run|Popen|call|check_call|check_output|getoutput|getstatusoutput|system|popen)\s*\(/g;
const TRIPLE_DOUBLE = '"""';
const TRIPLE_SINGLE = "'''";

function unquote(literal: string): string {
	const body = literal.replace(/^[rbfuRBFU]{0,2}/, "");
	const triple = body.startsWith(TRIPLE_DOUBLE) || body.startsWith(TRIPLE_SINGLE);
	const inner = triple ? body.slice(3, -3) : body.slice(1, -1);
	return inner.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\(['"\\])/g, "$1");
}


/**
 * A `%%bash` cell is one shell script. Otherwise look for `!` line escapes and
 * for literal calls to bash, subprocess, and os. Computed arguments are
 * outside this static check. See README "Limits and verification".
 */
export function extractShellCandidates(code: string): Candidate[] {
	const out: Candidate[] = [];
	if (typeof code !== "string" || !code.trim()) return out;
	if (code.length > MAX_CODE_BYTES) return out;

	const lines = code.split("\n");
	let first = 0;
	while (first < lines.length && lines[first].trim() === "") first++;
	const magic = lines[first]?.match(/^\s*%%(bash|sh|zsh|shell)\b/);
	if (magic) {
		out.push({ source: `%%${magic[1]}`, text: lines.slice(first + 1).join("\n") });
		return out;
	}

	for (const line of lines) {
		const bang = line.match(/^\s*!(?![=!])(.+)$/);
		if (bang) out.push({ source: "! escape", text: bang[1] });
	}

	const callSites = code.replace(new RegExp(`${PY_STRING.source}|#[^\n]*`, "g"), (text) => " ".repeat(text.length));
	EXEC_CALL.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = EXEC_CALL.exec(callSites)) !== null) {
		const region = balancedSlice(code, code.indexOf("(", m.index + m[0].length - 1));
		const head = region.replace(/^\s*/, "");
		if (head.startsWith("[")) {
			const listEnd = head.indexOf("]");
			const list = listEnd === -1 ? head : head.slice(0, listEnd);
			const parts: string[] = [];
			PY_STRING.lastIndex = 0;
			let s: RegExpExecArray | null;
			while ((s = PY_STRING.exec(list)) !== null) parts.push(unquote(s[0]));
			if (parts.length) out.push({ source: "argv literal", text: parts.join(" ") });
		} else {
			PY_STRING.lastIndex = 0;
			const argument = region.replace(/^\s*(?:command\s*=\s*)?/, "");
			const s = PY_STRING.exec(argument);
			if (s && s.index === 0) out.push({ source: "string literal", text: unquote(s[0]) });
		}
	}
	return out;
}

export function judgeShellText(text: string, cwd: string): Verdict[] {
	return [
		...judgeSieunPi(text, cwd),
		...judgeSendShell(text, cwd),
		...judgeCaps(text),
		...judgePm2(text),
		...judgeBrowser(text, cwd),
		...judgeKill(text),
		...judgeRepoCopy(text, cwd),
		...judgeWalk(text, cwd),
		...judgePlatform(text),
		...judgeCpuBurner(text, cwd),
		...(text.includes("cua-driver") ? judgeCuaShell(text) : []),
	];
}

/**
 * `cwd` is where the cell starts; each os.chdir the cell spells out moves it for the commands after it (kernel-cwd.ts). The open-truncate
 * and cpu-burner checks read the cell with Python's ast in one async child (cell-judge.ts), started only when a cheap text match says
 * one of them may refuse it, so a judged cell never blocks the event loop.
 */
export async function judgeCell(code: string, cwd: string): Promise<Verdict[]> {
	const loop = cellLoop(code);
	const truncate = mayTruncate(code);
	const reading = loop || truncate ? await readCell(code, { truncate, texts: loop !== null }) : undefined;
	const refuse = reading?.refuse;
	return [
		...cellSteps(code, cwd).flatMap((step) =>
			extractShellCandidates(step.code).flatMap((candidate) =>
				judgeShellText(candidate.text, step.cwd).map((v) => ({ ...v, command: `${v.command}  (${candidate.source})` })),
			),
		),
		...judgeSendPython(code),
		...(refuse ? [{ rule: "open-truncate" as const, command: refuse.split("\n")[0], reason: refuse }] : []),
		...judgeCpuBurnerCell(loop, reading?.texts ?? null),
	];
}

/**
 * One send-log line per send verdict (c37): refused when it is still in `left`, allowed when an OWNER_OK lifted it. An allowed ipython cell
 * is left to the kernel's run-time check (send-check.ts), which logs each send as it runs, so one send makes one allowed line.
 */
function recordSends(judged: Verdict[], left: Verdict[], tool: string, text: string, sessionPath: string | undefined): void {
	const token = ownerOkToken(text);
	for (const v of judged) {
		if (v.rule !== "send") continue;
		const refused = left.some((l) => l.rule === "send" && l.command === v.command);
		if (!refused && tool !== "bash") continue;
		recordSend({ decision: refused ? "refused" : "allowed", layer: "tool_call", ...sessionOf(sessionPath), target: v.command, reason: sendReason(v.reason), ownerOk: token });
	}
}

/*
 * A bash tool call that runs a whole-project check on the owner's Mac runs, and its note (heavy-check.ts) follows its output, keyed by
 * toolCallId until its tool_result. An ipython cell gets the note from the kernel half when it starts the command. A call whose result
 * never comes leaves its note here, so the map keeps only the newest NOTES_KEEP.
 */
const notes = new Map<string, string>();
const NOTES_KEEP = 64;

function noteHeavy(event: ToolCallEvent, text: string, cwd: string): void {
	if (event.toolName !== "bash" || !event.toolCallId) return;
	const found = judgeHeavyCheck(text, cwd);
	if (!found.length) return;
	notes.set(event.toolCallId, found.map((note) => `global-rules: ${note}`).join("\n"));
	while (notes.size > NOTES_KEEP) notes.delete(notes.keys().next().value!);
}

export function onToolResult(event: Pick<ToolResultEvent, "toolCallId" | "content">): Pick<ToolResultEvent, "content"> | undefined {
	const note = notes.get(event?.toolCallId);
	if (note === undefined) return undefined;
	notes.delete(event.toolCallId);
	return { content: [...(Array.isArray(event.content) ? event.content : []), { type: "text", text: note }] };
}

/** A handler error fails open: a bug here must not stop every bash and ipython call on the machine. */
export async function onToolCall(event: ToolCallEvent, ctx: Partial<Pick<ExtensionContext, "cwd" | "sessionManager">> | undefined): Promise<ToolCallEventResult | undefined> {
	let cwd = "?";
	try {
		if (!enabled("GLOBAL_RULES_GUARD")) return undefined;
		if (event.toolName !== "bash" && event.toolName !== "ipython") return undefined;
		cwd = event.toolName === "ipython" ? cellStart(ctx) : (ctx?.cwd ?? process.cwd());
		const input = event.input as Record<string, unknown>;
		const text = event.toolName === "bash" ? input.command : input.code;
		if (typeof text !== "string") return undefined;
		const judged = event.toolName === "bash" ? judgeShellText(text, cwd) : await judgeCell(text, cwd);
		const sessionPath = (ctx as { rlmSessionDir?: string } | undefined)?.rlmSessionDir ?? ctx?.sessionManager?.getSessionFile?.() ?? process.env.RLM_SESSION_DIR;
		const verdicts = applyOwnerOk(judged, text);
		for (const v of verdicts) log("guard", `block rule=${v.rule} cwd=${cwd} :: ${v.command}`);
		recordSends(judged, verdicts, event.toolName, text, sessionPath);
		if (verdicts.length) return { block: true, reason: verdicts[0].reason };
		noteHeavy(event, text, cwd);
		return undefined;
	} catch (err) {
		log("guard", `handler error, failing open cwd=${cwd} :: ${err instanceof Error ? err.stack : String(err)}`);
		return undefined;
	}
}
