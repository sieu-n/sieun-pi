// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../../../utils/http1-fetch/http1-fetch.mjs";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { FlaggedSlice, PrecheckOutput } from "../../src/shared/chat-duties.ts";
import { BoxBrowser } from "./box-browser.ts";
import { light } from "../../../../../apps/chat/scripts/duties/light.ts";

/**
 * The api-portal agent's "Portal UI stays clean" precheck (`node --import tsx scripts/duties/portal-sloppy-ui.ts`). No model call, no spend.
 * The owner, #1128-api-portal-v2-dev p26 (mx1xxorj, 11-29), on the local Email finder that showed a red "Failed" row and the raw server text
 * "Balance $0.0000, but this costs $0.0500. Top up at http://localhost:5175/settings/billing": "these type of sloppy shitty UI. totally
 * overhaul, remove. 철저하게 지워. make it your Duty."
 * Each run makes a fresh Clerk org on the staging (development) Clerk instance with CHECK_EMAIL as its admin, so the org has $0 and only the
 * default key the portal makes on its first load. It signs the box Chrome (headful on Xvfb, c177) in with a Clerk sign-in ticket, then walks
 * every signed-in page of the portal rail (auto-sns-agent apps/api-portal/src/lib/rail/rows.ts, v1 and v2 rows), of the Playground's
 * sub-sidebar and of the API explorer at each network of src/lib/v2/catalog.ts, in five states. It leaves out the public API reference
 * /docs (NOT_WALKED). It reads a page once Clerk has loaded and <main> shows no loading skeleton:
 *   empty: the fresh org, with $0, no runs and empty lists.
 *   low_balance: the run pages, with an input filled and the run button pressed at $0, the case of the owner's screenshot.
 *   failed_call: $0.05 of test credit through the Convex /api/test/seed route, then one Instagram run in the explorer on a handle that does not exist.
 *   after_failed_call: the pages that list past calls, after those runs.
 *   no_key: the key revoked on the keys page, then the run pages pressed again.
 * The Instagram DMs page is opened and never pressed, because a press there can send a DM. At $0 every press is refused, and the one failed
 * call costs at most the $0.05 test credit, which goes with the org.
 * The org is deleted at the end, and Clerk's organization.deleted makes staging Convex drop its rows (convex/org/mirror.ts). A run also deletes
 * orgs an earlier run left behind (ORG_NAME, older than LEFTOVER_MS).
 * It counts sloppy_ui_spots, the spots that break the owner's p22, p26, p50, p77 and p111 rules (`classify`), with n the page visits it read. A run that never
 * signed in or read no page writes no metric and a source_error item, so it reads not measured. SLOPPY_UI_BASE points it at another portal,
 * such as the local dev portal https://us-metal02-dev.tail0c093d.ts.net:15175, which uses the same Clerk instance. Each spot also goes to
 * SPOTS_FILE (default ~/work/api-portal/sloppy-ui/duty/latest.json) with its page screenshot under ~/work/api-portal/sloppy-ui/duty/<run>/.
 * The card's one light (`sloppyLights`) is that count at 0, and its label names the portal the run walked. A run that read no page reads amber
 * "not measured", and so does a count of 0 from a run that missed a page or a state, with how many in the value. The duty's
 * definition is portal-sloppy-ui.duty.json beside this file; its helper line sets SLOPPY_UI_BASE to the dev portal, where the owner
 * reviews the v2 pages in this cycle (#1128-api-portal-v2-dev p11, 11-29: "primiarily deploy to local unless specified").
 */

export const STAGING_BASE = "https://staging-api.virev.ai";
const REPO = process.env.LLM_WIKI_REPO || join(homedir(), "Documents/Github/auto-sns-agent");
const OUT_DIR = join(homedir(), "work/api-portal/sloppy-ui/duty");
/** The duty's own user on the staging (development) Clerk instance, the one user Vent's portal-ui-duty caller may touch. */
export const CHECK_EMAIL = "portal-ui-duty+clerk_test@konti.bot";
export const ORG_NAME = "Sloppy UI duty";
const LEFTOVER_MS = 2 * 3_600_000;
const SHOT_KEEP_MS = 7 * 86_400_000;
/** The box's own Vent, which holds the dev instance's secret; the duty reaches Clerk only through its clerk-dev integration
 *  as the local-only caller portal-ui-duty (auto-sns-agent apps/vent/src/vent/tables/callers_tests.py). */
const VENT_CLERK = `${(process.env.VENT_URL || "http://127.0.0.1:8791").replace(/\/$/, "")}/clerk-dev/v1`;
const VENT_KEY = "vk_loc_dev_portal-ui-duty";

export type State = "empty" | "low_balance" | "failed_call" | "after_failed_call" | "no_key";
export type SpotKind = "raw_error" | "url_text" | "money_decimals" | "explainer_caption" | "red_box" | "off_style_button" | "off_style_card" | "policy_note"
  | "describe_fill_box" | "empty_state_form" | "shortfall_button" | "page_balance";

/** A color the page computed, as 0-255 channels and alpha 0-1 (the browser converts oklch and color-mix through a canvas). */
export type Rgba = [number, number, number, number];
/** One element with its own text: the text nodes directly in it (`own`), its whole text (`full`) and where it sits. */
export interface TextRead { own: string; full: string; tag: string; cls: string; color: Rgba; size: number;
  /** Inside a button or link, where a listed price is fine and a danger tone is a button's own. */
  control: boolean;
  /** Inside a table row or a list item: a row of data, never a caption. */
  row: boolean;
  /** Inside a radio or checkbox choice: the choice's own line on what it gets, which the owner asked for (p160 mx2cv9nr). */
  choice?: boolean;
  /** Right after an input or a title (the element or one of its two parents follows one). */
  under: boolean;
  heading: boolean;
  /** Inside a run's result body (ResultPanel below its header), where a creator's own bio text can hold a URL. */
  data?: boolean }
