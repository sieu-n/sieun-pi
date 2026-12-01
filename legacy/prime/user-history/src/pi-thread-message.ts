import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { decodeLineDeltas } from "../../../../components/prime-relay/line-delta.ts";
import { header } from "../../../../packages/pi-rlm/src/core/bus/message.ts";
import { type Host, loadHosts, openDaemonTunnel, selfHost } from "./hosts.ts";
import { isMain } from "./main-module.ts";

/*
 * Agent messages from a Prime root to a pi-host thread. Prime's daemon knows no pi-host thread (c93), so message-limit-check.py calls this
 * file's CLI: `siblings` lists the threads as sibling rows for agent_observe.list_agents and the send's target lookup, and `send` hands the
 * message to the thread as a durable_submit with an agent.message entry, so pi's turn wrappers read it as an agent's and not the owner's.
 *
 * pi-host answers on this box's socket (PI_HOST_SOCKET, else the agent relay's relay.json piHostSocket, else
 * $XDG_RUNTIME_DIR/pi-host/host.sock), and through the pi-host relays in pi-rlm's boxes file (PI_AGENT_BUS_BOXES, else
 * ~/.config/pi-host-relay/boxes.json), which tunnel GET /v1/daemon to the socket. A thread no route lists goes through apps/chat, which knows
 * every box's threads (`sendThroughChat`). On 11-26 a send from frontend bro on the Mac to agent factory on us-metal02 read 'No sibling
 * matches ... on any box either': the Mac has no XDG_RUNTIME_DIR, its pi-host socket sits at ~/.local/state/pi-host/host.sock, and the boxes
 * file lists no box on either box, so no route listed a thread. The line request below follows pi-rlm's lineRequest (core/bus/host-socket.ts), which the Mac runtime cannot import: it has no
 * @sieun-pi/pi-family package (10-29: "Cannot find package '@sieun-pi/pi-family' imported from .../host-socket.ts").
 */

/** Where pi-host answers: this box's socket, or another box's pi-host relay as pi-rlm's boxes file names it. */
export type Route = { box: string; socket: string } | { box: string; relay: { url: string; tokenFile: string } };

/** A pi-host thread as durable_threads lists it, with the box that runs it. */
export interface Thread { id: string; name: string; status: string; box: string }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function ownBox(): Promise<string> {
  try { return selfHost(await loadHosts())?.name ?? hostname().split(".")[0]!; } catch { return hostname().split(".")[0]!; }
}

/** This box's agent relay config (components/prime-relay/agents/config.ts): pi-host's socket and the chat proxy port; empty when unread. */
function relayConfig(env: NodeJS.ProcessEnv): { piHostSocket?: unknown; chatProxyPort?: unknown } {
  try {
    const raw: unknown = JSON.parse(readFileSync(env.PI_HOST_RELAY_CONFIG || join(homedir(), ".config/pi-host-relay/relay.json"), "utf8"));
    return isRecord(raw) ? raw : {};
  } catch { return {}; }
}

/** The chat server as this box reaches it: PI_HOST_CHAT_URL, else the agent relay's chat proxy on 127.0.0.1 (7792 when relay.json names none). */
export function chatUrl(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_HOST_CHAT_URL) return env.PI_HOST_CHAT_URL;
  const port = relayConfig(env).chatProxyPort;
  return `http://127.0.0.1:${typeof port === "number" ? port : 7792}`;
}

/**
 * This box's pi-host socket, then every other box in the boxes file. The socket relay.json names is a route even while its file is missing,
 * so a pi-host that restarts fails the call ("pi-host did not answer") instead of leaving this box out of the list: pi-host removes its
 * socket for the 4 to 9 s of a restart, and at 04:12:54Z on 11-26, 09:38:39Z on 11-26, 22:15:10Z on 11-27 and 01:27:09Z on 11-30 the alert
 * bridge read a list with no thread of us-metal02 in that gap, took devops guy's thread 76b58e4d for a Prime session with no board and
 * queued its tell in the agent outbox, which tried it 1,098 times. A socket from PI_HOST_SOCKET or the runtime dir counts only when its
 * file is there, since a test rig and a box with no relay.json name a path that no pi-host opens.
 */
