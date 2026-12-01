/**
 * `edit_message` counts each edit that went through, by the room of the edited post, in the root of the thread that made it (`comm.ts`
 * `RoomEditsDoc`). A comm thread's hand-over reads its room's count to tell a task the work thread answered with an edit from one that
 * ended with no reply (comm.test.ts). An edit apps/chat refused counts nothing. Runs against a fake chat server on loopback.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ChatApp } from "../../src/durable/chat-app.ts";
import { RoomEditsDoc } from "../../src/durable/comm.ts";
import { EDIT_MESSAGE_TOOL, roomTools } from "../../src/durable/room-tools.ts";
import { MODEL, textOf } from "./crash-scenario.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-room-edits-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let server: Server;
let app: ChatApp;
const readBody = async (req: IncomingMessage): Promise<{ message?: string }> => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};
before(async () => {
  // apps/chat's `POST /api/threads/:id/edits` answers the post's room, its id and the tool's line (app.ts `editAsAgent`), or 404.
  server = createServer(async (req, res) => {
    const { message = "" } = await readBody(req);
    const named = /^(?:reply:)?([a-z0-9_]+)\/(p\d+)$/.exec(message);
    const answer = (status: number, value: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(value)); };
    if (!req.url?.endsWith("/edits") || !named) return answer(404, { error: `vent has no post ${message}; name your post by its id.` });
    return answer(200, { room: named[1], post: named[2], text: `Edited ${named[2]} in ${named[1]}; the room shows the new text with (edited).` });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  app = new ChatApp(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
});
after(() => new Promise<void>(resolve => server.close(() => resolve())));

test("each edit that went through is counted by its post's room in the calling thread's root, and a refused edit is not", async () => {
  const thread = "th_work";
  const edits = ["reply:ch_1a2b3c4d/p14", "ch_1a2b3c4d/p14", "dm_vent/p3", "p404"];
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  let made = 0;
  faux.setResponses(Array.from({ length: edits.length + 1 }, () => () => {
    const message = edits[made++];
    return message ? fauxAssistantMessage([fauxToolCall(EDIT_MESSAGE_TOOL, { message_id: message, text: "Yes, both boxes match main." })], { stopReason: "toolUse" }) : fauxAssistantMessage("done");
  }));
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(roomTools(app, thread));
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, `${thread}.sqlite`)), { models, registry }, context);
  try {
    const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off" } });
    await (await root.submit({ type: "input", content: "Edit the answer in." }, context)).wait(context);
    const results = (await root.entries({ order: "ascending" }, 1000, undefined, context)).items.flatMap(entry => {
      const message = entry.model?.[0] as Message | undefined;
      return message?.role === "toolResult" ? [[textOf(message.content), message.isError]] : [];
    });
    assert.deepEqual(results, [
      ["Edited p14 in ch_1a2b3c4d; the room shows the new text with (edited).", false],
      ["Edited p14 in ch_1a2b3c4d; the room shows the new text with (edited).", false],
      ["Edited p3 in dm_vent; the room shows the new text with (edited).", false],
      ["vent has no post p404; name your post by its id.", true],
    ]);
    assert.deepEqual((await harness.snapshot(RoomEditsDoc, ROOT_CONVERSATION_ID, context))?.rooms, { ch_1a2b3c4d: 2, dm_vent: 1 });
  } finally {
    await harness.close(context);
  }
});
