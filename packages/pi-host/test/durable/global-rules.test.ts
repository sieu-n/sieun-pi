/**
 * A comm thread reads the global rules file with only the rules it acts on, each under its number in the file, and one line that names
 * the rules left out and where they are. An edit of a rule it leaves out changes nothing it reads.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LEFT_OUT_RULES, rulesFor } from "../../src/durable/global-rules.ts";

const PATH = "/home/u/.prime/agent/AGENTS.md";
const FILE = [
  "# Rules for every prime-agent session",
  "",
  "1. Write plainly.",
  "2. A job runs as a subagent.",
  "3. Open a new thread only when asked.",
  "   - A bullet of rule 3.",
  "4. Steer a live job by message.",
  "5. Posts render as markdown.",
  "   - A bullet of rule 5.",
  "",
  "   A paragraph of rule 5.",
  "6. These lines hold for every command.",
  "",
  "12. Measure our own side first.",
  "",
].join("\n");

test("a comm thread keeps its rules under their numbers, with one line that names the rules left out and the file", () => {
  assert.equal(rulesFor(FILE, PATH, "comm"), [
    "# Rules for every prime-agent session",
    "",
    `Rules 2, 3, 4 and 6 are left out here, because they cover work your work thread does. Read them in ${PATH}.`,
    "",
    "1. Write plainly.",
    "5. Posts render as markdown.",
    "   - A bullet of rule 5.",
    "",
    "   A paragraph of rule 5.",
    "12. Measure our own side first.",
    "",
  ].join("\n"));
  assert.equal(rulesFor(FILE, PATH, "comm", [3]).split("\n")[2], `Rule 3 is left out here, because it covers work your work thread does. Read it in ${PATH}.`);
});

test("an edit of a rule a comm thread leaves out changes nothing it reads, so its context section sends no update", () => {
  const edited = FILE.replace("6. These lines hold for every command.", "6. These lines hold for every command and wait.\n   - A new bullet.");
  assert.equal(rulesFor(edited, PATH, "comm"), rulesFor(FILE, PATH, "comm"));
});

test("a text that holds none of the rules left out comes back unchanged", () => {
  const text = "# Rules for every fixture session\n\n1. Read the unslop skill before your first prose.\n";
  assert.equal(rulesFor(text, PATH, "comm"), text);
});

// The numbers in LEFT_OUT_RULES name rules of the real file, so a renumbered config/AGENTS.md fails here, naming the rule that moved.
// A rule added at the end reaches a comm thread until LEFT_OUT_RULES names it.
test("each rule a comm thread leaves out or keeps opens config/AGENTS.md's rule of that number", () => {
  const text = readFileSync(join(import.meta.dirname, "../../../../config/AGENTS.md"), "utf8");
  const opens = new Map(text.split("\n").flatMap(line => {
    const rule = /^(\d+)\. (.*)/.exec(line);
    return rule ? [[Number(rule[1]), rule[2]!] as const] : [];
  }));
  const expected: Record<number, string> = {
    1: "Every reply, doc and commit message follows the unslop skill.",
    2: "A job runs as a subagent",
    3: "Open a new thread with `rlm.create_session`",
    4: "To steer a live job, message it",
    5: "The browser chat is the Prime chat on :5182",
    6: "These lines hold for every command",
    7: "Default to the simple, high-throughput option",
    8: "Rule 7 does not cover the few actions the owner keeps for himself",
    9: "No crawl or platform read leaves without a paid proxy",
    10: "No box runs its own monitoring",
    11: "A fact about the system that must hold",
    12: "When a result looks plainly wrong",
    13: "Before you answer a question about the past",
  };
  for (const [rule, start] of Object.entries(expected)) assert.ok(opens.get(Number(rule))?.startsWith(start), `config/AGENTS.md rule ${rule} opens "${opens.get(Number(rule))?.slice(0, 60)}"`);
  assert.deepEqual(LEFT_OUT_RULES.comm, [2, 3, 4, 6, 7, 9, 10, 11]);
});
