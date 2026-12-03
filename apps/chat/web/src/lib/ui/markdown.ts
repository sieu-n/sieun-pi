import DOMPurify from "dompurify";
import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import { emojiOf } from "../api/shared/emoji";
import type { LocalImageSizes } from "../api/types";
import { hueFor } from "./hash";
import { ICONS } from "./icons";

/**
 * Markdown for messages, reports and docs. Output is sanitized HTML that Markdown.svelte mounts and hydrates
 * (mermaid blocks, copy buttons, image lightbox, link and chip clicks).
 *
 * Beyond GFM it renders:
 * - wiki links: `[[path]]`, `[[path|label]]`, `wiki:path`, and links to `<wiki>/page/<path>` or `https://<host>:5184/wiki/<path>`;
 * - artifact links: `job:<name>`, `thread:<id>`, `file:<path>`, carried as `data-target` for the page to open, also bare or alone in a code span;
 * - a job name the context lists, alone in a code span, as its job link; the same name in plain text stays text, since jobs are named
 *   after plain words such as "remind me" (on 11-20 the owner's plain "remind me" rendered as a job pill);
 * - wiki content paths (`apps/llm-wiki/content/<path>`, `~/.pi/wiki/content/<path>`) as wiki links, and bare absolute paths as path pills;
 * - links into this app (`https://<host>:5184/#/c/<id>`) as in-app links that open the conversation in place;
 * - loopback links (`http://localhost:5180/x`, and `localhost:5180/x` written bare) with their port and a server icon in place of a favicon;
 * - board ids such as p12, t3 and d9 when the context names them, as the same chip IdChip draws;
 * - @mentions of known names, as the same chip MentionChip draws;
 * - images from https, data URLs, and local files through the chat server's /api/local-image, and a bare https image URL as the image;
 * - file paths in code spans or bare text (`apps/chat/server/http.ts:42`) as a pill that copies the path;
 * - GitHub pull request, issue and commit URLs as a compact card, and other web links with the site's icon and domain;
 * - GitHub callouts (`> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), task lists, and `<details>`/`<summary>`;
 * - code blocks with a language label, Copy and Open buttons and a fold past CODE_FOLD_LINES lines, and mermaid blocks that draw when they scroll into view;
 * - tables that wrap with a readable floor per column (`columnClass`), scroll sideways with a sticky first column, and open large with a button;
 * - Slack emoji names such as `:eyes:` as the emoji, and in chat message mode every line break as a break, as Slack shows a post.
 * Every other raw HTML tag shows as text.
 */

export type MarkdownContext = {
  /** The chat's board ids and their titles; ids not in the map stay text. */
  board?: { chatId: string; titles: ReadonlyMap<string, string> } | null;
  /** Mention targets by lower-case name, without the @. */
  mentions?: ReadonlyMap<string, { id: string; kind: "person" | "agent" | "channel"; self?: boolean }> | null;
  /** Folder that relative image paths resolve against. */
  cwd?: string;
  /**
   * Chat message mode: bold renders as text, headings as paragraphs, and a single line break as a break. Bold stays text in an agent's post,
   * since agents' bold labels read as slop to the owner.
   */
  plain?: boolean;
  /** In chat message mode, draw bold anyway: the owner's own posts, so what he formatted in the composer shows as he typed it. */
  bold?: boolean;
  /** The names of the jobs whose name alone in a code span becomes a job link; the same name in plain text stays text. */
  jobs?: readonly string[];
  /** Per post author (an agent id): its own board and jobs, which `withAuthor` puts in place of the room's for that author's posts. */
  authors?: ReadonlyMap<string, AuthorContext> | null;
  /** The post's box images' sizes by path (Item `imageSizes`), so each draws its box at the final size before its bytes arrive. */
  imageSizes?: LocalImageSizes;
  /** A test agent's post (Item `imageFrom`): its id, sent with each local image so its /tmp paths read its own /tmp folder. */
  imageFrom?: string;
};
export type AuthorContext = { board?: MarkdownContext["board"]; jobs?: readonly string[] };

/** The context for one post: its author's board and jobs when the room's context has them, else the room's own. */
export function withAuthor(context: MarkdownContext, authorId: string): MarkdownContext {
  const own = context.authors?.get(authorId);
  if (!own) return context;
  return { ...context, board: own.board ?? context.board, jobs: own.jobs ?? context.jobs };
}

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const DEFAULT_WIKI = "https://us-metal02-dev.tail0c093d.ts.net:5184/wiki";
/** The wiki base: `<body data-wiki>`, which the client sets from the server's `Me.wikiBase`, VITE_WIKI_ORIGIN, or the box default. */
export function wikiOrigin(): string {
  const fromBody = typeof document !== "undefined" ? document.body?.dataset.wiki : undefined;
  // import.meta.env is Vite's; the node unit tests of this file run without it.
  return (fromBody || (import.meta.env?.VITE_WIKI_ORIGIN as string | undefined) || DEFAULT_WIKI).replace(/\/+$/, "");
}
export const wikiUrl = (path: string): string => `${wikiOrigin()}/${path.replace(/^\/+/, "")}`;

