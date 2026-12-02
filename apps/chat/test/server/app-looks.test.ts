/**
 * `scripts/duties/app-looks.ts`, the helper of the designer's duty "Every app looks like Virev":
 * 1. A shape is off Virev's shapes when no reference control of the same run has its corners, height and text size, and it counts once
 *    per screen; a tile that holds two lines of text has no one shape and is not counted, and neither is a screen that did not render.
 * 2. A screen did not render when the page failed, answered 400 or more, landed on a sign-in page or did not show its words. A screen that
 *    shows its app's signed-out words is counted apart.
 * 3. The duty has three lights. A light with nothing behind it is amber "not measured": no screen walked, no reference control, his posts
 *    not read. A count of 0 off-shape controls from a run in which a screen was not read is amber and says how many.
 * 4. His UI posts come from the kinds file's label where it has one, else from DESIGN_WORDS, never from a room where only agents of
 *    another repo than the duty's agent work (`otherRepoRooms`). The duty's agent comes from DUTY_AGENT, and a run with none fails loudly.
 * 5. The skill holds a post it quotes QUOTE_WORDS words of, a post under a listed note whose words it holds, and a post listed as no
 *    design note.
 * 6. A note repeats a rule when it matches the rule's patterns and the rule was given before it, by a ledger correction in force or by
 *    its phrase in the skill. A repeat is no unheld note, and a post the notes file sorts is no repeat.
 * 7. The strict run's report gives each failed test as a finding, and a listed test file with no result is no reading.
 * 8. A source that does not read never reads as a green 0: a missing database, a database with no real room or no post of his in 30
 *    days, and a missing skill turn both note lights amber with a source_error item, and a missing ledger turns the repeats light amber.
 *    A true 0, when he wrote nothing in a real room in the window, stays green and names his newest post and the test rooms' count.
 * 9. The screens file names a path and words for every screen, each rule of the rules file has patterns that compile, and the duty file's
 *    helper line runs this script.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/app-looks.test.ts
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DESIGN_WORDS, givenRules, heldBy, looksOutput, needsSignIn, notRendered, offShapes, oneLine, otherRepoRooms, ownerPosts, QUOTE_WORDS, quotedRun, repeatsOf, rulesIn, shapeKey, sortNotes,
  parseNotesFile, strictFindings, uiPosts, unheldNotes, wrongSource, type DesignRule, type NotesFile, type OwnerPost, type ScreenRead, type ScreensFile, type Shape,
} from "../../scripts/duties/app-looks.ts";

const duties = fileURLToPath(new URL("../../scripts/duties/", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "app-looks-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const shape = (radius: number, height: number, font: number, text = "Run", lines = 1): Shape => ({ text, radius, height, font, lines, cls: "" });
const screen = (app: string, name: string, reference: boolean, shapes: Shape[], more: Partial<ScreenRead> = {}): ScreenRead =>
  ({ app, screen: name, url: `https://x/${name}`, reference, status: 200, final: `https://x/${name}`, title: name, seen: true, shapes, boxes: [], captions: [], ...more });
const post = (room: string, id: string, text: string, at = 1000): OwnerPost => ({ room, roomName: `#${room}`, id, at, text });
const NO_NOTES: NotesFile = { notes: [], not_design: [] };

test("a shape is off Virev's shapes when no reference control has its corners, height and text size, and counts once per screen", () => {
  const reads = [
    screen("virev.ai", "Find", true, [shape(6, 32, 12), shape(8, 36, 12.5), shape(14, 28, 12, "Tag"), shape(8, 16, 0, "A switch")]),
    screen("API portal", "Home", false, [shape(6, 32, 12, "Run"), shape(12, 48, 15, "Get an API key"), shape(12, 48, 15, "Read the docs"), shape(24, 48, 15, "Try it free"), shape(8, 16, 0, "Verified only")]),
  ];
  const { reference, referenceControls, off } = offShapes(reads);
  assert.equal(referenceControls, 4);
  assert.deepEqual([...reference].sort(), ["6px corners, 32px tall, 12px text", "8px corners, 36px tall, 12.5px text", "round corners, 16px tall, no text", "round corners, 28px tall, 12px text"]);
  assert.deepEqual(off.map(row => [row.shape, row.controls.map(one => one.text)]), [
    ["12px corners, 48px tall, 15px text", ["Get an API key", "Read the docs"]],
    ["round corners, 48px tall, 15px text", ["Try it free"]],
  ]);
});

test("a tile that fits two lines of its text has no one shape, and a screen that did not render adds nothing", () => {
  assert.equal(oneLine(shape(8, 72, 16, "Creators who post about toner", 2.4)), false);
  assert.equal(shapeKey(shape(9999, 28, 12)), "round corners, 28px tall, 12px text");
  const reads = [
    screen("virev.ai", "Find", true, [shape(6, 32, 12)]),
    screen("virev.ai", "Broken style page", true, [shape(3, 99, 30)], { status: 500 }),
    screen("Blog", "Home", false, [shape(8, 72, 16, "A post card", 3), shape(3, 99, 30, "Odd")]),
    screen("Blog", "Down", false, [shape(1, 1, 1, "Never read")], { error: "the box browser call took over 110 s" }),
  ];
  assert.deepEqual(offShapes(reads).off.map(row => row.controls[0]!.text), ["Odd"], "the 500 page's control is no reference shape, the tile is skipped, the failed screen is not read");
});

test("a screen did not render when it failed, answered an error, landed on a sign-in page or did not show its words", () => {
  assert.equal(notRendered(screen("a", "ok", false, [])), null);
  assert.match(notRendered(screen("a", "s", false, [], { error: "net::ERR_CONNECTION_REFUSED" }))!, /REFUSED/);
  assert.match(notRendered(screen("a", "s", false, [], { status: 500 }))!, /HTTP 500/);
  assert.match(notRendered(screen("a", "s", false, [], { final: "https://x/sign-in?next=%2F" }))!, /sign-in/);
  assert.match(notRendered(screen("a", "s", false, [], { seen: false, head: "not found" }))!, /did not show its words in 30 s; it showed "not found"/);
  const locked = screen("API portal", "Billing", false, [], { seen: true, signedOut: true });
  assert.equal(notRendered(locked), null);
  assert.equal(needsSignIn(locked), true);
});

test("the three lights count his unheld notes, his repeats and the off-shape controls, and the rest is in the output", () => {
  const reads = [
    screen("virev.ai", "Find", true, [shape(6, 32, 12)], { boxes: ["a reference box"] }),
    screen("API portal", "Home", false, [shape(6, 32, 12), shape(12, 48, 15, "Get an API key")], { boxes: ["Plan", "Usage"], shot: "/s/home.png" }),
    screen("API portal", "Pricing", false, [], { status: 404 }),
    screen("API portal", "Billing", false, [], { signedOut: true }),
  ];
  const ui = [post("ch_a", "p1", "hover animations"), post("ch_a", "p2", "container ugly fat bad."), post("ch_a", "p3", "apps ㄱㄱ")];
  const out = looksOutput({
    reads, notes: { read: 9, ui, unheld: [ui[0]!], repeats: [{ post: ui[1]!, rules: ["less_padding", "less_grey"] }], notInSkill: ["less_grey"], ruleCounts: { less_padding: 4, less_grey: 1 } },
    ruleTests: { ran: 96, findings: [{ file: "apps/search/tests/unit/no-filler.test.ts", test: "no filler copy", first: "expected [ 'a.svelte: helper text' ] to deeply equal []" }] },
  });
  assert.deepEqual(out.lights.map(one => [one.label, one.value, one.color]), [
    ["his UI notes of the last day not in the virev-design skill", 1, "red"],
    ["his UI notes of the last day that repeat a rule he already gave", 1, "red"],
    ["control shapes virev.ai draws nowhere, outside virev.ai", 1, "red"],
  ]);
  assert.equal(out.lights.every(one => one.target === "at most 0"), true);
  assert.deepEqual(
    [out.metrics.screens_not_rendered, out.metrics.screens_need_sign_in, out.metrics.boxed_containers, out.metrics.reference_boxes, out.metrics.design_rule_tests_run, out.metrics.design_rule_findings, out.metrics.rules_not_in_skill],
    [1, 1, 2, 1, 96, 1, 1]);
  assert.deepEqual(out.flagged.map(flag => flag.kind), [
    "design_note", "design_rule_repeat", "rule_not_in_skill", "rule_counts", "screen_not_rendered", "needs_sign_in", "off_shape", "boxed_container", "boxed_container", "design_rule_finding",
  ]);
  assert.match(out.flagged[1]!.excerpt, /^repeats less_padding, less_grey\. #ch_a p2: container ugly fat bad\./);
  assert.match(out.flagged[3]!.excerpt, /last 30 days: less_padding 4, less_grey 1/);
  assert.match(out.flagged[6]!.excerpt, /1 with 12px corners, 48px tall, 15px text, such as "Get an API key".*shot \/s\/home\.png/);
  const green = looksOutput({ reads: [reads[0]!, screen("Blog", "Home", false, [shape(6, 32, 12)])], notes: { read: 3, ui: [], unheld: [], repeats: [], notInSkill: [] } });
  assert.deepEqual(green.lights.map(one => [one.value, one.color]), [[0, "green"], [0, "green"], [0, "green"]]);
  assert.equal("design_rule_findings" in green.metrics, false, "a run that left the tests out has no finding count");
});

test("a light with nothing behind it is amber, and so is a 0 from a run that did not read a screen", () => {
  const none = looksOutput({ reads: [], notes: { error: "unable to open database file" }, ruleTests: { error: "vitest wrote no result for tests/unit/no-filler.test.ts" } });
  assert.deepEqual(none.lights.map(one => [one.value, one.color]), Array(3).fill(["not measured", "amber"]));
  assert.deepEqual(none.flagged.map(flag => flag.kind), ["source_error", "source_error"]);
  const noBrowser = looksOutput({ reads: [], notes: { read: 4, ui: [], unheld: [], repeats: [], notInSkill: [] }, walkError: "the box runner exited" });
  assert.deepEqual(noBrowser.lights.map(one => [one.value, one.color]), [[0, "green"], [0, "green"], ["not measured", "amber"]]);
  assert.match(noBrowser.flagged[0]!.excerpt, /the walk read no screen: the box runner exited/);
  const sorted = { read: 0, ui: [], unheld: [], repeats: [], notInSkill: [] };
  // The reference did not render, so no app control has a shape to be compared with.
  const noReference = looksOutput({ reads: [screen("virev.ai", "Find", true, [], { status: 502 }), screen("Blog", "Home", false, [shape(3, 99, 30)])], notes: sorted });
  assert.deepEqual(noReference.lights[2], { label: "control shapes virev.ai draws nowhere, outside virev.ai", value: "not measured", target: "at most 0", color: "amber" });
  const missed = looksOutput({ reads: [screen("virev.ai", "Find", true, [shape(6, 32, 12)]), screen("Blog", "Home", false, [shape(6, 32, 12)]), screen("API portal", "MCP", false, [], { seen: false, head: "" })], notes: sorted });
  assert.deepEqual([missed.lights[2]!.value, missed.lights[2]!.color], ["0, with 1 screen not read", "amber"]);
});

test("his UI posts come from the kinds file's label, else from DESIGN_WORDS, and never from another agent's room", () => {
  for (const text of ["container ugly fat bad.", "sidebar icons should ALL have nice appropriate hover icons like the main site", "topup ui is ugly af", "이 버튼 디자인 다시"]) assert.ok(DESIGN_WORDS.test(text), text);
  for (const text of ["is API portal all up now btw? are ppl using it again?", "how's komodo going?", "slop slop slop you talk disgusting"]) assert.ok(!DESIGN_WORDS.test(text), text);
  const posts = [
    post("ch_a", "p1", "apps ㄱㄱ"),
    post("ch_a", "p2", "what's this bullshit container btw?"),
    post("ch_a", "p3", "container ugly fat bad."),
    post("ch_a", "p4", "how's komodo going?"),
    post("ch_sw", "p5", "the sidebar is ugly"),
  ];
  const kinds = { "ch_a:p1": { kind: "ui_build" }, "ch_a:p2": { kind: "past" }, "ch_sw:p5": { kind: "ui_build" } };
  assert.deepEqual(uiPosts(posts, kinds, ["ch_sw"]).map(one => one.id), ["p1", "p3"], "p1 by its label, p3 by its words; p2's label says past, p4 has no word, p5 is sw factory's room");
});

test("the rooms left out are those where agents work and none works in the duty agent's repo, read from its home on any box", () => {
  const rooms = [
    { id: "ch_app", members: [{ agent: "ag_designer" }] },
    { id: "ch_mixed", members: [{ agent: "ag_factory" }, { agent: "ag_designer" }] },
    { id: "ch_sw", members: [{ agent: "ag_factory" }] },
    { id: "dm_factory" },
    { id: "dm_designer" },
    { id: "ch_nobody" },
    { id: "ch_gone", members: [{ agent: "ag_archived_long_ago" }] },
  ];
  assert.deepEqual(otherRepoRooms(AGENTS, rooms, "ag_designer"), ["ch_sw", "dm_factory"]);
  assert.deepEqual(otherRepoRooms(AGENTS, rooms, "ag_factory"), ["ch_app", "dm_designer"]);
  assert.throws(() => otherRepoRooms(AGENTS, rooms, "ag_nobody"), /no agent ag_nobody with a home in chat\.sqlite/);
});

test("run as a script, his UI posts in a room of another repo's agents are left out, and a run with no agent fails loudly", () => {
  const now = Date.parse("2026-12-01T06:02:00Z"), hour = 3_600_000;
  const skill = join(dir, "virev-design-rooms");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "Rules.\n");
  const ledger = join(dir, "corrections-rooms.json");
  writeFileSync(ledger, JSON.stringify({ corrections: [{ id: "c48", at: "2026-10-12T05:00:00Z", status: "active" }] }));
  const db = chatDb("repos.sqlite", [["ch_app", "dev-app", { members: [{ agent: "ag_designer" }] }], ["ch_sw", "sw-factory-build", { members: [{ agent: "ag_factory" }] }]], [
    ["ch_app", "p1", "owner", "the sidebar is ugly", now - hour],
    ["ch_sw", "p1", "owner", "the room list container is ugly", now - hour],
  ]);
  const files = { skill, ledger, kinds: join(dir, "no-kinds.json"), notes: join(dir, "no-notes.json"), db };
  const read = runHelper(files);
  assert.deepEqual([read.metrics.owner_posts_24h, read.metrics.ui_notes_24h], [2, 1], "the ch_sw post is about sieun-pi, where only agent factory works");
  const byHand = runHelper({ ...files, agent: "ag_factory" }, null);
  assert.equal(byHand.metrics.ui_notes_24h, 1, "--agent names the agent of a run by hand");
  const none = runHelper(files, null);
  assert.ok(none.flagged.some(flag => flag.kind === "source_error" && /no agent: the duty runner sets DUTY_AGENT, and a run by hand passes --agent <agent id>/.test(flag.excerpt)),
    JSON.stringify(none.flagged));
  assert.deepEqual(none.lights.slice(0, 2).map(one => one.value), ["not measured", "not measured"]);
});

test("the skill holds a post it quotes, a post under a listed note whose words it holds, and a post listed as no design note", () => {
  const skill = 'Rule 5. "this bento layout is almost always bad choice. again. look at Virev design" (p72). Follow the real screen.\nA platform always shows its coloured mark.';
  const bento = post("ch_a", "p72", "also remove this bullshit,\n\nand this bento layout is almost always bad choice. again. look at Virev design");
  assert.ok(quotedRun(bento.text, skill) >= QUOTE_WORDS);
  assert.equal(heldBy(bento, skill, NO_NOTES), "quoted");
  const short = post("ch_a", "p60", "hover animations");
  assert.equal(quotedRun("look at Virev", skill), 3);
  assert.equal(heldBy(short, skill, NO_NOTES), null);
  const logos = post("ch_a", "p144", "use colored Platform logos throughout");
  const notes: NotesFile = {
    notes: [{ id: "platform-logos", posts: ["ch_a/p144"], words: "use colored Platform logos throughout", rule: "A platform shows its coloured mark.", match: ["coloured mark|colored mark"] },
      { id: "hover", posts: ["ch_a/p60"], words: "hover animations", rule: "Rail icons animate on hover.", match: ["hover animation"] }],
    not_design: [{ post: "ch_a/p93", why: "a pick between two layouts, no rule" }],
  };
  assert.equal(heldBy(logos, skill, notes), "note platform-logos");
  assert.equal(heldBy(short, skill, notes), null, "its note is listed, and the skill does not hold the note's words yet");
  assert.match(heldBy(post("ch_a", "p93", "apps ㄱㄱ"), skill, notes)!, /not a design note/);
  assert.deepEqual(unheldNotes([bento, short, logos], skill, notes).map(one => one.id), ["p60"]);
});

test("a notes file in another form fails with its file name, and a missing not_design list reads as empty", () => {
  assert.throws(() => parseNotesFile({ notes: [{ id: "p13", room: "#dev-ops-admin", words: "absolutely horrendous" }] }, "notes.json"), /notes\.json: notes\[0\] lacks/);
  assert.deepEqual(parseNotesFile({ notes: [{ id: "a", posts: ["ch_a/p1"], words: "w", rule: "r", match: ["x"] }] }, "notes.json").not_design, []);
});

const RULES: DesignRule[] = [
  { key: "less_padding", rule: "Screens stay compact.", corrections: ["c48"], skill: "fat-as-fuck containers", skillSince: "2026-10-19", match: ["\\bfat\\b", "too (tall|fat)"] },
  { key: "filler_text", rule: "No filler copy.", corrections: ["c125"], skill: "no filler", skillSince: null, match: ["(remove )?(this|is also) bullshit", "unslop"], unless: "slack|reply style" },
  { key: "no_pills", rule: "No pills.", corrections: [], skill: "grey pill track", skillSince: "2026-10-16", match: ["\\bpill[^.\\n]{0,25}(confusing|sucks|ugly)"] },
  { key: "hover", rule: "Icons animate on hover.", corrections: [], skill: "hover animation", skillSince: null, match: ["hover animations?"] },
];
const at = (iso: string): number => Date.parse(iso);

test("a note repeats a rule that was given before it, by a correction in force or by its phrase in the skill", () => {
  const skill = "Never build fat-as-fuck containers. A choice is never a grey pill track.";
  const corrections = [{ id: "c48", at: "2026-10-12T05:00:00Z", status: "active" }, { id: "c125", at: "2026-10-19T09:00:00Z", status: "retired" }];
  assert.deepEqual(rulesIn(RULES, "container ugly fat bad."), ["less_padding"]);
  assert.deepEqual(rulesIn(RULES, "> this bullshit\nok"), [], "a quoted line is not his own");
  assert.deepEqual(rulesIn(RULES, "unslop your slack replies"), [], "the rule's unless words");
  const given = givenRules(RULES, skill, corrections);
  assert.deepEqual([...given], [["less_padding", { at: at("2026-10-12T05:00:00Z"), inSkill: true }], ["no_pills", { at: at("2026-10-16T00:00:00Z"), inSkill: true }]],
    "filler_text has only a retired correction and no phrase in the skill, and hover has neither");
  const posts = [
    post("ch_a", "p117", "container ugly fat bad.", at("2026-11-30T03:00:00Z")),
    post("ch_a", "p84", "amount pills are ugly af", at("2026-11-30T02:00:00Z")),
    post("ch_a", "p72", "also remove this bullshit", at("2026-11-30T01:00:00Z")),
    post("ch_a", "p60", "hover animations", at("2026-11-30T00:30:00Z")),
    post("ch_a", "p1", "too fat", at("2026-10-01T00:00:00Z")),
  ];
  assert.deepEqual(repeatsOf(posts, RULES, given, NO_NOTES).map(one => [one.post.id, one.rules]), [["p117", ["less_padding"]], ["p84", ["no_pills"]]], "p1 came before the rule was given");
  const notDesign: NotesFile = { notes: [], not_design: [{ post: "ch_a/p84", why: "about the top-up amounts, not pills as a choice" }] };
  assert.deepEqual(repeatsOf(posts, RULES, given, notDesign).map(one => one.post.id), ["p117"]);
  const sorted = sortNotes(posts.slice(0, 4), skill, NO_NOTES, RULES, corrections);
  assert.deepEqual(sorted.repeats.map(one => one.post.id), ["p117", "p84"]);
  assert.deepEqual(sorted.unheld.map(one => one.id), ["p72", "p60"], "a repeat is no unheld note");
  assert.deepEqual(sorted.notInSkill, []);
  // A rule the ledger holds and the skill does not is still a rule he gave, and the output names it for the skill.
  const ledgerOnly = sortNotes([posts[0]!], "", NO_NOTES, RULES, corrections);
  assert.deepEqual([ledgerOnly.repeats.length, ledgerOnly.notInSkill], [1, ["less_padding"]]);
});

test("the strict run's report gives each failed test as a finding, and a listed file with no result is no reading", () => {
  const report = { testResults: [
    { name: "/home/x/auto-sns-agent/apps/search/tests/unit/no-filler.test.ts", assertionResults: [
      { fullName: "no filler > settings", status: "passed" },
      { fullName: "no filler > campaigns", status: "failed", failureMessages: ["AssertionError: expected [ 'a.svelte: helper text' ] to deeply equal []\n    at verdict"] },
    ] },
    { name: "/home/x/auto-sns-agent/apps/search/tests/unit/shared-ui.test.ts", assertionResults: [{ fullName: "shared ui", status: "passed" }] },
  ] };
  assert.deepEqual(strictFindings(report, ["tests/unit/no-filler.test.ts", "tests/unit/shared-ui.test.ts"]), {
    ran: 3, findings: [{ file: "apps/search/tests/unit/no-filler.test.ts", test: "no filler > campaigns", first: "AssertionError: expected [ 'a.svelte: helper text' ] to deeply equal []" }],
  });
  assert.deepEqual(strictFindings(report, ["tests/unit/no-filler.test.ts", "tests/unit/boxed-sections.test.ts"]), { error: "vitest wrote no result for tests/unit/boxed-sections.test.ts" });
});

/** The agents every test database holds: the designer, whose duty runs, in the app repo, and a sw factory builder in sieun-pi. */
const AGENTS = [
  { id: "ag_designer", home: "/Users/me/Documents/Github/auto-sns-agent", room: "dm_designer" },
  { id: "ag_factory", home: "/home/me/src/sieun-pi/", room: "dm_factory" },
];

