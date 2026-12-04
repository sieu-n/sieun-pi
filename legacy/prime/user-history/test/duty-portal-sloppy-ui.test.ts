// Guards the "Portal UI stays clean" rules from the owner's #1128-api-portal-v2-dev p26 (mx1xxorj, 11-29): the local Email finder showed a red
// "Failed" row, a pink box with "Balance $0.0000, but this costs $0.0500. Top up at http://localhost:5175/settings/billing" and the caption
// "Checks linked sites, sibling accounts and a web search. Up to 30 s." under its input. The fixtures are that page's reads of 11-29.
import assert from "node:assert/strict";
import { test } from "node:test";
import { classify, EXTRACT, POINTER_REST, RUN_PAGES, railPages, sloppyOutput, visitCode, type PageRead, type Rgba, type TextRead } from "../scripts/duties/portal-sloppy-ui.ts";

const INK: Rgba = [17, 17, 20, 1];
const MUTED: Rgba = [107, 107, 117, 1];
const ROSE: Rgba = [190, 18, 60, 1];
const PINK_BG: Rgba = [255, 228, 230, 1];
const NONE: Rgba = [0, 0, 0, 0];
const text = (own: string, more: Partial<TextRead> = {}): TextRead =>
  ({ own, full: own, tag: "p", cls: "", color: INK, size: 13, control: false, row: false, under: false, heading: false, ...more });
const read = (more: Partial<PageRead>): PageRead => ({ url: "https://x/playground/email-finder", texts: [], boxes: [], buttons: [], cards: [], ...more });
const kinds = (page: PageRead) => classify(page, "/playground/email-finder", "low_balance").map(spot => `${spot.kind}: ${spot.text}`);

test("the owner's Email finder read gives each spot he named, and the run button's price gives none", () => {
  const raw = "Balance $0.0000, but this costs $0.0500. Top up at http://localhost:5175/settings/billing";
  const spots = kinds(read({
    texts: [
      text("Find emails · $0.05", { tag: "button", control: true }),
      text("Checks linked sites, sibling accounts and a web search. Up to 30 s.", { color: MUTED, size: 12, under: true }),
      text("Failed", { tag: "span", color: ROSE, size: 11, row: true }),
      text(raw, { color: ROSE }),
    ],
    boxes: [{ text: `${raw} Add $10`, tag: "div", cls: "rounded-lg border bg-rose-soft", bg: PINK_BG, border: NONE, borderWidth: 0 }],
  }));
  assert.deepEqual(spots.sort(), [
    "explainer_caption: Checks linked sites, sibling accounts and a web search. Up to 30 s.",
    `money_decimals: ${raw}`,
    `red_box: ${raw} Add $10`,
    "red_box: red text: Failed",
    `red_box: red text: ${raw}`,
    `url_text: ${raw}`,
  ].sort());
});

test("raw server text is caught as JSON, an Error: line, an HTTP status and an API error code", () => {
  for (const own of ['{"error":{"code":"payment_required"}}', "Error: fetch failed", "HTTP 402", "insufficient_balance", "[object Object]", "undefined", "Not billed (409)."]) {
    assert.deepEqual(kinds(read({ texts: [text(own)] })).map(spot => spot.split(":")[0]), ["raw_error"], own);
  }
  assert.deepEqual(kinds(read({ texts: [text("Account details"), text("web_profile_info")] })), [], "a plain label and an endpoint id are no error");
});

test("a listed per-call price and a button price keep their decimals; a balance and zeros past the cents do not", () => {
  const prices = ["$0.0005 per call", "$0.0005 per 12 results", "$0.0004 a creator over 1M", "+$0.0005", "Adds $0.0005.", "$0.40 / 1k results"];
  assert.deepEqual(kinds(read({ texts: [...prices.map(own => text(own)), text("Search · $0.001", { control: true })] })), []);
  assert.deepEqual(kinds(read({ texts: [text("Spent $0.0010 today")] })), ["money_decimals: Spent $0.0010 today"]);
  assert.deepEqual(kinds(read({ texts: [text("Search · $0.0010", { control: true }), text("Adds $0.0500.")] })),
    ["money_decimals: Search · $0.0010", "money_decimals: Adds $0.0500."]);
});

