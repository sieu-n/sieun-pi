/**
 * A sleeping thread's row says when its own turn waits for a model account (`account-wait.ts`), so the chat server reads it with the thread
 * list from every box. Until 12-01 the chat server read the thread files itself, and a Mac thread's file is not on its box: a Mac test
 * agent's DM at 18:43 KST on 12-01 slept on pi-pool's slot and its page said nothing of it.
 * 1. A file says the root turn waits while a foreground task of it that is not over sleeps on `pi-pool-slot`, since that task's start: a
 *    place in the turn queue, a retry's backoff, a finished task and a job's wait are none, and a file that cannot be read is no answer.
 * 2. A real thread whose generation sleeps on the slot lists with `accountWaitSince` in `info`, `list` and `listSince`, and without it once
 *    the request goes out.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none test/durable/account-wait.test.ts
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessage, type DeferredHandle } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { durableSettings, SLOT_HANDLE_ID, SLOT_OPEN_TEXT } from "@sieun-pi/pi-pool/durable";
import { accountWaitIn } from "../../src/durable/account-wait.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-host-account-wait-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const SINCE = Date.parse("2026-11-29T20:08:00Z");
type Task = { conversation?: number; status?: string; background?: boolean; handle?: string; phase?: string };

/** A thread file with pi-durable's tasks table and `tasks` in it, each a generation task as pi-host writes one (read from live files on 11-30). */
function threadFile(name: string, tasks: readonly Task[]): string {
  const file = join(scratch, `${name}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER, kind TEXT, status TEXT, abort_requested INTEGER, background INTEGER, record TEXT)");
  const add = db.prepare("INSERT INTO tasks (conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, 0, ?, ?)");
  for (const task of tasks) {
    const status = task.status ?? "sleeping";
    const handle = task.handle === undefined ? {} : { handle: { provider: "anthropic", id: task.handle, pollAfterMs: 30_000, data: { message: "waiting for an account slot" } } };
    add.run(task.conversation ?? 1, '"pi.generation"', status, task.background ? 1 : 0, JSON.stringify({
      kind: "pi.generation", background: task.background ?? false, state: { status, checkpoint: { phase: task.phase ?? "poll", attempt: 1, ...handle } }, startedAt: SINCE,
    }));
  }
  db.close();
  return file;
}

test("a turn asleep on pi-pool's account slot waits since its task started, also in the moment it asks the pool again", () => {
  assert.deepEqual(accountWaitIn(threadFile("asleep", [{ handle: SLOT_HANDLE_ID }])), { for: "account", since: SINCE });
  assert.deepEqual(accountWaitIn(threadFile("asking", [{ handle: SLOT_HANDLE_ID, status: "running" }])), { for: "account", since: SINCE });
});

test("a place in the turn queue, a retry's backoff, a model call, a finished wait and a job's wait are no account wait", () => {
  const files = {
    queued: threadFile("queued", [{ handle: "pi-pool-turn" }]),
    retrying: threadFile("retrying", [{ phase: "retry" }]),
    working: threadFile("working", [{ phase: "request", status: "running" }]),
    done: threadFile("done", [{ handle: SLOT_HANDLE_ID, status: "completed" }]),
    idle: threadFile("idle", []),
    job: threadFile("job", [{ handle: SLOT_HANDLE_ID, conversation: 14 }, { handle: SLOT_HANDLE_ID, background: true }]),
  };
  for (const [name, file] of Object.entries(files)) assert.equal(accountWaitIn(file), null, name);
});

test("a file that does not exist reads as no wait, and one that cannot be read is no answer", () => {
  assert.equal(accountWaitIn(join(scratch, "gone.sqlite")), null);
  writeFileSync(join(scratch, "broken.sqlite"), "not a database");
  assert.equal(accountWaitIn(join(scratch, "broken.sqlite")), undefined);
});

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  // 10 s for a step that takes a few ms on a quiet box: the box ran pi-host tests at load 700 on 11-30.
  for (let i = 0; i < 400; i++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${what}`);
}

test("a thread whose turn sleeps on the account slot lists with its wait, and without it once the request goes out", async () => {
  let open = false;
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  let over = false;
  const handle = (model: { provider: string; id: string; api: string }): DeferredHandle =>
    // 100 ms between asks, for pi-pool's 30 s (WAIT_ASK_MS).
    ({ provider: model.provider, modelId: model.id, api: model.api, id: SLOT_HANDLE_ID, pollAfterMs: 100, data: { session: "s", retryAt: 0, message: "waiting for an account" } }) as DeferredHandle;
  const threads = new DurableThreads({
    dir: join(scratch, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, primeRoots: null,
    models: () => {
      const models = createModels();
      const faux = fauxProvider({ provider: "anthropic", models: [{ id: MODEL.modelId }] });
      faux.setResponses([
        // No account: the answer pool-provider.ts `slotWait` gives.
        (_context, _options, _state, model) => fauxAssistantMessage([], { stopReason: "deferred", deferred: handle(model) }),
        // The retry after the slot opened, held open until the test has read the row.
        async () => { await answered; return fauxAssistantMessage("done"); },
      ]);
      models.setProvider({
        ...faux.provider,
        // pool-provider.ts `fetchDeferred`: still no account answers the wait again, an open slot answers a retryable error.
        fetchDeferred: model => {
          const out = createAssistantMessageEventStream();
          const final: AssistantMessage = open || over
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: SLOT_OPEN_TEXT })
            : fauxAssistantMessage([], { stopReason: "deferred", deferred: handle(model) });
          queueMicrotask(() => {
            out.push({ type: "start", partial: { ...final, content: [] } });
            if (final.stopReason === "error") out.push({ type: "error", reason: "error", error: final });
            else out.push({ type: "done", reason: "deferred" as "stop", message: final });
            out.end(final);
          });
          return out;
        },
      });
      return models;
    },
    settings: () => ({ ...durableSettings({ baseDelayMs: 5, maxAgentDelayMs: 20 }), stream: {} }),
  });
  try {
    const thread = await threads.create({ name: "p487 image walk" });
    const cursor = threads.listSince(undefined).cursor;
    const sent = Date.now();
    await threads.submit(thread.id, { text: "Look at this picture." });
    const since = await until(() => threads.info(thread.id).accountWaitSince, "the row names the account wait");
    assert.ok(since >= sent - 1000 && since <= Date.now(), `since is the generation's start: ${since} after the send at ${sent}`);
    assert.equal(threads.info(thread.id).status, "sleeping");
    assert.deepEqual(threads.list().find(row => row.id === thread.id)?.accountWaitSince, since, "a full list carries it");
    assert.deepEqual(threads.listSince(cursor).threads.find(row => row.id === thread.id)?.accountWaitSince, since, "and so does the next changed-rows read");

    open = true;
    await until(() => (threads.info(thread.id).status === "running" ? true : undefined), "the request after the slot opened");
    assert.equal(threads.info(thread.id).accountWaitSince, undefined, "a model call in flight waits for no account");
    release();
    await until(() => (threads.info(thread.id).status === "idle" ? true : undefined), "the run ends");
    assert.equal(threads.list().find(row => row.id === thread.id)?.accountWaitSince, undefined);
  } finally {
    over = true;
    release();
    await threads.shutdown();
  }
});
