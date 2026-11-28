/**
 * One prompt, one model reply, outside any thread: the `durable_complete` socket command. It runs on the account pool like a thread's
 * request does, with no conversation, no tools and no agent system prompt (owner rule c194), so a check or a script can ask a model one
 * question. apps/chat reaches it as POST /api/model/complete, and a duty precheck calls that over localhost: on 11-29 the memory check
 * (apps/chat scripts/duties/agent-memory.ts) graded right recall answers in other words as wrong because it had no model to ask.
 */
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { createModels } from "@earendil-works/pi-ai/models";
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";

type Models = ReturnType<typeof createModels>;

/** The model a call runs when it names none: the cheapest, fastest Claude model the pool's accounts serve. */
export const COMPLETE_MODEL = "anthropic/claude-haiku-5-5";
const DEFAULT_MAX_TOKENS = 1024;
/** How long a call waits for its reply, the account wait included, unless it names its own `timeoutMs`. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface CompleteRequest {
  prompt: string;
  system?: string;
  /** "provider/id"; default COMPLETE_MODEL. */
  model?: string;
  maxTokens?: number;
  /** Default off, for a short answer. */
  thinking?: ModelThinkingLevel;
  timeoutMs?: number;
}

export interface CompleteAnswer {
  text: string;
  model: string;
  ms: number;
  usage?: { input: number; output: number; cost: number };
}

/** Reads a `durable_complete` command's fields as a request, or throws with what is wrong. */
export function completeRequestOf(fields: Record<string, unknown>): CompleteRequest {
  if (typeof fields.prompt !== "string" || !fields.prompt.trim()) throw new Error("durable_complete needs prompt");
  const str = (key: string) => (typeof fields[key] === "string" && fields[key] ? (fields[key] as string) : undefined);
  const num = (key: string) => (typeof fields[key] === "number" && Number.isFinite(fields[key]) && (fields[key] as number) > 0 ? (fields[key] as number) : undefined);
  const model = str("model");
  if (model !== undefined && !model.includes("/")) throw new Error(`durable_complete model must be "provider/id", got ${JSON.stringify(model)}`);
  return {
    prompt: fields.prompt,
    ...(str("system") ? { system: str("system")! } : {}),
    ...(model ? { model } : {}),
    ...(num("maxTokens") ? { maxTokens: Math.floor(num("maxTokens")!) } : {}),
    ...(str("thinking") ? { thinking: str("thinking") as ModelThinkingLevel } : {}),
    ...(num("timeoutMs") ? { timeoutMs: num("timeoutMs")! } : {}),
  };
}

/** Sends the prompt once and answers the reply's text; a model error, an abort, a cut-off reply or the timeout throws. */
export async function complete(models: Models, request: CompleteRequest): Promise<CompleteAnswer> {
  const started = Date.now();
  const [provider, ...rest] = (request.model ?? COMPLETE_MODEL).split("/");
  const model = models.getModel(provider!, rest.join("/"));
  if (!model) throw new Error(`model ${request.model ?? COMPLETE_MODEL} is not in pi-host's catalog`);
  const reasoning = clampThinkingLevel(model, request.thinking ?? "off");
  const signal = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const reply: AssistantMessage = await models.completeSimple(
    model,
    { ...(request.system ? { systemPrompt: request.system } : {}), messages: [{ role: "user", content: [{ type: "text", text: request.prompt }], timestamp: Date.now() }] },
    { ...(reasoning === "off" ? {} : { reasoning }), maxTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS, signal, cacheRetention: "none" },
  );
  if (reply.stopReason === "aborted") throw new Error(signal.aborted ? `no reply within ${Math.round((request.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)} s` : "aborted");
  if (reply.stopReason === "error") throw new Error(reply.errorMessage || "the model call failed");
  if (reply.stopReason === "length") throw new Error(`the reply hit maxTokens ${request.maxTokens ?? DEFAULT_MAX_TOKENS}`);
  const text = reply.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
  return {
    text, model: `${reply.provider}/${reply.model}`, ms: Date.now() - started,
    ...(reply.usage ? { usage: { input: reply.usage.input, output: reply.usage.output, cost: reply.usage.cost.total } } : {}),
  };
}