/** A chat.sqlite with the three tables the helper reads. Each room is [id, name, flags], each post [room, id, author, text, at, more]. */
function chatDb(name: string, roomRows: [string, string, object?][], postRows: [string, string, string, string, number, object?][]): string {
  const file = join(dir, name);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE rooms_rooms (id TEXT PRIMARY KEY, ord INTEGER, kind, body TEXT); CREATE TABLE posts (room TEXT, id TEXT, ord INTEGER, seq INTEGER, body TEXT); " +
    "CREATE TABLE agents_agents (id TEXT PRIMARY KEY, ord INTEGER, room TEXT, work_thread TEXT, body TEXT)");
  const agent = db.prepare("INSERT INTO agents_agents VALUES (?, ?, ?, '', ?)");
  AGENTS.forEach((one, ord) => agent.run(one.id, ord, one.room, JSON.stringify(one)));
  const room = db.prepare("INSERT INTO rooms_rooms VALUES (?, ?, 'channel', ?)");
  roomRows.forEach(([id, roomName, flags], ord) => room.run(id, ord, JSON.stringify({ name: roomName, kind: "channel", ...flags })));
  const add = db.prepare("INSERT INTO posts VALUES (?, ?, ?, 0, ?)");
  postRows.forEach(([roomId, id, author, text, postAt, more], ord) => add.run(roomId, id, ord, JSON.stringify({ id, author, text, at: postAt, ...more })));
  db.close();
  return file;
}

