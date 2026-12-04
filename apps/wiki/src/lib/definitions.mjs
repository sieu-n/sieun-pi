/**
 * How a wiki page's `source_refs` entry `path::name` resolves to one definition in a file. wiki-stale.ts dates the
 * definition by the commits that changed its code (code-text.mjs), and follow-gate.mjs refuses a commit that makes it resolve nowhere.
 */
import { codeText } from './code-text.mjs';

/**
 * A `source_refs` entry `path::name` cites one definition in a file; the name is what wiki-health.mjs citedRefs strips. A name
 * may be a route key such as `convex/http.ts::/api/search-admin/access` or a Markdown heading such as
 * `ops/runbooks/dev-boxes.md::When an alert fires`, or the first cell of a Markdown table row such as
 * `apps/crawler-v3/src/platforms/instagram/engage/EVIDENCE.md::L6`.
 * @param {string} ref
 * @returns {{ file: string; name: string } | null}
 */
export function symbolRef(ref) {
	const match = /^(.+?)::(\S(?:.*\S)?)$/.exec(ref);
	return match ? { file: match[1], name: match[2] } : null;
}

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
/** @param {string} line */
const indent = (line) => line.length - line.trimStart().length;
/**
 * Whether a line closes every bracket it opens, quoted text aside, as a one-line array or tuple row does.
 * @param {string} line
 */
const closes = (line) => {
	const code = line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '');
	return (code.match(/[([{]/g) ?? []).length === (code.match(/[)\]}]/g) ?? []).length;
};

/**
 * Whether the method head at `lines[start]`, whose `name(` the method pattern matched, opens a body: its parameter list
 * closes, on its own line or a later one, and then at most a return type comes before a `{` that ends a line. The list may
 * span lines, as in `private async besideBusyJob(chat: string, ..., record: DutyRunRecord,` with `run: { ... }): Promise<{
 * ... }> {` on the next line in apps/chat/server/boards.ts, and the return type may start a line of its own, as in
 * `async agentMessage(thread: string, input: { to: string; ... }, signal?: AbortSignal, waitMs = AGENT_MESSAGE_WAIT_MS):`
 * with `Promise<{ ... } | { missing: string }> {` on the next line in packages/pi-host/src/durable/chat-app.ts. Until
 * 2026-11-28 only a one-line head counted, so the first ref read as missing and two dream writers swapped it for other refs,
 * and until 2026-12-03 a head whose list closed on its first line had to end that line in `{`, so wiki.edit refused a page
 * that cited the second. A call such as `pick(ids).then(...)` or `run(a);` puts no `:` or `{` after its list, and an
 * overload or interface member ends its return type in `;`, so neither counts. Quoted text counts no bracket.
 * @param {readonly string[]} lines
 * @param {number} start
 */
function opensBody(lines, start) {
	if (/\{\s*$/.test(lines[start])) return true;
	const code = (/** @type {string} */ line) => line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '');
	let depth = 0;
	for (let at = start; at < lines.length; at += 1) {
		const line = code(lines[at]);
		for (let i = at === start ? line.indexOf('(') : 0; i < line.length; i += 1) {
			if (line[i] === '(') depth += 1;
			else if (line[i] === ')' && --depth === 0) return returnTypeThenBody(lines.slice(at).map(code), 0, i + 1);
		}
	}
	return false;
}

/**
 * Whether the code from `lines[at]` column `from`, just past a parameter list, is an optional `: ReturnType` and then a `{`
 * that ends its line. Brackets inside the return type, such as the `{` of `Promise<{ a: string }>`, nest, and a `;` outside
 * them ends the head with no body.
 * @param {readonly string[]} lines lines with their quoted text cut
 * @param {number} at
 * @param {number} from
 */
function returnTypeThenBody(lines, at, from) {
	let typed = false;
	let depth = 0;
	for (let row = at; row < lines.length; row += 1) {
		const line = lines[row];
		for (let i = row === at ? from : 0; i < line.length; i += 1) {
			const char = line[i];
			if (/\s/.test(char)) continue;
			const ends = !line.slice(i + 1).trim();
			if (!typed && char === ':') typed = true;
			else if (char === '{' && depth === 0 && ends) return true;
			else if (!typed || (depth === 0 && char === ';')) return false;
			else if ('([{'.includes(char)) depth += 1;
			else if (')]}'.includes(char)) depth -= 1;
		}
	}
	return false;
}

