/**
 * The hold on a post that shows a screenshot nobody above its builder opened (`shots-opened.ts`, c118), and the role text that asks for the
 * look. From 20:00 KST 11-29 to 01:01 KST 11-30 API portal's work thread opened 0 images and put 23 screenshot embeds into its edits, and
 * the owner called the MCP page "absolute slop" (#1128-api-portal-v2-dev p48).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { commInstructions, workInstructions } from "../../src/durable/agent-profile.ts";
import { attachedPaths, embeddedShots, noteOpened, SHOT_MARK, shotHold, shotOpens, unopenedShots } from "../../src/durable/shots-opened.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-shots-opened-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const shot = join(dir, "mcp-page.png");
writeFileSync(shot, "png");
const WRITTEN = 1_000_000;
utimesSync(shot, WRITTEN / 1000, WRITTEN / 1000);
const post = `The MCP page is done on local dev.\n\n![the MCP page](${shot})`;
let made = 0;
/** A fresh agent folder, so each test reads its own log. */
const agent = (): string => mkdtempSync(join(dir, `agent-${made++}-`));

test("a post embeds local image files, and a link, a web image or a relative path is none", () => {
  assert.deepEqual(embeddedShots(`![a](/tmp/a.png) and ![B](/tmp/B.JPG) and ![a](/tmp/a.png "again")`), ["/tmp/a.png", "/tmp/B.JPG"]);
  assert.deepEqual(embeddedShots("![x](https://virev.ai/x.png) [page](/tmp/a.png) ![r](shots/a.png) `/tmp/c.webp`"), []);
  assert.deepEqual(embeddedShots("- ![keys](/home/u/work/keys-after.webp)\n- ![home](/home/u/work/home.jpeg)"), ["/home/u/work/keys-after.webp", "/home/u/work/home.jpeg"]);
});

test("attach_image's display names the file it loaded, and a relative path resolves in the kernel's folder", () => {
  const mime = "application/vnd.prime-agent.attachment+json";
  const displays = [{ [mime]: { mime_type: "image/png", data: "", path: "/tmp/a.png" }, "text/plain": "Loaded image into context: /tmp/a.png" }, { [mime]: { path: "shots/b.png" } }, { "image/png": "abc" }];
  assert.deepEqual(attachedPaths(displays, "/home/u/work"), ["/tmp/a.png", "/home/u/work/shots/b.png"]);
});

test("an edit with a screenshot no thread opened is held once with the file and c118's ask, and the same text again goes out", () => {
  const folder = agent();
  const held = shotHold(post, { dir: folder, thread: "work-1", verb: "edited", resent: false });
  assert.ok(held?.startsWith(`Not edited, ${SHOT_MARK}: ${shot}.`));
  assert.match(held!, /Open each with `await attach_image\(path\)` in ipython and compare it with the reference the owner or the brief names/);
  assert.match(held!, /send the very same text again and it is edited in \(c118, c98\)/);
  assert.equal(shotHold(post, { dir: folder, thread: "work-1", verb: "edited", resent: true }), undefined);
  assert.ok(shotHold(post, { dir: folder, thread: "comm-1", verb: "sent", resent: false })?.startsWith(`Not sent, ${SHOT_MARK}`));
});

test("a shot the posting thread opened after it was written goes out, and one opened before a rewrite is held again", () => {
  const folder = agent();
  noteOpened(folder, { thread: "work-1", role: "work", paths: [shot] }, WRITTEN + 5);
  assert.deepEqual(shotOpens(folder), [{ at: WRITTEN + 5, thread: "work-1", role: "work", path: shot }]);
  assert.equal(shotHold(post, { dir: folder, thread: "work-1", verb: "edited", resent: false }), undefined);
  assert.deepEqual(unopenedShots(post, shotOpens(folder), "work-1", () => WRITTEN + 60_000), [shot], "the builder took the shot again after the look");
});

test("the work thread's look counts for the comm thread's post, and a job's own look counts for nobody above it", () => {
  const folder = agent();
  noteOpened(folder, { thread: "job-7", role: "job", paths: [shot] }, WRITTEN + 5);
  assert.deepEqual(unopenedShots(post, shotOpens(folder), "work-1"), [shot], "the builder looked, and the work thread did not");
  assert.deepEqual(unopenedShots(post, shotOpens(folder), "job-7"), [], "a job that posts its own shot looked itself");
  noteOpened(folder, { thread: "work-1", role: "work", paths: [shot] }, WRITTEN + 9);
  assert.deepEqual(unopenedShots(post, shotOpens(folder), "comm-1"), []);
});

test("a post with no image file, or with one this box does not have, is never held", () => {
  const folder = agent();
  assert.equal(shotHold("The MCP page is done on local dev.", { dir: folder, thread: "work-1", verb: "edited", resent: false }), undefined);
  assert.equal(shotHold(`![gone](${join(dir, "gone.png")})`, { dir: folder, thread: "work-1", verb: "edited", resent: false }), undefined);
});

test("the work role and both comm roles ask for the look before a screenshot is posted or a UI job is reported done (c118)", () => {
  const work = workInstructions({ agent: "ag_vent", comm: "c1" });
  assert.match(work, /Before you report a UI job done or put its screenshot in an edit or a report, open each screenshot yourself with `await attach_image\(path\)` in ipython and compare it with the reference the owner or the brief names, or else with the same kind of screen in the real app[^\n]*\(c118\)/);
  assert.match(work, /A job's own look at its shot is not yours\. A screen that looks unlike its reference goes back to its job with what differs, never to him as done/);
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const comm = commInstructions({ agent: "ag_vent", room, work: "w1" });
    assert.match(comm, /\d+\. Before you post a screenshot or say what a screen looks like, open each screenshot yourself with `await attach_image\(path\)` in ipython/);
    assert.match(comm, /goes back to the work thread with what differs, never to him as done, and no post calls a screen "like" a reference you did not open beside it\./);
  }
});
