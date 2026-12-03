/**
 * pi-pool as a pi-ai Provider for pi-durable. Each request asks pi-pool's token hook for the tree's account, the same
 * way the Pi extension in ../pi does, through ../core/pool-cli.ts.
 *
 * A slot wait (the hook's exit 75) becomes a deferred response, so pi-durable's generation task commits a sleep until
 * the slot and holds no request while it waits. A restart during the wait finds the sleep in storage and polls again at
 * its time. When a poll finds the slot open, the poll ends with a retryable error, and the generation's retry sends
 * the request with the new token.
 *
 * Each request names its model to the hook, which files it for the tree, so the pool gives the tree no account whose
 * plan lacks the model. When no account with room serves it, the pool's no_model_room setting decides: "wait" is the
 * slot wait above, "fail" ends the turn with the hook's reason, and "switch" runs the request on the first model of the
 * account's list that `inner` knows.
 *
 * Every request also takes its run's place in this machine's turn queue (pi-pool `turns.py`), the one line that every
 * Prime and Pi run on the box waits in. A queued run is deferred the same way and polls its place; the run's slot is
 * held until `TurnQueue.release`, which pi-host calls when the conversation's input settles, and which a slot wait calls
 * first, so a run that waits for an account holds no working slot and keeps its place for the retry.
 */
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type DeferredHandle,
  type Model,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { DEFAULT_RETRY_POLICY, type HarnessSettings } from "@earendil-works/pi-durable";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { rewriteFailure, type PoolCall } from "../core/errors.ts";
import { admitReply, placeIn, type AdmitReply } from "../core/turns.ts";
import { defaultPoolBin, poolEnv, runPool, sleep, vendOnce, WAIT_ASK_MS, type PoolExec, type TreeKey, type Vend } from "../core/pool-cli.ts";

export type { PoolExec } from "../core/pool-cli.ts";

export interface PoolProviderOptions {
  /**
   * The pool tree's root key, read at each request. One durable session file is one tree, so every conversation in it shares the
   * account; pi-host puts an agent's comm threads in its work thread's tree (`pool-labels.ts` there), so they share one account too.
   */
  treeKey: string | (() => string);
  /** The token hook; defaults to `PI_POOL_TOKEN_BIN` or `<pool dir>/bin/pi-pool-token`. */
  bin?: string;
  /** The agent dir whose auth.json `adopt-logins` reads. */
  agentDir?: string;
  /** The provider that sends the request with the vended token; defaults to pi-ai's anthropic provider. */
  inner?: Provider;
  /** The machine's turn queue, shared by every thread in the process; without it requests take no place in line. */
  turns?: TurnQueue;
  now?: () => number;
  /** How the token hook runs; node's `execFile` by default. pi-host forks it from a small helper process. */
  exec?: PoolExec;
}

/** The deferred handle id of a slot wait. A real Anthropic response id never has this form. */
export const SLOT_HANDLE_ID = "pi-pool-slot";
/** Retry text for a poll that found the slot open; pi-ai's retry pattern matches "service is temporarily unavailable". */
export const SLOT_OPEN_TEXT = "pi-pool: the account slot is open; the service is temporarily unavailable until the retry sends the request";

/** The deferred handle id of a turn-queue wait. */
export const TURN_HANDLE_ID = "pi-pool-turn";
/** Retry text for a poll that found the run's working slot started. */
export const TURN_OPEN_TEXT = "pi-pool: the working slot is open; the service is temporarily unavailable until the retry sends the request";
/** How often a queued run reads its place, the extension's WAIT_READ_MS in ../core/turns.ts. */
export const TURN_POLL_MS = 1000;
/** How often a working run renews its slot's lease, the extension's QUEUE_RENEW_MS in ../pi/index.ts. */
export const TURN_RENEW_MS = 5 * 60_000;

/**
 * Run settings for one thread: pi-durable's retry policy with no retry count, so a run that meets a transient error, such as a slot
 * that opens, a 429 the pool moves, a hook's `lock_wait_timeout`, a 529 or a reset connection, sleeps out pi-durable's backoff (2 s
 * doubling to 60 s) and sends again until it gets an answer. pi-ai's `isRetryableAssistantError` still decides what is transient, so a
 * 400 such as a bad image ends the run at once. On 10-29 five 429s from one account ended agent factory's run at attempt 5, and on 11-22
 * four `lock_wait_timeout` answers in 164 s ended the Fable auditor's turn on the owner's post 43 (thread d41329f0, task 12), each
 * with no answer and nothing that woke the run again (c88). `stream.deferred` asks this provider for deferred waits on each
 * generation request; compaction drops it and waits in its request instead.
 */
