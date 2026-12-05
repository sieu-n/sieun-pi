/**
 * A kernel start that fails after its thread's archive is the archive's doing, so pi-host's log gives it a line of its own, which
 * apps/chat scripts/duties/kernel-starts.ts does not count. A start that fails on a thread nobody archived still logs "kernel start failed".
 * On 12-05 the chat server removed archived test agents' folders while their archives still aborted the threads' runs, so four kernel
 * starts failed in their fence's bwrap ("Can't get type of source .../agents/plover-reed-515") and the 06:32 KST 12-06 Area review
 * counted them among 12 failed starts. Here the thread's folder goes as the archive flag is set, so its kernel start fails as theirs did.
 * Run: cd packages/pi-host && node --import tsx --test --test-force-exit --test-isolation=none --test-timeout=600000 test/durable/kernel-start-archived.test.ts
 */
import { strict as assert } from "node:assert";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DurableRlm } from "../../src/durable/rlm.ts";
import { cell, context, entriesOf, lastText, openThread, results, rlmOptions, say } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-start-archived-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
mkdirSync(join(dir, "threads"));
const agentDir = join(dir, "home", ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

const logged: string[] = [];
let rlm: DurableRlm;
before(async () => {
  delete process.env.PI_RLM_PYTHON;
  rlm = await DurableRlm.load({ ...rlmOptions(dir), agentDir, log: line => logged.push(line) });
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs one cell on a thread whose folder is removed as the model answers, archiving the thread first when `archive` is set. */
async function startWithFolderGone(id: string, archive: boolean): Promise<{ result: string; lines: string[] }> {
  const folder = join(dir, "work", id);
  mkdirSync(folder, { recursive: true });
  let archived = false;
  const { harness, root, thread } = await openThread(join(dir, "threads", `${id}.sqlite`), id, rlm, ({ messages }) => {
    if (lastText(messages) !== "go") return say("done");
    archived = archive;
    rmSync(folder, { recursive: true, force: true });
    return cell("print('ran')");
  }, folder);
  thread.archived = () => archived;
  await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread(id, "idle");
  return { result: out[0]?.text ?? "", lines: logged.filter(line => line.includes(`${id}-1: kernel start`)) };
}

test("a kernel start that fails once its thread is archived logs no failed start, and one on a live thread does", { timeout: 300_000 }, async () => {
  const archived = await startWithFolderGone("gone-archived", true);
  assert.doesNotMatch(archived.result, /^ran$/m, archived.result);
  assert.equal(archived.lines.length, 1, logged.join("\n"));
  assert.match(archived.lines[0]!, /kernel start ended by the thread's archive after \d+ s: /);
  assert.doesNotMatch(archived.lines[0]!, /kernel start (failed after \d+ s|slow): /);

  const live = await startWithFolderGone("gone-live", false);
  assert.doesNotMatch(live.result, /^ran$/m, live.result);
  assert.equal(live.lines.length, 1, logged.join("\n"));
  assert.match(live.lines[0]!, /kernel start failed after \d+ s: /);
});
