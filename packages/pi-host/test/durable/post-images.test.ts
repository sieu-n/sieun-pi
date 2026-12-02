/**
 * The owner's images reach the thread that does the work as file paths (`post-images.ts`, `rlm.ts` `withPostImages`), on DurableThreads
 * with a real kernel, the faux model and a stand-in for apps/chat's `POST /api/threads/:id/post-images`:
 * 1. A comm thread's hand-over in a run an owner post with images started arrives in the work thread with one line of the files' paths,
 *    and apps/chat is asked with the message id of that run's owner input only.
 * 2. A post with no image adds no line, a hand-over that already holds the path gets no second copy, and a hand-over goes out as it is
 *    when apps/chat answers an error.
 * 3. A job's brief that names a post with images gets the line, a brief that names none gets nothing, and neither sends a message id.
 * 4. A work thread's report to its comm thread asks apps/chat nothing.
 * 5. The first input of a thread that `rlm.create_session` starts gets the line as a job's brief does.
 * 6. Where the files sit on another box than the thread, as for an agent on the owner's Mac, the line names a copy on this box that holds
 *    the image's bytes, one file per image however many texts name it, and never the other box's path or name. A file whose copy fails
 *    gets no path.
 * 7. A comm thread's hand-over to its work thread that does not hold an owner post of its run whole gets his words after it, each line
 *    quoted, without a room post's header and the thread under it; one that holds them, a report and a job's brief get none.
 * Of 47 owner asks with an image that a comm thread handed on in the 14 days to 11-30, 0 hand-overs held the file's path and a work thread
 * or job opened the file in 3 (~/work/p454-ask-definition/C.md; owner c259 and c260, #1128-api-portal-v2-dev p66 and p67). A blind set of
 * 12-02 got 12 of 12 hand-overs of "p901: ..." without the step id (~/work/p507-handover-keeps-step-id/REPORT.md).
 */
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { copiesDir, imageLine, onThisBox, ownerWords, withImageLines, withPostWords, type PostImages } from "../../src/durable/post-images.ts";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { cell, inputs, results, rlmOptions, say, textOf, until } from "./rlm-rig.ts";
import { PLATFORM } from "./platform-fixture.ts";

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
/** A post whose files sit on the chat server's box while the thread runs on another: apps/chat answers its own paths and its box's name. */
const AWAY: PostImages = { room: "ch_5e6f7a8b", post: "p3", where: "#mac", paths: ["/home/sieun/.pi/agent/chat/images/c.png", "/home/sieun/.pi/agent/chat/images/gone.png"], box: "us-metal02" };

