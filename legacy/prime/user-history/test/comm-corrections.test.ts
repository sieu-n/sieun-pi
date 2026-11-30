// On 11-30 the owner could not tell which check two posts in fable auditor's DM were about (dm_fable-auditor p19, c268). c268 was filed
// at once, and 0 of 212 comm threads got its line, because a comm thread's block took only a fixed list of ids that nobody had added it
// to, while 74 of 102 work threads held it. A comm thread is the thread that posts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { commLedgerPrompt, type Correction, type Ledger } from "../src/chat-corrections.ts";

const rule = (id: string, text: string, theme: string[] = [], status: Correction["status"] = "active"): Correction =>
  ({ id, at: "2026-11-29T19:50:00.000Z", chat: { id: "chat", name: "chat" }, words: text, rule: text, enforcedBy: "brief", ref: "brief", status, theme, repeats: [] });

test("a comm thread's corrections block holds c268, the rule on naming a check in a post", () => {
  const ledger: Ledger = { corrections: [
    rule("c37", "Nothing goes out without his ok."),
    rule("c200", "A crawler rule no comm thread needs.", ["crawler"]),
    rule("c268", "A post to the owner never names a check, duty or metric as if he knows it.", ["post"]),
  ] };
  const lines = commLedgerPrompt(ledger).split("\n");
  assert.match(lines[0]!, /^\[corrections\] The owner's corrections that bind your posts and hand-overs/);
  assert.deepEqual(lines.slice(1).sort(), ["- c268 A post to the owner never names a check, duty or metric as if he knows it.", "- c37 Nothing goes out without his ok."]);
});
