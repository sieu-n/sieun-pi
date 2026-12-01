import assert from "node:assert/strict";
import { test } from "node:test";
import { checks } from "./blind-checks.mjs";

const lookup = { expect: "lookup" };
const table = "| Module | Tests |\n|---|---|\n| a.ex | 3 |";
const noTable = text => Object.fromEntries(checks(lookup, [{ id: "p2", text }], []))["no table"];

test("a table in the post fails no table", () => {
  assert.equal(noTable(`Nine of 37 modules have no test.\n\n${table}`), false);
});

test("a table folded in a details fold passes no table (config/AGENTS.md rule 5, the 12-01 lookup run)", () => {
  assert.equal(noTable(`Nine of 37 modules have no test.\n\n<details><summary>Every module with its test count</summary>\n\n${table}\n\n</details>`), true);
});
