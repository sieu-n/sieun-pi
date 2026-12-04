/**
 * A fenced reader's agent API list (routes.ts `readFenced` and `readOwn`), read, pruned and written as bytes on a worker thread. On the loop
 * the engine's whole answer was decoded, parsed, pruned and stringified again: at 21:28:40Z 12-04 one such read held the server 1,303 ms,
 * 1,299 ms on CPU. An unbounded grep for a common word answers 80 MB (`/wiki/api/agent/grep?pattern=the` on 12-05). The loop now only
 * writes the bytes the worker hands over. One worker serves the process, started at the first read; if it fails, the reads waiting on it and
 * later ones run on the loop as before.
 */
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { hiddenOf, pruned, type HiddenBy } from "./reach.ts";

/** One fenced list read: the engine URL its paths go under (`WikiEngine.url("")`), the verb, the `engineRoute` key, the path and what it hides. */
export interface FencedRead { engine: string; method: string; route: string; enginePath: string; hidden: HiddenBy }

/** The answer the reader gets: the engine's status, and the pruned JSON, or the engine's own text when it was no JSON. */
export interface FencedAnswer { status: number; json: boolean; bytes: Uint8Array }

/** The query parameter that cuts each list verb's rows short: the engine applies it before the fence takes rows out. */
const ROW_CUTS: Record<string, string> = { "api/agent/search": "limit", "api/agent/find": "limit", "api/agent/recent": "limit", "api/agent/grep": "max" };

async function call(engine: string, method: string, path: string): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${engine}${path}`, { method, headers: { accept: "application/json" } });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    return { status: response.status, body: text };
  }
}

const encoder = new TextEncoder();
const answer = (status: number, body: unknown): FencedAnswer =>
  typeof body === "string" ? { status, json: false, bytes: encoder.encode(body) } : { status, json: true, bytes: encoder.encode(JSON.stringify(body)) };

/**
 * An agent API answer without the rows that name a hidden page. A list cut short by `limit` or `max` holds that many of the rows the reader
 * may see, and its `count` counts only them: the engine is asked for four times as many rows until enough are left or it has no more.
 * Until 12-03 the engine's cut came first, so a test agent's search with limit=1 answered count 0 when a page outside its reach ranked first.
 */
export async function readList({ engine, method, route, enginePath, hidden: by }: FencedRead): Promise<FencedAnswer> {
  const hidden = hiddenOf(by);
  const cut = ROW_CUTS[route];
  const url = new URL(enginePath, "http://engine");
  const want = cut ? Number(url.searchParams.get(cut)) : NaN;
  const capped = cut !== undefined && Number.isInteger(want) && want > 0;
  for (let ask = want; ; ask *= 4) {
    if (capped) url.searchParams.set(cut, String(ask));
    const got = await call(engine, method, `${url.pathname}${url.search}`);
    if (typeof got.body === "string") return answer(got.status, got.body);
    const body = pruned(got.body, hidden) as { results?: unknown; count?: unknown };
    const rows = (got.body as { results?: unknown }).results;
    const kept = body.results;
    if (!capped || !Array.isArray(rows) || !Array.isArray(kept)) return answer(got.status, body);
    if (kept.length < want && rows.length >= ask) continue;
    body.results = kept.slice(0, want);
    if (typeof body.count === "number") body.count = Math.min(kept.length, want);
    return answer(got.status, body);
  }
}

const WORKER_MARK = "apps/chat fenced wiki list";

type Reply = { id: number; answer: FencedAnswer } | { id: number; error: string };

if (!isMainThread && workerData === WORKER_MARK && parentPort) {
  const port = parentPort;
  port.on("message", ({ id, read }: { id: number; read: FencedRead }) => {
    readList(read).then(
      got => port.postMessage({ id, answer: got } satisfies Reply, [got.bytes.buffer as ArrayBuffer]),
      (error: unknown) => port.postMessage({ id, error: error instanceof Error ? error.message : String(error) } satisfies Reply),
    );
  });
}

/** The worker stopped, so the read runs on the loop. The read's own error, such as an engine that did not answer, is a plain Error. */
class WorkerDown extends Error {}

type Waiter = { resolve: (got: FencedAnswer) => void; reject: (error: Error) => void };

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, Waiter>();

function failAll(error: Error): void {
  worker = undefined;
  for (const waiter of pending.values()) waiter.reject(new WorkerDown(error.message));
  pending.clear();
}

function started(): Worker {
  if (worker) return worker;
  const fresh = new Worker(new URL(import.meta.url), { workerData: WORKER_MARK });
  fresh.unref();
  fresh.on("message", (reply: Reply) => {
    const waiter = pending.get(reply.id);
    pending.delete(reply.id);
    if (!pending.size) fresh.unref();
    if (!waiter) return;
    if ("error" in reply) waiter.reject(new Error(reply.error));
    else waiter.resolve(reply.answer);
  });
  fresh.on("error", (error: Error) => { if (worker === fresh) failAll(error); });
  fresh.on("exit", code => { if (worker === fresh) failAll(new Error(`the fenced list worker exited with code ${code}`)); });
  worker = fresh;
  return fresh;
}

/** A fenced list read on the worker; when the worker fails, read on the loop, which `log` says. */
export async function fencedList(read: FencedRead, log?: (line: string) => void): Promise<FencedAnswer> {
  try {
    return await new Promise<FencedAnswer>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      const target = started();
      target.ref();
      target.postMessage({ id, read });
    });
  } catch (error) {
    if (!(error instanceof WorkerDown)) throw error;
    log?.(`wiki: the fenced list worker failed, reading on the loop: ${error.message}`);
    return readList(read);
  }
}