export async function routes(env: NodeJS.ProcessEnv = process.env): Promise<Route[]> {
  const found: Route[] = [];
  const relaySocket = relayConfig(env).piHostSocket;
  const named = !env.PI_HOST_SOCKET && typeof relaySocket === "string" ? relaySocket : "";
  const socket = named || env.PI_HOST_SOCKET || (env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "pi-host", "host.sock") : "");
  if (socket && (named || existsSync(socket))) found.push({ box: await ownBox(), socket });
  const file = env.PI_AGENT_BUS_BOXES || join(homedir(), ".config/pi-host-relay/boxes.json");
  if (!existsSync(file)) return found;
  const raw = JSON.parse(readFileSync(file, "utf8")) as { self?: string; boxes?: { name: string; url: string; tokenFile: string }[] };
  for (const box of raw.boxes ?? []) if (box.name !== raw.self) found.push({ box: box.name, relay: { url: box.url, tokenFile: box.tokenFile } });
  return found;
}

async function open(route: Route): Promise<{ write: Duplex; read: NodeJS.ReadableStream }> {
  if ("socket" in route) {
    const socket = createConnection(route.socket);
    return { write: socket, read: socket };
  }
  const url = new URL(route.relay.url);
  const host: Host = { name: route.box, hostname: route.box, address: url.hostname, relayPort: Number(url.port), token: `file:${route.relay.tokenFile}`,
    daemonSocket: "/", ssh: null, roles: {} };
  const tunnel = await openDaemonTunnel(host);
  return { write: tunnel, read: tunnel.pipe(decodeLineDeltas()) };
}

/** One command's response data. A refused connection or a close before the answer is "pi-host did not answer", which the wrapper retries. */
export async function hostCall(route: Route, command: Record<string, unknown>): Promise<unknown> {
  const where = "socket" in route ? `${route.socket} on ${route.box}` : `the pi-host relay ${route.relay.url}`;
  const down = (error: unknown) => new Error(`pi-host did not answer (${where}): ${error instanceof Error ? error.message : String(error)}`);
  let stream;
  try { stream = await open(route); } catch (error) { throw down(error); }
  const { write, read } = stream;
  const id = `pi-thread-message-${process.pid}`;
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      write.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    write.on("error", error => finish(down(error)));
    write.on("close", () => finish(down("closed the connection before answering")));
    read.on("data", splitLines(line => {
      const message = JSON.parse(line) as { type?: string; id?: string; success?: boolean; data?: unknown; error?: string };
      if (message.type === "daemon_hello") write.write(`${JSON.stringify({ ...command, id })}\n`);
      else if (message.type === "response" && message.id === id) {
        if (message.success) finish(undefined, message.data);
        else finish(new Error(`pi-host refused ${String(command.type)}: ${message.error ?? "no reason given"}`));
      }
    }));
  });
}

/**
 * Calls `onLine` with each non-empty line of a stream fed chunk by chunk, looking for the newline in the new chunk only. The alert bridge
 * lists pi-host's threads every 30 s, 1.36 MB for 3,106 threads on us-metal02 on 11-30, and the old reader searched the whole buffer again
 * at each chunk: 18 ms for that answer in 64 KB chunks, 105 ms in 8 KB and 606 ms in 1 KB. At 16:44:35Z on 11-29, with CI at 50 of 80 cores,
 * the new chat's CPU profile spent 1.2 s of wall time in one such read and its tick, and d7 counted 16:44Z dirty. A UTF-8 character split across two
 * chunks also came out as two replacement characters, and thread names hold "·".
 */
export function splitLines(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  return chunk => {
    let text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newline: number;
    while ((newline = text.indexOf("\n")) >= 0) {
      parts.push(text.slice(0, newline));
      const line = parts.join("").trim();
      parts = [];
      text = text.slice(newline + 1);
      if (line) onLine(line);
    }
    if (text) parts.push(text);
  };
}

