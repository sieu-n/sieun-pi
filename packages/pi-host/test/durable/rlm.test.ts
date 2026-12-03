/**
 * Prime's `ipython` in durable threads (`rlm.ts`) and children that run beside their parent (`children.ts`, `subagent.ts`):
 * 1. Every conversation is offered `ipython` with the definition pi-rlm's extension registers, which `scripts/prompt-parity.mjs` compares
 *    byte for byte with a live Prime capture.
 * 2. The kernel keeps its state across calls and turns, and imports the Python skills the prompt lists.
 * 3. `rlm.spawn` returns at admission; the parent's run ends, an input sent while the child works is answered at once, and the child's
 *    notice arrives later as its own input. A child that replies with agent_message.send sends no notice. list_subagents sees both.
 * 4. The subagent tool returns at once too: a steer sent while a child runs for two minutes is answered within one generation, and the
 *    child's whole answer arrives as an input when it ends.
 * 5. A pi-host kill mid-cell gives that call pi-durable's `interrupted`; the next call starts a fresh kernel with pi-rlm's reset note, and
 *    the old kernel is gone.
 * 6. A thread whose cwd changed moves its live kernel to the new folder before the next cell.
 * 7. A kernel freed when idle comes back on the next call with Prime's restore line and no reset note, also one whose run slept out a
 *    retry, as a pi-pool slot wait does, and a cell that comes while
 *    the free stops it waits for a new kernel instead of attaching to the relay that is ending. A marker an older pi-host left after
 *    such a free brings no reset note either, and a marker of a kernel stopped mid-cell does.
 * 8. The kernel's harness store is the agent's in a thread with an `agent.ref`, and the thread's own otherwise.
 * 9. `model.info` answers with the id, provider and input types Prime gives, which attach_image reads before it loads an image.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { LiveDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { KERNEL_RESET } from "../../../pi-rlm/src/pi/index.ts";
import { ChatDoc } from "../../src/durable/chat-doc.ts";
import { artifactDirOf } from "../../src/durable/children.ts";
import { DurableRlm, IPYTHON_TOOL, loadIpythonTool, runHoldsKernel } from "../../src/durable/rlm.ts";
import { SLOT_OPEN_TEXT } from "../../../pi-pool/src/durable/pool-provider.ts";
import { SUBAGENT_STARTED } from "../../src/durable/subagent.ts";
import { MODEL } from "./crash-scenario.ts";
import { ownGlobalHarness } from "../../src/durable/own-ledger.ts";
import { call, cell, context, entriesOf, firstUser, inputs, lastText, openThread, results, rlmOptions, say, until } from "./rlm-rig.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-host-rlm-"));
process.env.HOME = join(dir, "home");
mkdirSync(process.env.HOME);
mkdirSync(join(dir, "threads"));
// pi-host's agent folder at its path in the home, as on every box (install-pi-host-box.mjs), where a test agent's fence shows its copy of
// the global store and its kernel reads it with no variable set (kernel-env.ts).
const agentDir = join(dir, "home", ".prime", "agent");
cpSync(join(import.meta.dirname, "../fixtures/prime-agent"), agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PRIME_AGENT_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.PI_TELEMETRY = "0";

let rlm: DurableRlm;
before(async () => {
  // The kernel's Python in this file's own temp folder (rlmOptions' venvRoot), never pi-rlm's shared /tmp/pi-rlm-test venv: a test agent's
  // fence shows only its home's /tmp folder of the real /tmp, so its kernel found no Python there after 48b76793e.
  delete process.env.PI_RLM_PYTHON;
  rlm = await DurableRlm.load({ ...rlmOptions(dir), agentDir });
});
after(async () => {
  await rlm?.shutdown();
  rmSync(dir, { recursive: true, force: true });
});

const offered = (messages: readonly Message[]) => getCurrentTools(messages as never).map(tool => toToolDeclaration(tool));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("every conversation is offered ipython with pi-rlm's own definition, and the kernel keeps its state across calls and turns", async () => {
  const tool = await loadIpythonTool();
  let tools: ReturnType<typeof offered> = [];
  const { harness, root } = await openThread(join(dir, "threads", "state.sqlite"), "state", rlm, ({ messages }) => {
    tools = offered(messages);
    const last = lastText(messages);
    if (last === "set x") return cell("x = 41\nimport pyskill\nprint('set', type(pyskill).__name__)");
    if (last.includes("set module")) return say("x is set");
    if (last === "read x") return cell("print(x + 1)");
    if (last.trim() === "42") return say("42");
    return say(`unexpected: ${last}`);
  }, dir);
  await (await root.submit({ type: "input", content: "set x" }, context)).wait(context);
  await (await root.submit({ type: "input", content: "read x" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread("state", "idle");
  const ipython = tools.find(t => t.name === IPYTHON_TOOL);
  assert.deepEqual(ipython, toToolDeclaration({ name: tool.name, description: tool.description, parameters: tool.parameters as never }));
  assert.ok(tools.some(t => t.name === "subagent"));
  assert.deepEqual(out.map(r => [r.name, r.text.trim(), r.isError]), [[IPYTHON_TOOL, "set module", false], [IPYTHON_TOOL, "42", false]]);
});

test("model.info answers as Prime does, with the model's input types, so attach_image loads images", async () => {
  const { harness, root } = await openThread(join(dir, "threads", "model-info.sqlite"), "model-info", rlm, ({ messages }) => {
    if (lastText(messages) === "info") return cell("import json\nfrom rlm import host_request\nprint(json.dumps(await host_request('model.info')))");
    return say("done");
  }, dir);
  await (await root.submit({ type: "input", content: "info" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread("model-info", "idle");
  assert.deepEqual(JSON.parse(out[0]!.text), { id: MODEL.modelId, provider: MODEL.provider, input: ["text", "image"] });
});

test("an attach_image attachment reaches the model as an image in the ipython result (11-24, inventory-5186 saw none)", async () => {
  let seen: unknown[] = [];
  const { harness, root } = await openThread(join(dir, "threads", "attach.sqlite"), "attach", rlm, ({ messages }) => {
    if (lastText(messages) === "look") return cell("from rlm import emit\nemit({'application/vnd.prime-agent.attachment+json': {'mime_type': 'image/png', 'data': 'iVBORw0KGgo=', 'path': '/tmp/a.png'}, 'text/plain': 'Loaded image'})");
    const result = messages.at(-1) as { role: string; content?: { type: string }[] };
    if (result.role === "toolResult") seen = (result.content ?? []).filter(part => part.type === "image");
    return say("done");
  }, dir);
  await (await root.submit({ type: "input", content: "look" }, context)).wait(context);
  await harness.close(context);
  await rlm.closeThread("attach", "idle");
  assert.deepEqual(seen, [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]);
});

test("the kernel's RLM_HARNESS_STATE_DIR is the agent's store in an agent's thread and the thread's own store otherwise", async () => {
  const where = async (id: string, ref?: unknown) => {
    const { harness, root } = await openThread(join(dir, "threads", `${id}.sqlite`), id, rlm, ({ messages }) => {
      if (lastText(messages) === "where") return cell("import os\nprint(os.environ['RLM_HARNESS_STATE_DIR'])");
      return say("done");
    }, dir);
    if (ref) await harness.commit(async tx => { (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, "agent.ref", null)).value = ref as never; }, context);
    await (await root.submit({ type: "input", content: "where" }, context)).wait(context);
    const out = results(await entriesOf(harness));
    await harness.close(context);
    await rlm.closeThread(id, "idle");
    return out[0]?.text.trim();
  };
  const folder = join(dir, "agents", "vent");
  assert.equal(await where("agent", { agent: "ag_vent", dir: folder, role: "work" }), join(folder, "harness"));
  assert.equal(await where("plain"), join(dir, "session-artifacts", "plain", "harness"));
});

test("a test agent's kernel points global_=True at a copy of the global store beside its own folder", async () => {
  const globalDir = join(agentDir, "harness");
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, "harness_state.json"), JSON.stringify({ schema: 1, entries: { prompt: { shared: { id: "shared" } }, memory: {}, skill: {}, subagent: {} }, refinements: [] }));
  const before = readFileSync(join(globalDir, "harness_state.json"), "utf8");
  const folder = join(dir, "agents", "walk");
  const code = "from rlm.harness import get_harness_state\nprint(get_harness_state(global_=True).file_path)";
  const { harness, root } = await openThread(join(dir, "threads", "test-agent.sqlite"), "test-agent", rlm, ({ messages }) => {
    if (lastText(messages) === "where") return cell(code);
    return say("done");
  }, dir);
  await harness.commit(async tx => { (await tx.doc(ChatDoc, ROOT_CONVERSATION_ID, "agent.ref", null)).value = { agent: "ag_walk", dir: folder, role: "work", test: true } as never; }, context);
  await (await root.submit({ type: "input", content: "where" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread("test-agent", "idle");
  // The copy sits beside its folder; on Linux its fence shows it at his global store's path, where a real agent's kernel finds its store.
  const copy = join(ownGlobalHarness(folder), "harness_state.json");
  assert.equal(out[0]?.text.trim(), process.platform === "linux" ? join(realpathSync(process.env.HOME!), ".prime", "agent", "harness", "harness_state.json") : copy);
  assert.equal(readFileSync(copy, "utf8"), before, "the copy holds every global entry to read");
});

test("a thread whose cwd changed moves its live kernel there before the next cell", async () => {
  const moved = join(dir, "moved-project");
  mkdirSync(moved, { recursive: true });
  const { harness, root, thread } = await openThread(join(dir, "threads", "cwd.sqlite"), "cwd", rlm, ({ messages }) => {
    const last = lastText(messages);
    if (last === "where") return cell("import os\nprint(os.getcwd())");
    if (messages.at(-1)?.role === "toolResult") return say("done");
    return say(`unexpected: ${last}`);
  }, dir);
  await (await root.submit({ type: "input", content: "where" }, context)).wait(context);
  thread.cwd = moved;
  await (await root.submit({ type: "input", content: "where" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread("cwd", "idle");
  assert.deepEqual(out.map(r => r.text.trim()), [dir, moved]);
});

test("a kernel freed when idle comes back on the next call with Prime's restore line and no reset note", async () => {
  const idle = await DurableRlm.load({ ...rlmOptions(dir), idleMs: 300 });
  const { harness, root } = await openThread(join(dir, "threads", "idle.sqlite"), "idle", idle, ({ messages }) => {
    const last = lastText(messages);
    if (last === "set x") return cell("import os\nx = 41\nprint(os.getpid())");
    if (/^\d+$/.test(last.trim())) return say("x is set");
    if (last === "read x") return cell("print(x + 1)");
    if (last.trim().endsWith("42")) return say("42");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  await (await root.submit({ type: "input", content: "set x" }, context)).wait(context);
  const oldKernel = Number(results(await entriesOf(harness))[0]!.text.trim());
  await until("the idle kernel to end", async () => !alive(oldKernel), 30_000);
  await (await root.submit({ type: "input", content: "read x" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await idle.shutdown();
  const read = out[1]!.text;
  assert.ok(!read.includes("ipython_kernel_reset"), read);
  assert.match(read, /^\[python-state-restored\]\nYour Python kernel state was revived from your previous session\. \d+ names are available again; run dir\(\) to list them\.\n\n42\n$/);
});

test("a kernel whose run sleeps out a retry is freed, and the cell after the retry revives its state", async () => {
  // 11-26 07:56Z to 09:10Z on us-metal02: every pi-host run slept in pi-pool's account slot wait, and each kept its kernel the whole time.
  const idle = await DurableRlm.load({ ...rlmOptions(dir), idleMs: 300 });
  let failed = false;
  const { harness, root } = await openThread(join(dir, "threads", "retry.sqlite"), "retry", idle, ({ messages }) => {
    const last = lastText(messages);
    if (last === "set x") return cell("import os\nx = 41\nprint(os.getpid())");
    if (/^\d+$/.test(last.trim()) && !failed) {
      failed = true;
      return fauxAssistantMessage([], { stopReason: "error", errorMessage: SLOT_OPEN_TEXT });
    }
    if (/^\d+$/.test(last.trim())) return cell("print(x + 1)");
    if (last.trim().endsWith("42")) return say("42");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  const run = await root.submit({ type: "input", content: "set x" }, context);
  const live = () => harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, context);
  await until("the run's retry backoff", async () => (await live())?.generation?.retry);
  const kernel = Number(results(await entriesOf(harness))[0]!.text.trim());
  await until("the kernel to end while the run sleeps", async () => !alive(kernel), 1_800);
  assert.ok((await live())?.run, "the run still waits for its retry");
  await run.wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await idle.shutdown();
  assert.match(out[1]!.text, /^\[python-state-restored\]\n[^\n]*\b\d+ names are available again[^\n]*\n\n42\n$/);
});

test("runHoldsKernel keeps the kernel of a run that sends or runs a tool, and frees one that sleeps in a retry or a deferred poll", () => {
  const run = { taskId: 1 as never, inputs: [], turns: 1 };
  assert.equal(runHoldsKernel(undefined), false);
  assert.equal(runHoldsKernel({}), false);
  assert.equal(runHoldsKernel({ run, generation: { attempt: 1 } }), true);
  assert.equal(runHoldsKernel({ run, generation: { attempt: 2, retry: { at: 1, error: SLOT_OPEN_TEXT } } }), false);
  assert.equal(runHoldsKernel({ run, generation: { attempt: 1, deferred: { pollAt: 1 } } }), false);
  assert.equal(runHoldsKernel({ run, generation: { attempt: 1, deferred: { pollAt: 1 } }, tools: [{ callId: "a", name: "subagent", status: "running" }] }), true);
});

test("a cell that comes while the idle free stops the kernel gets a new kernel, and its rlm.spawn returns", async () => {
  const idle = await DurableRlm.load({ ...rlmOptions(dir), idleMs: 300 });
  const { harness, root } = await openThread(join(dir, "threads", "idle-race.sqlite"), "race", idle, ({ messages }) => {
    const first = firstUser(messages);
    const last = lastText(messages);
    if (first.startsWith("[task from parent]")) return say("ok");
    if (last === "set x") return cell("x = 41\nprint('set')");
    if (last.trim() === "set") return say("x is set");
    if (last === "spawn") return cell(`print(x + 1)\nh = await rlm.spawn("say ok", name="helper")\nprint(h.name)`);
    if (last.includes("helper")) return say("spawned");
    if (last.startsWith("[child-exited")) return say("the helper is done");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  await (await root.submit({ type: "input", content: "set x" }, context)).wait(context);
  await until("the idle free to start", async () => !idle.live().includes("race:1"), 30_000);
  await (await root.submit({ type: "input", content: "spawn" }, context)).wait(context);
  await until("the child's notice", async () => inputs(await entriesOf(harness)).some(i => i.text.startsWith("[child-exited")) && (await entriesOf(harness)).at(-1)?.kind === "pi.assistant", 60_000);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await idle.shutdown();
  const spawned = out[1]!.text;
  assert.ok(!spawned.includes("ipython_kernel_reset"), spawned);
  assert.match(spawned, /\n\n42\nhelper\n$/);
});

test("a marker another pi-host left after an idle free brings no reset note, and a marker of a kernel stopped mid-cell does", async () => {
  // Vent's thread on 10-29: release 8bd42e3 freed its idle kernel at 01:22Z and kept the marker, and the next cell under
  // release ebcae2f at 02:38Z told the agent the kernel "was restarted after it exited".
  const file = join(dir, "threads", "stale.sqlite");
  const marker = join(artifactDirOf(file, "stale", 1), "kernel-started");
  const { harness, root } = await openThread(file, "stale", rlm, ({ messages }) => {
    const last = lastText(messages);
    if (last === "set x") return cell("x = 41\nprint('set')");
    if (last === "read x") return cell("print(x + 1)");
    if (messages.at(-1)?.role === "toolResult") return say("done");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  await (await root.submit({ type: "input", content: "set x" }, context)).wait(context);
  await rlm.closeThread("stale", "idle");
  assert.ok(!existsSync(marker), "an idle free drops the marker");
  writeFileSync(marker, "1\n");
  await (await root.submit({ type: "input", content: "read x" }, context)).wait(context);
  await rlm.closeThread("stale", "idle");
  writeFileSync(marker, "lost\n");
  await (await root.submit({ type: "input", content: "read x" }, context)).wait(context);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await rlm.closeThread("stale", "idle");
  assert.ok(!out[1]!.text.includes("ipython_kernel_reset"), out[1]!.text);
  assert.match(out[1]!.text, /^\[python-state-restored\][^\n]*\n[^\n]*\b\d+ names are available again[^\n]*\n\n42\n$/);
  assert.ok(out[2]!.text.startsWith(KERNEL_RESET), out[2]!.text);
  assert.match(out[2]!.text, /\n42\n$/);
});

test("rlm.spawn returns at admission, the parent answers while the child works, and the child's notice or reply arrives as its own input", async () => {
  let releaseChild!: () => void;
  const childGate = new Promise<void>(resolve => (releaseChild = resolve));
  const { harness, root } = await openThread(join(dir, "threads", "spawn.sqlite"), "spawn", rlm, async ({ messages }) => {
    const first = firstUser(messages);
    const last = lastText(messages);
    if (first.startsWith("[task from parent]\n\ncount to 7")) {
      await childGate;
      return say("seven");
    }
    if (first.startsWith("[task from parent]\n\nreply to me")) {
      if (last.includes("[task from parent]")) return cell(`r = await agent_message.send("done: 5", receiver_role="parent")\nprint(r["deliveryStatus"])`);
      return say("replied");
    }
    if (last === "spawn") return cell(`h = await rlm.spawn("count to 7", name="counter")\nprint(h.name, h.rlm_child_id.startswith("sub-"), h.model, bool(h.session_dir))`);
    if (last.includes("counter True")) return say("spawned the counter");
    if (last.startsWith("status?")) return say("still waiting on the counter");
    if (last.startsWith("[child-exited: no-reply child:counter]")) return cell(`h = await rlm.spawn("reply to me", name="replier")\nprint("second", h.name)`);
    if (last.includes("second replier")) return say("spawned the replier");
    if (last.startsWith("[agent-message from child:replier]")) return cell(`print(sorted(r.session_name for r in await rlm.list_subagents()))`);
    if (last.includes("['counter', 'replier']")) return say("both listed");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  const started = Date.now();
  const spawned = await (await root.submit({ type: "input", content: "spawn" }, context)).wait(context);
  assert.equal(spawned.status, "done");
  const child = await until("the child conversation", async () => (await harness.commit(async tx => (await tx.scanConversations({ ownerConversationId: 1 as never }, 10)).items, context)).find(c => c.id !== 1));
  assert.ok((await harness.snapshot(LiveDoc, child.id, context))?.run, "the child still runs after the parent's turn ended");
  const steer = await (await root.submit({ type: "input", content: "status? the owner asks", whenBusy: "steer" }, context)).wait(context);
  assert.equal(steer.status, "done", "an input sent while the child works is answered without waiting for it");
  assert.ok((await harness.snapshot(LiveDoc, child.id, context))?.run, "the child was still running when the parent answered");
  releaseChild();
  await until("both listed", async () => results(await entriesOf(harness)).some(r => r.text.includes("['counter', 'replier']")) && (await entriesOf(harness)).at(-1)?.kind === "pi.assistant", 120_000)
    .catch(async error => { for (const c of [1, 2, 3]) process.stdout.write(`# conv ${c}: ${JSON.stringify((await entriesOf(harness, c)).map(e => [e.kind, JSON.stringify(e.model?.[0]?.content ?? "").slice(0, 160)]))}\n`); throw error; });
  const rootInputs = inputs(await entriesOf(harness));
  const spawnCell = results(await entriesOf(harness)).find(r => r.text.includes("counter True"))!;
  assert.deepEqual(spawnCell.details, { conversationId: child.id, conversations: [child.id] }, "apps/chat finds the job pill in the cell's details");
  await harness.close(context);
  await rlm.closeThread("spawn", "idle");
  const notice = rootInputs.find(i => i.text.startsWith("[child-exited: no-reply child:counter]"))!;
  assert.equal(notice.text, "[child-exited: no-reply child:counter]\n\nLast assistant text: seven");
  assert.deepEqual(notice.data, { from: `spawn:${child.id}`, via: "rlm.child" });
  const reply = rootInputs.find(i => i.text.startsWith("[agent-message from child:replier]"))!;
  assert.equal(reply.text, "[agent-message from child:replier]\n\ndone: 5");
  assert.equal(reply.data?.via, "agent_message");
  assert.ok(!rootInputs.some(i => i.text.includes("child:replier]") && i.text.startsWith("[child-exited")), "a child that replied sends no notice");
  assert.ok(Date.now() - started < 120_000);
});

test("the subagent tool returns at once, and a steer sent while its child runs for two minutes is answered within one generation", { timeout: 300_000 }, async () => {
  const HOLD_MS = Number(process.env.RLM_TEST_CHILD_MS ?? 120_000);
  let childStarted = 0;
  let childDone = 0;
  const { harness, root } = await openThread(join(dir, "threads", "subagent.sqlite"), "sub", rlm, async ({ messages }) => {
    const first = firstUser(messages);
    const last = lastText(messages);
    if (first === "list three primes") {
      childStarted = Date.now();
      await new Promise(resolve => setTimeout(resolve, HOLD_MS));
      childDone = Date.now();
      return say("2, 3, 5");
    }
    if (last === "delegate") return call("subagent", { task: "list three primes" });
    if (last === SUBAGENT_STARTED) return say("delegated");
    if (last.startsWith("are you there")) return say("yes, the subagent still works");
    if (last.startsWith("[subagent-answer child:list three primes]")) return say("the subagent said 2, 3, 5");
    return say(`unexpected: ${last.slice(0, 120)}`);
  }, dir);
  const t0 = Date.now();
  assert.equal((await (await root.submit({ type: "input", content: "delegate" }, context)).wait(context)).status, "done");
  const delegated = Date.now() - t0;
  await until("the child to start", async () => childStarted > 0);
  const asked = Date.now();
  const steer = await (await root.submit({ type: "input", content: "are you there?", whenBusy: "steer" }, context)).wait(context);
  const answeredAt = Date.now();
  assert.equal(steer.status, "done");
  assert.equal(childDone, 0, "the steer was answered while the child still ran");
  await until("the child's answer", async () => inputs(await entriesOf(harness)).some(i => i.text.startsWith("[subagent-answer")) && (await entriesOf(harness)).at(-1)?.kind === "pi.assistant", HOLD_MS + 60_000);
  const entries = await entriesOf(harness);
  await harness.close(context);
  const answer = inputs(entries).find(i => i.text.startsWith("[subagent-answer"))!;
  assert.equal(answer.text, "[subagent-answer child:list three primes]\n\n2, 3, 5");
  assert.ok(delegated < 10_000, `the subagent call returned after ${delegated} ms`);
  assert.ok(answeredAt - asked < 10_000, `the steer was answered after ${answeredAt - asked} ms`);
  assert.ok(childDone - childStarted >= HOLD_MS - 50);
  process.stdout.write(`# subagent call ${delegated} ms, steer answered ${answeredAt - asked} ms, child ran ${childDone - childStarted} ms\n`);
});

test("a kill mid-cell gives that call interrupted, and the next call starts a fresh kernel with pi-rlm's reset note", { timeout: 180_000 }, async () => {
  const file = join(dir, "threads", "restart.sqlite");
  const marker = join(dir, "restart-marker");
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "rlm-worker.ts"), dir, file, marker], { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => (stderr += String(chunk)));
  await until("the worker's sleeping cell", async () => existsSync(marker) && readFileSync(marker, "utf8").length > 0, 120_000).catch(error => { child.kill("SIGKILL"); throw new Error(`${error.message}\n${stderr}`); });
  const oldKernel = Number(readFileSync(marker, "utf8"));
  assert.ok(alive(oldKernel));
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("close", resolve));
  assert.ok(alive(oldKernel), "the relay keeps the kernel past the kill");

  const fresh = await DurableRlm.load(rlmOptions(dir));
  const { harness } = await openThread(file, "restart", fresh, ({ messages }) => {
    const last = lastText(messages);
    if (/interrupted/i.test(last)) return cell("import os\nprint(os.getpid())\nprint(x)");
    if (last.includes("NameError")) return say("x is gone");
    return say(`unexpected: ${last.slice(0, 200)}`);
  }, dir);
  await until("the run's end", async () => (await entriesOf(harness)).at(-1)?.kind === "pi.assistant" && results(await entriesOf(harness)).length >= 3, 120_000);
  const out = results(await entriesOf(harness));
  await harness.close(context);
  await fresh.shutdown();
  assert.equal(out[0]!.text.trim(), "x set");
  assert.ok(out[1]!.isError && /interrupted/i.test(out[1]!.text), out[1]!.text);
  assert.ok(out[2]!.text.startsWith(KERNEL_RESET), out[2]!.text);
  assert.match(out[2]!.text, /NameError: name 'x' is not defined/);
  const newKernel = Number(/\n(\d+)\n/.exec(out[2]!.text)?.[1]);
  assert.ok(newKernel && newKernel !== oldKernel);
  await until("the old kernel to end", async () => !alive(oldKernel), 15_000);
});