/** What the stand-in for apps/chat was asked, and what it answers: a run's own post by its message id, or a post the text names. */
const asked: { thread: string; text: string; ids: string[] }[] = [];
/** The files the stand-in was asked the bytes of (`GET /api/threads/:id/post-image`); it has `c.png` and answers 404 for any other. */
const fetched: string[] = [];
let chat: Server;
let rlm: DurableRlm;
before(async () => {
  await testPython();
  chat = createServer((req, res) => {
    const reply = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const file = req.method === "GET" ? /^\/api\/threads\/[^/]+\/post-image\?file=([\w.-]+)$/.exec(req.url ?? "")?.[1] : undefined;
    if (file) {
      fetched.push(file);
      return file === "c.png" ? reply(200, { file, data: PNG }) : reply(404, { error: `No uploaded file ${file}.` });
    }
    const route = /^\/api\/threads\/([^/]+)\/post-images$/.exec(req.url ?? "");
    if (req.method !== "POST" || !route) return reply(404, { error: `No endpoint ${req.method} ${req.url}.` });
    let raw = "";
    req.on("data", chunk => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { text: string; ids: string[] };
      asked.push({ thread: decodeURIComponent(route[1]!), text: body.text, ids: body.ids });
      if (body.text.includes("the chat server is down")) return reply(500, { error: "The chat server answered 500." });
      const own = body.ids.length > 0 && !body.text.includes("no image");
      reply(200, { posts: [...(own || body.text.includes("#dev p12") ? [SHOT] : []), ...(body.text.includes("#mac p3") ? [AWAY] : [])] });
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

test("a line names each post once with its paths and leaves out a path the text holds", () => {
  assert.equal(imageLine(SHOT), LINE);
  assert.equal(imageLine({ ...SHOT, where: "dm_vent", post: "p7", paths: [A] }),
    `Image of his post p7 in dm_vent: ${A} (open it with \`await attach_image(path)\` before you judge or build from it)`);
  assert.equal(withImageLines("fix the header", [SHOT]), `fix the header\n\n${LINE}`);
  assert.equal(withImageLines("fix the header", []), "fix the header");
  assert.equal(withImageLines(`fix the header as in ${A} and ${B}`, [SHOT]), `fix the header as in ${A} and ${B}`);
  assert.equal(withImageLines(`fix the header as in ${A}`, [SHOT, { ...SHOT, post: "p14", paths: [B] }]),
    `fix the header as in ${A}\n\nImage of his post p12 in #dev: ${B} (open it with \`await attach_image(path)\` before you judge or build from it)`);
  const once = withImageLines("fix the header", [SHOT]);
  assert.equal(withImageLines(once, [SHOT]), once, "a text that went through once gets no second line");
});

test("a hand-over gets each owner post it does not hold whole, without the room's header and thread, each line quoted", () => {
  const ask = "p901: `total()` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test.";
  const block = (id: string, words: string) => `His post [message id: ${id}], word for word:\n${words}`;
  assert.equal(withPostWords("Owner ask: \"`total()` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test.\"", [{ id: "mx52b01p", text: ask }]),
    `Owner ask: "\`total()\` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test."\n\n${block("mx52b01p", `> ${ask}`)}`);
  assert.equal(withPostWords(`Owner's words: "${ask}" Fix it.`, [{ id: "mx52b01p", text: ask }]), `Owner's words: "${ask}" Fix it.`);
  const post = "[#dev · post 4 from You (owner) · hops 0]\n(reply in the thread of p2)\n\nwhat’s wrong here?\n\nfix   p12 first\n(thread so far)\n[post 2 from vent] earlier text";
  assert.equal(withPostWords("He asks about p12.", [{ id: "mx1", text: post }]),
    `He asks about p12.\n\n${block("mx1", "> what’s wrong here?\n>\n> fix   p12 first")}`);
  assert.equal(withPostWords("His words:\n> what's wrong here?\n> fix p12 first", [{ id: "mx1", text: post }]), "His words:\n> what's wrong here?\n> fix p12 first",
    "a quote with straight quotes, other spacing and its own quote marks holds them");
  assert.equal(withPostWords("Look at the image.", [{ id: "mx2", text: "" }]), "Look at the image.", "a post with no words adds no block");
  const twice = withPostWords("Two asks.", [{ id: "mx3", text: "one\ntwo" }, { id: "mx4", text: "three" }]);
  assert.equal(twice, `Two asks.\n\n${block("mx3", "> one\n> two")}\n\n${block("mx4", "> three")}`);
  assert.equal(withPostWords(twice, [{ id: "mx3", text: "one\ntwo" }, { id: "mx4", text: "three" }]), twice, "a text that went through once gets no second block");
});

test("only the owner's posts count: an agent's post in a bundle drops out, and held, late and bundled posts lose their age lines", () => {
  const held = (n: number, of: number) => `[${n} of ${of}, written ${4 - n} min ago at 22:2${n}Z; the chat server held it while us-metal02 was offline]`;
  const bundle = ["[2 posts in #dev waited while us-metal02 was offline and go together in this one input, oldest first]",
    held(1, 2), "[#dev · post 7 from designer · hops 1]\n\nI shipped the header, p12 is done.", held(2, 2), "[#dev · post 8 from You (owner) · hops 0]\n\np12: check the header"].join("\n\n");
  assert.deepEqual(ownerWords(bundle), ["p12: check the header"]);
  assert.equal(withPostWords("He asks for a header check.", [{ id: "mx5", text: bundle }]), "He asks for a header check.\n\nHis post [message id: mx5], word for word:\n> p12: check the header");
  assert.deepEqual(ownerWords("[written 1 min ago at 22:21Z; the chat server held it while us-metal02 was offline]\n\n[#dev · post 9 from You (owner) · hops 0]\n" +
    "(a reply in the thread of post 3; your answer goes in that thread)\n\nfix it\n\n(thread so far)\n3 You: older\n4 designer: [done]"), ["fix it"]);
  assert.deepEqual(ownerWords("[written 31.2 h ago at 11-30 02:07Z; no agent in #ops got it then, and it comes to you because you joined now]\n\n[#ops · post 14 from You (owner) · hops 0]\n\nmake a playground"), ["make a playground"]);
  assert.deepEqual(ownerWords("[2 posts the owner wrote while us-metal02 was offline go together in this one input, oldest first]\n\n[1 of 2, written 3 min ago at 22:21Z]\n\nfirst\n\n[2 of 2, written 2 min ago at 22:22Z]\n\nsecond"), ["first", "second"]);
  assert.deepEqual(ownerWords("[#dev · post 7 from designer · hops 1]\n\nI shipped the header."), [], "an agent's post alone adds nothing");
  assert.deepEqual(ownerWords("t11; [x] keep it\n[not a header]\nmore"), ["t11; [x] keep it\n[not a header]\nmore"], "a DM post keeps its own bracket lines");
});

test("files on another box become copies on this box, fetched once, and a file whose copy fails gets no path", async () => {
  const copies = join(dir, "copies");
  const calls: string[] = [];
  const logged: string[] = [];
  const bytes = async (file: string) => {
    calls.push(file);
    if (file !== "c.png") throw new Error(`No uploaded file ${file}.`);
    return Buffer.from(PNG, "base64");
  };
  const rows = await onThisBox([SHOT, AWAY], copies, bytes, line => logged.push(line));
  assert.deepEqual(rows, [SHOT, { room: AWAY.room, post: "p3", where: "#mac", paths: [join(copies, "c.png")] }], "a row of this box stays as it is, and a row of another box loses its box and its paths there");
  assert.deepEqual(readFileSync(join(copies, "c.png")), Buffer.from(PNG, "base64"));
  assert.deepEqual(readdirSync(copies), ["c.png"], "no part file is left");
  assert.deepEqual(calls, ["c.png", "gone.png"]);
  assert.deepEqual(logged, ["the image gone.png of #mac p3 on us-metal02 was not copied to this box: No uploaded file gone.png."]);
  assert.deepEqual((await onThisBox([AWAY], copies, bytes, () => {}))[0]!.paths, [join(copies, "c.png")]);
  assert.deepEqual(calls, ["c.png", "gone.png", "gone.png"], "a copy that exists is not fetched again");
  const line = withImageLines("fix the header", rows.slice(1));
  assert.equal(line, `fix the header\n\nImage of his post p3 in #mac: ${join(copies, "c.png")} (open it with \`await attach_image(path)\` before you judge or build from it)`);
  assert.equal(withImageLines("fix the header", await onThisBox([{ ...AWAY, paths: [AWAY.paths[1]!] }], copies, bytes, () => {})), "fix the header", "a post with no copy gets no line");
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
  "p901: `total()` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test.":
    "Owner ask: \"`total()` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test.\"",
};
/** Inputs that are not his, as apps/chat and pi-host send them: an agent's room post, an agent message and a reminder wake. */
const NOT_HIS = [
  ["[#dev · post 7 from designer · hops 1]\n\nship the header now", "ag_designer", "ch_1a2b3c4d"],
  ["[agent-message from sibling:vent · DM]\n\nrelay: fix p12 in the footer", "ag_vent", "agent_message"],
  ["[reminder] It is 07:27Z, the time you set with remind_me on p12.", "ag_vent", "wake"],
] as const;
for (const [text] of NOT_HIS) HAND[text] = "Someone else asks for a change; see the thread.";
/** The block `withPostWords` adds for an owner input the hand-over does not hold whole. */
const words = (entry: EntryRecord): string => `His post [message id: ${messageId(entry)}], word for word:\n> ${textOf(entry.model![0]!.content as never)}`;

function commModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  if (HAND[text]) return answered ? say("handed") : send(HAND[text], () => ids.work);
  return say("noted");
}

function workModel(messages: Message[]): ReturnType<typeof say> {
  const { text, answered } = turn(messages);
  if (text.includes("start the header job")) return answered ? say("job started") : cell(`await rlm.spawn("Owner's words, #dev p12 (mx22aaaa): \\"what is wrong with this screen?\\" Fix the header.", name="header")`);
  if (text.includes("start the census job")) return answered ? say("job started") : cell(`await rlm.spawn("Price the move of the census table.", name="census")`);
  if (text.includes("start the root job")) return answered ? say("thread started") : cell(`await rlm.create_session("Owner's words, #dev p12 (mx22aaaa): \\"what is wrong with this screen?\\" Fix the header.", name="root header")`);
  if (text.includes("start the plain root job")) return answered ? say("thread started") : cell(`await rlm.create_session("Price the move of the census table.", name="root census")`);
  if (text.includes("start the mac job")) return answered ? say("job started") : cell(`await rlm.spawn("Owner's words, #mac p3: \\"match this mock\\" Build the page.", name="mock")`);
  if (text.includes("start the mac root job")) return answered ? say("thread started") : cell(`await rlm.create_session("Owner's words, #mac p3: \\"match this mock\\" Review the page.", name="root mock")`);
  if (text.includes("report on #dev p12")) return answered ? say("reported") : send("The header in #dev p12 is fixed.", () => ids.comm);
  return say("ok");
}

function threadsIn(name: string): DurableThreads {
  return new DurableThreads({
    platformAgent: async () => PLATFORM,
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
    const first = (await rootEntries(threads, ids.comm)).filter(entry => entry.kind === "pi.user");
    assert.deepEqual(await handed(threads), [`${HAND["what is wrong with this screen?"]}\n\n${words(first[0]!)}\n\n${LINE}`]);

    await owner("is the footer right? no image");
    await owner("and this one?", [{ data: PNG, mimeType: "image/png" }]);
    await owner("one more screen", [{ data: PNG, mimeType: "image/png" }]);
    await owner("p901: `total()` in src/price.ts is a cent off when a discounted line has qty 3. fix it and add a test.", [{ data: PNG, mimeType: "image/png" }]);
    await until("all five hand-overs", async () => (await handed(threads)).length === 5);
    const posted = (await rootEntries(threads, ids.comm)).filter(entry => entry.kind === "pi.user");
    assert.equal(posted.length, 5);
    // A hand-over that holds his post whole ("one more screen") gets no block, and the step id he led with reaches the work thread.
    const sent = [
      `${HAND["what is wrong with this screen?"]}\n\n${words(posted[0]!)}`, `${HAND["is the footer right? no image"]}\n\n${words(posted[1]!)}`,
      `${HAND["and this one?"]}\n\n${words(posted[2]!)}`, HAND["one more screen"]!, `${HAND[textOf(posted[4]!.model![0]!.content as never)]}\n\n${words(posted[4]!)}`,
    ];
    assert.deepEqual((await handed(threads)).slice(1), [sent[1], sent[2], sent[3], `${sent[4]}\n\n${LINE}`]);
    assert.ok((await handed(threads))[4]!.includes("> p901: `total()`"));

    // Each ask of apps/chat came from the comm thread with the message id of its own run's owner input, never an earlier run's.
    assert.deepEqual(asked.map(a => [a.thread, a.text, a.ids]), posted.map((entry, index) => [ids.comm, sent[index], [messageId(entry)]]));

    // An agent's room post, an agent message and a wake start runs with no owner post, so their hand-overs go as written.
    for (const [text, from, via] of NOT_HIS) {
      const { submission } = await threads.submit(ids.comm, { text, entry: { kind: "agent.message", data: { from, via } } });
      assert.equal((await threads.wait(ids.comm, submission)).status, "done");
    }
    await until("all eight hand-overs", async () => (await handed(threads)).length === 8);
    assert.deepEqual((await handed(threads)).slice(5), NOT_HIS.map(([text]) => HAND[text]));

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

test("a thread rlm.create_session starts gets the line in its first input, and a thread on another box than the files gets a copy on its own box", async () => {
  const threads = threadsIn("roots");
  try {
    ids.work = (await threads.create({ name: "designer" })).id;
    ids.comm = "";
    await threads.docPut(ids.work, "agent.ref", { agent: "ag_designer", dir: folder, role: "work" });
    asked.length = 0;
    fetched.length = 0;
    for (const text of ["start the root job", "start the plain root job", "start the mac job", "start the mac root job"]) {
      const { submission } = await threads.submit(ids.work, { text });
      assert.equal((await threads.wait(ids.work, submission)).status, "done");
    }
    const first = async (name: string) => {
      const row = await until(`the thread ${name}`, async () => threads.list().find(t => t.name === name));
      return until(`the first input of ${name}`, async () => inputs(await rootEntries(threads, row.id))[0]);
    };

    // A root job: its first input is the brief with the line, sent by the thread that started it, and a brief that names no post goes as written.
    const root = await first("root header");
    assert.equal(root.text, `Owner's words, #dev p12 (mx22aaaa): "what is wrong with this screen?" Fix the header.\n\n${LINE}`);
    assert.deepEqual(root.data, { from: ids.work, via: "rlm.create_session" });
    assert.equal((await first("root census")).text, "Price the move of the census table.");

    // A thread on another box than the files: the line names a copy beside this box's thread files, with the image's bytes.
    const copy = join(copiesDir(threads.fileOf(ids.work)), "c.png");
    const away = `Image of his post p3 in #mac: ${copy} (open it with \`await attach_image(path)\` before you judge or build from it)`;
    const spawned = results(await rootEntries(threads, ids.work)).flatMap(r => (r.details as { conversationId?: number } | undefined)?.conversationId ?? []);
    assert.equal(spawned.length, 1);
    const brief = inputs(await until("the job's brief", async () => {
      const entries = await rootEntries(threads, ids.work, spawned[0]!);
      return entries.length ? entries : undefined;
    }))[0]!.text;
    assert.equal(brief, `[task from parent]\n\nOwner's words, #mac p3: "match this mock" Build the page.\n\n${away}`);
    assert.equal((await first("root mock")).text, `Owner's words, #mac p3: "match this mock" Review the page.\n\n${away}`);
    assert.ok(existsSync(copy), `${copy} is a file on this box`);
    assert.deepEqual(readFileSync(copy), Buffer.from(PNG, "base64"));
    for (const text of [brief, (await first("root mock")).text]) assert.ok(!text.includes("us-metal02") && !text.includes("/home/sieun/.pi/agent/chat/images"), text);
    // The second text that names the post reads the copy the first made, and the file apps/chat has no bytes for is asked for each time.
    assert.deepEqual(fetched, ["c.png", "gone.png", "gone.png"]);
    assert.deepEqual(asked.map(a => [a.thread, a.ids.length]), [[ids.work, 0], [ids.work, 0], [ids.work, 0], [ids.work, 0]]);
  } finally {
    await threads.shutdown();
  }
});
