/**
 * A test takes its server config from fixtureConfig (server/config.ts) and never from readConfig, the live server's config. On 12-05 test
 * servers built on readConfig([]) read the box's live skills inventory and started its scan at boot: 12 such scans outlived their servers
 * with 34 GB and froze the box for 5 minutes. This test fails on any file under apps/chat/test whose code names readConfig, and names the
 * file. A file in KEPT keeps it for the reason written there.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/config-one-way.test.ts
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const TESTS = join(import.meta.dirname, "..");

/** Files that build a config from the live one on purpose, with the reason. */
const KEPT: Record<string, string> = {
  "server/helpers.ts": "start({ real: true }) runs a server on the box's own pi-host socket and durable index for pi-host.test.ts, which only the live config names.",
};

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === "node_modules" ? [] : files(join(dir, entry.name))) : /\.[cm]?[jt]s$/.test(entry.name) ? [join(dir, entry.name)] : []);

/** The file's code with its comments left out. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ").replace(/\s\/\/.*$/gm, " ");

test("no test builds its config from the live server's readConfig; tests use fixtureConfig", () => {
  const live = files(TESTS)
    .map(file => relative(TESTS, file))
    .filter(file => file !== "server/config-one-way.test.ts" && !(file in KEPT))
    .filter(file => /\breadConfig\b/.test(code(readFileSync(join(TESTS, file), "utf8"))));
  assert.deepEqual(live, [], "build a test's config with fixtureConfig(dataDir, over) from server/config.ts");
});

test("each file KEPT still names readConfig, so the list holds no stale entry", () => {
  for (const file of Object.keys(KEPT)) assert.match(code(readFileSync(join(TESTS, file), "utf8")), /\breadConfig\b/, `${file} no longer names readConfig; take it off KEPT`);
});
