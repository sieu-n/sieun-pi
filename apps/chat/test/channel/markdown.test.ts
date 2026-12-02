/**
 * web/src/lib/ui/markdown.ts in node: the HTML the renderer writes before DOMPurify (which needs a window and runs in the browser specs).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/channel/markdown.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { CODE_FOLD_LINES, columnClass, previewLinks, renderInline, renderMarkdown, sizedImage, wikiLinkPath, withAuthor } from "../../web/src/lib/ui/markdown.ts";
import { DiagramLoadError, isFetchFailure, readable, withFetchRetry } from "../../web/src/lib/ui/mermaid.ts";

const board = { chatId: "vent", titles: new Map([["p2", "Watch the week"]]) };

test("GitHub callouts become styled notes without their marker, and a plain quote stays a quote", () => {
  const html = renderMarkdown("> [!WARNING]\n> The deploy needs your ok.\n\n> [!note]\n> Lower case works.\n\n> Just a quote.");
  assert.match(html, /<div class="callout callout-warning" role="note" data-callout="warning"><p class="callout-title"><svg[^>]*>.*<\/svg>Warning<\/p><p>The deploy needs your ok\.<\/p>/s);
  assert.match(html, /callout-note.*Note<\/p><p>Lower case works\./s);
  assert.doesNotMatch(html, /\[!/);
  assert.match(html, /<blockquote>\n<p>Just a quote\.<\/p>/);
});

test("a chat post's callout starts its body on the title's next line, with no blank line from the marker's break", () => {
  const html = renderMarkdown("> [!IMPORTANT]\n> A callout line.", { plain: true });
  assert.match(html, /Important<\/p><p>A callout line\.<\/p>/);
});

test("mermaid blocks get a slot, a hidden source, an error line and the Expand, Source and Copy buttons", () => {
  const html = renderMarkdown("```mermaid\nflowchart TD\n  a --> b\n```");
  assert.match(html, /class="code-block diagram-block" data-diagram="mermaid"/);
  for (const part of ["data-diagram-expand", "data-diagram-toggle", "data-copy", '<p class="diagram-error" hidden>', '<div class="diagram-slot">', "<pre hidden>"]) assert.ok(html.includes(part), part);
  assert.ok(html.includes("a --&gt; b"));
});

test("code blocks carry a language label and a copy button, and fold past the line limit", () => {
  const short = renderMarkdown("```ts\nconst a = 1;\n```");
  assert.match(short, /<span class="code-lang">ts<\/span>.*data-copy/s);
  assert.doesNotMatch(short, /folded|data-expand/);
  assert.match(renderMarkdown("```\nplain\n```"), /<span class="code-lang">text<\/span>/);
  const lines = CODE_FOLD_LINES + 4;
  const long = renderMarkdown("```sh\n" + Array.from({ length: lines }, (_, i) => `echo ${i}`).join("\n") + "\n```");
  assert.match(long, /class="code-block folded"/);
  assert.ok(long.includes(`data-lines="${lines}" aria-expanded="false">Show all ${lines} lines</button>`));
});

test("task lists render read-only checkboxes on task items", () => {
  const html = renderMarkdown("- [x] Done step.\n- [ ] Open step.");
  assert.match(html, /<li class="task-item done"><input type="checkbox" disabled checked>Done step\.<\/li>/);
  assert.match(html, /<li class="task-item"><input type="checkbox" disabled>Open step\.<\/li>/);
});

test("a chat post's nested bullets and task items stay one list, with checkboxes and no literal [x] or [ ]", () => {
  const post = [
    "done, memory is on target for every agent",
    "- stores",
    "  - 8 of 8 agents match the ideal",
    "  - 0 scratch entries left",
    "- [x] 21 of 21 recall questions right",
    "- [ ] Mac install still open",
  ].join("\n");
  const html = renderMarkdown(post, { plain: true });
  assert.match(html, /^<p>done, memory is on target for every agent<\/p>\n<ul>\n<li>stores<ul>\n<li>8 of 8 agents match the ideal<\/li>\n<li>0 scratch entries left<\/li>\n<\/ul>\n<\/li>\n<li class="task-item done"><input type="checkbox" disabled checked>21 of 21/);
  assert.match(html, /<li class="task-item"><input type="checkbox" disabled>Mac install still open<\/li>\n<\/ul>/);
  assert.equal(html.match(/<ul>/g)?.length, 2);
  assert.doesNotMatch(html, /\[[x ]\]|<br>/i);
});

test("nested task lists and loose task items keep their checkboxes", () => {
  const html = renderMarkdown("- [ ] Ship the Mac install.\n  - [x] Build the release.\n  - [ ] Boot check.\n\n- [x] Memory fixes.", { plain: true });
  assert.match(html, /<li class="task-item"><p><input type="checkbox" disabled>Ship the Mac install\.<\/p>\n<ul>\n<li class="task-item done"><input type="checkbox" disabled checked>Build the release\.<\/li>/);
  assert.match(html, /<li class="task-item done"><p><input type="checkbox" disabled checked>Memory fixes\.<\/p>/);
  assert.equal(html.match(/<input type="checkbox"/g)?.length, 4);
  assert.doesNotMatch(html, /\[[x ]\]/i);
});

test("details and summary survive, and every other raw tag shows as text", () => {
  const html = renderMarkdown("<details><summary>Log, 3 lines</summary>\n\n```\na\n```\n\n</details>\n\nA <script>alert(1)</script> and <img src=x onerror=alert(1)> and a <br/> break.");
  assert.match(html, /^<details><summary>Log, 3 lines<\/summary><div class="code-block">/);
  assert.match(html, /<\/details>/);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(html.includes("a <br> break"));
});

test("tables sit in a scroll wrapper with an open button that carries the table's markdown", () => {
  const html = renderMarkdown("| a | b |\n| --- | ---: |\n| 1 | 2 |");
  assert.match(html, /<div class="table-block"><div class="table-wrap" tabindex="0" role="region" aria-label="Table, 2 columns, 1 rows"><table class="sticky-first">.*<td class="col-tiny" align="right">2<\/td>.*<\/table><\/div><button type="button" class="table-open" data-open-table="\| a \| b \|\n\| --- \| ---: \|\n\| 1 \| 2 \|" aria-label="Open table"/s);
});

/** The table the owner saw cut in a thread pane on 11-20 (#dev-search-general, 'Search product, misc.'). */
const WIDE_TABLE = [
  "| Piece | Where it lives | Who reads it | What it says |",
  "|---|---|---|---|",
  "| Prime skill | sieun-pi `skills/modern-web-guidance`, linked into every box's skill folder | every agent session lists it | Google's flow, search a guide, read it, build with it, name it in the commit |",
  "| Repo skill | `.agents/skills/stack/modern-web-guidance/SKILL.md` | agents in this repo | covers search, admin, api portal, blog, demo, shared UI, Chrome extension, plus 6 rules from the sweep |",
  "| Frontend workflow line | `workflows/frontend-implementation` | every UI build | load the skill, look up a guide per UI pattern |",
  "| CLI | installed on us-metal02, `npx` on the Mac | both skills | `search`, `retrieve`, `legacy-scan` |",
].join("\n");

