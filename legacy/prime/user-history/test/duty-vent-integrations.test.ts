// Guards the Vent integrations duty (vent-integrations.ts). On 2026-10-19 prod Vent ran a478d04d0afa while staging had run newer builds since
// 06:38Z, prod's console showed resend red on a 403, and google-search-console had 81 failed calls in 24 h; each has to read as a miss.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { allowedModels, behindHours, integrationMetrics, newerModels, tierModel, UNMEASURED, type PairVolume, type ConsoleRead, type IntegrationLight, type IntegrationReads, type KeyRefusal, type ModelReads } from "../scripts/duties/vent-integrations.ts";

const HOUR = 3_600_000;
const light = (name: string, value: IntegrationLight["light"], success: number, failures: number, top: IntegrationLight["topFailure24h"] = null): IntegrationLight =>
  ({ name, light: value, reason: `${name} reason`, windows: { "24h": { success, failures } }, topFailure24h: top });
/** The prod console's 24 h reads on 10-25 after release 21, all under 1 core-s. */
const CHEAP: ConsoleRead[] = [{ name: "usage.totals 24h", cpu_s: 0.507, read_rows: 770024 }, { name: "health.top", cpu_s: 0.035, read_rows: 94237 }];
const ALLOWED = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna", "gpt-image-2.5-sunburst"];
const NO_MODELS: ModelReads = { allowed: ALLOWED, listed: [], rows: [] };
const hosts = (production = "a478d04d0afa", staging = "a478d04d0afa", status = 200): IntegrationReads["hosts"] => ({
  production: { url: "https://vent.virev.ai", status, version: production },
  staging: { url: "https://staging-vent.virev.ai", status: 200, version: staging },
});