/** An element with a background or border that has a hue. */
export interface BoxRead { text: string; tag: string; cls: string; bg: Rgba; border: Rgba; borderWidth: number }
/** A clickable element: whether it looks like a button (a fill or a border) and whether a shared part drew it. */
export interface ButtonRead { text: string; cls: string; look: boolean; shared: boolean }
/** A bordered, rounded block of card size that is not @virev/ui's Card ([data-card]). */
export interface CardRead { text: string; cls: string }
export interface PageRead { url: string; status?: number; texts: TextRead[]; boxes: BoxRead[]; buttons: ButtonRead[]; cards: CardRead[];
  /** A form that stands in for an empty list: a field in a card titled "New ...", in a card with a centered intro line above it, or in
   *  [data-empty-state]. The owner, #1128-api-portal-v2-dev p111 (mx26365u, 11-30), on the Instagram DMs page that showed its composer
   *  card when it had no conversation: "remove the weird badly desgined form that shows when each tab is empty". An empty list shows
   *  nothing or one short line, and the page's action stays in its header. Holds the card's title or intro text. */
  emptyForms?: string[] }
export interface Spot { page: string; state: State; kind: SpotKind; text: string; shot?: string }
export interface Visit { page: string; state: State; shot?: string; error?: string; spots: Spot[] }

