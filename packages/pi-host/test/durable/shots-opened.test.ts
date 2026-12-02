/**
 * The log of image files an agent's root conversations opened (`shots-opened.ts`), and the role line that asks for the look before a
 * screenshot is posted (c118). In the 72 h to 11-30, 25 of 34 screenshot embeds went out opened only by their builder job, and the owner
 * called API portal's MCP page "absolute slop" (#1128-api-portal-v2-dev p48).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { commInstructions, workInstructions } from "../../src/durable/agent-profile.ts";
import { noteReadImage } from "../../src/durable/prime-chat.ts";
import { attachedPaths, noteOpened, SHOTS_OPENED_FILE } from "../../src/durable/shots-opened.ts";
import { PLATFORM } from "./platform-fixture.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-shots-opened-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const lines = (folder: string): string[] => readFileSync(join(folder, SHOTS_OPENED_FILE), "utf8").split("\n").filter(Boolean);

test("attach_image's display names the file it loaded, and a relative path resolves in the kernel's folder", () => {
  const mime = "application/vnd.prime-agent.attachment+json";
  const displays = [{ [mime]: { mime_type: "image/png", data: "", path: "/tmp/a.png" }, "text/plain": "Loaded image into context: /tmp/a.png" }, { [mime]: { path: "shots/b.png" } }, { "image/png": "abc" }];
  assert.deepEqual(attachedPaths(displays, "/home/u/work"), ["/tmp/a.png", "/home/u/work/shots/b.png"]);
});

test("each open is one line with its time, thread, role and file, and a folder that is gone fails no call", () => {
  noteOpened(dir, { thread: "work-1", role: "work", paths: ["/tmp/a.png", "/tmp/b.png"] }, 1_000);
  noteOpened(dir, { thread: "comm-1", role: "comm", paths: [] }, 2_000);
  noteOpened(join(dir, "gone"), { thread: "work-1", role: "work", paths: ["/tmp/a.png"] }, 3_000);
  assert.deepEqual(lines(dir), ["1000\twork-1\twork\t/tmp/a.png", "1000\twork-1\twork\t/tmp/b.png"]);
});

test("an image the read tool returned is noted for the thread's agent, and a text read or a thread of no agent notes nothing", async () => {
  const folder = mkdtempSync(join(dir, "agent-"));
  const thread = { id: "comm-1", cwd: "/home/u/work" };
  const agent = async () => ({ agent: "ag_vent", dir: folder, role: "comm" as const, room: "dm_vent", work: "w-1" });
  await noteReadImage(thread, { path: "shots/keys.png" }, [{ type: "text" }, { type: "image" }], agent);
  await noteReadImage(thread, { path: "notes.md" }, [{ type: "text" }], agent);
  await noteReadImage(thread, { path: "/tmp/other.png" }, [{ type: "image" }], async () => undefined);
  assert.deepEqual(lines(folder).map(line => line.split("\t").slice(1)), [["comm-1", "comm", "/home/u/work/shots/keys.png"]]);
});

test("the work role and both comm roles ask for the look before a screenshot is posted or a UI job is reported done (c118)", () => {
  const work = workInstructions({ agent: "ag_vent", comm: "c1" }, PLATFORM);
  assert.match(work, /Before you report a UI job done or put its screenshot in an edit or a report, open each screenshot yourself with `await attach_image\(path\)` in ipython\. Compare its frame, spacing, buttons and how much text it needs to explain itself with the reference he or the brief names, or else with the same kind of screen in the real app \(c118\)\./);
  assert.match(work, /A job's own look at its shot is not yours\. A screen that looks unlike its reference goes back to its job with what differs, never to him as done/);
  for (const room of ["dm_vent", "ch_1a2b3c4d"]) {
    const comm = commInstructions({ agent: "ag_vent", room, work: "w1" }, PLATFORM);
    assert.match(comm, /\d+\. Before you post a screenshot or say what a screen looks like, open each screenshot yourself with `await attach_image\(path\)` in ipython/);
    assert.match(comm, /goes back to the work thread with what differs, never to him as done\. No post calls a screen "like" a reference you did not open beside it\./);
  }
});
