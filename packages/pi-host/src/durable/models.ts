/**
 * The models a durable thread can run: each pooled provider (pi-pool's POOLED_PROVIDERS, anthropic and openai-codex) through
 * pi-pool, which vends every request's token. A provider left out here makes every run on its models settle `unanswered`
 * with reason `no_model`, which the chat shows as a failed agent, as gpt guy (openai-codex/gpt-6.1-sol) did on 10-29.
 */
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { join } from "node:path";
import { poolProvider, type PoolExec, type TurnQueue } from "@sieun-pi/pi-pool/durable";
import type { ModelThinkingLevel, Provider } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { withCacheShape } from "./cache-shape.ts";
import { compactionLine, readJson, withPrimeWindows } from "./prime-compaction.ts";
import { withSummaryRoom } from "./summary-room.ts";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The host's `models.json` `models` entries of `provider`. pi-ai's catalog has had Claude Fable 5.2 since 1.6, with a user-agent
 * (claude-cli/2.1.322) Anthropic accepts for it, so pi-host ships no entry of its own any more.
 */
function primeEntries(agentDir: string | undefined, provider: string): Json[] {
  const file = agentDir === undefined ? undefined : readJson(join(agentDir, "models.json"));
  const config = isRecord(file) && isRecord(file.providers) ? file.providers[provider] : undefined;
  return isRecord(config) && Array.isArray(config.models) ? config.models.filter(isRecord).filter(entry => typeof entry.id === "string") : [];
}

const sharedPrefix = (a: string, b: string): number => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
};

/**
 * `models` with each Prime entry whose id the catalog lacks, built on the catalog model whose id shares the longest prefix with it, so
 * claude-fable-5-2 keeps claude-fable-5-1's `compat`. That compat's `forceAdaptiveThinking` is what turns a thinking level into Anthropic's
 * `effort`; Prime's own composer takes a new entry's compat from models.json alone. The entry's own fields win over the base's.
 */
export function withPrimeEntries<M extends { id: string; type?: string; compat?: unknown }>(models: readonly M[], entries: readonly Json[]): M[] {
  const chat = models.filter(m => m.type === undefined || m.type === "chat");
  const added = entries.flatMap(entry => {
    const id = entry.id as string;
    if (chat.length === 0 || chat.some(m => m.id === id)) return [];
    const base = chat.reduce((best, m) => sharedPrefix(m.id, id) > sharedPrefix(best.id, id) ? m : best);
    const { api: _api, baseUrl: _baseUrl, compat, ...fields } = entry;
    return [{ ...base, ...fields, id, name: typeof entry.name === "string" ? entry.name : id, compat: isRecord(compat) ? { ...(base.compat as Json | undefined), ...compat } : base.compat }];
  });
  return [...models, ...added];
}

function withPrimeModels(inner: Provider, agentDir: string | undefined): Provider {
  const all = inner.getAllModels;
  return {
    ...inner,
    getModels: () => withPrimeEntries(inner.getModels(), primeEntries(agentDir, inner.id)),
    ...(all ? { getAllModels: () => withPrimeEntries(all.call(inner), primeEntries(agentDir, inner.id)) } : {}),
  };
}

/** A thread's model and thinking level when none is named, while Prime's settings.json names none: Opus 5.5 at high (c31; c221's Fable 5.2 is retired). */
export const FALLBACK_DEFAULTS: { model: ModelRef; thinkingLevel: ModelThinkingLevel } = { model: { provider: "anthropic", modelId: "claude-opus-5-5" }, thinkingLevel: "high" };
const THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The model and thinking level a Prime chat on this host starts with: `defaultProvider`, `defaultModel` and `defaultThinkingLevel` of
 * `<agentDir>/settings.json`, read again when the file changes, so pi-host and Prime cannot drift. Each one the file lacks is FALLBACK_DEFAULTS'.
 */
export function primeDefaults(agentDir: string | undefined): { model: ModelRef; thinkingLevel: ModelThinkingLevel } {
  const file = agentDir === undefined ? undefined : readJson(join(agentDir, "settings.json"));
  const settings = isRecord(file) ? file : {};
  const id = typeof settings.defaultModel === "string" && settings.defaultModel ? settings.defaultModel : undefined;
  const provider = typeof settings.defaultProvider === "string" && settings.defaultProvider ? settings.defaultProvider : FALLBACK_DEFAULTS.model.provider;
  const level = settings.defaultThinkingLevel;
  return {
    model: id === undefined ? FALLBACK_DEFAULTS.model : { provider, modelId: id },
    thinkingLevel: typeof level === "string" && THINKING_LEVELS.includes(level) ? level as ModelThinkingLevel : FALLBACK_DEFAULTS.thinkingLevel,
  };
}

/**
 * The model and thinking level a job starts on when its start names none, for `rlm.spawn` and the subagent tool alike: the host's default
 * (`primeDefaults`), never the model of the thread that starts it. On 11-30 agent factory's work thread ran Fable 5.2, which the owner picked
 * for it, and 221 of its 225 sessions that day were jobs that took Fable from it, $4,156 at list price (p483).
 */
export const jobDefaults = (agentDir: string | undefined = process.env.PI_CODING_AGENT_DIR): { model: ModelRef; thinkingLevel: ModelThinkingLevel } => primeDefaults(agentDir);

export interface DurableModelsOptions {
  /** The agent dir whose auth.json pi-pool's `adopt-logins` reads, and whose models.json sets each model's window (prime-compaction.ts). */
  agentDir?: string;
  /** The machine's turn queue every request takes its place in. */
  turns?: TurnQueue;
  /** The thread's pi-pool tree at each request (`PoolLabels.tree`); default its own, `pi-durable:<thread id>`. */
  tree?: () => string;
  /** How the pool's token hook runs (pi-pool `PoolExec`); node's `execFile` by default. */
  exec?: PoolExec;
}

/**
 * One thread's model registry with Prime's context windows, asking pi-pool for the thread's tree (`pool-labels.ts`), each request shaped
 * for the prompt cache (`cache-shape.ts`), and each compaction summary given the model's output limit (`summary-room.ts`). The summary
 * wrapper sits outside pi-pool, so its shorter retry takes its own place in line and its own token.
 */
export function durableModels(threadId: string, options: DurableModelsOptions = {}): ReturnType<typeof createModels> {
  const models = createModels();
  const treeKey = options.tree ?? `pi-durable:${threadId}`;
  for (const inner of [anthropicProvider(), openaiCodexProvider()]) {
    models.setProvider(withSummaryRoom(poolProvider({ treeKey, agentDir: options.agentDir, turns: options.turns, ...(options.exec ? { exec: options.exec } : {}), inner: withCacheShape(withPrimeWindows(withPrimeModels(inner, options.agentDir), options.agentDir)) })));
  }
  return models;
}

/** The host log's line of where each model Prime sets a window for compacts on this host. */
export function durableCompactionLine(agentDir: string): string {
  const providers: Provider[] = [anthropicProvider(), openaiCodexProvider()];
  return compactionLine(agentDir, providers.flatMap(inner => withPrimeEntries(inner.getModels(), primeEntries(agentDir, inner.id))));
}
