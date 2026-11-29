/**
 * The lights a duty helper prints (web/src/lib/api/shared/duty.ts `Light`): one number each, with its target in words and a colour. A helper
 * in this folder builds its `lights` list with `light`, and lights.mjs builds the list of a helper that prints only `{ metrics }`.
 */
import type { Light } from "../../web/src/lib/api/shared/duty.ts";

export type Op = "<=" | ">=";

const shown = (value: number, unit = ""): string => `${value.toLocaleString("en-US")}${unit}`;

/** A target in words, such as "at most 1,000 ms" or "at least 99.5%". */
export const targetWords = (op: Op, target: number, unit = ""): string => `${op === "<=" ? "at most" : "at least"} ${shown(target, unit)}`;

/** A metric key as the label a person reads: "slowest_api_p90_ms" is "slowest api p90 ms". */
export const keyLabel = (key: string): string => key.replaceAll("_", " ");

/** Whether `value` is on its target. */
export const onTarget = (value: number, op: Op, target: number): boolean => (op === "<=" ? value <= target : value >= target);

/** The count of things a helper measured for `key`, from its output's `n`: one count for the whole run, or one per key. */
export function samples(n: unknown, key: string): number | undefined {
  const count = typeof n === "object" && n !== null ? (n as Record<string, unknown>)[key] : n;
  return typeof count === "number" ? count : undefined;
}

/**
 * One light: green when `value` is on target and red when it is off. It is amber with the value "not measured" when `value` is no finite
 * number or when `n`, the count of things the number was measured over, is 0, since a rate over nothing says nothing about the target.
 * With a unit the value is text such as "1,305 ms".
 */
export function light(label: string, value: unknown, op: Op, target: number, unit = "", n?: number): Light {
  const words = targetWords(op, target, unit);
  if (typeof value !== "number" || !Number.isFinite(value) || n === 0) return { label, value: "not measured", target: words, color: "amber" };
  return { label, value: unit ? shown(value, unit) : value, target: words, color: onTarget(value, op, target) ? "green" : "red" };
}

/** `one` with the number an earlier run read at `at`, for a run that could not measure it: amber, with the day it was read. */
export const carriedLight = (one: Light, at: number): Light => ({ ...one, value: `${one.value}, read ${new Date(at).toISOString().slice(0, 10)}`, color: "amber" });

/** One target of a helper that prints `{ metrics: { key: number } }`, written on the lights.mjs command line as `key<=1000` or `key>=99.5`. */
export interface Threshold { key: string; op: Op; target: number }

export const thresholdArg = ({ key, op, target }: Threshold): string => `${key}${op}${target}`;

export function parseThreshold(arg: string): Threshold | null {
  const [, key, op, number] = /^([a-z][a-z0-9_]*)(<=|>=)(.+)$/.exec(arg) ?? [];
  const target = Number(number);
  return key && number?.trim() && Number.isFinite(target) ? { key, op: op as Op, target } : null;
}

const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** The lights of a `{ metrics, n? }` output, one per threshold in order: amber when the output has no number for the key or measured it over 0 things. */
export function metricLights(output: unknown, thresholds: readonly Threshold[]): Light[] {
  const { metrics, n } = record(output);
  return thresholds.map(({ key, op, target }) => light(keyLabel(key), record(metrics)[key], op, target, "", samples(n, key)));
}

/** A run as a `{ metrics }` helper reads it from LAST_RUNS_FILE: each threshold's value with its target, and a verdict over them. */
export interface MetricsRun {
  at: number; trigger: "schedule" | "owner"; ms: number; verdict: "met" | "missed" | "error";
  metrics: Record<string, { value: number; target: number; op: Op; met: boolean }>;
  detail?: string; error?: string; job?: { id: string; name: string };
}

/**
 * A run of the duty in the `MetricsRun` shape, from the run's record and `output`, the content of its detail file (undefined when the file
 * cannot be read). The verdict is error for a run whose helper failed or left no metrics, missed when a threshold's value is off target.
 */
export function metricsRun(run: { at: number; trigger: string; ms: number; detail?: string; error?: string; job?: { id: string; name: string } }, output: unknown, thresholds: readonly Threshold[]): MetricsRun {
  const values = record(output).metrics;
  const metrics: MetricsRun["metrics"] = {};
  for (const { key, op, target } of thresholds) {
    const value = record(values)[key];
    if (typeof value === "number" && Number.isFinite(value)) metrics[key] = { value, target, op, met: onTarget(value, op, target) };
  }
  const verdict = run.error || typeof values !== "object" || values === null ? "error" : Object.values(metrics).some(metric => !metric.met) ? "missed" : "met";
  return {
    at: run.at, trigger: run.trigger === "hand" ? "owner" : "schedule", ms: run.ms, verdict, metrics,
    ...(run.detail ? { detail: run.detail } : {}), ...(run.error ? { error: run.error } : {}), ...(run.job ? { job: { id: run.job.id, name: run.job.name } } : {}),
  };
}
