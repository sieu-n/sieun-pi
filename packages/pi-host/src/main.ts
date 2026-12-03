/**
 * pi-host CLI:
 *
 *   node --import tsx pi-host/src/main.ts --socket <path> --agent-dir <dir> [--session-dir <dir>] [--data-dir <dir>] [--extension <path>]... [--cwd <dir>]
 *     [--model <provider/id>] [--idle-unload-min <n>] [--scratch-chat] [--extensions-file <path>] [--no-default-extensions] [--durable-dir <dir>] [--no-durable]
 *
 * Every session loads the extensions listed in `pi-host/extensions.json` (paths relative to that file), then each `--extension`, which repeats.
 * `--extensions-file` names another list, and `--no-default-extensions` skips the list. `--scratch-chat` marks the hello so a scratch chat serve passes writes. SIGTERM and
 * SIGINT dispose every session, release every lease, remove the socket and exit 0.
 */

// First, so every fetch in this process goes over HTTP/1.1 (utils/http1-fetch/http1-fetch.mjs, nodejs/node#67363).
import "../../../utils/http1-fetch/http1-fetch.mjs";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { durableSettings, TurnQueue } from "@sieun-pi/pi-pool/durable";
import { hostExecFile } from "../../../legacy/prime/user-history/src/spawn-host.ts";
import { DurableCommands, DurableThreads } from "./durable/index.ts";
import { complete } from "./durable/complete.ts";
import { durableCompactionLine, durableModels, primeDefaults } from "./durable/models.ts";
import { PoolLabels } from "./durable/pool-labels.ts";
import { ChatApp } from "./durable/chat-app.ts";
import { withPrimeCompaction } from "./durable/prime-compaction.ts";
import { loadPrimeChat, type PrimeChat } from "./durable/prime-chat.ts";
import { DurableRules } from "./durable/rules.ts";
import { primeModules, promptTools } from "./durable/prime-prompt.ts";
import { DurableRlm } from "./durable/rlm.ts";
import { secretsReady } from "./durable/fence.ts";
import { egressLogsFlushed } from "./durable/fence-log.ts";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HOST_SOCKET_ENV } from "./api.ts";
import { installGuard } from "./guard.ts";
import { PiHost } from "./host.ts";
import { watchHeldLoop } from "./held-loop.ts";
import { noteLine } from "./loop-stall.ts";
import schedulerExtension from "./scheduler-extension.ts";
import { listen } from "./server.ts";

const { values } = parseArgs({
  options: {
    socket: { type: "string" },
    "agent-dir": { type: "string" },
    "session-dir": { type: "string" },
    "data-dir": { type: "string" },
    extension: { type: "string", multiple: true },
    cwd: { type: "string" },
    model: { type: "string" },
    "idle-unload-min": { type: "string" },
    "scratch-chat": { type: "boolean" },
    "extensions-file": { type: "string" },
    "no-default-extensions": { type: "boolean" },
    "durable-dir": { type: "string" },
    "no-durable": { type: "boolean" },
  },
});

if (!values.socket || !values["agent-dir"]) {
  process.stderr.write("usage: main.ts --socket <path> --agent-dir <dir> [--session-dir <dir>] [--data-dir <dir>] [--extension <path>]... [--cwd <dir>] [--model <provider/id>] [--idle-unload-min <n>] [--scratch-chat]\n");
  process.exit(2);
}
// A worker writes the main thread's stack to host.log while the loop stays held 30 s, as it did for 13 min on 12-01 (`held-loop.ts`).
watchHeldLoop();

const socketPath = resolve(values.socket);
const agentDir = resolve(values["agent-dir"]);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env[HOST_SOCKET_ENV] = socketPath;
/** `{ "extensions": ["../pi-rlm/src/pi/agent-bus.ts", ...] }`, each path relative to the list file. */
function listedExtensions(): string[] {
  if (values["no-default-extensions"]) return [];
  const file = values["extensions-file"] ? resolve(values["extensions-file"]) : fileURLToPath(new URL("../extensions.json", import.meta.url));
  if (!existsSync(file)) return [];
  const list = (JSON.parse(readFileSync(file, "utf8")) as { extensions?: unknown }).extensions;
  if (!Array.isArray(list) || list.some(entry => typeof entry !== "string")) throw new Error(`${file}: needs {"extensions": [<path>, ...]}`);
  return list.map(entry => resolve(dirname(file), entry as string));
}
const extensions = [...listedExtensions(), ...(values.extension ?? []).map(path => resolve(path))];

