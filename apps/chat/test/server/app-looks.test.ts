/**
 * `scripts/duties/app-looks.ts`, the helper of the designer's duty "Every app looks like Virev":
 * 1. A shape is off Virev's shapes when no reference control of the same run has its corners, height and text size, and it counts once
 *    per screen; a tile that holds two lines of text has no one shape and is not counted, and neither is a screen that did not render.
 * 2. A screen did not render when the page failed, answered 400 or more, landed on a sign-in page or did not show its words. A screen that
 *    shows its app's signed-out words is counted apart.
 * 3. A light with nothing behind it is amber "not measured": no screen walked, no reference control, his posts not read.
 * 4. His UI posts come from the kinds file's label where it has one, else from DESIGN_WORDS, never from a room of `otherRooms`.
 * 5. The skill holds a post it quotes QUOTE_WORDS words of, a post under a listed note whose words it holds, and a post listed as no
 *    design note.
 * 6. The screens file names a path and words for every screen, and the duty file's helper line runs this script.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/app-looks.test.ts
 */
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DESIGN_WORDS, heldBy, looksOutput, needsSignIn, notRendered, offShapes, oneLine, ownerPosts, QUOTE_WORDS, quotedRun, shapeKey, uiPosts, unheldNotes,
  type NotesFile, type OwnerPost, type ScreenRead, type ScreensFile, type Shape,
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

test("the lights count his unheld notes, the screens that did not render, the off-shape controls and the boxes", () => {
  const reads = [
    screen("virev.ai", "Find", true, [shape(6, 32, 12)], { boxes: ["a reference box"] }),
    screen("API portal", "Home", false, [shape(6, 32, 12), shape(12, 48, 15, "Get an API key")], { boxes: ["Plan", "Usage"], shot: "/s/home.png" }),
    screen("API portal", "Pricing", false, [], { status: 404 }),
    screen("API portal", "Billing", false, [], { signedOut: true }),
  ];
  const ui = [post("ch_a", "p1", "container ugly fat bad."), post("ch_a", "p2", "apps ㄱㄱ")];
  const out = looksOutput({ reads, notes: { read: 9, ui, unheld: [ui[0]!] } });
  assert.deepEqual(out.lights.map(one => [one.label, one.value, one.color]), [
    ["his UI notes of the last day not in the virev-design skill", 1, "red"],
    ["main screens that did not render", 1, "red"],
    ["control shapes virev.ai draws nowhere, outside virev.ai", 1, "red"],
    ["boxed containers that are no shared Card, outside virev.ai", 2, "red"],
  ]);
  assert.equal(out.lights.every(one => one.target === "at most 0"), true);
  assert.equal(out.metrics.reference_boxes, 1);
  assert.equal(out.metrics.screens_need_sign_in, 1);
  assert.deepEqual(out.flagged.map(flag => flag.kind), ["design_note", "screen_not_rendered", "needs_sign_in", "off_shape", "boxed_container", "boxed_container"]);
  assert.match(out.flagged[3]!.excerpt, /1 with 12px corners, 48px tall, 15px text, such as "Get an API key".*shot \/s\/home\.png/);
  const green = looksOutput({ reads: [reads[0]!, screen("Blog", "Home", false, [shape(6, 32, 12)])], notes: { read: 3, ui: [], unheld: [] } });
  assert.deepEqual(green.lights.map(one => one.color), ["green", "green", "green", "green"]);
});