test("each table column gets a wrap floor from its longest cell, and a short first column is pinned", () => {
  assert.equal(columnClass([{ text: "CLI" }, { text: "yes" }]), "col-tiny");
  assert.equal(columnClass([{ text: "Piece" }, { text: "Frontend workflow line" }]), "col-short");
  assert.equal(columnClass([{ text: "Who reads it" }, { text: "every agent session lists it" }]), "col-short");
  assert.equal(columnClass([{ text: "What it says" }, { text: "load the skill, look up a guide per UI pattern" }]), "col-long");
  assert.equal(columnClass([{ text: "[the board panel page](wiki:sessions/2026/10/28/board-panel.md)" }]), "col-short");
  const html = renderMarkdown(WIDE_TABLE, { plain: true });
  assert.deepEqual([...html.matchAll(/<th class="(col-\w+)"/g)].map((m) => m[1]), ["col-short", "col-long", "col-short", "col-long"]);
  assert.match(html, /<table class="sticky-first">/);
  assert.match(renderMarkdown("| Step | Note |\n|---|---|\n| a whole sentence in the first column | x |"), /<table class="">/);
});

test("a path in a code span breaks after each slash, so a table cell wraps it at a folder", () => {
  assert.match(renderMarkdown("Run `workflows/frontend-implementation` now."), /<code>workflows\/<wbr>frontend-implementation<\/code>/);
  assert.match(renderMarkdown("See `apps/chat/server/http.ts:42`."), /<span class="link-text"><span class="link-head"><svg[^>]*>.*?<\/svg>apps\/<\/span><wbr><span class="path-part">chat\/<\/span><wbr><span class="path-part">server\/<\/span><wbr><span class="path-part">http\.ts:42<\/span><\/span>/);
});

