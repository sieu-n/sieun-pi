// A request that changes an earlier message makes Anthropic write the whole history to the cache again. From 11-28 to 12-01, 21 Prime calls did
// that inside the TTL and nobody could say which message changed, because Prime keeps only each session's last request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { promptBreak, promptShape } from "../src/prompt-breaks.ts";
import { withoutImageData } from "../src/prompt-capture.ts";

const HOUR = { type: "ephemeral", ttl: "1h" };
const body = (messages: unknown[], model = "claude-opus-5-5") => ({ model, system: [{ type: "text", text: "base", cache_control: HOUR }], tools: [{ name: "ipython" }], messages });
const shape = (messages: unknown[], at: number, model?: string) => promptShape(body(messages, model), at)!;

const first = [{ role: "user", content: "task" }, { role: "assistant", content: [{ type: "text", text: "on it" }] },
  { role: "user", content: [{ type: "text", text: "[corrections] c1", cache_control: HOUR }] }];

test("a request that only appends, or moves its breakpoints, is no break", () => {
  const moved = [first[0], first[1], { role: "user", content: [{ type: "text", text: "[corrections] c1" }] }, { role: "assistant", content: [{ type: "text", text: "ok", cache_control: HOUR }] }];
  assert.equal(promptBreak("s1", shape(first, 0), shape(moved, 1000)), null);
});

test("a changed earlier message is reported with its index and both texts", () => {
  const changed = [first[0], { role: "assistant", content: [{ type: "text", text: "on it, rewritten" }] }, first[2], { role: "user", content: "next" }];
  const found = promptBreak("s1", shape(first, 0), shape(changed, 2500));
  assert.ok(found);
  assert.equal(found.index, 1);
  assert.equal(found.gapMs, 2500);
  assert.equal(found.previous, 3);
  assert.equal(found.next, 4);
  assert.equal(found.systemChanged, false);
  assert.deepEqual(found.was.map(note => [note.index, note.role, note.text]), [[0, "user", "task"], [1, "assistant", "on it"]]);
  assert.deepEqual(found.now.map(note => [note.index, note.text]), [[0, "task"], [1, "on it, rewritten"]]);
});

test("a dropped message, such as a block left out for one call, is a break at its place", () => {
  const dropped = [first[0], first[1], { role: "user", content: "next" }];
  const found = promptBreak("s1", shape(first, 0), shape(dropped, 10));
  assert.equal(found?.index, 2);
  assert.equal(found?.was.at(-1)?.text, "[corrections] c1");
});

test("a new model has its own cache, so it is no break", () => {
  assert.equal(promptBreak("s1", shape(first, 0), shape([first[0]], 10, "claude-fable-5-2")), null);
});

test("a changed system paragraph or tool is a break even when every message stays, and names what changed", () => {
  const next = { ...body(first), system: [{ type: "text", text: "base\n\nnew line", cache_control: HOUR }], tools: [{ name: "ipython", description: "v2" }, { name: "job_reply" }] };
  const found = promptBreak("s1", shape(first, 0), promptShape(next, 10)!, true);
  assert.ok(found);
  assert.equal(found.index, 3, "no message changed");
  assert.equal(found.reloaded, true);
  assert.deepEqual(found.system, { index: 1, was: "", now: "new line" });
  assert.deepEqual(found.tools, { added: ["job_reply"], removed: [], changed: ["ipython"] });
});

test("the saved capture, with its image data cut to a note, compares equal to the live request it saved", () => {
  const withImage = [...first, { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(5000) } }] }];
  const saved = JSON.parse(JSON.stringify(body(withImage), withoutImageData));
  assert.equal(promptBreak("s1", promptShape(saved, 0)!, shape([...withImage, { role: "user", content: "next" }], 10), true), null);
});
