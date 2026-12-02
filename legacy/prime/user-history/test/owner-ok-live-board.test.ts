// Guards slack green guy's t26 of 10-18: the owner answered "Go: fix the links" at 08:44Z on the board on us-metal02, but the send guard on the
// Mac read the Mac's copy of the board, which had stopped at 08:01Z when the chat moved, and refused OWNER_OK with "Chat ... has no todo t26".
// Also guards devops guy's t24 of 11-30: answered on its pi-host thread board, refused with "has no readable board in .../browser-chat-pi/boards".
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { remoteChatService } from "../src/chat-host.ts";
import { ownerOk } from "../src/owner-ok.ts";

const CHAT = "01a11b0b-7c15-73da-9481-8de15903eab4";
const at = "2026-10-18T08:44:40.140Z";
const t26 = { id: "t26", text: "Can I fix the links in our four trial emails?", choices: ["Go: fix the links", "Not yet"], from: "agent", at, done: true, reply: "Go: fix the links", answeredBy: "owner" };

async function setup(live: boolean) {
  const root = await mkdtemp(join(tmpdir(), "owner-ok-live-"));
  const data = join(root, "browser-chat");
  await mkdir(join(data, "boards"), { recursive: true });
  await writeFile(join(data, "boards", `${CHAT}.json`), JSON.stringify({ v: 2, rev: 1328, plan: [], todos: [] }));
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/cap/api/agent/board" && url.searchParams.get("chat") === CHAT) { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ v: 2, rev: 1400, plan: [], todos: [t26] })); return; }
    res.writeHead(404); res.end("{\"error\":\"No board for this chat.\"}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  if (!live) server.close();
  const hosts = join(root, "hosts.json");
  await writeFile(hosts, JSON.stringify({ version: 1, hosts: [
    { name: "chat-box", hostname: "chat-box-not-this-one", address: "127.0.0.1", relayPort: 7790, token: "file:relay-tokens/chat-box", daemonSocket: "/tmp/chat-box.sock", roles: { chat: { port, url: `http://127.0.0.1:${port}` } } },
  ] }));
  const access = join(root, "chat-access.json");
  await writeFile(access, JSON.stringify({ capability: "cap", csrfToken: "token" }));
  return { data, server, remote: () => remoteChatService(hosts, access) };
}

test("a box whose local board is stale gets t26 approved from the chat host's live board", async () => {
  const { data, server, remote } = await setup(true);
  try {
    const result = await ownerOk(`${CHAT}/t26`, "", data, remote, null);
    assert.equal(result.ok, true);
    assert.match(result.source ?? "", /chat host http:\/\/127\.0\.0\.1:/);
    const missing = await ownerOk(`01a00000-0000-7000-8000-000000000000/t1`, "", data, remote, null);
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? "" : missing.reason, /no board on the chat host/);
  } finally { server.close(); }
});

test("when the chat host cannot be reached the local file answers and the reason says so", async () => {
  const { data, remote } = await setup(false);
  const result = await ownerOk(`${CHAT}/t26`, "", data, remote, null);
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.reason, /no todo t26.*local file .*could not be reached/);
});

test("a pi-host thread's todo answered with an order to send is approved from its board on apps/chat", async () => {
  const thread = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64";
  const t24 = { id: "t24", text: "privacy@virev.ai still has no mailbox. Sign in once as owner-c@example.org at admin.google.com in your Aside browser.", choices: ["I signed in as owner-c@example.org in Aside (my pick)", "Not now"],
    from: "agent", at: "2026-11-28T08:15:44.369Z", done: true, answeredBy: "owner",
    reply: "send Chris what to do. setup email routing properly so it catches everything, and especially the important ones, and maybe forward to our crm (admin) if possible?" };
  const data = join(await mkdtemp(join(tmpdir(), "owner-ok-pi-")), "browser-chat-pi");
  await mkdir(join(data, "boards"), { recursive: true });
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ board: req.url === `/api/threads/${thread}/board` ? { v: 2, rev: 9, plan: [], todos: [t24, { ...t24, id: "t25", reply: "send me the draft first" }] } : null, awaitingGo: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const piChat = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const result = await ownerOk(`${thread}/t24`, "https://api.resend.com/emails", data, async () => null, piChat);
    assert.equal(result.ok, true);
    assert.match(result.source ?? "", /pi-host thread board/);
    assert.equal((await ownerOk(`${thread}/t25`, "https://api.resend.com/emails", data, async () => null, piChat)).ok, false);
    const other = await ownerOk(`01a00000-0000-7000-8000-000000000000/t1`, "", data, async () => null, piChat);
    assert.match(other.ok ? "" : other.reason, /no readable board/);
  } finally { server.close(); }
});