/**
 * The lines of each definition of `name` in `text`, joined, or null when the file defines no `name`. A definition is a
 * declaration (`def`, `class`, `function`, `const`, `type` and the like), else a key or assignment at the start of a line
 * (`name:`, `"name":`, `NAME =`), else a method head whose signature, on one line or several (`opensBody`), ends in `{`, else a call whose first argument is the string `name`,
 * such as `_bool("pause.crawl", ...)` in apps/crawler-v3/src/control/controls.py, where 24 of the last 40 tip commits
 * edited the one `_build_registry` function that holds every control, or a tuple or array row such as
 * `("engage.session_openings_per_10min", 90),` in `_PROD_CONTROL_DEFAULTS` of apps/crawler-v3/src/settings.py or
 * `['crawl.bluesky.profile', 'crawl', ...],` in `OPERATION_ROWS` of apps/api-portal/src/lib/server/operations.ts. A row on
 * one line is that line, and a string on its own line names a row only as the first item under its opener, because on
 * 2026-10-29 the `'POST'` column of two multi-line `OPERATION_ROWS` rows keyed them for every page that wrote
 * `POST /api/crawl/fetch`, while no single-line row resolved at all. Else a shell
 * function head `name() {`, as in `up_convex_native() { # <port> ...` in scripts/ci/services.sh, which the method head missed for its trailing comment, else a
 * YAML list item whose first key holds `name`, such as `- uid: vent-front-door-failing-prod` in
 * apps/infra/metal/config/obs/grafana/alerting/vent.yaml, where Grafana alert rules and many YAML lists name items. It runs
 * from that line through every deeper indented or blank line and every closing `)`, `]` or `}` line at its own depth, which
 * covers a Python block, a TypeScript function or object, a YAML job, a JSON value, a call and a shell function. A top-level
 * declaration wins over a local one of the same name, because on 2026-10-28 2a8c77c496 added `const refresh = ...` inside
 * storeCounts in convex/search/campaigns/screening/refresh.ts, and that edit flagged every page citing the exported
 * `refresh` action, which it never touched. A key that heads a block, such as the compose service `  redis:`, wins over
 * one-line keys of the same name, such as `redis: { condition: service_healthy }` under another service's `depends_on`,
 * because on 2026-11-20 auto-sns-agent 698493e50d dropped such a line with the box-proxy service and flagged 4 pages citing
 * apps/infra/metal/compose.yml::redis. On a replay of the 7 days to 2026-11-20 08:15Z this drops 8 of the 1,241 flagged
 * dream rechecks, all on that ref, and two of them that changed a page body changed only box-proxy lines; keeping the
 * shallowest key instead also dropped 5 rechecks that fixed a one-line key, such as `includedSeats: 1,` of a new plan in
 * convex/search/pricing.ts, whose interface field sat shallower (~/work/wiki-stale-yaml-key-depth/). Among such block
 * keys a top-level block wins when one exists, as the top-level `networks:` of apps/infra/metal/compose.yml over the
 * `networks:` of each service, because on 2026-11-22 auto-sns-agent 7e8408aa08 added the search, api-portal and admin
 * services with their own `networks:` blocks and flagged domains/devops/production-infrastructure/box-and-networks.html.
 * On a replay of the 2,034 dream rechecks in the 7 days to 2026-11-22 06:00Z, 1,865 behind a flag, this drops 2, both
 * `last_verified` only rechecks of that page on that ref (d57b358397 and 7e8408aa08), and none that changed a page body,
 * and the `redis` service ref above keeps its block, since compose.yml has no top-level `redis:`. Keeping the shallowest
 * block key instead drops one more, also `last_verified` only, but changes the definition in 117 rechecks against 67
 * (~/work/wiki-stale-reflow-and-shared-keys/). Failing all of
 * those, a Markdown heading `## name` runs to the next heading of its level or higher, because on the 7 days to 2026-10-28
 * 10:28Z commits to other sections of ops/runbooks/dev-boxes.md and apps/infra/metal/README.md flagged
 * domains/devops/local-store-box/index.html and domains/devops/aws-estate.html 11 times and none of them changed the page.
 * Failing those, a TOML array-of-tables entry whose `name` key holds `name` (`tomlEntries`) is that entry with its sub-tables.
 * Then a route key such as `/api/search` or `GET /api/search` names each call that registers it (`routeCall`).
 * Before the headings, a block that opens with `{` at the end of a line that names `name` runs to its matching close brace
 * (`braceBlocks`), which names a Caddyfile site, snippet, matcher or directive block. Failing a heading too, a Markdown table
 * row whose first cell is `name` (`tableRows`) is that row alone.
 * @param {string} text
 * @param {string} name
 * @returns {string | null}
 */
