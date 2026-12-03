// Prime saves a message to the session file in a queue behind the agent loop, so a call can carry tool results and a reply the branch does not
// have yet. deliverCorrections counted its anchor from the end of the context, so such a call put the corrections block later and the next call
// put it back. From 12-02 01:40Z to 12-03 03:30Z wiki dream 01a2343a rewrote its prompt cache 94 times this way, 8.52M tokens.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionEntry } from "prime-agent";
import { CORRECTION_CHECKPOINT, deliverCorrections } from "../src/correction-delivery.ts";

const at = (n: number) => `2026-12-02T01:${String(n).padStart(2, "0")}:00.000Z`;
const entry = (id: string, message: Record<string, unknown>): SessionEntry => ({ type: "message", id, parentId: null, timestamp: at(Number(message.timestamp)), message }) as unknown as SessionEntry;
const user = (id: string, n: number) => entry(id, { role: "user", content: [{ type: "text", text: id }], timestamp: n });
const call = (id: string, n: number) => entry(id, { role: "assistant", content: [{ type: "toolCall", id: `t${n}`, name: "ipython", arguments: {} }], stopReason: "toolUse", timestamp: n });
const result = (id: string, n: number) => entry(id, { role: "toolResult", toolCallId: `t${n - 1}`, toolName: "ipython", content: [{ type: "text", text: id }], timestamp: n });
const agentMessage = (id: string, n: number): SessionEntry => ({ type: "custom_message", id, parentId: null, timestamp: at(n), customType: "agent_message", content: id, display: true }) as unknown as SessionEntry;
const context = (entries: SessionEntry[]): AgentMessage[] => entries.map(item => item.type === "message" ? item.message
  : { role: "custom", customType: "agent_message", content: (item as { content: string }).content, display: true, timestamp: 0 } as unknown as AgentMessage);
const blockAt = (messages: AgentMessage[]) => messages.findIndex(message => message.role === "user" && JSON.stringify(message.content).includes("[corrections]"));

function deliver(branch: SessionEntry[], messages: AgentMessage[]): AgentMessage[] {
  return deliverCorrections({ messages, branch, ledger: null, job: true, brief: new Set(), append: data => branch.push({ type: "custom", id: `ck${branch.length}`,
    parentId: null, timestamp: at(50), customType: CORRECTION_CHECKPOINT, data } as unknown as SessionEntry) });
}

test("the block stays after the brief when the context holds messages the session file does not have yet", () => {
  const branch: SessionEntry[] = [user("brief", 1)];
  assert.equal(blockAt(deliver(branch, context(branch))), 1);
  branch.push(call("a1", 2), result("r1", 3), agentMessage("m1", 4));
  const unsaved = [call("a2", 5), result("r2", 6)];
  assert.equal(blockAt(deliver(branch, context([...branch.filter(item => item.type !== "custom"), ...unsaved]))), 1, "two messages not saved yet");
  branch.push(...unsaved);
  assert.equal(blockAt(deliver(branch, context(branch.filter(item => item.type !== "custom")))), 1, "after they are saved");
});

test("a block anchored on a failed reply goes after the newest message before it, never at the start", () => {
  const failed = entry("f1", { role: "assistant", content: [], stopReason: "error", errorMessage: "credential wait", timestamp: 4 });
  const branch: SessionEntry[] = [user("brief", 1), call("a1", 2), result("r1", 3), failed];
  const messages = context(branch).filter(value => !(value.role === "assistant" && (value as { stopReason?: string }).stopReason === "error"));
  const placed = deliverCorrections({ messages, branch, ledger: null, job: true, brief: new Set(), append: () => {},
    extra: [{ text: "[context update] AGENTS.md changed", after: "f1" }] });
  const update = placed.findIndex(value => JSON.stringify(value).includes("[context update]"));
  const r1 = placed.findIndex(value => (value as { toolCallId?: string }).toolCallId === "t2");
  assert.equal(placed.length, 5, "the brief, a1, r1, the corrections block and the update");
  assert.ok(update > r1, `after r1, the newest message the context holds (update at ${update}, r1 at ${r1})`);
});
