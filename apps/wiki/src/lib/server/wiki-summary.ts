import type { Stats } from 'node:fs';
import path from 'node:path';
import { deriveTitleFromPath } from './session-artifact-index';
import type { WikiPageSummary } from './wiki';
import { parseFrontmatter } from './wiki-frontmatter';
import {
	extractHtmlHeadings,
	extractHtmlHrefs,
	extractHtmlTitle,
	makeHtmlExcerpt,
	makeSearchText,
	META_COMMENT,
	parseHtmlMeta,
} from './wiki-html';

/**
 * The JSON round trip copies every string the summary keeps. V8 stores a substring of a long string
 * as a pointer into it, so one heading or excerpt kept the whole 64 KiB read alive: 28 KB per page
 * held, against 9 KB after the copy (4,071 sampled pages).
 */
export function summarize(content: string, wikiPath: string, fileStat: Stats): WikiPageSummary {
	const extension = path.extname(wikiPath).slice(1).toLowerCase() || 'text';
	const isHtml = extension === 'html';
	const meta = isHtml ? parseHtmlMeta(content) : parseFrontmatter(content);

	const summary: WikiPageSummary = {
		path: wikiPath,
		title: isHtml
			? (meta.title ?? extractHtmlTitle(content) ?? deriveTitleFromPath(wikiPath))
			: extractTitle(content, wikiPath),
		kind: extension,
		size: fileStat.size,
		updated: fileStat.mtime.toISOString(),
		headings: isHtml ? extractHtmlHeadings(content) : extractHeadings(content),
		links: isHtml
			? extractHtmlHrefs(content)
					.map((href) => normalizeLinkTarget(href, wikiPath))
					.filter((target): target is string => Boolean(target))
			: extractLinks(content, wikiPath),
		excerpt: isHtml ? makeHtmlExcerpt(content) : makeExcerpt(content),
		searchText: makeSearchText(content, isHtml),
		meta,
		firstH1Text: isHtml ? (extractHtmlTitle(content) ?? undefined) : undefined,
	};
	const srcs = isHtml ? namedFiles(content, wikiPath) : [];
	if (srcs.length) summary.srcs = srcs;
	return JSON.parse(JSON.stringify(summary)) as WikiPageSummary;
}

