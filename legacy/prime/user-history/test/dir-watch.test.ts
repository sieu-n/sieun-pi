// Guards the 06:34:00Z hand-over of 12-03: the successor of release-ab0772c threw EMFILE from fs.watch on the boards folder, because the user
// held all 128 inotify instances, and exited 1 before it took the port. A folder watch that fails now logs and polls the folder instead.
import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { watchFolder } from "../src/dir-watch.ts";

const emfile = () => Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
const until = async (done: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  return done();
};

test("a watch that throws on its call logs it and reads the folder instead, and the next try that opens watches again", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "dir-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [], names: string[] = [];
  let fails = 2;
  const open = ((path: string, listener: (event: string, name: string | null) => void) => {
    if (fails-- > 0) throw emfile();
    return fs.watch(path, listener);
  }) as unknown as typeof fs.watch;
  const stop = watchFolder(dir, name => names.push(name), { log: line => lines.push(line), pollMs: 100, open });
  t.after(stop);
  assert.match(lines[0] ?? "", /^watch: .*: EMFILE: too many open files, watch; this process reads the folder every 0.1 s instead/);
  await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(join(dir, "a.json"), "{}");
  assert.ok(await until(() => names.includes("a.json")), `the poll saw the new file: ${names.join(", ")}`);
  assert.ok(await until(() => lines.some(line => / watching again$/.test(line))), lines.join("\n"));
  names.length = 0;
  writeFileSync(join(dir, "b.json"), "{}");
  assert.ok(await until(() => names.includes("b.json")), "the watch that opened again reports changes");
  assert.equal(lines.length, 2, "one line when the watch failed and one when it opened, none per failed retry");
});

test("a watch that fails later with an error event polls the folder too", { timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "dir-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines: string[] = [], names: string[] = [];
  let first: fs.FSWatcher | null = null;
  const open = ((path: string, listener: (event: string, name: string | null) => void) => {
    if (first) throw emfile();
    return first = fs.watch(path, listener);
  }) as unknown as typeof fs.watch;
  const stop = watchFolder(dir, name => names.push(name), { log: line => lines.push(line), pollMs: 100, open });
  t.after(stop);
  first!.emit("error", Object.assign(new Error("ENOSPC: inotify watch limit reached"), { code: "ENOSPC" }));
  assert.match(lines[0] ?? "", /ENOSPC: inotify watch limit reached; this process reads the folder every 0.1 s/);
  await new Promise(resolve => setTimeout(resolve, 50));
  writeFileSync(join(dir, "c.json"), "{}");
  assert.ok(await until(() => names.includes("c.json")), names.join(", "));
});

test("the boards watch survives a watch that throws EMFILE and still reports a board that changes", { timeout: 30_000 }, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), "boards-watch-"));
  const real = fs.watch;
  fs.watch = (() => { throw emfile(); }) as unknown as typeof fs.watch;
  syncBuiltinESMExports();
  t.after(() => { fs.watch = real; syncBuiltinESMExports(); rmSync(dataDir, { recursive: true, force: true }); });
  const { BoardStore } = await import("../src/chat-board-store.ts");
  const store = new BoardStore(dataDir);
  const seen: string[] = [], errors: string[] = [];
  const stop = store.watch(id => seen.push(id), error => errors.push(error instanceof Error ? error.message : String(error)));
  t.after(stop);
  assert.ok(await until(() => errors.length > 0), "the failed watch is logged");
  assert.match(errors[0]!, /EMFILE/);
  const id = "01a1164b-4a2d-742d-b27a-82f086ed0200";
  await store.apply(id, [{ op: "todo_add", text: "a todo" }], "owner");
  assert.ok(await until(() => seen.includes(id)), `the poll reported the board: ${errors.join("; ")}`);
});

test("only src/dir-watch.ts calls node:fs watch, so every folder watch of the chat survives a failed watch", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const files = (readdirSync(src, { recursive: true }) as string[]).filter(name => /\.(ts|mts|mjs)$/.test(name) && !name.endsWith(".bundle.mjs") && !name.startsWith("client/"));
  const direct = /import\s*(?:type\s+)?\{[^}]*\bwatch(?:File)?\b[^}]*\}\s*from\s*"(?:node:)?fs(?:\/promises)?"|\b(?:fs|fsp)\.watch(?:File)?\(/;
  const offenders = files.filter(name => name !== "dir-watch.ts" && direct.test(readFileSync(join(src, name), "utf8"))).map(name => relative(".", join(src, name)));
  assert.deepEqual(offenders, [], `watch a folder with watchFolder (src/dir-watch.ts), which logs and polls when the watch fails: ${offenders.join(", ")}`);
});
