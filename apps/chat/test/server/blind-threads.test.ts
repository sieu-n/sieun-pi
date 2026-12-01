/**
 * `scripts/blind-threads.mjs` against a fake chat server whose test agent answers the way agents do since c224:
 * 1. The measuring ask gets a first reply with 👀 on the ask, and the work thread's answer comes later as an edit of that reply. The run
 *    grades the edit, never the first reply. Until 12-01 it ended a minute after the first reply (threads-high-1 of the p467 blind set).
 * 2. In a DM the measuring answer is the post that answers the measuring ask, never a quick answer that holds numbers, such as p6 of
 *    threads-dm-high-1, "It needs Elixir 1.19 or newer on Erlang/OTP 28.".
 * 3. A run whose 👀 never comes off within its time limit is not measured: `unmeasured: true`, `pass: null` and exit 2, never a pass or a fail.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-threads.mjs");
const dir = mkdtempSync(join(tmpdir(), "blind-threads-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const FIRST = "Got it, you want the Elixir app's size and its test time. A first count shows 37 source files, 9,800 lines and 16 test files.";
const ANSWER = "The Elixir app is small and its suite runs in about 39 s.\n- It has 37 source files with 9,812 lines in lib.\n- It has 16 test files with 4,100 lines.";

type Post = { id: string; seq: number; at: number; text: string; kind: "message"; author: { id: string }; threadRoot?: string; answers?: string; thread?: boolean; reactions: { emoji: string; by: { id: string }[] }[] };

/** A fake chat server with one test agent. `finish` says whether the work thread's edit ever comes and takes 👀 off. */
async function fakeServer(dm: boolean, finish: boolean) {
  const agentId = "ag_blind";
  const room = dm ? "dm_blind" : "ch_blind";
  const posts: Post[] = [];
  let status = "idle";
  const post = (text: string, author: string, extra: Partial<Post> = {}) => {
    const item: Post = { id: `p${posts.length + 1}`, seq: posts.length + 1, at: Date.now(), text, kind: "message", author: { id: author }, reactions: [], ...extra };
    posts.push(item);
    return item;
  };
  const reply = (root: Post, text: string) => {
    if (!dm) root.thread = true;
    return post(text, agentId, { answers: root.id, ...(dm ? {} : { threadRoot: root.id }) });
  };
  const eyes = (target: Post, on: boolean) => { target.reactions = on ? [{ emoji: "👀", by: [{ id: agentId }] }] : []; };
  let measure: Post | undefined;
  let first: Post | undefined;
  const asks: Post[] = [];
  const onAsk = (ask: Post) => {
    if (!measure) {
      measure = ask;
      setTimeout(() => { eyes(ask, true); status = "working"; first = reply(ask, FIRST); }, 50);
      return;
    }
    asks.push(ask);
    setTimeout(() => reply(ask, ask.text.includes("license") ? "Symphony is under the Apache 2.0 license." : "It needs Elixir 1.19 or newer on Erlang/OTP 28, and mise.toml pins 1.19.5 with Erlang 28."), 50);
    // The work thread's answer comes 1.5 s after the last quick question, well after the old script's end condition held.
    if (finish && asks.length === (dm ? 2 : 1)) setTimeout(() => { first!.text = ANSWER; eyes(measure!, false); status = "idle"; }, 1_500);
  };
  const json = (res: ServerResponse, body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/api/agents") return json(res, { id: agentId, thread: "th_blind", room: "dm_blind" });
    if (req.method === "POST" && url.pathname === "/api/rooms") return json(res, { id: "ch_blind" });
    if (req.method === "GET" && url.pathname === "/api/agents") return json(res, [{ id: agentId, thread: "th_blind", status, comm: [{ room, thread: "th_comm", status: "idle" }] }]);
    if (req.method === "POST" && url.pathname === `/api/c/${room}/send`) {
      const item = post(body.text, "owner");
      onAsk(item);
      return json(res, { item });
    }
    if (req.method === "GET" && url.pathname === `/api/c/${room}/items`) return json(res, { items: posts.filter(p => !p.threadRoot) });
    const replies = url.pathname.match(/^\/api\/c\/[^/]+\/replies\/(p\d+)$/);
    if (req.method === "GET" && replies) return json(res, { items: posts.filter(p => p.threadRoot === replies[1]) });
    if (req.method === "PATCH") return json(res, {});
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

async function run(dm: boolean, finish: boolean, name: string) {
  const fake = await fakeServer(dm, finish);
  const out = join(dir, `${name}.jsonl`);
  const args = [SCRIPT, "--server", fake.url, "--out", out, "--cwd", dir, "--gap-ms", "300", "--quiet-ms", "500", "--poll-ms", "100", "--measure-ms", finish ? "20000" : "3000", ...(dm ? ["--dm"] : [])];
  const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const code = await new Promise<number | null>(done => child.on("close", done));
  fake.close();
  const line = JSON.parse(readFileSync(out, "utf8").trim().split("\n").at(-1)!);
  return { code, line, log };
}

test("a channel run grades the work thread's edit, never the first reply", async () => {
  const { code, line, log } = await run(false, true, "channel");
  assert.equal(line.answer, "p2", log);
  assert.equal(line.posts.find((p: { id: string }) => p.id === "p2").versions.at(-1), ANSWER, log);
  assert.equal(line.gradedFirstPost, false, log);
  assert.equal(line.viaEdit, true, log);
  assert.equal(line.unmeasured, undefined, log);
  assert.equal(line.pass, true, log);
  assert.equal(code, 0, log);
});

test("a DM run takes the post that answers the measuring ask, not a quick answer with numbers", async () => {
  const { code, line, log } = await run(true, true, "dm");
  assert.equal(line.answer, "p2", log);
  assert.equal(line.gradedFirstPost, false, log);
  assert.equal(line.checks["the measuring answer answers the measuring ask"], true, log);
  assert.equal(line.pass, true, log);
  assert.equal(code, 0, log);
});

test("a run whose 👀 never comes off is not measured, never a pass or a fail", async () => {
  const { code, line, log } = await run(false, false, "unsettled");
  assert.equal(line.unmeasured, true, log);
  assert.equal(line.pass, null, log);
  assert.equal(line.gradedFirstPost, true, log);
  assert.equal(code, 2, log);
  assert.match(log, /NOT MEASURED/);
});
