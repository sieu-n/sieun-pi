import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Verdict } from "./guard.ts";
import { log } from "./log.ts";
import { SHELLS, effective, expandVars, lex, shellScript, stripHeredocs } from "./shell.ts";

/*
 * cpu-burner: a busy loop in a bash call, an ipython cell, a command a kernel starts, or a script file one of them runs, in any directory.
 * A busy loop is a shell `while` loop on `:`, `true` or `[ 1 ]` whose body is empty, `:` or `true`, a Python while-True loop whose body is
 * pass, an empty JS for or while loop, yes written to /dev/null, a stress run on the CPU and yes pinned with taskset (LOOPS and PINNED_YES
 * below hold the exact forms). The loop takes a shared box core, which is a fact about the box, so every Prime and pi-host session judges
 * it here whatever its cwd. Until 12-05 the rule lived only in auto-sns-agent's repo guard, which a session reads from that repo's
 * checkout, so a box without the checkout or with one older than auto-sns-agent fa1d847e3 had no rule.
 * On 2026-10-20 from about 11:03Z two jobs reproducing timing flakes ran 16 or more taskset-pinned Python loops on CPUs 0-15 of us-metal02,
 * RCU stalled for about 105 min and ci02 CI jobs waited about 90 min to start. On 2026-12-05 from about 06:15Z a sw factory thread ran
 * ~/scratch/<thread>/repro-pat.sh, which started about 120 shell busy loops pinned with taskset under timeout. Load reached 544 to 781 on
 * 80 cores, and at 06:19:53Z two Prime workers resumed after 21.0 s and 13.6 s off CPU.
 * Hard limit: shared state, since one busy loop slows CI guests, prod and every agent on the box (the two incidents above).
 */
const LOOPS = [
	/\bwhile\s+(?:true|:|\[\s*1\s*\])\s*;\s*do\s*(?:(?::|true)\s*;?\s*)?done\b/g,
	/\bwhile\s*\(?\s*(?:True|1)\s*\)?\s*:\s*pass\b/g,
	/\bfor\s*\(\s*;\s*;\s*\)\s*\{\s*\}|\bwhile\s*\(\s*(?:true|1)\s*\)\s*\{\s*\}/g,
	/\byes\s*>\s*\/dev\/null\b/g,
	/\bstress(?:-ng)?\s+(?:[^\n;&|]*\s)?(?:--cpu|-c)\b/g,
];
const PINNED_YES = /\btaskset\s+(?:-a\s+)?(?:-c|--cpu-list)\s+\S+\s+yes\b[^\n]*/g;
// A grep, rg, pgrep or pkill earlier on the same line, with no `|`, `;` or `&` between, reads the loop text as a pattern.
const SEARCH_BEFORE = /\b(?:grep|egrep|fgrep|rg|pgrep|pkill)\b[^|;&\n]*$/;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const HEAD_BYTES = 4096;
const MAX_DEPTH = 4;
const PYTHON = /^python[\d.]*$/;

