// The corrections block prints each rule's first sentence. c125's first sentence quotes two hints, and the block cut it at the stop inside the
// first quote, so 12-05 prompts showed `- c125 UI never shows keyboard-instruction helper text such as "Enter saves.` with the quote open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ledgerPrompt, type Correction, type Ledger } from "../src/chat-corrections.ts";

const AT = "2026-12-05T00:00:00.000Z";
const rule = (id: string, text: string): Correction =>
  ({ id, at: AT, chat: { id: "chat", name: "chat" }, words: text, rule: text, enforcedBy: "brief", ref: "brief", status: "active", theme: [], repeats: [] });

test("a rule's line ends at the first sentence end outside a quote", () => {
  const ledger: Ledger = { corrections: [
    rule("c125", 'UI never shows keyboard-instruction helper text such as "Enter saves. Esc drops the edit." or "press Enter to add". Fields keep the behaviour silently.'),
    rule("c37", "Nothing goes out without his ok. Draft it and ask."),
  ] };
  const lines = ledgerPrompt(ledger, new Set())!.split("\n");
  assert.ok(lines.includes('- c125 UI never shows keyboard-instruction helper text such as "Enter saves. Esc drops the edit." or "press Enter to add".'));
  assert.ok(lines.includes("- c37 Nothing goes out without his ok."));
});