test("ownerPosts reads his posts of the window from real rooms and keeps a walk's posts in test rooms apart", () => {
  const file = chatDb("rooms.sqlite", [["ch_a", "dev-a"], ["ch_t", "walk", { test: true }], ["ch_o", "old", { archived: true }]], [
    ["ch_a", "p1", "owner", "too old", 100],
    ["ch_a", "p2", "owner", "container ugly", 2000],
    ["ch_a", "p3", "ag_x", "done", 2100],
    ["ch_a", "p4", "owner", "gone", 2200, { deletedAt: 2300 }],
    ["ch_a", "p5", "owner", "a test send", 2400, { testSend: { by: "walk" } }],
    ["ch_t", "p1", "owner", "a walk's post", 2000],
    ["ch_o", "p1", "owner", "archived", 2000],
  ]);
  const read = ownerPosts(file, 1000);
  assert.deepEqual(read.posts, [{ room: "ch_a", roomName: "#dev-a", id: "p2", at: 2000, text: "container ugly" }]);
  assert.equal(read.realRooms, 1);
  assert.deepEqual(read.inTestRooms.map(one => `${one.room}/${one.id}`), ["ch_a/p5", "ch_t/p1"]);
  assert.equal(wrongSource(read, file), null);
  assert.match(wrongSource({ posts: [], realRooms: 0, inTestRooms: read.inTestRooms }, file)!, /holds no room that is not a test or archived room/);
  assert.match(wrongSource({ posts: [], realRooms: 43, inTestRooms: read.inTestRooms }, file)!, /holds no post of his in a real room in the last 30 days \(43 real rooms read\)/);
});