test("a light with nothing behind it is amber and not measured", () => {
  const none = looksOutput({ reads: [], notes: { error: "unable to open database file" } });
  assert.deepEqual(none.lights.map(one => [one.value, one.color]), Array(4).fill(["not measured", "amber"]));
  assert.equal(none.flagged[0]!.kind, "source_error");
  // The reference did not render, so no app control has a shape to be compared with.
  const noReference = looksOutput({ reads: [screen("virev.ai", "Find", true, [], { status: 502 }), screen("Blog", "Home", false, [shape(3, 99, 30)])], notes: { read: 0, ui: [], unheld: [] } });
  assert.deepEqual(noReference.lights.map(one => [one.value, one.color]), [[0, "green"], [1, "red"], ["not measured", "amber"], [0, "green"]]);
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

test("ownerPosts reads his posts of the window from real rooms of chat.sqlite", () => {
  const file = join(dir, "chat.sqlite");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE rooms_rooms (id TEXT PRIMARY KEY, ord INTEGER, kind, body TEXT); CREATE TABLE posts (room TEXT, id TEXT, ord INTEGER, seq INTEGER, body TEXT)");
  const room = db.prepare("INSERT INTO rooms_rooms VALUES (?, ?, ?, ?)");
  room.run("ch_a", 1, "channel", JSON.stringify({ name: "dev-a", kind: "channel" }));
  room.run("ch_t", 2, "channel", JSON.stringify({ name: "walk", kind: "channel", test: true }));
  room.run("ch_o", 3, "channel", JSON.stringify({ name: "old", kind: "channel", archived: true }));
  const add = db.prepare("INSERT INTO posts VALUES (?, ?, ?, 0, ?)");
  add.run("ch_a", "p1", 1, JSON.stringify({ id: "p1", author: "owner", text: "too old", at: 100 }));
  add.run("ch_a", "p2", 2, JSON.stringify({ id: "p2", author: "owner", text: "container ugly", at: 2000 }));
  add.run("ch_a", "p3", 3, JSON.stringify({ id: "p3", author: "ag_x", text: "done", at: 2100 }));
  add.run("ch_a", "p4", 4, JSON.stringify({ id: "p4", author: "owner", text: "gone", at: 2200, deletedAt: 2300 }));
  add.run("ch_a", "p5", 5, JSON.stringify({ kind: "system", text: "x joined" }));
  add.run("ch_t", "p1", 1, JSON.stringify({ id: "p1", author: "owner", text: "a walk's post", at: 2000 }));
  add.run("ch_o", "p1", 1, JSON.stringify({ id: "p1", author: "owner", text: "archived", at: 2000 }));
  db.close();
  assert.deepEqual(ownerPosts(file, 1000), [{ room: "ch_a", roomName: "#dev-a", id: "p2", at: 2000, text: "container ugly" }]);
});

test("the screens file names a path and words for every screen, and the duty file's helper line runs this script", () => {
  const file = JSON.parse(readFileSync(join(duties, "app-looks.screens.json"), "utf8")) as ScreensFile;
  const apps = [file.reference, ...file.apps];
  assert.ok(file.reference.screens.length > 0 && file.apps.length > 0);
  for (const app of apps) {
    assert.match(app.base, /^https:\/\/[^/]+$/, app.name);
    assert.ok(app.folder.startsWith("apps/"), app.name);
    for (const one of app.screens) assert.ok(one.name && one.path.startsWith("/") && one.expect.trim(), `${app.name} ${one.name}`);
    assert.equal(new Set(app.screens.map(one => one.name)).size, app.screens.length, `${app.name} names a screen twice`);
  }
  for (const row of [...file.notWalked, ...file.otherRooms]) assert.ok(row.why.trim());
  const duty = JSON.parse(readFileSync(join(duties, "app-looks.duty.json"), "utf8")) as { name: string; text: string; schedule: { kind: string; at: string }; helper: string };
  assert.equal(duty.name, "Every app looks like Virev");
  assert.ok(duty.text.startsWith('"for the MCP connection UI you made'), "the text opens with his words");
  assert.deepEqual(duty.schedule.kind, "daily");
  const script = /scripts\/duties\/([a-z-]+\.ts)/.exec(duty.helper)?.[1];
  assert.equal(script, "app-looks.ts");
  assert.ok(existsSync(join(duties, script!)));
});