/** A wiki URL that names a content path whole, such as `/wiki/raw/apps/x/chart.png` or `/page/apps/x/notes.html`. */
export const WIKI_URL = /^(\/(?:wiki\/)?(?:raw|page)\/)([^?#]*)/;
/** Attributes that hold words for a reader, so a file name there is no link, such as a figure's caption or a citation's note. */
export const READER_TEXT_ATTRS = /\s(?:alt|title|caption|note|aria-label)\s*=\s*(?:"[^"]*"|'[^']*')/gi;
/** A run of path characters that ends in a file extension, such as `../run/chart.png` or `/raw/ev/run.txt`. */
const PATH_TOKEN = /[\w./%~@+-]*\.[A-Za-z][\w]*/g;
const TAG = /<[a-zA-Z][^>]*>/g;

/** The content path a link or src value opens: a `/raw/` or `/page/` URL names it whole, and any other value is read from `page`'s folder. */
export function fileTarget(raw: string, page: string): string | null {
	const url = WIKI_URL.exec(raw.trim());
	if (!url) return normalizeLinkTarget(raw, page);
	try {
		const target = path.posix.normalize(decodeURIComponent(url[2]));
		return target && target !== '.' && !target.startsWith('../') ? target : null;
	} catch {
		return null;
	}
}

/** The content path a meta value names, read from the content root as the meta `sources` list writes it, or as a `/raw/` URL. */
export function rootTarget(raw: string): string | null {
	const value = raw.trim();
	if (WIKI_URL.test(value)) return fileTarget(value, '');
	const bare = value.replace(/[?#].*$/, '');
	return /^[\w%~@+-][\w./%~@+-]*$/.test(bare) && !bare.split('/').includes('..') ? bare : null;
}

/** Every string in a parsed meta value, such as each entry of `sources`, also inside an object such as `{ "path": ... }`. */
function metaStrings(value: unknown, out: string[] = []): string[] {
	if (typeof value === 'string') out.push(value);
	else if (Array.isArray(value)) for (const item of value) metaStrings(item, out);
	else if (value && typeof value === 'object') for (const item of Object.values(value)) metaStrings(item, out);
	return out;
}

/**
 * The content paths a page names where a file move must repoint them: each path in a tag's attributes but a reader's words, as a
 * `/raw/` or `/page/` URL or read from the page's folder, each markdown link of a markdown page, and each string of an HTML page's
 * meta comment, such as a `sources` entry. Why: on 2026-12-05 a move of .txt files missed pages that cited them only as
 * `<wiki-cite src="/raw/...">` and in meta `sources`, so the move answered relinked [] and the old /raw/ URLs answered 404.
 */
export function fileRefs(content: string, page: string): string[] {
	const refs = new Set<string>();
	const add = (target: string | null) => target && refs.add(target);
	const meta = /\.html?$/i.test(page) ? META_COMMENT.exec(content) : null;
	if (meta) {
		try {
			for (const value of metaStrings(JSON.parse(meta[1]))) add(rootTarget(value));
		} catch {
			// A meta comment that is no JSON names nothing.
		}
	}
	const body = meta ? content.slice(0, meta.index) + content.slice(meta.index + meta[0].length) : content;
	for (const [tag] of body.matchAll(TAG)) for (const [token] of tag.replace(READER_TEXT_ATTRS, ' ').matchAll(PATH_TOKEN)) add(fileTarget(token, page));
	if (!meta && !/\.html?$/i.test(page)) for (const [, target] of body.matchAll(/\]\(([^)\s]+)/g)) add(fileTarget(target, page));
	return [...refs];
}

/**
 * The files other than pages that a page may name, kept in the index as `srcs` so a file move (wiki-write.ts moveFile) finds the
 * page: fileRefs, plus each content-root path in a tag's attributes, a reader's words included, since `searchText` holds no tag attributes.
 */
function namedFiles(content: string, page: string): string[] {
	const files = new Set(fileRefs(content, page));
	for (const [tag] of content.matchAll(TAG)) for (const [token] of tag.matchAll(PATH_TOKEN)) {
		const target = rootTarget(token);
		if (target) files.add(target);
	}
	return [...files].filter((file) => !/\.html?$/i.test(file));
}

function extractTitle(content: string, relativePath: string): string {
	const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
	if (heading) return heading;
	return deriveTitleFromPath(relativePath);
}

function extractHeadings(content: string): string[] {
	return Array.from(content.matchAll(/^#{1,4}\s+(.+)$/gm))
		.map((match) => match[1]?.trim())
		.filter((heading): heading is string => Boolean(heading))
		.slice(0, 20);
}

function extractLinks(content: string, sourcePath: string): string[] {
	const links = new Set<string>();
	// Strip code first: link syntax inside ``` fences ``` or `inline code` is documentation
	// (e.g. a page explaining `[[wikilinks]]`), not a navigational link — don't index it.
	const text = stripMarkdownCode(content);
	for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
		const normalized = normalizeLinkTarget(match[1] ?? '', sourcePath);
		if (normalized) links.add(normalized);
	}
	for (const match of text.matchAll(/\[\[([^\]]+)\]\]/g)) {
		const normalized = normalizeLinkTarget(match[1] ?? '', sourcePath);
		if (normalized) links.add(normalized);
	}
	return Array.from(links);
}

function stripMarkdownCode(content: string): string {
	return content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
}

export function normalizeLinkTarget(rawTarget: string, sourcePath: string): string | null {
	let target = rawTarget.trim().replace(/^<|>$/g, '').split(/\s+/)[0] ?? '';
	if (!target || target.startsWith('#')) return null;
	if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
	// Absolute paths are app routes (e.g. /graph, /api, /lint), not content links —
	// leave them for the browser, don't resolve or rewrite them.
	if (target.startsWith('/')) return null;

	target = target.split('#')[0]?.split('?')[0] ?? '';
	try {
		target = decodeURIComponent(target);
	} catch {
		return null;
	}

	target = target.replace(/\\/g, '/').replace(/^\/+/, '');
	for (const prefix of ['apps/llm-wiki/content/']) {
		if (target.startsWith(prefix)) target = target.slice(prefix.length);
	}

	const sourceDir = path.posix.dirname(sourcePath);
	const joined = target.startsWith('/') ? target : path.posix.join(sourceDir === '.' ? '' : sourceDir, target);
	const normalized = path.posix.normalize(joined);
	if (!normalized || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) return null;
	return normalized;
}

function makeExcerpt(content: string): string {
	return content
		.replace(/^#{1,6}\s+/gm, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 260);
}