/** Every route's live threads; the archived ones take no message. */
export async function listThreads(found: readonly Route[]): Promise<{ route: Route; thread: Thread }[]> {
  const rows: { route: Route; thread: Thread }[] = [];
  for (const route of found) {
    const data = await hostCall(route, { type: "durable_threads", archived: false });
    for (const row of isRecord(data) && Array.isArray(data.threads) ? data.threads : []) {
      if (isRecord(row) && typeof row.id === "string") rows.push({ route, thread: { id: row.id, name: String(row.name ?? ""), status: String(row.status ?? ""), box: route.box } });
    }
  }
  return rows;
}

/** The roster row a pi-host thread adds to a Prime root's agent_observe.list_agents, in the shape of siblingRow in cross-host-message.ts. */
export function threadRow(thread: Thread): Record<string, unknown> {
  return { sessionId: thread.id, activeSessionId: thread.id, sessionName: thread.name, runtimeKind: "top-level", relationship: "sibling", status: thread.status,
    host: thread.box, piThread: true };
}

/** The one thread `to` names by its full id or its exact name. An id prefix names none (c149). */
export function pickThread<T extends { thread: Thread }>(rows: readonly T[], to: string): T | { error: string } {
  const wanted = to.trim();
  const byId = rows.filter(row => row.thread.id === wanted);
  const named = byId.length ? byId : rows.filter(row => row.thread.name.trim() === wanted);
  if (named.length === 1) return named[0]!;
  if (!named.length) return { error: `No pi-host thread has the id or the name "${wanted}".` };
  return { error: `"${wanted}" names ${named.length} pi-host threads (${named.map(row => `${row.thread.name} ${row.thread.id} on ${row.thread.box}`).join(", ")}); send to one thread id.` };
}

/** A pi-host conversation id, `<thread>:<n>`: a job inside that thread. */
const THREAD_JOB = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d+)$/;

/**
 * The input text: the line that names the sender and how to answer, a blank line, then the message. A sender is a Prime root on `box`, a
 * pi-host thread in `threads`, or a job `<thread>:<n>` of one. Only roots reach each other as siblings, so a reply to a thread's job goes to
 * its thread: on 10-29 vent read "a Prime session on us-metal02" for agent factory's job 72ba1ed2-...:10605 at e10224, and that id takes no
 * sibling message.
 */
export function threadText(from: { id: string; name: string }, box: string, message: string, threads: readonly Thread[] = []): string {
  const reply = (id: string) => `agent_message.send(text, receiver_role="sibling", receiver_name=${JSON.stringify(id)})`;
  const job = THREAD_JOB.exec(from.id);
  const thread = threads.find(row => row.id === (job ? job[1] : from.id));
  let where: string;
  if (job) {
    const named = thread?.name ? `${thread.name} ${job[1]}` : job[1];
    where = `a job in the pi-host thread ${named} on ${thread?.box ?? box}); a job of another thread takes no message, so answer its thread with ${reply(job[1]!)}`;
  } else if (thread) where = `a pi-host thread on ${thread.box}); answer with ${reply(from.id)}`;
  else where = `a Prime session on ${box}); answer with ${reply(from.id)}`;
  return `${header(from.name, "sibling").slice(0, -1)} (${from.id}, ${where}]\n\n${message}`;
}

/**
 * Submits `message` from Prime root `from` to the thread `to` names. The request id comes from the sender's message id, so a send the wrapper
 * repeats after pi-host did not answer lands once.
 */
export async function sendToThread(found: readonly Route[], input: { from: { id: string; name: string }; to: string; message: string; id: string },
  chat = chatUrl()): Promise<Record<string, unknown>> {
  const rows = await listThreads(found);
  const target = pickThread(rows, input.to);
  const box = await ownBox();
  const text = threadText(input.from, box, input.message, rows.map(row => row.thread));
  if ("error" in target) {
    if (rows.some(row => row.thread.name.trim() === input.to.trim())) throw new Error(target.error);
    return await sendThroughChat(chat, input, text, target.error);
  }
  const data = await submit(target.route, target.thread.id, text, `agentmsg:${input.id}`, { from: input.from.id, via: "agent_message" });
  return { id: `agentmsg_${input.id}`, source: "agent_message", target: endpoint(target.thread.id, target.thread.name), from: endpoint(input.from.id, input.from.name),
    message: input.message, deliveryStatus: data.status === "queued" ? "queued" : "delivered", deliveryMode: "steer", host: target.thread.box, piThread: true,
    requestId: data.requestId, submission: data.submission, status: data.status };
}

