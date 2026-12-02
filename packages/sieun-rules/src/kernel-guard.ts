import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolCallEvent } from "prime-agent";
import { enabled, log } from "./log.ts";

/*
 * Installs the run-time half of the send guard (c37) in each Python kernel: kernel-guard.py checks the subprocesses, HTTP writes,
 * SMTP connects and MCP calls a cell makes as they happen, which catches a send whose text is built at run time.
 * The prelude runs the file once per kernel. A file that fails to load lets the cell run, like the tool_call guard.
 */
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const FILE = join(HERE, "kernel-guard.py");
// kernel-cwd.py reports the kernel's cwd to the tool_call guard (kernel-cwd.ts). It has its own flag, so a kernel that loaded the
// send guard before this file existed gets it on its next cell.
const CWD_FILE = join(HERE, "kernel-cwd.py");
// kernel-own.py records each path under ~/scratch the kernel makes in the session's owned.json (c130). It has its own flag for the same reason.
const OWN_FILE = join(HERE, "kernel-own.py");
// kernel-read.py refuses reads of another family's session transcripts (chat-057a, 10-19 and 10-20). It has its own flag for the same reason.
const READ_FILE = join(HERE, "kernel-read.py");
// kernel-journal.py journals the kernel's writes into a shared auto-sns-agent checkout for its commit.mjs (10-29). It has its own flag for the same reason.
// Its report() runs before every cell, so a Convex type check that a convex/ save queued prints its result at the session's next cell (10-31).
const JOURNAL_FILE = join(HERE, "kernel-journal.py");
// kernel-wait.py hands a cell's bash() await back after 120 s and stops a cell's sleeps at 120 s, so a turn that only waits ends and frees its
// pool slot (11-03: waits over 2 min held 172.6 of 664.9 slot-hours). It has its own flag for the same reason.
const WAIT_FILE = join(HERE, "kernel-wait.py");
// kernel-walk.py refuses a cell's Python walk of all of home or the wiki content root (owner rule 6, 11-04). It has its own flag for the same reason.
const WALK_FILE = join(HERE, "kernel-walk.py");
// kernel-node.py puts node-child/epipe.cjs in the kernel's NODE_OPTIONS, so a Node child exits once `| head` closes its pipe (11-08: a Convex CLI
// grew to 4.36 GB on the Mac after that). It has its own flag for the same reason.
const NODE_FILE = join(HERE, "kernel-node.py");
// kernel-git.py puts git-child/git first on PATH on the owner's Mac, so a kernel's git grep skips binary files (11-08: a take-in git grep held
// 41.94 GB there). It has its own flag for the same reason.
const GIT_FILE = join(HERE, "kernel-git.py");
// kernel-park.py lists a direct RLM child whose turn waits on pi-pool or a provider quota as running and waiting, also after the idle unload
// stopped its worker (12-02: a wiki dream job read 14 such writers as completed and deleted them). It has its own flag for the same reason.
const PARK_FILE = join(HERE, "kernel-park.py");

export const PRELUDE_SOURCE = `
import sys
if not getattr(sys, "global_rules_send_guard", False):
    try:
        exec(compile(open(${JSON.stringify(FILE)}).read(), ${JSON.stringify(FILE)}, "exec"), {"__name__": "global_rules_send_guard", "__file__": ${JSON.stringify(FILE)}})
    except Exception as error:
        sys.global_rules_send_guard = "failed"
        print(f"global-rules: the kernel send guard did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_cwd", False):
    sys.global_rules_kernel_cwd = True
    try:
        exec(compile(open(${JSON.stringify(CWD_FILE)}).read(), ${JSON.stringify(CWD_FILE)}, "exec"), {"__name__": "global_rules_kernel_cwd", "__file__": ${JSON.stringify(CWD_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel cwd report did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_own", False):
    sys.global_rules_kernel_own = True
    try:
        exec(compile(open(${JSON.stringify(OWN_FILE)}).read(), ${JSON.stringify(OWN_FILE)}, "exec"), {"__name__": "global_rules_kernel_own", "__file__": ${JSON.stringify(OWN_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel owner record did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_read", False):
    sys.global_rules_kernel_read = True
    try:
        exec(compile(open(${JSON.stringify(READ_FILE)}).read(), ${JSON.stringify(READ_FILE)}, "exec"), {"__name__": "global_rules_kernel_read", "__file__": ${JSON.stringify(READ_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel transcript guard did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_journal", False):
    sys.global_rules_kernel_journal = True
    try:
        exec(compile(open(${JSON.stringify(JOURNAL_FILE)}).read(), ${JSON.stringify(JOURNAL_FILE)}, "exec"), {"__name__": "global_rules_kernel_journal", "__file__": ${JSON.stringify(JOURNAL_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel write journal did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_wait", False):
    sys.global_rules_kernel_wait = True
    try:
        exec(compile(open(${JSON.stringify(WAIT_FILE)}).read(), ${JSON.stringify(WAIT_FILE)}, "exec"), {"__name__": "global_rules_kernel_wait", "__file__": ${JSON.stringify(WAIT_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel wait default did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_walk", False):
    sys.global_rules_kernel_walk = True
    try:
        exec(compile(open(${JSON.stringify(WALK_FILE)}).read(), ${JSON.stringify(WALK_FILE)}, "exec"), {"__name__": "global_rules_kernel_walk", "__file__": ${JSON.stringify(WALK_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel walk guard did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_node", False):
    sys.global_rules_kernel_node = True
    try:
        exec(compile(open(${JSON.stringify(NODE_FILE)}).read(), ${JSON.stringify(NODE_FILE)}, "exec"), {"__name__": "global_rules_kernel_node", "__file__": ${JSON.stringify(NODE_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel node preload did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_git", False):
    sys.global_rules_kernel_git = True
    try:
        exec(compile(open(${JSON.stringify(GIT_FILE)}).read(), ${JSON.stringify(GIT_FILE)}, "exec"), {"__name__": "global_rules_kernel_git", "__file__": ${JSON.stringify(GIT_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel git wrapper did not load: {error}", file=sys.stderr)
if not getattr(sys, "global_rules_kernel_park", False):
    sys.global_rules_kernel_park = True
    try:
        exec(compile(open(${JSON.stringify(PARK_FILE)}).read(), ${JSON.stringify(PARK_FILE)}, "exec"), {"__name__": "global_rules_kernel_park", "__file__": ${JSON.stringify(PARK_FILE)}})
    except Exception as error:
        print(f"global-rules: the kernel park view did not load: {error}", file=sys.stderr)
_convex_report = getattr(sys, "global_rules_convex_report", None)
if _convex_report:
    _convex_report()
`;

/** One line, so the cell's own line numbers in a traceback move by one. */
export const PRELUDE = `exec(compile(${JSON.stringify(PRELUDE_SOURCE)}, "<global-rules send guard>", "exec"), {})\n`;

export function withKernelGuard(code: unknown): string | undefined {
	if (typeof code !== "string" || code.startsWith(PRELUDE)) return undefined;
	return PRELUDE + code;
}

/** A handler error fails open: the cell then runs unchanged. */
export function onToolCall(event: ToolCallEvent): undefined {
	try {
		if (!enabled("GLOBAL_RULES_GUARD") || event.toolName !== "ipython") return undefined;
		const input = event.input as Record<string, unknown>;
		const code = withKernelGuard(input.code);
		if (code !== undefined) input.code = code;
	} catch (err) {
		log("kernel-guard", `handler error, cell runs unchanged :: ${err instanceof Error ? err.stack : String(err)}`);
	}
	return undefined;
}
