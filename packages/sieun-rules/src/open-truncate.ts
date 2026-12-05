import { readCell } from "./cell-judge.ts";

/*
 * Refuses an ipython cell with a statement that opens a file for write and reads the same file, such as
 * `open(f, 'w').write(g(open(f).read()))`, before the cell runs. The write open truncates f before the read runs. On 10-10 that emptied
 * auto-sns-agent's root package.json, and on 12-05 at 03:55Z the shared checkout's package.json and turbo.json, after the warning had moved
 * into that repo's git-workflow skill. open-truncate.py parses the cell with Python's ast and holds the rule, and cell-judge.ts runs it
 * as an async child. Only a cell with a literal write mode and two opens or reads starts it.
 */
const WRITE_MODE = /(["'])[rbt+]*w[rbt+]*\1/;
const OPEN_OR_READ = /\bopen\s*\(|\.read_(?:text|bytes)\s*\(/g;

/** True when `code` may open a file for write and read it, so open-truncate.py has to judge it. */
export function mayTruncate(code: string): boolean {
	return WRITE_MODE.test(code) && (code.match(OPEN_OR_READ)?.length ?? 0) >= 2;
}

/** The refusal text, or undefined when the cell passes or the judge cannot run (fails open, like the other guards). */
export async function judgeOpenTruncate(code: string): Promise<string | undefined> {
	if (!mayTruncate(code)) return undefined;
	return (await readCell(code, { truncate: true, texts: false }))?.refuse ?? undefined;
}
