/**
 * A test agent's job end never deletes a real ~/scratch folder its records name (`fence-owned.ts`). Inside its fence ~/scratch is its own
 * folder, so its kernel's owner record names ~/scratch/<name> for a folder in <agent folder>/.scratch, while the end runs outside the fence:
 * 1. A real ~/scratch/<name> another job made after the test job began stays at the test agent's archive, and the record names the agent's
 *    own folder instead, which apps/chat's archive of a test agent deletes with the agent folder (agents.ts `dropTestFolder`).
 * 2. A real agent's record of the same kind still deletes its tree, as before.
 */
import { strict as assert } from "node:assert";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { testPython } from "@sieun-pi/pi-rlm/test-helpers";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { DurableThreads } from "../../src/durable/threads.ts";
import { MODEL } from "./crash-scenario.ts";
import { PLATFORM } from "./platform-fixture.ts";
import { rlmOptions } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-fence-owned-"));
const home = join(dir, "home");
const scratch = join(home, "scratch");
process.env.HOME = home;
mkdirSync(scratch, { recursive: true });
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), join(dir, "agent"), { recursive: true });
process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
process.env.PRIME_AGENT_CODING_AGENT_DIR = join(dir, "agent");
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

let rlm: DurableRlm;
before(async () => {
  await testPython();
  rlm = await DurableRlm.load(rlmOptions(dir));
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

test("a test agent's archive keeps a real ~/scratch folder its record names, and a real agent's archive still deletes its tree", async () => {
  const faux = fauxProvider({ provider: MODEL.provider, models: [{ id: MODEL.modelId }], tokensPerSecond: 0 });
  const models = () => { const out = createModels(); out.setProvider(faux.provider); return out; };
  const threads = new DurableThreads({ platformAgent: async () => PLATFORM, dir: join(dir, "durable"), models, defaultModel: MODEL, defaultThinkingLevel: "off", defaultCwd: home, rlm });
  const walkDir = join(home, ".pi", "agent", "agents", "scratch-walk");
  const walk = await threads.create({ name: "test agent work" });
  const real = await threads.create({ name: "real agent work" });
  await threads.docPut(walk.id, "agent.ref", { agent: "ag_scratch-walk", dir: walkDir, role: "work", test: true });
  await threads.docPut(real.id, "agent.ref", { agent: "ag_real", dir: join(home, ".pi", "agent", "agents", "real"), role: "work" });
  const artifacts = join(dirname(dirname(threads.fileOf(walk.id))), "session-artifacts");
  const owned = join(artifacts, `${walk.id}-1`, "owned.json");
  for (const [id, name] of [[walk.id, "job-z"], [real.id, "job-r"]] as const) {
    mkdirSync(join(artifacts, `${id}-1`), { recursive: true });
    writeFileSync(join(artifacts, `${id}-1`, "owned.json"), JSON.stringify({ paths: [join(scratch, name)], units: [] }));
  }
  // After the records: a real job's ~/scratch/job-z, the test agent's own job-z inside its fence, and the real agent's job-r.
  for (const path of [join(scratch, "job-z"), join(walkDir, ".scratch", "job-z"), join(scratch, "job-r")]) mkdirSync(join(path, "tree"), { recursive: true });
  writeFileSync(join(scratch, "job-z", "tree", "mark.txt"), "real job\n");

  const ended: string[] = [];
  const endThread = rlm.endThread.bind(rlm);
  let done!: () => void;
  const finished = new Promise<void>(resolve => (done = resolve));
  rlm.endThread = async (...args) => { try { await endThread(...args); } finally { ended.push(args[0]); if (ended.length === 2) done(); } };
  try {
    await threads.set(walk.id, { archived: true });
    await threads.set(real.id, { archived: true });
    await finished;
  } finally {
    rlm.endThread = endThread;
    await threads.shutdown();
  }
  assert.equal(readFileSync(join(scratch, "job-z", "tree", "mark.txt"), "utf8"), "real job\n", "the real ~/scratch/job-z stays");
  assert.ok(!existsSync(join(scratch, "job-r")), "the real agent's recorded tree is gone");
  assert.ok(!readFileSync(owned, "utf8").includes(join(scratch, "job-z")), "its record no longer names the real folder");
  assert.ok(existsSync(join(walkDir, ".scratch", "job-z", "tree")), "its own job-z waits for the agent folder's removal at the archive");
});
