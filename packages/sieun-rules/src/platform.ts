import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Verdict } from "./guard.ts";
import { SHELLS, effective, expandVars, lex, shellScript, stripHeredocs } from "./shell.ts";

/*
 * Owner rule c230 (2026-11-20, "NEVER EVER FUCKING RUN WITHOUT PROXY JUST STOP FOR NOW"): no crawl or platform read leaves from our
 * own address without the paid proxy. On 11-19 to 11-25 seo's jobs read YouTube, TikTok and Instagram from us-metal02 through yt-dlp,
 * curl and httpx, and no guard refused one. This rule refuses a shell fetcher (curl, wget, yt-dlp, gallery-dl and the like) aimed at a
 * platform host with no proxy flag and no proxy variable. kernel-guard.py refuses the same hosts at the DNS lookup of a Python process,
 * and aside-browser's box Chrome reads the same platform-hosts.json, a copy of sirocco's hosts.json. Image and video CDN hosts and company sites (c272) pass.
 * Hard limit: the owner set this stop himself (c230), and it guards an outside action that got 23 of 24 accounts suspended on 11-19.
 */
/** A suffix entry covers its host and every name under it, an exact entry only its host, and a pattern entry each host its regular
 *  expression fully matches, such as Google search on every country domain. scripts/sync-platform-hosts.py lets no other match in. */
export type HostEntry = { match: "suffix" | "exact"; host: string } | { match: "pattern"; pattern: string };
export type HostList = { platform: HostEntry[]; media: HostEntry[]; code_label: string };

const LIST: HostList = JSON.parse(readFileSync(new URL("./platform-hosts.json", import.meta.url), "utf8"));

function coverer(entry: HostEntry): (host: string) => boolean {
	switch (entry.match) {
		case "pattern": {
			const re = new RegExp(`^(?:${entry.pattern})$`);
			return (host) => re.test(host);
		}
		case "suffix":
			return (host) => host === entry.host || host.endsWith(`.${entry.host}`);
		case "exact":
			return (host) => host === entry.host;
		default: {
			const unknown: never = entry;
			throw new Error(`platform-hosts.json entry ${JSON.stringify(unknown)} has a match the guard cannot apply`);
		}
	}
}

/** sirocco's hosts.json rule (sirocco.egress.host_kind) over `list`: under a media entry only a page-code host is a platform read; else a
 *  host a platform entry covers is one. */
export function platformHostRule(list: HostList): (host: string) => boolean {
	const codeLabel = new RegExp(`^(?:${list.code_label})$`);
	const media = list.media.map(coverer);
	const platform = list.platform.map(coverer);
	return (host) => {
		const h = host.toLowerCase().replace(/\.$/, "");
		if (media.some((covers) => covers(h))) return codeLabel.test(h.split(".")[0]);
		return platform.some((covers) => covers(h));
	};
}

export const isPlatformHost = platformHostRule(LIST);

const FETCHERS = new Set(["curl", "wget", "yt-dlp", "yt_dlp", "youtube-dl", "gallery-dl", "gallery_dl", "http", "https", "xh", "xhs", "aria2c", "lynx", "w3m"]);
const LAUNCHERS = /^(?:uvx|pipx|uv|npx|bunx|python[\d.]*|pypy[\d.]*)$/;
const HINT = /curl|wget|yt[-_]dlp|youtube-dl|gallery[-_]dl|\bhttps?\b|\bxhs?\b|aria2c|lynx|w3m/;
const PROXY_FLAG = /^(?:-x|--proxy|--preproxy|--socks[45]h?|--proxy1\.0|--all-proxy)(?:=|$)|^(?:https?|all)_proxy=|^(?:HTTPS?|ALL)_PROXY=/;
const PROXY_ENV = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"];
const SSH_VALUE = new Set(["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-W", "-b", "-c", "-E", "-m", "-O", "-Q", "-S", "-w"]);
const URL_WORD = /^[a-z][\w+.-]*:\/\/([^/?#:\s@]+@)?(\[[^\]]*\]|[^/?#:\s]+)/i;
const BARE_HOST = /^((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i;
const YT_SEARCH = /^(?:ytsearch|ytsearchdate|ytsearchall)\d*:/i;

/** The platform hosts a word names: a URL, a bare host as curl takes one, or a yt-dlp search prefix. */
function platformTarget(word: string): string | null {
	if (YT_SEARCH.test(word)) return "www.youtube.com";
	const host = URL_WORD.exec(word)?.[2] ?? BARE_HOST.exec(word)?.[1];
	return host && isPlatformHost(host) ? host : null;
}

/** The fetcher a command runs, also through a launcher such as `uvx yt-dlp` or `python3 -m yt_dlp`, or null. */
function fetcher(eff: string[]): string | null {
	const name = basename(eff[0] ?? "");
	if (FETCHERS.has(name)) return name;
	if (!LAUNCHERS.test(name)) return null;
	const found = eff.slice(1).map((w) => basename(w).replace(/@.*$/, "")).find((w) => FETCHERS.has(w));
	return found ?? null;
}

const PREFIX = "global-rules platform guard:";
export const PLATFORM_TAIL =
	"Owner rule c230 allows no crawl or platform read from our own address without the paid proxy. Read it through the crawler API, " +
	"https://crawler.virev.ai/api/live/<platform>/<operation> for a known read or /api/crawl/fetch for any URL, with X-API-Key=$CRAWLER_VENT_KEY, " +
	"x-vent-org-id and X-Virev-Caller (wiki domains/platform-apis/platform-read-hosts.html), or through the paid proxy. Image and video CDN hosts " +
	"and company sites pass (packages/sieun-rules/src/platform-hosts.json).";

function judge(text: string, depth: number, out: Verdict[]): void {
	if (depth > 6) return;
	const { commands, nested } = lex(stripHeredocs(text));
	const vars = new Map<string, string>();
	for (const raw of expandVars(commands, vars)) {
		const eff = effective(raw);
		const assigned = raw.slice(0, raw.length - eff.length);
		const name = basename(eff[0] ?? "");
		if (SHELLS.has(name)) {
			const script = shellScript(eff);
			if (script) judge(script, depth + 1, out);
			continue;
		}
		if (name === "ssh") {
			let i = 1;
			while (i < eff.length && eff[i].startsWith("-")) i += SSH_VALUE.has(eff[i]) ? 2 : 1;
			const remote = eff.slice(i + 1).join(" ");
			if (remote) judge(remote, depth + 1, out);
			continue;
		}
		if (name === "timeout" || name === "xargs" || name === "watch") {
			const rest = eff.slice(1).filter((w) => !w.startsWith("-"));
			if (rest.length) judge(rest.slice(name === "timeout" ? 1 : 0).join(" "), depth + 1, out);
			continue;
		}
		const program = fetcher(eff);
		if (!program) continue;
		if ([...assigned, ...eff].some((w) => PROXY_FLAG.test(w)) || PROXY_ENV.some((k) => vars.get(k) || process.env[k])) continue;
		const host = eff.slice(1).map(platformTarget).find((h) => h !== null);
		if (!host) continue;
		const command = eff.join(" ");
		out.push({ rule: "platform", command, reason: `${PREFIX} \`${command.slice(0, 300)}\` reads ${host} with ${program} from this machine's own address. ${PLATFORM_TAIL}` });
	}
	for (const inner of nested) judge(inner, depth + 1, out);
}

/** One verdict per shell fetcher in `text` that reads a platform host with no proxy. */
export function judgePlatform(text: string): Verdict[] {
	if (!HINT.test(text)) return [];
	const out: Verdict[] = [];
	judge(text, 0, out);
	return out;
}
