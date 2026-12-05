import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext, ToolCallEvent, ToolCallEventResult } from "prime-agent";
import { contextSessionDir } from "./paths.ts";
import { runJudge } from "./python-judge.ts";
import { enabled, log } from "./log.ts";

/*
 * The tool_call half of the transcript guard: a `read`, `grep` or `bash` tool call that reads another family's session transcript is
 * refused with kernel-read.py's own rules (`--judge`), so the tools and the kernel give one answer. An ipython cell is judged in the kernel
 * at run time, where its paths are known. Only a call whose text names a session folder, the Prime agent dir or the ~/.cache that holds
 * other hosts' copies starts the judge.
 */
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const JUDGE = join(HERE, "kernel-read.py");
const HINT = /session|\.prime|\.cache/;

type Ctx = Partial<Pick<ExtensionContext, "cwd" | "sessionManager">> | undefined;

/** The refusal, or undefined when the call passes or the judge cannot run; the judge runs as an async child (python-judge.ts). */
export async function judgeTool(tool: string, input: Record<string, unknown>, cwd: string, session: string): Promise<string | undefined> {
	const text = tool === "bash" ? input.command : (input.path ?? input.file_path);
	if (typeof text !== "string" || !(HINT.test(text) || HINT.test(cwd))) return undefined;
	const request = tool === "bash" ? { tool, text, cwd, session } : { tool, path: text, cwd, session };
	const verdict = (await runJudge("transcript", ["-B", JUDGE, "--judge"], JSON.stringify(request), { ...process.env, PYTHONPATH: "", RLM_SESSION_DIR: session })) as { refuse?: unknown } | undefined;
	return typeof verdict?.refuse === "string" ? verdict.refuse : undefined;
}

/** A handler error fails open, like the other guards. */
export async function onToolCall(event: ToolCallEvent, ctx: Ctx): Promise<ToolCallEventResult | undefined> {
	try {
		if (!enabled("GLOBAL_RULES_GUARD") || !["read", "grep", "bash"].includes(event.toolName)) return undefined;
		const session = contextSessionDir(ctx) ?? process.env.RLM_SESSION_DIR ?? "";
		if (!session) return undefined;
		const reason = await judgeTool(event.toolName, event.input as Record<string, unknown>, ctx?.cwd ?? process.cwd(), session);
		if (!reason) return undefined;
		log("transcript", `block tool=${event.toolName} session=${session}`);
		return { block: true, reason };
	} catch (err) {
		log("transcript", `handler error, failing open :: ${err instanceof Error ? err.stack : String(err)}`);
		return undefined;
	}
}