test("call success counts only the console's success and failure classes, and red lights count with at most 3 items", () => {
  const lights = [light("resend", "red", 0, 1, { kind: "auth", status: 403, errorCode: null, count: 1 }), light("b2", "green", 4257, 0),
    light("google-search-console", "green", 674, 81, { kind: "5xx", status: 500, errorCode: null, count: 78 }), light("a", "red", 1, 1), light("b", "red", 1, 1), light("c", "red", 1, 1)];
  const { metrics, flagged } = integrationMetrics({ lights, hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0);
  assert.equal(metrics.vent_counted_calls_24h, 5019);
  assert.equal(metrics.vent_success_24h_pct, Math.round(100 * 4934 / 5019 * 100) / 100);
  assert.equal(metrics.red_integrations_prod, 4);
  assert.equal(flagged!.filter(flag => flag.kind === "red_light").length, 3);
  const failed = flagged!.filter(flag => flag.kind === "call_failed");
  assert.equal(failed.length, 3);
  assert.match(failed[0]!.excerpt, /^google-search-console: 81 of 755 .* mostly 5xx HTTP 500 \(78\)/);
  assert.equal(metrics.prod_vent_behind_staging_h, 0);
  assert.equal(metrics.source_errors, 0);
});

test("no counted call and a failed lights read leave the success rate unmeasured with a reason, never -1 or a pass", () => {
  const quiet = integrationMetrics({ lights: [light("b2", "grey", 0, 0)], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0);
  assert.equal("vent_success_24h_pct" in quiet.metrics, false);
  assert.equal(quiet.flagged!.filter(flag => flag.kind === "gap").length, 1);
  const output = integrationMetrics({ lights: { error: "Grafana ds/query HTTP 401" }, hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0);
  assert.equal("vent_success_24h_pct" in output.metrics, false);
  assert.equal(output.metrics.red_integrations_prod, UNMEASURED);
  assert.equal(output.metrics.source_errors, 1);
});

test("prod behind staging counts from the later of prod getting its build and staging leaving it", () => {
  const now = 1792424000000;
  const prodFirst = 1792328332559;
  const stagingLast = 1792391900017;
  const spans = [{ env: "production", first: prodFirst, last: now }, { env: "staging", first: 1792328315592, last: stagingLast }];
  assert.deepEqual(behindHours(hosts("a478d04d0afa", "fd27624f5075"), spans, now), { hours: Math.round((now - stagingLast) / HOUR * 10) / 10, since: stagingLast });
  assert.equal(behindHours(hosts("a478d04d0afa", "fd27624f5075"), [spans[0]!], now)!.since, prodFirst);
  assert.equal(behindHours(hosts("a478d04d0afa", "fd27624f5075"), [], now), null);
  const output = integrationMetrics({ lights: [], hosts: hosts("a478d04d0afa", "fd27624f5075"), spans, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, now);
  assert.equal(output.flagged!.find(flag => flag.kind === "behind_staging")!.excerpt, "prod Vent runs a478d04d0afa and staging runs fd27624f5075; they differ since 2026-10-19T06:38Z");
  assert.equal(integrationMetrics({ lights: [], hosts: hosts("a478d04d0afa", "fd27624f5075"), spans: { error: "HTTP 400" }, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, now).metrics.prod_vent_behind_staging_h, UNMEASURED);
});

test("a host that does not answer 200 counts as down, and with no version the lag reads unmeasured", () => {
  const down = { production: { url: "https://vent.virev.ai", status: 0, error: "TLS" }, staging: hosts().staging };
  const output = integrationMetrics({ lights: [], hosts: down, spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0);
  assert.equal(output.metrics.vent_hosts_down, 1);
  assert.equal(output.metrics.prod_vent_behind_staging_h, UNMEASURED);
  assert.equal(output.flagged!.find(flag => flag.kind === "host_down")!.excerpt, "https://vent.virev.ai/healthz gave TLS");
});

// From 02:09Z on 10-25 the prod host services exporter on us-metal01 (64.34.205.243) called prod Vent with a key Vent did not know, so every
// Railway and Vercel call was 401 vent_unauthorized with caller unknown. The console leaves refused calls out and this duty read 100%.
test("keyed calls refused as vent_unauthorized count per source address and read off target, and a failed read is unmeasured", () => {
  const last = Date.UTC(2026, 9, 25, 3, 47);
  const refusals: KeyRefusal[] = [{ source: "155.254.27.166", calls: 22, last, integrations: ["clerk", "slack-dev"] },
    { source: "64.34.205.243", calls: 196, last, integrations: ["railway", "vercel"] }];
  const lights = [light("railway", "green", 40, 0), light("vercel", "green", 40, 0)];
  const output = integrationMetrics({ lights, hosts: hosts(), spans: null, refusals, models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(output.metrics.vent_success_24h_pct, 100);
  assert.equal(output.metrics.vent_key_refused_sources, 2);
  const rows = output.flagged!.filter(flag => flag.kind === "key_refused");
  assert.deepEqual(rows.map(flag => flag.item), ["64.34.205.243", "155.254.27.166"]);
  assert.equal(rows[0]!.excerpt, "64.34.205.243: 196 prod Vent calls for railway, vercel refused as vent_unauthorized with a key Vent does not know in 24 h, last at 2026-10-25T03:47Z");
  assert.equal(output.lastEventAt?.vent_key_refused_sources, last);
  const none = integrationMetrics({ lights, hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(none.metrics.vent_key_refused_sources, 0);
  assert.equal(none.lastEventAt, undefined);
  const unread = integrationMetrics({ lights, hosts: hosts(), spans: null, refusals: { error: "HTTP 502" }, models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(unread.metrics.vent_key_refused_sources, UNMEASURED);
  assert.equal(unread.metrics.source_errors, 1);
});

// On 10-26 at 02:48Z d9 read d2 as stuck: 64.34.205.243 last refused at 10:01Z and 155.254.27.166 at 12:18Z on 10-25, and with no
// lastEventAt the runner never set quietSince, so a count that only ages out read as a red duty with no fix.
test("lastEventAt for refused key sources is the newest refusal across sources", () => {
  const refusals: KeyRefusal[] = [{ source: "64.34.205.243", calls: 196, last: Date.UTC(2026, 9, 25, 10, 1), integrations: ["railway"] },
    { source: "155.254.27.166", calls: 3, last: Date.UTC(2026, 9, 25, 12, 18), integrations: ["langfuse"] }];
  const output = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals, models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, Date.UTC(2026, 9, 26, 2, 48));
  assert.deepEqual(output.lastEventAt, { vent_key_refused_sources: Date.UTC(2026, 9, 25, 12, 18) });
  assert.equal(integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: { error: "HTTP 502" }, models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0).lastEventAt, undefined);
});

// Until release 21 (10-25) prod's console decoded each call row's whole LogAttributes map: on 10-24 at 15:21Z its 24 h usage reads took
// 1.07 to 1.34 core-s on prod ClickHouse (goal p44). Each slow read has to read as a miss, and a read with no cost row as unmeasured.
test("console reads at 1 core-s or more count as slow with at most 3 items, and an unread cost is unmeasured", () => {
  const before: ConsoleRead[] = [{ name: "usage.totals 24h", cpu_s: 1.336, read_rows: 421570 }, { name: "usage.by_caller 24h", cpu_s: 1.073, read_rows: 421570 },
    { name: "usage.by_integration 24h", cpu_s: 1.121, read_rows: 421570 }, { name: "usage.by_operation 24h", cpu_s: 1.121, read_rows: 421570 },
    { name: "calls.all 24h", cpu_s: 0.486, read_rows: 421581 }, { name: "health.top", cpu_s: 1, read_rows: 71117 }];
  const slow = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: before, volumes: [] }, 0);
  assert.equal(slow.metrics.vent_console_slow_reads_24h, 5);
  const rows = slow.flagged!.filter(flag => flag.kind === "slow_console_read");
  assert.deepEqual(rows.map(flag => flag.item), ["usage.totals 24h", "usage.by_integration 24h", "usage.by_operation 24h"]);
  assert.equal(rows[0]!.excerpt, "prod Vent console read usage.totals 24h took 1.336 core-s on prod ClickHouse for 421570 rows");
  assert.equal(integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0).metrics.vent_console_slow_reads_24h, 0);
  for (const consoleReads of [{ error: "Grafana ds/query HTTP 502" }, [], [{ name: "health.top", cpu_s: null, read_rows: null }]]) {
    const output = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads, volumes: [] }, 0);
    assert.equal(output.metrics.vent_console_slow_reads_24h, UNMEASURED);
    assert.equal(output.metrics.source_errors, 1);
  }
});

// Owner rule c185 (10-28): Vent lets through only the newest model of each tier. On 10-28 at 06:18Z the 24 h before the allowlist shipped held
// 1,335 prod and 13,453 staging calls on older models such as claude-opus-5 and gpt-6-sol, all let through, which a count of refused callers
// read as 0. Every call on an older model has to count, let through or refused, and a refused call with no model too.
test("calls that name an older model count on both tiers whether Vent let them through or refused them, and a failed read is unmeasured", () => {
  const last = Date.UTC(2026, 9, 28, 3, 0);
  const row = (env: string, caller: string, model: string, calls: number, refused = 0, at = last) => ({ env, caller, operation: "search_email_draft", model, calls, refused, last: at });
  const models: ModelReads = { allowed: ALLOWED, listed: [], rows: [
    row("production", "infra-triage", "claude-opus-5", 437, 0, last - HOUR), row("staging", "convex", "gpt-6-sol", 4196),
    row("staging", "research-agent-be", "claude-opus-5(high)", 86, 2), row("production", "crawler-v3", "gpt-6-luna", 4698),
    row("production", "cliproxy-probe", "claude-opus-5-5(high)", 288), row("staging", "convex", "", 4, 3), row("production", "convex", "", 1),
  ] };
  const output = integrationMetrics({ lights: [light("cliproxy-openai", "green", 100, 0)], hosts: hosts(), spans: null, refusals: [], models, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(output.metrics.old_model_calls_24h, 437 + 4196 + 86 + 3);
  assert.equal(output.metrics.old_model_calls_prod_24h, 437);
  assert.equal(output.metrics.old_model_calls_staging_24h, 4196 + 86 + 3);
  const rows = output.flagged!.filter(flag => flag.kind === "old_model");
  assert.deepEqual(rows.map(flag => flag.item), ["staging convex search_email_draft gpt-6-sol", "production infra-triage search_email_draft claude-opus-5", "staging research-agent-be search_email_draft claude-opus-5(high)"]);
  assert.equal(rows[2]!.excerpt, "staging research-agent-be: 86 Vent calls on search_email_draft named claude-opus-5(high), outside the newest model of each tier, in 24 h, 2 refused by Vent, last at 2026-10-28T03:00Z");
  assert.equal(output.lastEventAt?.old_model_calls_24h, last);
  const none = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: { allowed: ALLOWED, listed: [], rows: [row("production", "crawler-v3", "gpt-6-luna(low)", 9)] }, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(none.metrics.old_model_calls_24h, 0);
  assert.equal(none.lastEventAt, undefined);
  const unread = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: { error: "HTTP 502" }, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(unread.metrics.old_model_calls_24h, UNMEASURED);
  assert.equal(unread.metrics.source_errors, 1);
});

// On 11-05 staging Vent began reading the model from Jev's non-stream replies, and d2 read 33 let-through Typesafe calls on jev-1.13.0 as
// older models. c185 limits the Claude and GPT tiers only, so a model of another family counts only when Vent refuses it.
test("a model outside the allowed set's families counts only its refused calls", () => {
  const last = Date.UTC(2026, 10, 5, 0, 0);
  const row = (env: string, caller: string, model: string, calls: number, refused = 0) => ({ env, caller, operation: "", model, calls, refused, last });
  const models: ModelReads = { allowed: ALLOWED, listed: [], rows: [
    row("staging", "convex", "jev-1.13.0", 25), row("staging", "crawler-v3", "jev-1.13.0", 8), row("production", "convex", "gemini-3-pro", 5, 5),
    row("staging", "convex", "gpt-6-sol", 2),
  ] };
  const output = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(output.metrics.old_model_calls_24h, 5 + 2);
  assert.deepEqual(output.flagged!.filter(flag => flag.kind === "old_model").map(flag => flag.item), ["production convex  gemini-3-pro", "staging convex  gpt-6-sol"]);
});

// On 11-08 at 09:39Z a contact finder knob test sent one staging crawler-v3 call on gpt-6-luna-nope, Vent refused it, and d2 read
// old_model_calls_24h 1. A name made of an allowed model with more words after it names no model, while a real older model still counts.
test("a made-up name built on an allowed model does not count, and a real older model still does", () => {
  const last = Date.UTC(2026, 10, 8, 9, 39);
  const row = (env: string, model: string, calls: number, refused = 0) => ({ env, caller: "crawler-v3", operation: "crawler_enrichment", model, calls, refused, last });
  const models: ModelReads = { allowed: ALLOWED, listed: [], rows: [
    row("staging", "gpt-6-luna-nope", 1, 1), row("staging", "claude-opus-5-5-nope(high)", 2, 2),
    row("production", "claude-opus-5", 3), row("staging", "gpt-6-sol", 4, 4), row("staging", "claude-opus-5-5(1024)", 5, 5),
  ] };
  const output = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(output.metrics.old_model_calls_24h, 3 + 4 + 5);
  assert.deepEqual(output.flagged!.filter(flag => flag.kind === "old_model").map(flag => flag.item?.split(" ").pop()), ["claude-opus-5-5(1024)", "gpt-6-sol", "claude-opus-5"]);
  const probe = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: { allowed: ALLOWED, listed: [], rows: [row("staging", "gpt-6-luna-nope", 1, 1)] }, consoleReads: CHEAP, volumes: [] }, last);
  assert.equal(probe.metrics.old_model_calls_24h, 0);
  assert.equal(probe.lastEventAt, undefined);
});

test("a model id parses to its tier and version, and a dated or tierless id parses to nothing", () => {
  assert.deepEqual(tierModel("gpt-6.1-sol"), { tier: "gpt-sol", version: [6, 1] });
  assert.deepEqual(tierModel("gpt-6-luna"), { tier: "gpt-luna", version: [6, 0] });
  assert.deepEqual(tierModel("gpt-image-2.5-sunburst"), { tier: "gpt-image-sunburst", version: [2, 5] });
  assert.deepEqual(tierModel("claude-fable-5-2"), { tier: "claude-fable", version: [5, 2] });
  assert.deepEqual(tierModel("claude-opus-6"), { tier: "claude-opus", version: [6, 0] });
  for (const id of ["claude-opus-4-5-20251101", "claude-sonnet-4-20250514", "claude-3-5-haiku-20241022", "gpt-6-chat-thinking", "gpt-image-2.5", "codex-auto-review", "jev-1.13.0"]) assert.equal(tierModel(id), null, id);
});

// Owner rule c261 (#vent-dev p49, 11-30). CLIProxy listed gpt-6.2-sol and claude-fable-5-2 for days while Vent allowed only gpt-6.1-sol and
// claude-fable-5-1, staging Vent refused 9 company-universe calls on gpt-6.2-sol on 11-30, and d2 stayed green on it.
test("a listed model newer than an allowed model of its tier counts and is named, and a tier with no allowed model does not", () => {
  const listed = ["claude-fable-5", "claude-fable-5-1", "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-4-8", "claude-opus-5-5", "claude-opus-4-5-20251101",
    "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst"];
  assert.deepEqual(newerModels(ALLOWED, listed), [{ model: "claude-fable-5-2", allowed: "claude-fable-5-1" }, { model: "gpt-6.2-sol", allowed: "gpt-6.1-sol" }]);
  assert.deepEqual(newerModels(ALLOWED, ["gpt-6.2-luna", "claude-opus-6", "gpt-5.6-luna"]), [{ model: "claude-opus-6", allowed: "claude-opus-5-5" }, { model: "gpt-6.2-luna", allowed: "gpt-6-luna" }]);
  assert.deepEqual(newerModels([...ALLOWED, "gpt-6.2-sol", "claude-fable-5-2"], listed), []);
  const at = Date.UTC(2026, 11, 1, 0, 0);
  const row = { env: "staging", caller: "company-universe", operation: "company_universe_label", model: "gpt-6.2-sol", calls: 9, refused: 9, last: at - HOUR };
  const output = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: { allowed: ALLOWED, listed, rows: [row] }, consoleReads: CHEAP, volumes: [] }, at);
  assert.equal(output.metrics.old_model_calls_24h, 9 + 2);
  assert.equal(output.metrics.newer_models_not_allowed, 2);
  assert.equal(output.n.old_model_calls_24h, 9 + listed.length);
  assert.equal(output.lastEventAt?.old_model_calls_24h, at);
  assert.deepEqual(output.flagged!.filter(flag => flag.kind === "newer_model" || flag.kind === "old_model").map(flag => flag.excerpt.split(",")[0]), [
    "newer: claude-fable-5-2 > allowed claude-fable-5-1", "newer: gpt-6.2-sol > allowed gpt-6.1-sol", "staging company-universe: 9 Vent calls on company_universe_label named gpt-6.2-sol"]);
});

test("the allowed set is ALLOWED_MODELS as tables.py writes it, and a tables.py without it throws", () => {
  const tables = `# owner rule c185\nALLOWED_MODELS: frozenset[str] = frozenset(\n    {\n${ALLOWED.map(model => `        "${model}",`).join("\n")}\n    }\n)\n_EFFORT_SUFFIX = re.compile(r"\\([a-z]+\\)$")\n`;
  assert.deepEqual(allowedModels(tables), ALLOWED);
  assert.throws(() => allowedModels("OPERATIONS = {}\n"), /no ALLOWED_MODELS/);
});

// c133: a card shows one headline and at most 3 more numbers. The helper prints them as lights with the targets in its own code: the 24 h
// success headline, the red lights of the prod console (the owner, dm_vent p37: "have a green light thing"), calls on an older model (c185)
// and call jumps (11-28). Refused key sources, slow console reads, hosts down and prod behind staging stay in `metrics` for the duty's job.
test("the helper prints four lights, the headline first, each with its value and its target in words", () => {
  const models: ModelReads = { allowed: ALLOWED, listed: [], rows: [{ env: "production", caller: "convex", operation: "chat", model: "claude-opus-5", calls: 12, refused: 0, last: 0 }] };
  const volumes: PairVolume[] = [{ caller: "api-portal", integration: "otlp", last24h: 17438, before: [0, 0, 0, 0, 0, 0, 0] }];
  const { lights } = integrationMetrics({ lights: [light("resend", "red", 0, 1), light("b2", "green", 9985, 14)], hosts: hosts(), spans: null, refusals: [], refusalsRead: 100, models, consoleReads: CHEAP, volumes }, 0);
  assert.deepEqual(lights, [
    { label: "prod call success, 24 h", value: "99.85%", target: "at least 99%", color: "green" },
    { label: "integration lights on the prod console", value: "1 red", target: "at most 0 red", color: "red" },
    { label: "calls on an older model and newer models Vent refuses, 24 h", value: 12, target: "at most 0", color: "red" },
    { label: "caller pairs at 5x their usual calls, 24 h", value: "1 pairs", target: "at most 0 pairs", color: "red" },
  ]);
  const duty = JSON.parse(readFileSync(new URL("../scripts/duties/vent-integrations.duty.json", import.meta.url), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(duty), ["name", "text", "schedule", "helper"]);
});

test("a light whose read failed or read over nothing is amber and not measured, never green", () => {
  const failed = { error: "HTTP 502" };
  const unread = integrationMetrics({ lights: failed, hosts: hosts(), spans: null, refusals: failed, models: failed, consoleReads: failed, volumes: failed }, 0).lights;
  assert.deepEqual(unread.map(one => [one.value, one.color]), Array.from({ length: 4 }, () => ["not measured", "amber"]));
  const quiet = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: [] }, 0).lights;
  assert.deepEqual(quiet.map(one => [one.value, one.color]), Array.from({ length: 4 }, () => ["not measured", "amber"]));
});

test("n names each metric's sample size, and a failed read counts 0, so a met run on no input reads as unmeasured (owner c249, 11-26)", () => {
  const models: ModelReads = { allowed: ALLOWED, listed: [], rows: [{ env: "production", caller: "convex", operation: "chat", model: "claude-opus-5-5", calls: 310, refused: 0, last: 0 }] };
  const { n } = integrationMetrics({ lights: [light("b2", "green", 4257, 3)], hosts: hosts(), spans: null, refusals: [], refusalsRead: 52000, models, consoleReads: CHEAP, volumes: [] }, 0);
  assert.deepEqual(n, { vent_success_24h_pct: 4260, red_integrations_prod: 1, vent_key_refused_sources: 52000, vent_console_slow_reads_24h: 2, old_model_calls_24h: 310, vent_call_jumps: 0 });
  const unread = integrationMetrics({ lights: { error: "HTTP 401" }, hosts: hosts(), spans: null, refusals: { error: "HTTP 502" }, models: { error: "HTTP 502" }, consoleReads: { error: "HTTP 502" }, volumes: { error: "HTTP 502" } }, 0).n;
  assert.deepEqual(unread, { vent_success_24h_pct: 0, red_integrations_prod: 0, vent_key_refused_sources: 0, vent_console_slow_reads_24h: 0, old_model_calls_24h: 0, vent_call_jumps: 0 });
});

// 11-28: a PostHog warehouse sync re-copied the whole API call log every hour for 11 days and nothing flagged it (#1124-cost-management p52, p54).
test("a pair at 5x its 7-day median and 1,000 calls counts as a jump, a new pair included, and a small or steady one does not", () => {
  const pair = (caller: string, integration: string, last24h: number, before: number[]): PairVolume => ({ caller, integration, last24h, before });
  const volumes = [
    pair("convex", "crawler", 146102, [212971, 35509, 16629, 14220, 2152, 3581, 4520]),
    pair("api-portal", "otlp", 106531, [18409, 0, 2, 0, 0, 0, 0]),
    pair("vendor-usage", "gmail-billing", 49921, [52960, 46655, 48591, 48328, 50321, 59526, 76337]),
    pair("golden", "ops-gateway", 118, [0, 0, 0, 0, 0, 0, 0]),
  ];
  const { metrics, flagged, n } = integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes }, 0);
  assert.equal(metrics.vent_call_jumps, 2);
  assert.deepEqual(flagged!.filter(flag => flag.kind === "call_jump").map(flag => flag.excerpt), [
    "convex crawler: 146102 prod Vent calls in 24 h against a median of 14220 a day over the 7 days before",
    "api-portal otlp: 106531 prod Vent calls in 24 h against a median of 0 a day over the 7 days before",
  ]);
  assert.equal(n.vent_call_jumps, volumes.reduce((sum, row) => sum + row.last24h + row.before.reduce((a, b) => a + b, 0), 0));
  assert.equal(integrationMetrics({ lights: [], hosts: hosts(), spans: null, refusals: [], models: NO_MODELS, consoleReads: CHEAP, volumes: { error: "HTTP 502" } }, 0).metrics.vent_call_jumps, UNMEASURED);
});