/** The first busy loop written in `text`, or null. */
export function busyLoop(text: string): string | null {
	const s = text.replace(/\\"/g, '"');
	for (const match of s.matchAll(PINNED_YES)) return match[0];
	for (const loop of LOOPS) {
		for (const match of s.matchAll(loop)) {
			if (!SEARCH_BEFORE.test(s.slice(s.lastIndexOf("\n", match.index) + 1, match.index))) return match[0];
		}
	}
	return null;
}

/*
 * A script file's text, or null when it is missing, not a file, over 1 MB, or not text. A file run by path must start with `#!`, so a
 * command that names a binary, such as a Prime release's prime-agent, is never read whole: decoding one held a Prime worker's loop for
 * seconds on 11-02.
 */
function readScript(word: string, cwd: string, byPath: boolean): string | null {
	const file = resolve(cwd, word.replace(/^~(?=\/)/, homedir()));
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.size > MAX_SCRIPT_BYTES) return null;
		const fd = openSync(file, "r");
		try {
			const head = Buffer.alloc(HEAD_BYTES);
			const bytes = head.subarray(0, readSync(fd, head, 0, HEAD_BYTES, 0));
			if (bytes.includes(0) || (byPath && !bytes.toString("utf8").startsWith("#!"))) return null;
		} finally {
			closeSync(fd);
		}
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

/** argv with `timeout`, `taskset` and the wrappers effective() drops taken off the front, so argv[0] is what runs. */
function unwrap(argv: string[]): string[] {
	let eff = effective(argv);
	for (;;) {
		const name = basename(eff[0] ?? "");
		let k = 1;
		if (name === "timeout") {
			while (k < eff.length && eff[k].startsWith("-")) k += /^-(?:s|k)$|^--(?:signal|kill-after)$/.test(eff[k]) ? 2 : 1;
			k++;
		} else if (name === "taskset") {
			while (k < eff.length && eff[k].startsWith("-")) k++;
			k++;
		} else return eff;
		eff = effective(eff.slice(k));
	}
}

/** The script file a command runs: `sh x.sh`, `python x.py`, or a file named by path such as `./x.sh`. */
function scriptOf(eff: string[], cwd: string): string | null {
	const name = basename(eff[0] ?? "");
	if (SHELLS.has(name) || PYTHON.test(name)) {
		const args = eff.slice(1);
		if (args.some((a) => /^-[A-Za-z]*[cm]$/.test(a))) return null;
		const file = args.find((a) => !a.startsWith("-"));
		return file ? readScript(file, cwd, false) : null;
	}
	return eff[0]?.includes("/") ? readScript(eff[0], cwd, true) : null;
}

function walk(text: string, cwd: string, depth: number, out: Verdict[]): void {
	if (depth > MAX_DEPTH || out.length) return;
	const { commands, nested } = lex(stripHeredocs(text));
	let at = cwd;
	for (const argv of expandVars(commands)) {
		const eff = unwrap(argv);
		if (!eff.length) continue;
		if (eff[0] === "cd") {
			if (eff[1] && !eff[1].startsWith("-")) at = resolve(at, eff[1].replace(/^~(?=\/|$)/, homedir()));
			continue;
		}
		const inline = SHELLS.has(basename(eff[0])) ? shellScript(eff) : null;
		if (inline) {
			walk(inline, at, depth + 1, out);
			if (out.length) return;
			continue;
		}
		const script = scriptOf(eff, at);
		if (script === null) continue;
		const loop = busyLoop(script);
		if (loop) {
			out.push(verdict(`${eff.join(" ")}: ${loop}`));
			return;
		}
		walk(script, at, depth + 1, out);
		if (out.length) return;
	}
	for (const inner of nested) walk(inner, at, depth + 1, out);
}

const verdict = (found: string): Verdict => {
	const command = found.trim().slice(0, 300);
	return { rule: "cpu-burner", command, reason: `global-rules cpu-burner refused \`${command}\`: ${WHY}` };
};

const WHY =
	"a busy loop takes a shared box core away from CI guests, prod and every agent, also when a script file runs it. " +
	"Prove a timing test with a fake clock, a stubbed sleep or a monkeypatched time.monotonic, and reproduce a flake that needs a slow box by " +
	"putting the delay into the code under test. On 2026-12-05 about 120 shell busy loops from one script under ~/scratch held us-metal02 at " +
	"load 544 to 781, and at 06:19:53Z two Prime workers resumed after 21.0 s and 13.6 s off CPU. On 2026-10-20 sixteen pinned loops on " +
	"us-metal02's CPUs 0-15 stalled RCU for about 105 min, and ci02 CI jobs waited about 90 min to start.";

/** A busy loop that shell `text` writes, or that a script file it runs holds, with `cwd` where the text starts. */
export function judgeCpuBurner(text: string, cwd: string): Verdict[] {
	const loop = busyLoop(text);
	if (loop) return [verdict(loop)];
	const out: Verdict[] = [];
	walk(text, cwd, 0, out);
	return out;
}

const CELL_JUDGE = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "cpu-burner-cell.py");

/*
 * The texts a cell runs, as cpu-burner-cell.py reads them with Python's ast, or null when the cell does not parse or the judge fails. On
 * 12-05 agent factory's cell that only passed a report quoting a loop to agent_message.send was refused, because this judge read the whole
 * cell text.
 */
function cellTexts(code: string): string[] | null {
	const run = spawnSync("python3", ["-I", "-S", "-B", CELL_JUDGE], { input: code, encoding: "utf8", timeout: 10000 });
	if (run.status !== 0) {
		log("cpu-burner", `cell judge failed, judging the whole cell :: ${(run.stderr ?? String(run.error)).slice(0, 500)}`);
		return null;
	}
	const parsed = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { texts?: unknown };
	return Array.isArray(parsed.texts) ? parsed.texts.filter((t): t is string => typeof t === "string") : null;
}

/**
 * A busy loop an ipython cell runs: in a command it passes to bash(), a subprocess call or os.system, in a string it writes to a script
 * file, in exec() or in its own code. A loop quoted in a message, a wiki page, a print or a plain variable passes. A cell that does not
 * parse is judged on its whole text. The kernel half judges each command again as it runs, with the script files it names.
 */
export function judgeCpuBurnerCell(code: string): Verdict[] {
	const loop = busyLoop(code.replace(/\\[nrt]/g, "\n"));
	if (!loop) return [];
	const texts = cellTexts(code);
	if (texts === null) return [verdict(loop)];
	for (const text of texts) {
		const found = busyLoop(text);
		if (found) return [verdict(found)];
	}
	return [];
}