test("a red DELETE method badge and a URL in a creator's own bio in the result view are no spots", () => {
  assert.deepEqual(kinds(read({ texts: [text("DELETE", { color: ROSE }), text("Sign up: https://h.163.com/h5", { data: true })],
    boxes: [{ text: "DELETE", tag: "span", cls: "", bg: PINK_BG, border: NONE, borderWidth: 0 }] })), []);
});

test("a caption counts only when it is muted, under an input or title and over 8 words", () => {
  const long = "Checks linked sites, sibling accounts and a web search. Up to 30 s.";
  assert.deepEqual(kinds(read({ texts: [text(long, { color: MUTED, under: false })] })), [], "not under an input or title");
  assert.deepEqual(kinds(read({ texts: [text(long, { color: INK, under: true })] })), [], "body ink, not muted");
  assert.deepEqual(kinds(read({ texts: [text("Up to 30 s.", { color: MUTED, under: true })] })), [], "short");
  assert.deepEqual(kinds(read({ texts: [text(long, { color: MUTED, under: true, row: true })] })), [], "a row of data");
});

test("the explorer's Creator and Post radio rows keep their line on what each gets (owner p160 mx2cv9nr), so it is no caption", () => {
  const post = "One post or reel's caption, likes and views, its comments and the accounts that liked it.";
  assert.deepEqual(kinds(read({ texts: [text(post, { tag: "span", color: MUTED, size: 12, under: true, choice: true })] })), []);
});

test("a shared button, a toggle and a ghost link pass; a filled button no shared part drew counts, and so does a bordered card without data-card", () => {
  const spots = kinds(read({
    buttons: [
      { text: "Run", cls: "btn btn-primary", look: true, shared: true },
      { text: "Instagram", cls: "inline-flex h-8", look: true, shared: true },
      { text: "Docs", cls: "underline", look: false, shared: false },
      { text: "Account details", cls: "flex cursor-pointer items-start gap-3 rounded-lg border", look: true, shared: false },
    ],
    cards: [{ text: "Instagram TikTok YouTube Thorough $0.05", cls: "rounded-xl border p-5" }],
  }));
  assert.deepEqual(spots, ["off_style_button: Account details", "off_style_card: Instagram TikTok YouTube Thorough $0.05"]);
});

test("a red or pink box counts, a blue or grey one does not", () => {
  const box = (bg: Rgba, border: Rgba = NONE, borderWidth = 0) => ({ text: "No API key yet", tag: "div", cls: "", bg, border, borderWidth });
  assert.equal(kinds(read({ boxes: [box(PINK_BG)] })).length, 1);
  assert.equal(kinds(read({ boxes: [box(NONE, ROSE, 1)] })).length, 1);
  assert.equal(kinds(read({ boxes: [box([224, 242, 254, 1]), box([244, 244, 245, 1], [228, 228, 231, 1], 1)] })).length, 0);
});

test("the keys page's rate limit line and its Ask for more link are policy notes (p50); a refusal's own label is not", () => {
  const keys = classify(read({
    url: "https://x/keys",
    texts: [
      text("Up to requests a minute, shared by all keys.", { tag: "span", full: "Up to 100 requests a minute, shared by all keys.", color: MUTED, size: 12.5 }),
      text("100", { tag: "span" }),
      text("Ask for more", { tag: "button", control: true }),
    ],
    buttons: [{ text: "Ask for more", cls: "btn btn-link", look: false, shared: true }],
  }), "/keys", "empty").map(spot => `${spot.kind}: ${spot.text}`);
  assert.deepEqual(keys, ["policy_note: Up to 100 requests a minute, shared by all keys.", "policy_note: Ask for more"]);
  for (const own of ["No rate limit on this organization.", "Contact support", "Need more?", "Request an increase"]) {
    assert.deepEqual(kinds(read({ texts: [text(own)] })).map(spot => spot.split(":")[0]), ["policy_note"], own);
  }
  const refusals = ["Too many calls this minute", "Daily limit reached", "Wait a minute and run it again", "$0.0005 per call"];
  assert.deepEqual(kinds(read({ texts: refusals.map(own => text(own)) })), []);
  assert.deepEqual(kinds(read({ texts: [text("Brand deals: contact us at hi@x.com", { data: true })] })), [], "a creator's own bio in the result view");
});

