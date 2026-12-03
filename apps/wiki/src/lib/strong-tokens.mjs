// The one list of strong token shapes the wiki refuses: a vendor prefix that marks a live credential on its own, a private
// key block, and an env dump's KEY=value line whose name says secret. The page write path (wiki-write.ts writeLogged), the
// data-file upload and the content backup (scripts/wiki-storage/backup.mjs) all read it.
// Loose shapes stay out on purpose: a generic `sk-` slug, a json "key": value pair, an id or a hash. On 12-03 a scan of
// sessions/ found about 39,000 json-key-shaped and 2,450 sk-like hits there, and they were ids and hashes.
// betterleaks was the write path's scan before this list: inside `<pre>` it found 5 of 12 fake vendor tokens (12-03).

/** A token value: at least one letter and one digit, and no placeholder run such as xxxx, ****, abcdef or 123456. */
const PLACEHOLDER = /x{4}|\*{3}|\.{3}|…|redacted|example|placeholder|fake|dummy|abcdef|123456|0{6}|your[_-]?/i;
/** @param {string} body */
const realBody = (body) => /[A-Za-z]/.test(body) && /\d/.test(body) && !PLACEHOLDER.test(body) && new Set(body).size >= 8;

/** @type {{ rule: string, re: RegExp, body?: (value: string) => boolean }[]} Each rule: its name, a global regex whose group 1 is the value, and the check that value must pass when it is not realBody. */
export const STRONG_TOKENS = [
	{ rule: 'github-token', re: /\b(gh[pousr]_[A-Za-z0-9]{36,255})\b/g },
	{ rule: 'github-fine-grained-pat', re: /\b(github_pat_[A-Za-z0-9_]{82})\b/g },
	{ rule: 'gitlab-token', re: /\b(glpat-[A-Za-z0-9_-]{20,})\b/g },
	{ rule: 'slack-token', re: /\b(xox[abposr]-[0-9]{6,}-[A-Za-z0-9-]{10,})\b/g },
	{ rule: 'slack-app-token', re: /\b(xapp-\d-[A-Z0-9]+-\d+-[a-f0-9]{32,})\b/g },
	{ rule: 'stripe-or-clerk-secret-key', re: /\b((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,})\b/g },
	{ rule: 'webhook-signing-secret', re: /\b(whsec_[A-Za-z0-9+/=]{24,})/g },
	{ rule: 'anthropic-key', re: /\b(sk-ant-(?:api|admin|oat)\d{2}-[A-Za-z0-9_-]{80,})/g },
	{ rule: 'openai-key', re: /\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})/g },
	{ rule: 'langfuse-secret-key', re: /\b(sk-lf-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/g },
	{ rule: 'linear-api-key', re: /\b(lin_api_[A-Za-z0-9]{40})\b/g },
	{ rule: 'grafana-service-account-token', re: /\b(glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})\b/g },
	{ rule: 'aws-access-key-id', re: /\b((?:AKIA|ASIA)[A-Z0-9]{16})\b/g },
	{ rule: 'google-api-key', re: /\b(AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g },
	{ rule: 'npm-token', re: /\b(npm_[A-Za-z0-9]{36})\b/g },
	{ rule: 'huggingface-token', re: /\b(hf_[A-Za-z0-9]{34})\b/g },
	{ rule: 'private-key', re: /(-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]{64,}?-----END (?:[A-Z]+ )*PRIVATE KEY-----)/g, body: (v) => /[A-Za-z0-9+/]{16}/.test(v.replace(/-----[^\n]*-----/g, '')) },
	{ rule: 'env-secret-line', re: /(?:^|[\s>;"'`(])(?:export\s+)?([A-Z][A-Z0-9_]*=["']?[^\s"'<>&`]+)/gm, body: envSecret },
];

const SECRET_PART = /^(?:TOKEN|SECRET|PASSWORD|PASSWD|PWD|KEY|APIKEY|PAT|CREDENTIALS?)$/;
const NOT_SECRET_PART = /^(?:PUBLIC|PUBLISHABLE|ID|NAME|FILE|PATH|URL|URI|HOST|PORT|HEADER|REGION|TTL|VERSION|COUNT|TYPE|PREFIX|ENV|LENGTH|DIR|PATTERN|GPG|FINGERPRINT)$/;
const ENV_LINE = /^([A-Z][A-Z0-9_]*)=["']?(.*)$/s;

/**
 * An env dump line whose name says secret (FOO_TOKEN, API_KEY, DB_PASSWORD) and whose value reads as a live credential.
 * @param {string} line
 */
function envSecret(line) {
	const [, name, value] = ENV_LINE.exec(line) ?? [];
	if (!name || !value) return false;
	const parts = name.split('_').filter(Boolean);
	if (!parts.some((p) => SECRET_PART.test(p) || /(?:TOKEN|SECRET|PASSWORD|APIKEY)$/.test(p))) return false;
	if (parts.some((p) => NOT_SECRET_PART.test(p))) return false;
	if (value.length < 16 || /^[$<{%(~/.]|:\/\/|^encrypted:/.test(value)) return false;
	return realBody(value);
}

/** An ASCII %XX escape, as a URL or a form body writes `=`, `"`, `,` or a newline. */
const ESCAPE = /%([0-7][0-9A-Fa-f])/g;

/**
 * `src` with each ASCII %XX escape decoded, and `at(i)`, the index in `src` of the decoded text's character i. A rule's `\b`
 * fails after a raw escape such as `X-Amz-Credential%3D` + an AWS key id, because `D` and `A` are both word characters,
 * and an env line written as `NAME%3Dvalue` has no `=`. The scan reads the decoded text, and a mask writes `src` by `at`.
 * @param {string} src
 */
function urlDecoded(src) {
	if (!/%[0-7][0-9A-Fa-f]/.test(src)) return { text: src, at: (/** @type {number} */ i) => i };
	const pos = new Int32Array(src.length + 1);
	/** @type {string[]} */
	const parts = [];
	let n = 0;
	let from = 0;
	const keep = (/** @type {number} */ to) => {
		parts.push(src.slice(from, to));
		for (let k = from; k < to; k++) pos[n++] = k;
	};
	for (const m of src.matchAll(ESCAPE)) {
		keep(m.index);
		parts.push(String.fromCharCode(parseInt(m[1], 16)));
		pos[n++] = m.index;
		from = m.index + 3;
	}
	keep(src.length);
	pos[n] = src.length;
	return { text: parts.join(''), at: (/** @type {number} */ i) => pos[i] };
}

/**
 * Every strong token in `src`, as `{ line, rule, value, from }`: 1-based lines, the value as decoded, and where it starts in
 * the decoded text. Callers keep `value` to themselves.
 * @param {string} src
 */
function scan(src) {
	const starts = [0];
	for (let i = src.indexOf('\n'); i !== -1; i = src.indexOf('\n', i + 1)) starts.push(i + 1);
	const lineOf = (/** @type {number} */ index) => {
		let lo = 0;
		let hi = starts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (starts[mid] <= index) lo = mid;
			else hi = mid - 1;
		}
		return lo + 1;
	};
	const dec = urlDecoded(src);
	/** @type {{ line: number, rule: string, value: string, from: number }[]} */
	const found = [];
	for (const rule of STRONG_TOKENS) {
		for (const m of dec.text.matchAll(rule.re)) {
			const value = m[1];
			if (!(rule.body ?? realBody)(value)) continue;
			const from = m.index + m[0].indexOf(value);
			found.push({ line: lineOf(dec.at(from)), rule: rule.rule, value, from });
		}
	}
	return { dec, found: found.sort((a, b) => a.line - b.line) };
}

/** `{ line, rule }` for each strong token in `text`, never the value. @param {string} text */
export const findStrongTokens = (text) => scan(String(text)).found.map(({ line, rule }) => ({ line, rule }));

/**
 * `{ line, rule }` for each strong token `after` holds that `before` does not, so a page with an old token stays editable.
 * @param {string | null} before
 * @param {string} after
 */
export function addedStrongTokens(before, after) {
	const old = new Set(before ? scan(String(before)).found.map((f) => f.value) : []);
	return scan(String(after))
		.found.filter((f) => !old.has(f.value))
		.map(({ line, rule }) => ({ line, rule }));
}

/**
 * `text` with each strong token's value overwritten by `*` of the same length, and `{ line, rule }` for each. A vendor token
 * keeps its first 4 characters, an env line its name and a key block its BEGIN and END lines, so a reader still sees what
 * stood there. A %XX escape inside a value turns into 3 stars, so the length stays and a file masked in place keeps its
 * offsets.
 * @param {string} text
 */
export function maskStrongTokens(text) {
	const src = String(text);
	const { dec, found } = scan(src);
	if (!found.length) return { text: src, findings: [] };
	const star = new Uint8Array(src.length);
	for (const { value, from } of found) {
		const mask = maskOf(value);
		for (let i = 0; i < value.length; i++) if (mask[i] === '*') star.fill(1, dec.at(from + i), dec.at(from + i + 1));
	}
	/** @type {string[]} */
	const parts = [];
	let i = 0;
	while (i < src.length) {
		let j = i;
		while (j < src.length && star[j] === star[i]) j++;
		parts.push(star[i] ? '*'.repeat(j - i) : src.slice(i, j));
		i = j;
	}
	return { text: parts.join(''), findings: found.map(({ line, rule }) => ({ line, rule })) };
}

/** @param {string} value */
function maskOf(value) {
	const env = /^([A-Z][A-Z0-9_]*=["']?)/.exec(value);
	if (env) return env[1] + '*'.repeat(value.length - env[1].length);
	const key = /^(-----BEGIN [^\n]*-----)([\s\S]*?)(-----END [^\n]*-----)$/.exec(value);
	if (key) return key[1] + key[2].replace(/[^\n]/g, '*') + key[3];
	return value.slice(0, 4) + '*'.repeat(value.length - 4);
}

/** The 422 text for `findings`: the pattern and line of each, and what to write instead. Never the value. @param {{ line: number, rule: string }[]} findings */
export const strongTokenRefusal = (findings) =>
	`token check: this write adds ${findings.length} token-shaped value(s) ` +
	`(${findings.map((f) => `line ${f.line} ${f.rule}`).join(', ')}). The wiki never stores a credential. ` +
	`Replace each value with the name of the variable that holds it, such as $GITHUB_TOKEN, and write again.`;