test("file paths in code spans and in text become pills that copy, and other code spans stay code", () => {
  const html = renderMarkdown("See `apps/chat/server/http.ts:42`, `markdown.ts:10` and web/src/lib/ui/prose.css, but not `npm test` or `a/b`.");
  assert.match(html, /<a class="artifact-link file-link path-pill" data-target="file:apps\/chat\/server\/http\.ts:42"[^>]*><span class="link-text"><span class="link-head"><svg[^>]*>.*?<\/svg>apps\/<\/span><wbr><span class="path-part">chat\/<\/span><wbr><span class="path-part">server\/<\/span><wbr><span class="path-part">http\.ts:42<\/span><\/span><\/a>/);
  assert.ok(html.includes('data-target="file:markdown.ts:10"'));
  assert.ok(html.includes('data-target="file:web/src/lib/ui/prose.css"'), "a bare path in text, without the trailing comma");
  assert.ok(html.includes("<code>npm test</code>"));
  assert.ok(html.includes("<code>a/<wbr>b</code>"));
  assert.doesNotMatch(renderMarkdown("Open https://example.com/a/b.ts now."), /path-pill/, "a URL is no path");
});

test("thread, job and wiki links are pills, and board ids the board knows are chips", () => {
  const html = renderMarkdown("Read thread:0f1e0000-0000-4000-8000-000000000001:14, job:check-ci, [the job](job:Read the logs), wiki:sessions/a.md and p2, not p9.", { board });
  assert.ok(html.includes('data-target="thread:0f1e0000-0000-4000-8000-000000000001:14"'));
  assert.match(html, /<span class="link-text"><span class="link-head"><svg[^>]*>.*?<\/svg>thread<\/span> 0f1e0000:14<\/span>/);
  assert.ok(html.includes('data-target="job:check-ci"'));
  assert.ok(html.includes('data-target="job:Read the logs"'));
  assert.ok(html.includes('class="artifact-link wiki-link" data-target="wiki:sessions/a.md"'));
  assert.ok(html.includes('data-board-id="p2"'));
  assert.doesNotMatch(html, /data-board-id="p9"/);
});