test("an Add $X to run button and a page's Balance line are flagged (p144); Run, a price and Billing's own balance are not", () => {
  const spots = kinds(read({
    texts: [
      text("Add $1.00 to run", { tag: "button", control: true }),
      text("Balance", { tag: "span", full: "Balance $0.00", color: MUTED, size: 12.5 }),
      text("$0.00", { tag: "span" }),
    ],
    buttons: [{ text: "Add $4.21 and resume", cls: "btn", look: true, shared: true }],
  }));
  assert.deepEqual(spots.sort(), [
    "page_balance: Balance $0.00",
    "shortfall_button: Add $1.00 to run",
    "shortfall_button: Add $4.21 and resume",
  ]);
  const fine = [text("Find emails · $0.05", { tag: "button", control: true }), text("Add funds"), text("Pay $1.00"), text("Balance after this run")];
  assert.deepEqual(kinds(read({ texts: fine })), []);
  const billing = classify(read({ texts: [text("Balance", { full: "Balance $12.40" })] }), "/settings/billing", "low_balance");
  assert.deepEqual(billing, []);
});

test("railPages reads the rail rows, the Playground's sub-sidebar, the explorer's queries and the explorer at each v2 network", () => {
  const rows = "const EXPLORER = '/dashboard/explorer';\nsearch: { href: `${EXPLORER}?find=1` },\nhref: `${EXPLORER}?ask=1`,\n" +
    "page('/keys', 'API keys', icon('keys'), ['/keys', '/dashboard/keys']),\n{ href: '/dashboard', label: 'Home' },\npage('/playground/email-finder', 'Email finder', icon('email')),\n" +
    "{ id: 'batch', label: 'Batch', href: '/playground/batch', icon: Layers, v2: true },";
  const catalog = "export const V2_PLATFORMS: readonly V2Platform[] = [\n\t{ id: 'instagram', label: 'Instagram', subjects: V2_SUBJECTS.instagram },\n" +
    "\t{ id: 'meta_ads', label: 'Meta Ads', subjects: V2_SUBJECTS.meta_ads },\n];\nconst OTHER = [{ id: 'not_a_network' }];";
  assert.deepEqual(railPages(rows, catalog), ["/dashboard", "/keys", "/playground/email-finder", "/playground/batch", "/dashboard/explorer",
    "/dashboard/explorer?find=1", "/dashboard/explorer?ask=1", "/dashboard/explorer?platform=instagram", "/dashboard/explorer?platform=meta_ads"]);
});

test("the public API reference /docs is never walked, so its error codes and per-call prices give no spot (owner p154, 11-30 run)", () => {
  const rows = "export const API_REFERENCE = page('/docs', 'API reference', 'docs');\npage('/keys', 'API keys', 'keys'),";
  assert.deepEqual(railPages(rows, ""), ["/dashboard", "/keys"]);
});

test("a run that read no page writes no metric and a source_error, so it reads not measured", () => {
  const out = sloppyOutput([{ page: "/dashboard", state: "empty", error: "timeout", spots: [] }], ["the box Chrome did not sign in"], 0);
  assert.deepEqual(out.metrics, {});
  assert.equal(out.n, 0);
  assert.deepEqual(out.flagged?.map(item => item.kind), ["source_error", "source_error"]);
  const met = sloppyOutput([{ page: "/dashboard", state: "empty", spots: [] }, { page: "/keys", state: "no_key", spots: [{ page: "/keys", state: "no_key", kind: "red_box", text: "No key" }] }], [], 0);
  assert.deepEqual(met.metrics, { sloppy_ui_spots: 1 });
  assert.equal(met.n, 2);
  assert.equal(met.flagged?.[0]?.kind, "sloppy_ui");
});

