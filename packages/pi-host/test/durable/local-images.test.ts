/**
 * An image a post embeds by path shows in the room from a thread on another box than the chat server (`local-images.ts`), against a fake
 * apps/chat on loopback that answers as box-images.ts does for a thread on box 'mac':
 * 1. send_message with a path that exists only on this box sends the file's bytes before the post, and the post goes out.
 * 2. A path with no file fails the call with the path named, and nothing is posted.
 * 3. A copy with the file's size and change time gets no bytes again, a file over one part goes in parts, and an older apps/chat with no
 *    check route lets the text through.
 * 4. A thread on the chat server's box gets that box's answer: a missing file fails the call.
 * On 12-01 5180 designer's p185 in ch_f7d79163 embedded a path on the owner's Mac, and the post drew no picture.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, type EntryRecord } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ChatApp, type LocalImageState } from "../../src/durable/chat-app.ts";
import { PART_BYTES, shipImages } from "../../src/durable/local-images.ts";
import { SEND_MESSAGE_TOOL, sendMessageAlias } from "../../src/durable/send-message.ts";
import { MODEL, textOf } from "./crash-scenario.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "pi-host-local-images-"));
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000030806000000", "hex");
const servers: Server[] = [];
after(async () => {
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  rmSync(dir, { recursive: true, force: true });
});

interface Part { path: string; size: number; mtimeMs: number; offset: number; data: string }
/** A stand-in for apps/chat: `files` answers the check, and each part and speak it gets is kept. */
async function fakeChat(files: (paths: string[]) => LocalImageState[] | "no route") {
  const seen = { checks: 0, parts: [] as Part[], speaks: 0 };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      const answer = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.url!.endsWith("/local-images")) {
        seen.checks++;
        const paths = [...String(JSON.parse(raw).text).matchAll(/\/[^\s()]+\.png/g)].map(m => m[0]);
        const out = files(paths);
        return out === "no route" ? answer(404, { error: `No endpoint POST ${req.url}.` }) : answer(200, { files: out });
      }
      if (req.url!.endsWith("/local-image")) {
        seen.parts.push(JSON.parse(raw) as Part);
        return answer(200, { have: 0, done: false });
      }
      if (req.url!.endsWith("/speak")) {
        seen.speaks++;
        return answer(200, { kind: "posted", room: "ch_test", id: `p${seen.speaks}` });
      }
      answer(404, { error: "no such route" });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return { app: new ChatApp(`http://127.0.0.1:${(server.address() as { port: number }).port}`), seen };
}
const onMac = (paths: string[]): LocalImageState[] => paths.map(path => ({ path, state: "copy" }));

async function send(app: ChatApp, thread: string, text: string) {
  const models = createModels();
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  let made = 0;
  faux.setResponses([() => (made++ ? fauxAssistantMessage("") : fauxAssistantMessage([fauxToolCall(SEND_MESSAGE_TOOL, { text })], { stopReason: "toolUse" })), () => fauxAssistantMessage("")]);
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(sendMessageAlias(app, thread));
  const harness = await Harness.open(await openNodeSqliteStorage(join(dir, `${thread}.sqlite`)), { models, registry }, context);
  const root = await harness.root(context, { agent: { model: MODEL, thinkingLevel: "off" } });
  await (await root.submit({ type: "input", content: "Post the verdict." }, context)).wait(context);
  const entries: EntryRecord[] = [...(await root.entries({ order: "ascending" }, 1000, undefined, context)).items];
  await harness.close(context);
  return entries.flatMap(entry => {
    const message = entry.model?.[0] as Message | undefined;
    return message?.role === "toolResult" ? [{ text: textOf(message.content), isError: message.isError }] : [];
  });
}

test("send_message from a Mac thread sends the file's bytes before the post, and a path with no file posts nothing", async () => {
  const shot = join(dir, "verdict.png");
  writeFileSync(shot, PNG);
  const { app, seen } = await fakeChat(onMac);
  assert.deepEqual(await send(app, "mac-ok", `The verdict:\n\n![before and after](${shot})`), [{ text: "Sent as ch_test/p1.", isError: false }]);
  assert.equal(seen.parts.length, 1);
  assert.deepEqual({ ...seen.parts[0], data: Buffer.from(seen.parts[0]!.data, "base64") },
    { path: shot, size: PNG.length, mtimeMs: Math.round(statSync(shot).mtimeMs), offset: 0, data: PNG });

  const gone = join(dir, "never-written.png");
  const [failed] = await send(app, "mac-gone", `![verdict](${gone})`);
  assert.equal(failed!.isError, true);
  assert.match(failed!.text, new RegExp(`^Not sent: an image in the text would show as a blank box\\.\\n- ${gone}: no such file on `));
  assert.equal(seen.speaks, 1, "the failed call posted nothing");
});

test("a current copy gets no bytes, a large file goes in parts, an older chat server lets the text through, and a missing file on the server's box fails", async () => {
  const shot = join(dir, "same.png");
  writeFileSync(shot, PNG);
  utimesSync(shot, new Date(), new Date(Date.parse("2026-12-01T05:36:00Z")));
  const current = await fakeChat(paths => paths.map(path => ({ path, state: "copy", have: { size: PNG.length, mtimeMs: Date.parse("2026-12-01T05:36:00Z") } })));
  assert.equal(await shipImages(current.app, "t", `![a](${shot})`), undefined);
  assert.deepEqual([current.seen.checks, current.seen.parts.length], [1, 0]);

  const big = join(dir, "big.png");
  writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(PART_BYTES + 10)]));
  const mac = await fakeChat(onMac);
  assert.equal(await shipImages(mac.app, "t", `${big}`), undefined);
  assert.deepEqual(mac.seen.parts.map(p => [p.offset, Buffer.from(p.data, "base64").length]), [[0, PART_BYTES], [PART_BYTES, PNG.length + 10]]);

  assert.equal(await shipImages(mac.app, "t", "No picture today, see p12."), undefined);
  assert.equal(mac.seen.checks, 1, "a text with no image file name makes no check");

  const old = await fakeChat(() => "no route");
  assert.equal(await shipImages(old.app, "t", `![a](${join(dir, "x.png")})`), undefined);

  const metal = await fakeChat(paths => paths.map(path => ({ path, state: "missing", error: "Image file not found." })));
  assert.equal(await shipImages(metal.app, "t", `![a](/home/sieun/work/x.png)`), "Not sent: an image in the text would show as a blank box.\n- /home/sieun/work/x.png: Image file not found.\nWrite the file or fix its path, then send again.");
});
