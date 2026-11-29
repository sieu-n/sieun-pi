// On 11-29 a chat went over an hour without c257 to c260: deliverCorrections put the [corrections] block in once per context and sent no later
// ledger change, so a running chat or job read a new rule only after its next compaction. A rule filed later now goes in once, as a short
// update after the newest message of the call that first sees it, and the block before it stays as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "prime-agent";
import type { Correction, Ledger } from "../src/chat-corrections.ts";
import { CORRECTION_CHECKPOINT, deliverCorrections } from "../src/correction-delivery.ts";
import { userSource } from "../src/prompt-view.ts";

const at = (n: number) => `2026-11-29T10:${String(n).padStart(2, "0")}:00.000Z`;
const user = (id: string, n: number): SessionEntry => ({ type: "message", id, parentId: null, timestamp: at(n), message: { role: "user", content: [{ type: "text", text: id }], timestamp: n } }) as SessionEntry;
const reply = (id: string, n: number): SessionEntry => ({ type: "message", id, parentId: null, timestamp: at(n), message: { role: "assistant", content: [{ type: "text", text: id }], stopReason: "stop", timestamp: n } }) as unknown as SessionEntry;
const rule = (id: string, n: number, text: string, status: Correction["status"] = "active"): Correction =>
  ({ id, at: at(n), chat: { id: "chat", name: "chat" }, words: text, rule: text, enforcedBy: "brief", ref: "brief", status, theme: [], repeats: [] });
const texts = (messages: AgentMessage[]): string[] => messages.map(message => {
  const content = (message as { content?: string | { type: string; text?: string }[] }).content ?? "";
  return typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
});

function session(job: boolean) {
  const branch: SessionEntry[] = [];
  const call = (ledger: Ledger, n: number) => {
    const context = branch.filter(entry => entry.type === "message").map(entry => (entry as { message: AgentMessage }).message);
    return texts(deliverCorrections({ messages: context, branch, ledger, job, brief: new Set(), append: data =>
      branch.push({ type: "custom", id: `ck${branch.length}`, parentId: null, timestamp: at(n), customType: CORRECTION_CHECKPOINT, data } as unknown as SessionEntry) }));
  };
  return { branch, call };
}

for (const job of [false, true]) test(`a ${job ? "job" : "chat"} gets a rule filed after its block once, right after the message that first saw it`, () => {
  const ledger: Ledger = { corrections: [rule("c37", 0, "Nothing goes out without his ok.")] };
  const { branch, call } = session(job);
  branch.push(user("u1", 1));
  const first = call(ledger, 1);
  assert.equal(first.filter(text => text.startsWith("[corrections]")).length, 1, "the block");

  ledger.corrections.push(rule("c257", 3, "Measure our own side first."), rule("c258", 3, "A retired rule.", "retired"));
  branch.push(reply("a1", 2), user("u2", 4));
  const second = call(ledger, 4);
  const notices = second.filter(text => text.includes("- c257"));
  assert.equal(notices.length, 1, "one notice");
  assert.deepEqual(second.slice(0, first.length), first, "the block and every message before stay as they were");
  assert.equal(second[second.indexOf(notices[0]!) - 1], "u2", "the notice follows the message of the call that first saw it");
  assert.ok(!notices[0]!.includes("c258") && !notices[0]!.includes("c37"), "only the new rule in force");

  branch.push(reply("a2", 5), user("u3", 6));
  const third = call(ledger, 6);
  assert.equal(third.filter(text => text.includes("- c257")).length, 1, "the next call does not repeat it");
  assert.deepEqual(third.slice(0, second.length), second, "the prefix holds");
});

test("a checkpoint from before the mark counts every rule filed before it as carried", () => {
  const ledger: Ledger = { corrections: [rule("c37", 0, "Nothing goes out without his ok."), rule("c257", 5, "Measure our own side first.")] };
  const { branch, call } = session(true);
  branch.push(user("u1", 1), { type: "custom", id: "old", parentId: null, timestamp: at(2), customType: CORRECTION_CHECKPOINT,
    data: { kind: "snapshot", lines: ["[corrections] old"], text: "[corrections] old", after: "u1" } } as unknown as SessionEntry, reply("a1", 3), user("u2", 6));
  const notices = call(ledger, 6).filter(text => text.startsWith("[corrections update]"));
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.includes("- c257") && !notices[0]!.includes("c37"));
});

test("a rule the owner reopens after a job's block went in reaches that job once", () => {
  const ledger: Ledger = { corrections: [rule("c37", 0, "Nothing goes out without his ok."), rule("c100", 0, "Hold no lane until a land.")] };
  const { branch, call } = session(true);
  branch.push(user("u1", 1));
  call(ledger, 1);
  ledger.corrections.push(rule("c90", 0, "Reopened before the job started.", "reopened"));
  ledger.corrections[1] = { ...rule("c100", 0, "Hold no lane until a land.", "reopened"), repeats: [{ at: at(2), chat: { id: "chat", name: "chat" }, words: "again" }] };
  branch.push(reply("a1", 2), user("u2", 3));
  const notices = call(ledger, 3).filter(text => text.startsWith("[corrections update]"));
  assert.equal(notices.length, 1);
  assert.ok(notices[0]!.includes("- c100") && !notices[0]!.includes("c90"), "only the rule reopened after the block");
  branch.push(reply("a2", 4), user("u3", 5));
  assert.equal(call(ledger, 5).filter(text => text.includes("- c100")).length, 1, "not again");
});

test("the Prompt view labels the update as the hook's, not the owner's", () => {
  assert.equal(userSource("[corrections update] The owner recorded these.").label, "[corrections update]");
});