test("the describe-and-fill box on the old platform page picker is a spot, and the picker's own fields are none (owner p77 mx22zc0k)", () => {
  const page = (more: Partial<PageRead>) => classify(read(more), "/dashboard/api/instagram", "empty").map(spot => `${spot.kind}: ${spot.text}`);
  assert.deepEqual(page({
    texts: [text("Describe what you need", { tag: "label", size: 12 }), text("Platform", { size: 12 }), text("What to get", { tag: "legend", size: 12 })],
    buttons: [{ text: "Fill the form", cls: "btn btn-secondary", look: true, shared: true }],
  }).sort(), ["describe_fill_box: Describe what you need", "describe_fill_box: Fill the form"]);
  assert.deepEqual(page({ texts: [text("Describe the creators you want in a sentence.", { color: ROSE })] }).filter(s => s.startsWith("describe")),
    ["describe_fill_box: Describe the creators you want in a sentence."]);
  assert.deepEqual(page({ texts: [text("Fill in handle."), text("Profile and details")], buttons: [{ text: "Run · $0.0005", cls: "btn", look: true, shared: true }] }), []);
});

test("a form that stands in for an empty list is a spot (owner p111 mx26365u); a run page's own form gives none", () => {
  const page = (more: Partial<PageRead>) => classify(read(more), "/playground/dm-playground", "empty").map(spot => `${spot.kind}: ${spot.text}`);
  assert.deepEqual(page({ emptyForms: ["Message a creator on Instagram We send it from an Instagram account we run for you.", "New track"] }),
    ["empty_state_form: Message a creator on Instagram We send it from an Instagram account we run for you.", "empty_state_form: New track"]);
  assert.deepEqual(page({ emptyForms: [] }), []);
});

test("the pointer leaves the run button's spot before each read, so a list row's hover fill is no button (explorer Recent, 11-30)", () => {
  const run = { page: "/dashboard/explorer?platform=instagram", label: /handle or profile link/i, fill: "natgeo", button: /^Run\b/ };
  for (const code of [visitCode("https://x", "/dashboard/explorer?platform=instagram", "/tmp/s.png", run), visitCode("https://x", "/dashboard", "/tmp/s.png")]) {
    const rest = code.indexOf(`p.mouse.move(${POINTER_REST.x}, ${POINTER_REST.y})`);
    assert.ok(rest > code.lastIndexOf("button.click"), "the pointer moves after the run button's click");
    assert.ok(rest < code.indexOf(EXTRACT), "the pointer moves before the page is read");
  }
});

test("the shared EmptyScreen card and a terminal replay's code give no spot; an error line with its code is still read (12-02 run)", () => {
  assert.match(EXTRACT, /!el\.closest\('\[data-card\], \[data-empty-screen\]/, "the no-usage view's section card is the shared one");
  assert.match(EXTRACT, /const CODE = '[^']*\[data-code-block\]/, "a terminal body marked data-code-block reads as code");
  assert.doesNotMatch(EXTRACT, /\[data-code\]/, "data-code on a refusal line names its error code, so that line is read");
});

test("@virev/ui AppChoices cards and the RangePicker trigger read as shared parts (12-03 run on /dashboard and /dashboard/api/mcp)", () => {
  const shared = EXTRACT.match(/const SHARED = '([^']*)'/)?.[1] ?? "";
  assert.ok(shared.includes("[data-app-choices]"), "the MCP page's Claude, ChatGPT, Claude Code and Another app cards");
  assert.ok(shared.includes("[data-range-trigger]"), "Home's Last 30 days range button");
});

test("@virev/ui PlanList cards read as the shared card (12-05 run on /settings/billing, Pay as you go)", () => {
  assert.match(EXTRACT, /!el\.closest\('[^']*\[data-plan-list\]/, "Billing's plan cards come from packages/ui PlanList.svelte");
});

test("a run page behind its no-usage view presses the view's action before it fills the form (Email finder, 12-02 run)", () => {
  const finder = RUN_PAGES.find(spec => spec.page === "/playground/email-finder")!;
  const code = visitCode("https://x", finder.page, "/tmp/s.png", finder);
  assert.ok(code.indexOf("opener.click") > 0 && code.indexOf("opener.click") < code.indexOf("input.fill"), "the form opens before the fill");
});
