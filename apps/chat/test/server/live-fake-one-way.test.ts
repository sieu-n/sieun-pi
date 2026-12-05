/**
 * A spec fakes the page's /api/live socket only through test/fake-live.ts. A Playwright route on it (page.routeWebSocket or
 * context.routeWebSocket) opens the page's socket only after the test process answers, and hands every message through the test process,
 * so at box load 480 and more the page dropped its tries and its pings and such specs failed only under load (46be29968, p593, 12-05).
 * A route there also breaks a fakeLive rig on the same page: a page rig under the board helper's old context route heard no hello in 6 of 6
 * runs. This test fails on any test file that routes a WebSocket whose pattern can match /api/live, and names the file.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const TESTS = join(import.meta.dirname, "..");

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === "node_modules" ? [] : files(join(dir, entry.name))) : entry.name.endsWith(".ts") ? [join(dir, entry.name)] : []);

/** The first argument of each routeWebSocket call in `source`, with comments left out. */
function routedPatterns(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
  return [...code.matchAll(/routeWebSocket\(\s*([^,]+),/g)].map(match => match[1]!.trim());
}

/** A pattern that names live, or one the file builds elsewhere (a variable), which may match /api/live. */
const mayMatchLive = (pattern: string): boolean => /live/.test(pattern) || /^[A-Za-z_$][\w$]*$/.test(pattern);

test("no test file routes the page's /api/live socket with Playwright; specs use test/fake-live.ts", () => {
  const routed = files(TESTS)
    .filter(file => !file.endsWith("live-fake-one-way.test.ts"))
    .flatMap(file => routedPatterns(readFileSync(file, "utf8")).filter(mayMatchLive).map(pattern => `${relative(TESTS, file)}: routeWebSocket(${pattern}, ...)`));
  assert.deepEqual(routed, [], "fake /api/live with fakeLive from test/fake-live.ts, which runs in the page");
});