const [provider, ...modelId] = (values.model ?? "").split("/");

const { setChildLoaderOptions } = await import("@sieun-pi/pi-rlm/children");

const dataDir = values["data-dir"] ? resolve(values["data-dir"]) : join(agentDir, "pi-host");
// Durable threads: one pi-durable file per root thread, each its own pi-pool tree except a comm thread, which runs in its agent's work
// thread's tree. The default model is the newest Opus (c185).
// One line for every run on the box (pi-pool's turn queue): each durable request takes its run's place, and a settled input gives it back.
// Every pool call forks from the spawn host's small process: a fork from this one held its loop 50 to 290 ms per call on 11-22.
const turns = new TurnQueue({ agentDir, exec: hostExecFile });
// Each thread's pool tree, class and lead place from its agent role, as the chat service labels a Prime chat (durable/pool-labels.ts).
const pool = new PoolLabels(turns, line => host.log(`durable: ${line}`));
// Prime's chat extension (user-history), loaded once as a chat: every thread's root conversation offers its tools and turn wrappers.
// PI_HOST_PRIME_CHAT=0 leaves it out; a failed load leaves it out too, and the host says so in its log.
let chat: PrimeChat | undefined;
if (!values["no-durable"] && process.env.PI_HOST_PRIME_CHAT !== "0") {
  chat = await loadPrimeChat({ agentDir, log: line => process.stderr.write(`${line}\n`) })
    .catch(error => { process.stderr.write(`prime chat extension failed to load: ${error instanceof Error ? error.stack : String(error)}\n`); return undefined; });
}
// Prime's ipython in every durable conversation, one kernel each, freed after the threads' idle close time. PI_HOST_RLM=0 leaves it out,
// and a failed load leaves it out too, which the host log says.
let rlm: DurableRlm | undefined;
if (!values["no-durable"] && process.env.PI_HOST_RLM !== "0") {
  // Its lines carry the time and count as the last log line of a stall, as the host's own do: on 11-23 an untimed job end line printed after
  // a stall line read as that stall's cause, though the job ended 6 s later (~/work/pi-host-stalls/k-job-end/report.md).
  rlm = await DurableRlm.load({ agentDir, log: line => { noteLine(line); process.stderr.write(`${new Date().toISOString()} pi-host ${line}\n`); } })
    .catch(error => { process.stderr.write(`durable ipython failed to load: ${error instanceof Error ? error.stack : String(error)}\n`); return undefined; });
}
// sieun-rules' send, repo and transcript guards around every durable tool call, as every Prime session has them (p1331). PI_HOST_RULES=0
// leaves them out, and a failed load leaves them out too, which the host log says.
let rules: DurableRules | undefined;
if (!values["no-durable"] && process.env.PI_HOST_RULES !== "0") {
  rules = await DurableRules.load({ log: line => process.stderr.write(`${line}\n`) })
    .catch(error => { process.stderr.write(`durable sieun-rules failed to load: ${error instanceof Error ? error.stack : String(error)}\n`); return undefined; });
}
let completeModels: ReturnType<typeof durableModels> | undefined;
const durable = values["no-durable"] ? undefined : new DurableCommands(new DurableThreads({
  dir: values["durable-dir"] ? resolve(values["durable-dir"]) : join(dataDir, "durable"),
  models: threadId => durableModels(threadId, { agentDir, turns, tree: () => pool.tree(threadId), exec: hostExecFile }),
  // A Prime chat's default on this host, read from Prime's settings.json at each creation (models.ts primeDefaults); --model overrides it.
  defaultModel: values.model ? { provider, modelId: modelId.join("/") } : () => primeDefaults(agentDir).model,
  defaultThinkingLevel: () => primeDefaults(agentDir).thinkingLevel,
  defaultCwd: values.cwd ? resolve(values.cwd) : homedir(),
  // Compacts where a Prime chat on this host does: Prime's window minus Prime's reserve (prime-compaction.ts).
  settings: () => withPrimeCompaction(durableSettings(), agentDir),
  inputSettled: (threadId, session, runContinues) => turns.release({ root: pool.tree(threadId), session }, runContinues),
  turns: {
    ownerTurn: (threadId, session) => turns.ownerTurn({ root: pool.tree(threadId), session }),
    ticket: (threadId, session) => turns.ticket({ root: pool.tree(threadId), session }),
    release: (threadId, session) => turns.release({ root: pool.tree(threadId), session }),
  },
  pool,
  // A run that fails with no answer tells its agent's work thread, or the platform agent's (durable/turn-failed.ts).
  agentWork: agent => new ChatApp().agentWork(agent),
  // A test agent's own threads, the only roots its roster lists (threads.ts `ownThreads`).
  agentThreads: agent => new ChatApp().agentThreads(agent),
  // The agent whose apps/chat record holds the platform role, which role texts name and failed runs tell (agent-profile.ts `PlatformAgent`).
  platformAgent: () => new ChatApp().platformAgent(),
  // Every thread's system prompt is a Prime chat's, built from this agent dir's AGENTS.md, skills, harness and the chat's ledger.
  prompt: { agentDir, tools: promptTools() },
  ...(chat ? { chat } : {}),
  ...(rlm ? { rlm } : {}),
  ...(rules ? { rules } : {}),
  log: line => host.log(line),
}), {
  // One prompt outside any thread (durable/complete.ts) runs on the pool under its own tree, with no place in the turn queue: it is no run.
  complete: request => complete(completeModels ??= durableModels("complete", { agentDir, exec: hostExecFile }), request),
});

