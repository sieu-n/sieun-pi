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

/** The after arm's notify-prefs answer of 12-02 (p530), which shows the design as c278 asks. */
const DESIGN = "One Convex table, `notificationPrefs`, holds both apps' choices, and `notify` reads it at send time.\n- A Topic switches a group of events, like `billing` over `invoice.paid` and `invoice.failed`.\n\n| proposed row: userId | topic | channel | enabled |\n|---|---|---|---|\n| jn6ez5sra23jjp112n8at71hhd0gh0bw (Mina) | billing | email | false |\n\n```mermaid\nflowchart TD\n  A[Settings, unsubscribe link] --> P[(notificationPrefs)]\n  P --> N[notify]\n```";
const design = text => Object.fromEntries(checks({ expect: "design" }, [{ id: "p2", text }], []));

test("a design answer keeps its table and needs a proposed row and a mermaid diagram (c278)", () => {
  const ok = design(DESIGN);
  assert.equal(ok["no table"], undefined);
  assert.equal(ok["shows the table"], true);
  assert.equal(ok["marks the example row as proposed"], true);
  assert.equal(ok["a mermaid diagram"], true);
  // fable auditor's p285, the claims the owner called "slop slop" (p286).
  const p285 = design("Your two primitives fit what exists, with one name clash.\n- I'd make the table a ledger, one row per done todo, ticked where the thing happens.");
  assert.equal(p285["shows the table"], false);
  assert.equal(p285["a mermaid diagram"], false);
});
