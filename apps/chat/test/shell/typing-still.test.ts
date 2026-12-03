import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * A running animation with no end makes Chromium draw a frame on every vsync, which put each key's frame about 20 ms later on the screen
 * (web/src/lib/typing-still.ts, p566). So every file whose styles run one also pauses it under `:root.typing`, the class
 * typing-still.ts sets while he types.
 */
const SRC = fileURLToPath(new URL("../../web/src/", import.meta.url));

function styles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return styles(path);
    return /\.(svelte|css)$/.test(entry.name) ? [path] : [];
  });
}

const ENDLESS = /animation(?:-iteration-count)?\s*:[^;{}]*\binfinite\b/;
const PAUSED = /:root\.typing\b[^{}]*\{\s*animation-play-state:\s*paused;/;

test("every animation with no end holds still while he types", () => {
  const files = styles(SRC).filter((path) => ENDLESS.test(readFileSync(path, "utf8")));
  assert.ok(files.length >= 6, `found ${files.length} files with an endless animation`);
  const moving = files.filter((path) => !PAUSED.test(readFileSync(path, "utf8"))).map((path) => relative(SRC, path));
  assert.deepEqual(moving, [], "files whose endless animation has no `:root.typing { animation-play-state: paused; }` rule");
});

test("main.ts starts the typing pause", () => {
  assert.match(readFileSync(join(SRC, "main.ts"), "utf8"), /^stillWhileTyping\(\);$/m);
});
