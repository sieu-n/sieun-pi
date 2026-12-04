/**
 * A thread whose run waits for a model account reads sleeping for the whole wait, also in the moments its generation asks pi-pool again
 * (`pool-wait.ts`). Before, each ask read running: on 11-30 a job read Working on sw factory 990 times in 952 s for an ask that made no
 * model call. The row keeps `wake_active` during the ask, which is what reopens the file after a crash.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall, type AssistantMessage, type DeferredHandle, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { durableSettings, SLOT_HANDLE_ID, SLOT_OPEN_TEXT, TURN_HANDLE_ID } from "@sieun-pi/pi-pool/durable";
import { childWakes } from "../../src/durable/children.ts";
import { LiveTasks, poolWaitOf, readsWakes, waitsForPool, type LiveTask } from "../../src/durable/pool-wait.ts";
import { DurableThreads, type DurableEvent } from "../../src/durable/threads.ts";
import { MODEL, textOf } from "./crash-scenario.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-host-pool-wait-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A promise the test settles by hand, to hold an ask or a model call open while it reads the thread. */
function gate<T = void>(): { promise: Promise<T>; open: (value: T) => void } {
  let open!: (value: T) => void;
  const promise = new Promise<T>(resolve => { open = resolve; });
  return { promise, open };
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
  // 10 s for a step that takes a few ms on a quiet box: the box ran these at load 700 on 11-30.
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${what}`);
}

const generation = (id: number, status: string, checkpoint: unknown): LiveTask => ({ id, kind: "pi.generation", state: { status, checkpoint } });
const slot = { phase: "poll", handle: { id: SLOT_HANDLE_ID } };

test("only a generation that polls a pi-pool handle waits for the pool", () => {
  assert.equal(waitsForPool(generation(1, "sleeping", slot)), true);
  assert.equal(waitsForPool(generation(1, "running", slot)), true, "the ask itself");
  assert.equal(waitsForPool(generation(1, "running", { phase: "poll", handle: { id: TURN_HANDLE_ID } })), true, "a place in the turn queue");
  assert.equal(waitsForPool(generation(1, "running", { phase: "poll", handle: { id: "resp_01" } })), false, "a provider's own deferred answer");
  assert.equal(waitsForPool(generation(1, "running", { phase: "request" })), false);
  assert.equal(waitsForPool({ id: 1, kind: "rlm.deliver", state: { status: "running", checkpoint: slot } }), false);
});

test("only a delivery held for a wake that has slept once reads wakes", () => {
  const deliver = (status: string, checkpoint: unknown): LiveTask => ({ id: 7, kind: "rlm.deliver", state: { status, checkpoint } });
  assert.equal(readsWakes(deliver("sleeping", { phase: "hold", child: 2, polled: true })), true);
  assert.equal(readsWakes(deliver("running", { phase: "hold", child: 2, polled: true })), true, "the read itself");
  assert.equal(readsWakes(deliver("running", { phase: "hold", child: 2 })), false, "a hold that still waits for its child's run and handles");
  assert.equal(readsWakes(deliver("running", { phase: "deliver" })), false, "the child's run");
  assert.equal(readsWakes(deliver("running", { phase: "report", child: 2 })), false, "the notice to the parent");
  assert.equal(readsWakes(generation(7, "running", { phase: "hold", polled: true })), false);
  const live = new LiveTasks();
  live.note(deliver("running", { phase: "hold", child: 2, polled: true }));
  assert.equal(live.onlyWaits, true, "a wake read alone is no run");
  live.note(deliver("running", { phase: "report", child: 2 }));
  assert.equal(live.onlyWaits, false, "the wake went out and the delivery reports");
});

test("a waiting generation gives its conversation's pool wait as the parent's rlm.list_subagents shows it (p574)", () => {
  const at = (id: number, conversationId: number, status: string, checkpoint: unknown, startedAt = 1_000): LiveTask => ({ ...generation(id, status, checkpoint), conversationId, startedAt });
  const slotAt = { phase: "poll", handle: { id: SLOT_HANDLE_ID, data: { retryAt: 1_796_411_000.5 } } };
  const turn = { phase: "poll", handle: { id: TURN_HANDLE_ID, data: { askedAt: 9_000, position: 3, total: 7 } } };
  assert.deepEqual(poolWaitOf(at(1, 5, "sleeping", slotAt)), { waitingFor: "a pi-pool account slot", since: 1_000, resumeAt: 1_796_411_000_500 });
  assert.deepEqual(poolWaitOf(at(1, 5, "sleeping", turn)), { waitingFor: "its turn in pi-pool's queue, place 3 of 7", since: 1_000 }, "the turn queue names no time, and since is not the last ask");
  assert.deepEqual(poolWaitOf(at(1, 5, "sleeping", { phase: "poll", handle: { id: TURN_HANDLE_ID, data: { position: null, total: null } } })), { waitingFor: "its turn in pi-pool's queue", since: 1_000 });
  assert.equal(poolWaitOf(at(1, 5, "running", { phase: "request" })), undefined);
  const live = new LiveTasks();
  live.note(at(20, 5, "sleeping", turn, 2_000));
  live.note(at(21, 6, "sleeping", slotAt));
  assert.equal(live.waitOf(5)?.since, 2_000);
  assert.equal(live.waitOf(6)?.resumeAt, 1_796_411_000_500);
  assert.equal(live.waitOf(7), undefined);
  live.note(at(20, 5, "running", { phase: "request" }, 2_000));
  assert.equal(live.waitOf(5), undefined, "the slot opened");
  live.note(at(21, 6, "terminal", slotAt));
  assert.equal(live.waitOf(6), undefined, "the generation ended");
});

test("a file's tasks read as only a pool wait until another task runs, and again once that task is over", () => {
  const live = new LiveTasks();
  assert.equal(live.onlyWaits, false, "an idle file waits for nothing");
  live.note(generation(12, "sleeping", slot));
  assert.equal(live.onlyWaits, true);
  live.note(generation(12, "running", slot));
  assert.equal(live.onlyWaits, true, "the ask");
  live.note({ id: 13, kind: "rlm.deliver", state: { status: "sleeping", checkpoint: { phase: "hold" } } });
  assert.equal(live.onlyWaits, true, "a task that sleeps runs nothing");
  live.note({ id: 13, kind: "rlm.deliver", state: { status: "running", checkpoint: { phase: "hold" } } });
  assert.equal(live.onlyWaits, false, "another task runs");
  live.note({ id: 13, kind: "rlm.deliver", state: { status: "terminal" } });
  assert.equal(live.onlyWaits, true);
  live.note(generation(12, "running", { phase: "prepare" }));
  assert.equal(live.onlyWaits, false, "the slot opened and the generation sends its request");
  live.note(generation(12, "terminal", undefined));
  assert.equal(live.onlyWaits, false);
});

test("a thread that waits for an account reads sleeping while its generation asks pi-pool again, and running once the request goes out", async () => {
  /** Each ask's hold: the test answers "wait" or "open" once it has read the thread. */
  const asks: { answer: (kind: "wait" | "open") => void }[] = [];
  const request = gate();
  let requests = 0;
  /** Set at the test's end, so an assertion that failed leaves no ask held: `shutdown` waits for a held ask to answer. */
  let over = false;
  const handle = (model: { provider: string; id: string; api: string }): DeferredHandle =>
    // 150 ms between asks, for pi-pool's 30 s (WAIT_ASK_MS): long enough to read the thread between two asks.
    ({ provider: model.provider, modelId: model.id, api: model.api, id: SLOT_HANDLE_ID, pollAfterMs: 150, data: { session: "s", retryAt: 0, message: "waiting for an account" } }) as DeferredHandle;
  const threads = new DurableThreads({
    dir: join(scratch, "durable"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, primeRoots: null,
    models: () => {
      const models = createModels();
      const faux = fauxProvider({ provider: "anthropic", models: [{ id: MODEL.modelId }] });
      faux.setResponses([
        // No account: the answer pool-provider.ts `slotWait` gives.
        (_context, _options, _state, model) => fauxAssistantMessage([], { stopReason: "deferred", deferred: handle(model) }),
        // The retry after the slot opened: a model call the test holds open.
        async () => { requests++; await request.promise; return fauxAssistantMessage("done"); },
      ]);
      models.setProvider({
        ...faux.provider,
        // pool-provider.ts `fetchDeferred`: still no account answers the wait again, an open slot answers a retryable error.
        fetchDeferred: model => {
          const out = createAssistantMessageEventStream();
          const held = gate<"wait" | "open">();
          asks.push({ answer: held.open });
          if (over) held.open("wait");
          void held.promise.then(kind => {
            const final: AssistantMessage = kind === "wait"
              ? fauxAssistantMessage([], { stopReason: "deferred", deferred: handle(model) })
              : fauxAssistantMessage([], { stopReason: "error", errorMessage: SLOT_OPEN_TEXT });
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
    // The faux provider would wrap each answer in a deferred handle of its own when asked to; the wait here is the scripted answer.
    settings: () => ({ ...durableSettings({ baseDelayMs: 5, maxAgentDelayMs: 20 }), stream: {} }),
  });
  try {
    const thread = await threads.create({ name: "Area review duty" });
    await threads.submit(thread.id, { text: "Review the area." });

    // The first ask is in flight and held.
    await until(() => (asks.length === 1 ? true : undefined), "the generation asks pi-pool again");
    const asking = threads.info(thread.id);
    assert.equal(asking.wakeActive, true, "the row keeps wake_active for the ask, which reopens the file after a crash");
    assert.equal(asking.status, "sleeping", "the thread reads sleeping while it asks");
    assert.equal(threads.list().find(row => row.id === thread.id)?.status, "sleeping", "and so does its row in the list");

    // A page that watches it from here gets no running status through a whole ask, the sleep after it and the next ask.
    const statuses: string[] = [];
    const stop = await threads.watch(thread.id, {}, (event: DurableEvent) => { if (event.type === "status") statuses.push(event.status); });

    // Another task of the file starts while the ask is in flight, as a delivery to a job does. The row does not change, since it holds
    // wake_active already, so the list read and the watcher learn the new status from `noteWaits` alone.
    const open = await (threads as unknown as { thread(id: string): Promise<{ live: LiveTasks }> }).thread(thread.id);
    const note = (status: string) => {
      open.live.note({ id: 9_999, kind: "rlm.deliver", state: { status, checkpoint: { phase: "hold" } } });
      (threads as unknown as { noteWaits(open: unknown): void }).noteWaits(open);
    };
    let mark = threads.listSince(undefined).cursor;
    note("running");
    assert.equal(threads.info(thread.id).status, "running", "work beside the ask reads running");
    assert.equal(threads.listSince(mark).threads.find(row => row.id === thread.id)?.status, "running", "the next list read names the row");
    assert.equal(statuses.at(-1), "running", `the watcher hears it: ${statuses.join(", ")}`);
    mark = threads.listSince(undefined).cursor;
    note("terminal");
    assert.equal(threads.listSince(mark).threads.find(row => row.id === thread.id)?.status, "sleeping", "and names it again once that task is over");
    assert.equal(statuses.at(-1), "sleeping");
    statuses.length = 0;

    asks[0]!.answer("wait");
    await until(() => (asks.length === 2 ? true : undefined), "the second ask");
    assert.equal(threads.info(thread.id).status, "sleeping");
    assert.deepEqual([...new Set(statuses)], ["sleeping"], `the watcher's statuses: ${statuses.join(", ")}`);

    // The slot opens: the generation retries and sends its request, and the thread reads running while the model answers.
    const cursor = threads.listSince(undefined).cursor;
    asks[1]!.answer("open");
    await until(() => (requests === 1 ? true : undefined), "the request after the slot opened");
    assert.equal(threads.info(thread.id).status, "running", "a model call in flight reads running");
    assert.equal(threads.listSince(cursor).threads.find(row => row.id === thread.id)?.status, "running", "and the list read after the ask names the row");
    assert.ok(statuses.includes("running"), `the watcher hears it: ${statuses.join(", ")}`);

    request.open();
    await until(() => (threads.info(thread.id).status === "idle" ? true : undefined), "the run ends");
    await stop();
  } finally {
    over = true;
    for (const ask of asks) ask.answer("wait");
    request.open();
    await threads.shutdown();
  }
});