/** Where an image loads from, or null to show it as text. `from` names the test agent whose own /tmp the path's /tmp is (Item `imageFrom`). */
export function imageSource(href: string, cwd = "", from = ""): string | null {
  if (/^https:\/\//i.test(href) || /^data:image\/(png|jpeg|gif|webp);/i.test(href)) return href;
  if (/^\/api\//.test(href)) return href;
  let path = href;
  if (/^file:\/\//i.test(path)) {
    try {
      path = decodeURIComponent(new URL(path).pathname);
    } catch {
      return null;
    }
  } else if (/^file:/i.test(path)) path = path.slice(5);
  else if (/^[a-z][a-z0-9+.-]*:/i.test(path)) return null;
  if (!path.startsWith("/") && !path.startsWith("~/")) {
    if (!cwd) return null;
    path = `${cwd.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
  }
  return `/api/local-image?path=${encodeURIComponent(path)}${from ? `&from=${encodeURIComponent(from)}` : ""}`;
}

/**
 * The widest a post draws an image and a thumb in css px (prose.css `.md-image`), MessageRow's attached images (`.slack .image img`) and
 * a forwarded post's images (ForwardCard `.images img`). The server sends a copy of the image at that width (server/image-rendition.ts).
 */
export const IMAGE_WIDTH = { image: 480, thumb: 160, attached: 360, forwarded: 240 } as const;

/**
 * A box image or an upload as a copy at `width` css px and at twice that for a 2x screen, so a thread's screenshots move about a tenth of
 * their bytes (server/image-rendition.ts); the full file loads only in the lightbox. Null for a web, wiki or data image, which has no copy.
 */
export function sizedImage(src: string, width: number): { src: string; srcset: string } | null {
  const at = (w: number) => (src.startsWith("/api/local-image?") ? `${src}&w=${w}` : /^\/api\/uploads\/[^?#]+$/.test(src) ? `${src}?w=${w}` : null);
  const one = at(width);
  return one ? { src: one, srcset: `${one} 1x, ${at(width * 2)} 2x` } : null;
}

/**
 * The `src` an image that waits for its `data-src` is built with (held-images.ts): a 1 x 1 transparent GIF. Chromium keeps an `<img>`
 * that is built with no `src`, or with a `srcset`, for the life of the page once Svelte moved it from the page's document into a tree it
 * cloned from a template, and that image keeps the thread pane it sat in after its close. On 11-30 a replay of the owner's day left
 * 264,933 DOM nodes behind 2,488 drawn elements, most of them closed panes held that way (test/channel/detached-dom.spec.ts,
 * ~/work/p466-mac-memory/fix-detached-dom/report.md).
 */
export const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const WEB_LINK = /^(?:https?:\/\/|mailto:)/i;
const ARTIFACT = /^(?:job|thread|file|wiki):/i;
/** A code block longer than this folds behind "Show all N lines". */
export const CODE_FOLD_LINES = 20;
/** A repo-relative or absolute file path with an extension and an optional `:line`, `:line-line` or `:line:col`. */
const PATH_BODY = String.raw`(?:~\/|\.{1,2}\/|\/)?(?:[\w@+-][\w@.+-]*\/)+[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10}(?::\d+(?:[-:]\d+)?)?`;
const FILE_PATH = new RegExp(`^${PATH_BODY}$`);
const PATH_START = new RegExp(`(^|[\\s(])${PATH_BODY}`);
const PATH_AT = new RegExp(`^${PATH_BODY}`);
/** One file name with a line, `markdown.ts:42`, counts as a path inside a code span. */
const FILE_LINE = /^[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,10}:\d+(?:[-:]\d+)?$/;
/** github.com pull requests, issues and commits, with any tab or anchor after them. */
const GITHUB = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(pull|issues|commit)\/(\d+|[0-9a-f]{7,40})(?=$|[/?#])/i;
const CALLOUT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;
const CALLOUT_ICON: Record<string, keyof typeof ICONS> = { note: "info", tip: "info", important: "info", warning: "warning", caution: "warning" };
/** The only raw HTML that renders: a fold and its title, and a line break (in a table cell). Any other tag shows as text. */
const ALLOWED_TAG = /^<(\/?)(details|summary|br)(\s+open(?:="")?)?\s*\/?>$/i;

/** The wiki content folder in a path an agent wrote: auto-sns-agent's old `apps/llm-wiki/content/`, or `~/.pi/wiki/content/` since 11-03. */
const WIKI_CONTENT = /^(?:(?:~|\/(?:home|Users)\/[^/\s]+)\/\.pi\/wiki\/content\/|(?:\/[^\s]*?\/)?apps\/llm-wiki\/content\/)/;
/** A bare absolute path (`/home/x/y`, `~/x`) with at least one folder; a lone `/word` such as `/s` or `and/or` is not one. */
const ABS_PATH = /^(?:~\/|\/(?=[A-Za-z][^\s/]*\/[^\s/]))[^\s<>()[\]`"'*|]+/;
const ABS_PATH_START = /(^|[\s(])(?:~\/|\/[A-Za-z][^\s/]*\/[^\s/])/;
/** A loopback address written without its scheme: `localhost:5180/campaigns`, `127.0.0.1:8080`. */
const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/[^\s<>()`"']*)?/;
const LOOPBACK_START = /(^|[\s(])(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}/;
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])$/i;

/**
 * The content path of a wiki page in every form a chat writes after `wiki:`: `<path>`, `/<path>`, `page/<path>`, `raw/<path>`, any of them
 * under `wiki/`, a `<host>:<port>` in front, or a whole page URL (`https://<host>:5176/page/<path>`, `https://<host>:5184/wiki/<path>`).
 * The `?query` and `#hash` go, since a page is its path. Null when it names no page. After legacy/prime/user-history's `wikiLinkPath`.
 */
export function wikiLinkPath(text: string): string | null {
  let path = text;
  const url = /^https?:\/\//i.test(text);
  if (url) {
    try {
      path = new URL(text).pathname;
    } catch {
      return null;
    }
  } else path = text.replace(/[?#][\s\S]*$/, "").replace(/^(?:[\w-]+\.)*[\w-]+:\d+(?=\/)/, "");
  try {
    path = decodeURIComponent(path).replace(/^\/+/, "");
  } catch {
    return null;
  }
  const route = /^(?:wiki\/(?!api\/)(?:page\/|raw\/)?|page\/|raw\/)/.exec(path);
  if (url && !route) return null;
  const clean = route ? path.slice(route[0].length) : path;
  if (!clean || /\s/.test(clean) || clean.split("/").some((part) => part === ".." || part === ".")) return null;
  return clean;
}

/** A path into the wiki content folder as `wiki:<path>`, or null for any other path. */
function contentTarget(path: string): string | null {
  const content = WIKI_CONTENT.exec(path);
  return content && path.length > content[0].length ? `wiki:${path.slice(content[0].length)}` : null;
}

/** Normalize a link target: wiki URLs and content paths become `wiki:<path>`, artifact forms stay, anything else is null. */
export function artifactTarget(href: string): string | null {
  const wiki = /^https?:\/\/[^/\s]+(?::5176\/(?:wiki\/)?(?:page|raw)\/|:5184\/wiki\/(?:page\/|raw\/)?(?!api\/))([^?#\s]+)/i.exec(href);
  if (wiki) return `wiki:${decodeURIComponent(wiki[1]!)}`;
  if (/^wiki:/i.test(href)) {
    const path = wikiLinkPath(href.slice(5));
    return path ? `wiki:${path}` : null;
  }
  if (/^file:/i.test(href)) return contentTarget(href.slice(5)) ?? `file:${href.slice(5)}`;
  if (ARTIFACT.test(href)) return href.replace(/^(\w+):/, (m) => m.toLowerCase());
  if (/^(?:\/(?:home|Users|tmp)\/|~\/)/.test(href)) return contentTarget(href) ?? `file:${href}`;
  return null;
}

/** A target that a bare word or a lone code span names: an artifact form, a wiki content path or an absolute path. */
function bareTarget(text: string): string | null {
  if (/^(?:wiki|job|thread):\S/.test(text)) return artifactTarget(text);
  if (/^(?:~\/|\/)/.test(text) && ABS_PATH.exec(text)?.[0] === text) return contentTarget(text) ?? `file:${text}`;
  return contentTarget(text);
}

function linkIcon(target: string): string {
  const kind = target.split(":")[0];
  const path =
    kind === "wiki"
      ? '<path d="M5.5 3.5h6l3.5 3.5v9.5h-9.5z"/><path d="M11.5 3.5V7H15"/>'
      : kind === "job"
        ? '<rect x="4" y="6.5" width="12" height="9" rx="3"/><path d="M10 3.5v3"/>'
        : kind === "thread"
          ? '<path d="M4 4.5h12M4 8.5h8"/><path d="M6.5 12v2a2 2 0 0 0 2 2H16"/>'
          : '<path d="M3.5 6A1.5 1.5 0 0 1 5 4.5h3.5l1.5 2h5A1.5 1.5 0 0 1 16.5 8v6.5A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5z"/>';
  return `<svg class="link-icon" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

function artifactLink(target: string, inner: string, extraClass = ""): string {
  const kind = target.split(":")[0]!;
  const href = kind === "wiki" ? ` href="${escapeHtml(wikiUrl(target.slice(5)))}" target="_blank" rel="noopener noreferrer"` : ' href="#" role="link"';
  const title = kind === "file" ? `${target.slice(5)} (click to copy the path)` : target;
  return `<a class="artifact-link ${kind}-link${extraClass}" data-target="${escapeHtml(target)}" title="${escapeHtml(title)}"${href}>${pillText(linkIcon(target), inner)}</a>`;
}

/**
 * A pill's icon and label. A pill wraps as text does, so the icon and the label's first word, a path's first folder, sit in one box that
 * never wraps (prose.css `.link-head`), and the icon never ends a line alone (p535).
 */
function pillText(icon: string, label: string): string {
  const head = /^\/?[^<\s/]*\/?/.exec(label)?.[0] ?? "";
  return `<span class="link-text"><span class="link-head">${icon}${head}</span>${label.slice(head.length)}</span>`;
}

/** A file path as a pill that copies it; the text keeps the `:line`. */
const pathPill = (path: string): string => artifactLink(`file:${path}`, pathParts(escapeHtml(path)), " path-pill");

/**
 * The longest folder name kept on one line: 28 characters of the 12 px mono font are about 200 px, less than a bullet's width in a 360 px
 * phone's thread pane, so a kept folder never pushes the post wider than the screen.
 */
const KEPT_PART = 28;

/**
 * A path with a break chance after each slash, and each folder after the first (which the pill's head holds) in a box that keeps it on one
 * line, so a pill wraps at a slash, not at a hyphen inside a name. A longer name than KEPT_PART may still wrap inside.
 */
const pathParts = (html: string): string =>
  html
    .split(/(?<=\/)/)
    .map((part, i) => (i && part.length <= KEPT_PART ? `<span class="path-part">${part}</span>` : part))
    .join("<wbr>");

/** A break chance after each slash, so a path in a narrow table cell wraps at a folder instead of inside a name. */
const slashBreaks = (html: string): string => html.replaceAll("/", "/<wbr>");

/**
 * How a table column may wrap, from the longest text among its cells: a tiny one (a number, yes or no) stays on one line, a short one
 * (a name, a label, a few words) wraps above a 6rem floor, and a long one (a sentence) above an 11rem floor, so no column shrinks to a
 * word a line.
 * A table whose columns cannot all meet their floor scrolls sideways (prose.css).
 */
export function columnClass(cells: readonly { text: string }[]): "col-tiny" | "col-short" | "col-long" {
  const longest = Math.max(0, ...cells.map((cell) => cell.text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_~]/g, "").trim().length));
  return longest <= 8 ? "col-tiny" : longest <= 32 ? "col-short" : "col-long";
}

/** A shorter label for a long id: a UUID keeps its first 8 characters, and a job conversation keeps its `:n`. */
function shortId(id: string): string {
  return id.replace(/^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, "$1");
}

const GITHUB_MARK =
  '<svg class="gh-mark" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';

/** A GitHub pull request, issue or commit as a compact card: repo, number or short sha, and the link text as its title. */
function githubCard(href: string, match: RegExpExecArray, title: string): string {
  const [, owner, repo, kind, id] = match as unknown as [string, string, string, string, string];
  const ref = kind.toLowerCase() === "commit" ? id.slice(0, 7) : `#${id}`;
  const label = kind.toLowerCase() === "pull" ? "Pull request" : kind.toLowerCase() === "issues" ? "Issue" : "Commit";
  return `<a class="gh-card" data-gh="${escapeHtml(kind.toLowerCase())}" href="${escapeHtml(href)}" title="${escapeHtml(`${label} ${ref} in ${owner}/${repo}`)}" target="_blank" rel="noopener noreferrer">${GITHUB_MARK}<span class="gh-repo">${escapeHtml(`${owner}/${repo}`)}</span><span class="gh-ref">${escapeHtml(ref)}</span>${title ? `<span class="gh-title">${title}</span>` : ""}</a>`;
}

/** The host of a web URL without `www.`, or "" when it does not parse. */
function hostOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** A bare URL's label: its host and path, the middle cut when long. */
function urlLabel(href: string): string {
  try {
    const url = new URL(href);
    const rest = `${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
    const label = `${url.host.replace(/^www\./, "")}${rest}`;
    return label.length > 60 ? `${label.slice(0, 40)}\u2026${label.slice(-16)}` : label;
  } catch {
    return href;
  }
}

/**
 * A web link: GitHub pull requests, issues and commits as a card, a bare image URL as the image, anything else with the site's icon
 * (the favicon, dropped when it fails to load) and, when the text does not say it, the domain.
 */
function webLink(href: string, title: string | null | undefined, text: string, bare: boolean): string {
  const gh = GITHUB.exec(href);
  if (gh) return githubCard(href, gh, bare ? "" : text);
  const app = appLink(href, text, bare);
  if (app) return app;
  if (LOOPBACK_HOST.test(hostOf(href))) {
    const inner = bare ? escapeHtml(urlLabel(href)) : text;
    return `<a class="web-link local-link" href="${escapeHtml(href)}" title="${escapeHtml(title ?? href)}" target="_blank" rel="noopener noreferrer">${SERVER_ICON}<span class="link-text">${inner}</span></a>`;
  }
  if (/^https:\/\//i.test(href)) {
    const path = href.replace(/[?#].*$/, "");
    if (IMAGE_FILE.test(path)) return imageTag(href, bare ? "" : text.replace(/<[^>]*>/g, ""), href, !bare);
  }
  const host = /^https?:/i.test(href) ? hostOf(href) : "";
  const icon = host ? `<img class="favicon" src="https://${escapeHtml(host)}/favicon.ico" alt="" width="14" height="14" loading="lazy">` : "";
  const inner = bare && host ? escapeHtml(urlLabel(href)) : text;
  const domain = host && !bare && !text.toLowerCase().includes(host.toLowerCase()) ? `<span class="link-domain">${escapeHtml(host)}</span>` : "";
  return `<a class="web-link" href="${escapeHtml(href)}" title="${escapeHtml(title ?? href)}" target="_blank" rel="noopener noreferrer">${icon}<span class="link-text">${inner}</span>${domain}</a>`;
}

const SERVER_ICON =
  '<svg class="link-icon" viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="4" width="13" height="5" rx="1.5"/><rect x="3.5" y="11" width="13" height="5" rx="1.5"/><path d="M6.5 6.5h.01M6.5 13.5h.01"/></svg>';

/**
 * A link into this app, `https://<host>:5184/#/c/<conversation>` or the same origin, opens in place: its href keeps only the hash, so the
 * router takes it and no tab opens. A bare one is labeled with the conversation's name when the context knows it.
 */
function appLink(href: string, text: string, bare: boolean): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const here = typeof location !== "undefined" && url.origin === location.origin;
  if (!(here || url.port === "5184") || !url.hash.startsWith("#/") || url.pathname.startsWith("/wiki")) return null;
  const conversation = /^#\/c\/([^/?#]+)/.exec(url.hash)?.[1];
  const label = bare ? escapeHtml(conversation ? conversationName(decodeURIComponent(conversation)) : url.hash.slice(2)) : text;
  return `<a class="artifact-link app-link" href="${escapeHtml(url.hash)}" title="${escapeHtml(href)}">${pillText(linkIcon("thread:"), label)}</a>`;
}

/** `#vent-dev` for a channel and the agent's name for its DM, when the context's mentions name it; else the id. */
function conversationName(id: string): string {
  const agent = id.startsWith("dm_") ? `ag_${id.slice(3)}` : id;
  for (const [name, hit] of mentionTargets() ?? []) {
    if (hit.id === id) return hit.kind === "channel" ? `#${name}` : name;
    if (hit.id === agent) return name;
  }
  return id;
}

/**
 * `data-src` and `data-srcset`: the image loads once the calls he waits on answered (held-images.ts), as its sized copy, and `data-full`
 * is the file the lightbox opens. A box image whose size the server read (the context's `imageSizes`) draws its box at the shown size at once.
 */
function imageTag(src: string, alt: string, source: string, thumb = false): string {
  const sized = sizedImage(src, thumb ? IMAGE_WIDTH.thumb : IMAGE_WIDTH.image);
  const held = sized ? `data-src="${escapeHtml(sized.src)}" data-srcset="${escapeHtml(sized.srcset)}" data-full="${escapeHtml(src)}"` : `data-src="${escapeHtml(src)}"`;
  const load = `${held} src="${BLANK_IMAGE}"`;
  const path = src.startsWith("/api/local-image?") ? new URLSearchParams(src.slice(src.indexOf("?") + 1)).get("path") : null;
  const box = path ? ask("box", path) : "";
  return `<img class="md-image${thumb ? " thumb" : ""}${box ? " sized" : ""}" ${load}${box} alt="${escapeHtml(alt)}" title="${escapeHtml(source)}" loading="lazy" decoding="async" data-source="${escapeHtml(source)}">`;
}

/** The same 13 px glyph MentionChip draws, from the shared icon set. */
function chipGlyph(name: "robot" | "hash"): string {
  return `<svg class="icon" width="13" height="13" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

/** The mode of the render now running. It changes how the whole text parses, so it is part of the render cache's key (`render`). */
let ctx: Pick<MarkdownContext, "plain" | "bold"> = {};
/** The context of the render now running, which only `ASK` and `mentionTargets` read. */
let asking: MarkdownContext = {};
/** What the render now running asked, as question, about, answer in turn; null when the render is not kept. */
let asked: Answer[] | null = null;
type Answer = string | boolean | null;

/** A job name list as a set, kept per list: agent factory had 1,305 live jobs on 11-30, and a post asks once per code span. */
const nameSets = new WeakMap<readonly string[], Set<string>>();
function nameSet(names: readonly string[]): Set<string> {
  let set = nameSets.get(names);
  if (!set) nameSets.set(names, (set = new Set(names)));
  return set;
}

/** Every mention target as one string, kept per map. An equal list in a new map answers with the same string, so kept renders share it. */
const targetKeys = new WeakMap<object, string>();
let lastTargets = "";
function targetsKey(names: NonNullable<MarkdownContext["mentions"]>): string {
  let key = targetKeys.get(names);
  if (key === undefined) {
    key = [...names].map(([name, hit]) => `${name}\u0001${hit.id}\u0001${hit.kind}${hit.self ? "\u0001" : ""}`).join("\u0002");
    if (key === lastTargets) key = lastTargets;
    else lastTargets = key;
    targetKeys.set(names, key);
  }
  return key;
}

/**
 * Every question a render asks of its context. A render reads the context's lists only through `ask`, which notes each answer, so the
 * kept HTML serves any later context that answers the same (`render`): a new job name, board step or image size renders again only the
 * posts that asked about it. Each answer is a string, a boolean or null, which `===` compares.
 */
const ASK = {
  /** Whether a code span's text is one of the context's job names. */
  job: (c: MarkdownContext, name: string) => !!c.jobs && nameSet(c.jobs).has(name),
  /** The chat whose board ids become chips, null for none. */
  board: (c: MarkdownContext) => (c.board ? c.board.chatId : null),
  /** A board id's title, null when the board has no such id. */
  step: (c: MarkdownContext, id: string) => (c.board?.titles.has(id) ? (c.board.titles.get(id) ?? id) : null),
  /** Every mention target, null for none: a post with an @ or a link into this app depends on all of them (`mentionTargets`). */
  mentions: (c: MarkdownContext) => (c.mentions ? targetsKey(c.mentions) : null),
  /** The folder that relative image paths resolve against. */
  cwd: (c: MarkdownContext) => c.cwd ?? "",
  /** The test agent whose own /tmp a local image's /tmp path reads, "" for any other post. */
  from: (c: MarkdownContext) => c.imageFrom ?? "",
  /** The size attributes of a box image whose size the server read, "" for any other. */
  box: (c: MarkdownContext, path: string) => {
    const size = c.imageSizes?.[path];
    return size ? ` width="${size.width}" height="${size.height}" style="--w: ${size.width}; --h: ${size.height}"` : "";
  },
};
function ask<K extends keyof typeof ASK>(question: K, about = ""): ReturnType<(typeof ASK)[K]> {
  const answer = ASK[question](asking, about) as ReturnType<(typeof ASK)[K]>;
  if (!asked) return answer;
  for (let i = 0; i < asked.length; i += 3) if (asked[i] === question && asked[i + 1] === about) return answer;
  asked.push(question, about, answer);
  return answer;
}
/** The mention targets, for the two places that walk the whole map. */
function mentionTargets(): MarkdownContext["mentions"] {
  ask("mentions");
  return asking.mentions;
}
/** Whether a context still answers what a kept render asked. */
function answersSame(notes: readonly Answer[], context: MarkdownContext): boolean {
  for (let i = 0; i < notes.length; i += 3) if (ASK[notes[i] as keyof typeof ASK](context, notes[i + 1] as string) !== notes[i + 2]) return false;
  return true;
}

const wikiLinks: TokenizerAndRendererExtension = {
  name: "wikiLink",
  level: "inline",
  start(src) {
    const i = src.search(/\[\[|(?:^|[^\w/])(?:wiki|thread|job):/);
    return i < 0 ? undefined : src[i] === "[" || /^(?:wiki|thread|job):/.test(src.slice(i)) ? i : i + 1;
  },
  tokenizer(src, tokens) {
    const bracket = /^\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/.exec(src);
    if (bracket) return { type: "wikiLink", raw: bracket[0], path: bracket[1]!.trim(), label: (bracket[2] ?? bracket[1]!).trim() };
    if (this.lexer.state.inLink || /[\w/]$/.test(tokens.at(-1)?.raw ?? "")) return undefined;
    const bare = /^wiki:([^\s<>()[\]`"']+)/.exec(src);
    if (bare) {
      const raw = bare[0].replace(/[.,;:!?]+$/, "");
      return { type: "wikiLink", raw, path: raw.slice(5), label: raw };
    }
    // A bare `thread:<conversation id>` or `job:<name with no spaces>` link, as the board and the briefs write them.
    const other = /^(thread:[\w-]+(?::\d+)?(?:@\d+)?|job:[^\s<>()[\]`"']+)/.exec(src);
    if (!other) return undefined;
    const raw = other[0].replace(/[.,;:!?]+$/, "");
    return { type: "wikiLink", raw, target: raw, label: raw.startsWith("thread:") ? `thread ${shortId(raw.slice(7))}` : raw.slice(4) };
  },
  renderer(token) {
    if (token.target) return artifactLink(String(token.target), escapeHtml(String(token.label)));
    const path = String(token.path);
    if (IMAGE_FILE.test(path)) return imageTag(`${wikiOrigin()}/raw/${path}`, String(token.label), `wiki:${path}`, true);
    return artifactLink(`wiki:${path}`, escapeHtml(String(token.label)));
  },
};

/**
 * `[label](job:name with spaces)`, the form skills/board/references/owner.md asks for: CommonMark ends a link destination at a space, so the
 * link would fall apart into text and a `job:<first word>` link. A link whose target is an artifact form and holds spaces is read whole here,
 * after legacy/prime/user-history's client markdown.
 */
const SPACED_LINK = /^\[([^\]\n]{1,300})\]\(((?:job|thread|wiki|file):[^()\n]{1,500}?)\)/;
const spacedLinks: TokenizerAndRendererExtension = {
  name: "spacedLink",
  level: "inline",
  start(src) {
    const index = src.search(/\[[^\]\n]{1,300}\]\((?:job|thread|wiki|file):[^()\n]* /);
    return index >= 0 ? index : undefined;
  },
  tokenizer(src) {
    const match = SPACED_LINK.exec(src);
    if (!match || !/\s/.test(match[2]!)) return undefined;
    const target = artifactTarget(match[2]!.trim());
    if (!target) return undefined;
    // The label is link text, so a job name or a bare target in it stays text, as in marked's own links.
    const inLink = this.lexer.state.inLink;
    this.lexer.state.inLink = true;
    try {
      return { type: "spacedLink", raw: match[0], target, tokens: this.lexer.inlineTokens(match[1]!) };
    } finally {
      this.lexer.state.inLink = inLink;
    }
  },
  renderer(token) {
    return artifactLink(String(token.target), this.parser.parseInline(token.tokens ?? []));
  },
};

/**
 * A bare path in running text: one with a folder and an extension, such as apps/chat/server/http.ts:42, or any absolute one, such as
 * /home/sieun/work/post-parity/, as a path pill; a path into the wiki content folder as a wiki link; an absolute image path as the image.
 */
const filePaths: TokenizerAndRendererExtension = {
  name: "filePath",
  level: "inline",
  start(src) {
    const indexes = [PATH_START.exec(src), ABS_PATH_START.exec(src)].filter((m) => !!m).map((m) => m.index + m[1]!.length);
    return indexes.length ? Math.min(...indexes) : undefined;
  },
  tokenizer(src, tokens) {
    if (this.lexer.state.inLink || /[^\s(]$/.test(tokens.at(-1)?.raw ?? "")) return undefined;
    const m = PATH_AT.exec(src);
    const raw = m?.[0].replace(/[.,;:!?]+$/, "");
    if (raw && FILE_PATH.test(raw) && !/^[\w@.+-]/.test(src.slice(raw.length))) {
      const target = /^(?:~\/|\/)/.test(raw) ? artifactTarget(raw) : contentTarget(raw);
      return { type: "filePath", raw, path: raw, target: target?.startsWith("wiki:") || (target && IMAGE_FILE.test(raw)) ? target : null };
    }
    const abs = ABS_PATH.exec(src)?.[0].replace(/[.,;:!?]+$/, "");
    if (!abs) return undefined;
    const target = artifactTarget(abs);
    return { type: "filePath", raw: abs, path: abs, target: target?.startsWith("wiki:") || IMAGE_FILE.test(abs) ? target : null };
  },
  renderer(token) {
    const path = String(token.path);
    const target = token.target ? String(token.target) : null;
    if (target && IMAGE_FILE.test(path)) {
      const src = target.startsWith("wiki:") ? `${wikiOrigin()}/raw/${target.slice(5)}` : imageSource(path, ask("cwd"), ask("from"));
      if (src) return imageTag(src, path.split("/").at(-1) ?? path, path, true);
    }
    return target ? artifactLink(target, escapeHtml(path)) : pathPill(path);
  },
};

/** `localhost:5180/campaigns` written without its scheme, as the same loopback link `http://localhost:5180/campaigns` gets. */
const loopbackLinks: TokenizerAndRendererExtension = {
  name: "loopbackLink",
  level: "inline",
  start(src) {
    const m = LOOPBACK_START.exec(src);
    return m ? m.index + m[1]!.length : undefined;
  },
  tokenizer(src, tokens) {
    if (this.lexer.state.inLink || /[^\s(]$/.test(tokens.at(-1)?.raw ?? "")) return undefined;
    const raw = LOOPBACK.exec(src)?.[0].replace(/[.,;:!?]+$/, "");
    return raw ? { type: "loopbackLink", raw } : undefined;
  },
  renderer(token) {
    return webLink(`http://${String(token.raw)}`, null, escapeHtml(String(token.raw)), true);
  },
};

const boardIds: TokenizerAndRendererExtension = {
  name: "boardId",
  level: "inline",
  start(src) {
    const m = /(^|[^\w])[pstd]\d+\b/.exec(src);
    return m ? m.index + m[1]!.length : undefined;
  },
  tokenizer(src, tokens) {
    if (this.lexer.state.inLink) return undefined;
    const m = /^[pstd]\d+\b/.exec(src);
    if (!m || /\w$/.test(tokens.at(-1)?.raw ?? "")) return undefined;
    const chatId = ask("board");
    const title = chatId === null ? null : ask("step", m[0]);
    return title === null ? undefined : { type: "boardId", raw: m[0], id: m[0], chatId, title };
  },
  renderer(token) {
    const id = String(token.id);
    const chatId = String(token.chatId);
    const title = String(token.title);
    return `<button type="button" class="id-chip" style="--h:${hueFor(`${chatId}:${id}`)}" data-board-id="${escapeHtml(id)}" data-chat-id="${escapeHtml(chatId)}" title="${escapeHtml(title)}"><span class="dot"></span>${escapeHtml(id)}</button>`;
  },
};

const mentions: TokenizerAndRendererExtension = {
  name: "mention",
  level: "inline",
  start(src) {
    const m = /(^|[^\w])@[\w-]/.exec(src);
    return m ? m.index + m[1]!.length : undefined;
  },
  tokenizer(src, tokens) {
    if (this.lexer.state.inLink || /\w$/.test(tokens.at(-1)?.raw ?? "") || !/^@\w/.test(src)) return undefined;
    const names = mentionTargets();
    if (!names) return undefined;
    const head = src.slice(1).toLowerCase();
    let key = "";
    for (const known of names.keys()) {
      if (known.length > key.length && head.startsWith(known) && !(/\w$/.test(known) && /^\w/.test(head.slice(known.length)))) key = known;
    }
    if (!key) return undefined;
    const name = src.slice(1, 1 + key.length);
    const hit = names.get(key)!;
    return { type: "mention", raw: `@${name}`, name, id: hit.id, kind: hit.kind, self: !!hit.self };
  },
  renderer(token) {
    const kind = String(token.kind);
    const text = kind === "person" ? `@${String(token.name)}` : String(token.name);
    const glyph = kind === "agent" ? chipGlyph("robot") : kind === "channel" ? chipGlyph("hash") : "";
    return `<button type="button" class="inline-chip mention${token.self ? " self" : ""}" data-mention-kind="${escapeHtml(kind)}" data-mention-id="${escapeHtml(String(token.id))}">${glyph}<span class="text">${escapeHtml(text)}</span></button>`;
  },
};

/** A Slack emoji name, `:white_check_mark:`, as its emoji; a name the table does not know stays text. */
const shortcodes: TokenizerAndRendererExtension = {
  name: "shortcode",
  level: "inline",
  start(src) {
    const m = /:[\w+-]+:/.exec(src);
    return m ? m.index : undefined;
  },
  tokenizer(src) {
    const m = /^:([\w+-]+):/.exec(src);
    const hit = m ? emojiOf(m[1]!) : undefined;
    return m && hit ? { type: "shortcode", raw: m[0], char: hit.char, name: m[1] } : undefined;
  },
  renderer(token) {
    return `<span class="emoji" title=":${escapeHtml(String(token.name))}:">${escapeHtml(String(token.char))}</span>`;
  },
};

const marked = new Marked({
  gfm: true,
  async: false,
  extensions: [spacedLinks, wikiLinks, filePaths, loopbackLinks, boardIds, mentions, shortcodes],
  walkTokens(token) {
    // A GitHub callout: a quote whose first line is `[!NOTE]` and the like. The marker comes off the first paragraph.
    if (token.type !== "blockquote") return;
    const quote = token as Tokens.Blockquote & { callout?: string };
    const first = quote.tokens[0];
    if (first?.type !== "paragraph") return;
    const marker = CALLOUT.exec((first as Tokens.Paragraph).text);
    if (!marker) return;
    quote.callout = marker[1]!.toLowerCase();
    const inline = (first as Tokens.Paragraph).tokens;
    const lead = inline[0];
    if (lead?.type === "text") {
      const text = lead as Tokens.Text;
      text.text = text.text.replace(/^\[![a-z]+\][ \t]*\n?/i, "");
      text.raw = text.raw.replace(/^\[![a-z]+\][ \t]*\n?/i, "");
      if (!text.text) inline.shift();
    }
    if (inline[0]?.type === "br") inline.shift();
    if (!inline.length) quote.tokens.shift();
  },
  renderer: {
    html({ text }) {
      return text.split(/(<\/?[a-z][^<>]*>)/i).map((part) => (ALLOWED_TAG.test(part) ? part.toLowerCase().replace(/\s*\/?>$/, ">") : escapeHtml(part))).join("");
    },
    blockquote(token) {
      const kind = (token as Tokens.Blockquote & { callout?: string }).callout;
      if (!kind) return false;
      const title = kind.charAt(0).toUpperCase() + kind.slice(1);
      const icon = `<svg class="callout-icon" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[CALLOUT_ICON[kind]!]}</svg>`;
      return `<div class="callout callout-${kind}" role="note" data-callout="${kind}"><p class="callout-title">${icon}${title}</p>${this.parser.parse(token.tokens)}</div>\n`;
    },
    listitem(item) {
      if (!item.task) return false;
      return `<li class="task-item${item.checked ? " done" : ""}">${this.parser.parse(item.tokens)}</li>\n`;
    },
    codespan({ text }) {
      // A code span that is exactly one target or one job name is its link, since the chats write `wiki:<path>` and job names in backticks.
      const target = ask("job", text) ? `job:${text}` : bareTarget(text);
      if (target && !(target.startsWith("file:") && IMAGE_FILE.test(target))) return artifactLink(target, escapeHtml(text));
      return FILE_PATH.test(text) || FILE_LINE.test(text) ? pathPill(text) : `<code>${slashBreaks(escapeHtml(text))}</code>`;
    },
    table(token) {
      const columns = token.header.map((_, i) => columnClass([token.header[i]!, ...token.rows.map((row) => row[i]).filter((cell) => cell !== undefined)]));
      const cell = (c: Tokens.TableCell, i: number) => {
        const tag = c.header ? "th" : "td";
        return `<${tag} class="${columns[i]}"${c.align ? ` align="${c.align}"` : ""}>${this.parser.parseInline(c.tokens)}</${tag}>`;
      };
      const head = `<thead><tr>${token.header.map(cell).join("")}</tr></thead>`;
      const body = token.rows.length ? `<tbody>${token.rows.map((row) => `<tr>${row.map(cell).join("")}</tr>`).join("\n")}</tbody>` : "";
      const sticky = columns[0] !== "col-long" ? " sticky-first" : "";
      const label = `Table, ${token.header.length} columns, ${token.rows.length} rows`;
      return `<div class="table-block"><div class="table-wrap" tabindex="0" role="region" aria-label="${label}"><table class="${sticky.trim()}">${head}${body}</table></div><button type="button" class="table-open" data-open-table="${escapeHtml(token.raw.trim())}" aria-label="Open table" title="Open table"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS.expand}</svg></button></div>\n`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const target = artifactTarget(href);
      if (target) {
        const path = target.replace(/^\w+:/, "");
        if (IMAGE_FILE.test(path)) {
          const src = target.startsWith("wiki:") ? `${wikiOrigin()}/raw/${path}` : imageSource(path, ask("cwd"), ask("from"));
          if (src) return imageTag(src, tokens.map((t) => t.raw).join("") || path, href, true);
        }
        return artifactLink(target, text);
      }
      const raw = tokens.map((t) => t.raw).join("");
      if (WEB_LINK.test(href)) return webLink(href, title, text, raw === href || `mailto:${raw}` === href);
      return `<span class="path-link" title="${escapeHtml(href)}">${text}</span>`;
    },
    image({ href, title, text }) {
      const target = /^(?:wiki|file):/.test(href) ? artifactTarget(href) : null;
      const src = target?.startsWith("wiki:") ? `${wikiOrigin()}/raw/${target.slice(5)}` : imageSource(href, ask("cwd"), ask("from"));
      if (!src) return `<span class="inert-image">Image: ${escapeHtml(text || href)}</span>`;
      return imageTag(src, text, title || href);
    },
    code({ text, lang }) {
      const language = (lang ?? "").split(/\s/)[0]!.toLowerCase();
      if (language === "mermaid") {
        return `<div class="code-block diagram-block" data-diagram="mermaid"><div class="code-head"><span class="code-lang">diagram</span><span class="code-actions"><button type="button" data-diagram-expand>Expand</button><button type="button" data-diagram-toggle>Source</button><button type="button" data-copy>Copy</button></span></div><p class="diagram-error" hidden></p><div class="diagram-slot"></div><pre hidden><code class="language-mermaid">${escapeHtml(text)}</code></pre></div>\n`;
      }
      const lines = text.split("\n").length;
      const fold = lines > CODE_FOLD_LINES;
      const more = fold ? `<button type="button" class="code-more" data-expand data-lines="${lines}" aria-expanded="false">Show all ${lines} lines</button>` : "";
      return `<div class="code-block${fold ? " folded" : ""}"><div class="code-head"><span class="code-lang">${escapeHtml(language || "text")}</span><span class="code-actions"><button type="button" data-open-code>Open</button><button type="button" data-copy>Copy</button></span></div><pre tabindex="0"><code${language ? ` class="language-${escapeHtml(language)}"` : ""}>${escapeHtml(text)}</code></pre>${more}</div>\n`;
    },
    checkbox({ checked }) {
      // No space after the box: its right margin is the gap, so a task's text lines up with a plain bullet's (prose.css).
      return `<input type="checkbox" disabled${checked ? " checked" : ""}>`;
    },
    strong({ tokens }) {
      return ctx.plain && !ctx.bold ? this.parser.parseInline(tokens) : false;
    },
    heading({ tokens }) {
      return ctx.plain ? `<p>${this.parser.parseInline(tokens)}</p>\n` : false;
    },
  },
});

const PURIFY = {
  ADD_ATTR: [
    "target", "data-target", "data-board-id", "data-chat-id", "data-mention-kind", "data-mention-id", "data-copy", "data-diagram", "data-diagram-toggle", "data-diagram-expand",
    "data-source", "data-expand", "data-lines", "data-callout", "data-gh", "data-open-table", "data-open-code",
  ],
  ADD_TAGS: ["button", "details", "summary"],
};

/** One DOMPurify set up once, since `sanitize(html, config)` parses the config again on every post. */
let purifier: ReturnType<typeof DOMPurify> | undefined;
function sanitize(html: string): string {
  if (typeof window === "undefined") return html;
  if (!purifier) {
    purifier = DOMPurify(window);
    purifier.setConfig(PURIFY);
  }
  return purifier.sanitize(html);
}

/** One kept render of a text: its mode, what it asked of its context (`ASK`) and the HTML. */
type Kept = { mode: number; asked: readonly Answer[]; html: string };
const ASKED_NOTHING: readonly Answer[] = [];
/**
 * The kept renders, by the text itself, one per mode. No part of the context is in the key: until 11-30 the key held every job name of
 * the room's agents, 10 to 28 KB a key, so 848 kept renders took 16.5 MB after the owner's 248 opens, and each new job rendered every row
 * on the page again (~/work/p466-mac-memory/md-cache/report.md). A render whose answers changed is replaced, so no stale one stays.
 */
const cache = new Map<string, Kept[]>();
/** How many texts were parsed since the page loaded, for test/channel/markdown-cache.test.ts; a kept render adds none. */
export const parses = { count: 0 };

function render(text: string, context: MarkdownContext, inline: boolean): string {
  const mode = (inline ? 3 : 0) + (context.plain ? (context.bold ? 2 : 1) : 0);
  const renders = cache.get(text);
  let at = -1;
  if (renders) for (at = renders.length - 1; at >= 0 && renders[at]!.mode !== mode; ) at--;
  if (at >= 0 && answersSame(renders![at]!.asked, context)) return renders![at]!.html;
  parses.count++;
  const notes: Answer[] = [];
  ctx = asking = context;
  asked = notes;
  let html: string;
  try {
    html = sanitize(inline ? marked.parseInline(text.replace(/\r\n?/g, "\n"), { async: false, breaks: true }) : marked.parse(text, { async: false, breaks: !!context.plain }));
  } finally {
    ctx = asking = {};
    asked = null;
  }
  const kept: Kept = { mode, asked: notes.length ? notes : ASKED_NOTHING, html };
  if (at >= 0) renders![at] = kept;
  else if (renders) renders.push(kept);
  else {
    cache.set(text, [kept]);
    if (cache.size > 3000) cache.delete(cache.keys().next().value!);
  }
  return html;
}

/** A link a post previews as a card under its text: a wiki page, or a web page as Slack unfurls it. */
export type PreviewLink = { kind: "wiki"; path: string } | { kind: "web"; url: string };

/**
 * A web link Slack would unfurl and the text draws as a plain link: not a GitHub card, an image, a loopback address or a link into this
 * app, which the text already draws as a card, the image or a pill.
 */
function unfurlable(href: string): boolean {
  if (!/^https?:\/\//i.test(href) || GITHUB.test(href) || IMAGE_FILE.test(href.replace(/[?#].*$/, ""))) return false;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return false;
  }
  if (LOOPBACK_HOST.test(url.hostname) || url.port === "5184") return false;
  return !(typeof location !== "undefined" && url.origin === location.origin);
}

const previewCache = new Map<string, PreviewLink[]>();
/**
 * The links a text previews, in order and once each. A wiki page it links (`[label](wiki:<path>)`, `wiki:<path>`, `[[path]]`, a wiki URL
 * or a content path) gets a card, as legacy/prime/user-history's WikiEmbeds does; an image is not a page. Every other web link gets one,
 * as Slack unfurls every link in a message by default (docs.slack.dev/messaging/unfurling-links-in-messages). A link in code gets none.
 */
export function previewLinks(text: string): PreviewLink[] {
  if (!/wiki|\[\[|content\/|https?:\/\//.test(text)) return [];
  const hit = previewCache.get(text);
  if (hit) return hit;
  const links: PreviewLink[] = [];
  const wiki = (target: unknown) => {
    const path = typeof target === "string" && target.startsWith("wiki:") ? target.slice(5) : null;
    if (path && !IMAGE_FILE.test(path) && !links.some((l) => l.kind === "wiki" && l.path === path)) links.push({ kind: "wiki", path });
  };
  const web = (href: string) => {
    const url = href.replace(/#.*$/, "");
    if (unfurlable(url) && !links.some((l) => l.kind === "web" && l.url === url)) links.push({ kind: "web", url });
  };
  marked.walkTokens(marked.lexer(text), (token) => {
    const t = token as Tokens.Generic;
    if (t.type === "link") {
      const target = artifactTarget(String(t.href));
      if (target) wiki(target);
      else web(String(t.href));
    } else if (t.type === "wikiLink") wiki(t.target ?? `wiki:${String(t.path)}`);
    else if (t.type === "spacedLink" || t.type === "filePath") wiki(t.target);
    else if (t.type === "codespan") wiki(bareTarget(String(t.text)));
  });
  previewCache.set(text, links);
  if (previewCache.size > 3000) previewCache.delete(previewCache.keys().next().value!);
  return links;
}

/** Block markdown to sanitized HTML. */
export function renderMarkdown(text: string, context: MarkdownContext = {}): string {
  return render(text, context, false);
}

/** A post with each kind of block and inline markdown, which `warmMarkdown` renders once. */
const WARM_TEXT = [
  "# Heading", "Some **bold**, _em_, ~~gone~~, `code`, a [link](https://example.com), <https://example.com/x>, wiki:notes/a, [[notes/b]], :eyes:, p12 and @someone.",
  "- one\n- [ ] two\n  1. three", "> [!NOTE]\n> quote", "| a | b |\n|---|---|\n| 1 | 2 |", "```ts\nconst x = 1;\n```", "<details><summary>more</summary>\n\ntext\n</details>",
  "apps/chat/server/http.ts:42 and localhost:5180/x", "---", "Line one\nline two",
].join("\n\n");

/**
 * Renders `WARM_TEXT` once as a chat post and keeps nothing, so the page's first posts find marked's rules and DOMPurify set up. main.ts
 * runs it in a task of its own while IndexedDB reads the kept pages: on 11-25 the first render of a reload's 3 posts took 30 ms of the 164
 * to 196 ms task that mounted #1124-cost-management at CPU rate 1, and 40 ms of 800 ms at rate 4 (~/work/p300-channel-open/trace-summary.md).
 * One render is enough, since both modes and inline text share the rules: four renders took 52 to 70 ms at rate 1 and 177 ms at rate 4.
 */
export function warmMarkdown(): void {
  ctx = { plain: true };
  try {
    sanitize(marked.parse(WARM_TEXT, { async: false, breaks: true }));
  } finally {
    ctx = {};
  }
}

/** Inline markdown only (links, code, bold, chips, line breaks), for one-line rows and the owner's own bubbles. */
export function renderInline(text: string, context: MarkdownContext = {}): string {
  return render(text, context, true);
}
