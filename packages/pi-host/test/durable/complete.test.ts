/**
 * `durable_complete`: one prompt on the account pool outside any thread (src/durable/complete.ts), which a duty precheck reaches through
 * apps/chat's POST /api/model/complete. The old socket answered "Unknown durable command" and a check had no model to ask.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { transformSync } from "esbuild";
import { complete, COMPLETE_MODEL, completeRequestOf } from "../../src/durable/complete.ts";
import { DurableCommands } from "../../src/durable/commands.ts";
import type { DurableThreads } from "../../src/durable/threads.ts";

type Sent = { model: { provider: string; id: string }; context: { systemPrompt?: string; messages: { content: { text: string }[] }[] }; options: Record<string, unknown> };

function fakeModels(reply: Record<string, unknown>, sent: Sent[]) {
  return {
    getModel: (provider: string, id: string) => ({ provider, id, reasoning: true }),
    completeSimple: async (model: Sent["model"], context: Sent["context"], options: Record<string, unknown>) => {
      sent.push({ model, context, options });
      return { role: "assistant", provider: model.provider, model: model.id, content: [{ type: "text", text: "right\nsame decision" }], stopReason: "stop",
        usage: { input: 120, output: 8, cost: { total: 0.0001 } }, ...reply };
    },
  } as never;
}

test("a prompt goes out alone on the default cheap model, with no system prompt, tools or reasoning", async () => {
  const sent: Sent[] = [];
  const answer = await complete(fakeModels({}, sent), { prompt: "Is this right?" });
  assert.equal(answer.text, "right\nsame decision");
  assert.equal(answer.model, COMPLETE_MODEL);
  assert.equal(sent.length, 1);
  assert.equal(`${sent[0]!.model.provider}/${sent[0]!.model.id}`, COMPLETE_MODEL);
  assert.equal(sent[0]!.context.systemPrompt, undefined);
  assert.equal(sent[0]!.context.messages[0]!.content[0]!.text, "Is this right?");
  assert.equal(sent[0]!.options.reasoning, undefined);
  assert.equal(sent[0]!.options.cacheRetention, "none");
});

test("a model error, a cut-off reply and an empty prompt throw", async () => {
  await assert.rejects(complete(fakeModels({ stopReason: "error", errorMessage: "pi-pool: no account" }, []), { prompt: "x" }), /no account/);
  await assert.rejects(complete(fakeModels({ stopReason: "length" }, []), { prompt: "x", maxTokens: 5 }), /maxTokens 5/);
  assert.throws(() => completeRequestOf({ prompt: " " }), /needs prompt/);
  assert.throws(() => completeRequestOf({ prompt: "x", model: "haiku" }), /provider\/id/);
});

test("the socket command answers durable_complete through the host's complete", async () => {
  const seen: unknown[] = [];
  const commands = new DurableCommands({ index: {} } as unknown as DurableThreads, {
    complete: async request => { seen.push(request); return { text: "wrong\nopposite", model: COMPLETE_MODEL, ms: 3 }; },
  });
  assert.ok(commands.handles("durable_complete"));
  const sink = { clientId: "c", write: () => {} } as never;
  const answer = await commands.handle({ id: "1", type: "durable_complete", prompt: "q", system: "s", maxTokens: 50 }, sink) as { success: boolean; data: { text: string } };
  assert.equal(answer.success, true);
  assert.equal(answer.data.text, "wrong\nopposite");
  assert.deepEqual(seen, [{ prompt: "q", system: "s", maxTokens: 50 }]);
  const none = await new DurableCommands({ index: {} } as unknown as DurableThreads).handle({ id: "2", type: "durable_complete", prompt: "q" }, sink) as { success: boolean; error: string };
  assert.equal(none.success, false);
  assert.match(none.error, /no model/);
});

test("main.ts, which wires durable_complete, parses", () => {
  // d924e402d left one closing parenthesis too many in main.ts, which no test loaded, and the metal install's boot check failed on it.
  const source = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  assert.doesNotThrow(() => transformSync(source, { loader: "ts", format: "esm" }));
});