test("a missing ledger leaves the repeats light not measured, and a true 0 over 0 posts names his newest post", () => {
  const reads = [screen("virev.ai", "Find", true, [shape(6, 32, 12)]), screen("Blog", "Home", false, [shape(6, 32, 12)])];
  const noLedger = looksOutput({ reads, notes: { read: 5, ui: [], unheld: [], repeats: [], notInSkill: [], repeatsError: "the corrections ledger /x/corrections.json is missing", warnings: ["the kinds file /x/kinds.json is missing, so his UI posts were found by DESIGN_WORDS alone"] } });
  assert.deepEqual(noLedger.lights.map(one => [one.value, one.color]), [[0, "green"], ["not measured", "amber"], [0, "green"]]);
  assert.equal("ui_notes_repeated" in noLedger.metrics, false);
  assert.deepEqual(noLedger.flagged.map(flag => [flag.kind, flag.excerpt.slice(0, 44)]), [
    ["source_error", "his repeated rules were not counted: the cor"], ["source_error", "the kinds file /x/kinds.json is missing, so "],
  ]);
  const quiet = looksOutput({ reads, notes: { read: 0, ui: [], unheld: [], repeats: [], notInSkill: [], inTestRooms: 111, newest: post("ch_019df6e1", "p37", "can you go throughout the database", Date.parse("2026-11-30T02:14:03Z")) } });
  assert.deepEqual(quiet.lights.map(one => [one.value, one.color]), [[0, "green"], [0, "green"], [0, "green"]]);
  assert.equal(quiet.metrics.owner_posts_in_test_rooms_24h, 111);
  assert.equal(quiet.flagged[0]!.kind, "no_owner_posts");
  assert.match(quiet.flagged[0]!.excerpt, /His newest post in a real room is #ch_019df6e1 p37 of 11-30 11:14 KST\. 111 posts under his name in the window are in test rooms/);
});

/** The script as the duty runner starts it, for the designer's duty with no walk and no tests, against the files of `at`. */
function runHelper(args: Record<string, string>, agent: string | null = "ag_designer"): { lights: { label: string; value: number | string; color: string }[]; metrics: Record<string, number>; flagged: { kind: string; excerpt: string }[] } {
  const output = join(dir, `out-${Math.random().toString(36).slice(2)}.json`);
  const { DUTY_AGENT: _unset, ...env } = process.env;
  const run = spawnSync(process.execPath, [join(duties, "app-looks.ts"), "--no-walk", "--no-tests", "--now", "2026-12-01T06:02:00Z", ...Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])],
    { encoding: "utf8", env: { ...env, OUTPUT_FILE: output, ...(agent ? { DUTY_AGENT: agent } : {}) } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(readFileSync(output, "utf8")) as ReturnType<typeof runHelper>;
}

test("run as a script, a source that does not read turns the note lights amber, and only a true 0 is green", () => {
  const now = Date.parse("2026-12-01T06:02:00Z"), hour = 3_600_000;
  const skill = join(dir, "virev-design");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "Never build fat-as-fuck containers.\n");
  const ledger = join(dir, "corrections.json");
  writeFileSync(ledger, JSON.stringify({ corrections: [{ id: "c48", at: "2026-10-12T05:00:00Z", status: "active" }] }));
  const kindsFile = join(dir, "kinds.json");
  writeFileSync(kindsFile, JSON.stringify({ v: 1, kinds: {} }));
  const files = { skill, ledger, kinds: kindsFile, notes: join(dir, "no-notes.json") };
  const noteLights = (out: ReturnType<typeof runHelper>) => out.lights.slice(0, 2).map(one => [one.value, one.color]);
  const errors = (out: ReturnType<typeof runHelper>) => out.flagged.filter(flag => flag.kind === "source_error").map(flag => flag.excerpt);
  const NOT_MEASURED = [["not measured", "amber"], ["not measured", "amber"]];

  // No database at the path, as with a data dir that is not the live chat's.
  const missing = runHelper({ ...files, db: join(dir, "absent", "chat.sqlite") });
  assert.deepEqual(noteLights(missing), NOT_MEASURED);
  assert.match(errors(missing)[0]!, /^his posts were not read: /);
  assert.equal("owner_posts_24h" in missing.metrics, false);

  // A database with rooms and no post of his: every walk's post is in a test room.
  const empty = runHelper({ ...files, db: chatDb("empty.sqlite", [["ch_a", "dev-a"], ["ch_t", "walk", { test: true }]], [["ch_t", "p1", "owner", "the sidebar is ugly", now - hour]]) });
  assert.deepEqual(noteLights(empty), NOT_MEASURED);
  assert.match(errors(empty)[0]!, /holds no post of his in a real room in the last 30 days \(1 real rooms read\), so it is not the live chat's database/);

  // A database with only test rooms.
  const walks = runHelper({ ...files, db: chatDb("walks.sqlite", [["ch_t", "walk", { test: true }]], [["ch_t", "p1", "owner", "the sidebar is ugly", now - hour]]) });
  assert.deepEqual(noteLights(walks), NOT_MEASURED);
  assert.match(errors(walks)[0]!, /holds no room that is not a test or archived room/);

  const rows: [string, string, string, string, number][] = [
    ["ch_a", "p1", "owner", "container ugly fat bad.", now - 2 * hour],
    ["ch_a", "p2", "owner", "hover animations on the sidebar icons", now - 3 * hour],
    ["ch_a", "p3", "owner", "is the API up?", now - 4 * hour],
    ["ch_t", "p1", "owner", "the sidebar is ugly", now - hour],
  ];
  const live = chatDb("live.sqlite", [["ch_a", "dev-a"], ["ch_t", "walk", { test: true }]], rows);
  const read = runHelper({ ...files, db: live });
  assert.deepEqual(noteLights(read), [[1, "red"], [1, "red"]], "p2 is not in the skill, p1 repeats less_padding, p3 is no UI note, and the walk's post is not his");
  assert.deepEqual([read.metrics.owner_posts_24h, read.metrics.ui_notes_24h, read.metrics.owner_posts_in_test_rooms_24h], [3, 2, 1]);

  // The skill folder is missing, as on a box without the app repo.
  const noSkill = runHelper({ ...files, db: live, skill: join(dir, "no-such-skill") });
  assert.deepEqual(noteLights(noSkill), NOT_MEASURED);
  assert.match(errors(noSkill)[0]!, /^his posts were not read: .*SKILL\.md/);

  // The ledger is missing: the notes count, and the repeats do not.
  const noLedger = runHelper({ ...files, db: live, ledger: join(dir, "no-ledger.json"), kinds: join(dir, "no-kinds.json") });
  assert.deepEqual(noteLights(noLedger), [[1, "red"], ["not measured", "amber"]]);
  assert.match(errors(noLedger).join("\n"), /his repeated rules were not counted: the corrections ledger .*no-ledger\.json is missing\n.*no-kinds\.json is missing/);

  // He wrote nothing in a real room in the window: a true 0, green, with his newest post named.
  const quietDb = chatDb("quiet.sqlite", [["ch_a", "dev-a"], ["ch_t", "walk", { test: true }]], [["ch_a", "p9", "owner", "container ugly fat bad.", now - 28 * hour], ["ch_t", "p1", "owner", "the sidebar is ugly", now - hour]]);
  const quiet = runHelper({ ...files, db: quietDb });
  assert.deepEqual(noteLights(quiet), [[0, "green"], [0, "green"]]);
  assert.deepEqual(errors(quiet), []);
  assert.match(quiet.flagged.find(flag => flag.kind === "no_owner_posts")!.excerpt, /He wrote no post in a real room in the 24 h window.*#dev-a p9 of 11-30 11:02 KST\. 1 posts under his name/);
});

test("the screens file names every screen, each rule's patterns compile, and the duty file's helper line runs this script", () => {
  const file = JSON.parse(readFileSync(join(duties, "app-looks.screens.json"), "utf8")) as ScreensFile;
  const apps = [file.reference, ...file.apps];
  assert.ok(file.reference.screens.length > 0 && file.apps.length > 0);
  for (const app of apps) {
    assert.match(app.base, /^https:\/\/[^/]+$/, app.name);
    assert.ok(app.folder.startsWith("apps/"), app.name);
    for (const one of app.screens) assert.ok(one.name && one.path.startsWith("/") && one.expect.trim(), `${app.name} ${one.name}`);
    assert.equal(new Set(app.screens.map(one => one.name)).size, app.screens.length, `${app.name} names a screen twice`);
  }
  for (const row of file.notWalked) assert.ok(row.why.trim());
  assert.equal("otherRooms" in file, false, "the screens file types no room: the rooms come from the duty's agent");
  const { rules } = JSON.parse(readFileSync(join(duties, "app-looks.rules.json"), "utf8")) as { rules: DesignRule[] };
  assert.equal(new Set(rules.map(rule => rule.key)).size, rules.length);
  for (const rule of rules) {
    assert.ok(rule.rule.trim() && rule.match.length > 0, rule.key);
    for (const pattern of [...rule.match, ...rule.unless ? [rule.unless] : []]) assert.doesNotThrow(() => new RegExp(pattern, "i"), `${rule.key}: ${pattern}`);
    for (const file of rule.searchTests ?? []) assert.match(file, /^tests\/unit\/[a-z-]+\.test\.ts$/, rule.key);
  }
  assert.deepEqual(rulesIn(rules, "container ugly fat bad."), ["less_padding"]);
  const duty = JSON.parse(readFileSync(join(duties, "app-looks.duty.json"), "utf8")) as { name: string; text: string; schedule: { kind: string; at: string }; helper: string };
  assert.equal(duty.name, "Every app looks like Virev");
  assert.ok(duty.text.startsWith('"for the MCP connection UI you made'), "the text opens with his words");
  assert.deepEqual(duty.schedule.kind, "daily");
  const script = /scripts\/duties\/([a-z-]+\.ts)/.exec(duty.helper)?.[1];
  assert.equal(script, "app-looks.ts");
  assert.ok(existsSync(join(duties, script!)));
});
