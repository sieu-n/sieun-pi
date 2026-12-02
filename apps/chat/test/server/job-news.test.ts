/**
 * The "Last run had news for you" light of scripts/duties/job-news.ts, read against a fake chat server.
 * Run: cd apps/chat && node --test --test-force-exit --test-isolation=none test/server/job-news.test.ts
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { newsLight, newsOf, readJob } from "../../scripts/duties/job-news.ts";

const turn = (at: number, sent?: string[], live = false) => ({ kind: "turn", at, live, ...(sent ? { sent } : {}) });

test("newsOf counts the passed-on sends of finished turns from the run on", () => {
  const items = [turn(5, ["before the run"]), { kind: "message", at: 10 }, turn(11), turn(12, ["Nothing to report."]), turn(13, ["box came up 2 h ago"]), turn(14, ["still typing"], true)];
  assert.deepEqual(newsOf(items, 10), ["box came up 2 h ago"]);
});

test("the light is green only for an ended job that sent nothing", () => {
  const read = (status: string, sends: string[]) => newsLight({ kind: "read", at: 1, job: "j", status, sends });
  assert.deepEqual([read("idle", []).color, read("idle", []).value], ["green", "no"]);
  assert.deepEqual([read("idle", ["a", "b"]).color, read("idle", ["a", "b"]).value], ["amber", "yes, 2 messages"]);
  assert.equal(read("working", []).color, "amber");
  assert.equal(read("sleeping", []).color, "amber");
  assert.equal(read("failed", []).color, "red");
  assert.equal(newsLight({ kind: "no-run" }).color, "amber");
  assert.equal(newsLight({ kind: "no-job", at: 1 }).color, "amber");
  assert.equal(newsLight({ kind: "unread", at: 1, job: "j", reason: "x" }).color, "amber");
});

test("readJob reads the job's status and pages back through its items", async () => {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const body = url.pathname === "/api/c/j1" ? { summary: { status: "idle" } }
      : url.searchParams.get("before") === "o1" ? { items: [turn(20, ["first news"])] }
      : { items: [turn(30, ["second news"])], older: "o1" };
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const read = await readJob(base, { at: 10, trigger: "hand", ms: 0, lights: [], job: { id: "j1", name: "job" } });
    assert.deepEqual(read, { kind: "read", at: 10, job: "j1", status: "idle", sends: ["first news", "second news"] });
    const missing = await readJob("http://127.0.0.1:9", { at: 10, trigger: "hand", ms: 0, lights: [], job: { id: "j1", name: "job" } });
    assert.equal(missing.kind, "unread");
  } finally {
    server.close();
  }
});
