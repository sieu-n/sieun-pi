/**
 * The render cache of web/src/lib/ui/markdown.ts: what it holds, and which posts render again when the context changes.
 * Until 11-30 each cache key held every job name of the room's agents by value, 10 to 28 KB a key: after the owner's 248 opens the cache
 * took 16.5 MB for 848 renders, and one new job rendered all 100 posts of a room again (p466, ~/work/p466-mac-memory/md-cache/report.md).
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/channel/markdown-cache.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { parses, renderInline, renderMarkdown, type MarkdownContext } from "../../web/src/lib/ui/markdown.ts";

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
const heapUsed = (): number => {
  for (let i = 0; i < 4; i++) collect();
  return process.memoryUsage().heapUsed;
};
/** The renders one call made. */
const rendersOf = (run: () => void): number => {
  const before = parses.count;
  run();
  return parses.count - before;
};

const JOBS = 900;
const jobNames = (): string[] => Array.from({ length: JOBS }, (_, i) => `p${400 + (i % 80)}-fix-job-number-${i}`);
const mentions = (): Map<string, { id: string; kind: "person" | "agent" | "channel"; self?: boolean }> =>
  new Map([
    ["agent factory", { id: "ag_agent-factory", kind: "agent" as const }],
    ["vent", { id: "ag_vent", kind: "agent" as const }],
    ["sw-factory-build", { id: "ch_14ad7a70", kind: "channel" as const }],
    ["owner", { id: "owner", kind: "person" as const, self: true }],
  ]);
const titles = (): Map<string, string> => new Map(Array.from({ length: 500 }, (_, i) => [`p${i}`, `Step ${i}`]));
/** A room's context as Conversation.svelte builds it after any change of the jobs: every list and map is a new object. */
const roomContext = (jobs: string[], board = titles()): MarkdownContext => ({ plain: true, jobs, mentions: mentions(), board: { chatId: "ag_agent-factory", titles: board } });

/** A post as an agent writes one: a job in a code span, a board id, a mention, a path, a list and a code block. */
const post = (i: number): string =>
  [
    `Report ${i}: the job \`p${400 + (i % 80)}-fix-job-number-${i % JOBS}\` finished p${i % 500}, and @vent has the rest of \`not a job ${i}\`.`,
    `- It changed apps/chat/web/src/lib/ui/markdown.ts:${i} and **nothing** else.\n- The numbers are in [the report](wiki:sessions/report-${i}).`,
    "```ts\nconst cache = new Map<string, string>();\n```",
  ].join("\n\n");

test("the cache holds about the HTML of its posts, not the context's job names with each", (t) => {
  const posts = Array.from({ length: 1500 }, (_, i) => post(i));
  const context = roomContext(jobNames());
  const before = heapUsed();
  let chars = 0;
  for (const text of posts) {
    const html = renderMarkdown(text, context);
    // marked builds the HTML as a rope of small strings, and a regex over it makes it one string, as DOMPurify's answer is on the page.
    assert.ok(!/\0/.test(html));
    chars += text.length + html.length;
  }
  const grew = heapUsed() - before;
  t.diagnostic(`1,500 kept renders took ${(grew / 1048576).toFixed(2)} MB of heap for ${(chars / 1048576).toFixed(2)} MB of texts and HTML`);
  // The key with 900 job names was 26 KB a post: 39 MB here, against 2 MB of texts and HTML.
  assert.ok(grew < 2 * chars, `1,500 kept renders took ${(grew / 1048576).toFixed(1)} MB of heap, over twice their texts and HTML (${(chars / 1048576).toFixed(1)} MB)`);
  assert.equal(rendersOf(() => posts.forEach((text) => renderMarkdown(text, context))), 0, "a kept post renders again under the same context");
});

test("a job event renders again only the posts that name the new job", () => {
  const posts = Array.from({ length: 100 }, (_, i) => post(10_000 + i));
  const names = jobNames();
  const draw = (jobs: string[]): string[] => {
    const context = roomContext(jobs);
    return posts.map((text) => renderMarkdown(text, context));
  };
  const first = draw(names);
  assert.equal(parses.count > 0, true);
  // A job's status or preview changed: the page derives each list again, with the same names.
  assert.equal(rendersOf(() => draw([...names])), 0, "the same job names in a new list rendered posts again");
  // A new job that no post names.
  assert.equal(rendersOf(() => draw(["a brand new job", ...names])), 0, "a new job rendered posts that do not name it");
  // A new job that 2 of the 100 posts name in a code span: those 2 render again and link it, the others stay.
  let linked: string[] = [];
  assert.equal(rendersOf(() => (linked = draw(["not a job 10007", "not a job 10042", ...names]))), 2);
  assert.match(linked[7]!, /data-target="job:not a job 10007"/);
  assert.match(linked[42]!, /data-target="job:not a job 10042"/);
  assert.deepEqual(linked.filter((html, i) => html !== first[i]).length, 2);
  // The job is archived: the same 2 render again and lose the link.
  assert.equal(rendersOf(() => assert.deepEqual(draw(names), first)), 2);
});