test("GitHub pull requests, issues and commits are cards, with the link text as the title", () => {
  const html = renderInline("[Fold long code](https://github.com/sieu-n/sieun-pi/pull/42) and https://github.com/sieu-n/sieun-pi/issues/7 and [the fix](https://github.com/sieu-n/sieun-pi/commit/51e88622a1b2c3d4)");
  assert.match(html, /<a class="gh-card" data-gh="pull" href="https:\/\/github\.com\/sieu-n\/sieun-pi\/pull\/42"[^>]*>.*<span class="gh-repo">sieu-n\/sieun-pi<\/span><span class="gh-ref">#42<\/span><span class="gh-title">Fold long code<\/span><\/a>/s);
  assert.match(html, /data-gh="issues".*<span class="gh-ref">#7<\/span><\/a>/s);
  assert.match(html, /data-gh="commit".*<span class="gh-ref">51e8862<\/span><span class="gh-title">the fix<\/span>/s);
});

test("web links carry the site icon and the domain, a bare URL shows host and path, and an image URL embeds", () => {
  const html = renderInline("[Vite guide](https://vite.dev/guide/) and https://example.com/a/b?c=1 and https://example.com/shot.png");
  assert.match(html, /<a class="web-link" href="https:\/\/vite\.dev\/guide\/"[^>]*><img class="favicon" src="https:\/\/vite\.dev\/favicon\.ico"[^>]*><span class="link-text">Vite guide<\/span><span class="link-domain">vite\.dev<\/span><\/a>/);
  assert.match(html, /<span class="link-text">example\.com\/a\/b\?c=1<\/span><\/a>/);
  assert.match(html, /<img class="md-image" data-src="https:\/\/example\.com\/shot\.png"/);
  assert.doesNotMatch(renderInline("[vite.dev docs](https://vite.dev/)"), /link-domain/, "no domain when the text names it");
});

test("a local screenshot path loads through /api/local-image as a copy at its drawn width, and the lightbox gets the file", () => {
  const html = renderMarkdown("![Board panel](/tmp/shot.png)");
  assert.match(html, /<img class="md-image" data-src="\/api\/local-image\?path=%2Ftmp%2Fshot\.png&amp;w=480" data-srcset="\/api\/local-image\?path=%2Ftmp%2Fshot\.png&amp;w=480 1x, \/api\/local-image\?path=%2Ftmp%2Fshot\.png&amp;w=960 2x" data-full="\/api\/local-image\?path=%2Ftmp%2Fshot\.png" src="data:image\/gif;base64,[^"]+" alt="Board panel"/);
  assert.doesNotMatch(html, / srcset=/, "an image is built with a src and no srcset, or Chromium keeps it (markdown.ts BLANK_IMAGE)");
  assert.doesNotMatch(html, / width=/, "no box size without the server's imageSizes");
});

test("a screenshot whose size the server sent draws its box at that size before it loads", () => {
  const html = renderMarkdown("![Board panel](/tmp/sized.png) and ~/x/thumb.png", { imageSizes: { "/tmp/sized.png": { width: 1280, height: 800 }, "~/x/thumb.png": { width: 300, height: 600 } } });
  assert.match(html, /<img class="md-image sized" [^>]*width="1280" height="800" style="--w: 1280; --h: 800"/);
  assert.match(html, /<img class="md-image thumb sized" data-src="\/api\/local-image\?path=~%2Fx%2Fthumb\.png&amp;w=160"[^>]*width="300" height="600"/);
});

test("an upload loads as its sized copy, and a web image as it is", () => {
  assert.deepEqual(sizedImage("/api/uploads/ab-12.png", 360), { src: "/api/uploads/ab-12.png?w=360", srcset: "/api/uploads/ab-12.png?w=360 1x, /api/uploads/ab-12.png?w=720 2x" });
  assert.equal(sizedImage("https://example.com/shot.png", 480), null);
  assert.equal(sizedImage("/api/uploads/report.pdf?name=report.pdf", 480), null);
});

test("a wide diagram keeps 80% of its drawn width before it scrolls", () => {
  assert.equal(readable('<svg id="m" width="100%" style="max-width: 1000px;" viewBox="0 0 1000 200">'), '<svg id="m" width="100%" style="max-width: 1000px; min-width: min(800px, 1000px);" viewBox="0 0 1000 200">');
});

test("a mention chip takes the longest known name, commas, spaces and a trailing dot included", () => {
  const mentions = new Map([
    ["search product, misc.", { id: "ag_search-product-misc", kind: "agent" as const }],
    ["search", { id: "ag_search", kind: "agent" as const }],
    ["vent", { id: "ag_vent", kind: "agent" as const }],
  ]);
  const html = renderMarkdown("@Search product, misc. research the auth stack, then ask @Vent. Not @Ventura or @Searching.", { mentions });
  assert.match(html, /data-mention-id="ag_search-product-misc">.*<span class="text">Search product, misc\.<\/span><\/button> research/s);
  assert.match(html, /data-mention-id="ag_vent">.*<span class="text">Vent<\/span><\/button>\. Not @Ventura or @Searching\./s);
  assert.equal(html.match(/data-mention-id/g)?.length, 2);
});

test("every wiki form a chat writes names the page's content path, and a content-folder path is a wiki link", () => {
  for (const form of ["domains/x.html", "/domains/x.html", "page/domains/x.html", "wiki/page/domains/x.html", "host.ts.net:5176/page/domains/x.html#top", "https://h.ts.net:5176/page/domains/x.html", "https://h.ts.net:5184/wiki/domains/x.html?q=1"]) {
    assert.equal(wikiLinkPath(form), "domains/x.html", form);
  }
  assert.equal(wikiLinkPath("https://example.com/domains/x.html"), null);
  assert.equal(wikiLinkPath("../etc/passwd"), null);
  const html = renderMarkdown("[page](wiki:https://h.ts.net:5176/page/domains/x.html), apps/llm-wiki/content/domains/y.html and ~/.pi/wiki/content/domains/z.html");
  for (const page of ["x", "y", "z"]) assert.ok(html.includes(`data-target="wiki:domains/${page}.html"`), page);
});

test("a code span that is one target or one job name is its link, and bare absolute paths are pills or images", () => {
  const html = renderMarkdown("`wiki:a/b.html`, `thread:abc-1`, `job:x`, `fast search` and `npm test`; /home/sieun/work/post-parity/ and ~/work/x, /tmp/shot.png, but not and/or or /s.", { jobs: ["fast search"] });
  for (const target of ["wiki:a/b.html", "thread:abc-1", "job:x", "job:fast search", "file:/home/sieun/work/post-parity/", "file:~/work/x"]) assert.ok(html.includes(`data-target="${target}"`), target);
  assert.ok(html.includes("<code>npm test</code>"));
  assert.match(html, /<img class="md-image thumb" data-src="\/api\/local-image\?path=%2Ftmp%2Fshot\.png&amp;w=160"/);
  assert.ok(html.includes("but not and/or or /s."));
});

test("a job's name in plain text stays text, and only an explicit job form is a job link", () => {
  const jobs = ["remind me", "save for later", "mark unread", "fast search"];
  const plain = renderMarkdown("remind me tomorrow, save for later, then mark unread. Ask fast search too.", { jobs });
  assert.doesNotMatch(plain, /data-target="job:/);
  assert.doesNotMatch(plain, /artifact-link/);
  assert.ok(plain.includes("remind me tomorrow, save for later, then mark unread. Ask fast search too."));
  const explicit = renderMarkdown("job:check-ci, [the reminder](job:remind me) and `save for later`", { jobs });
  for (const target of ["job:check-ci", "job:remind me", "job:save for later"]) assert.ok(explicit.includes(`data-target="${target}"`), target);
});

test("loopback links keep their port and draw a server icon, not a favicon, and links into this app open in place", () => {
  const html = renderMarkdown("Open localhost:5180/campaigns and http://127.0.0.1:8080/x.", { plain: true });
  assert.match(html, /<a class="web-link local-link" href="http:\/\/localhost:5180\/campaigns"[^>]*><svg[^>]*>.*?<\/svg><span class="link-text">localhost:5180\/campaigns<\/span><\/a>/);
  assert.ok(html.includes('href="http://127.0.0.1:8080/x"'));
  assert.doesNotMatch(html, /favicon/);
  const mentions = new Map([["vent-dev", { id: "ch_181e61a3", kind: "channel" as const }], ["vent", { id: "ag_vent", kind: "agent" as const }]]);
  const app = renderMarkdown("https://h.ts.net:5184/#/c/ch_181e61a3 and https://h.ts.net:5184/#/c/dm_vent", { mentions });
  assert.match(app, /<a class="artifact-link app-link" href="#\/c\/ch_181e61a3"[^>]*>.*<span class="link-text"><span class="link-head"><svg[^>]*>.*?<\/svg>#vent-dev<\/span><\/span>/);
  assert.match(app, /href="#\/c\/dm_vent"[^>]*>.*?<span class="link-text"><span class="link-head"><svg[^>]*>.*?<\/svg>vent<\/span><\/span>/);
  assert.doesNotMatch(app, /target="_blank"/);
});

test("a post's board ids and job names resolve against its author's board and jobs", () => {
  const room = { board, jobs: ["room job"], authors: new Map([["ag_other", { board: { chatId: "other", titles: new Map([["p9", "Other step"]]) }, jobs: ["other job"] }]]) };
  const own = renderMarkdown("p9, p2, `other job` and `room job`", withAuthor(room, "ag_other"));
  assert.ok(own.includes('data-board-id="p9" data-chat-id="other"'));
  assert.doesNotMatch(own, /data-board-id="p2"/);
  assert.ok(own.includes('data-target="job:other job"'));
  assert.doesNotMatch(own, /job:room job/);
  assert.equal(withAuthor(room, "owner"), room);
});

test("previewLinks lists each linked wiki page once, with no images and no other targets", () => {
  assert.deepEqual(
    previewLinks("wiki:a/b.html and [x](wiki:a/b.html), [[c/d.md]], https://h:5184/wiki/e.html ![i](wiki:f.png) `apps/llm-wiki/content/g.html` ~/.pi/wiki/content/h.html [j](job:x)"),
    ["a/b.html", "c/d.md", "e.html", "g.html", "h.html"].map((path) => ({ kind: "wiki", path })),
  );
  assert.deepEqual(previewLinks("no pages here"), []);
});

test("a chat post keeps an agent's bold as text, and the owner's own post draws his bold", () => {
  assert.doesNotMatch(renderMarkdown("**Status:** shipped", { plain: true }), /<strong>/);
  assert.match(renderMarkdown("**ship it** today", { plain: true, bold: true }), /<strong>ship it<\/strong> today/);
});

test("a dynamic import that did not download reads as a fetch failure in each engine's words, and a parse error does not", () => {
  for (const message of [
    "Failed to fetch dynamically imported module: http://127.0.0.1:35593/assets/mermaid.core-RUcgBw9W.js",
    "error loading dynamically imported module: http://127.0.0.1:5184/assets/flowDiagram-abc.js",
    "Importing a module script failed.",
  ]) assert.equal(isFetchFailure(new TypeError(message)), true, message);
  assert.equal(isFetchFailure(new Error("Parse error on line 2:\n...a --> [unclosed")), false);
  assert.equal(isFetchFailure("Failed to fetch dynamically imported module"), false, "only an Error");
  assert.equal(new DiagramLoadError().message, "Its drawing code did not download. Reload the page to try again.");
});

test("a draw whose code did not download runs once more, a second such failure is a load error, and a parse error is not tried again", async () => {
  const failed = () => new TypeError("Failed to fetch dynamically imported module: http://127.0.0.1:5184/assets/mermaid.core-RUcgBw9W.js");
  const runs = (outcomes: (string | Error)[]) => {
    const log = { draws: 0, forgot: 0 };
    const draw = async () => {
      const next = outcomes[log.draws++]!;
      if (next instanceof Error) throw next;
      return next;
    };
    return { log, result: withFetchRetry(draw, () => void log.forgot++) };
  };
  const second = runs([failed(), "<svg/>"]);
  assert.equal(await second.result, "<svg/>");
  assert.deepEqual(second.log, { draws: 2, forgot: 1 }, "the kept import is dropped before the second try");
  const never = runs([failed(), failed(), "<svg/>"]);
  await assert.rejects(never.result, DiagramLoadError);
  assert.deepEqual(never.log, { draws: 2, forgot: 2 }, "no third try");
  const parse = runs([new Error("Parse error on line 2:"), "<svg/>"]);
  await assert.rejects(parse.result, /Parse error on line 2/);
  assert.deepEqual(parse.log, { draws: 1, forgot: 0 });
  assert.deepEqual(runs(["<svg/>"]).log.forgot, 0);
});
