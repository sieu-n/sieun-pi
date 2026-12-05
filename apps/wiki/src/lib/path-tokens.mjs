/** A run of path characters, such as `../run/chart.png`, `/raw/ev/run.txt` or the whole base64 body of a data URI. */
const PATH_RUN = /[\w./%~@+-]+/g;
const LETTER = /[A-Za-z]/;
const WORD = /\w/;

/**
 * Each run of path characters that holds a file extension, cut after its last one, so `../run/chart.png` gives itself and a
 * base64 body with no dot gives nothing. The regex this replaced, `[\w./%~@+-]*\.[A-Za-z]\w*` with the g flag, gave the same
 * tokens but retried a run with no dot from each of its characters, so its time grew with the square of the run. On 2026-12-05
 * pages with 50 to 330 KB of inline base64 screenshots held the wiki engine's one thread at 100% CPU for minutes each time the
 * index summarized them (wiki-summary.ts fileRefs), and every wiki request waited.
 * @param {string} text
 * @returns {string[]}
 */
export function pathTokens(text) {
	/** @type {string[]} */
	const tokens = [];
	for (const [run] of text.matchAll(PATH_RUN)) {
		for (let dot = run.lastIndexOf('.'); dot >= 0; dot = dot === 0 ? -1 : run.lastIndexOf('.', dot - 1)) {
			if (!LETTER.test(run[dot + 1] ?? '')) continue;
			let end = dot + 2;
			while (end < run.length && WORD.test(run[end])) end++;
			tokens.push(run.slice(0, end));
			break;
		}
	}
	return tokens;
}