const PI_THREAD = "76b58e4d-b23b-49f9-aa73-625b4bbcdd64";
const PI_AGENT = "ag_devops-guy";
const asked = { text: "May I email GeoNode billing (billing@geonode.com) the invoice dispute draft?", choices: ["Send it", "Not yet"], from: "agent", at: "2026-11-30T01:00:00.000Z" };

/** An apps/chat that serves one board for the agent's work thread id and its agent id, and `board: null` for any other id, as :5184 does. */
async function piHost(todos: object[]) {
  const data = join(await mkdtemp(join(tmpdir(), "owner-ok-pi-")), "browser-chat-pi");
  await mkdir(join(data, "boards"), { recursive: true });
  const server = createServer((req, res) => {
    const known = [PI_THREAD, PI_AGENT].some(id => req.url === `/api/threads/${id}/board`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ board: known ? { v: 2, rev: 9, plan: [], todos } : null, awaitingGo: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const piChat = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ask = (token: string) => ownerOk(token, "https://api.resend.com/emails", data, async () => null, piChat);
  return { server, ask };
}
const reasonOf = (result: Awaited<ReturnType<typeof ownerOk>>): string => result.ok ? "passed" : result.reason;

test("on a pi-host board only a checked-off todo the owner answered himself passes, and each refusal says which case it is", async () => {
  const { server, ask } = await piHost([
    { ...asked, id: "t1", done: true, reply: "Send it", answeredBy: "owner" },
    { ...asked, id: "t2", done: true },
    { ...asked, id: "t3", done: true, reply: "Send it" },
    { ...asked, id: "t4", done: true, reply: "Send it", answeredBy: "agent" },
    { ...asked, id: "t5", done: false },
    { ...asked, id: "t6", done: false, reply: "Send it", answeredBy: "owner" },
    { ...asked, id: "t7", done: true, reply: "Not yet", answeredBy: "owner" },
  ]);
  try {
    assert.equal((await ask(`${PI_THREAD}/t1`)).ok, true);
    assert.equal((await ask(`${PI_AGENT}/t1`)).ok, true, "a job names its agent by the work thread id or the agent id");
    for (const closedByAgent of ["t2", "t3", "t4"]) assert.match(reasonOf(await ask(`${PI_THREAD}/${closedByAgent}`)), /The owner has not answered todo t\d yet.*pi-host thread board/);
    assert.match(reasonOf(await ask(`${PI_THREAD}/t5`)), /The owner has not answered todo t5 yet/);
    assert.match(reasonOf(await ask(`${PI_THREAD}/t6`)), /Todo t6 is not checked off/);
    assert.match(reasonOf(await ask(`${PI_THREAD}/t7`)), /answer on todo t7 \("Not yet"\) is not a go/);
    assert.match(reasonOf(await ask(`${PI_THREAD}/t99`)), /has no todo t99.*pi-host thread board/);
    assert.match(reasonOf(await ask("01a00000-0000-7000-8000-000000000000/t1")), /no readable board in .*, and http:\/\/127\.0\.0\.1:\d+ has no board for a thread or agent 01a00000/);
  } finally { server.close(); }
  assert.match(reasonOf(await ask(`${PI_THREAD}/t1`)), /no readable board in .*, and the pi-host thread board on http:\/\/127\.0\.0\.1:\d+ could not be reached/);
});

test("a typed order to send passes only when nothing in the answer holds it, sends it back to the owner or makes it wait", async () => {
  const go = [
    "send Chris what to do. setup email routing properly so it catches everything, and especially the important ones, and maybe forward to our crm (admin) if possible?",
    "send it",
    "please send it to them",
  ];
  const noGo = [
    "send Chris nothing until Monday",
    "send him the draft first so I can read it",
    "send it? no",
    "send it?",
    "send Chris the draft?",
    "send it to Chris after I read it",
    "send the draft to me",
    "send a draft to my email first",
    "send only after legal reads it",
    "send it once legal agrees",
    "send when the invoice is fixed",
    "send if they answer",
    "send Chris the draft. but show me the final before it goes",
    "send nothing",
    "send 하지마",
    "send Chris 한테는 보내지 말고 Dan 한테만",
    "Chris한테 보내",
    "sending it myself",
  ];
  const { server, ask } = await piHost([...go, ...noGo].map((reply, index) => ({ ...asked, id: `t${index + 1}`, done: true, reply, answeredBy: "owner" })));
  try {
    for (const [index, reply] of [...go, ...noGo].entries()) {
      const result = await ask(`${PI_THREAD}/t${index + 1}`);
      assert.equal(result.ok, index < go.length, `${JSON.stringify(reply)} ${index < go.length ? "is a go" : "is no go"}: ${reasonOf(result)}`);
    }
  } finally { server.close(); }
});