export function durableSettings(retry: Partial<typeof DEFAULT_RETRY_POLICY> = {}): HarnessSettings {
  return { stream: { deferred: true }, retry: { ...DEFAULT_RETRY_POLICY, maxRetries: UNLIMITED_RETRIES, ...retry } };
}

/** pi-durable compares `attempt <= maxRetries`; this count never runs out, and it stays a safe integer in a stored record. */
export const UNLIMITED_RETRIES = Number.MAX_SAFE_INTEGER;

type TurnPlace = { kind: "go" } | { kind: "wait"; position: number | null; total: number | null; askedAt: number };

/**
 * Where one session stands in turns.json: holding a working slot, queued at a place (lead sessions first, then first
 * asked, as `order` in pool/turns.py), marked for an owner turn its next admit takes at once, or not in the queue.
 */
export type TicketPlace =
  | { state: "working"; kind: string | null }
  | { state: "queued"; position: number; total: number }
  | { state: "marked" }
  | { state: "none" };

/** A run's ticket in pi-pool's turn queue: the session that asks, its tree, and its place. */
export interface TurnTicket { session: string; tree: string; place: TicketPlace }

/** `pi-pool owner-turn`'s answer: marked, with `ahead` when a queued run of the session started; off while the queue is off. */
export interface OwnerMark { state: "marked" | "off" | "failed"; ahead?: boolean }

interface TurnsFile {
  working?: Record<string, { kind?: unknown }>;
  queued?: Record<string, { since?: unknown; parked?: unknown }>;
  owner?: Record<string, unknown>;
  lead?: unknown;
}

/** The ticket of `key` in turns.json text; a file that cannot be read or parsed reads as an empty queue. */
export function ticketIn(text: string | undefined, key: TreeKey): TurnTicket {
  let turns: TurnsFile = {};
  try {
    const parsed = text ? (JSON.parse(text) as TurnsFile | null) : null;
    if (parsed && typeof parsed === "object") turns = parsed;
  } catch {
    turns = {};
  }
  const ticket = (place: TicketPlace): TurnTicket => ({ session: key.session, tree: key.root, place });
  const working = turns.working?.[key.session];
  if (working) return ticket({ state: "working", kind: typeof working.kind === "string" ? working.kind : null });
  const queued = turns.queued ?? {};
  if (queued[key.session]) {
    const lead = new Set(Array.isArray(turns.lead) ? turns.lead : []);
    const rank = (s: string): [number, number, string] => [lead.has(s) ? 0 : 1, Number(queued[s]?.since ?? 0), s];
    const order = Object.keys(queued).sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0);
    });
    return ticket({ state: "queued", position: order.indexOf(key.session) + 1, total: order.length });
  }
  return ticket(turns.owner && key.session in turns.owner ? { state: "marked" } : { state: "none" });
}

/**
 * One process's view of pi-pool's turn queue: which sessions hold a working slot, asking with `admit`, renewing with
 * `admit --renew` and letting go with `release`, as the pi-pool Pi extension does for a Pi session. A failed or
 * unreadable ask reads the session's place in turns.json, as the extension's `admitWait` does: a run still queued
 * keeps waiting, a run that turns.json shows working goes with its slot, and only a run with no entry goes (fail open).
 */
export class TurnQueue {
  private readonly held = new Map<string, number>();
  /** Each session's last pool call, which its next call waits for, so a release never lands before the admit it gives back. */
  private readonly lines = new Map<string, Promise<unknown>>();
  /** How many releases each session sent, so an admit that answers after a release does not mark the slot held. */
  private readonly releases = new Map<string, number>();
  readonly bin: string;
  readonly turnsFile: string;

