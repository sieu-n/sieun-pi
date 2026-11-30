/**
 * A new server's watch of a conversation reads it through the read tails the server before it saved: an idle conversation whose file is
 * hours old costs one one-entry newest read, and a file further behind than one catch-up read is read again from the newest. Until 11-30
 * a watch read the newest page whole whenever the file was over 10 minutes old, and the 06:14Z hand-over that day sent pi-host 370 such
 * reads, which held two page reads 3.9 and 4.4 s.
 * Run: cd apps/chat && node --import tsx --test --test-force-exit --test-isolation=none test/server/watch-tails.test.ts
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FixtureHost } from "../../server/host/fixture.ts";
import { conversationIdOf } from "../../server/threads.ts";
import { start, type Running } from "./helpers.ts";

type Read = { thread: string; limit?: number; before?: number; after?: number };
let host: FixtureHost;
let dataDir: string;
let reads: Read[] = [];
before(() => {
  dataDir = mkdtempSync(join(tmpdir(), "apps-chat-watch-tails-"));
  host = new FixtureHost();
  const entries = host.entries.bind(host);
  host.entries = async (thread, opts) => {
    reads.push({ thread, limit: opts.limit, before: opts.before, after: opts.after });
    return entries(thread, opts);
  };
});
after(() => rmSync(dataDir, { recursive: true, force: true }));

type Thread = ReturnType<FixtureHost["addThread"]>;
let at = 1000;
function turn(thread: Thread, steps: number, label: string): void {
  host.append(thread, 1, { kind: "pi.user", model: [{ role: "user", content: `ask ${label}`, timestamp: at++ }] } as never);
  for (let step = 0; step < steps; step++) {
    host.append(thread, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: `c${label}.${step}`, name: "bash", arguments: { command: `echo ${step}` } }], provider: "p", model: "m", timestamp: at++ }] } as never);
    host.append(thread, 1, { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: `c${label}.${step}`, toolName: "bash", content: [{ type: "text", text: `${step}` }], timestamp: at++ }] } as never);
  }
  host.append(thread, 1, { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text: `done ${label}` }], provider: "p", model: "m", timestamp: at++ }] } as never);
}

/** Watches the conversation on `server` and ends the watch; the server's read tails are saved to their files at once. */
async function watchOnce(server: Running, thread: Thread): Promise<void> {
  const id = conversationIdOf(thread.row.id, 1);
  await server.app.threads.watch(id);
  await server.app.threads.unwatch(id);
  await (server.app.threads as unknown as { tails: { save(): Promise<void> } }).tails.save();
}

/** Sets every saved tail file's time `ms` back, as if no server had written or used it since. */
function age(ms: number): void {
  const dir = join(dataDir, "cache", "tails");
  const then = (Date.now() - ms) / 1000;
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), then, then);
}

/** Reads the thread's newest page on `server`; the server's read tails are saved to their files at once. */
async function readOnce(server: Running, thread: Thread): Promise<void> {
  await server.get(`/api/c/${thread.row.id}/items`);
  await (server.app.threads as unknown as { tails: { save(): Promise<void> } }).tails.save();
}

/** The reads a new server on the same data dir makes for the thread's watch or page read, after the server before it made the same. */
async function nextServerReads(thread: Thread, between: () => void, how = watchOnce): Promise<Read[]> {
  const old = await start({ dataDir, host });
  await how(old, thread);
  await old.close();
  between();
  const next = await start({ dataDir, host });
  try {
    reads = [];
    await how(next, thread);
    return reads.filter(r => r.thread === thread.row.id);
  } finally {
    await next.close();
  }
}

test("a watch of an idle conversation whose saved tail is an hour old reads only its first and newest entries", async () => {
  const thread = host.addThread({ name: "idle", createdAt: 1 });
  turn(thread, 3, "a");
  turn(thread, 80, "b");
  const got = await nextServerReads(thread, () => age(3_600_000));
  assert.deepEqual(got.map(r => ({ limit: r.limit, after: r.after })), [{ limit: 1, after: 0 }, { limit: 1, after: undefined }]);
});

test("a saved tail more than one catch-up read behind is read again from the newest", async () => {
  const thread = host.addThread({ name: "busy", createdAt: 1 });
  turn(thread, 3, "a");
  const got = await nextServerReads(thread, () => turn(thread, 120, "b"), readOnce);
  assert.ok(!got.some(r => r.after !== undefined && r.limit === 100), `no catch-up read after the saved newest: ${JSON.stringify(got)}`);
  assert.ok(got.some(r => (r.limit ?? 0) > 1), "the newest page is read again");
});

test("a read that uses a held tail keeps its file from the sweep", async () => {
  const thread = host.addThread({ name: "kept", createdAt: 1 });
  turn(thread, 3, "a");
  const file = join(dataDir, "cache", "tails", `${encodeURIComponent(thread.row.id)}%3A1.json`);
  const server = await start({ dataDir, host });
  try {
    await readOnce(server, thread);
    age(20 * 3_600_000);
    await readOnce(server, thread);
    assert.ok(Date.now() - statSync(file).mtimeMs < 60_000, "the file's time moved to the read");
  } finally {
    await server.close();
  }
});