test("a board change renders again only the posts with that id", () => {
  const names = jobNames();
  const posts = ["p12 is done.", "p13 is done.", "p9999 is not on the board.", "No id here."];
  const draw = (board: Map<string, string>): string[] => posts.map((text) => renderMarkdown(text, roomContext(names, board)));
  const first = draw(titles());
  assert.match(first[0]!, /class="id-chip"[^>]*data-board-id="p12" data-chat-id="ag_agent-factory" title="Step 12"/);
  assert.doesNotMatch(first[2]!, /id-chip/);
  assert.equal(rendersOf(() => draw(titles())), 0);
  // A new step joins the board: only the post that names it renders again.
  let after: string[] = [];
  assert.equal(rendersOf(() => (after = draw(titles().set("p9999", "A new step")))), 1);
  assert.match(after[2]!, /data-board-id="p9999"[^>]*title="A new step"/);
  // A step's title changes with the same number of steps, which the old key (chat id and step count) did not see.
  assert.equal(rendersOf(() => (after = draw(titles().set("p12", "Renamed")))), 2);
  assert.match(after[0]!, /data-board-id="p12"[^>]*title="Renamed"/);
  assert.doesNotMatch(after[2]!, /id-chip/);
  // Another chat's board, and no board.
  const other: MarkdownContext = { plain: true, board: { chatId: "ag_vent", titles: titles() } };
  assert.match(renderMarkdown(posts[1]!, other), /data-board-id="p13" data-chat-id="ag_vent"/);
  assert.equal(renderMarkdown(posts[1]!, { plain: true }), "<p>p13 is done.</p>\n");
  assert.equal(renderMarkdown(posts[1]!, { plain: true, board: null }), "<p>p13 is done.</p>\n");
  assert.equal(rendersOf(() => renderMarkdown(posts[3]!, other)), 0, "a post with no board id rendered again under another board");
});

test("a change of the mention targets renders again only the posts with an @ or a link into the app", () => {
  const posts = ["@vent look at this.", "Nobody is named here.", "See https://us-metal02-dev.tail0c093d.ts.net:5184/#/c/ch_14ad7a70 for it."];
  const draw = (targets: MarkdownContext["mentions"]): string[] => posts.map((text) => renderMarkdown(text, { plain: true, mentions: targets }));
  const first = draw(mentions());
  assert.match(first[0]!, /class="inline-chip mention" data-mention-kind="agent" data-mention-id="ag_vent"/);
  assert.match(first[2]!, /<span class="link-head"><svg[^>]*>.*?<\/svg>#sw-factory-build<\/span>/);
  assert.equal(rendersOf(() => assert.deepEqual(draw(mentions()), first)), 0, "equal targets in a new map rendered posts again");
  const renamed = mentions();
  renamed.delete("vent");
  renamed.delete("sw-factory-build");
  renamed.set("build", { id: "ch_14ad7a70", kind: "channel" });
  let after: string[] = [];
  assert.equal(rendersOf(() => (after = draw(renamed))), 2);
  assert.equal(after[0], "<p>@vent look at this.</p>\n");
  assert.match(after[2]!, /<span class="link-head"><svg[^>]*>.*?<\/svg>#build<\/span>/);
  assert.equal(after[1], first[1]);
  assert.equal(draw(null)[0], "<p>@vent look at this.</p>\n");
});

test("an image's size and folder, and the mode of a post, each keep their own render", () => {
  const image = "![shot](/home/sieun/work/shot.png) and ![other](shots/b.png)";
  const plain = renderMarkdown(image, { plain: true });
  assert.doesNotMatch(plain, /sized/);
  assert.match(plain, /<span class="inert-image">Image: other<\/span>/);
  const sized = renderMarkdown(image, { plain: true, imageSizes: { "/home/sieun/work/shot.png": { width: 640, height: 400 } } });
  assert.match(sized, /class="md-image sized"[^>]*width="640" height="400" style="--w: 640; --h: 400"/);
  assert.equal(rendersOf(() => renderMarkdown(image, { plain: true, imageSizes: { "/home/sieun/work/shot.png": { width: 640, height: 400 } } })), 0);
  assert.match(renderMarkdown(image, { plain: true, imageSizes: { "/home/sieun/work/shot.png": { width: 320, height: 200 } } }), /width="320" height="200"/);
  assert.match(renderMarkdown(image, { plain: true, cwd: "/home/sieun/work" }), /path=%2Fhome%2Fsieun%2Fwork%2Fshots%2Fb\.png/);
  assert.equal(renderMarkdown(image, { plain: true }), plain);

  const bold = "# Title\n\n**bold** line\nnext line";
  const doc = renderMarkdown(bold);
  const agent = renderMarkdown(bold, { plain: true });
  const owner = renderMarkdown(bold, { plain: true, bold: true });
  assert.match(doc, /<h1>Title<\/h1>\n<p><strong>bold<\/strong> line\nnext line<\/p>/);
  assert.equal(agent, "<p>Title</p>\n<p>bold line<br>next line</p>\n");
  assert.equal(owner, "<p>Title</p>\n<p><strong>bold</strong> line<br>next line</p>\n");
  assert.equal(renderInline(bold, { plain: true }), "# Title<br><br>bold line<br>next line");
  assert.equal(rendersOf(() => assert.deepEqual([renderMarkdown(bold), renderMarkdown(bold, { plain: true }), renderMarkdown(bold, { plain: true, bold: true })], [doc, agent, owner])), 0);
});