// ── The rules ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Raw server text: JSON, an Error: line, a stack frame, an HTTP status, an API error code or a JS value printed as text. */
export const RAW_ERROR: readonly RegExp[] = [
  /^\s*[{[]\s*"/,
  /"[\w-]+"\s*:\s*["{[\d]/,
  /\b[A-Za-z]*Error:/,
  /\bInternal (?:Server )?Error\b/,
  /\bat\s+[\w$.<>]+\s+\(?\S+:\d+:\d+\)?/,
  /\bHTTP\s?[1-5]\d\d\b/,
  /\(\s*[45]\d\d\s*\)/,
  /\b(?:status|code)\s*:?\s*[45]\d\d\b/i,
  /\b[a-z]+(?:_[a-z]+)*_(?:error|required|failed|exceeded|unavailable|invalid|denied|paused|limited|refused|timeout|balance|api_key)\b/,
  /\b(?:not_found|bad_request|unauthorized|forbidden|no_api_key|invalid_api_key|rate_limited)\b/,
  /\[object Object\]/,
  /^(?:undefined|null|NaN)$/,
  /\b(?:Failed to fetch|fetch failed|ECONNREFUSED|ETIMEDOUT|Unexpected token|Uncaught)\b/,
];
export const URL_TEXT = /\bhttps?:\/\/\S+|\b(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/\S*)?/i;
export const MONEY_DECIMALS = /\$\s?\d[\d,]*\.\d{3,}/;
/** A listed price names its unit, as "$0.0005 per call" or "$0.40 / 1k". */
export const PER_UNIT = /(?:\/\s?|\bper\s(?:\d[\d,]*\s)?|\ba\s)(?:call|request|req|result|row|profile|email|search|page|lookup|item|post|creator|account|message|dm|input|1k|1,000|k)s?\b|\beach\b|\badds\b/i;
/** A price badge alone, as "$0.0005" or "+$0.0005" beside an option. */
export const PRICE_BADGE = /^\+?\$\d+\.\d+$/;
/** Zeros past the cents, as "$0.0500" or "$0.0010": never a price as it should be written. */
export const PADDED_MONEY = /\$\s?\d[\d,]*\.\d{2}\d*?0\b/;
/** A limit or policy note nobody asked for, and an ask-for-more or contact-us link. The owner, #1128-api-portal-v2-dev p50 (mx211ozz, 11-29),
 *  on the keys page line "Up to 100 requests a minute, shared by all keys. Ask for more": "이거 없애". The limit lives in the API docs and the
 *  429 answer. A refusal's own label, such as "Too many calls this minute", names no number and passes. */
export const POLICY_NOTE: readonly RegExp[] = [
  /\b[\d,]+\s+(?:requests?|calls?|req)\s*(?:a|per|\/)\s*(?:second|sec|minute|min|hour|day|month)\b/i,
  /\bshared (?:by|across|between) (?:all )?(?:your |its |the )?(?:api )?keys\b/i,
  /\brate[- ]limit/i,
  /\b(?:fair use|usage policy|quota)\b/i,
  /\b(?:ask for (?:more|a higher|an increase)|request (?:more|a higher|an increase)|contact (?:us|support|sales)|talk to (?:us|sales)|get in touch|reach out)\b/i,
  /^(?:need more|questions)\?$/i,
];
/** A box that turns a typed sentence into a form's values. The owner, #1128-api-portal-v2-dev p77 (mx22zc0k, 11-30), on the platform page
 *  picker's sparkle "Describe what you need" box with its "Fill the form" button: "이 개 병신같은거 싹 지워". A page starts at its fields. */
export const DESCRIBE_FILL: readonly RegExp[] = [
  /\bdescribe (?:what|who) (?:you|they)\b/i,
  /\bdescribe (?:the |your )?(?:creators|people|accounts|segment|list|audience|call|endpoint)\b/i,
  /\bfill (?:in |out )?the form\b/i,
  /\b(?:in|with) (?:a|one) sentence\b/i,
];
/** A button or line that sells the missing money in place of the action. The owner, #1128-api-portal-v2-dev p144 (mx283oow, 11-30), on
 *  the Email finder's "Add $1.00 to run": "Add $1.00 to run 이딴거 넣지 말라니까? 클릭하면 팝업으로 유도해 즉시 결제 가능한 팝업으로". Run
 *  stays Run, and its click opens the pay popup when the balance is short. */
export const SHORTFALL_BUTTON = /\badd \$\s?[\d,]+(?:\.\d+)?(?:\s+\w+){0,2}\s+(?:to|and)\s+(?:run|buy|start|resume|continue|search|send|find|download|unlock)\b/i;
/** A "Balance $0.00" line on a page. The same post: "remove bullshit text like Balance $0.00 (show in bottom-left of sidebar instead". The
 *  balance shows once, in the rail, outside the <main> this duty reads; Billing is the one page about it. */
export const PAGE_BALANCE = /^(?:your |api )?balance:?\s+-?\$\s?[\d,]+(?:\.\d+)?$/i;
const BALANCE_PAGE = /^\/settings\/billing\b/;
const NOTE_WORDS = 40;
/** An HTTP method badge in the endpoint lists, whose red DELETE is no error state. */
const METHOD_BADGE = /^(?:GET|POST|PUT|PATCH|DELETE)$/;
const CAPTION_WORDS = 8;
const MUTED_CLASS = /\btext-(?:ink-muted|ink-faint|ink-soft|muted|faint)\b/;

const words = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const clip = (text: string, max = 200): string => text.replace(/\s+/g, " ").trim().slice(0, max);

/** Hue in degrees, saturation and lightness 0-1. */
export function hsl([r, g, b]: Rgba): [number, number, number] {
  const [R, G, B] = [r / 255, g / 255, b / 255];
  const max = Math.max(R, G, B), min = Math.min(R, G, B), l = (max + min) / 2, d = max - min;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === R ? ((G - B) / d + 6) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
  return [h * 60, s, l];
}
/** A red or pink: rose hues from 330 to 15 degrees with some saturation, seen at all (alpha over 0.04). */
export function isRedPink(color: Rgba): boolean {
  const [h, s] = hsl(color);
  return color[3] > 0.04 && s >= 0.3 && (h >= 330 || h <= 15);
}
/** A grey lighter than body ink, or a muted text class. */
export function isMuted(color: Rgba, cls: string): boolean {
  const [, s, l] = hsl(color);
  return MUTED_CLASS.test(cls) || (s < 0.2 && l >= 0.33 && l <= 0.8);
}

/** The spots one page read holds, one per kind and text. */
export function classify(read: PageRead, page: string, state: State, shot?: string): Spot[] {
  const found = new Map<string, Spot>();
  const add = (kind: SpotKind, text: string) => {
    const spot: Spot = { page, state, kind, text: clip(text), ...shot ? { shot } : {} };
    const key = `${kind}\u0000${spot.text}`;
    if (!found.has(key)) found.set(key, spot);
  };
  if (read.status && read.status >= 400) add("raw_error", `the page answered HTTP ${read.status}`);
  for (const t of read.texts) {
    if (RAW_ERROR.some(re => re.test(t.own))) add("raw_error", t.full || t.own);
    if (URL_TEXT.test(t.own) && !t.data) add("url_text", t.full || t.own);
    const price = t.control || PER_UNIT.test(t.full) || PRICE_BADGE.test(t.full);
    if (MONEY_DECIMALS.test(t.own) && (!price || PADDED_MONEY.test(t.own))) add("money_decimals", t.full || t.own);
    if (t.under && !t.control && !t.row && !t.choice && !t.heading && t.size <= 14 && isMuted(t.color, t.cls) && words(t.full) > CAPTION_WORDS) add("explainer_caption", t.full);
    if (!t.control && !METHOD_BADGE.test(t.own) && isRedPink(t.color) && hsl(t.color)[2] < 0.7) add("red_box", `red text: ${t.full || t.own}`);
    const note = words(t.full) <= NOTE_WORDS ? t.full || t.own : t.own;
    if (!t.data && POLICY_NOTE.some(re => re.test(note))) add("policy_note", note);
    if (!t.data && DESCRIBE_FILL.some(re => re.test(note))) add("describe_fill_box", note);
    if (!t.data && SHORTFALL_BUTTON.test(note)) add("shortfall_button", note);
    if (!t.data && !BALANCE_PAGE.test(page) && PAGE_BALANCE.test(t.full.trim())) add("page_balance", t.full);
  }
  for (const box of read.boxes) {
    if (box.text && !METHOD_BADGE.test(box.text) && (isRedPink(box.bg) || (box.borderWidth >= 1 && isRedPink(box.border)))) add("red_box", box.text);
  }
  for (const button of read.buttons) {
    if (button.look && !button.shared && button.text) add("off_style_button", button.text);
    if (DESCRIBE_FILL.some(re => re.test(button.text))) add("describe_fill_box", button.text);
    if (SHORTFALL_BUTTON.test(button.text)) add("shortfall_button", button.text);
  }
  for (const card of read.cards) add("off_style_card", card.text);
  for (const form of read.emptyForms ?? []) add("empty_state_form", form);
  return [...found.values()];
}

// ── The pages ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Pages the walk leaves out. /docs is the public API reference (owner #1128-api-portal-v2-dev p154, mx2cuck0), where error codes,
 *  per-call prices and the auth note are the reference itself, so its read gave 42 of the 46 spots on 11-30. */
export const NOT_WALKED: readonly string[] = ["/docs"];

/** The signed-in pages of the rail and the Playground's sub-sidebar (railTs holds both files), and the explorer at each v2 network
 *  (/dashboard/api/<network> answers 308 to it), in rail order with no repeats. */
export function railPages(railTs: string, catalogTs: string): string[] {
  const hrefs = [...railTs.matchAll(/(?:page\(|href:\s*)[`'](\/[^'`$]*)[`']/g)].map(match => match[1]!);
  const explorer = /const EXPLORER = '([^']+)'/.exec(railTs)?.[1];
  const list = /V2_PLATFORMS\b[^=]*=\s*\[([\s\S]*?)\n\];/.exec(catalogTs)?.[1] ?? "";
  const platforms = explorer ? [...list.matchAll(/\bid: '([a-z_]+)'/g)].map(match => `${explorer}?platform=${match[1]}`) : [];
  const queries = explorer ? [...railTs.matchAll(/\$\{EXPLORER\}(\?[a-z=0-9&]+)/g)].map(match => `${explorer}${match[1]}`) : [];
  return [...new Set(["/dashboard", ...hrefs, ...explorer ? [explorer] : [], ...queries, ...platforms])].filter(page => !NOT_WALKED.includes(page));
}

/** A run page: the input to fill and the button to press. The DM page is never pressed, because a press there can send a DM.
 *  `open` is the no-usage view's action that opens the form: until its first run the Email finder shows the shared EmptyScreen,
 *  whose replay has no real input, and the 12-01 run failed to fill it ("Element is not an <input>"). */
export interface RunSpec { page: string; fill?: string; label?: RegExp; button: RegExp; open?: RegExp }
export const RUN_PAGES: readonly RunSpec[] = [
  { page: "/playground/email-finder", open: /^Find (?:an email|emails)$/, label: /handle/i, fill: "mrbeast", button: /^Find emails/ },
  { page: "/dashboard/explorer?platform=instagram", label: /handle or profile link/i, fill: "natgeo", button: /^Run\b/ },
];
export const FAILED_CALL: RunSpec = { page: "/dashboard/explorer?platform=instagram", label: /handle or profile link/i, fill: "zz_no_such_account_4417", button: /^Run\b/ };
/** measured: on 11-30 the explorer's Instagram Creator run, with its default 84 posts, opened the pay popup at a $0.01 balance, so the
 *  failed call never ran; $0.05 covers it. The credit goes with the org. */
const SEED_MICROS = 50_000;
/** The pages that list past calls. The rail names Usage /dashboard/usage since the v2 rail, so both paths are listed. */
const HISTORY_PAGES = ["/dashboard", "/usage", "/dashboard/usage", "/playground/email-finder"];
const KEYS_PAGE = "/keys";

// ── The output ───────────────────────────────────────────────────────────────────────────────────────────────────────

export function sloppyOutput(visits: readonly Visit[], sourceErrors: readonly string[], at: number): PrecheckOutput {
  const read = visits.filter(visit => !visit.error);
  const flagged: FlaggedSlice[] = sourceErrors.map(excerpt => ({ at, kind: "source_error", excerpt: clip(excerpt, 300) }));
  for (const visit of visits) if (visit.error) flagged.push({ at, kind: "source_error", excerpt: clip(`${visit.page} (${visit.state}) was not read: ${visit.error}`, 300) });
  if (!read.length) return { metrics: {}, n: 0, flagged };
  const spots = read.flatMap(visit => visit.spots);
  for (const spot of spots) {
    flagged.push({ at, kind: "sloppy_ui", item: `${spot.page} ${spot.state} ${spot.kind}`,
      excerpt: clip(`${spot.page} (${spot.state}) ${spot.kind}: "${spot.text}"${spot.shot ? ` shot ${spot.shot}` : ""}`, 600) });
  }
  return { metrics: { sloppy_ui_spots: spots.length }, n: read.length, flagged };
}

/** The portal a base URL names, as the light's label says it. */
export const portalName = (base: string): string => (base === STAGING_BASE ? "staging" : base === "https://api.virev.ai" ? "prod" : "the dev portal");

/** The duty card's light. A run that read no page has no count, and a 0 from a run that missed a page says only what it read: both are amber. */
export function sloppyLights(visits: readonly Visit[], sourceErrors: readonly string[], base: string) {
  const { metrics } = sloppyOutput(visits, sourceErrors, 0);
  const missed = visits.filter(visit => visit.error).length + sourceErrors.length;
  const one = light(`sloppy UI spots on ${portalName(base)}`, metrics.sloppy_ui_spots, "<=", 0);
  return [metrics.sloppy_ui_spots === 0 && missed ? { ...one, value: `0, with ${missed} pages or states not read`, color: "amber" as const } : one];
}

// ── The browser ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** Runs in the page: every visible element of <main> outside the rail, Clerk, Scalar and code, as a PageRead without url and status. */
export const EXTRACT = `() => {
  const SKIP = 'nav, aside, [data-rail], [class*="cl-"], .scalar-app, .scalar-api-reference, .light-mode .references-layout, script, style, noscript, svg, [aria-hidden="true"], .sr-only';
  const CODE = 'pre, code, textarea, input, select, kbd, .cm-editor, [data-code-block], [contenteditable="true"]';
  const UNDER = 'input:not([type=hidden]), textarea, select, h1, h2, h3, [role=heading], [data-card-head]';
  const SHARED = '.btn, [aria-pressed], [role=tab], [role=switch], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], [role=option], [role=radio], [role=checkbox], [role=combobox], [data-menu-row], .split, [data-ui-text-input], [data-ui-inline-field], [data-ui-select], [role=tablist], [role=menu], [role=listbox], [data-app-choices], [data-range-trigger]';
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const cache = new Map();
  const rgba = (c) => {
    if (cache.has(c)) return cache.get(c);
    ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = 'rgba(0,0,0,0)'; ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data; const v = [d[0], d[1], d[2], +(d[3] / 255).toFixed(3)];
    cache.set(c, v); return v;
  };
  const shown = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
  const text = (el) => (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  const under = (el) => { let n = el; for (let i = 0; i < 3 && n && n !== document.body; i++, n = n.parentElement) { const p = n.previousElementSibling; if (p && (p.matches(UNDER) || p.querySelector(UNDER))) return true; } return false; };
  const inResult = (el) => { const panel = el.closest('[data-testid="result-panel"]'); return !!panel && !(panel.firstElementChild && panel.firstElementChild.contains(el)); };
  const root = document.querySelector('main') || document.body;
  const out = { texts: [], boxes: [], buttons: [], cards: [] };
  for (const el of root.querySelectorAll('*')) {
    if (el.closest(SKIP) || !shown(el)) continue;
    const s = getComputedStyle(el);
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').replace(/\\s+/g, ' ').trim();
    const inCode = !!el.closest(CODE);
    const control = !!el.closest('button, [role=button], a');
    if (own && !inCode) out.texts.push({ own: own.slice(0, 300), full: text(el), tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 200), color: rgba(s.color), size: parseFloat(s.fontSize), control, row: !!el.closest('table, [role=table], [role=row], li, [role=listitem]'), choice: !!el.closest('label:has(input[type=radio], input[type=checkbox]), [role=radio], [role=menuitemradio]'), under: under(el), heading: /^H[1-6]$/.test(el.tagName) || el.getAttribute('role') === 'heading', data: inResult(el) });
    const bg = rgba(s.backgroundColor), border = rgba(s.borderTopColor), bw = parseFloat(s.borderTopWidth) || 0;
    const hue = (c) => { const [r, g, b, a] = c; return a > 0.04 && Math.max(r, g, b) - Math.min(r, g, b) > 12; };
    if (!inCode && !el.matches('button, [role=button], a') && (hue(bg) || (bw >= 1 && hue(border)))) { const t = text(el); if (t) out.boxes.push({ text: t, tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 200), bg, border, borderWidth: bw }); }
    const external = el.matches('a[href]') && new URL(el.href, location.href).origin !== location.origin;
    if (!external && el.matches('button, [role=button], a, input[type=submit], input[type=button]')) {
      const fill = bg[3] > 0.04, edge = bw >= 1 && border[3] > 0.04;
      out.buttons.push({ text: text(el).slice(0, 80), cls: String(el.className).slice(0, 200), look: fill || edge, shared: !!(el.closest(SHARED) || /text-accent underline-offset-2/.test(String(el.className))) });
    }
    if (el.matches('div, section, article, li, form') && !el.matches('[data-card]') && !el.closest('[data-card], [data-empty-screen], [data-plan-list], [role=dialog], [role=tablist], table') && !inCode) {
      const r = el.getBoundingClientRect();
      const sides = ['Top', 'Right', 'Bottom', 'Left'].every((side) => parseFloat(s['border' + side + 'Width']) >= 1) && border[3] > 0.04;
      const radius = parseFloat(s.borderTopLeftRadius) || 0, pad = (parseFloat(s.paddingTop) || 0) + (parseFloat(s.paddingLeft) || 0);
      if (sides && radius >= 6 && pad >= 24 && r.width >= 240 && r.height >= 64 && !el.querySelector('[data-card]') && !(hue(bg) || hue(border))) out.cards.push({ text: text(el).slice(0, 120), cls: String(el.className).slice(0, 200) });
    }
  }
  const FIELD = 'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]), textarea, select, [contenteditable="true"]';
  const bold = (el) => [...el.querySelectorAll('*')].some((c) => parseFloat(getComputedStyle(c).fontWeight) >= 600 && [...c.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
  const centered = (el) => { const s = getComputedStyle(el); return s.textAlign === 'center' || (/flex/.test(s.display) && s.flexDirection === 'column' && s.alignItems === 'center'); };
  const hosts = new Set();
  out.emptyForms = [];
  for (const field of root.querySelectorAll(FIELD)) {
    if (field.closest(SKIP) || !shown(field)) continue;
    const host = field.closest('[data-empty-state], [data-card], section');
    if (!host || hosts.has(host)) continue;
    const head = host.querySelector(':scope > [data-card-head]');
    const title = head ? text(head) : '';
    const intro = [...host.querySelectorAll('div, header')].find((el) => shown(el) && !el.querySelector(FIELD + ', button') && centered(el) && bold(el) && !!(el.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING));
    if (!field.closest('[data-empty-state]') && !/^New\\b/.test(title) && !intro) continue;
    hosts.add(host);
    out.emptyForms.push((title || (intro ? text(intro) : text(host))).slice(0, 120));
  }
  return out;
}`;

/** How long a page may take to load Clerk and drop its loading skeletons. measured: Clerk loaded 2.6 to 5.8 s after the load event on
 *  the dev portal on 11-30, and the 06:33 run that day found no window.Clerk.client after 60 s on '/', which a reload is for. */
const READY_MS = 30_000;
/** Runs in the box runner: waits for window.Clerk with its client, through the reloads a dev page makes as it loads. */
const CLERK_READY = `
const clerkReady = async (p) => {
  for (const end = Date.now() + ${READY_MS}; Date.now() < end; await sleep(500)) {
    if (await p.evaluate(() => !!(window.Clerk && window.Clerk.loaded && window.Clerk.client)).catch(() => false)) return true;
  }
  return false;
};`;
/** Runs in the box runner: waits until <main> holds no loading skeleton. The portal frame draws one until Clerk loads
 *  (apps/api-portal/src/routes/(portal)/+layout.svelte), and the 11-30 run read 9 of 18 pages as that skeleton. */
const PAGE_READY = `
const pageReady = async (p) => {
  for (const end = Date.now() + ${READY_MS}; Date.now() < end; await sleep(500)) {
    const busy = await p.evaluate(() => { const main = document.querySelector("main"); return !!main && [...main.querySelectorAll('[aria-busy="true"], .skeleton')].some((el) => el.getBoundingClientRect().width > 0); }).catch(() => true);
    if (!busy) return true;
  }
  return false;
};`;

/** Sign the browser in with the ticket and make the org active; prints the session id. */
function signInCode(base: string, ticket: string, org: string): string {
  return `
globalThis.sloppyTab = await openTab();
const p = globalThis.sloppyTab;
${CLERK_READY}
await p.goto(${JSON.stringify(`${base}/`)}, { waitUntil: "load", timeout: 60000 });
if (!(await clerkReady(p))) {
  await p.reload({ waitUntil: "load", timeout: 60000 });
  if (!(await clerkReady(p))) throw new Error("Clerk did not load on ${base}/ within ${READY_MS / 1000} s, before and after a reload");
}
const session = await p.evaluate(async ([ticket, org]) => {
  const signIn = await window.Clerk.client.signIn.create({ strategy: "ticket", ticket });
  await window.Clerk.setActive({ session: signIn.createdSessionId, organization: org });
  return window.Clerk.session && window.Clerk.organization && window.Clerk.organization.id === org ? window.Clerk.session.id : null;
}, ${JSON.stringify([ticket, org])});
if (!session) throw new Error("Clerk did not make the session with the org active");
console.log(JSON.stringify({ session }));`;
}

/** Where the pointer rests while a page is read: the bottom-right corner of the 1280x800 viewport, away from the rail and
 *  every control. The run button's click left it on the page, and on 11-30 the explorer's Recent rows slid under it, so
 *  their hover fill read as an off-style button ("natgeo Creator now"). The 300 ms wait outlasts a 150 ms transition-colors. */
export const POINTER_REST = { x: 1279, y: 799 };

/** Open one page, optionally fill and press its run button, wait, read it and take a full-page screenshot. */
export function visitCode(base: string, page: string, shot: string, run?: RunSpec): string {
  return `
const p = globalThis.sloppyTab;
${PAGE_READY}
const response = await p.goto(${JSON.stringify(base + page)}, { waitUntil: "load", timeout: 60000 });
await p.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
if (new URL(p.url()).pathname.includes("sign-in")) throw new Error("the sign-in did not hold: " + p.url());
if (!(response && response.status() >= 400) && !(await pageReady(p))) throw new Error("the page still showed its loading skeleton after ${READY_MS / 1000} s");
await sleep(1500);
${run ? `
const main = p.locator("main");
${run.open ? `const opener = main.getByRole("button", { name: ${run.open.toString()} }).first();
if (await opener.count()) { await opener.click({ timeout: 8000 }); await sleep(600); }` : ""}
${run.fill ? `const input = ${run.label ? `p.getByLabel(${run.label.toString()})` : `main.locator('input[type="text"], input[type="search"], input:not([type]), textarea')`}.first();
await input.fill(${JSON.stringify(run.fill)}, { timeout: 10000 });
await sleep(400);` : ""}
const button = main.getByRole("button", { name: ${run.button.toString()} }).first();
await button.click({ timeout: 8000 }).catch(() => {});
await p.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
await sleep(6000);
if (!(await pageReady(p))) throw new Error("the page still showed a loading skeleton ${READY_MS / 1000} s after its run button");` : ""}
await p.mouse.move(${POINTER_REST.x}, ${POINTER_REST.y});
await sleep(300);
const read = await p.evaluate(${EXTRACT});
const tall = await p.evaluate(() => Math.max(document.documentElement.scrollHeight, ...[...document.querySelectorAll("main, main *")].filter((el) => /auto|scroll/.test(getComputedStyle(el).overflowY)).map((el) => el.scrollHeight + el.getBoundingClientRect().top)));
await p.setViewportSize({ width: 1280, height: Math.min(Math.max(800, Math.ceil(tall) + 40), 6000) }).catch(() => {});
await sleep(400);
await p.screenshot({ path: ${JSON.stringify(shot)}, fullPage: true }).catch(() => {});
await p.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
console.log(JSON.stringify({ url: p.url(), status: response ? response.status() : undefined, ...read }));`;
}

/** Revoke every key of the org; prints how many it revoked. Until the org's first charged call the keys page is the no-usage view
 *  with no key rows (apps/api-portal/src/routes/(portal)/dashboard/keys/+page.svelte), and a failed call is free, so the 12-01 run
 *  found no Revoke button. The walk then revokes through the same Convex mutation the page's Revoke key calls, as the signed-in user. */
function revokeKeysCode(base: string, convexUrl: string): string {
  return `
const p = globalThis.sloppyTab;
await p.goto(${JSON.stringify(base + KEYS_PAGE)}, { waitUntil: "load", timeout: 60000 });
await p.waitForLoadState("networkidle", { timeout: 15000 }).catch(() => {});
let revoked = 0;
for (let i = 0; i < 5; i++) {
  const trash = p.locator('button[aria-label^="Revoke "]').first();
  if (!(await trash.count())) break;
  await trash.click({ timeout: 8000 });
  await p.getByRole("button", { name: /^Revoke key$/ }).first().click({ timeout: 8000 });
  await sleep(2500);
  revoked++;
}
if (!revoked) {
  const token = await p.evaluate(() => window.Clerk.session.getToken({ template: "convex" }));
  if (!token) throw new Error("Clerk gave no convex token");
  const call = async (kind, path, args) => {
    const response = await fetch(${JSON.stringify(convexUrl)} + "/api/" + kind, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify({ path, args, format: "json" }) });
    const body = await response.json();
    if (body.status !== "success") throw new Error(path + " answered " + response.status + " " + (body.errorMessage || "").slice(0, 120));
    return body.value;
  };
  for (const key of (await call("query", "apiPortal/keys:list", {})).filter((key) => key.status === "active")) {
    await call("mutation", "apiPortal/keys:revoke", { keyId: key._id });
    revoked++;
  }
}
console.log(JSON.stringify({ revoked }));`;
}

/** The Convex URL the portal at base talks to: staging's deployment, or the dev portal's own /__convex proxy (apps/api-portal/src/lib/convex-url.ts). */
async function convexCloud(base: string): Promise<string> {
  if (!new URL(base).hostname.startsWith("staging")) return `${base}/__convex`;
  const file = JSON.parse(await readFile(join(REPO, "apps/specs/envs/staging.json"), "utf8")) as { urls: { convexCloud: string } };
  return file.urls.convexCloud;
}

const signOutCode = `
const p = globalThis.sloppyTab;
try { await p.evaluate(() => window.Clerk && window.Clerk.signOut()); } catch {}
await p.close().catch(() => {});
console.log("{}");`;

const lastJson = <T>(out: string): T => JSON.parse(out.trim().split("\n").at(-1)!) as T;

// ── Clerk ────────────────────────────────────────────────────────────────────────────────────────────────────────────

const run = promisify(execFile);

interface Clerk { call: <T>(path: string, method?: string, body?: unknown) => Promise<T> }
const clerk: Clerk = {
  call: async <T>(path: string, method = "GET", body?: unknown): Promise<T> => {
    const response = await fetch(`${VENT_CLERK}${path}`, { method, headers: { authorization: `Bearer ${VENT_KEY}`, "content-type": "application/json" },
      ...body === undefined ? {} : { body: JSON.stringify(body) }, signal: AbortSignal.timeout(30_000) });
    const text = await response.text();
    if (!response.ok) throw new Error(`Clerk ${method} ${path.split("?")[0]} through Vent answered HTTP ${response.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  },
};

/** CHECK_EMAIL's user id, made with no password on the first run. */
async function checkUser(api: Clerk): Promise<string> {
  const [found] = await api.call<{ id: string }[]>(`/users?email_address=${encodeURIComponent(CHECK_EMAIL)}`);
  if (found) return found.id;
  return (await api.call<{ id: string }>("/users", "POST", { email_address: [CHECK_EMAIL], skip_password_requirement: true })).id;
}

/** Delete the orgs earlier runs left behind, so a crashed run leaves at most one org for LEFTOVER_MS. */
async function sweepOrgs(api: Clerk, userId: string, now: number): Promise<void> {
  const list = await api.call<{ data: { organization: { id: string; name: string; created_at: number } }[] }>(`/users/${userId}/organization_memberships?limit=100`);
  for (const { organization: org } of list.data) if (org.name.startsWith(ORG_NAME) && org.created_at < now - LEFTOVER_MS) await api.call(`/organizations/${org.id}`, "DELETE");
}

// ── Test credit ──────────────────────────────────────────────────────────────────────────────────────────────────────

/** The Convex site and webhook secret of the portal at base: staging's for staging-api.virev.ai, the local backend's otherwise. */
async function convexSite(base: string): Promise<{ url: string; secret: string }> {
  const name = new URL(base).hostname.startsWith("staging") ? "staging" : "local";
  const file = JSON.parse(await readFile(join(REPO, `apps/specs/envs/${name}.json`), "utf8")) as { urls: { convex: string }; keySources: Record<string, { cmd: string }> };
  const { stdout } = await run("sh", ["-c", file.keySources.CONVEX_WEBHOOK_SECRET!.cmd], { cwd: REPO });
  const secret = stdout.trim().split("\n").at(-1) ?? "";
  if (!secret) throw new Error(`the ${name} CONVEX_WEBHOOK_SECRET is empty`);
  return { url: file.urls.convex, secret };
}

async function seedRoute(base: string, path: string, body: object): Promise<unknown> {
  const site = await convexSite(base);
  const response = await fetch(`${site.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, secret: site.secret }), signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}`);
  return response.json();
}

/** Give the org SEED_MICROS of test credit with a key nobody holds; returns that key's id to revoke at the end. */
async function seedCredit(base: string, orgId: string): Promise<string | undefined> {
  const key = `kb_live_${randomBytes(16).toString("hex")}`;
  const seeded = await seedRoute(base, "/api/test/seed", { keyHash: createHash("sha256").update(key).digest("hex"), keyPrefix: key.slice(0, 16), name: "Sloppy UI duty",
    orgId, actorUserId: "duty|portal-sloppy-ui", balanceMicros: SEED_MICROS }) as { keyId?: string };
  return seeded.keyId;
}

// ── The run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const slug = (page: string): string => page.replace(/^\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/-+$/, "") || "root";

async function pruneShots(now: number): Promise<void> {
  for (const name of await readdir(OUT_DIR).catch(() => [] as string[])) {
    const path = join(OUT_DIR, name);
    const info = await stat(path).catch(() => null);
    if (info?.isDirectory() && info.mtimeMs < now - SHOT_KEEP_MS) await rm(path, { recursive: true, force: true });
  }
}

export async function walk(base: string, now: number): Promise<{ visits: Visit[]; sourceErrors: string[] }> {
  const sourceErrors: string[] = [];
  const visits: Visit[] = [];
  const host = new URL(base).hostname.split(".")[0];
  const runDir = join(OUT_DIR, `${new Date(now).toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${host}`);
  await mkdir(runDir, { recursive: true });
  await pruneShots(now);
  const [rowsTs, playgroundTs, catalogTs] = await Promise.all(["apps/api-portal/src/lib/rail/rows.ts", "apps/api-portal/src/routes/(portal)/playground/+layout.svelte",
    "apps/api-portal/src/lib/v2/catalog.ts"].map(path => readFile(join(REPO, path), "utf8")));
  const pages = railPages(`${rowsTs}\n${playgroundTs}`, catalogTs!);
  const api = clerk;
  const userId = await checkUser(api);
  await sweepOrgs(api, userId, now).catch((error: unknown) => sourceErrors.push(`sweeping old duty orgs failed: ${errorText(error)}`));
  const org = await api.call<{ id: string }>("/organizations", "POST", { name: `${ORG_NAME} ${new Date(now).toISOString().slice(0, 16)}`, created_by: userId });
  const browser = BoxBrowser.start();
  let session: string | undefined;
  let keyId: string | undefined;
  try {
    const ticket = await api.call<{ token: string }>("/sign_in_tokens", "POST", { user_id: userId, expires_in_seconds: 300 });
    session = lastJson<{ session: string }>(await browser.run(signInCode(base, ticket.token, org.id), 120_000)).session;
    const visit = async (page: string, state: State, spec?: RunSpec) => {
      const shot = join(runDir, `${state}-${slug(page)}.png`);
      // A page that navigates while it is read (a redirect, or the dev server reloading it) is read once more.
      for (let attempt = 1; ; attempt++) {
        try {
          const read = lastJson<PageRead>(await browser.run(visitCode(base, page, shot, spec), 110_000));
          visits.push({ page, state, shot, spots: classify(read, page, state, shot) });
          return;
        } catch (error) {
          if (attempt < 2 && /context was destroyed|navigat/i.test(errorText(error))) continue;
          visits.push({ page, state, error: errorText(error), spots: [] });
          return;
        }
      }
    };
    for (const page of pages) await visit(page, "empty");
    for (const spec of RUN_PAGES) if (pages.includes(spec.page)) await visit(spec.page, "low_balance", spec);
    try { keyId = await seedCredit(base, org.id); } catch (error) { sourceErrors.push(`seeding test credit failed: ${errorText(error)}`); }
    await visit(FAILED_CALL.page, "failed_call", FAILED_CALL);
    for (const page of HISTORY_PAGES) if (pages.includes(page)) await visit(page, "after_failed_call");
    try {
      const { revoked } = lastJson<{ revoked: number }>(await browser.run(revokeKeysCode(base, await convexCloud(base)), 90_000));
      if (!revoked) sourceErrors.push("the keys page showed no key to revoke, so the no_key state is the empty org's");
    } catch (error) { sourceErrors.push(`revoking the key failed: ${errorText(error)}`); }
    await visit(KEYS_PAGE, "no_key");
    for (const spec of RUN_PAGES) if (pages.includes(spec.page)) await visit(spec.page, "no_key", spec);
    await browser.run(signOutCode, 30_000).catch(() => undefined);
  } catch (error) {
    sourceErrors.push(`the box Chrome did not sign in to ${base}: ${errorText(error)}`);
  } finally {
    await browser.close();
    if (keyId) await seedRoute(base, "/api/test/revoke-key", { keyId }).catch(() => undefined);
    if (session) await api.call(`/sessions/${session}/revoke`, "POST").catch(() => undefined);
    await api.call(`/organizations/${org.id}`, "DELETE").catch((error: unknown) => sourceErrors.push(`deleting the duty org ${org.id} failed: ${errorText(error)}`));
  }
  return { visits, sourceErrors };
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

async function main(): Promise<void> {
  const output = process.env.OUTPUT_FILE;
  if (!output) { process.stderr.write("portal-sloppy-ui: OUTPUT_FILE is not set\n"); process.exit(2); }
  const base = (process.env.SLOPPY_UI_BASE || STAGING_BASE).replace(/\/$/, "");
  const now = Date.now();
  let result: { visits: Visit[]; sourceErrors: string[] };
  try { result = await walk(base, now); } catch (error) { result = { visits: [], sourceErrors: [`the walk of ${base} stopped: ${errorText(error)}`] }; }
  const spotsFile = process.env.SPOTS_FILE || join(OUT_DIR, "latest.json");
  await writeFile(spotsFile, JSON.stringify({ at: new Date(now).toISOString(), base, sourceErrors: result.sourceErrors, visits: result.visits }, null, 2) + "\n");
  await writeFile(output, JSON.stringify({ lights: sloppyLights(result.visits, result.sourceErrors, base), ...sloppyOutput(result.visits, result.sourceErrors, now) }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