export function definitionText(text, name) {
	const id = escape(name);
	const patterns = [
		new RegExp(
			`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:def|class|function\\*?|const|let|var|type|interface|enum)\\s+${id}(?![\\w$-])`,
		),
		new RegExp(`^\\s*(?:readonly\\s+)?(?:["']${id}["']|${id})\\s*(?:\\??:|=)(?!=)`),
		new RegExp(`^\\s*(?:(?:public|private|protected|static|async|get|set)\\s+)*${id}\\s*(?:<[^>]*>)?\\(`),
		new RegExp(`^\\s*(?:[\\w$.]*\\(\\s*|\\[\\s*)?["']${id}["']\\s*[,)\\]]`),
		new RegExp(`^\\s*${id}\\s*\\(\\s*\\)\\s*\\{`),
		new RegExp(`^\\s*-\\s+[\\w-]+:\\s*["']?${id}["']?\\s*$`),
	];
	const lines = text.split('\n');
	for (const pattern of patterns) {
		/** @type {{ depth: number; text: string }[]} */
		const blocks = [];
		for (let start = 0; start < lines.length; start += 1) {
			if (!lines[start].includes(name) || !pattern.test(lines[start])) continue;
			if (pattern === patterns[2] && !opensBody(lines, start)) continue;
			let head = start;
			if (pattern === patterns[3] && /^\s*["']/.test(lines[start])) {
				while (head > 0 && (!lines[head].trim() || indent(lines[head]) >= indent(lines[start]))) head -= 1;
				if (lines.slice(head + 1, start).some((line) => line.trim() && !/^\s*(?:#|\/\/)/.test(line))) continue;
			}
			const depth = indent(lines[head]);
			const row = pattern === patterns[3] && head === start && /^\s*[[(]/.test(lines[start]) && closes(lines[start]);
			let end = start + 1;
			while (!row && end < lines.length) {
				const line = lines[end];
				if (line.trim() && (indent(line) < depth || (indent(line) === depth && !/^\s*[)\]}]/.test(line)))) break;
				end += 1;
			}
			blocks.push({ depth, text: lines.slice(head, end).join('\n').trimEnd() });
		}
		const heads = pattern === patterns[1] ? blocks.filter((block) => block.text.includes('\n')) : [];
		const top = heads.filter((block) => block.depth === 0);
		const kept = pattern === patterns[0] ? blocks.filter((block) => block.depth === 0) : top.length ? top : heads;
		if (blocks.length) return (kept.length ? kept : blocks).map((block) => block.text).join('\n');
	}
	const entries = tomlEntries(lines, name);
	if (entries.length) return entries.join('\n');
	const call = routeCall(text, name);
	if (call !== null) return call;
	const blocks = braceBlocks(lines, name);
	if (blocks.length) return blocks.join('\n');
	const heading = new RegExp(`^(#{1,6})\\s+${id}\\s*#*\\s*$`);
	/** @type {string[]} */
	const sections = [];
	for (let start = 0; start < lines.length; start += 1) {
		const level = heading.exec(lines[start])?.[1].length;
		if (!level) continue;
		let end = start + 1;
		while (end < lines.length && (/^(#{1,6})\s/.exec(lines[end])?.[1].length ?? 7) > level) end += 1;
		sections.push(lines.slice(start, end).join('\n').trimEnd());
	}
	if (sections.length) return sections.join('\n');
	const rows = tableRows(lines, name);
	return rows.length ? rows.join('\n') : null;
}

/**
 * Each Markdown table row whose first cell is `name`, as `| a | b |` with every cell trimmed, so a commit that only re-pads
 * the table changes no row. A row opens and ends with `|`, and an escaped `\|` splits no cell. On 2026-11-17 auto-sns-agent
 * ab983c134d re-padded the table of apps/crawler-v3/src/platforms/instagram/engage/EVIDENCE.md and added row L33, which
 * flagged 7 pages under apps/crawler-v3/architecture/instagram-authed-engage/ that cite the file whole, and every recheck
 * that finished changed only `last_verified`, because the rows they quote did not change.
 * @param {readonly string[]} lines
 * @param {string} name
 * @returns {string[]}
 */
function tableRows(lines, name) {
	return lines.flatMap((line) => {
		if (!/^\s*\|.*\|\s*$/.test(line)) return [];
		const cells = line.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim());
		return cells[0] === name ? [`| ${cells.join(' | ')} |`] : [];
	});
}

/** A TOML table header such as `[[procedure]]` or `[procedure.config]`, with its dotted path in group 1. */
const TOML_HEADER = /^\s*\[\[?\s*([\w.-]+)\s*\]\]?\s*(?:#.*)?$/;

/**
 * Each top-level TOML array-of-tables entry whose own `name` key holds `name`, such as the `[[procedure]]` with
 * `name = "m02-land-tick"` in auto-sns-agent apps/infra/komodo/resources/us-metal02/procedures.toml, from its header through
 * its sub-tables such as `[[procedure.config.stage]]` to the next header outside it, such as the next `[[procedure]]`. The
 * `name` key counts only above the entry's first sub-table, and a sub-table names nothing, so the `name = "run"` of every
 * stage names no block. code-text.mjs cuts the `#` comments and the `##` separators the block carries. Until 2026-11-24 no
 * such name resolved, and 6 pages cited that file of 42 procedures whole, so each one-procedure edit flagged all 6, and the
 * 06:10 KST dream run that day kept 4 of them whole.
 * @param {readonly string[]} lines
 * @param {string} name
 * @returns {string[]}
 */
function tomlEntries(lines, name) {
	const key = new RegExp(`^\\s*name\\s*=\\s*(["'])${escape(name)}\\1\\s*(?:#.*)?$`);
	/** @type {string[]} */
	const entries = [];
	for (let start = 0; start < lines.length; start += 1) {
		const path = /^\s*\[\[\s*([\w-]+)\s*\]\]/.exec(lines[start])?.[1];
		if (!path) continue;
		let end = start + 1;
		while (end < lines.length && !TOML_HEADER.test(lines[end])) end += 1;
		if (!lines.slice(start + 1, end).some((line) => key.test(line))) continue;
		while (end < lines.length && (TOML_HEADER.exec(lines[end])?.[1] ?? `${path}.`).startsWith(`${path}.`)) end += 1;
		entries.push(lines.slice(start, end).join('\n').trimEnd());
		start = end - 1;
	}
	return entries;
}

/**
 * A line with its quoted tokens and its `#` comment cut, the comment starting a token as in code-text.mjs `caddyfile`.
 * @param {string} line
 */
const braceCode = (line) => line.replace(/(["`])(?:\\.|(?!\1).)*\1/g, '').replace(/(?:^|\s)#.*$/, '');

/**
 * Each block whose head line ends in `{` and names `name`, from that line to its matching close brace, such as a Caddyfile
 * site `obs.virev.ai {`, a snippet `(crawler_hold) {`, a matcher `@browser {` or a directive `handle /devbox/push {` or
 * `log {`. The name is the whole head or one token of it, such as one address of `a.virev.ai, b.virev.ai {`, and a bare
 * word token names nothing, so the `log` of `log default {` names only the site `log {` blocks. Until 2026-11-03 no
 * Caddyfile name resolved, and domains/architecture/telemetry-map.html cited prod.Caddyfile and staging.Caddyfile whole for
 * their `log` and `/devbox/push` blocks, so in the 7 days to 2026-11-03 07:00Z route and Scalar edits elsewhere in those
 * files flagged it 5 times while the page stated none of them (~/work/wiki-stale-caddyfile-sites/).
 * @param {readonly string[]} lines
 * @param {string} name
 * @returns {string[]}
 */
function braceBlocks(lines, name) {
	/** @type {string[]} */
	const blocks = [];
	for (let start = 0; start < lines.length; start += 1) {
		if (!lines[start].includes(name)) continue;
		const head = /^\s*([^\s#{}][^{}]*?)\s+\{\s*$/.exec(braceCode(lines[start]))?.[1];
		if (!head) continue;
		const tokens = head.split(/[\s,]+/).filter((token) => !/^[A-Za-z_]\w*$/.test(token));
		if (head !== name && !tokens.includes(name)) continue;
		let depth = 0;
		let end = start;
		for (; end < lines.length; end += 1) {
			const code = braceCode(lines[end]);
			depth += (code.match(/\{/g) ?? []).length - (code.match(/\}/g) ?? []).length;
			if (depth <= 0) break;
		}
		blocks.push(lines.slice(start, end + 1).join('\n').trimEnd());
	}
	return blocks;
}

/** An HTTP method that heads a route key such as `GET /api/search`, with its space. */
const METHOD_HEAD = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (?=\/)/;

/**
 * Each call whose first two arguments are an HTTP method string and the route `name`, such as
 * `route("GET", "/api/search", async (r, _p, q) => ...)` in `routes` of apps/chat/server/http.ts, from its line to its close
 * paren, joined, or null when no call registers it. A key `GET /api/search` names the calls of that method, and a bare
 * `/api/search` the calls of every method. A string, its brackets aside, counts no bracket. Until 2026-11-23 no such
 * route resolved, so the pages citing apps/chat/server/http.ts kept `::routes` whole, and that day 9e08c8d5 and e1e99b12
 * changed other routes and flagged domains/devops/sw-factory-threads/system.html and search.html, whose rechecks changed only
 * `last_verified`.
 * A Convex router call `http.route({ path: '/api/x', method: 'POST', handler })` registers its route too, matched by its
 * `path` and, for a `POST /api/x` key, its `method`, because until 2026-12-04 no such route resolved, so 3 pages kept
 * auto-sns-agent convex/http.ts whole, and that day cee371c67d flagged all 3 while it changed no fact they state.
 * @param {string} text
 * @param {string} name
 * @returns {string | null}
 */
export function routeCall(text, name) {
	const method = METHOD_HEAD.exec(name)?.[0].trim();
	const route = name.replace(METHOD_HEAD, '');
	if (!/^\/\S+$/.test(route)) return null;
	const methods = method ?? 'GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS';
	const head = new RegExp(`^\\s*[\\w$.]*\\(\\s*["'](?:${methods})["']\\s*,\\s*["']${escape(route)}["']\\s*[,)]`);
	const objectHead = /^\s*[\w$.]*\.route\(\s*\{/;
	const pathKey = new RegExp(`(?:^|[{,])\\s*path\\s*:\\s*(["'])${escape(route)}\\1\\s*(?=[,}]|$)`, 'm');
	const methodKey = new RegExp(`(?:^|[{,])\\s*method\\s*:\\s*(["'])(?:${methods})\\1`, 'm');
	const lines = text.split('\n');
	/** @type {string[]} */
	const calls = [];
	for (let start = 0; start < lines.length; start += 1) {
		const object = objectHead.test(lines[start]);
		if (!object && (!lines[start].includes(route) || !head.test(lines[start]))) continue;
		let depth = 0;
		let end = start;
		for (; end < lines.length; end += 1) {
			const code = lines[end].replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '');
			depth += (code.match(/[([{]/g) ?? []).length - (code.match(/[)\]}]/g) ?? []).length;
			if (depth <= 0) break;
		}
		const call = lines.slice(start, end + 1).join('\n').trimEnd();
		if (!object || (pathKey.test(call) && methodKey.test(call))) calls.push(call);
		start = end;
	}
	return calls.length ? calls.join('\n') : null;
}

/**
 * The code (`codeText`) of the definition `name` in `text`, a version of `file`, or null when there is no text or no such definition.
 * @param {string | null} text
 * @param {string} name
 * @param {string} file
 * @returns {string | null}
 */
export function definitionCode(text, name, file) {
	const definition = text === null || !text.includes(name.replace(METHOD_HEAD, '')) ? null : definitionText(text, name);
	return definition === null ? null : codeText(definition, file);
}

/**
 * The rows of an array or tuple table `text` that hold the quoted string `value` as an item or a field value, joined, or
 * null when none does. A row opens with `[`, `(` or `{` at the start of a line and runs to its closing line at the same
 * depth. entryKeys (stale-rules.mjs) keys a row by a route it holds, because the youtube, xiaohongshu and contact-benchmark
 * pages name `OPERATION_ROWS` rows in apps/api-portal/src/lib/server/operations.ts by path, such as `/v1/youtube/videos`,
 * never by id, and by a distinctive word, because apps/search/onboarding-orgs.html names `CASCADE_TABLES` rows in
 * convex/search/orgCascade.ts by table, such as `{ table: 'searchContactFindRequests' },`.
 * @param {string} text
 * @param {string} value
 * @returns {string | null}
 */
export function rowsHolding(text, value) {
	const item = new RegExp(`(?:^|[[({,:])\\s*["']${escape(value)}["']\\s*(?=[,)\\]}]|$)`, 'm');
	const lines = text.split('\n');
	/** @type {string[]} */
	const rows = [];
	for (let start = 0; start < lines.length; start += 1) {
		if (!/^\s*[[({]/.test(lines[start])) continue;
		let end = start + 1;
		if (!closes(lines[start]))
			while (end < lines.length && !(indent(lines[end]) === indent(lines[start]) && /^\s*[)\]}]/.test(lines[end]))) end += 1;
		const row = lines.slice(start, Math.min(end + (closes(lines[start]) ? 0 : 1), lines.length)).join('\n');
		if (item.test(row)) rows.push(row.trimEnd());
		start = Math.max(start, end - 1);
	}
	return rows.length ? rows.join('\n') : null;
}