  constructor(private readonly opts: { bin?: string; agentDir?: string; turnsFile?: string; now?: () => number; exec?: PoolExec } = {}) {
    this.bin = opts.bin ?? defaultPoolBin();
    this.turnsFile = opts.turnsFile ?? join(process.env.PI_POOL_DIR || join(homedir(), ".config", "pi-pool"), "turns.json");
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * One pool call, after the session's call before it. An input that settles while its admit is still in the hook, as an abort does, sends
   * its release behind that admit; sent at once, the release came first and the late admit kept a working slot for its 30 min lease.
   */
  private async call(key: TreeKey, args: string[]): Promise<{ ok: boolean; out: string }> {
    const before = this.lines.get(key.session);
    const mine = (async () => {
      await before;
      const run = await runPool(this.bin, ["--cli", ...args], poolEnv(key, this.opts.agentDir), this.opts.exec ? { exec: this.opts.exec } : {});
      return { ok: run.code === 0, out: run.stdout.trim() || run.stderr.trim() };
    })();
    this.lines.set(key.session, mine);
    try {
      return await mine;
    } finally {
      if (this.lines.get(key.session) === mine) this.lines.delete(key.session);
    }
  }

  /** An admit names this process, which the queue's "process gone" sweep follows, also when `exec` runs the hook from another process. */
  private admitArgs(key: TreeKey, renew = false): string[] {
    return ["admit", key.session, "--pid", String(process.pid), ...(renew ? ["--renew"] : [])];
  }

  private async ask(key: TreeKey): Promise<TurnPlace> {
    const released = this.releases.get(key.session);
    const res = await this.call(key, this.admitArgs(key));
    const reply: AdmitReply | null = res.ok ? admitReply(res.out) : null;
    if (reply?.state === "queued") return { kind: "wait", position: reply.position, total: reply.total, askedAt: this.now() };
    if (reply?.state === "admitted" && this.releases.get(key.session) === released) this.held.set(key.session, this.now());
    if (reply === null) {
      // A failed ask, such as turns.lock held past the CLI's LOCK_TIMEOUT or the hook killed at its 10 s timeout, says nothing
      // about the queue. At 17:28:15Z on 12-02, after a 12 s stall of the box, 31 queued pi-host runs in 7 trees read such an
      // ask as an open slot, ended their polls with TURN_OPEN_TEXT and spent a retry, though turns.json still held each in line.
      const place = this.place(key.session);
      if (place?.part === "queued") return { kind: "wait", position: null, total: null, askedAt: this.now() };
      if (place?.part === "working" && this.releases.get(key.session) === released) this.held.set(key.session, this.now());
    }
    return { kind: "go" };
  }

  /** The session's part of turns.json from an unlocked read, or null when the file cannot be read. */
  private place(session: string): ReturnType<typeof placeIn> {
    try {
      return placeIn(readFileSync(this.turnsFile, "utf8"), session);
    } catch {
      return null;
    }
  }

  /** Before a request: go when the session holds its slot (renewing its lease when due), else ask for one. */
  async enter(key: TreeKey): Promise<TurnPlace> {
    const renewedAt = this.held.get(key.session);
    if (renewedAt === undefined) return this.ask(key);
    if (this.now() - renewedAt >= TURN_RENEW_MS) {
      this.held.set(key.session, this.now());
      await this.call(key, this.admitArgs(key, true));
    }
    return { kind: "go" };
  }

  /** At a queued run's poll: an unlocked read of turns.json, and a real ask every WAIT_ASK_MS or when the entry is gone. */
  async poll(key: TreeKey, askedAt: number): Promise<TurnPlace> {
    const place = this.place(key.session);
    if (place?.part === "working") {
      this.held.set(key.session, this.now());
      return { kind: "go" };
    }
    if (place?.part === "queued" && this.now() - askedAt < WAIT_ASK_MS) return { kind: "wait", position: null, total: null, askedAt };
    return this.ask(key);
  }

  /** After the session's input settled: give the slot back; `queuedInput` keeps the place for a run that starts at once. */
  async release(key: TreeKey, queuedInput = false): Promise<void> {
    this.held.delete(key.session);
    this.releases.set(key.session, (this.releases.get(key.session) ?? 0) + 1);
    await this.call(key, ["release", key.session, ...(queuedInput ? ["--queued-input"] : [])]);
  }

  /**
   * The owner's input goes to `key.session` next: `pi-pool owner-turn` marks the session's next admit as the owner's,
   * which starts at once, and a run of the session already queued starts now, as the chat marks an owner prompt to Prime.
   */
  async ownerTurn(key: TreeKey): Promise<OwnerMark> {
    const res = await this.call(key, ["owner-turn", key.session]);
    try {
      const answer = JSON.parse(res.out.split("\n").at(-1) ?? "") as { state?: unknown; ahead?: unknown };
      if (res.ok && (answer.state === "marked" || answer.state === "off")) return { state: answer.state, ...(answer.ahead === true ? { ahead: true } : {}) };
    } catch {
      // An answer that is not JSON is a failed mark; the run still asks for its slot at its first request.
    }
    return { state: "failed" };
  }

  /** The session's ticket from an unlocked read of turns.json, as `poll` reads it. */
  ticket(key: TreeKey): TurnTicket {
    let text: string | undefined;
    try {
      text = readFileSync(this.turnsFile, "utf8");
    } catch {
      text = undefined;
    }
    return ticketIn(text, key);
  }

  holds(session: string): boolean {
    return this.held.has(session);
  }

  /** Adds `session` to the queue's lead list, or drops it, keeping every other writer's ids (`pi-pool lead --add|--drop`). */
  async lead(op: "add" | "drop", session: string): Promise<boolean> {
    return (await this.call({ root: session, session }, ["lead", `--${op}`, session])).ok;
  }

  /**
   * Gives `tree` the pool class `priority` (`pi-pool priority`), as the chat service does for each Prime chat (`PoolPriorities` in
   * legacy/prime/user-history/src/chat-pool-priority.ts). It reads the tree's record first and sets nothing when the record holds that
   * class already, or a class someone set by hand as a label. A tree with no record yet gets one, so its first request asks as that class.
   */
  async treeClass(tree: string, priority: PoolClass): Promise<"set" | "kept" | "failed"> {
    const key: TreeKey = { root: tree, session: tree };
    const read = await this.call(key, ["snapshot", "--json", "--tree", tree]);
    let held: { priority?: unknown; label?: unknown } | undefined;
    try {
      held = (JSON.parse(read.out.split("\n").at(-1) ?? "") as { trees?: { session?: unknown; priority?: unknown; label?: unknown }[] }).trees?.find(t => t.session === tree);
    } catch {
      held = undefined;
    }
    if (read.ok && held && ((held.label !== null && held.label !== undefined) || held.priority === priority)) return "kept";
    return (await this.call(key, ["priority", priority, "--session", tree])).ok ? "set" : "failed";
  }
}

/** pi-pool's tree classes (rule R7 in pool/sched.py). */
export type PoolClass = "high" | "normal" | "low";

function turnWait(model: Model<Api>, key: TreeKey, place: Extract<TurnPlace, { kind: "wait" }>): AssistantMessage {
  const deferred: DeferredHandle = {
    provider: model.provider, modelId: model.id, api: model.api, id: TURN_HANDLE_ID, pollAfterMs: TURN_POLL_MS,
    data: { session: key.session, askedAt: place.askedAt, position: place.position, total: place.total },
  };
  return message(model, { stopReason: "deferred", deferred });
}

function message(model: Model<Api>, fields: Partial<AssistantMessage> & Pick<AssistantMessage, "stopReason">): AssistantMessage {
  return {
    role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(), ...fields,
  };
}

function ended(final: AssistantMessage): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  out.push({ type: "start", partial: { ...final, content: [] } });
  if (final.stopReason === "error" || final.stopReason === "aborted") out.push({ type: "error", reason: final.stopReason, error: final });
  else out.push({ type: "done", reason: final.stopReason as "stop" | "length" | "toolUse" | "deferred", message: final });
  out.end(final);
  return out;
}