const endpoint = (id: string, name: string) => ({ activeSessionId: id, sessionId: id, sessionName: name, runtimeKind: "top-level" });

/**
 * A send to a thread no route here lists, through apps/chat's POST /api/threads/:id/agent-message, which finds the thread by its full id or
 * exact name on any box and submits it there through that box's relay. A 404 keeps `missing`, the reason no route here matched, with apps/chat's.
 */
export async function sendThroughChat(chat: string, input: { from: { id: string; name: string }; to: string; message: string; id: string }, text: string,
  missing: string): Promise<Record<string, unknown>> {
  const requestId = `agentmsg:${input.id}`;
  const response = await fetch(new URL(`api/threads/${encodeURIComponent(input.from.id)}/agent-message`, chat.endsWith("/") ? chat : `${chat}/`), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: input.to, text, requestId, whenBusy: "steer" }) });
  const body: unknown = await response.json().catch(() => ({}));
  const error = isRecord(body) && typeof body.error === "string" ? body.error : `apps/chat at ${chat} answered ${response.status}`;
  if (response.status === 404) throw new Error(`${missing} ${error}`);
  if (!response.ok || !isRecord(body) || typeof body.thread !== "string") throw new Error(`apps/chat at ${chat} did not send it: ${error}`);
  return { id: `agentmsg_${input.id}`, source: "agent_message", target: endpoint(body.thread, String(body.name ?? "")), from: endpoint(input.from.id, input.from.name),
    message: input.message, deliveryStatus: "delivered", deliveryMode: "steer", host: String(body.box ?? ""), piThread: true, requestId, submission: body.submission };
}

/** One durable_submit of an agent.message input to the thread, which steers a turn that runs. */
async function submit(route: Route, thread: string, text: string, requestId: string, data: { from: string; via: string }): Promise<Record<string, unknown>> {
  return await hostCall(route, { type: "durable_submit", thread, text, requestId, whenBusy: "steer", entry: { kind: "agent.message", data } }) as Record<string, unknown>;
}

/** The thread's route, by its full id. */
async function routeOf(found: readonly Route[], thread: string): Promise<Route> {
  const row = (await listThreads(found)).find(row => row.thread.id === thread);
  if (!row) throw new Error(`No live pi-host thread has the id ${thread}.`);
  return row.route;
}

/** The alert bridge's message to a thread that owns a firing rule (src/alert-bridge.ts `threadAlertText`), as an agent message from "alert-bridge". */
export async function sendAlert(found: readonly Route[], thread: string, message: string, requestId: string): Promise<void> {
  await submit(await routeOf(found, thread), thread, `${header("alert bridge", undefined)}\n\n${message}`, requestId, { from: "alert-bridge", via: "alert-bridge" });
}

/**
 * Sends one of the alert bridge's own notices (an escalation, a tell, a watchdog line or an uptime page) to `session` when it is a live pi-host
 * thread, and answers false when no route lists it, so the caller hands the notice to the agent outbox. Since 11-26 these go to devops guy, a
 * pi-host thread, which Prime's agent outbox cannot reach. Each notice is one send, so its request id is new each time. prime-sync's block
 * watch sends its notice to the thread that wrote a file a pull stops on as `from` "prime-sync", through this file's `notice` command.
 */
export async function sendNotice(found: readonly Route[], session: string, message: string, from = { id: "alert-bridge", name: "alert bridge" }): Promise<boolean> {
  const row = (await listThreads(found)).find(row => row.thread.id === session);
  if (!row) return false;
  await submit(row.route, session, `${header(from.name, undefined)}\n\n${message}`, `notice:${randomUUID()}`, { from: from.id, via: from.id });
  return true;
}

