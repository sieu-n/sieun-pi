// Guards nodejs/node#64857: under --test-force-exit the default process isolation dropped trailing cases of a one-file run with exit 0.
// On 10-25 on us-metal02, 12 concurrent runs of a 125-case file kept as few as 72 cases, while every run with --test-isolation=none kept 125.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { testArgs } from "../scripts/test-one.ts";

test("test:one runs the wrapper, so every caller gets the same flags", () => {
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(scripts["test:one"], "node --import tsx scripts/test-one.ts");
});

test("one file runs in one process with force exit", () => {
  assert.deepEqual(testArgs(["--test-concurrency=20", "test/a.test.ts"]),
    ["--import", "tsx", "--test", "--test-force-exit", "--test-timeout=120000", "--test-isolation=none", "--test-concurrency=20", "test/a.test.ts"]);
});

test("several files keep the default isolation, since the suite's files share module state", () => {
  const args = testArgs(["--test-concurrency=20", "test/a.test.ts", "test/b.test.ts"]);
  assert.ok(args.includes("--test-force-exit"));
  assert.ok(!args.some((arg) => arg.startsWith("--test-isolation")));
});

test("an isolation flag the caller passes wins", () => {
  const args = testArgs(["--test-isolation=process", "test/a.test.ts"]);
  assert.deepEqual(args.filter((arg) => arg.startsWith("--test-isolation")), ["--test-isolation=process"]);
});
