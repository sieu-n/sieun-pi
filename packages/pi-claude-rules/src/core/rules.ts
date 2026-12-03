import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/*
 * Loads a repo's .claude/rules/*.md the way Claude Code does. A rule with no `paths:` front matter loads at session start, and a
 * rule with `paths:` globs loads the first time the session reads or edits a file they match. Prime only loads AGENTS.md, so
 * before this no Prime session saw auto-sns-agent's 25 rule files, testing-rules.md included. The user rules in ~/.claude/rules
 * apply in every repo, as in Claude Code, with their globs read against the touched file's repo, or the home folder outside one.
 *
 * Cache: the session cwd's unscoped rules go in one message that the `context` hook puts first on every model call, the same
 * text each time, so the cached prefix holds on every turn kind and after a compaction. A scoped rule, or an unscoped rule of
 * another repo the session touches, is appended to the tool result that touched it, so earlier context never changes.
 *
 * The first call of a context stores that message's text in the session, and every later call sends the stored text until a
 * compaction. A worker start reads the rule files again, so before 12-03 a session reloaded after a .claude/rules edit got a new
 * message 0 and wrote its whole history to the cache again. On 12-03 seven reloads after one auto-sns-agent rule edit did so
 * (~/.prime/agent/logs/prompt-breaks.jsonl, index 0, 17,758 to 18,087 characters). A rule that was edited or added since the
 * stored text reaches the session on the result of its next call that touches the repo, like a scoped rule.
 */

export const CUSTOM_TYPE = "claude-rules";

export interface Rule {
	file: string;
	paths: RegExp[] | null;
	globs: string[];
	body: string;
}

/** The `paths:` globs of a rule's front matter, as a list or one string, and the body after it. */
export function parseRule(file: string, text: string): Rule {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
	const body = (match ? text.slice(match[0].length) : text).trim();
	const globs: string[] = [];
	let found = false;
	if (match) {
		const lines = match[1]!.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const head = lines[i]!.match(/^paths\s*:\s*(.*)$/);
			if (!head) continue;
			found = true;
			const inline = head[1]!.trim();
			if (inline) globs.push(...splitGlobs(inline.replace(/^\[([\s\S]*)\]$/, "$1")));
			else for (let j = i + 1; j < lines.length && /^\s*(-|$)/.test(lines[j]!); j++) globs.push(lines[j]!.replace(/^\s*-?\s*/, ""));
		}
	}
	const clean = globs.map((g) => g.trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean);
	return { file, globs: clean, paths: found && clean.length ? clean.map(globRegex) : null, body };
}

/** A comma-separated glob list, cut only at commas outside `{...}`. */
function splitGlobs(list: string): string[] {
	const out = [""];
	let braces = 0;
	for (const ch of list) {
		if (ch === "," && !braces) out.push("");
		else {
			if (ch === "{") braces++;
			if (ch === "}" && braces) braces--;
			out[out.length - 1] += ch;
		}
	}
	return out;
}

/** A glob as Claude Code reads it: `**` spans folders, `*` and `?` stay in one, `{a,b}` picks one. */
export function globRegex(glob: string): RegExp {
	let out = "";
	let braces = 0;
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i]!;
		if (ch === "*" && glob[i + 1] === "*") {
			const slash = glob[i + 2] === "/";
			out += slash ? "(?:.*/)?" : ".*";
			i += slash ? 2 : 1;
		} else if (ch === "*") out += "[^/]*";
		else if (ch === "?") out += "[^/]";
		else if (ch === "{") {
			braces++;
			out += "(?:";
		} else if (ch === "}" && braces) {
			braces--;
			out += ")";
		} else if (ch === "," && braces) out += "|";
		else out += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
	}
	try {
		return new RegExp(`^${out}$`);
	} catch {
		return /(?!)/;
	}
}

/** Every .md file under <root>/.claude/rules, subfolders and links included, in path order, each with its size and change time. */
function ruleFiles(root: string): { path: string; stamp: string }[] {
	const files: { path: string; stamp: string }[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const path = join(dir, name);
			const stat = statSync(path, { throwIfNoEntry: false });
			if (stat?.isDirectory()) walk(path);
			else if (stat?.isFile() && name.endsWith(".md")) files.push({ path, stamp: `${path}:${stat.size}:${stat.mtimeMs}` });
		}
	};
	walk(join(root, ".claude", "rules"));
	return files;
}