/**
 * Sends a message the chat service's agent outbox holds (src/agent-outbox.ts `AgentOutboxDeps.thread`) to `session` when it is a live pi-host
 * thread, and answers false when no route lists it. The request id is the outbox entry's, so a try the outbox repeats after pi-host did not
 * answer lands once.
 */
export async function sendHeld(found: readonly Route[], session: string, message: string, entry: string): Promise<boolean> {
  const row = (await listThreads(found)).find(row => row.thread.id === session);
  if (!row) return false;
  await submit(row.route, session, `${header("chat service", undefined)}\n\n${message}`, `outbox:${entry}`, { from: "chat-service", via: "agent-outbox" });
  return true;
}

/**
 * The fault call command of a pi-host thread's active duty that keeps fault calls, with its folder, from apps/chat's duty list (`faultCall`);
 * null when none does. On 11-26 d8 CI monitoring moved from the VP of CI's Prime duty store to devops guy's agent, whose duties apps/chat keeps.
 */
export async function threadFaultCall(thread: string, chat = chatUrl()): Promise<{ command: string; cwd: string } | null> {
  // identity: the relay's chat proxy on :7792 passes apps/chat's gzip header with the body already unpacked, so fetch's gunzip threw
  // "incorrect header check" on the first fire after release-481df4b (11-25 23:48Z).
  const response = await fetch(new URL(`api/threads/${encodeURIComponent(thread)}/duties`, chat.endsWith("/") ? chat : `${chat}/`),
    { headers: { "accept-encoding": "identity" } });
  if (!response.ok) throw new Error(`apps/chat at ${chat} answered ${response.status} for the duties of ${thread}`);
  const body: unknown = await response.json();
  const rows = isRecord(body) && Array.isArray(body.duties) ? body.duties : [];
  for (const row of rows) {
    const duty = isRecord(row) && isRecord(row.duty) ? row.duty : null;
    const call = duty && duty.status === "active" && isRecord(duty.faultCall) ? duty.faultCall : null;
    if (call && typeof call.command === "string" && typeof call.cwd === "string") return { command: call.command, cwd: call.cwd };
  }
  return null;
}

/**
 * The thread's newest `limit` root entries, newest first, as durable_entries gives them. A root turn that ended after the alert bridge sent a
 * fire ends in this page, unless the thread wrote more than `limit` entries after it, which leaves newer turns in the page anyway.
 */
export async function threadEntries(found: readonly Route[], thread: string, limit = 50): Promise<unknown[]> {
  const data = await hostCall(await routeOf(found, thread), { type: "durable_entries", thread, limit });
  return isRecord(data) && Array.isArray(data.entries) ? data.entries : [];
}

/** The live threads by id, with their names, from every route that answers. */
export async function threadNames(found: readonly Route[]): Promise<Map<string, string>> {
  return new Map((await listThreads(found)).map(row => [row.thread.id, row.thread.name]));
}

/**
 * `node pi-thread-message.ts siblings|send|notice` with {}, {from: {id, name}, to, message, id} or {from: {id, name}, to, message} on stdin
 * prints the answer or {error}. `notice` answers {delivered: false} when no route lists the thread `to`, and never goes through the outbox.
 */
async function cli(op: string): Promise<unknown> {
  const input = JSON.parse(readFileSync(0, "utf8") || "{}") as Record<string, unknown>;
  const found = await routes();
  if (op === "siblings") return { agents: (await listThreads(found)).map(row => threadRow(row.thread)) };
  if (op === "send") {
    const from = input.from as { id: string; name: string };
    return await sendToThread(found, { from, to: String(input.to), message: String(input.message), id: String(input.id) });
  }
  if (op === "notice") {
    const from = input.from as { id: string; name: string };
    return { delivered: await sendNotice(found, String(input.to), String(input.message), { id: String(from.id), name: String(from.name) }) };
  }
  throw new Error(`Unknown op ${op}.`);
}

if (isMain(import.meta.url)) {
  cli(process.argv[2] ?? "").then(
    answer => process.stdout.write(`${JSON.stringify(answer)}\n`),
    error => process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error) })}\n`));
}