/** The deferred message of a slot wait, polled again at the slot or after WAIT_ASK_MS, whichever is first. */
function slotWait(model: Model<Api>, key: TreeKey, wait: Extract<Vend, { kind: "wait" }>, now: number): AssistantMessage {
  const pollAfterMs = Math.min(Math.max(1000, wait.retryAt * 1000 - now), WAIT_ASK_MS);
  const deferred: DeferredHandle = { provider: model.provider, modelId: model.id, api: model.api, id: SLOT_HANDLE_ID, pollAfterMs, data: { session: key.session, retryAt: wait.retryAt, message: wait.message } };
  return message(model, { stopReason: "deferred", deferred });
}

function noToken(model: Model<Api>, reason: string): AssistantMessage {
  return message(model, { stopReason: "error", errorMessage: `pi-pool: the token hook gave no token (${reason}); the service is temporarily unavailable and the retry runs the hook again.` });
}

export function poolProvider(opts: PoolProviderOptions): Provider {
  const inner = opts.inner ?? anthropicProvider();
  const bin = opts.bin ?? defaultPoolBin();
  const now = opts.now ?? Date.now;
  const treeOf = typeof opts.treeKey === "string" ? (() => opts.treeKey as string) : opts.treeKey;
  const keyOf = (options: StreamOptions | undefined): TreeKey => ({ root: treeOf(), session: options?.sessionId ?? treeOf() });
  const envOf = (options: StreamOptions | undefined) => poolEnv(keyOf(options), opts.agentDir);
  const callOf = (env: NodeJS.ProcessEnv): PoolCall => async args => {
    const run = await runPool(bin, ["--cli", ...args], env, opts.exec ? { exec: opts.exec } : {});
    const out = run.stdout.trim() || run.stderr.trim();
    return { ok: run.code === 0, out: out || (run.code === 0 ? "" : "pi-pool-token failed") };
  };

  /** The model a token runs: the request's, or for an account that lacks it the first of the account's models `inner` knows. */
  const runsOn = (model: Model<Api>, listed: readonly string[] | undefined): Model<Api> | undefined => {
    if (!listed) return model;
    const known = inner.getModels();
    for (const id of listed) {
      const found = known.find(m => m.id === id);
      if (found) return found;
    }
    return undefined;
  };

  /**
   * The request's place in line and its vend. A caller that asks for a deferred response (`options.deferred`, which
   * `durableSettings` sets for each generation) gets the first wait back to store as a sleep. Any other caller waits here
   * until it holds a working slot and a token: pi-durable's compaction strips `deferred` and reads a deferred answer as
   * "Summarization produced no text", so on 11-04 at 01:56Z gpt guy's turn, waiting on sieunpark77, failed twice when its
   * threshold compaction met a full turn queue (40 working, 33 queued).
   */
  const placeAndVend = async (model: Model<Api>, options: StreamOptions | undefined, env: NodeJS.ProcessEnv): Promise<{ place: TurnPlace; got: Vend | undefined }> => {
    const key = keyOf(options);
    const defers = Boolean((options as { deferred?: unknown } | undefined)?.deferred);
    const signal = options?.signal;
    for (;;) {
      let place: TurnPlace = opts.turns ? await opts.turns.enter(key) : { kind: "go" };
      while (place.kind === "wait" && !defers && opts.turns) {
        if (!(await sleep(TURN_POLL_MS, signal))) return { place, got: undefined };
        place = await opts.turns.poll(key, place.askedAt);
      }
      if (place.kind === "wait") return { place, got: undefined };
      const got = await vendOnce(bin, model.provider, env, signal, model.id, opts.exec);
      if (got.kind !== "wait" || defers) return { place, got };
      if (opts.turns?.holds(key.session)) await opts.turns.release(key);
      if (!(await sleep(Math.min(Math.max(1000, got.retryAt * 1000 - now()), WAIT_ASK_MS), signal))) return { place, got };
    }
  };

  /** Vends, then streams through `inner` with the token; a 429 or an account refusal goes back to the pool as in ../pool. */
  const send = <O extends StreamOptions>(model: Model<Api>, options: O | undefined, run: (model: Model<Api>, options: O) => AssistantMessageEventStream): AssistantMessageEventStream => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      const env = envOf(options);
      let final: AssistantMessage;
      try {
        const { place, got } = await placeAndVend(model, options, env);
        const on = got?.kind === "token" ? runsOn(model, got.models) : undefined;
        if (options?.signal?.aborted) final = message(model, { stopReason: "aborted", errorMessage: "Request aborted" });
        else if (place.kind === "wait" || got === undefined) final = turnWait(model, keyOf(options), place as Extract<TurnPlace, { kind: "wait" }>);
        else if (got.kind === "wait") {
          // A run lets its working slot go while its tree waits for an account, as a Prime run does, and the pool keeps its place
          // in line for the retry (pool/turns.py `leave`). On 11-03 pi-host held 839 slot-minutes this way and Prime 152, and at
          // 08:25Z 20 of the box's 40 working slots sat in pi-host account waits while about 24 runs queued (pi-pool.log).
          if (opts.turns?.holds(keyOf(options).session)) await opts.turns.release(keyOf(options));
          final = slotWait(model, keyOf(options), got, now());
        }
        else if (got.kind === "failed") final = noToken(model, got.reason);
        else if (got.kind === "final") final = message(model, { stopReason: "error", errorMessage: got.message });
        else if (on === undefined) final = message(model, { stopReason: "error", errorMessage: `pi-pool: the account with room lacks ${model.id} and lists no model this provider knows (${(got.models ?? []).join(", ")}).` });
        else {
          const { deferred: _deferred, ...forwarded } = (options ?? {}) as O & { deferred?: unknown };
          const events = run(on, { ...forwarded, apiKey: got.token } as O);
          for await (const event of events as AsyncIterable<AssistantMessageEvent>) {
            if (event.type !== "done" && event.type !== "error") out.push(event);
          }
          const result = await events.result();
          final = (await rewriteFailure(result, callOf(env), undefined, now)) ?? result;
        }
      } catch (error) {
        final = message(model, { stopReason: "error", errorMessage: `pi-pool: ${error instanceof Error ? error.message : String(error)}` });
      }
      if (final.stopReason === "error" || final.stopReason === "aborted") out.push({ type: "error", reason: final.stopReason, error: final });
      else out.push({ type: "done", reason: final.stopReason as "stop" | "length" | "toolUse" | "deferred", message: final });
      out.end(final);
    })();
    return out;
  };

  return {
    id: inner.id,
    name: `${inner.name} through pi-pool`,
    baseUrl: inner.baseUrl,
    headers: inner.headers,
    // The pool vends each request's token, so the provider is always configured and Models adds no credential.
    auth: { apiKey: { name: "pi-pool", resolve: async () => ({ auth: {}, source: "pi-pool" }) } },
    getModels: () => inner.getModels(),
    stream: (model, context, options) => send(model, options, (on, o) => inner.stream(on, context, o)),
    streamSimple: (model, context, options) => send(model, options, (on, o) => inner.streamSimple(on, context, o)),
    // Only slot and turn waits are deferred here: a poll asks the pool again, and an open slot ends the poll with a retryable error.
    fetchDeferred: (model, handle, options) => {
      if (handle.id === TURN_HANDLE_ID) {
        const out = createAssistantMessageEventStream();
        void (async () => {
          // The poll's options carry no session id, so the wait's handle names the session that asked.
          const data = (handle.data ?? {}) as { session?: unknown; askedAt?: unknown };
          const key: TreeKey = { root: treeOf(), session: typeof data.session === "string" ? data.session : keyOf(options).session };
          const place = opts.turns ? await opts.turns.poll(key, Number(data.askedAt ?? 0)) : ({ kind: "go" } as const);
          const final = place.kind === "wait" ? turnWait(model, key, place) : message(model, { stopReason: "error", errorMessage: TURN_OPEN_TEXT });
          for await (const event of ended(final) as AsyncIterable<AssistantMessageEvent>) out.push(event);
          out.end(final);
        })();
        return out;
      }
      if (handle.id !== SLOT_HANDLE_ID) return ended(message(model, { stopReason: "error", errorMessage: `pi-pool: unknown deferred handle ${handle.id}` }));
      const out = createAssistantMessageEventStream();
      void (async () => {
        // The poll's options carry no session id, so the wait's handle names the session that asked.
        const data = (handle.data ?? {}) as { session?: unknown };
        const key: TreeKey = { root: treeOf(), session: typeof data.session === "string" ? data.session : keyOf(options).session };
        const got = await vendOnce(bin, model.provider, poolEnv(key, opts.agentDir), options?.signal, model.id, opts.exec);
        const final = got.kind === "wait" ? slotWait(model, key, got, now())
          : got.kind === "failed" ? noToken(model, got.reason)
          : got.kind === "final" ? message(model, { stopReason: "error", errorMessage: got.message })
          : message(model, { stopReason: "error", errorMessage: SLOT_OPEN_TEXT });
        const replay = ended(final);
        for await (const event of replay as AsyncIterable<AssistantMessageEvent>) out.push(event);
        out.end(final);
      })();
      return out;
    },
    cancelDeferred: async () => {},
  };
}
