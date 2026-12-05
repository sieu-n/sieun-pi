import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "./log.ts";

/*
 * Refuses an ipython cell with a statement that opens a file for write and reads the same file, such as
 * `open(f, 'w').write(g(open(f).read()))`, before the cell runs. The write open truncates f before the read runs. On 10-10 that emptied
 * auto-sns-agent's root package.json, and on 12-05 at 03:55Z the shared checkout's package.json and turbo.json, after the warning had moved
 * into that repo's git-workflow skill. open-truncate.py parses the cell with Python's ast and holds the rule. Only a cell with a literal
 * write mode and two opens or reads starts it.
 */
const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const JUDGE = join(HERE, "open-truncate.py");
const WRITE_MODE = /(["'])[rbt+]*w[rbt+]*\1/;
const OPEN_OR_READ = /\bopen\s*\(|\.read_(?:text|bytes)\s*\(/g;

/** The refusal text, or undefined when the cell passes or the judge cannot run (fails open, like the other guards). */
export function judgeOpenTruncate(code: string): string | undefined {
	if (!WRITE_MODE.test(code) || (code.match(OPEN_OR_READ)?.length ?? 0) < 2) return undefined;
	const run = spawnSync("python3", ["-I", "-S", "-B", JUDGE], { input: code, encoding: "utf8" });
	if (run.status !== 0) {
		log("open-truncate", `judge failed, failing open :: ${(run.stderr ?? String(run.error)).slice(0, 500)}`);
		return undefined;
	}
	const verdict = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as { refuse?: string | null };
	return verdict.refuse ?? undefined;
}