/** The rules of <root>/.claude/rules, in path order. */
export function readRules(root: string): Rule[] {
	return ruleFiles(root).map(({ path }) => parseRule(path, readFileSync(path, "utf8")));
}

export function render(rule: Rule): string {
	const scope = rule.paths ? `, loaded because this session touched a file matching ${rule.globs.join(", ")}` : "";
	return `Contents of ${rule.file} (rule from .claude/rules${scope}). Follow it:\n\n${rule.body}`;
}

/** A rule whose file changed after the start-up message took its copy. */
function renderChanged(rule: Rule): string {
	return render(rule).replace(/\)\. Follow it:/, "; the file changed after the copy at the start of this context, and this text replaces that copy). Follow it:");
}

const hashes = new WeakMap<Rule, string>();
/** A hash of a rule's rendered text, so a stored start-up message can tell which rules it holds as they read now. */
function ruleHash(rule: Rule): string {
	let hash = hashes.get(rule);
	if (!hash) hashes.set(rule, (hash = createHash("sha256").update(render(rule)).digest("hex").slice(0, 16)));
	return hash;
}

/** Paths a command or cell names: words with a slash, read against the folder they run in. */
export function namedPaths(text: string, cwd: string): string[] {
	const out = new Set<string>();
	for (const found of text.matchAll(/(?:~|\$HOME)?[\w.@+\-/]*\/[\w.@+\-/]*/g)) {
		if (text[found.index - 1] === ":") continue;
		const path = found[0].replace(/^(?:~|\$HOME)(?=\/)/, homedir()).replace(/\/+$/, "");
		if (!/\w/.test(path)) continue;
		out.add(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
	}
	return [...out];
}

type CellSteps = (code: string, start: string) => { code: string; cwd: string }[];
export interface KernelCwd {
	cellStart(ctx: unknown): string;
	cellSteps: CellSteps;
}

type Input = Record<string, unknown>;
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The files a tool call reads, edits or names, with an ipython cell read part by part in the cwd each part runs in. */
export function touchedPaths(toolName: string, input: Input, sessionCwd: string, kernel: KernelCwd, ctx: unknown): string[] {
	const paths: string[] = [];
	for (const key of ["path", "file_path"]) {
		const value = text(input[key]);
		if (value) paths.push(resolve(sessionCwd, value.replace(/^~(?=\/)/, homedir())));
	}
	const code = text(input.code);
	const named: string[] = [];
	if (toolName === "ipython" && code) for (const step of kernel.cellSteps(code, kernel.cellStart(ctx))) named.push(...namedPaths(step.code, step.cwd));
	const command = text(input.command);
	if (command) named.push(...namedPaths(command, sessionCwd));
	// A word in code may be a path relative to a folder a shell `cd` moved to, so only a file that exists counts.
	return [...paths, ...named.filter((path) => existsSync(path))];
}

type Entry = { type?: string; customType?: string; data?: unknown };
type Ctx = { cwd?: string; sessionManager?: { getBranch?(): Entry[] } };

/** A start-up message: its text, null when no rule applied, and the hash of each rule file in it. */
export interface Startup {
	text: string | null;
	held: Record<string, string>;
}

/** The start-up message an entry stored, or null for an entry of another kind, such as the files a tool result appended. */
function storedStartup(entry: Entry): Startup | null {
	if (entry.type !== "custom" || entry.customType !== CUSTOM_TYPE || typeof entry.data !== "object" || entry.data === null) return null;
	const { startup, held } = entry.data as { startup?: unknown; held?: unknown };
	if (!(startup === null || typeof startup === "string") || typeof held !== "object" || held === null) return null;
	if (!Object.values(held).every((hash) => typeof hash === "string")) return null;
	return { text: startup, held: held as Record<string, string> };
}

/** No rules, as one value, so two reads of a folder without rule files compare equal. */
const NONE: Rule[] = [];

/**
 * One session's rules: the start-up message, and which appended rules its context still holds. A host that serves many contexts, as
 * pi-host does, keeps one instance with `follow` set and passes each context's own set to `newRules`.
 */
export class SessionRules {
	private roots = new Map<string, string | null>();
	private rules = new Map<string, { stamp: string; rules: Rule[] }>();
	private prefix: (Startup & { cwd: string; from: readonly Rule[][] }) | null = null;
	private appended: Set<string> | null = null;
	private kernel: KernelCwd;
	private home: string;
	private follow: boolean;

	/**
	 * `home` holds the user rules in `.claude/rules`. With `follow`, a rule file that was edited, added or removed is read again at the
	 * next call. Without it a repo's files are read once, so one session's start-up text never changes.
	 */
	constructor(kernel: KernelCwd, home: string, options: { follow?: boolean } = {}) {
		this.kernel = kernel;
		this.home = home;
		this.follow = options.follow === true;
	}

	/** The user rules, which apply in every repo. */
	userRules(): Rule[] {
		return statSync(join(this.home, ".claude", "rules"), { throwIfNoEntry: false })?.isDirectory() ? this.rulesOf(this.home) : NONE;
	}

	/** The nearest folder at or above `dir` that holds .claude/rules. */
	rootOf(dir: string): string | null {
		const seen: string[] = [];
		let root: string | null = null;
		for (let at = dir; ; at = dirname(at)) {
			const known = this.roots.get(at);
			if (known !== undefined) {
				root = known;
				break;
			}
			seen.push(at);
			if (statSync(join(at, ".claude", "rules"), { throwIfNoEntry: false })?.isDirectory()) {
				root = at;
				break;
			}
			if (dirname(at) === at) break;
		}
		for (const at of seen) this.roots.set(at, root);
		return root;
	}

	/** Read through the real path, so a repo reached through a link, such as /Users/sieunpark on us-metal02, is one repo. */
	rulesOf(root: string): Rule[] {
		const real = realpathSync(root);
		const kept = this.rules.get(real);
		if (kept && !this.follow) return kept.rules;
		const files = ruleFiles(real);
		const stamp = files.map((file) => file.stamp).join("\n");
		if (kept?.stamp === stamp) return kept.rules;
		const rules = files.map(({ path }) => parseRule(path, readFileSync(path, "utf8")));
		this.rules.set(real, { stamp, rules });
		return rules;
	}

	/** The unscoped rules of the session cwd's repo, read once so the text stays the same for the whole session, or until a file changes with `follow`. */
	startup(cwd: string): Startup {
		if (!this.follow && this.prefix?.cwd === cwd) return this.prefix;
		const root = this.rootOf(cwd);
		const from = [root ? this.rulesOf(root) : NONE, this.userRules()];
		if (this.prefix?.cwd === cwd && this.prefix.from.every((rules, at) => rules === from[at])) return this.prefix;
		const always = from[0]!.filter((rule) => !rule.paths);
		const files = new Set(always.map((rule) => rule.file));
		const user = from[1]!.filter((rule) => !rule.paths && !files.has(rule.file));
		const parts = [
			always.length ? `Project rules from ${join(realpathSync(root!), ".claude", "rules")} that apply to all work in this repo:\n\n${always.map(render).join("\n\n")}` : "",
			user.length ? `User rules from ${join(realpathSync(this.home), ".claude", "rules")} that apply in every repo:\n\n${user.map(render).join("\n\n")}` : "",
		].filter(Boolean);
		const held = Object.fromEntries([...always, ...user].map((rule) => [rule.file, ruleHash(rule)]));
		this.prefix = { cwd, text: parts.length ? parts.join("\n\n") : null, held, from };
		return this.prefix;
	}

	/** The start-up message the current context's first call stored, the first one after the last compaction, or null before that call. */
	stored(ctx: Ctx): Startup | null {
		let found: Startup | null = null;
		for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
			if (entry.type === "compaction") found = null;
			else found ??= storedStartup(entry);
		}
		return found;
	}

	/** The start-up message of the context `ctx` is in: the stored one, or the files' text now with `store` set for the caller to keep. */
	contextStartup(ctx: Ctx): { startup: Startup; store: boolean } {
		const stored = this.stored(ctx);
		if (stored) return { startup: stored, store: false };
		const { text, held } = this.startup(ctx.cwd ?? process.cwd());
		return { startup: { text, held }, store: true };
	}

	/** The rules appended since the last compaction, rebuilt from the session's entries after a reload, resume or fork. */
	appendedSet(ctx: Ctx): Set<string> {
		if (this.appended) return this.appended;
		const set = new Set<string>();
		for (const entry of ctx.sessionManager?.getBranch?.() ?? []) {
			if (entry.type === "compaction") set.clear();
			if (entry.type === "custom" && entry.customType === CUSTOM_TYPE) for (const file of (entry.data as { files?: string[] })?.files ?? []) set.add(file);
		}
		return (this.appended = set);
	}

	/** A compaction starts a new context, whose start-up message comes from the rule files as they are now. */
	compacted(): void {
		this.appended = new Set();
		this.prefix = null;
		this.rules.clear();
	}

	/** The files a tool call names (`touchedPaths`), with an ipython cell read in this session's kernel cwd. */
	touched(toolName: string, input: Input, ctx: Ctx): string[] {
		return touchedPaths(toolName, input, ctx.cwd ?? process.cwd(), this.kernel, ctx);
	}

	/**
	 * Rules a tool call's paths bring in that the context does not hold yet, which are then added to `appended`. `appended` is the files
	 * the context holds from earlier calls: the session's own set, or the set a host keeps for the context that made the call.
	 */
	newRules(toolName: string, input: Input, ctx: Ctx, appended: Set<string> = this.appendedSet(ctx)): Rule[] {
		return this.rulesFor(this.touched(toolName, input, ctx), ctx, appended);
	}

	/** `newRules` for paths the caller picked, such as only the files a call wrote. */
	rulesFor(paths: readonly string[], ctx: Ctx, appended: Set<string>): Rule[] {
		const start = (this.stored(ctx) ?? this.startup(ctx.cwd ?? process.cwd())).held;
		const out = new Map<string, Rule>();
		const user = this.userRules();
		const add = (rules: Rule[], rel: string) => {
			for (const rule of rules) {
				if (start[rule.file] === ruleHash(rule) || appended.has(rule.file) || out.has(rule.file)) continue;
				if (!rule.paths || rule.paths.some((re) => re.test(rel))) out.set(rule.file, rule);
			}
		};
		for (const path of paths) {
			const root = this.rootOf(dirname(path));
			const rel = relative(root ?? this.home, path).split(sep).join("/");
			if (!rel) continue;
			if (root && !rel.startsWith("..")) add(this.rulesOf(root), rel);
			add(user, rel.startsWith("..") ? path.split(sep).join("/").replace(/^\//, "") : rel);
		}
		for (const file of out.keys()) appended.add(file);
		return [...out.values()];
	}
}

export function register(pi: Pick<ExtensionAPI, "on" | "appendEntry">, kernel: KernelCwd, home = homedir()): void {
	const session = new SessionRules(kernel, home);
	pi.on("context", (event, ctx) => {
		let text: string | null;
		try {
			const { startup, store } = session.contextStartup(ctx as Ctx);
			text = startup.text;
			if (store) pi.appendEntry(CUSTOM_TYPE, { startup: startup.text, held: startup.held });
		} catch {
			return undefined;
		}
		if (!text) return undefined;
		return { messages: [{ role: "custom", customType: CUSTOM_TYPE, content: text, display: false, timestamp: 0 } as never, ...event.messages] };
	});
	pi.on("tool_result", (event, ctx) => {
		let rules: Rule[];
		try {
			rules = session.newRules(event.toolName, event.input, ctx as Ctx);
		} catch {
			return undefined;
		}
		if (!rules.length) return undefined;
		pi.appendEntry(CUSTOM_TYPE, { files: rules.map((rule) => rule.file) });
		const held = session.stored(ctx as Ctx)?.held ?? {};
		return { content: [...event.content, { type: "text", text: rules.map((rule) => (rule.file in held ? renderChanged(rule) : render(rule))).join("\n\n") }] };
	});
	pi.on("session_compact", () => session.compacted());
}