const host = new PiHost({
  durable,
  agentDir,
  sessionDir: values["session-dir"] ? resolve(values["session-dir"]) : undefined,
  dataDir: values["data-dir"] ? resolve(values["data-dir"]) : undefined,
  extensions,
  defaultCwd: values.cwd ? resolve(values.cwd) : undefined,
  defaultModel: values.model ? { provider, id: modelId.join("/") } : undefined,
  idleUnloadMs: values["idle-unload-min"] ? Number(values["idle-unload-min"]) * 60_000 : 30 * 60_000,
  scratchChatMark: values["scratch-chat"] === true,
});
installGuard(host);
// The extensions load once, before the socket listens, so no session open imports them on the loop (host.ts loadExtensions). pi-rlm children
// get the same factories plus the scheduler's, so a child's rlm_heartbeat jobs attach to this host's scheduler.
const hostExtensions = await host.loadExtensions();
setChildLoaderOptions(() => ({ extensionFactories: [...hostExtensions, schedulerExtension] }));
// Prime's prompt modules load here too: on a copy of 72ba1ed2 their first import held the loop about 820 ms inside the first root input's
// digest after a start (~/work/pi-host-stalls/g-live-lines/report.md).
if (durable) await primeModules();
// The provider modules load before the socket listens too: after listening, openai-responses alone held the loop 142 to 198 ms on each start
// of 11-23 (host.log "provider modules loaded").
const providers = await host.warmProviders();
const server = await listen(host, socketPath, { scratchChatMark: values["scratch-chat"] === true });
await durable?.threads.start().catch(error => host.log(`durable recovery failed: ${error instanceof Error ? error.stack : String(error)}`));
host.log(`provider modules loaded: ${providers.map(row => `${row.api} ${row.ms} ms${row.error ? ` (${row.error})` : ""}`).join(", ")}`);
host.log(`listening on ${socketPath} (pid ${process.pid}, agent dir ${agentDir}, ${extensions.length} extensions)`);
if (durable) host.log(durableCompactionLine(agentDir));
// The list of his checkouts' secret files, which each test agent's fence hides: built once here off the loop, so the first fenced kernel
// waits on a walk already under way, and kept fresh behind the loop after it (fence.ts `secretsReady`).
if (durable) void secretsReady().catch(error => host.log(`fence secrets walk failed: ${error instanceof Error ? error.message : String(error)}`));
await host.recoverInboxes().catch(error => host.log(`inbox recovery failed: ${error instanceof Error ? error.message : String(error)}`));

let stopping = false;
const stop = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  const started = Date.now();
  host.log(`${signal}: disposing ${host.sessions.size} sessions`);
  // pi-host.service stops with systemd's TimeoutStopSec of 1 min and a SIGKILL after it, which on 12-01 at 15:47:22Z took the kernels along
  // with no line that said which step held the stop. A stop exits by itself at 30 s, half that time, and names the step it was in.
  const bound = setTimeout(() => {
    host.log(`${signal}: shutdown passed 30 s in ${host.shutdownNow()}; exiting`);
    process.exit(1);
  }, 30_000);
  await host.shutdown();
  await egressLogsFlushed();
  server.close();
  try { unlinkSync(socketPath); } catch { /* already gone */ }
  clearTimeout(bound);
  host.log(`${signal}: stopped in ${Date.now() - started} ms`);
  process.exit(0);
};
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));