test("after a restart a thread that waits for an account reads sleeping while its file opens and its first ask runs", async () => {
  const dir = join(scratch, "restart");
  let asks = 0;
  const held = gate();
  const options = (hold: boolean) => ({
    dir, defaultModel: MODEL, defaultThinkingLevel: "off" as const, defaultCwd: scratch, primeRoots: null,
    models: () => {
      const models = createModels();
      const faux = fauxProvider({ provider: "anthropic", models: [{ id: MODEL.modelId }] });
      const wait = (model: { provider: string; id: string; api: string }) => fauxAssistantMessage([], {
        stopReason: "deferred",
        // The first process sleeps 150 ms on its wait, so the second finds the sleep due when it starts.
        deferred: { provider: model.provider, modelId: model.id, api: model.api, id: SLOT_HANDLE_ID, pollAfterMs: hold ? 60_000 : 150, data: {} } as DeferredHandle,
      });
      faux.setResponses([(_context, _options, _state, model) => wait(model)]);
      models.setProvider({
        ...faux.provider,
        fetchDeferred: model => {
          const out = createAssistantMessageEventStream();
          asks++;
          void (hold ? held.promise : Promise.resolve()).then(() => {
            const final = wait(model);
            out.push({ type: "start", partial: { ...final, content: [] } });
            out.push({ type: "done", reason: "deferred" as "stop", message: final });
            out.end(final);
          });
          return out;
        },
      });
      return models;
    },
    settings: () => ({ ...durableSettings({ baseDelayMs: 5, maxAgentDelayMs: 20 }), stream: {} }),
  });
  const first = new DurableThreads(options(false));
  let id: string;
  try {
    const thread = await first.create({ name: "Prod MCP works duty" });
    id = thread.id;
    await first.submit(id, { text: "Check prod MCP." });
    await until(() => (first.info(id).status === "sleeping" && !first.info(id).wakeActive ? true : undefined), "the run sleeps on its wait");
  } finally {
    await first.shutdown();
  }
  // The sleep is due by the time the second process reads the index.
  await new Promise(resolve => setTimeout(resolve, 200));
  const before = asks;
  const second = new DurableThreads(options(true));
  try {
    const seen = new Set<string>();
    const started = second.start();
    // Every status the row shows from the start through the open to the held ask.
    await until(() => {
      seen.add(second.info(id).status);
      return asks > before ? true : undefined;
    }, "the reopened file asks pi-pool again");
    seen.add(second.info(id).status);
    assert.equal(second.info(id).wakeActive, true, "the ask is in flight");
    assert.deepEqual([...seen], ["sleeping"], `the row's statuses: ${[...seen].join(", ")}`);
    held.open();
    await started;
  } finally {
    held.open();
    await second.shutdown();
  }
});

