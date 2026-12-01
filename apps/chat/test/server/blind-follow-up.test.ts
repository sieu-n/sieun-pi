/**
 * The grader of `scripts/blind-follow-up.mjs`: a follow-up the comm thread answers in full within a minute needs no 👀 (c207, "A quick
 * question gets its answer at once with no 👀"). Until 12-01 the script failed such a run for its missing 👀, as with follow-up-high-1 of
 * the p467 blind set, answered in full 22 s after the follow-up with no job and no hand-over.
 * 1. `grade` passes a stored line whose follow-up got its whole answer at once with no 👀, and fails it when a job ran for the follow-up.
 * 2. The script itself, run against a fake chat server whose agent answers the follow-up at once with no 👀, writes a passing line.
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
import { grade } from "../../scripts/blind-follow-up-checks.mjs";

const SCRIPT = resolve(fileURLToPath(import.meta.url), "../../../scripts/blind-follow-up.mjs");
const dir = mkdtempSync(join(tmpdir(), "blind-follow-up-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const TASK_REPLY = "Symphony polls Linear every 30 s, runs one Codex agent per issue in its own folder and counts tokens per run. The page is up with five todos.";
const ANSWER = "Symphony keeps no issue data of its own. Every 30 s it reads the Todo and In Progress issues of one Linear project, holds each in memory and gives it a folder and a Codex agent that runs up to 20 turns.";

type Check = [string, boolean | null];
const failed = (checks: Check[]) => checks.filter(([, ok]) => ok === false).map(([name]) => name);

/** A stored line in the shape blind-follow-up.mjs writes, with the follow-up answered `seconds` after it in one version and no 👀 on it. */
function storedLine(seconds: number, followJobs: string[]) {
  const eyes = (seen: boolean) => ({ seen, kept: seen, noneAtEnd: true, checklistFirst: false, marks: [] });
  return {
    task: { id: "p1", at: 0, eyes: eyes(true) },
    followUp: { id: "p3", at: 600_000, firstReplySeconds: seconds, shape: { answerFirst: true }, eyes: eyes(false) },
    refusedBeforeFirstReply: 0, taskJobs: ["research"], followJobs, writerOrder: [],
    posts: [
      { id: "p1", author: "owner", versions: [{ at: 0, text: "research symphony" }] },
      { id: "p2", author: "agent", answers: "p1", versions: [{ at: 20_000, text: "Got it." }, { at: 500_000, text: TASK_REPLY }] },
      { id: "p3", author: "owner", versions: [{ at: 600_000, text: "how is it set up exactly?" }] },
      { id: "p4", author: "agent", answers: "p3", versions: [{ at: 600_000 + seconds * 1000, text: ANSWER }] },
    ],
  };
}

test("a follow-up answered in full within a minute with no 👀 passes", () => {
  assert.deepEqual(failed(grade(storedLine(22, []))), []);
});

test("a follow-up that started a job and got no 👀 fails both 👀 checks", () => {
  assert.deepEqual(failed(grade(storedLine(22, ["deep dive"]))), ["the follow-up got 👀 or its whole answer within 60 s", "the follow-up kept 👀 until its work ended"]);
});

test("a follow-up whose answer came after the first minute and got no 👀 fails", () => {
  assert.ok(failed(grade(storedLine(90, []))).includes("the follow-up got 👀 or its whole answer within 60 s"));
});

type Post = { id: string; seq: number; at: number; text: string; kind: "message"; author: { id: string; name: string }; threadRoot?: string; answers?: string; thread?: boolean; reactions: { emoji: string; by: { id: string; name: string }[] }[] };

/** A fake chat server with one test agent: 👀 and a reply on the task, 👀 off 300 ms later, and the follow-up's whole answer at once with no 👀. */
async function fakeServer() {
  const agent = { id: "ag_blind", name: "blind follow" };
  const posts: Post[] = [];
  let task: Post | undefined;
  const post = (text: string, author: { id: string; name: string }, extra: Partial<Post> = {}) => {
    const item: Post = { id: `p${posts.length + 1}`, seq: posts.length + 1, at: Date.now(), text, kind: "message", author, reactions: [], ...extra };
    posts.push(item);
    return item;
  };
  const onSend = (item: Post) => {
    if (!task) {
      task = item;
      setTimeout(() => { item.reactions = [{ emoji: "👀", by: [agent] }]; item.thread = true; post(TASK_REPLY, agent, { answers: item.id, threadRoot: item.id }); }, 50);
      setTimeout(() => { item.reactions = []; }, 300);
      return;
    }
    setTimeout(() => post(ANSWER, agent, { answers: item.id, threadRoot: task!.id }), 50);
  };
  const json = (res: ServerResponse, body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "POST" && url.pathname === "/api/agents") return json(res, { id: agent.id });
    if (req.method === "POST" && url.pathname === "/api/rooms") return json(res, { id: "ch_blind" });
    if (req.method === "GET" && url.pathname === "/api/agents") return json(res, [{ id: agent.id, thread: "th_work", comm: [{ room: "ch_blind", thread: "th_comm" }] }]);
    if (req.method === "GET" && url.pathname === "/api/threads/th_work/jobs") return json(res, [{ id: "th_work", parent: null }]);
    if (req.method === "POST" && url.pathname === "/api/c/ch_blind/send") {
      const item = post(body.text, { id: "owner", name: "owner" }, body.threadRoot ? { threadRoot: body.threadRoot } : {});
      onSend(item);
      return json(res, { item });
    }
    if (req.method === "GET" && url.pathname === "/api/c/ch_blind/items") return json(res, { items: posts.filter(p => !p.threadRoot) });
    if (req.method === "GET" && url.pathname === "/api/c/th_work/items") return json(res, { items: [] });
    const replies = url.pathname.match(/^\/api\/c\/ch_blind\/replies\/(p\d+)$/);
    if (req.method === "GET" && replies) return json(res, { items: posts.filter(p => p.threadRoot === replies[1]) });
    if (req.method === "PATCH") return json(res, {});
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test("the script passes a follow-up the agent answers at once with no 👀", async () => {
  const fake = await fakeServer();
  const out = join(dir, "run.jsonl");
  const child = spawn(process.execPath, [SCRIPT, "--server", fake.url, "--out", out, "--cwd", dir, "--threads-dir", dir, "--poll-ms", "100", "--tail-ms", "300"], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  child.stdout.on("data", chunk => { log += chunk; });
  child.stderr.on("data", chunk => { log += chunk; });
  const code = await new Promise<number | null>(done => child.on("close", done));
  fake.close();
  const line = JSON.parse(readFileSync(out, "utf8").trim().split("\n").at(-1)!);
  assert.equal(line.followUp.eyes.seen, false, log);
  assert.equal(line.checks["the follow-up got 👀 or its whole answer within 60 s"], true, log);
  assert.equal(line.checks["the follow-up kept 👀 until its work ended"], true, log);
  assert.equal(line.pass, true, log);
  assert.equal(code, 0, log);
});
