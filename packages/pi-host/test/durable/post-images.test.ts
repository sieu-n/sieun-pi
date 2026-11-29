/**
 * The owner's images reach the thread that does the work as file paths (`post-images.ts`, `rlm.ts` `withPostImages`), on DurableThreads
 * with a real kernel, the faux model and a stand-in for apps/chat's `POST /api/threads/:id/post-images`:
 * 1. A comm thread's hand-over in a run an owner post with images started arrives in the work thread with one line of the files' paths,
 *    and apps/chat is asked with the message id of that run's owner input only.
 * 2. A post with no image adds no line, a hand-over that already holds the path gets no second copy, and a hand-over goes out as it is
 *    when apps/chat answers an error.
 * 3. A job's brief that names a post with images gets the line, a brief that names none gets nothing, and neither sends a message id.
 * 4. A work thread's report to its comm thread asks apps/chat nothing.
 * Of 47 owner asks with an image that a comm thread handed on in the 14 days to 11-30, 0 hand-overs held the file's path and a work thread
 * or job opened the file in 3 (~/work/p454-ask-definition/C.md; owner c259 and c260, #1128-api-portal-v2-dev p66 and p67).
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { imageLine, withImageLines, type PostImages } from "../../src/durable/post-images.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, inputs, results, rlmOptions, say, textOf, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-post-images-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";
const folder = join(dir, "agents", "vent");
mkdirSync(folder, { recursive: true });

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const A = "/data/chat/images/a.png";
const B = "/data/chat/images/b.png";
const SHOT: PostImages = { room: "ch_1a2b3c4d", post: "p12", where: "#dev", paths: [A, B] };
const LINE = `Images of his post p12 in #dev: ${A}, ${B} (open each with \`await attach_image(path)\` before you judge or build from it)`;

/** What the stand-in for apps/chat was asked, and what it answers: a run's own post by its message id, or a post the text names. */
const asked: { thread: string; text: string; ids: string[] }[] = [];
let chat: Server;
let rlm: DurableRlm;
before(async () => {
  await testPython();
  chat = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const route = /^\/api\/threads\/([^/]+)\/post-images$/.exec(req.url ?? "");
    if (req.method !== "POST" || !route) return reply(404, { error: `No endpoint ${req.method} ${req.url}.` });
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { text: string; ids: string[] };
      asked.push({ thread: decodeURIComponent(route[1]!), text: body.text, ids: body.ids });
      if (body.text.includes("the chat server is down")) return reply(500, { error: "The chat server answered 500." });
      const own = body.ids.length > 0 && !body.text.includes("no image");
      reply(200, { posts: own || body.text.includes("#dev p12") ? [SHOT] : [] });
    });
  });
  await new Promise<void>(resolve => chat.listen(0, "127.0.0.1", resolve));
  rlm = await DurableRlm.load({ ...rlmOptions(dir), chatUrl: `http://127.0.0.1:${(chat.address() as { port: number }).port}` });
});
after(async () => {
  await rlm?.shutdown();
  chat?.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a line names each post once with its paths, leaves out a path the text holds, and says when the files sit on another box", () => {
  assert.equal(imageLine(SHOT), LINE);
  assert.equal(imageLine({ ...SHOT, where: "dm_vent", post: "p7", paths: [A], box: "us-metal02" }),
    `Image of his post p7 in dm_vent, saved on us-metal02: ${A} (open it with \`await attach_image(path)\` before you judge or build from it)`);
  assert.equal(withImageLines("fix the header", [SHOT]), `fix the header\n\n${LINE}`);
  assert.equal(withImageLines("fix the header", []), "fix the header");
  assert.equal(withImageLines(`fix the header as in ${A} and ${B}`, [SHOT]), `fix the header as in ${A} and ${B}`);
  assert.equal(withImageLines(`fix the header as in ${A}`, [SHOT, { ...SHOT, post: "p14", paths: [B] }]),
    `fix the header as in ${A}\n\nImage of his post p12 in #dev: ${B} (open it with \`await attach_image(path)\` before you judge or build from it)`);
  const once = withImageLines("fix the header", [SHOT]);
  assert.equal(withImageLines(once, [SHOT]), once, "a text that went through once gets no second line");
});

const ids = { work: "", comm: "" };
const send = (text: string, to: () => string) => cell(`await agent_message.send(${JSON.stringify(text)}, receiver_role="sibling", receiver_name="${to()}")`);

/** The newest user message's text and whether a tool result came after it, which is all the faux models answer from. */
function turn(messages: readonly Message[]): { text: string; answered: boolean } {
  const at = messages.findLastIndex(m => m.role === "user");
  return { text: at < 0 ? "" : textOf(messages[at]!.content as never), answered: messages.slice(at + 1).some(m => m.role === "toolResult") };
}

const HAND: Record<string, string> = {
  "what is wrong with this screen?": "He asks what is wrong with a screen, a dashboard with a cut-off table.",
  "is the footer right? no image": "He asks whether the footer is right. no image",
  "and this one?": `He sent the screen again, it is ${A} and ${B}.`,
  "one more screen": "Look at one more screen while the chat server is down.",
};

function commModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  if (HAND[text]) return answered ? say("handed") : send(HAND[text], () => ids.work);
  return say("noted");
}

function workModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  if (text.includes("start the header job")) return answered ? say("job started") : cell(`await rlm.spawn("Owner's words, #dev p12 (mx22aaaa): \\"what is wrong with this screen?\\" Fix the header.", name="header")`);
  if (text.includes("start the census job")) return answered ? say("job started") : cell(`await rlm.spawn("Price the move of the census table.", name="census")`);
  if (text.includes("report on #dev p12")) return answered ? say("reported") : send("The header in #dev p12 is fixed.", () => ids.comm);
  return say("ok");
}

function threadsIn(name: string): DurableThreads {
  return new DurableThreads({
    dir: join(dir, name),
    models: threadId => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 200 }, () => ({ messages }: { messages: Message[] }) => (threadId === ids.comm ? commModel(messages) : threadId === ids.work ? workModel(messages) : say("job done"))));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, rlm, primeRoots: null,
  });
}

const rootEntries = async (threads: DurableThreads, id: string, conversation = 1): Promise<EntryRecord[]> => (await threads.entries(id, { conversation, after: 0, limit: 500 })).entries;
const handed = async (threads: DurableThreads) => inputs(await rootEntries(threads, ids.work)).filter(input => input.data?.from === ids.comm).map(input => input.text.split("\n\n").slice(1).join("\n\n"));
const messageId = (entry: EntryRecord): string => (entry.model![0] as { timestamp: number }).timestamp.toString(36);

test("a comm thread's hand-over carries the paths of the images of the owner post that started its run, and a job brief those of a post it names", async () => {
  const threads = threadsIn("images");
  try {
    ids.work = (await threads.create({ name: "vent" })).id;
    ids.comm = (await threads.create({ name: "vent · #dev" })).id;
    await threads.docPut(ids.work, "agent.ref", { agent: "ag_vent", dir: folder, role: "work", comm: ids.comm });
    await threads.docPut(ids.comm, "agent.ref", { agent: "ag_vent", dir: folder, role: "comm", room: "ch_1a2b3c4d", work: ids.work });
    const owner = async (text: string, images: { data: string; mimeType: string }[] = []) => {
      const { submission } = await threads.submit(ids.comm, { text, images, ownerTurn: true });
      assert.equal((await threads.wait(ids.comm, submission)).status, "done");
    };

    await owner("what is wrong with this screen?", [{ data: PNG, mimeType: "image/png" }, { data: PNG, mimeType: "image/png" }]);
    await until("the first hand-over", async () => (await handed(threads)).length === 1);
    assert.deepEqual(await handed(threads), [`${HAND["what is wrong with this screen?"]}\n\n${LINE}`]);

    await owner("is the footer right? no image");
    await owner("and this one?", [{ data: PNG, mimeType: "image/png" }]);
    await owner("one more screen", [{ data: PNG, mimeType: "image/png" }]);
    await until("all four hand-overs", async () => (await handed(threads)).length === 4);
    assert.deepEqual((await handed(threads)).slice(1), [HAND["is the footer right? no image"], HAND["and this one?"], HAND["one more screen"]]);

    // Each ask of apps/chat came from the comm thread with the message id of its own run's owner input, never an earlier run's.
    const posted = (await rootEntries(threads, ids.comm)).filter(entry => entry.kind === "pi.user");
    assert.equal(posted.length, 4);
    assert.deepEqual(asked.map(a => [a.thread, a.text, a.ids]), posted.map(entry => [ids.comm, HAND[textOf(entry.model![0]!.content as never)], [messageId(entry)]]));

    // A job's brief: the one that names #dev p12 gets the line after its text, the other goes as written, and neither sends a message id.
    asked.length = 0;
    for (const text of ["start the header job", "start the census job", "report on #dev p12"]) {
      const { submission } = await threads.submit(ids.work, { text });
      assert.equal((await threads.wait(ids.work, submission)).status, "done");
    }
    const spawned = results(await rootEntries(threads, ids.work)).flatMap(r => (r.details as { conversationId?: number } | undefined)?.conversationId ?? []);
    assert.equal(spawned.length, 2);
    const briefs = await Promise.all(spawned.map(async child => inputs(await until("the job's brief", async () => {
      const entries = await rootEntries(threads, ids.work, child);
      return entries.length ? entries : undefined;
    }))[0]!.text));
    assert.deepEqual(briefs, [
      `[task from parent]\n\nOwner's words, #dev p12 (mx22aaaa): "what is wrong with this screen?" Fix the header.\n\n${LINE}`,
      "[task from parent]\n\nPrice the move of the census table.",
    ]);
    // The work thread's report to its comm thread names #dev p12 too and goes up as written, with no ask of apps/chat.
    assert.deepEqual(asked.map(a => [a.thread, a.ids.length, a.text.slice(0, 13)]), [[ids.work, 0, "Owner's words"], [ids.work, 0, "Price the mov"]]);
    const report = await until("the report", async () => inputs(await rootEntries(threads, ids.comm)).find(input => input.data?.from === ids.work && input.text.includes("is fixed")));
    assert.ok(report.text.endsWith("The header in #dev p12 is fixed."), report.text);
  } finally {
    await threads.shutdown();
  }
});