test("a thread whose delivery is held for a child's board.wake reads sleeping while the delivery reads the wakes again", async () => {
  /** Each read of the child's pending wakes, held until the test answers whether a wake is still pending. */
  const reads: { answer: (pending: boolean) => void }[] = [];
  let over = false;
  // 150 ms between wake reads, for children.ts `wakePollMs`'s 30 s: long enough to read the thread between two reads.
  const poll = process.env.PI_HOST_WAKE_POLL_MS;
  process.env.PI_HOST_WAKE_POLL_MS = "150";
  const lastUser = (messages: readonly Message[]) => textOf(([...messages].reverse().find(m => m.role === "user")?.content ?? "") as never);
  const threads = new DurableThreads({
    dir: join(scratch, "held"), defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: scratch, primeRoots: null,
    models: () => {
      const models = createModels();
      const faux = fauxProvider({ provider: "anthropic", models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 20 }, () => (context: { messages: Message[] }) => {
        if (lastUser(context.messages) === "child task") return fauxAssistantMessage("child answer");
        if (lastUser(context.messages) === "delegate" && context.messages.at(-1)?.role !== "toolResult") {
          return fauxAssistantMessage([fauxToolCall("subagent", { task: "child task" })], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("ok");
      }));
      models.setProvider(faux.provider);
      return models;
    },
  });
  let id: string | undefined;
  try {
    const thread = await threads.create({ name: "CRM developer VP" });
    id = thread.id;
    // What rlm.ts `wakePending` answers for a kernel thread: whether the child has a board.wake that has not gone out.
    childWakes.set(thread.id, () => {
      const held = gate<boolean>();
      reads.push({ answer: held.open });
      if (over) held.open(false);
      return held.promise;
    });
    const { submission } = await threads.submit(thread.id, { text: "delegate" });
    assert.equal((await threads.wait(thread.id, submission)).status, "done");

    // The child's run is over and its delivery reads the wakes for the first time: one is pending, so the delivery sleeps.
    await until(() => (reads.length === 1 ? true : undefined), "the delivery's first wake read");
    reads[0]!.answer(true);

    // The second read is in flight and held. Nothing else in the file runs.
    await until(() => (reads.length === 2 ? true : undefined), "the delivery reads the wakes again");
    const reading = threads.info(thread.id);
    assert.equal(reading.wakeActive, true, "the row keeps wake_active for the read");
    assert.equal(reading.status, "sleeping", "the thread reads sleeping while its delivery reads the wakes");
    assert.equal(threads.list().find(row => row.id === thread.id)?.status, "sleeping", "and so does its row in the list");

    // A page that watches it gets no running status through the read, the sleep after it and the next read.
    const statuses: string[] = [];
    const stop = await threads.watch(thread.id, {}, (event: DurableEvent) => { if (event.type === "status") statuses.push(event.status); });
    reads[1]!.answer(true);
    await until(() => (reads.length === 3 ? true : undefined), "the third wake read");
    assert.equal(threads.info(thread.id).status, "sleeping");
    assert.deepEqual([...new Set(statuses)], ["sleeping"], `the watcher's statuses: ${statuses.join(", ")}`);

    // The wake went out: the delivery reports, the parent runs on the child's answer, and that run reads running.
    reads[2]!.answer(false);
    await until(() => (statuses.includes("running") ? true : undefined), "the parent's run on the child's answer");
    await until(() => (threads.info(thread.id).status === "idle" ? true : undefined), "the parent's run ends");
    await stop();
  } finally {
    over = true;
    for (const read of reads) read.answer(false);
    if (id) childWakes.delete(id);
    if (poll === undefined) delete process.env.PI_HOST_WAKE_POLL_MS;
    else process.env.PI_HOST_WAKE_POLL_MS = poll;
    await threads.shutdown();
  }
});
