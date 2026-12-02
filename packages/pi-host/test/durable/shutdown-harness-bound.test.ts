/**
 * A pi-host shutdown waits at most SHUTDOWN_HARNESS_MS for each thread's Harness close, whose join waits for every task invocation to end on its
 * abort. On 12-02 at 08:10:26Z one close of thread 36846f8e passed pi-host's 30 s bound and the stop exited 1; in the 9 stops before it no
 * thread's close took over 1 s.
 * 1. A thread whose model call ignores its abort still closes inside about 5 s, and the line names the task that ran.
 * 2. The next pi-host runs the cut turn again and answers it.
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, type AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-shutdown-bound-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Model calls that never answer and never look at their abort signal, until `release`, and plain answers once `stuck` is off. */
const model = { stuck: true, calls: 0, waiting: [] as ((message: AssistantMessage) => void)[] };
const release = () => { for (const resolve of model.waiting.splice(0)) resolve(fauxAssistantMessage("late")); };
after(release);

function host(lines: string[]): DurableThreads {
  return new DurableThreads({
    dir,
    models: () => {
      const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
      faux.setResponses(Array.from({ length: 20 }, () => () => {
        model.calls++;
        return model.stuck ? new Promise<AssistantMessage>(resolve => model.waiting.push(resolve)) : fauxAssistantMessage("OK");
      }));
      const models = createModels();
      models.setProvider(faux.provider);
      return models;
    },
    defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: dir, primeRoots: null, log: line => lines.push(line),
  });
}

test("a shutdown closes a thread whose model call ignores its abort inside about 5 s, and the next start answers the turn", { timeout: 120_000 }, async () => {
  const lines: string[] = [];
  const first = host(lines);
  const { id } = await first.create({ name: "stuck call" });
  const { submission } = await first.submit(id, { text: "Reply with OK." });
  for (const deadline = Date.now() + 10_000; model.calls === 0;) {
    assert.ok(Date.now() < deadline, "the model call started");
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const started = Date.now();
  const bound = new Promise<"hung">(resolve => setTimeout(() => resolve("hung"), 20_000).unref());
  const ended = await Promise.race([first.shutdown().then(() => "closed" as const), bound]);
  const ms = Date.now() - started;
  process.stdout.write(`# shutdown ${ended} after ${ms} ms\n`);
  assert.equal(ended, "closed", "the shutdown ends while the model call still ignores its abort");
  assert.ok(ms < 8_000, `the shutdown ends inside about 5 s, took ${ms} ms`);
  const line = lines.find(text => text.includes("harness close passed"));
  assert.ok(line, `a line says the close passed its bound: ${lines.join(" | ")}`);
  process.stdout.write(`# ${line}\n`);
  assert.match(line, /pi\.generation/, "the line names the task that still ran");

  model.stuck = false;
  const second = host(lines);
  try {
    assert.deepEqual(await second.start(), [id], "the next start reopens the thread with the cut turn");
    assert.equal((await second.wait(id, submission)).status, "done");
    const texts = JSON.stringify((await second.entries(id, { limit: 20 })).entries);
    assert.match(texts, /"text":"OK"/, "the cut turn is answered after the restart");
  } finally {
    await second.shutdown();
  }
});
