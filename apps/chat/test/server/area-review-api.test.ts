/**
 * A test agent's Area review reads the chat through this server, and opens no chat.sqlite (scripts/duties/area-input.ts). Its fence shows
 * no ~/.pi/agent/chat (pi-host fence.ts `AGENT_TREES`), where chat.sqlite held a Langfuse secret key in a post on 12-03.
 * 1. GET /api/agents/:id/area-input answers the agent's record and its rooms' posts, to its own fenced calls and to no other test agent's.
 * 2. The helper, run in a test agent's fence with the words the chat server puts after it (boards.ts `helperReads`), writes its review
 *    from the API: the owner's post in its DM is in it.
 */
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import type { AgentSummary } from "../../web/src/lib/api/types.ts";
import { AREA_REVIEW_FILES, helperReads } from "../../server/boards.ts";
import { FENCE_AGENT_HEADER } from "../../server/fence-guard.ts";
import { fenceCommand, fenceKeep, fenceOf, secretsReady } from "../../../../packages/pi-host/src/durable/fence.ts";
import { start, until, type Running } from "./helpers.ts";

type Made = AgentSummary & { thread: string; room: string };

const linux = process.platform === "linux" && existsSync("/usr/bin/bwrap");
const app = resolve(import.meta.dirname, "../..");
const dir = mkdtempSync(join(tmpdir(), "area-review-api-"));

describe("a test agent's Area review reads the chat through the API", () => {
  let s: Running;
  let made: Made;
  let other: Made;

  before(async () => {
    s = await start({ wordMs: 0 });
    made = (await s.send<Made>("POST", "/api/agents", { name: "area api walk", test: true })).body;
    other = (await s.send<Made>("POST", "/api/agents", { name: "area api other walk", test: true })).body;
    await s.send("POST", `/api/c/${made.room}/send`, { text: "quokka area review post", requestId: "area-api-1" });
    await until(async () => s.app.agentStore.postsOf(made.room as never).some(post => post.text?.includes("quokka")), Boolean);
  });
  after(async () => {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the route answers the agent's record and posts, to its own fenced calls alone", async () => {
    const own = await fetch(`${s.base}/api/agents/${made.id}/area-input`, { headers: { [FENCE_AGENT_HEADER]: made.id } });
    assert.equal(own.status, 200);
    const input = await own.json() as { agent: { id: string }; posts: { text?: string; room: string }[] };
    assert.equal(input.agent.id, made.id);
    assert.ok(input.posts.some(post => post.room === made.room && post.text?.includes("quokka")), JSON.stringify(input.posts));
    const others = await fetch(`${s.base}/api/agents/${made.id}/area-input`, { headers: { [FENCE_AGENT_HEADER]: other.id } });
    assert.notEqual(others.status, 200);
  });

  test("the helper in a test agent's fence writes its review from the API and opens no chat.sqlite", { skip: !linux && "bwrap runs on Linux only" }, async () => {
    await secretsReady();
    fenceKeep(AREA_REVIEW_FILES.map(file => join(app, file)));
    const home = mkdtempSync(join(dir, "home-"));
    const out = mkdtempSync(join(dir, "duties-"));
    const fence = fenceOf({ agent: made.id, dir: mkdtempSync(join(dir, "agent-")) }, { cwd: home, sessionDir: out });
    const argv = [...fenceCommand(fence), ...helperReads(s.base)];
    const env: NodeJS.ProcessEnv = { ...process.env, OUTPUT_FILE: join(out, "review.json") };
    delete env.NODE_OPTIONS;
    delete env.APPS_CHAT_DATA_DIR;
    // Spawned without blocking, since the chat server it reads runs in this process.
    const run = await promisify(execFile)(argv[0]!, [...argv.slice(1), process.execPath, join(app, "scripts/duties/area-review.ts"), "--agent", made.id],
      { cwd: home, env, encoding: "utf8", timeout: 120_000 }).then(() => undefined, (error: Error & { stderr?: string }) => error.stderr || error.message);
    assert.equal(run, undefined, run);
    const review = JSON.parse(readFileSync(join(out, "review.json"), "utf8")) as { flagged: { kind: string; excerpt: string }[] };
    assert.ok(review.flagged.some(flag => flag.kind === "area_review"), JSON.stringify(review.flagged));
  });
});
